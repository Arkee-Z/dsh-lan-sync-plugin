/**
 * SSH hub backup logic for `@local/dsh-lan-sync`.
 *
 * Two layers live here:
 *
 * 1. Pure, deterministic planning helpers used by the engine and by tests:
 *    - `planLocalManifest`: scan -> local manifest + tombstones + carried-forward
 *      skipped records (never tombstone a record the scan could not read).
 *    - `planPull`: which server records to auto-pull (single distinct hash held
 *      by client manifests, not tombstoned, not held locally, not ambiguous,
 *      never catalog-only orphans).
 *    - `planUpload`: local records whose content hash is absent from the
 *      server catalog.
 *    - `buildServerStatus`: helper state -> the UI `status.server` shape.
 *    - `deriveSessionTitle`: title hint (last `session/title` event, else first
 *      user message text).
 *    - settings validators and `HubSyncError`.
 *
 * 2. `HubSyncEngine`: orchestrates scan -> warm missing projection caches ->
 *    pull (validate + import/write, never overwrite) -> upload -> persist with
 *    a mutex; owns the cached server state. Newly imported or cache-primed
 *    sessions are reported to an optional host hook (`onSessionsAdded`) so
 *    open Web clients can be told about them.
 *
 * Hash contract: a session's manifest/catalog `sha256` is the SHA-256 of the
 * normalized session text bytes (header without cwd, id retained, events
 * unchanged) and `size` is that text's byte length. File hashes are over raw
 * bytes. The upload object bytes are exactly the hashed bytes.
 *
 * Safety model:
 *   - Local records are never deleted or overwritten by sync. Pulls import
 *     brand-new sessions with `replace:false` and write files with
 *     `conflict:true`; a failure is reported and the remote stays untouched.
 *   - No `session-sync-*` conflict copies are ever created.
 *   - A remote session the adapter structurally refuses (wrong-session v4
 *     delivery markers, empty stub, malformed log, ...) is quarantined in the
 *     per-channel `rejected` set keyed by id + content hash: later syncs skip
 *     it with reason `rejected` without re-fetching/re-importing, and a changed
 *     remote hash is retried. Quarantine is not a tombstone: it never deletes
 *     local records, never changes server data, and never creates cleanup
 *     suggestions by itself.
 *   - Server records are never deleted here; cleanup is an explicit separate
 *     call (`cleanup()`), driven by the helper's suggestions.
 *   - If the upload fails (or an upload object cannot be read), the persisted
 *     lastManifest/tombstones are NOT advanced, so the next sync re-detects
 *     deletions and re-uploads; the server never sees a manifest the client
 *     could not back up. `lastResult` is still recorded with the errors.
 */
import { createHash } from 'node:crypto';
import { sanitizeResult } from './store.js';
import { extractAttachmentRefs } from './dsh-data.js';

export const HUB_CLIENT_SCHEMA = 'dsh-lan-sync/client@1';
export const HUB_HELPER_SCHEMA = 'dsh-lan-sync/hub@1';
export const TITLE_MAX = 120;

export const CHANNEL_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
/** Attachment object key: SHA-256 of the raw object bytes (64 lowercase hex). */
const ATTACHMENT_SHA_PATTERN = /^[a-f0-9]{64}$/;

/** Stable, machine-readable error raised by hub logic / host routes. */
export class HubSyncError extends Error {
  constructor(code, message, status = 500) {
    super(message);
    this.name = 'HubSyncError';
    this.code = code;
    this.status = status;
  }
}

export function asHubError(error) {
  if (error instanceof HubSyncError) return error;
  const code = typeof error?.code === 'string' && error.code !== '' ? error.code : 'hub-error';
  const message = error instanceof Error ? error.message : String(error);
  const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 500;
  return new HubSyncError(code, message, status);
}

/** `{code, message}` view of an error (never includes stderr/env/secrets). */
export function errorInfo(error) {
  const hubError = asHubError(error);
  return { code: hubError.code, message: hubError.message };
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

function isoOf(now) {
  if (typeof now === 'string' && now !== '') return now;
  if (now instanceof Date && !Number.isNaN(now.getTime())) return now.toISOString();
  return new Date().toISOString();
}

// ---------------------------------------------------------------------------
// Settings validation (host saves through these; invalid input -> 400)
// ---------------------------------------------------------------------------

export function validateChannel(value) {
  if (typeof value !== 'string' || !CHANNEL_PATTERN.test(value)) {
    throw new HubSyncError('invalid-channel', '通道名只能包含字母、数字、点、下划线和连字符，长度 1-64。', 400);
  }
  return value;
}

export function validateSshTarget(value) {
  if (typeof value !== 'string') {
    throw new HubSyncError('invalid-ssh-target', 'SSH 目标必须是字符串。', 400);
  }
  const target = value.trim();
  if (target === '' || target.length > 200) {
    throw new HubSyncError('invalid-ssh-target', 'SSH 目标不能为空，长度最多 200 个字符。', 400);
  }
  if (/[\s\u0000-\u001f\u007f]/.test(target) || target.startsWith('-') || !/^[A-Za-z0-9._@:%[\]-]+$/.test(target)) {
    throw new HubSyncError('invalid-ssh-target', 'SSH 目标格式无效，请使用别名（如 ch）或 user@host。', 400);
  }
  return target;
}

export function validateSshPort(value) {
  const port = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new HubSyncError('invalid-ssh-port', 'SSH 端口必须是 1-65535 的整数。', 400);
  }
  return port;
}

export function validateSshKeyPath(value) {
  if (typeof value !== 'string') {
    throw new HubSyncError('invalid-ssh-key-path', 'SSH 私钥路径必须是字符串。', 400);
  }
  const keyPath = value.trim();
  if (keyPath === '' || keyPath.length > 1024 || /[\u0000-\u001f\u007f]/.test(keyPath)) {
    throw new HubSyncError('invalid-ssh-key-path', 'SSH 私钥路径不能为空、不能包含控制字符，长度最多 1024。', 400);
  }
  return keyPath;
}

export function validateRemoteRoot(value) {
  if (typeof value !== 'string') {
    throw new HubSyncError('invalid-remote-root', '服务端根目录必须是字符串。', 400);
  }
  const remoteRoot = value.trim();
  if (remoteRoot === '' || remoteRoot.length > 1024) {
    throw new HubSyncError('invalid-remote-root', '服务端根目录不能为空，长度最多 1024。', 400);
  }
  if (/[\u0000-\u001f\u007f'"`$;&|<>]/.test(remoteRoot)) {
    throw new HubSyncError('invalid-remote-root', '服务端根目录不能包含控制字符、引号或 shell 特殊字符。', 400);
  }
  return remoteRoot;
}

export function validateAutoSyncMinutes(value) {
  const minutes = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1440) {
    throw new HubSyncError('invalid-settings', '自动同步间隔必须是 0-1440 的整数分钟。', 400);
  }
  return minutes;
}

// ---------------------------------------------------------------------------
// Title hints
// ---------------------------------------------------------------------------

/** Collapse control/extra whitespace and truncate; empty -> null. */
export function cleanTitle(value, maxLength = TITLE_MAX) {
  if (typeof value !== 'string') return null;
  const title = value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (title === '') return null;
  return title.slice(0, Math.max(1, maxLength));
}

function messageTextOf(data) {
  if (typeof data?.text === 'string') return data.text;
  const content = Array.isArray(data?.content)
    ? data.content
    : Array.isArray(data?.message?.content)
      ? data.message.content
      : null;
  if (content === null) return null;
  const parts = [];
  for (const block of content) {
    if (plainObject(block) && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.length > 0 ? parts.join(' ') : null;
}

/**
 * Derive an optional display title from normalized session JSONL text:
 * the last `session/title` event's `data.title`, else the first non-runtime
 * `user/message` text. Only candidate lines are JSON-parsed, so this stays
 * cheap on large logs. Returns null when no hint is available.
 */
export function deriveSessionTitle(input, { maxLength = TITLE_MAX } = {}) {
  let text = '';
  if (typeof input === 'string') text = input;
  else if (Buffer.isBuffer(input)) text = input.toString('utf8');
  else if (input instanceof Uint8Array) text = Buffer.from(input).toString('utf8');
  if (text === '') return null;
  let lastTitle = null;
  let firstUser = null;
  const lines = text.split('\n');
  for (const line of lines) {
    if (line === '') continue;
    if (line.includes('"session/title"')) {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event?.type === 'session/title' && typeof event.data?.title === 'string') {
        const title = cleanTitle(event.data.title, maxLength);
        if (title !== null) lastTitle = title;
      }
    } else if (firstUser === null && line.includes('"user/message"')) {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event?.type !== 'user/message') continue;
      // Runtime-context snapshots are system-injected, not the user's prompt.
      if (event.data?.source?.kind === 'runtime-context') continue;
      const title = cleanTitle(messageTextOf(event.data), maxLength);
      if (title !== null) firstUser = title;
    }
  }
  return lastTitle ?? firstUser ?? null;
}

// ---------------------------------------------------------------------------
// Manifest / tombstone planning (pure)
// ---------------------------------------------------------------------------

function cleanManifestEntry(entry, { title } = {}) {
  if (!plainObject(entry) || typeof entry.sha256 !== 'string' || !SHA256_PATTERN.test(entry.sha256)) return null;
  if (!Number.isSafeInteger(entry.size) || entry.size < 0) return null;
  const clean = { sha256: entry.sha256, size: entry.size };
  if (title !== undefined) {
    const cleanTitleValue = cleanTitle(title);
    if (cleanTitleValue !== null) clean.title = cleanTitleValue;
  }
  return clean;
}

function normalizeSkip(entry) {
  const clean = { kind: entry?.kind === 'file' ? 'file' : 'session' };
  if (typeof entry?.id === 'string') clean.id = entry.id;
  if (typeof entry?.path === 'string') clean.path = entry.path;
  clean.reason = typeof entry?.reason === 'string' && entry.reason !== '' ? entry.reason : 'unknown';
  if (typeof entry?.detail === 'string' && entry.detail !== '') clean.detail = entry.detail.slice(0, 400);
  return clean;
}

/**
 * Build the local manifest from a scan result.
 *
 * - Valid scanned records enter the manifest (title hints attached when known).
 * - A previously-known record that the scan skipped (invalid/unreadable/...)
 *   is carried forward from `previous` and is NOT tombstoned.
 * - A previously-known record missing from the scan (and not skipped) is a
 *   local deletion -> tombstone it.
 * - A record present locally again clears its tombstone.
 * - With `syncFiles:false` all previous file entries are carried forward and no
 *   file tombstones are created (any existing tombstones are kept).
 *
 * @param {{
 *   scan: { sessions?: Array<{id:string, sha256:string, size:number}>, files?: Array<{path:string, sha256:string, size:number}>, skipped?: Array<object> },
 *   previous?: { sessions?: object, files?: object } | null,
 *   tombstones?: { sessions?: object, files?: object } | null,
 *   syncFiles?: boolean,
 *   titles?: Record<string, string>,
 *   now?: Date|string,
 * }} input
 * @returns {{
 *   manifest: { sessions: Record<string, {sha256:string,size:number,title?:string}>, files: Record<string, {sha256:string,size:number}> },
 *   tombstones: { sessions: Record<string, object>, files: Record<string, object> },
 *   skipped: Array<{kind:string,id?:string,path?:string,reason:string,detail?:string}>,
 * }}
 */
export function planLocalManifest({ scan, previous, tombstones, syncFiles = true, titles = {}, now } = {}) {
  const at = isoOf(now);
  const scanSessions = Array.isArray(scan?.sessions) ? scan.sessions : [];
  const scanFiles = Array.isArray(scan?.files) ? scan.files : [];
  const scanSkipped = Array.isArray(scan?.skipped) ? scan.skipped : [];
  const prevSessions = plainObject(previous?.sessions) ? previous.sessions : {};
  const prevFiles = plainObject(previous?.files) ? previous.files : {};
  const tombSessions = plainObject(tombstones?.sessions) ? tombstones.sessions : {};
  const tombFiles = plainObject(tombstones?.files) ? tombstones.files : {};
  const titleMap = plainObject(titles) ? titles : {};

  const manifest = { sessions: {}, files: {} };
  const nextTombstones = {
    sessions: { ...tombSessions },
    files: { ...tombFiles },
  };

  // ---- sessions -----------------------------------------------------------
  const validSessions = new Map();
  for (const entry of scanSessions) {
    if (!plainObject(entry) || typeof entry.id !== 'string' || entry.id === '') continue;
    const clean = cleanManifestEntry(entry);
    if (clean === null) continue;
    validSessions.set(entry.id, clean);
  }
  const skippedSessions = new Set();
  for (const entry of scanSkipped) {
    if (entry?.kind === 'session' && typeof entry.id === 'string') skippedSessions.add(entry.id);
  }
  for (const [id, valid] of validSessions) {
    const titleHint = cleanTitle(titleMap[id]);
    const previousTitle =
      prevSessions[id] && prevSessions[id].sha256 === valid.sha256 ? cleanTitle(prevSessions[id].title) : null;
    const title = titleHint ?? previousTitle;
    manifest.sessions[id] =
      title !== null ? { sha256: valid.sha256, size: valid.size, title } : { sha256: valid.sha256, size: valid.size };
    delete nextTombstones.sessions[id];
  }
  // Carry forward previously-known records the scan could not read. Skipped
  // records that were never in the manifest stay unknown (no tombstone, no
  // manifest entry) so they are never mistaken for a local deletion.
  for (const id of skippedSessions) {
    if (manifest.sessions[id]) continue;
    const prev = cleanManifestEntry(prevSessions[id], { title: prevSessions[id]?.title });
    if (prev) {
      manifest.sessions[id] = prev;
      delete nextTombstones.sessions[id];
    }
  }
  // Local deletions: previously in the manifest, now absent and not skipped.
  for (const id of Object.keys(prevSessions)) {
    if (manifest.sessions[id] || skippedSessions.has(id)) continue;
    const prev = prevSessions[id];
    if (!plainObject(prev)) continue;
    const entry = { at };
    if (typeof prev.sha256 === 'string') entry.sha256 = prev.sha256;
    if (Number.isSafeInteger(prev.size)) entry.size = prev.size;
    nextTombstones.sessions[id] = entry;
  }

  // ---- files --------------------------------------------------------------
  if (syncFiles !== true) {
    // Files disabled: hold every previous entry; create no file tombstones.
    for (const [path, prev] of Object.entries(prevFiles)) {
      const clean = cleanManifestEntry(prev);
      if (clean === null) continue;
      manifest.files[path] = clean;
      delete nextTombstones.files[path];
    }
  } else {
    const validFiles = new Map();
    for (const entry of scanFiles) {
      if (!plainObject(entry) || typeof entry.path !== 'string' || entry.path === '') continue;
      const clean = cleanManifestEntry(entry);
      if (clean === null) continue;
      validFiles.set(entry.path, clean);
    }
    const skippedFiles = new Set();
    for (const entry of scanSkipped) {
      if (entry?.kind === 'file' && typeof entry.path === 'string') skippedFiles.add(entry.path);
    }
    for (const [path, valid] of validFiles) {
      manifest.files[path] = { sha256: valid.sha256, size: valid.size };
      delete nextTombstones.files[path];
    }
    for (const path of skippedFiles) {
      if (manifest.files[path]) continue;
      const prev = cleanManifestEntry(prevFiles[path]);
      if (prev) {
        manifest.files[path] = prev;
        delete nextTombstones.files[path];
      }
    }
    for (const path of Object.keys(prevFiles)) {
      if (manifest.files[path] || skippedFiles.has(path)) continue;
      const prev = prevFiles[path];
      if (!plainObject(prev)) continue;
      const entry = { at };
      if (typeof prev.sha256 === 'string') entry.sha256 = prev.sha256;
      if (Number.isSafeInteger(prev.size)) entry.size = prev.size;
      nextTombstones.files[path] = entry;
    }
  }

  return {
    manifest,
    tombstones: nextTombstones,
    skipped: scanSkipped.map(normalizeSkip),
  };
}

/**
 * Plan auto-pulls.
 *
 * Candidate records are those present in the server catalog or in any client
 * manifest. For each candidate absent locally (and not `held` by a skipped
 * local scan, not tombstoned):
 *   - collect the distinct hashes currently held by client manifests;
 *   - 0 hashes (catalog-only/orphan) -> do not pull (skipped: orphan);
 *   - 1 hash -> pull it from the catalog version (or skip if not in catalog);
 *   - >1 hashes -> ambiguous (never auto-pull, never conflict-copy).
 * Historical catalog versions not held by any client are ignored.
 * Files are only considered when `syncFiles` is true.
 *
 * `rejected` is the per-channel quarantine map (`{sessions: {id: {sha256,
 * reason, at}}}`) of remote sessions the adapter structurally refused. When
 * the single current hash for a candidate equals the rejected hash, the pull is
 * skipped with reason `rejected` (and a human-readable `detail`); a changed
 * remote hash is retried normally. Tombstones take precedence.
 */
export function planPull({ catalog, clients, localManifest, tombstones, held, rejected, syncFiles = true } = {}) {
  const catSessions = plainObject(catalog?.sessions) ? catalog.sessions : {};
  const catFiles = plainObject(catalog?.files) ? catalog.files : {};
  const clientList = plainObject(clients) ? Object.values(clients) : [];
  const localSessions = plainObject(localManifest?.sessions) ? localManifest.sessions : {};
  const localFiles = plainObject(localManifest?.files) ? localManifest.files : {};
  const tombSessions = plainObject(tombstones?.sessions) ? tombstones.sessions : {};
  const tombFiles = plainObject(tombstones?.files) ? tombstones.files : {};
  const rejectedSessions = plainObject(rejected?.sessions) ? rejected.sessions : {};
  const heldSessions = new Set(Array.isArray(held?.sessions) ? held.sessions : []);
  const heldFiles = new Set(Array.isArray(held?.files) ? held.files : []);

  const pulls = { sessions: [], files: [] };
  const ambiguous = { sessions: [], files: [] };
  const skipped = [];

  function currentHashes(kind, key) {
    const hashes = new Set();
    for (const manifest of clientList) {
      if (!plainObject(manifest)) continue;
      const map = plainObject(manifest[kind]) ? manifest[kind] : {};
      const entry = map[key];
      if (plainObject(entry) && typeof entry.sha256 === 'string' && entry.sha256 !== '') hashes.add(entry.sha256);
    }
    return hashes;
  }

  const candidateSessions = new Set([...Object.keys(catSessions), ...Object.keys(localSessions)]);
  for (const manifest of clientList) {
    if (plainObject(manifest) && plainObject(manifest.sessions)) {
      for (const id of Object.keys(manifest.sessions)) candidateSessions.add(id);
    }
  }
  for (const id of [...candidateSessions].sort()) {
    if (localSessions[id] || heldSessions.has(id)) continue; // local present / locally invalid
    if (tombSessions[id]) {
      skipped.push({ kind: 'session', id, reason: 'tombstoned' });
      continue;
    }
    const hashes = currentHashes('sessions', id);
    if (hashes.size === 0) {
      if (catSessions[id]) skipped.push({ kind: 'session', id, reason: 'orphan' });
      continue;
    }
    if (hashes.size > 1) {
      ambiguous.sessions.push(id);
      continue;
    }
    const sha256 = [...hashes][0];
    const rejectedEntry = plainObject(rejectedSessions[id]) ? rejectedSessions[id] : null;
    if (rejectedEntry !== null && rejectedEntry.sha256 === sha256) {
      // Structurally invalid remote content with an unchanged hash: do not
      // re-attempt the import. A changed remote hash falls through and retries.
      skipped.push({
        kind: 'session',
        id,
        reason: 'rejected',
        detail:
          typeof rejectedEntry.reason === 'string' && rejectedEntry.reason !== ''
            ? rejectedEntry.reason
            : 'invalid remote session',
      });
      continue;
    }
    const versions = plainObject(catSessions[id]) ? catSessions[id] : {};
    const version = plainObject(versions[sha256]) ? versions[sha256] : null;
    if (version === null) {
      skipped.push({ kind: 'session', id, reason: 'not-in-catalog' });
      continue;
    }
    const entry = { id, sha256 };
    entry.size = Number.isSafeInteger(version.size) && version.size >= 0 ? version.size : 0;
    const title = cleanTitle(version.title);
    if (title !== null) entry.title = title;
    pulls.sessions.push(entry);
  }

  if (syncFiles === true) {
    const candidateFiles = new Set([...Object.keys(catFiles), ...Object.keys(localFiles)]);
    for (const manifest of clientList) {
      if (plainObject(manifest) && plainObject(manifest.files)) {
        for (const path of Object.keys(manifest.files)) candidateFiles.add(path);
      }
    }
    for (const path of [...candidateFiles].sort()) {
      if (localFiles[path] || heldFiles.has(path)) continue;
      if (tombFiles[path]) {
        skipped.push({ kind: 'file', path, reason: 'tombstoned' });
        continue;
      }
      const hashes = currentHashes('files', path);
      if (hashes.size === 0) {
        if (catFiles[path]) skipped.push({ kind: 'file', path, reason: 'orphan' });
        continue;
      }
      if (hashes.size > 1) {
        ambiguous.files.push(path);
        continue;
      }
      const sha256 = [...hashes][0];
      const versions = plainObject(catFiles[path]) ? catFiles[path] : {};
      const version = plainObject(versions[sha256]) ? versions[sha256] : null;
      if (version === null) {
        skipped.push({ kind: 'file', path, reason: 'not-in-catalog' });
        continue;
      }
      pulls.files.push({
        path,
        sha256,
        size: Number.isSafeInteger(version.size) && version.size >= 0 ? version.size : 0,
      });
    }
  }

  return { pulls, ambiguous, skipped };
}

/**
 * Plan uploads: local manifest records whose content hash is absent from the
 * server catalog (same id/hash for sessions, path/hash for files). A new hash
 * for an existing id/path is uploaded as an additional server version. No file
 * entries are uploaded while `syncFiles` is false (carried-forward entries stay
 * in the manifest only).
 */
export function planUpload({ localManifest, catalog, syncFiles = true } = {}) {
  const catSessions = plainObject(catalog?.sessions) ? catalog.sessions : {};
  const catFiles = plainObject(catalog?.files) ? catalog.files : {};
  const localSessions = plainObject(localManifest?.sessions) ? localManifest.sessions : {};
  const localFiles = plainObject(localManifest?.files) ? localManifest.files : {};
  const sessions = [];
  const files = [];
  for (const id of Object.keys(localSessions).sort()) {
    const entry = localSessions[id];
    if (!plainObject(entry) || typeof entry.sha256 !== 'string') continue;
    const versions = plainObject(catSessions[id]) ? catSessions[id] : {};
    if (plainObject(versions[entry.sha256])) continue;
    const item = { id, sha256: entry.sha256, size: entry.size };
    const title = cleanTitle(entry.title);
    if (title !== null) item.title = title;
    sessions.push(item);
  }
  if (syncFiles === true) {
    for (const path of Object.keys(localFiles).sort()) {
      const entry = localFiles[path];
      if (!plainObject(entry) || typeof entry.sha256 !== 'string') continue;
      const versions = plainObject(catFiles[path]) ? catFiles[path] : {};
      if (plainObject(versions[entry.sha256])) continue;
      files.push({ path, sha256: entry.sha256, size: entry.size });
    }
  }
  return { sessions, files };
}

/**
 * Plan attachment work for the content-addressed session attachment store.
 *
 * `refs` are the unique attachment references from valid local sessions
 * (`[{sha256, size?, sessions?}]`), `local` is the verified-local map
 * (`{sha: {size}}`), `catalog` is `catalog.attachments` from the hub state.
 *
 *  - `manifest`: every locally verified ref -> `{sha: {size}}` (sent in the
 *    client manifest; the helper accepts old manifests without it);
 *  - `toFetch`: refs missing locally whose object is on the server (any
 *    catalog entry; attachments are retained and content-addressed);
 *  - `missing`: refs missing locally with no server copy;
 *  - `upload`: manifest entries absent from the server catalog (their bytes
 *    must be uploaded as `attachments` objects).
 * Attachment objects are never deleted, tombstoned, or suggested for cleanup.
 */
export function planAttachments({ refs, local, catalog } = {}) {
  const refList = Array.isArray(refs) ? refs : [];
  const localMap = plainObject(local) ? local : {};
  const catMap = plainObject(catalog) ? catalog : {};
  const manifest = {};
  const toFetch = [];
  const missing = [];
  const upload = [];
  const seen = new Set();
  for (const ref of refList) {
    if (!plainObject(ref) || typeof ref.sha256 !== 'string' || !ATTACHMENT_SHA_PATTERN.test(ref.sha256)) continue;
    if (seen.has(ref.sha256)) continue;
    seen.add(ref.sha256);
    const sessions = Array.isArray(ref.sessions)
      ? [...new Set(ref.sessions.filter((id) => typeof id === 'string' && id !== ''))].sort()
      : [];
    const sizeHint = Number.isSafeInteger(ref.size) && ref.size >= 0 ? ref.size : undefined;
    const localEntry = plainObject(localMap[ref.sha256]) ? localMap[ref.sha256] : null;
    if (localEntry !== null) {
      const size = Number.isSafeInteger(localEntry.size) && localEntry.size >= 0 ? localEntry.size : (sizeHint ?? 0);
      manifest[ref.sha256] = { size };
      if (!plainObject(catMap[ref.sha256])) upload.push({ sha256: ref.sha256, size });
      continue;
    }
    const item = { sha256: ref.sha256, ...(sizeHint === undefined ? {} : { size: sizeHint }), sessions };
    if (plainObject(catMap[ref.sha256])) toFetch.push(item);
    else missing.push(item);
  }
  const sortedManifest = {};
  for (const sha of Object.keys(manifest).sort()) sortedManifest[sha] = manifest[sha];
  const bySha = (left, right) => left.sha256.localeCompare(right.sha256);
  toFetch.sort(bySha);
  missing.sort(bySha);
  upload.sort(bySha);
  return { manifest: sortedManifest, toFetch, missing, upload };
}

// ---------------------------------------------------------------------------
// Cached server state -> status.server shape (pure)
// ---------------------------------------------------------------------------

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function sanitizeVersions(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry) => plainObject(entry) && typeof entry.sha256 === 'string')
    .map((entry) => ({
      sha256: entry.sha256,
      size: num(entry.size),
      addedAt: typeof entry.addedAt === 'string' ? entry.addedAt : null,
    }));
}

function sanitizeSuggestions(value) {
  const raw = plainObject(value) ? value : {};
  const sessions = (Array.isArray(raw.sessions) ? raw.sessions : [])
    .filter((entry) => plainObject(entry) && typeof entry.id === 'string')
    .map((entry) => ({
      id: entry.id,
      title: typeof entry.title === 'string' ? entry.title : '',
      size: num(entry.size),
      versions: sanitizeVersions(entry.versions),
      clients: [],
    }));
  const files = (Array.isArray(raw.files) ? raw.files : [])
    .filter((entry) => plainObject(entry) && typeof entry.path === 'string')
    .map((entry) => ({
      path: entry.path,
      size: num(entry.size),
      versions: sanitizeVersions(entry.versions),
      clients: [],
    }));
  return { ready: raw.ready === true, sessions, files };
}

/** `{code,message}` for a disconnected server cache entry. */
function disconnectedServer({ checkedAt, error, channel }) {
  const info = plainObject(error)
    ? { code: typeof error.code === 'string' ? error.code : 'ssh-failed', message: typeof error.message === 'string' ? error.message : String(error) }
    : { code: 'not-checked', message: '尚未连接 SSH 服务端。' };
  return {
    connected: false,
    checkedAt,
    error: info,
    channel: typeof channel === 'string' ? channel : '',
    helperVersion: null,
    clients: [],
    totals: { sessions: 0, files: 0, attachments: 0, sessionVersions: 0, fileVersions: 0, objects: 0, bytes: 0 },
    suggestions: { ready: false, sessions: [], files: [] },
  };
}

/**
 * Convert a raw helper `state` (or an error) into the UI `status.server`
 * contract. Never throws on malformed server payloads; missing pieces default
 * to empty values.
 */
export function buildServerStatus(rawState, { selfClientId = '', checkedAt, error = null, channel = '' } = {}) {
  const checked = typeof checkedAt === 'string' && checkedAt !== '' ? checkedAt : new Date().toISOString();
  if (error !== null && error !== undefined) {
    return disconnectedServer({ checkedAt: checked, error, channel });
  }
  if (!plainObject(rawState)) {
    return disconnectedServer({ checkedAt: checked, error: null, channel });
  }
  const catalog = plainObject(rawState.catalog) ? rawState.catalog : {};
  const catalogSessions = plainObject(catalog.sessions) ? catalog.sessions : {};
  const catalogFiles = plainObject(catalog.files) ? catalog.files : {};
  const catalogAttachments = plainObject(catalog.attachments) ? catalog.attachments : {};

  const clientsRaw = plainObject(rawState.clients) ? rawState.clients : {};
  const clients = [];
  for (const [clientId, manifest] of Object.entries(clientsRaw)) {
    if (!plainObject(manifest)) continue;
    const sessionsMap = plainObject(manifest.sessions) ? manifest.sessions : {};
    const filesMap = plainObject(manifest.files) ? manifest.files : {};
    const attachmentsMap = plainObject(manifest.attachments) ? manifest.attachments : {};
    clients.push({
      clientId,
      name: typeof manifest.name === 'string' ? manifest.name : '',
      platform: typeof manifest.platform === 'string' ? manifest.platform : '',
      workspaceTitle: typeof manifest.workspaceTitle === 'string' ? manifest.workspaceTitle : '',
      updatedAt: typeof manifest.updatedAt === 'string' ? manifest.updatedAt : null,
      isSelf: clientId === selfClientId,
      sessions: Object.keys(sessionsMap).length,
      files: Object.keys(filesMap).length,
      attachments: Object.keys(attachmentsMap).length,
    });
  }
  clients.sort(
    (left, right) =>
      Number(right.isSelf) - Number(left.isSelf) ||
      left.name.localeCompare(right.name) ||
      left.clientId.localeCompare(right.clientId),
  );

  let sessionVersions = 0;
  let fileVersions = 0;
  let bytes = 0;
  for (const id of Object.keys(catalogSessions)) {
    const versions = plainObject(catalogSessions[id]) ? catalogSessions[id] : {};
    for (const sha of Object.keys(versions)) {
      sessionVersions += 1;
      const version = versions[sha];
      if (plainObject(version)) bytes += num(version.size);
    }
  }
  for (const path of Object.keys(catalogFiles)) {
    const versions = plainObject(catalogFiles[path]) ? catalogFiles[path] : {};
    for (const sha of Object.keys(versions)) {
      fileVersions += 1;
      const version = versions[sha];
      if (plainObject(version)) bytes += num(version.size);
    }
  }
  let attachmentCount = 0;
  for (const sha of Object.keys(catalogAttachments)) {
    if (!ATTACHMENT_SHA_PATTERN.test(sha)) continue;
    attachmentCount += 1;
    const entry = catalogAttachments[sha];
    if (plainObject(entry)) bytes += num(entry.size);
  }

  // Prefer the helper's own stats (it knows about object dedup); fall back to
  // sums over the catalog for simplified/fake states. Helper stats' objects/
  // bytes include unique attachment objects.
  const stats = plainObject(rawState.stats) ? rawState.stats : null;
  const statNumber = (key, fallback) =>
    stats !== null && typeof stats[key] === 'number' && Number.isFinite(stats[key]) && stats[key] >= 0
      ? stats[key]
      : fallback;
  const totals = {
    sessions: statNumber('sessions', Object.keys(catalogSessions).length),
    files: statNumber('files', Object.keys(catalogFiles).length),
    attachments: statNumber('attachments', attachmentCount),
    sessionVersions: statNumber('sessionVersions', sessionVersions),
    fileVersions: statNumber('fileVersions', fileVersions),
    objects: statNumber('objects', sessionVersions + fileVersions + attachmentCount),
    bytes: statNumber('bytes', bytes),
  };

  return {
    connected: true,
    checkedAt: checked,
    error: null,
    channel: typeof rawState.channel === 'string' ? rawState.channel : typeof channel === 'string' ? channel : '',
    helperVersion: typeof rawState.helperVersion === 'string' ? rawState.helperVersion : null,
    clients,
    totals,
    suggestions: sanitizeSuggestions(rawState.suggestions),
  };
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

/**
 * Normalize the helper's cleanup summary. The helper reports removed
 * `sessions`/`files` as arrays of ids/paths plus numeric `objects`/`bytes`;
 * the host/UI contract is counts plus the removed ids/paths for display.
 */
function normalizeCleanup(value) {
  const raw = plainObject(value) ? value : {};
  const count = (input) =>
    Array.isArray(input) ? input.length : Number.isSafeInteger(input) && input >= 0 ? input : 0;
  return {
    sessions: count(raw.sessions),
    files: count(raw.files),
    objects: Number.isSafeInteger(raw.objects) && raw.objects >= 0 ? raw.objects : 0,
    bytes: Number.isSafeInteger(raw.bytes) && raw.bytes >= 0 ? raw.bytes : 0,
    sessionIds: Array.isArray(raw.sessions) ? raw.sessions.filter((id) => typeof id === 'string') : [],
    filePaths: Array.isArray(raw.files) ? raw.files.filter((path) => typeof path === 'string') : [],
  };
}

/** Errors that mean the SSH/server path itself is unusable. */
function isConnectivityError(error) {
  const code = error?.code;
  return ['ssh-failed', 'timeout', 'helper-missing', 'tar-failed', 'invalid-argument', 'transport-unavailable'].includes(
    code,
  );
}

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

/**
 * SSH hub sync engine. Serializes test/sync/cleanup/settings operations through
 * one mutex (`busy`/`operation` reflect it), caches the last server state for
 * `/status` (status never SSHes), and persists per-channel local state.
 *
 * `createTransport(options)` receives `{target, port, keyPath, remoteRoot,
 * channel, logger}` and returns an object with the transport methods from
 * DESIGN (`test/state/upload/fetch/cleanup`).
 */
export class HubSyncEngine {
  constructor({
    store,
    adapter,
    createTransport,
    logger,
    now = () => new Date(),
    platform = process.platform,
    onSessionsAdded = null,
  } = {}) {
    if (!store || !adapter || typeof createTransport !== 'function') {
      throw new TypeError('HubSyncEngine requires store, adapter, and createTransport');
    }
    this.store = store;
    this.adapter = adapter;
    this.createTransport = createTransport;
    this.logger = logger;
    this.now = now;
    this.platform = platform;
    // Optional host hook: receives the ids of sessions that were imported or
    // had a missing projection-cache row primed, so the host can announce them
    // to open clients (`api-session/added`). Fail-soft.
    this.onSessionsAdded = typeof onSessionsAdded === 'function' ? onSessionsAdded : null;
    this._tail = Promise.resolve();
    this._active = 0;
    this._operation = null;
    /** Queued/running operations in order; lets a sync wait for a local warm-up. */
    this._ops = [];
    /** @type {null | {rawState: object|null, checkedAt: string, error: {code:string,message:string}|null, channel: string}} */
    this._server = null;
  }

  get busy() {
    return this._active > 0;
  }

  get operation() {
    return this._operation;
  }

  /** Cached `status.server` value, or null when nothing has been checked yet. */
  getCachedServer() {
    if (this._server === null) return null;
    const cached = this._server;
    const settings = this.store.state?.settings ?? {};
    return buildServerStatus(cached.rawState, {
      selfClientId: this.store.state?.deviceId ?? '',
      checkedAt: cached.checkedAt,
      error: cached.error,
      channel: cached.channel ?? settings.channel ?? '',
    });
  }

  clearServerCache() {
    this._server = null;
  }

  _iso() {
    const value = typeof this.now === 'function' ? this.now() : this.now;
    return isoOf(value);
  }

  _cacheSuccess(rawState) {
    const settings = this.store.state?.settings ?? {};
    this._server = {
      rawState,
      checkedAt: this._iso(),
      error: null,
      channel: typeof rawState?.channel === 'string' ? rawState.channel : (settings.channel ?? ''),
    };
  }

  _cacheFailure(error) {
    const settings = this.store.state?.settings ?? {};
    const cached = this._server;
    this._server = {
      rawState: null,
      checkedAt: this._iso(),
      error: errorInfo(error),
      channel: cached?.channel ?? settings.channel ?? '',
    };
  }

  _transport() {
    const settings = this.store.state.settings;
    const options = {
      target: settings.sshTarget,
      port: settings.sshPort,
      keyPath: settings.sshKeyPath,
      remoteRoot: settings.remoteRoot,
      channel: settings.channel,
      logger: this.logger,
    };
    let transport;
    try {
      transport = this.createTransport(options);
    } catch (error) {
      throw asHubError(error);
    }
    if (!transport || typeof transport !== 'object') {
      throw new HubSyncError('transport-unavailable', 'SSH 传输不可用。', 503);
    }
    return transport;
  }

  async _save() {
    try {
      await this.store.save();
    } catch (error) {
      this.logger?.warn?.(`dsh-lan-sync: failed to persist state: ${error?.code ?? error?.message ?? 'error'}`);
    }
  }

  /**
   * Run `fn` under the engine mutex. With `rejectIfBusy` a concurrent call is
   * rejected immediately with `busy` (used by /sync and /cleanup); otherwise it
   * waits for the current operation (used by /test and /settings).
   */
  _exclusive(operation, fn, { rejectIfBusy = false } = {}) {
    // A sync/cleanup conflicts with any in-flight sync/test/cleanup/settings
    // operation, but not with a local projection-cache warm-up: it queues
    // behind a warm-up instead of reporting busy (startup warm-up runs
    // automatically, so a user-triggered sync must never race into a 409).
    if (rejectIfBusy && this._ops.some((entry) => entry.operation !== 'warm-cache')) {
      return Promise.reject(new HubSyncError('busy', '已有同步任务正在运行，请稍后再试。', 409));
    }
    const entry = { operation };
    this._ops.push(entry);
    this._active += 1;
    const previous = this._tail;
    let release;
    this._tail = new Promise((resolve) => {
      release = resolve;
    });
    const run = (async () => {
      try {
        await previous;
        this._operation = operation;
        return await fn();
      } finally {
        this._operation = null;
        this._active -= 1;
        const index = this._ops.indexOf(entry);
        if (index >= 0) this._ops.splice(index, 1);
        release();
      }
    })();
    return run;
  }

  /** Host-facing wrapper for operations that must not overlap syncs (settings). */
  runExclusive(operation, fn) {
    return this._exclusive(operation, fn);
  }

  /** Test connectivity, install/refresh the helper, cache server state. */
  async test() {
    return this._exclusive('test', async () => {
      try {
        const transport = this._transport();
        if (typeof transport.test !== 'function') {
          throw new HubSyncError('transport-unavailable', 'SSH 传输不支持连接测试。', 503);
        }
        const tested = await transport.test();
        if (!plainObject(tested) || !plainObject(tested.state)) {
          throw new HubSyncError('invalid-response', 'SSH 测试返回了无法识别的结果。', 502);
        }
        this._cacheSuccess(tested.state);
        const test = {
          hostname: typeof tested.hostname === 'string' ? tested.hostname : '',
          python: typeof tested.python === 'string' ? tested.python : '',
          helperVersion: typeof tested.helperVersion === 'string' ? tested.helperVersion : null,
        };
        this.store.appendLog(
          'info',
          `SSH 连接正常：${test.hostname || '?'}（Python ${test.python || '?'}，helper ${test.helperVersion || '?'}）。`,
        );
        await this._save();
        return { ok: true, test };
      } catch (error) {
        const info = errorInfo(error);
        this._cacheFailure(error);
        this.store.appendLog('warn', `SSH 连接测试失败：${info.message}`);
        await this._save();
        return { ok: false, test: null, error: info };
      }
    });
  }

  /** Explicit server cleanup. Never called automatically. */
  async cleanup() {
    return this._exclusive(
      'cleanup',
      async () => {
        try {
          const transport = this._transport();
          if (typeof transport.cleanup !== 'function') {
            throw new HubSyncError('transport-unavailable', 'SSH 传输不支持服务端清理。', 503);
          }
          const outcome = await transport.cleanup();
          if (!plainObject(outcome) || !plainObject(outcome.state)) {
            throw new HubSyncError('invalid-response', '服务端清理返回了无法识别的结果。', 502);
          }
          const cleanup = normalizeCleanup(outcome.cleanup);
          this._cacheSuccess(outcome.state);
          this.store.appendLog(
            'info',
            `服务端清理完成：移除 ${cleanup.sessions} 个会话记录、${cleanup.files} 个文件记录、${cleanup.objects} 个对象（${cleanup.bytes} 字节）。`,
          );
          await this._save();
          return { ok: true, cleanup };
        } catch (error) {
          const info = errorInfo(error);
          // A helper-side refusal (e.g. fewer than two registered clients) does
          // not mean the server is unreachable; only mark the cache disconnected
          // when the SSH path itself failed.
          if (isConnectivityError(error)) this._cacheFailure(error);
          this.store.appendLog('warn', `服务端清理失败：${info.message}`);
          await this._save();
          return { ok: false, cleanup: null, error: info };
        }
      },
      { rejectIfBusy: true },
    );
  }

  /** Run one sync (manual or auto). Concurrent calls reject with `busy`. */
  async sync({ trigger = 'manual' } = {}) {
    return this._exclusive('sync', () => this._sync(trigger), { rejectIfBusy: true });
  }

  /** Fail-soft hook: tell the host which sessions should be announced/refreshed. */
  async _announceSessionsAdded(ids) {
    if (this.onSessionsAdded === null) return;
    const unique = [...new Set((Array.isArray(ids) ? ids : []).filter((id) => typeof id === 'string' && id !== ''))];
    if (unique.length === 0) return;
    try {
      await this.onSessionsAdded(unique);
    } catch (error) {
      this.logger?.debug?.(`dsh-lan-sync: session-added announcement failed: ${error?.message ?? error}`);
    }
  }

  /**
   * Fail-soft projection-cache warm-up for existing local sessions. Never
   * throws and never blocks the sync; counts are logged. Must be called while
   * the caller already holds the engine lock.
   */
  async _warmProjectionCache(workspaceId, { scan } = {}) {
    const empty = {
      workspaceId,
      available: false,
      scanned: 0,
      alreadyCached: 0,
      primed: 0,
      skipped: 0,
      primedIds: [],
      errors: [],
      ok: true,
    };
    if (typeof this.adapter.warmProjectionCache !== 'function') return empty;
    let warmed;
    try {
      warmed = await this.adapter.warmProjectionCache(workspaceId, scan === undefined ? {} : { scan });
    } catch (error) {
      const info = errorInfo(error);
      this.store.appendLog('warn', `投影缓存预热失败：${info.message}`);
      return { ...empty, ok: false, error: info, errors: [info] };
    }
    const result = {
      workspaceId: typeof warmed?.workspaceId === 'string' ? warmed.workspaceId : workspaceId,
      available: warmed?.available === true,
      scanned: Number.isSafeInteger(warmed?.scanned) ? warmed.scanned : 0,
      alreadyCached: Number.isSafeInteger(warmed?.alreadyCached) ? warmed.alreadyCached : 0,
      primed: Number.isSafeInteger(warmed?.primed) ? warmed.primed : 0,
      skipped: Number.isSafeInteger(warmed?.skipped) ? warmed.skipped : 0,
      primedIds: Array.isArray(warmed?.primedIds)
        ? warmed.primedIds.filter((id) => typeof id === 'string' && id !== '')
        : [],
      errors: Array.isArray(warmed?.errors) ? warmed.errors.slice(0, 20) : [],
      ok: true,
    };
    if (result.primed > 0) {
      this.store.appendLog('info', `投影缓存已预热：${result.primed} 个会话（工作区 ${result.workspaceId || '?'}）。`);
    }
    if (result.errors.length > 0) {
      const first = result.errors[0];
      this.store.appendLog(
        'warn',
        `投影缓存预热：${result.errors.length} 个会话失败（${first?.message ?? 'unknown'}）。`,
      );
    }
    return result;
  }

  /**
   * Warm missing projection-cache records for the selected (or provided)
   * workspace's valid sessions (restored logs without cache rows, sessions
   * pulled before priming existed) and announce primed sessions to open
   * clients. Serialized with sync/test/cleanup.
   *
   * @param {{ workspaceId?: string }} [options]
   * @returns {Promise<{ok: boolean, result: object, error?: {code:string,message:string}}>}
   */
  async warmProjectionCache({ workspaceId } = {}) {
    return this._exclusive('warm-cache', async () => {
      const settings = this.store.state.settings;
      const target = typeof workspaceId === 'string' && workspaceId !== '' ? workspaceId : settings.workspaceId;
      const result = {
        workspaceId: typeof target === 'string' ? target : '',
        available: false,
        scanned: 0,
        alreadyCached: 0,
        primed: 0,
        skipped: 0,
        primedIds: [],
        errors: [],
      };
      if (typeof target !== 'string' || target.trim() === '') {
        return {
          ok: false,
          result,
          error: { code: 'no-workspace', message: '请先在“本机工作区”中选择要预热的工作区。' },
        };
      }
      const warmed = await this._warmProjectionCache(target);
      const { ok: warmedOk, error: warmedError, ...counts } = warmed;
      Object.assign(result, counts);
      if (result.primedIds.length > 0) {
        await this._announceSessionsAdded(result.primedIds);
      }
      await this._save();
      if (warmedOk === false || warmedError !== undefined) {
        return {
          ok: false,
          result,
          error: warmedError ?? { code: 'warm-failed', message: '投影缓存预热失败。' },
        };
      }
      return { ok: true, result };
    });
  }

  async _sync(trigger) {
    const at = this._iso();
    const settings = { ...this.store.state.settings };
    const channel = settings.channel;
    const workspaceId = settings.workspaceId;
    const syncFiles = settings.syncFiles === true;
    const result = {
      at,
      trigger: typeof trigger === 'string' && trigger !== '' ? trigger : 'manual',
      channel,
      pulled: { sessions: 0, files: 0 },
      pushed: { sessions: 0, files: 0 },
      uploadedObjects: 0,
      attachments: { fetched: 0, uploaded: 0, present: 0 },
      missingAttachments: [],
      skipped: [],
      ambiguous: { sessions: [], files: [] },
      errors: [],
    };
    // Local quarantine of structurally rejected remote sessions: keyed by id
    // and bound to the rejected content hash. Persisted regardless of whether
    // the upload commits (it is not part of the server manifest/tombstones);
    // early failures keep the previous value.
    const initialChannelState = this.store.channelState(channel);
    let rejectedSessions = plainObject(initialChannelState.rejected?.sessions)
      ? { ...initialChannelState.rejected.sessions }
      : {};

    const finish = async ({ commit = false, manifest = null, tombstones = null } = {}) => {
      const ok = result.errors.length === 0;
      const channelState = this.store.ensureChannel(channel);
      channelState.lastResult = sanitizeResult(result);
      channelState.rejected = { sessions: { ...rejectedSessions } };
      if (commit === true && manifest !== null && tombstones !== null) {
        channelState.lastManifest = {
          sessions: { ...manifest.sessions },
          files: { ...manifest.files },
        };
        channelState.tombstones = {
          sessions: { ...tombstones.sessions },
          files: { ...tombstones.files },
        };
        channelState.lastSyncAt = result.at;
      }
      const label = result.trigger === 'auto' ? '自动' : '手动';
      const attachmentBits = [];
      if (result.attachments.fetched > 0) attachmentBits.push(`拉取 ${result.attachments.fetched} 个`);
      if (result.attachments.uploaded > 0) attachmentBits.push(`上传 ${result.attachments.uploaded} 个`);
      if (result.missingAttachments.length > 0) attachmentBits.push(`缺失 ${result.missingAttachments.length} 个`);
      const attachmentNote = attachmentBits.length > 0 ? `；附件：${attachmentBits.join('，')}` : '';
      if (ok) {
        this.store.appendLog(
          'info',
          `SSH 备份同步完成（${label}）：推送 ${result.pushed.sessions} 个会话 / ${result.pushed.files} 个文件，拉取 ${result.pulled.sessions} 个会话 / ${result.pulled.files} 个文件${attachmentNote}。`,
        );
      } else {
        const first = result.errors[0];
        this.store.appendLog(
          'warn',
          `SSH 备份同步出现 ${result.errors.length} 个错误（${label}）：${first?.message ?? '未知错误'}${attachmentNote}。`,
        );
      }
      if (result.missingAttachments.length > 0) {
        const shas = result.missingAttachments
          .slice(0, 3)
          .map((entry) => String(entry.sha256 ?? '').slice(0, 12))
          .join('、');
        const sessionIds = [...new Set(result.missingAttachments.flatMap((entry) => (Array.isArray(entry.sessions) ? entry.sessions : [])))]
          .slice(0, 3)
          .join('、');
        this.store.appendLog(
          'warn',
          `会话附件缺失：${result.missingAttachments.length} 个（${shas}${sessionIds === '' ? '' : `；会话 ${sessionIds}`}）；相关会话可能无法继续。`,
        );
      }
      await this._save();
      if (ok) return { ok: true, result };
      const first = result.errors[0] ?? null;
      return {
        ok: false,
        result,
        error: first
          ? { code: first.code ?? 'sync-failed', message: first.message ?? '同步失败。' }
          : { code: 'sync-failed', message: '同步失败。' },
      };
    };

    if (typeof workspaceId !== 'string' || workspaceId.trim() === '') {
      result.errors.push({ code: 'no-workspace', message: '请先在“本机工作区”中选择要备份的工作区。' });
      return finish();
    }

    // 1. Fetch server state (also installs/updates the helper). Failure here is
    //    fatal for this sync; the server cache becomes disconnected.
    let transport;
    let serverState;
    try {
      transport = this._transport();
      if (typeof transport.state !== 'function') {
        throw new HubSyncError('transport-unavailable', 'SSH 传输不可用。', 503);
      }
      serverState = await transport.state();
      if (!plainObject(serverState)) {
        throw new HubSyncError('invalid-response', 'SSH 服务端返回了无法识别的状态。', 502);
      }
      this._cacheSuccess(serverState);
    } catch (error) {
      const info = errorInfo(error);
      result.errors.push({ code: info.code, message: info.message });
      this._cacheFailure(error);
      return finish();
    }
    const catalog = plainObject(serverState.catalog) ? serverState.catalog : {};
    const clients = plainObject(serverState.clients) ? serverState.clients : {};

    // 2. Scan the selected workspace. `scanWorkspace` itself reports invalid /
    //    unreadable sessions and files as `skipped`.
    let scan;
    try {
      scan = await this.adapter.scanWorkspace(workspaceId, { syncFiles });
    } catch (error) {
      const info = errorInfo(error);
      result.errors.push({
        code: info.code === 'hub-error' ? 'scan-failed' : info.code,
        message: `扫描工作区失败：${info.message}`,
      });
      return finish();
    }
    const scanSkipped = Array.isArray(scan?.skipped) ? scan.skipped : [];
    for (const entry of scanSkipped) result.skipped.push(normalizeSkip(entry));
    const heldSessions = scanSkipped
      .filter((entry) => entry?.kind === 'session' && typeof entry.id === 'string')
      .map((entry) => entry.id);
    const heldFiles = scanSkipped
      .filter((entry) => entry?.kind === 'file' && typeof entry.path === 'string')
      .map((entry) => entry.path);

    // Attachment refs from valid scanned sessions (and, below, from sessions
    // successfully pulled in this sync). Attachments are content-addressed
    // session data: they are not gated by `syncFiles`, never tombstoned, and
    // never deleted/suggested by cleanup.
    const attachmentRefs = new Map();
    const addAttachmentRefs = (refs, sessionId) => {
      for (const ref of Array.isArray(refs) ? refs : []) {
        if (ref === null || typeof ref !== 'object' || typeof ref.sha256 !== 'string') continue;
        let entry = attachmentRefs.get(ref.sha256);
        if (entry === undefined) {
          entry = { sha256: ref.sha256, sizes: new Set(), sessions: new Set() };
          attachmentRefs.set(ref.sha256, entry);
        }
        if (Number.isSafeInteger(ref.size) && ref.size >= 0) entry.sizes.add(ref.size);
        if (typeof sessionId === 'string' && sessionId !== '') entry.sessions.add(sessionId);
      }
    };
    for (const entry of Array.isArray(scan?.sessions) ? scan.sessions : []) {
      addAttachmentRefs(entry?.attachments, entry?.id);
    }
    // Objects collected for the upload (sessions, files, and attachments).
    const objects = [];

    // 2b. Warm projection caches for existing local sessions that have no
    //     cache row (e.g. restored historical logs). Fail-soft and reuses this
    //     scan; primed sessions are announced to open clients after pulls.
    const announceIds = new Set();
    const warmed = await this._warmProjectionCache(workspaceId, { scan });
    for (const id of Array.isArray(warmed.primedIds) ? warmed.primedIds : []) announceIds.add(id);

    // Hub content hashes: SHA-256 of normalized session text bytes. The real
    // adapter exposes `contentSha256`/`contentSize`; a simplified test adapter
    // may only provide sha256/size over the bytes it returns from readSession.
    const scanSessions = (Array.isArray(scan?.sessions) ? scan.sessions : []).map((entry) => ({
      id: entry.id,
      sha256: typeof entry.contentSha256 === 'string' ? entry.contentSha256 : entry.sha256,
      size: Number.isSafeInteger(entry.contentSize) ? entry.contentSize : entry.size,
    }));
    const scanFiles = (Array.isArray(scan?.files) ? scan.files : []).map((entry) => ({
      path: entry.path,
      sha256: entry.sha256,
      size: entry.size,
    }));

    // 3. Build the local manifest + tombstones from the scan and previous state.
    const channelSnapshot = this.store.channelState(channel);
    const previous = plainObject(channelSnapshot.lastManifest)
      ? channelSnapshot.lastManifest
      : { sessions: {}, files: {} };
    const previousTombstones = plainObject(channelSnapshot.tombstones)
      ? channelSnapshot.tombstones
      : { sessions: {}, files: {} };
    const titles = {};
    for (const entry of scanSessions) {
      const prev = previous.sessions?.[entry.id];
      if (prev && prev.sha256 === entry.sha256 && typeof prev.title === 'string' && prev.title !== '') {
        titles[entry.id] = prev.title;
      }
    }
    const localPlan = planLocalManifest({
      scan: { sessions: scanSessions, files: scanFiles, skipped: scanSkipped },
      previous,
      tombstones: previousTombstones,
      syncFiles,
      titles,
      now: at,
    });
    const manifest = localPlan.manifest;
    let tombstones = localPlan.tombstones;

    // 4. Plan and apply pulls: only single distinct current hash, never
    //    overwrite, never tombstoned, skip files when syncFiles is off.
    const pullPlan = planPull({
      catalog,
      clients,
      localManifest: manifest,
      tombstones,
      held: { sessions: heldSessions, files: heldFiles },
      rejected: { sessions: rejectedSessions },
      syncFiles,
    });
    result.ambiguous.sessions.push(...pullPlan.ambiguous.sessions);
    result.ambiguous.files.push(...pullPlan.ambiguous.files);
    for (const entry of pullPlan.skipped) result.skipped.push(normalizeSkip(entry));

    if (pullPlan.pulls.sessions.length > 0 || pullPlan.pulls.files.length > 0) {
      const refs = [
        ...pullPlan.pulls.sessions.map((pull) => `sessions/${pull.sha256}`),
        ...pullPlan.pulls.files.map((pull) => `files/${pull.sha256}`),
      ];
      let fetched = null;
      try {
        if (typeof transport.fetch !== 'function') {
          throw new HubSyncError('transport-unavailable', 'SSH 传输不支持拉取。', 503);
        }
        const map = await transport.fetch(refs);
        if (!(map instanceof Map)) {
          throw new HubSyncError('invalid-response', 'SSH 传输返回了无法识别的拉取结果。', 502);
        }
        fetched = map;
      } catch (error) {
        const info = errorInfo(error);
        result.errors.push({ code: info.code, message: `拉取服务端对象失败：${info.message}` });
      }
      if (fetched !== null) {
        for (const pull of pullPlan.pulls.sessions) {
          const bytes = toBuffer(fetched.get(`sessions/${pull.sha256}`));
          if (bytes === null) {
            result.errors.push({
              code: 'missing-object',
              message: `服务端缺少会话 ${pull.id} 的内容。`,
              kind: 'session',
              id: pull.id,
            });
            continue;
          }
          if (sha256Hex(bytes) !== pull.sha256) {
            result.errors.push({
              code: 'hash-mismatch',
              message: `服务端会话 ${pull.id} 的内容与校验和不一致，已跳过。`,
              kind: 'session',
              id: pull.id,
            });
            continue;
          }
          const text = bytes.toString('utf8');
          try {
            // Validates the log (inspectSessionLog) and never overwrites
            // existing content; a live session or existing different artifact
            // is rejected inside the adapter.
            await this.adapter.importSession(workspaceId, {
              id: pull.id,
              text,
              kind: 'remote',
              replace: false,
            });
          } catch (error) {
            const info = errorInfo(error);
            if (info.code === 'invalid-session') {
              // Structurally invalid remote log (bad header/seed cut, empty
              // stub, wrong-session v4 delivery marker, ...). Quarantine it by
              // id + content hash so future syncs skip it instead of retrying
              // the import every time; a changed remote hash is retried. This
              // is NOT a local tombstone and never touches the server.
              const reason = typeof info.message === 'string' && info.message !== '' ? info.message.slice(0, 300) : 'invalid remote session';
              rejectedSessions[pull.id] = { sha256: pull.sha256, reason, at };
              result.skipped.push({
                kind: 'session',
                id: pull.id,
                reason: 'rejected',
                detail: reason.slice(0, 400),
              });
              continue;
            }
            result.errors.push({
              code: info.code === 'hub-error' ? 'import-failed' : info.code,
              message: `拉取会话 ${pull.id} 失败：${info.message}`,
              kind: 'session',
              id: pull.id,
            });
            continue;
          }
          const entry = { sha256: pull.sha256, size: bytes.length };
          const title = cleanTitle(pull.title) ?? deriveSessionTitle(text);
          if (title !== null) entry.title = title;
          manifest.sessions[pull.id] = entry;
          delete tombstones.sessions[pull.id];
          delete rejectedSessions[pull.id];
          // Attachment refs of the newly pulled session are materialized below
          // (from the hub when available; unavailable refs are warnings).
          addAttachmentRefs(extractAttachmentRefs(text), pull.id);
          announceIds.add(pull.id);
          result.pulled.sessions += 1;
        }
        for (const pull of pullPlan.pulls.files) {
          const bytes = toBuffer(fetched.get(`files/${pull.sha256}`));
          if (bytes === null) {
            result.errors.push({
              code: 'missing-object',
              message: `服务端缺少文件 ${pull.path} 的内容。`,
              kind: 'file',
              path: pull.path,
            });
            continue;
          }
          if (sha256Hex(bytes) !== pull.sha256) {
            result.errors.push({
              code: 'hash-mismatch',
              message: `服务端文件 ${pull.path} 的内容与校验和不一致，已跳过。`,
              kind: 'file',
              path: pull.path,
            });
            continue;
          }
          try {
            // `conflict:true`: never overwrite an existing file with different
            // content; identical bytes are an idempotent success.
            await this.adapter.writeFile(workspaceId, pull.path, bytes, { conflict: true });
          } catch (error) {
            const info = errorInfo(error);
            result.errors.push({
              code: info.code === 'hub-error' ? 'pull-failed' : info.code,
              message: `拉取文件 ${pull.path} 失败：${info.message}`,
              kind: 'file',
              path: pull.path,
            });
            continue;
          }
          manifest.files[pull.path] = { sha256: pull.sha256, size: bytes.length };
          delete tombstones.files[pull.path];
          result.pulled.files += 1;
        }
      }
    }

    // Retire quarantine entries that no longer apply: local now, the rejected
    // catalog version is gone (catalog disappeared), or a changed remote hash
    // was retried above (success cleared it, a fresh rejection replaced it).
    for (const id of Object.keys(rejectedSessions)) {
      if (manifest.sessions[id]) {
        delete rejectedSessions[id];
        continue;
      }
      const versions = plainObject(catalog.sessions?.[id]) ? catalog.sessions[id] : null;
      const rejected = rejectedSessions[id];
      if (versions === null || !plainObject(rejected) || !plainObject(versions[rejected.sha256])) {
        delete rejectedSessions[id];
      }
    }

    // 4c. Session attachments. Materialize missing local attachment objects
    //     from the hub when available (covers already-local sessions such as a
    //     previously pulled session whose images never arrived, as well as
    //     newly pulled sessions), then plan uploads for locally present refs.
    //     Unavailable refs are reported in `missingAttachments` (warnings):
    //     session logs are never rewritten, and the next sync retries.
    let manifestAttachments = {};
    {
      const refList = [...attachmentRefs.values()]
        .sort((left, right) => left.sha256.localeCompare(right.sha256))
        .map((entry) => ({
          sha256: entry.sha256,
          ...(entry.sizes.size === 1 ? { size: [...entry.sizes][0] } : {}),
          sessions: [...entry.sessions].sort(),
        }));
      const catalogAttachments = plainObject(catalog.attachments) ? catalog.attachments : {};
      let present = {};
      const localReasons = new Map();
      if (refList.length > 0) {
        if (typeof this.adapter.inspectAttachments === 'function') {
          try {
            const local = await this.adapter.inspectAttachments(
              refList.map((entry) => ({
                sha256: entry.sha256,
                ...(entry.size === undefined ? {} : { size: entry.size }),
              })),
            );
            present = plainObject(local?.present) ? { ...local.present } : {};
            for (const entry of Array.isArray(local?.missing) ? local.missing : []) {
              if (entry !== null && typeof entry === 'object' && typeof entry.sha256 === 'string' && typeof entry.reason === 'string') {
                localReasons.set(entry.sha256, entry.reason);
              }
            }
          } catch (error) {
            const info = errorInfo(error);
            result.errors.push({
              code: info.code === 'hub-error' ? 'attachment-check-failed' : info.code,
              message: `检查本地附件失败：${info.message}`,
            });
            for (const entry of refList) localReasons.set(entry.sha256, 'check-failed');
          }
        } else {
          for (const entry of refList) localReasons.set(entry.sha256, 'unsupported');
        }
      }

      const planBefore = planAttachments({ refs: refList, local: present, catalog: catalogAttachments });
      const fetchFailures = new Map();
      if (planBefore.toFetch.length > 0) {
        let fetched = null;
        try {
          if (typeof transport.fetch !== 'function') {
            throw new HubSyncError('transport-unavailable', 'SSH 传输不支持拉取。', 503);
          }
          const map = await transport.fetch(planBefore.toFetch.map((entry) => `attachments/${entry.sha256}`));
          if (!(map instanceof Map)) {
            throw new HubSyncError('invalid-response', 'SSH 传输返回了无法识别的拉取结果。', 502);
          }
          fetched = map;
        } catch (error) {
          const info = errorInfo(error);
          result.errors.push({ code: info.code, message: `拉取附件失败：${info.message}` });
          for (const entry of planBefore.toFetch) fetchFailures.set(entry.sha256, 'fetch-failed');
        }
        if (fetched !== null) {
          for (const entry of planBefore.toFetch) {
            const bytes = toBuffer(fetched.get(`attachments/${entry.sha256}`));
            if (bytes === null) {
              fetchFailures.set(entry.sha256, 'missing-object');
              continue;
            }
            if (sha256Hex(bytes) !== entry.sha256) {
              fetchFailures.set(entry.sha256, 'hash-mismatch');
              continue;
            }
            if (Number.isSafeInteger(entry.size) && bytes.length !== entry.size) {
              fetchFailures.set(entry.sha256, 'size-mismatch');
              continue;
            }
            try {
              const written = await this.adapter.writeAttachment(entry.sha256, bytes);
              present[entry.sha256] = {
                size: Number.isSafeInteger(written?.size) ? written.size : bytes.length,
              };
              result.attachments.fetched += 1;
            } catch (error) {
              const info = errorInfo(error);
              fetchFailures.set(entry.sha256, info.code === 'hub-error' ? 'write-failed' : info.code ?? 'write-failed');
            }
          }
        }
      }

      const plan = planAttachments({ refs: refList, local: present, catalog: catalogAttachments });
      manifestAttachments = plan.manifest;
      // Upload locals absent from the catalog. Each object is read + verified
      // before being added; if it cannot be read the manifest entry is dropped
      // (the helper requires bytes for every manifest attachment) and an error
      // is recorded so the next sync retries.
      for (const item of plan.upload) {
        try {
          const read = await this.adapter.readAttachment(item.sha256);
          const data = toBuffer(read?.data);
          if (data === null) throw new HubSyncError('invalid-attachment', 'attachment data unavailable');
          if (sha256Hex(data) !== item.sha256) {
            throw new HubSyncError('invalid-attachment', 'attachment content hash mismatch');
          }
          if (Number.isSafeInteger(read?.size) && read.size !== data.length) {
            throw new HubSyncError('invalid-attachment', 'attachment size mismatch');
          }
          objects.push({ kind: 'attachments', sha256: item.sha256, data });
          result.attachments.uploaded += 1;
        } catch (error) {
          const info = errorInfo(error);
          delete manifestAttachments[item.sha256];
          result.errors.push({
            code: info.code === 'hub-error' ? 'attachment-upload-failed' : info.code ?? 'attachment-upload-failed',
            message: `读取本地附件 ${item.sha256.slice(0, 12)}… 失败：${info.message}`,
            sha256: item.sha256,
          });
        }
      }
      result.attachments.present = Object.keys(manifestAttachments).length;

      // Missing = refs not materialized locally after the fetch attempt. These
      // are warnings (not errors): sessions still sync, histories are untouched,
      // and the next sync retries.
      const missing = [];
      for (const entry of refList) {
        if (plainObject(present[entry.sha256])) continue;
        const inCatalog = plainObject(catalogAttachments[entry.sha256]);
        const localReason = localReasons.get(entry.sha256);
        const reason =
          fetchFailures.get(entry.sha256) ??
          (inCatalog
            ? 'fetch-failed'
            : localReason !== undefined && localReason !== 'missing'
              ? localReason
              : 'not-on-server');
        missing.push({
          sha256: entry.sha256,
          ...(entry.size === undefined ? {} : { size: entry.size }),
          reason,
          sessions: entry.sessions,
        });
      }
      result.missingAttachments = missing;
    }

    // Announce newly imported / cache-primed sessions to open Web clients
    // before the (slower) upload phase, so rows/titles refresh as soon as the
    // local records exist. The host hook is fail-soft.
    if (announceIds.size > 0) await this._announceSessionsAdded([...announceIds]);

    // 5. Prepare uploads. Read each record that needs a new object; the content
    //    hash/size are recomputed from the bytes actually read so the manifest
    //    never references content that was not uploaded. Any read/validation
    //    failure aborts the whole upload (transactional; local state is not
    //    advanced and the server keeps the previous manifest).
    const uploadPlan = planUpload({ localManifest: manifest, catalog, syncFiles });
    // Different files/sessions can legitimately have identical bytes (empty
    // files, copied content). The object store is content-addressed, so never
    // put the same kind+hash into the upload tar twice; the helper rejects
    // duplicate tar members as a safety measure.
    const queuedObjectKeys = new Set();
    let uploadAborted = false;
    for (const entry of uploadPlan.sessions) {
      let read;
      try {
        read = await this.adapter.readSession(workspaceId, entry.id);
      } catch (error) {
        const info = errorInfo(error);
        result.errors.push({
          code: info.code === 'hub-error' ? 'read-failed' : info.code,
          message: `读取会话 ${entry.id} 失败：${info.message}`,
          kind: 'session',
          id: entry.id,
        });
        uploadAborted = true;
        continue;
      }
      const text = typeof read?.text === 'string' ? read.text : null;
      if (text === null) {
        result.errors.push({
          code: 'read-failed',
          message: `读取会话 ${entry.id} 失败：适配器未返回规范化文本。`,
          kind: 'session',
          id: entry.id,
        });
        uploadAborted = true;
        continue;
      }
      const data = Buffer.from(text, 'utf8');
      const contentSha = sha256Hex(data);
      const title = deriveSessionTitle(text);
      const nextEntry = { sha256: contentSha, size: data.length };
      if (title !== null) nextEntry.title = title;
      manifest.sessions[entry.id] = nextEntry;
      const versions = plainObject(catalog.sessions?.[entry.id]) ? catalog.sessions[entry.id] : {};
      const objectKey = `sessions/${contentSha}`;
      if (!plainObject(versions[contentSha]) && !queuedObjectKeys.has(objectKey)) {
        queuedObjectKeys.add(objectKey);
        objects.push({ kind: 'sessions', sha256: contentSha, data });
      }
    }
    if (syncFiles === true) {
      for (const entry of uploadPlan.files) {
        let read;
        try {
          read = await this.adapter.readFile(workspaceId, entry.path);
        } catch (error) {
          const info = errorInfo(error);
          result.errors.push({
            code: info.code === 'hub-error' ? 'read-failed' : info.code,
            message: `读取文件 ${entry.path} 失败：${info.message}`,
            kind: 'file',
            path: entry.path,
          });
          uploadAborted = true;
          continue;
        }
        const data = toBuffer(read?.data);
        if (data === null) {
          result.errors.push({
            code: 'read-failed',
            message: `读取文件 ${entry.path} 失败：适配器未返回文件内容。`,
            kind: 'file',
            path: entry.path,
          });
          uploadAborted = true;
          continue;
        }
        const contentSha = sha256Hex(data);
        manifest.files[entry.path] = { sha256: contentSha, size: data.length };
        const versions = plainObject(catalog.files?.[entry.path]) ? catalog.files[entry.path] : {};
        const objectKey = `files/${contentSha}`;
        if (!plainObject(versions[contentSha]) && !queuedObjectKeys.has(objectKey)) {
          queuedObjectKeys.add(objectKey);
          objects.push({ kind: 'files', sha256: contentSha, data });
        }
      }
    }
    if (uploadAborted) return finish();

    // Defense in depth: the helper requires every manifest record to have bytes
    // in the store or the upload tar. Never send a manifest that references a
    // hash we cannot provide.
    const objectKeys = new Set(objects.map((object) => `${object.kind}/${object.sha256}`));
    for (const [id, entry] of Object.entries(manifest.sessions)) {
      const versions = plainObject(catalog.sessions?.[id]) ? catalog.sessions[id] : {};
      if (!plainObject(versions[entry.sha256]) && !objectKeys.has(`sessions/${entry.sha256}`)) {
        result.errors.push({
          code: 'manifest-inconsistent',
          message: `会话 ${id} 的内容不在服务端且没有可上传的数据。`,
          kind: 'session',
          id,
        });
        uploadAborted = true;
      }
    }
    for (const [path, entry] of Object.entries(manifest.files)) {
      const versions = plainObject(catalog.files?.[path]) ? catalog.files[path] : {};
      if (!plainObject(versions[entry.sha256]) && !objectKeys.has(`files/${entry.sha256}`)) {
        result.errors.push({
          code: 'manifest-inconsistent',
          message: `文件 ${path} 的内容不在服务端且没有可上传的数据。`,
          kind: 'file',
          path,
        });
        uploadAborted = true;
      }
    }
    // Defense in depth for attachments: every manifest attachment must be in
    // the helper's store (catalog) or in the upload tar.
    const catalogAttachmentsCheck = plainObject(catalog.attachments) ? catalog.attachments : {};
    for (const sha of Object.keys(manifestAttachments)) {
      if (!plainObject(catalogAttachmentsCheck[sha]) && !objectKeys.has(`attachments/${sha}`)) {
        result.errors.push({
          code: 'manifest-inconsistent',
          message: `附件 ${sha.slice(0, 12)}… 的内容不在服务端且没有可上传的数据。`,
          sha256: sha,
        });
        uploadAborted = true;
      }
    }
    if (uploadAborted) return finish();

    // 6. Upload the manifest + new objects. This updates the server-side client
    //    manifest (the server catalog is only appended to by the helper).
    const manifestWire = {
      schema: HUB_CLIENT_SCHEMA,
      clientId: this.store.state.deviceId,
      name: this.store.state.deviceName,
      platform: this.platform,
      workspaceTitle: typeof scan?.workspace?.title === 'string' ? scan.workspace.title : '',
      channel,
      updatedAt: this._iso(),
      sessions: manifest.sessions,
      files: manifest.files,
      attachments: manifestAttachments,
    };
    let newState;
    try {
      if (typeof transport.upload !== 'function') {
        throw new HubSyncError('transport-unavailable', 'SSH 传输不支持上传。', 503);
      }
      newState = await transport.upload({ manifest: manifestWire, objects });
      if (!plainObject(newState)) {
        throw new HubSyncError('invalid-response', 'SSH 上传返回了无法识别的结果。', 502);
      }
      this._cacheSuccess(newState);
    } catch (error) {
      const info = errorInfo(error);
      result.errors.push({ code: info.code, message: `上传到服务端失败：${info.message}` });
      return finish();
    }

    result.pushed.sessions = uploadPlan.sessions.length;
    result.pushed.files = uploadPlan.files.length;
    result.uploadedObjects = objects.length;

    // 7. Commit: only now may lastManifest/tombstones/lastSyncAt advance.
    for (const id of Object.keys(manifest.sessions)) delete tombstones.sessions[id];
    for (const path of Object.keys(manifest.files)) delete tombstones.files[path];
    return finish({ commit: true, manifest, tombstones });
  }
}
