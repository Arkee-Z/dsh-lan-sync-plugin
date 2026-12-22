/**
 * SSH transport for the DSH LAN Sync hub.
 *
 * The hub helper (`server/hub.py`) is installed over SSH at
 * `$HOME/.dsh-lan-sync-hub.py`; every operation is one system `ssh` invocation
 * that runs `python3` with shell-quoted, validated arguments. Manifests are
 * sent inside a local `tar` stream on stdin (never interpolated into a shell
 * command), and fetches stream a tar from stdout into a local `tar` process.
 * Only validated target/root/channel/helper-path values ever reach a shell;
 * no host-key checking is disabled and no interactive prompts are possible
 * (`BatchMode=yes`).
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_HELPER_SOURCE = fileURLToPath(new URL('../server/hub.py', import.meta.url));
const STATE_SCHEMA = 'dsh-lan-sync/state@1';
const CLIENT_SCHEMA = 'dsh-lan-sync/client@1';
const CHANNEL_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const CLIENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const REF_RE = /^(sessions|files|attachments)\/([0-9a-f]{64})$/;
const OBJECT_KINDS = ['sessions', 'files', 'attachments'];
const HELPER_NAME_RE = /^[A-Za-z0-9._-]+$/;

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_STDOUT_BYTES = 256 * 1024 * 1024;
const MAX_STDERR_BYTES = 1024 * 1024;
const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;

/**
 * Error raised for every transport failure. `code` is one of:
 *   ssh-failed, helper-missing, helper-failed, timeout, invalid-response,
 *   tar-failed, invalid-argument (local input validation).
 */
export class SshTransportError extends Error {
  constructor(message, { code = 'helper-failed', stderr, exitCode, cause } = {}) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'SshTransportError';
    this.code = code;
    if (stderr !== undefined) this.stderr = stderr;
    if (exitCode !== undefined) this.exitCode = exitCode;
  }
}

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function invalidArgument(message) {
  return new SshTransportError(message, { code: 'invalid-argument' });
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasControlChars(value) {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function expandLocalHome(value) {
  if (value === '~') return os.homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(os.homedir(), value.slice(2));
  return value;
}

function truncateText(value, max) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function cleanStderr(value) {
  return String(value ?? '').replace(/\r\n/g, '\n').trim();
}

function firstLine(value, max = 600) {
  const text = cleanStderr(value);
  const line = text.split('\n').find((item) => item.trim() !== '') ?? '';
  return truncateText(line.trim(), max);
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

class ByteBuffer {
  constructor(limit) {
    this.limit = limit;
    this.chunks = [];
    this.length = 0;
    this.overflow = false;
  }

  push(chunk) {
    if (this.length >= this.limit) {
      this.overflow = true;
      return;
    }
    const room = this.limit - this.length;
    if (chunk.length > room) {
      this.chunks.push(chunk.subarray(0, room));
      this.length += room;
      this.overflow = true;
    } else {
      this.chunks.push(chunk);
      this.length += chunk.length;
    }
  }

  buffer() {
    return Buffer.concat(this.chunks);
  }

  text() {
    const text = Buffer.concat(this.chunks).toString('utf8');
    return this.overflow ? `${text}\n...[truncated]` : text;
  }
}

// ---------------------------------------------------------------------------
// option validation / normalization
// ---------------------------------------------------------------------------

function normalizeTarget(raw) {
  if (typeof raw !== 'string' || raw === '') throw invalidArgument('ssh target must be a non-empty string');
  if (raw.length > 256) throw invalidArgument('ssh target is too long');
  if (hasControlChars(raw)) throw invalidArgument('ssh target must not contain control characters');
  if (raw.startsWith('-')) throw invalidArgument('ssh target must not start with "-"');
  if (/\s/.test(raw)) throw invalidArgument('ssh target must not contain whitespace');
  return raw;
}

function normalizePort(raw) {
  let value = raw;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) value = Number(value.trim());
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw invalidArgument('ssh port must be an integer between 1 and 65535');
  }
  return value;
}

function normalizeKeyPath(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'string') throw invalidArgument('sshKeyPath must be a string, null, or empty');
  if (raw.length > 4096) throw invalidArgument('sshKeyPath is too long');
  if (raw.includes('\0') || hasControlChars(raw)) throw invalidArgument('sshKeyPath must not contain control characters');
  if (raw.startsWith('-')) throw invalidArgument('sshKeyPath must not start with "-"');
  return raw;
}

function normalizeRemoteRoot(raw) {
  if (typeof raw !== 'string' || raw === '') throw invalidArgument('remoteRoot must be a non-empty string');
  if (raw.length > 4096) throw invalidArgument('remoteRoot is too long');
  if (hasControlChars(raw)) throw invalidArgument('remoteRoot must not contain control characters');
  if (raw.includes("'") || raw.includes('"')) throw invalidArgument('remoteRoot must not contain quote characters');
  let value = raw;
  if (value.length > 1) value = value.replace(/\/+$/, '');
  if (value === '' || value === '/') throw invalidArgument('remoteRoot must not be the filesystem root');
  return value;
}

function normalizeChannel(raw) {
  if (typeof raw !== 'string' || !CHANNEL_RE.test(raw) || raw === '.' || raw === '..') {
    throw invalidArgument('channel must be 1-64 characters from A-Z a-z 0-9 . _ - (not "." or "..")');
  }
  return raw;
}

function normalizeHelperPath(raw) {
  if (typeof raw !== 'string' || raw === '') throw invalidArgument('helperPath must be a non-empty string');
  if (hasControlChars(raw) || raw.includes("'") || raw.includes('"')) {
    throw invalidArgument('helperPath must not contain control characters or quotes');
  }
  let name;
  if (raw.startsWith('~/')) name = raw.slice(2);
  else if (raw.startsWith('$HOME/')) name = raw.slice(6);
  else throw invalidArgument('helperPath must be a plain file directly under $HOME (e.g. ~/.dsh-lan-sync-hub.py)');
  if (!HELPER_NAME_RE.test(name) || name === '.' || name === '..') {
    throw invalidArgument('helperPath must name a plain file directly under $HOME');
  }
  return name;
}

function normalizeBin(raw, label) {
  if (typeof raw !== 'string' || raw.trim() === '') throw invalidArgument(`${label} must be a non-empty string`);
  if (hasControlChars(raw)) throw invalidArgument(`${label} must not contain control characters`);
  return raw;
}

function normalizeTimeout(raw) {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0 || raw > 2 ** 31 - 1) {
    throw invalidArgument('timeoutMs must be a positive number of milliseconds');
  }
  return Math.floor(raw);
}

// ---------------------------------------------------------------------------
// transport
// ---------------------------------------------------------------------------

export class SshHubTransport {
  /**
   * @param {object} [options]
   * @param {string} [options.target='ch']
   * @param {number} [options.port=22]
   * @param {string|null} [options.keyPath='~/.ssh/id_ed25519_dsh_hub'] `-i` identity; null/'' uses the SSH agent
   * @param {string} [options.remoteRoot='~/.dsh-lan-sync-hub']
   * @param {string} [options.channel='default']
   * @param {string} [options.helperPath='~/.dsh-lan-sync-hub.py'] remote helper path (a file directly under $HOME)
   * @param {string} [options.sshBin='ssh']
   * @param {string} [options.tarBin='tar']
   * @param {number} [options.timeoutMs=120000]
   * @param {object|Function} [options.logger]
   * @param {string} [options.helperSource] local helper source (defaults to ../server/hub.py)
   */
  constructor(options = {}) {
    if (!isPlainObject(options)) throw invalidArgument('SshHubTransport options must be an object');
    this.target = normalizeTarget(options.target === undefined ? 'ch' : options.target);
    this.port = normalizePort(options.port === undefined ? 22 : options.port);
    this.keyPath = normalizeKeyPath(
      options.keyPath === undefined ? '~/.ssh/id_ed25519_dsh_hub' : options.keyPath,
    );
    this.remoteRoot = normalizeRemoteRoot(
      options.remoteRoot === undefined ? '~/.dsh-lan-sync-hub' : options.remoteRoot,
    );
    this.channel = normalizeChannel(options.channel === undefined ? 'default' : options.channel);
    this.helperName = normalizeHelperPath(
      options.helperPath === undefined ? '~/.dsh-lan-sync-hub.py' : options.helperPath,
    );
    this.sshBin = normalizeBin(options.sshBin === undefined ? 'ssh' : options.sshBin, 'sshBin');
    this.tarBin = normalizeBin(options.tarBin === undefined ? 'tar' : options.tarBin, 'tarBin');
    this.timeoutMs = normalizeTimeout(options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : options.timeoutMs);
    if (options.helperSource !== undefined) {
      if (typeof options.helperSource !== 'string' || options.helperSource === '') {
        throw invalidArgument('helperSource must be a non-empty path string');
      }
      this.helperSource = options.helperSource;
    } else {
      this.helperSource = DEFAULT_HELPER_SOURCE;
    }
    this.logger = options.logger ?? null;
    this._helperCache = null;
    this._installedHelperVersion = null;
  }

  // -- commands -------------------------------------------------------------

  /** SSH argv for a remote command. Target is one argv element, not a shell word. */
  _sshArgs(command) {
    const args = ['-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'ConnectTimeout=15'];
    const identity = this._identityPath();
    if (identity) args.push('-i', identity);
    if (this.port !== 22) args.push('-p', String(this.port));
    args.push(this.target, command);
    return args;
  }

  _identityPath() {
    if (!this.keyPath) return null;
    const expanded = expandLocalHome(this.keyPath);
    if (!fs.existsSync(expanded)) {
      throw new SshTransportError(`SSH identity file not found: ${expanded}`, { code: 'ssh-failed' });
    }
    return expanded;
  }

  _helperRef() {
    return `"$HOME"/${shellQuote(this.helperName)}`;
  }

  /** Remote command that runs the installed helper. Values are shell-quoted. */
  _helperCommand(command, { apply = false } = {}) {
    const parts = [
      'python3',
      this._helperRef(),
      `--root=${shellQuote(this.remoteRoot)}`,
      `--channel=${shellQuote(this.channel)}`,
      command,
    ];
    if (apply) parts.push('--apply');
    return parts.join(' ');
  }

  _installCommand() {
    const ref = this._helperRef();
    const tmp = `"$HOME"/${shellQuote(`${this.helperName}.tmp.`)}$$`;
    return `umask 077; tmp=${tmp}; trap 'rm -f "$tmp"' EXIT; cat > "$tmp" && chmod 600 "$tmp" && mv -f "$tmp" ${ref}`;
  }

  _log(level, message) {
    const logger = this.logger;
    if (!logger) return;
    try {
      if (typeof logger === 'function') logger(message, level);
      else if (typeof logger[level] === 'function') logger[level](message);
    } catch {
      // Logging must never break a sync.
    }
  }

  // -- helper install -------------------------------------------------------

  _loadHelperSource() {
    if (this._helperCache) return this._helperCache;
    let text;
    try {
      text = fs.readFileSync(this.helperSource, 'utf8');
    } catch (error) {
      throw new SshTransportError(`DSH hub helper source not found at ${this.helperSource}`, {
        code: 'helper-missing',
        cause: error,
      });
    }
    const match = /^HELPER_VERSION\s*=\s*["']([^"']+)["']/m.exec(text);
    if (!match) {
      throw new SshTransportError(`DSH hub helper source ${this.helperSource} has no HELPER_VERSION constant`, {
        code: 'helper-missing',
      });
    }
    this._helperCache = { text, version: match[1] };
    return this._helperCache;
  }

  async _ensureHelper() {
    const source = this._loadHelperSource();
    if (this._installedHelperVersion === source.version) return source;
    const versionCommand = `python3 ${this._helperRef()} --version`;
    const check = await this._exec(versionCommand, { context: 'helper version check' });
    if (check.code === 0 && check.stdout.toString('utf8').trim() === source.version) {
      this._installedHelperVersion = source.version;
      return source;
    }
    if (check.code !== 0) {
      if (check.code === 255) throw this._remoteFailure(check, 'helper version check');
      if (check.code === 127 || /command not found/i.test(check.stderr)) {
        throw this._pythonMissing(check, 'helper version check');
      }
      // Any other failure (missing file, unreadable/old helper) falls through
      // to a fresh atomic install.
    }
    this._log('info', `installing DSH hub helper ${source.version} on ${this.target}`);
    const install = await this._exec(this._installCommand(), {
      input: Buffer.from(source.text, 'utf8'),
      context: 'helper install',
    });
    if (install.code !== 0) {
      const error = this._remoteFailure(install, 'helper install');
      if (error.code === 'helper-failed') error.code = 'helper-missing';
      throw error;
    }
    const verify = await this._exec(versionCommand, { context: 'helper version check' });
    if (verify.code !== 0) {
      const error = this._remoteFailure(verify, 'helper version check');
      if (error.code === 'helper-failed') error.code = 'helper-missing';
      throw error;
    }
    const installed = verify.stdout.toString('utf8').trim();
    if (installed !== source.version) {
      throw new SshTransportError(
        `Remote helper version is ${installed || '(empty)'} after install; expected ${source.version}`,
        { code: 'helper-missing', stderr: verify.stderr },
      );
    }
    this._installedHelperVersion = source.version;
    return source;
  }

  // -- error mapping --------------------------------------------------------

  _pythonMissing(result, context) {
    return new SshTransportError(`python3 is not available on ${this.target} (${context})`, {
      code: 'helper-failed',
      stderr: cleanStderr(result?.stderr),
      exitCode: result?.code ?? undefined,
    });
  }

  _remoteFailure(result, context) {
    const stderr = cleanStderr(result?.stderr);
    const code = result?.code;
    if (code === 255 || code === null || code === undefined) {
      let detail;
      if (code === null) detail = `ssh terminated by signal ${result?.signal || 'unknown'}`;
      else if (code === 255) detail = firstLine(stderr) || 'SSH connection failed';
      else detail = firstLine(stderr) || 'ssh failed';
      return new SshTransportError(`SSH to ${this.target} failed (${context}): ${detail}`, {
        code: 'ssh-failed',
        stderr,
        exitCode: code ?? undefined,
      });
    }
    if (code === 127 || /python3: (command )?not found|python3: not found|command not found/.test(stderr)) {
      return this._pythonMissing(result, context);
    }
    const helper = escapeRegExp(this.helperName);
    if (
      new RegExp(`can't open file .*${helper}`).test(stderr) ||
      (/No such file or directory/.test(stderr) && stderr.includes(this.helperName))
    ) {
      this._installedHelperVersion = null;
      return new SshTransportError(
        `Remote helper is missing on ${this.target} (${context}): ${firstLine(stderr) || 'helper file not found'}`,
        { code: 'helper-missing', stderr, exitCode: code },
      );
    }
    const detail = firstLine(stderr) || `helper exited with code ${code}`;
    return new SshTransportError(`Remote helper failed (${context}): ${detail}`, {
      code: 'helper-failed',
      stderr,
      exitCode: code,
    });
  }

  // -- ssh execution --------------------------------------------------------

  _exec(command, { input, context = 'ssh', timeoutMs = this.timeoutMs } = {}) {
    return new Promise((resolve, reject) => {
      let args;
      try {
        args = this._sshArgs(command);
      } catch (error) {
        reject(error);
        return;
      }
      let child;
      try {
        child = spawn(this.sshBin, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      } catch (error) {
        reject(
          new SshTransportError(`Failed to start SSH (${this.sshBin}): ${error.message}`, {
            code: 'ssh-failed',
            cause: error,
          }),
        );
        return;
      }
      const stdout = new ByteBuffer(MAX_STDOUT_BYTES);
      const stderr = new ByteBuffer(MAX_STDERR_BYTES);
      let settled = false;
      let timer = null;
      const clear = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      };
      const fail = (error) => {
        if (settled) return;
        settled = true;
        clear();
        try {
          child.kill();
        } catch {
          // already gone
        }
        reject(error);
      };
      timer = setTimeout(() => {
        fail(
          new SshTransportError(`SSH hub ${context} to ${this.target} timed out after ${timeoutMs} ms`, {
            code: 'timeout',
          }),
        );
      }, timeoutMs);
      child.on('error', (error) => {
        fail(
          new SshTransportError(`Failed to start SSH (${this.sshBin}): ${error.message}`, {
            code: 'ssh-failed',
            cause: error,
          }),
        );
      });
      child.stdout.on('data', (chunk) => {
        stdout.push(chunk);
        if (stdout.overflow) {
          fail(
            new SshTransportError(`Remote response exceeded ${MAX_STDOUT_BYTES} bytes (${context})`, {
              code: 'invalid-response',
            }),
          );
        }
      });
      child.stderr.on('data', (chunk) => {
        stderr.push(chunk);
      });
      child.on('close', (code, signal) => {
        if (settled) return;
        if (code === null && signal) {
          fail(
            new SshTransportError(`SSH hub ${context} to ${this.target} was terminated by signal ${signal}`, {
              code: 'ssh-failed',
            }),
          );
          return;
        }
        settled = true;
        clear();
        resolve({
          code: code ?? 0,
          signal: signal ?? null,
          stdout: stdout.buffer(),
          stderr: stderr.text(),
        });
      });
      child.stdin.on('error', () => {});
      try {
        child.stdin.end(input === undefined ? undefined : input);
      } catch {
        // child may already be gone; its close/error event decides the result
      }
    });
  }

  // -- streaming operations -------------------------------------------------

  /**
   * Arguments for the local tar process that builds an upload stream.
   * Entries are explicit file names (never `.`), so no directory walk can pick
   * up unrelated files.
   */
  _tarCreateArgs(cwd, entries) {
    return ['-C', cwd, '-cf', '-', ...entries];
  }

  /**
   * Environment for the upload tar process.
   *
   * macOS bsdtar stores extended attributes of the files it archives as
   * AppleDouble `._<name>` members. Files created by Node under `os.tmpdir()`
   * carry `com.apple.provenance`, so every upload from macOS otherwise gets
   * `._manifest.json` / `._objects...` entries, which the helper (correctly)
   * rejects as unsafe. `COPYFILE_DISABLE=1` makes macOS tar use copyfile(3)
   * without metadata, so no AppleDouble members are generated. (Tested on
   * macOS bsdtar 3.5.3: the env alone removes them; `--no-xattrs` alone does
   * not, and `--no-mac-metadata` is not needed.) The variable is ignored by
   * GNU tar and Windows bsdtar, so it is set unconditionally. The helper needs
   * no change.
   */
  _tarCreateEnv() {
    return { ...process.env, COPYFILE_DISABLE: '1' };
  }

  _runUploadTar(entries, cwd, command, { context = 'upload', timeoutMs = this.timeoutMs } = {}) {
    return new Promise((resolve, reject) => {
      let sshArgs;
      try {
        sshArgs = this._sshArgs(command);
      } catch (error) {
        reject(error);
        return;
      }
      let tar;
      let ssh;
      let settled = false;
      let timer = null;
      let tarClosed = false;
      let tarCode = null;
      let tarSignal = null;
      let sshClosed = false;
      let sshResult = null;
      const sshStdout = new ByteBuffer(MAX_STDOUT_BYTES);
      const sshStderr = new ByteBuffer(MAX_STDERR_BYTES);
      const tarStderr = new ByteBuffer(MAX_STDERR_BYTES);

      const clear = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      };
      const killBoth = () => {
        try {
          tar?.kill();
        } catch {
          // already gone
        }
        try {
          ssh?.kill();
        } catch {
          // already gone
        }
      };
      const fail = (error) => {
        if (settled) return;
        settled = true;
        clear();
        killBoth();
        reject(error);
      };
      const succeed = (value) => {
        if (settled) return;
        settled = true;
        clear();
        resolve(value);
      };
      const tarFailed = () => {
        const detail = firstLine(tarStderr.text()) || (tarSignal ? `killed by signal ${tarSignal}` : `exit code ${tarCode}`);
        return new SshTransportError(`Local tar failed (${context}): ${detail}`, {
          code: 'tar-failed',
          stderr: tarStderr.text(),
          exitCode: tarCode ?? undefined,
        });
      };

      timer = setTimeout(() => {
        fail(
          new SshTransportError(`SSH hub ${context} to ${this.target} timed out after ${timeoutMs} ms`, {
            code: 'timeout',
          }),
        );
      }, timeoutMs);

      try {
        tar = spawn(this.tarBin, this._tarCreateArgs(cwd, entries), {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          env: this._tarCreateEnv(),
        });
      } catch (error) {
        fail(
          new SshTransportError(`Failed to start local tar (${this.tarBin}): ${error.message}`, {
            code: 'tar-failed',
            cause: error,
          }),
        );
        return;
      }
      tar.on('error', (error) => {
        fail(
          new SshTransportError(`Failed to start local tar (${this.tarBin}): ${error.message}`, {
            code: 'tar-failed',
            cause: error,
          }),
        );
      });
      tar.stderr.on('data', (chunk) => tarStderr.push(chunk));
      tar.stdout.on('error', () => {});
      tar.on('close', (code, signal) => {
        tarClosed = true;
        tarCode = code;
        tarSignal = signal;
        if (settled) return;
        if (code !== 0) {
          fail(tarFailed());
          return;
        }
        if (sshClosed) {
          if (sshResult.code !== 0) fail(this._remoteFailure(sshResult, context));
          else succeed(sshResult);
        }
      });

      try {
        ssh = spawn(this.sshBin, sshArgs, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      } catch (error) {
        fail(
          new SshTransportError(`Failed to start SSH (${this.sshBin}): ${error.message}`, {
            code: 'ssh-failed',
            cause: error,
          }),
        );
        return;
      }
      ssh.on('error', (error) => {
        fail(
          new SshTransportError(`Failed to start SSH (${this.sshBin}): ${error.message}`, {
            code: 'ssh-failed',
            cause: error,
          }),
        );
      });
      ssh.stdout.on('data', (chunk) => {
        sshStdout.push(chunk);
        if (sshStdout.overflow) {
          fail(
            new SshTransportError(`Remote response exceeded ${MAX_STDOUT_BYTES} bytes (${context})`, {
              code: 'invalid-response',
            }),
          );
        }
      });
      ssh.stderr.on('data', (chunk) => sshStderr.push(chunk));
      ssh.stdin.on('error', () => {});
      ssh.stdout.on('error', () => {});
      ssh.on('close', (code, signal) => {
        sshClosed = true;
        sshResult = {
          code: code ?? null,
          signal: signal ?? null,
          stdout: sshStdout.buffer(),
          stderr: sshStderr.text(),
        };
        if (settled) return;
        if (code !== 0) {
          fail(this._remoteFailure(sshResult, context));
          return;
        }
        if (tarClosed) {
          if (tarCode === 0) succeed(sshResult);
          else fail(tarFailed());
        }
        // Otherwise wait for the local tar process to finish writing.
      });
      tar.stdout.pipe(ssh.stdin);
    });
  }

  _runFetchTar(command, request, cwd, { context = 'fetch', timeoutMs = this.timeoutMs } = {}) {
    return new Promise((resolve, reject) => {
      let sshArgs;
      try {
        sshArgs = this._sshArgs(command);
      } catch (error) {
        reject(error);
        return;
      }
      let ssh;
      let tar;
      let settled = false;
      let timer = null;
      let sshClosed = false;
      let sshCode = null;
      let sshSignal = null;
      let tarClosed = false;
      let tarCode = null;
      let tarSignal = null;
      const sshStderr = new ByteBuffer(MAX_STDERR_BYTES);
      const tarStderr = new ByteBuffer(MAX_STDERR_BYTES);

      const clear = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      };
      const killBoth = () => {
        try {
          ssh?.kill();
        } catch {
          // already gone
        }
        try {
          tar?.kill();
        } catch {
          // already gone
        }
      };
      const fail = (error) => {
        if (settled) return;
        settled = true;
        clear();
        killBoth();
        reject(error);
      };
      const succeed = (value) => {
        if (settled) return;
        settled = true;
        clear();
        resolve(value);
      };
      const tarFailed = () => {
        const detail = firstLine(tarStderr.text()) || (tarSignal ? `killed by signal ${tarSignal}` : `exit code ${tarCode}`);
        return new SshTransportError(`Local tar extraction failed (${context}): ${detail}`, {
          code: 'tar-failed',
          stderr: tarStderr.text(),
          exitCode: tarCode ?? undefined,
        });
      };
      const finishIfReady = () => {
        if (settled || !sshClosed || !tarClosed) return;
        if (sshCode !== 0) {
          // A helper failure often makes the local tar fail too (empty/truncated
          // stdin). Prefer the helper/SSH error unless the local tar clearly
          // died after the SSH side had already produced the archive.
          const sshError = this._remoteFailure(
            { code: sshCode, signal: sshSignal, stderr: sshStderr.text() },
            context,
          );
          if (
            tarCode !== 0 &&
            tarStderr.text().trim() !== '' &&
            /BrokenPipeError|Broken pipe|EPIPE/i.test(sshStderr.text())
          ) {
            fail(tarFailed());
          } else {
            fail(sshError);
          }
          return;
        }
        if (tarCode !== 0) {
          fail(tarFailed());
          return;
        }
        succeed({ code: 0 });
      };

      timer = setTimeout(() => {
        fail(
          new SshTransportError(`SSH hub ${context} to ${this.target} timed out after ${timeoutMs} ms`, {
            code: 'timeout',
          }),
        );
      }, timeoutMs);

      try {
        ssh = spawn(this.sshBin, sshArgs, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      } catch (error) {
        fail(
          new SshTransportError(`Failed to start SSH (${this.sshBin}): ${error.message}`, {
            code: 'ssh-failed',
            cause: error,
          }),
        );
        return;
      }
      ssh.on('error', (error) => {
        fail(
          new SshTransportError(`Failed to start SSH (${this.sshBin}): ${error.message}`, {
            code: 'ssh-failed',
            cause: error,
          }),
        );
      });
      ssh.stderr.on('data', (chunk) => sshStderr.push(chunk));
      ssh.stdin.on('error', () => {});
      ssh.stdout.on('error', () => {});
      ssh.on('close', (code, signal) => {
        sshClosed = true;
        sshCode = code;
        sshSignal = signal;
        if (settled) return;
        finishIfReady();
      });

      try {
        tar = spawn(this.tarBin, ['-C', cwd, '-xf', '-'], {
          stdio: ['pipe', 'ignore', 'pipe'],
          windowsHide: true,
        });
      } catch (error) {
        fail(
          new SshTransportError(`Failed to start local tar (${this.tarBin}): ${error.message}`, {
            code: 'tar-failed',
            cause: error,
          }),
        );
        return;
      }
      tar.on('error', (error) => {
        fail(
          new SshTransportError(`Failed to start local tar (${this.tarBin}): ${error.message}`, {
            code: 'tar-failed',
            cause: error,
          }),
        );
      });
      tar.stderr.on('data', (chunk) => tarStderr.push(chunk));
      tar.stdin.on('error', () => {});
      tar.on('close', (code, signal) => {
        tarClosed = true;
        tarCode = code;
        tarSignal = signal;
        if (settled) return;
        if (code !== 0 && !sshClosed) {
          // The local tar died (e.g. extraction failed) while SSH is still
          // streaming. Drain the remaining stdout so the remote helper cannot
          // block on a full pipe, then wait for the SSH process to exit so a
          // helper-side error still wins over the local tar error.
          try {
            ssh.stdout.resume();
          } catch {
            // already closed
          }
        }
        finishIfReady();
      });

      try {
        ssh.stdin.end(request);
      } catch {
        // SSH may have exited immediately; close/error events handle it.
      }
      ssh.stdout.pipe(tar.stdin);
    });
  }

  // -- response validation --------------------------------------------------

  _validateStateValue(value, context) {
    const bad = (message) =>
      new SshTransportError(`Remote helper returned an invalid state (${context}): ${message}`, {
        code: 'invalid-response',
      });
    if (!isPlainObject(value)) throw bad('not a JSON object');
    if (value.schema !== STATE_SCHEMA) throw bad(`unexpected schema ${JSON.stringify(value.schema)}`);
    if (value.channel !== this.channel) throw bad(`channel ${JSON.stringify(value.channel)} does not match "${this.channel}"`);
    if (typeof value.helperVersion !== 'string') throw bad('missing helperVersion');
    if (
      !isPlainObject(value.clients) ||
      !isPlainObject(value.catalog) ||
      !isPlainObject(value.suggestions) ||
      !isPlainObject(value.stats)
    ) {
      throw bad('missing clients/catalog/suggestions/stats');
    }
    if (this._helperCache && value.helperVersion !== this._helperCache.version) {
      this._installedHelperVersion = null;
      throw bad(
        `helperVersion ${JSON.stringify(value.helperVersion)} does not match expected ${JSON.stringify(this._helperCache.version)}`,
      );
    }
    return value;
  }

  _parseState(raw, context) {
    let value;
    try {
      const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw ?? '');
      value = JSON.parse(text);
    } catch (error) {
      throw new SshTransportError(`Remote helper returned invalid JSON (${context}): ${error.message}`, {
        code: 'invalid-response',
        cause: error,
      });
    }
    return this._validateStateValue(value, context);
  }

  // -- public API -----------------------------------------------------------

  /** Install/refresh the helper if needed and return the raw helper state. */
  async state() {
    await this._ensureHelper();
    let result = await this._exec(this._helperCommand('state'), { context: 'state' });
    if (result.code !== 0) {
      const error = this._remoteFailure(result, 'state');
      if (error.code === 'helper-missing') {
        // The helper disappeared or was replaced under us: reinstall and retry once.
        await this._ensureHelper();
        result = await this._exec(this._helperCommand('state'), { context: 'state' });
        if (result.code !== 0) throw this._remoteFailure(result, 'state');
      } else {
        throw error;
      }
    }
    return this._parseState(result.stdout, 'state');
  }

  /** Install helper and probe the host; returns hostname, python version and state. */
  async test() {
    const state = await this.state();
    const info = await this._exec('hostname; python3 --version', { context: 'host info' });
    if (info.code !== 0) throw this._remoteFailure(info, 'host info');
    const text = info.stdout.toString('utf8').replace(/\r\n/g, '\n');
    const lines = text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '');
    const pythonLine = lines.find((line) => /^Python\s+\d/.test(line));
    if (!pythonLine) {
      throw new SshTransportError(`Could not determine the remote Python version on ${this.target}`, {
        code: 'invalid-response',
        stderr: info.stderr,
      });
    }
    const python = /^Python\s+(\S+)/.exec(pythonLine)[1];
    const hostname = lines.find((line) => line !== pythonLine && !/^Python\s/.test(line)) ?? '';
    if (!hostname) {
      throw new SshTransportError(`Could not determine the remote hostname on ${this.target}`, {
        code: 'invalid-response',
        stderr: info.stderr,
      });
    }
    return { ok: true, hostname, python, helperVersion: state.helperVersion, state };
  }

  /** Upload the client manifest and any new objects; returns the updated state. */
  async upload(input) {
    const { manifestBytes, objects } = this._validateUploadInputs(input);
    await this._ensureHelper();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hub-upload-'));
    try {
      try {
        fs.chmodSync(tmpDir, 0o700);
      } catch {
        // best effort on platforms without POSIX modes
      }
      const entries = ['manifest.json'];
      try {
        fs.writeFileSync(path.join(tmpDir, 'manifest.json'), manifestBytes, { mode: 0o600 });
        for (const object of objects) {
          const dir = path.join(tmpDir, 'objects', object.kind);
          fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
          fs.writeFileSync(path.join(dir, object.sha256), object.data, { mode: 0o600 });
          entries.push(`objects/${object.kind}/${object.sha256}`);
        }
      } catch (error) {
        throw new SshTransportError(`Cannot prepare upload tar: ${error.message}`, {
          code: 'tar-failed',
          cause: error,
        });
      }
      const result = await this._runUploadTar(entries, tmpDir, this._helperCommand('upload'), {
        context: 'upload',
      });
      return this._parseState(result.stdout, 'upload');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  /** Fetch objects by ref (`sessions/<sha>`, `files/<sha>` or `attachments/<sha>`); returns Map<ref, Buffer>. */
  async fetch(refs) {
    if (!Array.isArray(refs)) throw invalidArgument('fetch refs must be an array');
    const unique = [];
    const seen = new Set();
    for (const ref of refs) {
      if (typeof ref !== 'string' || !REF_RE.test(ref)) {
        throw invalidArgument(
          `Invalid fetch ref ${JSON.stringify(ref)}; expected sessions/<64hex>, files/<64hex> or attachments/<64hex>`,
        );
      }
      if (!seen.has(ref)) {
        seen.add(ref);
        unique.push(ref);
      }
    }
    if (unique.length === 0) return new Map();
    await this._ensureHelper();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hub-fetch-'));
    try {
      try {
        fs.chmodSync(tmpDir, 0o700);
      } catch {
        // best effort on platforms without POSIX modes
      }
      await this._runFetchTar(this._helperCommand('fetch'), JSON.stringify({ objects: unique }), tmpDir, {
        context: 'fetch',
      });
      const result = new Map();
      for (const ref of unique) {
        const full = path.join(tmpDir, ...ref.split('/'));
        let data;
        try {
          const info = fs.lstatSync(full);
          if (!info.isFile()) throw new Error('not a regular file');
          data = fs.readFileSync(full);
        } catch (error) {
          throw new SshTransportError(`Remote helper response is missing ${ref}: ${error.message}`, {
            code: 'invalid-response',
            cause: error,
          });
        }
        const expected = ref.split('/')[1];
        const actual = createHash('sha256').update(data).digest('hex');
        if (actual !== expected) {
          throw new SshTransportError(
            `Fetched object ${ref} failed sha256 verification (content hash is ${actual})`,
            { code: 'invalid-response' },
          );
        }
        result.set(ref, data);
      }
      return result;
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  /** Apply server-side cleanup suggestions; returns {cleanup, state}. */
  async cleanup() {
    await this._ensureHelper();
    const result = await this._exec(this._helperCommand('cleanup', { apply: true }), {
      context: 'cleanup',
    });
    if (result.code !== 0) throw this._remoteFailure(result, 'cleanup');
    let parsed;
    try {
      parsed = JSON.parse(result.stdout.toString('utf8'));
    } catch (error) {
      throw new SshTransportError(`Remote helper returned invalid JSON (cleanup): ${error.message}`, {
        code: 'invalid-response',
        cause: error,
      });
    }
    if (!isPlainObject(parsed) || parsed.ok !== true || !isPlainObject(parsed.cleanup)) {
      throw new SshTransportError('Remote helper returned an invalid cleanup response', {
        code: 'invalid-response',
      });
    }
    if (!Array.isArray(parsed.cleanup.sessions) || !Array.isArray(parsed.cleanup.files)) {
      throw new SshTransportError('Remote helper cleanup response is missing sessions/files lists', {
        code: 'invalid-response',
      });
    }
    const state = this._validateStateValue(parsed.state, 'cleanup');
    return { cleanup: parsed.cleanup, state };
  }

  // -- upload input validation (local, before any SSH) ----------------------

  _validateUploadInputs(input) {
    if (!isPlainObject(input)) throw invalidArgument('upload input must be an object');
    const { manifest, objects = [] } = input;
    if (!isPlainObject(manifest)) throw invalidArgument('upload manifest must be an object');
    if (manifest.schema !== CLIENT_SCHEMA) {
      throw invalidArgument(`upload manifest schema must be "${CLIENT_SCHEMA}"`);
    }
    if (typeof manifest.clientId !== 'string' || !CLIENT_ID_RE.test(manifest.clientId)) {
      throw invalidArgument('upload manifest clientId is invalid');
    }
    if (manifest.channel !== this.channel) {
      throw invalidArgument(
        `upload manifest channel ${JSON.stringify(manifest.channel)} does not match transport channel "${this.channel}"`,
      );
    }
    if (!isPlainObject(manifest.sessions) || !isPlainObject(manifest.files)) {
      throw invalidArgument('upload manifest sessions/files must be objects');
    }
    const required = new Map();
    for (const kind of ['sessions', 'files']) {
      for (const [record, entry] of Object.entries(manifest[kind])) {
        if (record === '' || hasControlChars(record)) {
          throw invalidArgument(`upload manifest ${kind} key is invalid`);
        }
        if (!isPlainObject(entry)) {
          throw invalidArgument(`upload manifest ${kind} entry for ${record} must be an object`);
        }
        if (typeof entry.sha256 !== 'string' || !SHA_RE.test(entry.sha256)) {
          throw invalidArgument(`upload manifest ${kind} entry for ${record} has an invalid sha256`);
        }
        if (!Number.isSafeInteger(entry.size) || entry.size < 0) {
          throw invalidArgument(`upload manifest ${kind} entry for ${record} has an invalid size`);
        }
        if (kind === 'sessions' && entry.title !== undefined && typeof entry.title !== 'string') {
          throw invalidArgument(`upload manifest session ${record} title must be a string`);
        }
        const key = `${kind}/${entry.sha256}`;
        const existing = required.get(key);
        if (existing && existing.size !== entry.size) {
          throw invalidArgument(`upload manifest entries for ${key} disagree on size`);
        }
        if (!existing) required.set(key, { size: entry.size });
      }
    }
    // Attachments are an optional additive section keyed by content hash. Old
    // manifests without it are valid; such uploads simply carry no attachment
    // objects.
    if (manifest.attachments !== undefined) {
      if (!isPlainObject(manifest.attachments)) {
        throw invalidArgument('upload manifest attachments must be an object');
      }
      for (const [sha, entry] of Object.entries(manifest.attachments)) {
        if (!SHA_RE.test(sha)) {
          throw invalidArgument(`upload manifest attachment key ${JSON.stringify(sha)} must be 64 lowercase hex characters`);
        }
        if (!isPlainObject(entry)) {
          throw invalidArgument(`upload manifest attachment ${sha} entry must be an object`);
        }
        if (!Number.isSafeInteger(entry.size) || entry.size < 0) {
          throw invalidArgument(`upload manifest attachment ${sha} has an invalid size`);
        }
        required.set(`attachments/${sha}`, { size: entry.size });
      }
    }

    if (!Array.isArray(objects)) throw invalidArgument('upload objects must be an array');
    const normalizedObjects = [];
    const seen = new Set();
    for (const object of objects) {
      if (!isPlainObject(object)) throw invalidArgument('upload object entries must be objects');
      const { kind, sha256 } = object;
      if (!OBJECT_KINDS.includes(kind)) {
        throw invalidArgument(`upload object kind must be "sessions", "files" or "attachments" (got ${JSON.stringify(kind)})`);
      }
      if (typeof sha256 !== 'string' || !SHA_RE.test(sha256)) {
        throw invalidArgument('upload object sha256 must be 64 lowercase hex characters');
      }
      let data;
      if (Buffer.isBuffer(object.data)) data = object.data;
      else if (object.data instanceof Uint8Array) {
        data = Buffer.from(object.data.buffer, object.data.byteOffset, object.data.byteLength);
      } else {
        throw invalidArgument(`upload object ${kind}/${sha256} data must be a Buffer`);
      }
      const key = `${kind}/${sha256}`;
      if (seen.has(key)) throw invalidArgument(`upload objects contain duplicate ${key}`);
      seen.add(key);
      const req = required.get(key);
      if (!req) throw invalidArgument(`upload object ${key} is not referenced by the manifest`);
      if (data.length !== req.size) {
        throw invalidArgument(`upload object ${key} has ${data.length} bytes but the manifest says ${req.size}`);
      }
      const actual = createHash('sha256').update(data).digest('hex');
      if (actual !== sha256) {
        throw invalidArgument(`upload object ${key} failed sha256 verification (data hash is ${actual})`);
      }
      normalizedObjects.push({ kind, sha256, data });
    }

    let manifestBytes;
    try {
      manifestBytes = Buffer.from(JSON.stringify(manifest), 'utf8');
    } catch (error) {
      throw invalidArgument(`upload manifest is not JSON-serializable: ${error.message}`);
    }
    if (manifestBytes.length > MAX_MANIFEST_BYTES) {
      throw invalidArgument(`upload manifest is too large (${manifestBytes.length} bytes; max ${MAX_MANIFEST_BYTES})`);
    }
    return { manifestBytes, objects: normalizedObjects };
  }
}
