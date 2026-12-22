/**
 * SSH transport + server helper tests.
 *
 * Pure tests (constructor/argv/quoting/validation/error mapping) always run:
 *   node --test test/ssh-transport.test.mjs
 *
 * Live tests talk to the real `ch` host with a throw-away root created under
 * /tmp (never the production `~/.dsh-lan-sync-hub` root) and are skipped
 * unless DSH_SSH_LIVE=1:
 *   $env:DSH_SSH_LIVE='1'; node --test test/ssh-transport.test.mjs
 *
 * Optional overrides: DSH_SSH_LIVE_TARGET (default `ch`),
 * DSH_SSH_LIVE_KEY (default `~/.ssh/id_ed25519_dsh_hub`; set empty to use the
 * SSH agent). No keys or secrets are stored in this file.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SshHubTransport, SshTransportError } from '../lib/ssh.js';

const SHA_ZERO = '0'.repeat(64);
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const SSH_BASE_ARGS = ['-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'ConnectTimeout=15'];

const LIVE = process.env.DSH_SSH_LIVE === '1';
const LIVE_TARGET = process.env.DSH_SSH_LIVE_TARGET || 'ch';
const LIVE_KEY = process.env.DSH_SSH_LIVE_KEY === undefined ? '~/.ssh/id_ed25519_dsh_hub' : process.env.DSH_SSH_LIVE_KEY;
const LIVE_SKIP = LIVE ? false : 'set DSH_SSH_LIVE=1 to run live SSH tests';

function expandHome(value) {
  if (value === '~') return os.homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(os.homedir(), value.slice(2));
  return value;
}

function expectTransportError(code, pattern) {
  return (error) => {
    assert.ok(
      error instanceof SshTransportError,
      `expected SshTransportError, got ${error?.name ?? typeof error}: ${error?.message ?? error}`,
    );
    assert.equal(error.code, code);
    if (pattern !== undefined) assert.match(error.message, pattern);
    return true;
  };
}

const CLIENT_SCHEMA = 'dsh-lan-sync/client@1';
const HUB_SCHEMA = 'dsh-lan-sync/hub@1';
const STATE_SCHEMA = 'dsh-lan-sync/state@1';

function validManifest(overrides = {}) {
  return {
    schema: CLIENT_SCHEMA,
    clientId: 'client-1',
    name: 'Tester',
    platform: 'win32',
    workspaceTitle: 'Workspace',
    channel: 'chan',
    updatedAt: new Date().toISOString(),
    sessions: {},
    files: {},
    ...overrides,
  };
}

function validState(overrides = {}) {
  return {
    schema: STATE_SCHEMA,
    helperVersion: '1.1.0',
    channel: 'default',
    serverTime: '2026-01-01T00:00:00.000Z',
    clients: {},
    catalog: { schema: HUB_SCHEMA, sessions: {}, files: {}, attachments: {} },
    suggestions: { ready: false, sessions: [], files: [] },
    stats: {
      clients: 0,
      sessions: 0,
      files: 0,
      attachments: 0,
      sessionVersions: 0,
      fileVersions: 0,
      objects: 0,
      bytes: 0,
      sessionBytes: 0,
      fileBytes: 0,
      attachmentBytes: 0,
    },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// pure tests
// ---------------------------------------------------------------------------

test('constructor builds the ssh argv without shell interpolation', () => {
  const plain = new SshHubTransport({ keyPath: null });
  assert.deepEqual(plain._sshArgs('echo hi'), [
    ...SSH_BASE_ARGS,
    'ch',
    'echo hi',
  ]);
  assert.ok(!plain._sshArgs('x').some((arg) => /StrictHostKeyChecking|UserKnownHostsFile|PubkeyAuthentication=no/.test(arg)));

  const custom = new SshHubTransport({ target: 'backup@hub', port: 2222, keyPath: null });
  assert.deepEqual(custom._sshArgs('true'), [
    ...SSH_BASE_ARGS,
    '-p',
    '2222',
    'backup@hub',
    'true',
  ]);
  // Port 22 is the default and must not add -p.
  assert.ok(!plain._sshArgs('x').includes('-p'));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ssh-test-'));
  try {
    const key = path.join(dir, 'id_test');
    fs.writeFileSync(key, 'not-a-real-key');
    const withKey = new SshHubTransport({ keyPath: key });
    assert.deepEqual(withKey._sshArgs('true'), [
      ...SSH_BASE_ARGS,
      '-i',
      key,
      'ch',
      'true',
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ~ expansion uses the local home; a missing identity fails clearly.
  const missing = new SshHubTransport({ keyPath: '~/dsh-hub-key-that-does-not-exist' });
  assert.throws(
    () => missing._sshArgs('true'),
    expectTransportError('ssh-failed', new RegExp(path.join(os.homedir(), 'dsh-hub-key-that-does-not-exist').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))),
  );
});

test('constructor rejects unsafe or malformed options synchronously', () => {
  const cases = [
    ['channel "."', { channel: '.' }, /channel must be/],
    ['channel ".."', { channel: '..' }, /channel must be/],
    ['channel slash', { channel: 'a/b' }, /channel must be/],
    ['channel space', { channel: 'a b' }, /channel must be/],
    ['channel too long', { channel: 'x'.repeat(65) }, /channel must be/],
    ['channel unicode', { channel: '通道' }, /channel must be/],
    ['root empty', { remoteRoot: '' }, /remoteRoot must be/],
    ['root filesystem root', { remoteRoot: '/' }, /remoteRoot must not be the filesystem root/],
    ['root single quote', { remoteRoot: "~/a'b" }, /quote characters/],
    ['root double quote', { remoteRoot: '~/a"b' }, /quote characters/],
    ['root control char', { remoteRoot: '~/a\nb' }, /control characters/],
    ['target option injection', { target: '-oProxyCommand=sh' }, /must not start with "-"/],
    ['target whitespace', { target: 'a b' }, /whitespace/],
    ['target empty', { target: '' }, /non-empty/],
    ['port zero', { port: 0 }, /port must be/],
    ['port too high', { port: 70000 }, /port must be/],
    ['port non-numeric', { port: 'abc' }, /port must be/],
    ['port fractional', { port: 2.5 }, /port must be/],
    ['helperPath outside home', { helperPath: '/tmp/hub.py' }, /directly under \$HOME/],
    ['helperPath nested', { helperPath: '~/sub/hub.py' }, /directly under \$HOME/],
    ['helperPath quotes', { helperPath: "~/hub'x.py" }, /quotes/],
    ['keyPath option injection', { keyPath: '-i' }, /must not start with "-"/],
    ['keyPath control char', { keyPath: 'a\nb' }, /control characters/],
    ['timeout zero', { timeoutMs: 0 }, /timeoutMs/],
    ['timeout negative', { timeoutMs: -1 }, /timeoutMs/],
    ['timeout non-number', { timeoutMs: '1000' }, /timeoutMs/],
    ['sshBin empty', { sshBin: '' }, /sshBin/],
    ['tarBin blank', { tarBin: '  ' }, /tarBin/],
  ];
  for (const [label, options, pattern] of cases) {
    assert.throws(
      () => new SshHubTransport(options),
      expectTransportError('invalid-argument', pattern),
      label,
    );
  }
  // Defaults, ~/$HOME helper paths and hyphen-leading channels are valid.
  assert.equal(new SshHubTransport({ helperPath: '~/.custom-hub.py', keyPath: null }).helperName, '.custom-hub.py');
  assert.equal(new SshHubTransport({ helperPath: '$HOME/.custom-hub.py', keyPath: null }).helperName, '.custom-hub.py');
  assert.equal(new SshHubTransport({ channel: '-channel-1', keyPath: null }).channel, '-channel-1');
});

test('remote helper commands keep every value shell-quoted', () => {
  const transport = new SshHubTransport({
    keyPath: null,
    remoteRoot: '~/hub root/with space',
    channel: '-chan-1',
    helperPath: '~/custom-hub.py',
  });
  assert.equal(
    transport._helperCommand('state'),
    `python3 "$HOME"/'custom-hub.py' --root='~/hub root/with space' --channel='-chan-1' state`,
  );
  assert.equal(
    transport._helperCommand('cleanup', { apply: true }),
    `python3 "$HOME"/'custom-hub.py' --root='~/hub root/with space' --channel='-chan-1' cleanup --apply`,
  );
  const install = transport._installCommand();
  assert.match(install, /^umask 077; tmp="\$HOME"\/'custom-hub\.py\.tmp\.'\$\$; trap 'rm -f "\$tmp"' EXIT; cat > "\$tmp" && chmod 600 "\$tmp" && mv -f "\$tmp" "\$HOME"\/'custom-hub\.py'$/);
  // The target is a single argv element, never part of the remote command.
  const args = transport._sshArgs(transport._helperCommand('state'));
  assert.equal(args.at(-2), 'ch');
  assert.equal(args.at(-1), transport._helperCommand('state'));
});

test('remote helper command defaults target the production layout without embedding data', () => {
  const transport = new SshHubTransport({ keyPath: null });
  const command = transport._helperCommand('upload');
  assert.match(command, /--root='~\/\.dsh-lan-sync-hub'/);
  assert.match(command, /--channel='default'/);
  assert.match(command, /upload$/);
  // Manifest content is never passed on the command line.
  assert.ok(!command.includes('manifest'));
});

test('upload tar disables macOS AppleDouble metadata', () => {
  const transport = new SshHubTransport({ keyPath: null });
  const attachmentsSha = 'a'.repeat(64);
  assert.deepEqual(
    transport._tarCreateArgs('/tmp/upload-1', ['manifest.json', `objects/attachments/${attachmentsSha}`]),
    ['-C', '/tmp/upload-1', '-cf', '-', 'manifest.json', `objects/attachments/${attachmentsSha}`],
  );
  // Explicit file entries only: no `.` / directory walk that could sweep in
  // stray `._*` sidecar files.
  assert.ok(!transport._tarCreateArgs('/tmp/upload-1', ['manifest.json']).includes('.'));
  assert.ok(!transport._tarCreateArgs('/tmp/upload-1', ['manifest.json']).includes('./'));

  // macOS Node-created files carry com.apple.provenance; bsdtar turns xattrs
  // into `._<name>` AppleDouble members unless COPYFILE_DISABLE is set.
  // (Verified on laptop macOS bsdtar 3.5.3: COPYFILE_DISABLE=1 prevents them;
  // --no-xattrs alone does not.) The override must win even if the host env
  // carries a different value, and must not mutate process.env.
  const previous = process.env.COPYFILE_DISABLE;
  try {
    process.env.COPYFILE_DISABLE = '0';
    const env = transport._tarCreateEnv();
    assert.equal(env.COPYFILE_DISABLE, '1');
    assert.equal(process.env.COPYFILE_DISABLE, '0');
    assert.ok(Object.keys(env).length >= Object.keys(process.env).length);
    process.env.COPYFILE_DISABLE = '';
    assert.equal(transport._tarCreateEnv().COPYFILE_DISABLE, '1');
  } finally {
    if (previous === undefined) delete process.env.COPYFILE_DISABLE;
    else process.env.COPYFILE_DISABLE = previous;
  }
  // The child env is a copy, so other variables survive.
  const env = transport._tarCreateEnv();
  assert.notEqual(env, process.env);
  assert.equal(env.COPYFILE_DISABLE, '1');
});

test('helper source missing -> helper-missing before any SSH', async () => {
  const transport = new SshHubTransport({
    keyPath: null,
    sshBin: path.join(os.tmpdir(), 'dsh-hub-no-such-ssh-binary'),
    helperSource: path.join(os.tmpdir(), 'dsh-hub-no-such-helper-source.py'),
  });
  await assert.rejects(() => transport.state(), expectTransportError('helper-missing', /helper source not found/i));
});

test('missing ssh binary -> ssh-failed', async () => {
  const transport = new SshHubTransport({
    keyPath: null,
    sshBin: path.join(os.tmpdir(), `dsh-hub-no-such-ssh-${Date.now()}`),
  });
  await assert.rejects(() => transport.state(), expectTransportError('ssh-failed', /Failed to start SSH/));
});

test('remote failure mapping covers ssh/helper/python/missing-helper errors', () => {
  const transport = new SshHubTransport({ keyPath: null });

  const sshFailed = transport._remoteFailure({ code: 255, stderr: 'Permission denied (publickey).' }, 'state');
  assert.equal(sshFailed.code, 'ssh-failed');
  assert.match(sshFailed.message, /Permission denied \(publickey\)/);
  assert.equal(sshFailed.stderr, 'Permission denied (publickey).');

  const auth = transport._remoteFailure(
    { code: 255, stderr: 'backup@hub: Permission denied (publickey).\r\n' },
    'upload',
  );
  assert.equal(auth.code, 'ssh-failed');
  assert.equal(auth.stderr, 'backup@hub: Permission denied (publickey).');

  const helper = transport._remoteFailure({ code: 2, stderr: 'error: invalid sha256\n' }, 'upload');
  assert.equal(helper.code, 'helper-failed');
  assert.match(helper.message, /Remote helper failed \(upload\): error: invalid sha256/);
  assert.equal(helper.stderr, 'error: invalid sha256');

  const noPython = transport._remoteFailure({ code: 127, stderr: 'bash: python3: command not found\n' }, 'state');
  assert.equal(noPython.code, 'helper-failed');
  assert.match(noPython.message, /python3 is not available on ch/);

  const missing = transport._remoteFailure(
    { code: 2, stderr: "python3: can't open file '/home/gene/.dsh-lan-sync-hub.py': [Errno 2] No such file or directory\n" },
    'state',
  );
  assert.equal(missing.code, 'helper-missing');
  assert.match(missing.message, /Remote helper is missing/);

  const signal = transport._remoteFailure({ code: null, signal: 'SIGKILL', stderr: '' }, 'fetch');
  assert.equal(signal.code, 'ssh-failed');
  assert.match(signal.message, /SIGKILL/);
});

test('state parsing rejects malformed or foreign responses', () => {
  const transport = new SshHubTransport({ keyPath: null });
  const state = validState();
  assert.deepEqual(transport._parseState(JSON.stringify(state), 'state'), state);
  assert.deepEqual(transport._parseState(Buffer.from(JSON.stringify(state), 'utf8'), 'state'), state);

  for (const [label, raw, pattern] of [
    ['bad JSON', 'not-json', /invalid JSON/],
    ['wrong schema', JSON.stringify(validState({ schema: 'dsh-lan-sync/state@2' })), /unexpected schema/],
    ['wrong channel', JSON.stringify(validState({ channel: 'other' })), /does not match/],
    ['missing stats', JSON.stringify({ ...validState(), stats: undefined }), /missing clients\/catalog/],
    ['not object', JSON.stringify([]), /not a JSON object/],
    ['missing helperVersion', JSON.stringify({ ...validState(), helperVersion: 3 }), /missing helperVersion/],
  ]) {
    assert.throws(
      () => transport._parseState(raw, 'state'),
      expectTransportError('invalid-response', pattern),
      label,
    );
  }
});

test('fetch validates refs before touching SSH', async () => {
  const transport = new SshHubTransport({
    keyPath: null,
    channel: 'chan',
    sshBin: path.join(os.tmpdir(), 'dsh-hub-no-such-ssh-binary'),
  });
  for (const refs of [
    undefined,
    'sessions/x',
    {},
    ['sessions/xyz'],
    [`files/${'A'.repeat(64)}`],
    [`attachments/${'A'.repeat(64)}`],
    ['sessions/' + 'a'.repeat(63)],
    [`attachments/${'a'.repeat(63)}`],
    [`other/${'a'.repeat(64)}`],
    [`../sessions/${'a'.repeat(64)}`],
  ]) {
    await assert.rejects(() => transport.fetch(refs), expectTransportError('invalid-argument'));
  }
  const empty = await transport.fetch([]);
  assert.ok(empty instanceof Map);
  assert.equal(empty.size, 0);
});

test('upload validates manifest and object inputs before touching SSH', async () => {
  const transport = new SshHubTransport({
    keyPath: null,
    channel: 'chan',
    sshBin: path.join(os.tmpdir(), 'dsh-hub-no-such-ssh-binary'),
  });
  const data = Buffer.from('abc');
  const dsha = sha256(data);
  const sessionManifest = (entry, extra = {}) =>
    validManifest({ sessions: { 'session-1': entry }, ...extra });

  const cases = [
    ['no input', undefined, /upload input must be an object/],
    ['manifest not object', { manifest: null, objects: [] }, /manifest must be an object/],
    ['wrong schema', { manifest: validManifest({ schema: 'x' }), objects: [] }, /schema must be/],
    ['bad clientId', { manifest: validManifest({ clientId: '../evil' }), objects: [] }, /clientId is invalid/],
    ['channel mismatch', { manifest: validManifest({ channel: 'other' }), objects: [] }, /does not match transport channel/],
    ['sessions not object', { manifest: validManifest({ sessions: [] }), objects: [] }, /sessions\/files must be objects/],
    ['files not object', { manifest: validManifest({ files: null }), objects: [] }, /sessions\/files must be objects/],
    ['bad key', { manifest: sessionManifest({ sha256: dsha, size: 3 }, { sessions: { 'bad\nkey': { sha256: dsha, size: 3 } } }), objects: [] }, /key is invalid/],
    ['bad sha', { manifest: sessionManifest({ sha256: 'xyz', size: 3 }), objects: [] }, /invalid sha256/],
    ['negative size', { manifest: sessionManifest({ sha256: dsha, size: -1 }), objects: [] }, /invalid size/],
    ['fractional size', { manifest: sessionManifest({ sha256: dsha, size: 1.5 }), objects: [] }, /invalid size/],
    ['bad title', { manifest: sessionManifest({ sha256: dsha, size: 3, title: 7 }), objects: [] }, /title must be a string/],
    ['size disagreement', { manifest: validManifest({ sessions: { a: { sha256: dsha, size: 3 }, b: { sha256: dsha, size: 4 } } }), objects: [] }, /disagree on size/],
    ['objects not array', { manifest: validManifest(), objects: {} }, /objects must be an array/],
    ['object kind', { manifest: sessionManifest({ sha256: dsha, size: 3 }), objects: [{ kind: 'other', sha256: dsha, data }] }, /kind must be/],
    ['object sha', { manifest: sessionManifest({ sha256: dsha, size: 3 }), objects: [{ kind: 'sessions', sha256: 'xyz', data }] }, /sha256 must be 64/],
    ['object data not Buffer', { manifest: sessionManifest({ sha256: dsha, size: 3 }), objects: [{ kind: 'sessions', sha256: dsha, data: 'abc' }] }, /data must be a Buffer/],
    ['object unreferenced', { manifest: validManifest(), objects: [{ kind: 'sessions', sha256: dsha, data }] }, /not referenced by the manifest/],
    ['object hash mismatch', { manifest: sessionManifest({ sha256: dsha, size: 3 }), objects: [{ kind: 'sessions', sha256: dsha, data: Buffer.from('abd') }] }, /failed sha256 verification/],
    ['object size mismatch', { manifest: sessionManifest({ sha256: dsha, size: 2 }), objects: [{ kind: 'sessions', sha256: dsha, data }] }, /has 3 bytes but the manifest says 2/],
    ['duplicate object', { manifest: sessionManifest({ sha256: dsha, size: 3 }), objects: [{ kind: 'sessions', sha256: dsha, data }, { kind: 'sessions', sha256: dsha, data }] }, /duplicate/],
    ['extra object after valid', { manifest: sessionManifest({ sha256: dsha, size: 3 }), objects: [{ kind: 'sessions', sha256: dsha, data }, { kind: 'sessions', sha256: sha256(Buffer.from('other')), data: Buffer.from('other') }] }, /not referenced by the manifest/],
    ['attachments not object', { manifest: validManifest({ attachments: [] }), objects: [] }, /attachments must be an object/],
    ['attachments null', { manifest: validManifest({ attachments: null }), objects: [] }, /attachments must be an object/],
    ['attachment bad key', { manifest: validManifest({ attachments: { xyz: { size: 3 } } }), objects: [] }, /attachment key .* must be 64/],
    ['attachment entry not object', { manifest: validManifest({ attachments: { [dsha]: 3 } }), objects: [] }, /attachment .* entry must be an object/],
    ['attachment bad size', { manifest: validManifest({ attachments: { [dsha]: { size: -1 } } }), objects: [] }, /attachment .* invalid size/],
    ['attachment object unreferenced', { manifest: validManifest(), objects: [{ kind: 'attachments', sha256: dsha, data }] }, /not referenced by the manifest/],
    ['attachment object hash mismatch', { manifest: validManifest({ attachments: { [dsha]: { size: 3 } } }), objects: [{ kind: 'attachments', sha256: dsha, data: Buffer.from('abd') }] }, /failed sha256 verification/],
    ['attachment object size mismatch', { manifest: validManifest({ attachments: { [dsha]: { size: 2 } } }), objects: [{ kind: 'attachments', sha256: dsha, data }] }, /has 3 bytes but the manifest says 2/],
  ];
  for (const [label, input, pattern] of cases) {
    await assert.rejects(() => transport.upload(input), expectTransportError('invalid-argument', pattern), label);
  }

  // A locally valid input is accepted by transport-side validation.
  const manifest = sessionManifest({ sha256: dsha, size: 3 });
  const checked = transport._validateUploadInputs({ manifest, objects: [{ kind: 'sessions', sha256: dsha, data }] });
  assert.equal(checked.objects.length, 1);
  assert.equal(checked.objects[0].sha256, dsha);
  assert.deepEqual(JSON.parse(checked.manifestBytes.toString('utf8')), manifest);

  // Attachments: an old manifest without the section stays valid; a manifest
  // referencing a locally present attachment accepts its object, and an
  // attachment object needs a manifest reference.
  const oldManifest = validManifest();
  assert.equal('attachments' in oldManifest, false);
  assert.equal(transport._validateUploadInputs({ manifest: oldManifest, objects: [] }).objects.length, 0);
  const attachmentManifest = validManifest({ attachments: { [dsha]: { size: 3 } } });
  const withAttachment = transport._validateUploadInputs({
    manifest: attachmentManifest,
    objects: [{ kind: 'attachments', sha256: dsha, data }],
  });
  assert.equal(withAttachment.objects.length, 1);
  assert.equal(withAttachment.objects[0].kind, 'attachments');
  assert.deepEqual(JSON.parse(withAttachment.manifestBytes.toString('utf8')).attachments, { [dsha]: { size: 3 } });
  // A manifest may reference an attachment already in the server store
  // without re-sending its bytes; the helper checks the store.
  assert.equal(
    transport._validateUploadInputs({ manifest: attachmentManifest, objects: [] }).objects.length,
    0,
  );
});

// ---------------------------------------------------------------------------
// live tests (DSH_SSH_LIVE=1)
// ---------------------------------------------------------------------------

/** Expand ~ for the optional key-path override. */
function liveSshArgs(command) {
  const args = [...SSH_BASE_ARGS];
  if (LIVE_KEY) args.push('-i', expandHome(LIVE_KEY));
  args.push(LIVE_TARGET, command);
  return args;
}

function liveTransport(root, channel, extra = {}) {
  return new SshHubTransport({
    target: LIVE_TARGET,
    keyPath: LIVE_KEY || null,
    remoteRoot: root,
    channel,
    ...extra,
  });
}

/**
 * Create a throw-away remote root under /tmp, run fn(root), and always remove
 * it. The root must match the mktemp pattern before anything is deleted.
 */
async function withLiveRoot(fn) {
  const root = execFileSync('ssh', liveSshArgs('mktemp -d /tmp/dsh-hub-test-XXXXXX'), {
    encoding: 'utf8',
  }).trim();
  if (!/^\/tmp\/dsh-hub-test-[A-Za-z0-9]+$/.test(root)) {
    throw new Error(`refusing to use unexpected live test root: ${JSON.stringify(root)}`);
  }
  try {
    return await fn(root);
  } finally {
    try {
      execFileSync('ssh', liveSshArgs(`rm -rf -- '${root}'`), { stdio: 'ignore' });
    } catch {
      // Best effort; the temp root is under /tmp.
    }
  }
}

function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/** Build a minimal ustar archive for helper-side safety tests. */
function tarHeader({ name, size = 0, type = '0', linkname = '', mode = 0o644 }) {
  const block = Buffer.alloc(512);
  const write = (offset, length, value) => {
    const bytes = Buffer.from(value, 'utf8');
    if (bytes.length > length) throw new Error(`tar header field too long: ${value}`);
    bytes.copy(block, offset);
  };
  write(0, 100, name);
  write(100, 8, `${mode.toString(8).padStart(7, '0')}\0`);
  write(108, 8, '0000000\0');
  write(116, 8, '0000000\0');
  write(124, 12, `${size.toString(8).padStart(11, '0')}\0`);
  write(136, 12, '00000000000\0');
  write(148, 8, '        ');
  write(156, 1, type);
  write(157, 100, linkname);
  write(257, 6, 'ustar\0');
  write(263, 2, '00');
  let sum = 0;
  for (const byte of block) sum += byte;
  write(148, 8, `${sum.toString(8).padStart(6, '0')}\0 `);
  return block;
}

function buildTar(entries) {
  const parts = [];
  for (const entry of entries) {
    const type = entry.type ?? '0';
    const data = entry.data === undefined ? Buffer.alloc(0) : Buffer.from(entry.data);
    parts.push(
      tarHeader({
        name: entry.name,
        type,
        linkname: entry.linkname ?? '',
        size: type === '0' ? data.length : 0,
        mode: entry.mode ?? (type === '5' ? 0o755 : 0o644),
      }),
    );
    if (type === '0') {
      parts.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad) parts.push(Buffer.alloc(pad));
    }
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

function runHelperRaw(transport, command, { input, channel } = {}) {
  const cmd =
    channel === undefined || channel === transport.channel
      ? transport._helperCommand(command)
      : `python3 ${transport._helperRef()} --root=${shQuote(transport.remoteRoot)} --channel=${shQuote(channel)} ${command}`;
  return spawnSync('ssh', [...transport._sshArgs(cmd)], {
    input,
    maxBuffer: 64 * 1024 * 1024,
  });
}

async function stateSnapshot(transport) {
  const state = await transport.state();
  return JSON.stringify({ catalog: state.catalog, clients: state.clients, stats: state.stats });
}

test('live: transport lifecycle (test/state/upload/fetch/cleanup) against ch with a temp root', { skip: LIVE_SKIP, timeout: 180_000 }, async () => {
  await withLiveRoot(async (root) => {
    const channel = 'itest';
    const transport = liveTransport(root, channel);

    // -- connection test and empty state
    const tested = await transport.test();
    assert.equal(tested.ok, true);
    assert.equal(tested.hostname, 'ch');
    assert.match(tested.python, /^\d+\.\d+\.\d+/);
    assert.equal(tested.helperVersion, '1.1.0');
    assert.equal(tested.state.channel, channel);
    assert.deepEqual(tested.state.clients, {});
    assert.equal(tested.state.catalog.schema, HUB_SCHEMA);
    assert.deepEqual(tested.state.catalog.attachments, {});
    assert.equal(tested.state.suggestions.ready, false);
    assert.equal(tested.state.stats.sessions, 0);
    assert.equal(tested.state.stats.attachments, 0);
    assert.equal(tested.state.stats.attachmentBytes, 0);

    const makeSession = (id, title, prompt) => {
      const text =
        [
          JSON.stringify({ version: 1, id, createdAt: 1766400000000, cwd: 'C:/work/ws', title }),
          JSON.stringify({ type: 'session/title', text: title }),
          JSON.stringify({ type: 'message', role: 'user', text: prompt }),
        ].join('\n') + '\n';
      const data = Buffer.from(text, 'utf8');
      return { sha256: sha256(data), size: data.length, data, title };
    };
    const held = makeSession('session-held', 'Held 会话', 'keep me');
    const orphan1 = makeSession('session-orphan', 'Orphan v1', 'old');
    const orphan2 = makeSession('session-orphan', 'Orphan v2 标题', 'new content');
    const multi1 = makeSession('session-multi', 'Multi v1', 'first');
    const multi2 = makeSession('session-multi', 'Multi v2', 'second');
    const fileHeldData = Buffer.from('keep this file\n');
    const fileOrphanData = Buffer.from('orphan file bytes\n');
    const fileHeld = { path: 'docs/保留 file.txt', sha256: sha256(fileHeldData), size: fileHeldData.length, data: fileHeldData };
    const fileOrphan = { path: 'docs/孤 file.txt', sha256: sha256(fileOrphanData), size: fileOrphanData.length, data: fileOrphanData };
    const attachmentData = Buffer.from('attachment-object-bytes-for-hub-test\n', 'utf8');
    const attachment = {
      sha256: sha256(attachmentData),
      size: attachmentData.length,
      data: attachmentData,
    };
    const attachmentEntry = { [attachment.sha256]: { size: attachment.size } };
    const entry = (record) => ({ sha256: record.sha256, size: record.size, ...(record.title ? { title: record.title } : {}) });
    const fileEntry = (file) => ({ sha256: file.sha256, size: file.size });
    const obj = (kind, record) => ({ kind, sha256: record.sha256, data: record.data });
    const manifest = (clientId, name, sessions, files, attachments) => ({
      schema: CLIENT_SCHEMA,
      clientId,
      name,
      platform: 'win32',
      workspaceTitle: '测试工作区',
      channel,
      updatedAt: new Date().toISOString(),
      sessions,
      files,
      ...(attachments === undefined ? {} : { attachments }),
    });

    // -- client A registers held/orphan/multi, two files and one attachment
    let state = await transport.upload({
      manifest: manifest('client-a', 'Workstation', {
        'session-held': entry(held),
        'session-orphan': entry(orphan1),
        'session-multi': entry(multi1),
      }, {
        [fileHeld.path]: fileEntry(fileHeld),
        [fileOrphan.path]: fileEntry(fileOrphan),
      }, attachmentEntry),
      objects: [obj('sessions', held), obj('sessions', orphan1), obj('sessions', multi1), obj('files', fileHeld), obj('files', fileOrphan), obj('attachments', attachment)],
    });
    assert.equal(state.clients['client-a'].name, 'Workstation');
    assert.equal(state.suggestions.ready, false);
    assert.equal(state.suggestions.sessions.length, 0);
    assert.equal(state.catalog.sessions['session-orphan'][orphan1.sha256].title, 'Orphan v1');
    assert.equal(state.catalog.sessions['session-orphan'][orphan1.sha256].size, orphan1.size);
    assert.equal(state.catalog.attachments[attachment.sha256].size, attachment.size);
    assert.match(state.catalog.attachments[attachment.sha256].addedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.deepEqual(
      { sessions: state.stats.sessions, files: state.stats.files, attachments: state.stats.attachments, sessionVersions: state.stats.sessionVersions, fileVersions: state.stats.fileVersions, objects: state.stats.objects, bytes: state.stats.bytes, attachmentBytes: state.stats.attachmentBytes },
      { sessions: 3, files: 2, attachments: 1, sessionVersions: 3, fileVersions: 2, objects: 6, bytes: held.size + orphan1.size + multi1.size + fileHeld.size + fileOrphan.size + attachment.size, attachmentBytes: attachment.size },
    );

    // -- cleanup is refused while fewer than two clients are registered
    await assert.rejects(() => transport.cleanup(), expectTransportError('helper-failed', /at least 2 registered clients/));

    // -- a manifest record with no object bytes in store/tar is rejected by the helper
    const beforeBadUpload = await stateSnapshot(transport);
    await assert.rejects(
      () =>
        transport.upload({
          manifest: manifest('client-a', 'Workstation', { 'session-ghost': { sha256: SHA_ZERO, size: 1 } }, {}),
          objects: [],
        }),
      expectTransportError('helper-failed', /missing object sessions\//),
    );
    assert.equal(await stateSnapshot(transport), beforeBadUpload);

    // -- client B holds held + multi v1 + file-held and sends no new objects
    state = await transport.upload({
      manifest: manifest('client-b', 'Chy', {
        'session-held': entry(held),
        'session-multi': entry(multi1),
      }, {
        [fileHeld.path]: fileEntry(fileHeld),
      }),
      objects: [],
    });
    assert.equal(state.stats.clients, 2);
    assert.equal(state.suggestions.ready, true);
    assert.equal(state.suggestions.sessions.length, 0);
    assert.equal(state.suggestions.files.length, 0);
    assert.ok(state.catalog.sessions['session-multi'][multi1.sha256], 'client B may reference objects already in the store');
    // Client B used an old-style manifest without `attachments`; it is stored
    // as sent and the attachment catalog/object is retained.
    assert.equal('attachments' in state.clients['client-b'], false);
    assert.ok(state.catalog.attachments[attachment.sha256]);
    assert.equal(state.stats.attachments, 1);

    // -- A uploads new versions and drops file-orphan; the manifest still
    //    references the attachment already in the catalog (no tar bytes).
    state = await transport.upload({
      manifest: manifest('client-a', 'Workstation', {
        'session-held': entry(held),
        'session-orphan': entry(orphan2),
        'session-multi': entry(multi2),
      }, {
        [fileHeld.path]: fileEntry(fileHeld),
      }, attachmentEntry),
      objects: [obj('sessions', orphan2), obj('sessions', multi2)],
    });
    assert.equal(state.stats.attachments, 1);
    assert.equal(Object.keys(state.catalog.sessions['session-orphan']).length, 2);
    assert.equal(Object.keys(state.catalog.sessions['session-multi']).length, 2);
    assert.equal(state.suggestions.sessions.length, 0);
    assert.equal(state.suggestions.files.length, 1);
    assert.equal(state.suggestions.files[0].path, fileOrphan.path);
    assert.equal(state.suggestions.files[0].size, fileOrphan.size);
    assert.deepEqual(state.suggestions.files[0].clients, []);
    assert.ok(state.catalog.sessions['session-multi'][multi1.sha256]);
    assert.ok(state.catalog.sessions['session-multi'][multi2.sha256]);

    // -- A drops orphan and multi; B still has multi, so only orphan is suggested
    state = await transport.upload({
      manifest: manifest('client-a', 'Workstation', { 'session-held': entry(held) }, { [fileHeld.path]: fileEntry(fileHeld) }),
      objects: [],
    });
    const suggestion = state.suggestions.sessions;
    assert.equal(suggestion.length, 1);
    assert.equal(suggestion[0].id, 'session-orphan');
    assert.equal(suggestion[0].title, 'Orphan v2 标题');
    assert.equal(suggestion[0].size, orphan2.size);
    assert.deepEqual(suggestion[0].versions.map((version) => version.sha256), [orphan1.sha256, orphan2.sha256]);
    assert.equal(suggestion[0].versions[0].size, orphan1.size);
    assert.equal(suggestion[0].versions[0].addedAt, state.catalog.sessions['session-orphan'][orphan1.sha256].addedAt);
    assert.deepEqual(suggestion[0].clients, []);
    assert.equal(state.suggestions.files.length, 1);
    assert.ok(state.catalog.sessions['session-multi'], 'absence from a manifest never deletes catalog state');

    // -- fetch both versions, the unicode file and the attachment
    const refs = [`sessions/${multi1.sha256}`, `sessions/${multi2.sha256}`, `sessions/${held.sha256}`, `files/${fileHeld.sha256}`, `attachments/${attachment.sha256}`];
    const fetched = await transport.fetch(refs);
    assert.ok(fetched instanceof Map);
    assert.equal(fetched.size, 5);
    assert.ok(fetched.get(`sessions/${multi1.sha256}`).equals(multi1.data));
    assert.ok(fetched.get(`sessions/${multi2.sha256}`).equals(multi2.data));
    assert.ok(fetched.get(`sessions/${held.sha256}`).equals(held.data));
    assert.ok(fetched.get(`files/${fileHeld.sha256}`).equals(fileHeld.data));
    assert.ok(fetched.get(`attachments/${attachment.sha256}`).equals(attachment.data));
    assert.equal((await transport.fetch([])).size, 0);
    // Duplicate refs are deduplicated.
    const deduped = await transport.fetch([`sessions/${held.sha256}`, `sessions/${held.sha256}`]);
    assert.equal(deduped.size, 1);

    // -- cleanup preview does not delete anything
    const preview = runHelperRaw(transport, 'cleanup');
    assert.equal(preview.status, 0, preview.stderr?.toString());
    const previewJson = JSON.parse(preview.stdout.toString('utf8'));
    assert.equal(previewJson.ok, true);
    assert.equal(previewJson.suggestions.sessions.length, 1);
    assert.equal(previewJson.suggestions.files.length, 1);
    assert.ok((await transport.state()).catalog.sessions['session-orphan']);

    // -- cleanup --apply removes only unheld records and now-unreferenced objects
    const cleaned = await transport.cleanup();
    assert.deepEqual(cleaned.cleanup.sessions, ['session-orphan']);
    assert.deepEqual(cleaned.cleanup.files, [fileOrphan.path]);
    assert.equal(cleaned.cleanup.objects, 3);
    assert.equal(cleaned.cleanup.bytes, orphan1.size + orphan2.size + fileOrphan.size);
    assert.equal(cleaned.state.catalog.sessions['session-orphan'], undefined);
    assert.equal(cleaned.state.catalog.files[fileOrphan.path], undefined);
    assert.ok(cleaned.state.catalog.sessions['session-held']);
    assert.equal(Object.keys(cleaned.state.catalog.sessions['session-multi']).length, 2);
    assert.ok(cleaned.state.catalog.files[fileHeld.path]);
    assert.equal(cleaned.state.stats.objects, 5);
    // Attachments are retained even though no client manifest references the
    // attachment any more (A's last manifest omitted the optional section).
    assert.ok(cleaned.state.catalog.attachments[attachment.sha256]);
    assert.equal(cleaned.state.stats.attachments, 1);
    assert.equal(cleaned.state.stats.attachmentBytes, attachment.size);
    assert.deepEqual(cleaned.state.suggestions.sessions, []);
    assert.deepEqual(cleaned.state.suggestions.files, []);

    // -- deleted session/file objects are gone, the attachment object is not
    await assert.rejects(
      () => transport.fetch([`sessions/${orphan1.sha256}`]),
      expectTransportError('helper-failed', /not found/),
    );
    const fetchedAfterCleanup = await transport.fetch([`attachments/${attachment.sha256}`]);
    assert.ok(fetchedAfterCleanup.get(`attachments/${attachment.sha256}`).equals(attachment.data));
    const cleanedAgain = await transport.cleanup();
    assert.deepEqual(cleanedAgain.cleanup, { sessions: [], files: [], objects: 0, bytes: 0 });
    assert.ok(cleanedAgain.state.catalog.attachments[attachment.sha256]);

    // -- local tar start failure maps to tar-failed (helper is already installed)
    const badTar = liveTransport(root, channel, { tarBin: `dsh-hub-no-such-tar-${Date.now()}` });
    await assert.rejects(
      () =>
        badTar.upload({
          manifest: manifest('client-a', 'Workstation', {}, {}),
          objects: [],
        }),
      expectTransportError('tar-failed', /Failed to start local tar/),
    );

    // -- connection refused maps to ssh-failed
    const unreachable = new SshHubTransport({
      target: '127.0.0.1',
      port: 1,
      keyPath: LIVE_KEY || null,
      channel: 'itest',
      timeoutMs: 15_000,
    });
    await assert.rejects(() => unreachable.state(), expectTransportError('ssh-failed'));

    // -- a 1 ms timeout on a real SSH call maps to timeout
    const slow = liveTransport(root, channel, { timeoutMs: 1 });
    await assert.rejects(() => slow.state(), expectTransportError('timeout'));
  });
});

test('live: helper rejects unsafe/invalid uploads and corrupt state without modifying anything', { skip: LIVE_SKIP, timeout: 180_000 }, async () => {
  await withLiveRoot(async (root) => {
    const channel = 'sec';
    const transport = liveTransport(root, channel);
    await transport.test();

    const manifest = (overrides = {}) => ({
      schema: CLIENT_SCHEMA,
      clientId: 'sec-client',
      name: 'Sec',
      platform: 'linux',
      workspaceTitle: 'sec',
      channel,
      updatedAt: new Date().toISOString(),
      sessions: {},
      files: {},
      ...overrides,
    });
    const sessionData = Buffer.from('{"version":1,"id":"session-x","createdAt":1}\n{"type":"note","text":"hi"}\n');
    const ssha = sha256(sessionData);
    const srec = { sha256: ssha, size: sessionData.length };
    const fileData = Buffer.from('file-sec\n');
    const fsha = sha256(fileData);
    const attachmentData = Buffer.from('attachment-sec-object-bytes\n');
    const asha = sha256(attachmentData);
    const arec = { [asha]: { size: attachmentData.length } };
    const before = await stateSnapshot(transport);
    const uploadTar = (entries) => buildTar(entries);
    const manifestEntry = (value) => ({ name: 'manifest.json', data: JSON.stringify(value) });

    // Traversal, absolute, symlink, hardlink and unknown members.
    const memberCases = [
      ['path traversal', [manifestEntry(manifest()), { name: '../evil.txt', data: 'x' }], /unsafe tar member name/],
      ['absolute member', [manifestEntry(manifest()), { name: '/tmp/dsh-hub-evil.txt', data: 'x' }], /unsafe tar member name/],
      ['symlink', [manifestEntry(manifest()), { name: `objects/sessions/${ssha}`, type: '2', linkname: '/etc/passwd' }], /unsafe tar member \(link\)/],
      ['hardlink', [manifestEntry(manifest()), { name: `objects/sessions/${ssha}`, type: '1', linkname: '/etc/passwd' }], /unsafe tar member \(link\)/],
      ['unknown member', [manifestEntry(manifest()), { name: 'evil.txt', data: 'x' }], /unsafe tar member name/],
      ['missing manifest', [{ name: `objects/sessions/${ssha}`, data: sessionData }], /missing manifest\.json/],
    ];
    for (const [label, entries, pattern] of memberCases) {
      const result = runHelperRaw(transport, 'upload', { input: uploadTar(entries) });
      assert.notEqual(result.status, 0, `${label} must be rejected`);
      assert.match(result.stderr.toString('utf8'), pattern, label);
      assert.equal(await stateSnapshot(transport), before, `${label} must not change state`);
    }

    // Content/validation failures.
    const contentCases = [
      ['missing object', [manifestEntry(manifest({ sessions: { 'session-x': srec } }))], /missing object sessions\//],
      ['unreferenced object', [manifestEntry(manifest({ sessions: { 'session-x': srec } })), { name: `objects/sessions/${ssha}`, data: sessionData }, { name: `objects/files/${fsha}`, data: fileData }], /not referenced by the manifest/],
      ['hash mismatch', [manifestEntry(manifest({ sessions: { 'session-x': srec } })), { name: `objects/sessions/${ssha}`, data: Buffer.from('wrong bytes') }], /failed sha256 verification/],
      ['size mismatch', [manifestEntry(manifest({ sessions: { 'session-x': { sha256: ssha, size: srec.size + 1 } } })), { name: `objects/sessions/${ssha}`, data: sessionData }], /has size|manifest .* says/],
      ['wrong schema', [manifestEntry(manifest({ schema: 'dsh-lan-sync/client@2' }))], /unsupported schema/],
      ['wrong channel', [manifestEntry(manifest({ channel: 'other' }))], /does not match requested channel/],
      ['bad clientId', [manifestEntry(manifest({ clientId: '../evil' }))], /invalid clientId/],
      ['bad sha', [manifestEntry(manifest({ sessions: { s: { sha256: 'xyz', size: 1 } } }))], /invalid sha256/],
      ['bad size', [manifestEntry(manifest({ sessions: { s: { sha256: ssha, size: -1 } } }))], /size must be a non-negative integer/],
      ['missing attachment object', [manifestEntry(manifest({ attachments: arec }))], /missing object attachments\//],
      ['attachment hash mismatch', [manifestEntry(manifest({ attachments: arec })), { name: `objects/attachments/${asha}`, data: Buffer.from('wrong attachment bytes') }], /failed sha256 verification/],
      ['attachment size mismatch', [manifestEntry(manifest({ attachments: { [asha]: { size: attachmentData.length + 1 } } })), { name: `objects/attachments/${asha}`, data: attachmentData }], /has size|says/],
      ['unreferenced attachment object', [manifestEntry(manifest()), { name: `objects/attachments/${asha}`, data: attachmentData }], /not referenced by the manifest/],
      ['attachments not object', [manifestEntry(manifest({ attachments: [] }))], /attachments must be an object/],
      ['bad attachment key', [manifestEntry(manifest({ attachments: { xyz: { size: 1 } } }))], /attachment key .* valid sha256/],
      ['bad attachment entry', [manifestEntry(manifest({ attachments: { [asha]: 1 } }))], /attachment .* entry must be an object/],
    ];
    for (const [label, entries, pattern] of contentCases) {
      const result = runHelperRaw(transport, 'upload', { input: uploadTar(entries) });
      assert.notEqual(result.status, 0, `${label} must be rejected`);
      assert.match(result.stderr.toString('utf8'), pattern, label);
      assert.equal(await stateSnapshot(transport), before, `${label} must not change state`);
    }

    // Invalid fetch requests.
    for (const [label, request, pattern] of [
      ['invalid ref', JSON.stringify({ objects: ['../etc/passwd'] }), /invalid fetch ref/],
      ['not list', JSON.stringify({ objects: 'sessions/x' }), /must be a list/],
      ['missing object', JSON.stringify({ objects: [`sessions/${SHA_ZERO}`] }), /object not found/],
      ['bad JSON', 'not-json', /not valid JSON/],
    ]) {
      const result = runHelperRaw(transport, 'fetch', { input: request });
      assert.notEqual(result.status, 0, `${label} must be rejected`);
      assert.match(result.stderr.toString('utf8'), pattern, label);
    }

    // The helper validates the channel itself before touching any path.
    for (const badChannel of ['../evil', '..', '.', 'a/b', 'a b', 'x'.repeat(65), 'ünïcode']) {
      const result = runHelperRaw(transport, 'state', { channel: badChannel });
      assert.notEqual(result.status, 0, `channel ${badChannel} must be rejected`);
      assert.match(result.stderr.toString('utf8'), /invalid channel/, `channel ${badChannel}`);
    }

    // A valid upload with an attachment still works after all rejected attempts.
    const uploaded = runHelperRaw(transport, 'upload', {
      input: uploadTar([
        manifestEntry(manifest({ sessions: { 'session-x': srec }, attachments: arec })),
        { name: `objects/sessions/${ssha}`, data: sessionData },
        { name: `objects/attachments/${asha}`, data: attachmentData },
      ]),
    });
    assert.equal(uploaded.status, 0, uploaded.stderr?.toString());
    const uploadedState = JSON.parse(uploaded.stdout.toString('utf8'));
    assert.equal(uploadedState.catalog.sessions['session-x'][ssha].size, srec.size);
    assert.equal(uploadedState.catalog.attachments[asha].size, attachmentData.length);
    assert.equal(uploadedState.stats.attachments, 1);
    assert.equal(uploadedState.stats.attachmentBytes, attachmentData.length);
    assert.equal(uploadedState.stats.objects, 2);
    const fetchedAttachment = runHelperRaw(transport, 'fetch', {
      input: JSON.stringify({ objects: [`attachments/${asha}`] }),
    });
    assert.equal(fetchedAttachment.status, 0, fetchedAttachment.stderr?.toString());

    // An old catalog without `attachments` and an old-style manifest without
    // the optional section are both accepted (backward compatibility).
    const legacyChannel = 'legacycat';
    assert.equal(runHelperRaw(transport, 'state', { channel: legacyChannel }).status, 0);
    const writeLegacyCatalog = spawnSync(
      'ssh',
      transport._sshArgs(
        `printf '%s' '{"schema":"dsh-lan-sync/hub@1","sessions":{},"files":{}}' > ${shQuote(`${root}/channels/${legacyChannel}/catalog.json`)}`,
      ),
      { encoding: 'utf8' },
    );
    assert.equal(writeLegacyCatalog.status, 0, writeLegacyCatalog.stderr);
    let legacyState = runHelperRaw(transport, 'state', { channel: legacyChannel });
    assert.equal(legacyState.status, 0, legacyState.stderr?.toString());
    let legacyJson = JSON.parse(legacyState.stdout.toString('utf8'));
    assert.deepEqual(legacyJson.catalog.attachments, {});
    assert.equal(legacyJson.stats.attachments, 0);
    assert.equal(legacyJson.stats.attachmentBytes, 0);
    const legacyUpload = runHelperRaw(transport, 'upload', {
      channel: legacyChannel,
      input: uploadTar([manifestEntry(manifest({ clientId: 'legacy-client', channel: legacyChannel }))]),
    });
    assert.equal(legacyUpload.status, 0, legacyUpload.stderr?.toString());
    const legacyUploaded = JSON.parse(legacyUpload.stdout.toString('utf8'));
    assert.deepEqual(legacyUploaded.catalog.attachments, {});
    assert.equal('attachments' in legacyUploaded.clients['legacy-client'], false);

    // Unknown catalog schema is refused rather than overwritten.
    const badCatalogChannel = 'badcat';
    assert.equal(runHelperRaw(transport, 'state', { channel: badCatalogChannel }).status, 0);
    const writeCatalog = spawnSync(
      'ssh',
      transport._sshArgs(
        `printf '%s' '{"schema":"dsh-lan-sync/hub@999","sessions":{},"files":{}}' > ${shQuote(`${root}/channels/${badCatalogChannel}/catalog.json`)}`,
      ),
      { encoding: 'utf8' },
    );
    assert.equal(writeCatalog.status, 0, writeCatalog.stderr);
    let result = runHelperRaw(transport, 'state', { channel: badCatalogChannel });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr.toString('utf8'), /unsupported schema/);
    result = runHelperRaw(transport, 'upload', {
      channel: badCatalogChannel,
      input: uploadTar([manifestEntry(manifest({ channel: badCatalogChannel }))]),
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr.toString('utf8'), /unsupported schema/);
    const readCatalog = spawnSync('ssh', transport._sshArgs(`cat ${shQuote(`${root}/channels/${badCatalogChannel}/catalog.json`)}`), { encoding: 'utf8' });
    assert.match(readCatalog.stdout, /"schema":"dsh-lan-sync\/hub@999"/);

    // A corrupt client manifest fails loudly and blocks cleanup instead of
    // allowing unsafe deletion suggestions.
    const badClientChannel = 'badclient';
    assert.equal(runHelperRaw(transport, 'state', { channel: badClientChannel }).status, 0);
    const writeClient = spawnSync(
      'ssh',
      transport._sshArgs(`printf '%s' '{not json' > ${shQuote(`${root}/channels/${badClientChannel}/clients/corrupt.json`)}`),
      { encoding: 'utf8' },
    );
    assert.equal(writeClient.status, 0, writeClient.stderr);
    result = runHelperRaw(transport, 'state', { channel: badClientChannel });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr.toString('utf8'), /is not valid JSON/);
    result = runHelperRaw(transport, 'cleanup --apply', { channel: badClientChannel });
    assert.notEqual(result.status, 0);
  });
});
