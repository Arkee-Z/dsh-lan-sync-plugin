/**
 * Durable local state for the SSH hub backup plugin (`@local/dsh-lan-sync`).
 *
 * State lives in `$DSH_HOME/lan-sync/state.json` (or `stateDir`). The schema is
 * `dsh-lan-sync/state@2`:
 *
 *   {
 *     schema, deviceId, deviceName,
 *     settings: { sshTarget, sshPort, sshKeyPath, remoteRoot, channel,
 *                 workspaceId, syncFiles, autoSyncMinutes },
 *     channels: { [channel]: { lastManifest, tombstones, lastSyncAt, lastResult } },
 *     log: [{ time, level, message }]
 *   }
 *
 * There are no tokens or pairing secrets anymore: the only credential is the
 * SSH key *path* the user configures (the key itself never enters this state,
 * the API, or the logs).
 *
 * Migration: a legacy `dsh-lan-sync/state@1` (GitHub/LAN) state is backed up
 * byte-for-byte to `state.pre-ssh.backup.json` before the new state replaces
 * it, keeping deviceId, deviceName and the chosen workspaceId (plus the
 * syncFiles/autoSyncMinutes preferences). Legacy GitHub/LAN fields and logs
 * are dropped from the live state. A legacy `secret.json` (GitHub token / LAN
 * pairing code) is backed up to `secret.pre-ssh.backup.json` (best-effort 0600)
 * and removed; it is never read by the new runtime. An unreadable state file is
 * backed up as `state.unreadable.backup.json` before defaults are written.
 * Backups are never overwritten.
 *
 * Writes are atomic renames and are serialized inside this process.
 */
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';

export const STATE_SCHEMA = 'dsh-lan-sync/state@2';
export const LEGACY_STATE_SCHEMA = 'dsh-lan-sync/state@1';
export const LOG_LIMIT = 80;
export const STATE_BACKUP_NAME = 'state.pre-ssh.backup.json';
export const SECRET_BACKUP_NAME = 'secret.pre-ssh.backup.json';
export const UNREADABLE_BACKUP_NAME = 'state.unreadable.backup.json';
export const UNKNOWN_SCHEMA_BACKUP_NAME = 'state.unknown-schema.backup.json';

/** Channel / server-directory name constraint (mirrors server/hub.py). */
export const CHANNEL_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const MAX_SESSION_ID = 256;
const MAX_FILE_PATH = 1024;
const MAX_TITLE = 160;
const MAX_SKIPPED = 500;
const MAX_AMBIGUOUS = 1000;
const MAX_ERRORS = 100;

export const DEFAULT_SETTINGS = Object.freeze({
  sshTarget: 'ch',
  sshPort: 22,
  sshKeyPath: '~/.ssh/id_ed25519_dsh_hub',
  remoteRoot: '~/.dsh-lan-sync-hub',
  channel: 'default',
  workspaceId: '',
  syncFiles: true,
  autoSyncMinutes: 15,
});

export function dshHome() {
  const home = process.env.DSH_HOME;
  return home !== undefined && home.trim() !== '' ? home : join(homedir(), '.dsh');
}

export function defaultStateDir() {
  return join(dshHome(), 'lan-sync');
}

export function defaultSettings() {
  return { ...DEFAULT_SETTINGS };
}

/**
 * Empty per-channel local state: manifest, tombstones, rejected/quarantined
 * remote sessions (structurally invalid remote content that must not be
 * re-pulled while its hash is unchanged), last sync time and result.
 */
export function defaultChannelState() {
  return {
    lastManifest: { sessions: {}, files: {} },
    tombstones: { sessions: {}, files: {} },
    rejected: { sessions: {} },
    lastSyncAt: null,
    lastResult: null,
  };
}

function defaultState() {
  return {
    schema: STATE_SCHEMA,
    deviceId: randomUUID(),
    deviceName: hostname() || 'dsh-device',
    settings: defaultSettings(),
    channels: {},
    log: [],
  };
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stringOr(value, fallback, max = 200) {
  return typeof value === 'string' && value.length <= max ? value : fallback;
}

function optionalString(value, max = 600) {
  return typeof value === 'string' && value !== '' ? value.slice(0, max) : null;
}

function hasControl(text) {
  return /[\u0000-\u001f\u007f]/.test(text);
}

function isSafeSessionId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_SESSION_ID && !hasControl(value);
}

function isSafeFilePath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_FILE_PATH) return false;
  if (hasControl(value) || value.includes('\\') || value.startsWith('/') || value.endsWith('/')) return false;
  return value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function sanitizeSettings(value) {
  const defaults = defaultSettings();
  const raw = plainObject(value) ? value : {};
  const port = Number(raw.sshPort);
  const minutes = Number(raw.autoSyncMinutes);
  const target = typeof raw.sshTarget === 'string' ? raw.sshTarget.trim() : '';
  const keyPath = typeof raw.sshKeyPath === 'string' ? raw.sshKeyPath.trim() : '';
  const remoteRoot = typeof raw.remoteRoot === 'string' ? raw.remoteRoot.trim() : '';
  return {
    sshTarget: target !== '' && target.length <= 200 && !hasControl(target) ? target : defaults.sshTarget,
    sshPort:
      Number.isInteger(port) && port >= 1 && port <= 65535 ? port : defaults.sshPort,
    sshKeyPath: keyPath !== '' && keyPath.length <= 1024 && !hasControl(keyPath) ? keyPath : defaults.sshKeyPath,
    remoteRoot: remoteRoot !== '' && remoteRoot.length <= 1024 && !hasControl(remoteRoot) ? remoteRoot : defaults.remoteRoot,
    channel:
      typeof raw.channel === 'string' && CHANNEL_PATTERN.test(raw.channel) ? raw.channel : defaults.channel,
    workspaceId: stringOr(raw.workspaceId, defaults.workspaceId, 200),
    syncFiles: typeof raw.syncFiles === 'boolean' ? raw.syncFiles : defaults.syncFiles,
    autoSyncMinutes:
      Number.isInteger(minutes) && minutes >= 0 && minutes <= 1440 ? minutes : defaults.autoSyncMinutes,
  };
}

function sanitizeTitle(value) {
  if (typeof value !== 'string') return undefined;
  const title = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (title === '') return undefined;
  return title.slice(0, MAX_TITLE);
}

function sanitizeManifestSessions(value) {
  const out = {};
  if (!plainObject(value)) return out;
  for (const [id, entry] of Object.entries(value)) {
    if (!isSafeSessionId(id) || !plainObject(entry)) continue;
    if (typeof entry.sha256 !== 'string' || !SHA256_PATTERN.test(entry.sha256)) continue;
    if (!Number.isSafeInteger(entry.size) || entry.size < 0) continue;
    const clean = { sha256: entry.sha256, size: entry.size };
    const title = sanitizeTitle(entry.title);
    if (title !== undefined) clean.title = title;
    out[id] = clean;
  }
  return out;
}

function sanitizeManifestFiles(value) {
  const out = {};
  if (!plainObject(value)) return out;
  for (const [path, entry] of Object.entries(value)) {
    if (!isSafeFilePath(path) || !plainObject(entry)) continue;
    if (typeof entry.sha256 !== 'string' || !SHA256_PATTERN.test(entry.sha256)) continue;
    if (!Number.isSafeInteger(entry.size) || entry.size < 0) continue;
    out[path] = { sha256: entry.sha256, size: entry.size };
  }
  return out;
}

function sanitizeTombstones(value, kind) {
  const out = {};
  if (!plainObject(value)) return out;
  for (const [key, entry] of Object.entries(value)) {
    const keyOk = kind === 'sessions' ? isSafeSessionId(key) : isSafeFilePath(key);
    if (!keyOk) continue;
    const clean = {};
    const at = optionalString(entry?.at, 40);
    if (at !== null) clean.at = at;
    if (typeof entry?.sha256 === 'string' && SHA256_PATTERN.test(entry.sha256)) clean.sha256 = entry.sha256;
    if (Number.isSafeInteger(entry?.size) && entry.size >= 0) clean.size = entry.size;
    out[key] = clean;
  }
  return out;
}

/**
 * Rejected/quarantined remote sessions: keyed by session id and bound to the
 * rejected content hash. Only entries with a valid id/hash/reason survive.
 * This is a local pull quarantine, not a tombstone (never sent to the server,
 * never removes server records, never blocks a changed remote hash).
 */
function sanitizeRejected(value) {
  const out = {};
  if (!plainObject(value)) return out;
  for (const [id, entry] of Object.entries(value)) {
    if (!isSafeSessionId(id) || !plainObject(entry)) continue;
    if (typeof entry.sha256 !== 'string' || !SHA256_PATTERN.test(entry.sha256)) continue;
    const clean = {
      sha256: entry.sha256,
      reason: typeof entry.reason === 'string' && entry.reason !== '' ? entry.reason.slice(0, 300) : 'invalid-session',
    };
    const at = optionalString(entry.at, 40);
    if (at !== null) clean.at = at;
    out[id] = clean;
  }
  return out;
}

function sanitizeSkipped(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter(plainObject)
    .slice(0, MAX_SKIPPED)
    .map((entry) => {
      const clean = { kind: entry.kind === 'file' ? 'file' : 'session' };
      if (typeof entry.id === 'string' && entry.id.length <= MAX_SESSION_ID) clean.id = entry.id;
      if (typeof entry.path === 'string' && entry.path.length <= MAX_FILE_PATH) clean.path = entry.path;
      clean.reason = typeof entry.reason === 'string' && entry.reason !== '' ? entry.reason.slice(0, 80) : 'unknown';
      if (typeof entry.detail === 'string' && entry.detail !== '') clean.detail = entry.detail.slice(0, 400);
      return clean;
    });
}

function sanitizeStringList(value, max, maxLength) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry) => typeof entry === 'string' && entry.length > 0 && entry.length <= maxLength)
    .slice(0, max);
}

function sanitizeErrors(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter(plainObject)
    .slice(0, MAX_ERRORS)
    .map((entry) => {
      const clean = {
        code: typeof entry.code === 'string' && entry.code !== '' ? entry.code.slice(0, 80) : 'error',
        message: typeof entry.message === 'string' ? entry.message.slice(0, 600) : String(entry.message ?? ''),
      };
      if (typeof entry.kind === 'string' && (entry.kind === 'session' || entry.kind === 'file')) clean.kind = entry.kind;
      if (typeof entry.id === 'string' && entry.id.length <= MAX_SESSION_ID) clean.id = entry.id;
      if (typeof entry.path === 'string' && entry.path.length <= MAX_FILE_PATH) clean.path = entry.path;
      return clean;
    });
}

/**
 * Missing-attachment warnings of a sync result: `{sha256, size?, reason,
 * sessions}` entries, bounded so the persisted lastResult stays small.
 */
function sanitizeMissingAttachments(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const entry of value.slice(0, 200)) {
    if (!plainObject(entry)) continue;
    const sha256 = typeof entry.sha256 === 'string' ? entry.sha256 : '';
    if (!SHA256_PATTERN.test(sha256)) continue;
    const clean = { sha256 };
    if (Number.isSafeInteger(entry.size) && entry.size >= 0) clean.size = entry.size;
    clean.reason =
      typeof entry.reason === 'string' && entry.reason !== '' ? entry.reason.slice(0, 80) : 'unavailable';
    clean.sessions = sanitizeStringList(entry.sessions, 50, MAX_SESSION_ID);
    out.push(clean);
  }
  return out;
}

/** Keep only the documented sync result fields; bounded so state stays small. */
export function sanitizeResult(value) {
  if (!plainObject(value)) return null;
  const count = (raw) => (Number.isSafeInteger(raw) && raw >= 0 ? raw : 0);
  return {
    at: optionalString(value.at, 40),
    trigger: optionalString(value.trigger, 20),
    channel: optionalString(value.channel, 64),
    pulled: { sessions: count(value.pulled?.sessions), files: count(value.pulled?.files) },
    pushed: { sessions: count(value.pushed?.sessions), files: count(value.pushed?.files) },
    uploadedObjects: count(value.uploadedObjects),
    attachments: {
      fetched: count(value.attachments?.fetched),
      uploaded: count(value.attachments?.uploaded),
      present: count(value.attachments?.present),
    },
    missingAttachments: sanitizeMissingAttachments(value.missingAttachments),
    skipped: sanitizeSkipped(value.skipped),
    ambiguous: {
      sessions: sanitizeStringList(value.ambiguous?.sessions, MAX_AMBIGUOUS, MAX_SESSION_ID),
      files: sanitizeStringList(value.ambiguous?.files, MAX_AMBIGUOUS, MAX_FILE_PATH),
    },
    errors: sanitizeErrors(value.errors),
  };
}

export function sanitizeChannelState(value) {
  const raw = plainObject(value) ? value : {};
  const manifest = plainObject(raw.lastManifest) ? raw.lastManifest : {};
  const tombstones = plainObject(raw.tombstones) ? raw.tombstones : {};
  return {
    lastManifest: {
      sessions: sanitizeManifestSessions(manifest.sessions),
      files: sanitizeManifestFiles(manifest.files),
    },
    tombstones: {
      sessions: sanitizeTombstones(tombstones.sessions, 'sessions'),
      files: sanitizeTombstones(tombstones.files, 'files'),
    },
    rejected: {
      sessions: sanitizeRejected(plainObject(raw.rejected) ? raw.rejected.sessions : undefined),
    },
    lastSyncAt: optionalString(raw.lastSyncAt, 40),
    lastResult: sanitizeResult(raw.lastResult),
  };
}

function sanitizeLog(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry) => plainObject(entry) && typeof entry.message === 'string')
    .slice(-LOG_LIMIT)
    .map((entry) => ({
      time: stringOr(entry.time, new Date().toISOString(), 60),
      level: ['info', 'warn', 'error'].includes(entry.level) ? entry.level : 'info',
      message: entry.message.slice(0, 600),
    }));
}

/** Validate/normalize a state@2 object. Never carries legacy GitHub/LAN fields. */
export function sanitizeState(raw) {
  const defaults = defaultState();
  const value = plainObject(raw) ? raw : {};
  const channels = {};
  if (plainObject(value.channels)) {
    for (const [channel, channelState] of Object.entries(value.channels)) {
      if (!CHANNEL_PATTERN.test(channel)) continue;
      channels[channel] = sanitizeChannelState(channelState);
    }
  }
  return {
    schema: STATE_SCHEMA,
    deviceId: stringOr(value.deviceId, defaults.deviceId, 100) || defaults.deviceId,
    deviceName: stringOr(value.deviceName, defaults.deviceName, 100) || defaults.deviceName,
    settings: sanitizeSettings(value.settings),
    channels,
    log: sanitizeLog(value.log),
  };
}

/**
 * Build a fresh state@2 from a legacy state@1 (GitHub/LAN) object. Preserves
 * identity + workspace selection and the sync preferences; drops GitHub/LAN
 * fields, secrets and the old log (which contained GitHub failures).
 */
export function migrateLegacyState(raw) {
  const base = defaultState();
  const value = plainObject(raw) ? raw : {};
  const oldSettings = plainObject(value.settings) ? value.settings : {};
  const settings = defaultSettings();
  if (typeof oldSettings.workspaceId === 'string' && oldSettings.workspaceId.length <= 200) {
    settings.workspaceId = oldSettings.workspaceId;
  }
  if (typeof oldSettings.syncFiles === 'boolean') settings.syncFiles = oldSettings.syncFiles;
  if (
    Number.isInteger(oldSettings.autoSyncMinutes) &&
    oldSettings.autoSyncMinutes >= 0 &&
    oldSettings.autoSyncMinutes <= 1440
  ) {
    settings.autoSyncMinutes = oldSettings.autoSyncMinutes;
  }
  return {
    schema: STATE_SCHEMA,
    deviceId: stringOr(value.deviceId, base.deviceId, 100) || base.deviceId,
    deviceName: stringOr(value.deviceName, base.deviceName, 100) || base.deviceName,
    settings,
    channels: {},
    log: [],
  };
}

async function writeAtomic(path, text, mode) {
  const temp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(temp, text, { encoding: 'utf8', ...(mode === undefined ? {} : { mode }) });
  if (mode !== undefined) await chmod(temp, mode).catch(() => {});
  await rename(temp, path);
}

/** Write a rollback backup only if it does not already exist. */
async function backupOnce(path, text, mode) {
  try {
    await writeFile(path, text, { encoding: 'utf8', flag: 'wx', ...(mode === undefined ? {} : { mode }) });
    if (mode !== undefined) await chmod(path, mode).catch(() => {});
    return true;
  } catch (error) {
    if (error?.code === 'EEXIST') return false;
    throw error;
  }
}

export class StateStore {
  constructor({ dir, logger } = {}) {
    this.dir = dir ?? defaultStateDir();
    this.logger = logger;
    this.statePath = join(this.dir, 'state.json');
    this.secretPath = join(this.dir, 'secret.json');
    this.stateBackupPath = join(this.dir, STATE_BACKUP_NAME);
    this.secretBackupPath = join(this.dir, SECRET_BACKUP_NAME);
    this.unreadableBackupPath = join(this.dir, UNREADABLE_BACKUP_NAME);
    this.unknownSchemaBackupPath = join(this.dir, UNKNOWN_SCHEMA_BACKUP_NAME);
    this.state = defaultState();
    this._saveChain = Promise.resolve();
    this.loaded = false;
    this.migrated = false;
  }

  /**
   * Load state, migrating/backing up legacy files as needed. Fresh state is
   * persisted immediately so `deviceId` stays stable across restarts. A legacy
   * `secret.json` is backed up (best-effort 0600) and removed; it is never read
   * into the new runtime.
   */
  async load() {
    await mkdir(this.dir, { recursive: true });
    let rawText = null;
    try {
      rawText = await readFile(this.statePath, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    let secretText = null;
    try {
      secretText = await readFile(this.secretPath, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }

    let raw = null;
    let unreadable = false;
    if (rawText !== null) {
      try {
        raw = JSON.parse(rawText);
      } catch {
        unreadable = true;
      }
    }

    let stateDirty = false;
    if (rawText === null) {
      this.state = defaultState();
      stateDirty = true;
    } else if (unreadable || !plainObject(raw)) {
      // Corrupt/unrecognized JSON: never silently overwrite it.
      const saved = await backupOnce(this.unreadableBackupPath, rawText, 0o600);
      this.state = defaultState();
      this.appendLog(
        'warn',
        saved ? '原状态文件无法读取，已备份为 state.unreadable.backup.json 并重新初始化。' : '原状态文件无法读取，已重新初始化（旧备份已存在）。',
      );
      stateDirty = true;
    } else if (raw.schema === STATE_SCHEMA) {
      this.state = sanitizeState(raw);
    } else if (raw.schema === LEGACY_STATE_SCHEMA || raw.schema === undefined || raw.schema === null) {
      // Legacy GitHub/LAN state: back up before overwriting, then migrate.
      await backupOnce(this.stateBackupPath, rawText, 0o600);
      this.migrated = true;
      this.state = migrateLegacyState(raw);
      this.appendLog('info', `已迁移到 SSH 备份状态（旧状态已备份为 ${STATE_BACKUP_NAME}）。`);
      stateDirty = true;
    } else {
      // Unknown/future schema: preserve it for rollback rather than guessing.
      const saved = await backupOnce(this.unknownSchemaBackupPath, rawText, 0o600);
      this.state = defaultState();
      this.appendLog(
        'warn',
        saved
          ? `未知的状态版本 ${String(raw.schema).slice(0, 40)}，已备份为 ${UNKNOWN_SCHEMA_BACKUP_NAME} 并重新初始化。`
          : `未知的状态版本 ${String(raw.schema).slice(0, 40)}，已重新初始化（旧备份已存在）。`,
      );
      stateDirty = true;
    }

    if (stateDirty) await this.save();

    // The new runtime has no tokens/pairing codes: archive and remove the old
    // secret file so stale credentials do not linger in the live state dir.
    if (secretText !== null) {
      try {
        await backupOnce(this.secretBackupPath, secretText, 0o600);
        await rm(this.secretPath, { force: true });
        this.logger?.info?.(`dsh-lan-sync: archived legacy secret file as ${SECRET_BACKUP_NAME}`);
      } catch (error) {
        this.logger?.warn?.(
          `dsh-lan-sync: could not archive legacy secret.json: ${error?.code ?? error?.message ?? 'error'}`,
        );
      }
    }

    this.loaded = true;
    return this.state;
  }

  /** Per-channel local state; returns a fresh default when the channel is new. */
  channelState(channel) {
    if (typeof channel !== 'string' || !CHANNEL_PATTERN.test(channel)) return defaultChannelState();
    return this.state.channels[channel] ?? defaultChannelState();
  }

  /** Per-channel local state, creating and attaching it to the state if absent. */
  ensureChannel(channel) {
    if (typeof channel !== 'string' || !CHANNEL_PATTERN.test(channel)) {
      throw new TypeError(`invalid channel name: ${String(channel)}`);
    }
    if (!plainObject(this.state.channels[channel])) {
      this.state.channels[channel] = defaultChannelState();
    }
    return this.state.channels[channel];
  }

  setChannelState(channel, next) {
    if (typeof channel !== 'string' || !CHANNEL_PATTERN.test(channel)) {
      throw new TypeError(`invalid channel name: ${String(channel)}`);
    }
    this.state.channels[channel] = sanitizeChannelState(next);
    return this.state.channels[channel];
  }

  appendLog(level, message) {
    this.state.log.push({
      time: new Date().toISOString(),
      level: ['info', 'warn', 'error'].includes(level) ? level : 'info',
      message: String(message).slice(0, 600),
    });
    if (this.state.log.length > LOG_LIMIT) this.state.log.splice(0, this.state.log.length - LOG_LIMIT);
  }

  async save() {
    const task = this._saveChain.then(async () => {
      await mkdir(this.dir, { recursive: true });
      await writeAtomic(this.statePath, JSON.stringify(this.state, null, 2) + '\n', 0o600);
    });
    this._saveChain = task.catch(() => {});
    return task;
  }
}
