/**
 * DSH data adapter for @local/dsh-lan-sync.
 *
 * Bridges the sync engine to the DSH Host services and on-disk layout:
 *   - workspace registry (workspace list, session accounting, attach)
 *   - session persistence (log location; current JSONL generation is
 *     `session.v4.jsonl.zstd`, zstd-compressed by default)
 *   - agents / sessions (live-session detection)
 *   - workspace files (safe, atomic, symlink-refusing reads/writes/deletes)
 *
 * Node.js built-ins only. All paths on the sync wire / manifest are POSIX
 * relative paths; internal filesystem paths use the host separator.
 *
 * The session path algorithm below (`encodeSegment`, `projectKey`) is a
 * read-only port of the installed DSH JSONL backend. Cite:
 *   @deepseek-ai/dsh-session-persistence-jsonl/lib/index.js
 *   - `encodeSegment`   (lines ~858-870, injective single-segment escaping)
 *   - `projectKey`      (lines ~880-899, `${readable}` -> `--<key>--`)
 *   - `sessionDir`      (lines ~919-921, projectDir + encodeSegment(id))
 *   - `generationLogPath` (lines ~931-933, sessionDir + generation filename)
 *   - `sessionFormatLogFilename` from @deepseek-ai/dsh-session-format
 *     (v0 -> session.jsonl, vN -> session.vN.jsonl; current v4) combined with
 *     compression suffix `.zstd` for the default encoding. The installed
 *     SESSION_FORMAT_VERSION is 4, so the current artifact name is
 *     `session.v4.jsonl.zstd`.
 */

import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  unlink
} from 'node:fs/promises';
import { homedir } from 'node:os';
import path, { dirname, join, resolve } from 'node:path';
import {
  constants as zlibConstants,
  zstdCompressSync,
  zstdDecompressSync
} from 'node:zlib';

/** Current installed DSH session format generation (`SESSION_FORMAT_VERSION`). */
const SESSION_FORMAT_VERSION = 4;
/** Current DSH JSONL artifact basename (default zstd compression). */
const SESSION_LOG_FILENAME = `session.v${SESSION_FORMAT_VERSION}.jsonl.zstd`;
/** DSH marks every durable zstd frame with a checksum flag. */
const ZSTD_OPTIONS = { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } };
/** Zstandard frame magic bytes: 0xFD2FB528 stored little-endian. */
const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd];

/**
 * Current DSH v4 session header shape. Mirrors the installed reader's
 * `HEADER_REQUIRED_KEYS` / `HEADER_KEYS` (`isHeaderLine` in
 * @deepseek-ai/dsh-session-persistence-jsonl) and the v4 format validator
 * (`assertReleasedV4Header` in @deepseek-ai/dsh-session-format-v3-to-v4).
 */
const SESSION_HEADER_REQUIRED_KEYS = Object.freeze([
  'type',
  'version',
  'id',
  'createdAt',
  'isSeeded',
  'delegationDepth'
]);
const SESSION_HEADER_ALLOWED_KEYS = Object.freeze([
  ...SESSION_HEADER_REQUIRED_KEYS,
  'cwd',
  'parentSession',
  'origin',
  'agentPreset'
]);
/** Event envelope keys admitted by DSH's `assertSessionEventEnvelope`. */
const SESSION_EVENT_ALLOWED_KEYS = new Set([
  'type',
  'seq',
  'time',
  'data',
  'surfaceOp',
  'sourceEventSeqs',
  'ignorable'
]);
/** Bounded session-artifact backup policy (`<stateDir>/backups/sessions`). */
const BACKUP_PER_SESSION_LIMIT = 5;
const DEFAULT_BACKUP_LIMIT = 40;
/**
 * Current-generation delivery marker inside a DSH v4 session log. Its
 * `data.sessionId` must name the session itself, except inside the inherited
 * prefix of a seeded child (where it names an ancestor). Mirrors
 * `validateDeliveryAccepted` / `assertReleasedV4Relationships` in
 * @deepseek-ai/dsh-session-format-v3-to-v4.
 */
const DELIVERY_ACCEPTED_EVENT = 'session-log-deepseek/delivery-accepted';
/** Default bound for waiting on the projection cache's fire-and-forget write-back. */
const DEFAULT_PROJECTION_PRIME_WAIT_MS = 1500;
/** DSH attachment reference id (`attachmentId: "sha256:<64hex>"`). */
const ATTACHMENT_ID_PATTERN = /^sha256:([a-f0-9]{64})$/;
const ATTACHMENT_SHA_PATTERN = /^[a-f0-9]{64}$/;

/** Read-only + no-follow open flags where the platform supports O_NOFOLLOW. */
const READ_OPEN_FLAGS =
  fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);

/** Names that are never scanned or synced, at any depth. */
export const DEFAULT_EXCLUDES = Object.freeze([
  '.git',
  'node_modules',
  '.DS_Store',
  'Thumbs.db',
  '.dsh-lan-sync',
  '.tmp-work'
]);
const EXCLUDED_SEGMENTS = new Set(DEFAULT_EXCLUDES);

/** Default per-file scan/hash limit. */
export const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;
/** Default file count limit reported in scan options (`maxFiles`). */
export const DEFAULT_MAX_FILES = 5000;

/** Reserved Windows device basenames (CON, PRN, AUX, NUL, COM1-9, LPT1-9). */
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\..*)?$/i;

/** Error raised by every adapter operation. `code` is stable and machine-readable. */
export class DshDataError extends Error {
  /**
   * @param {string} code Stable error code, e.g. 'unsafe-path' or 'session-exists'.
   * @param {string} message Human-readable message.
   * @param {{ status?: number, path?: string, cause?: unknown, detail?: string }} [details]
   */
  constructor(code, message, details = {}) {
    const { status, path: errorPath, cause, detail } = details ?? {};
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'DshDataError';
    this.code = code;
    if (status !== undefined) this.status = status;
    if (errorPath !== undefined) this.path = errorPath;
    if (detail !== undefined) this.detail = detail;
  }
}

// ---------------------------------------------------------------------------
// DSH JSONL path algorithm (read-only port; see file header for citations).
// ---------------------------------------------------------------------------

/**
 * Encode an arbitrary string as one safe path segment, injectively over all
 * JS (UTF-16) strings. Verbatim port of the DSH JSONL backend helper.
 *
 * @param {string} raw
 * @returns {string}
 */
export function encodeSegment(raw) {
  if (typeof raw !== 'string') throw new TypeError('encodeSegment: expected a string');
  if (raw.length === 0) throw new Error('cannot encode an empty path segment');
  if (raw === '.') return '~002E';
  if (raw === '..') return '~002E~002E';
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch;
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`;
  }
  return out;
}

/**
 * Build the readable project-directory key for a cwd. Verbatim port of the
 * DSH JSONL backend helper: separators and drive separators become `-`,
 * unsafe code units become `~XXXX`, and the key is bounded to 251 chars
 * between `--` markers.
 *
 * @param {string} cwd
 * @returns {string}
 */
export function projectKey(cwd) {
  if (typeof cwd !== 'string') throw new TypeError('projectKey: expected a string');
  if (cwd.length === 0) throw new Error('cannot encode an empty project path');
  let readable = '';
  let separatorRun = false;
  for (let i = 0; i < cwd.length; i += 1) {
    const code = cwd.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-';
      separatorRun = true;
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`;
      separatorRun = false;
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`;
}

// ---------------------------------------------------------------------------
// Session log codec / normalization.
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasZstdMagic(bytes) {
  return (
    bytes.length >= 4 &&
    bytes[0] === ZSTD_MAGIC[0] &&
    bytes[1] === ZSTD_MAGIC[1] &&
    bytes[2] === ZSTD_MAGIC[2] &&
    bytes[3] === ZSTD_MAGIC[3]
  );
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

function omitSessionFields(header, fields) {
  const out = {};
  for (const key of Object.keys(header)) {
    if (!fields.includes(key)) out[key] = header[key];
  }
  return out;
}

function toSessionText(input) {
  if (typeof input === 'string') return input;
  if (input instanceof Uint8Array) return decodeSessionLog(input);
  throw new TypeError('expected session log text (string) or bytes (Buffer)');
}

function zstdFrameRanges(bytes) {
  // DSH stores a session log as several independent Zstandard frames. Node's
  // one-shot zstdDecompressSync has stopped after the first frame on some
  // builds (seen on Node 26.3.0/macOS), so locate every frame and decompress
  // them one by one. Throws on corrupt or truncated frame structure.
  const ranges = [];
  let offset = 0;
  while (offset < bytes.length) {
    const start = offset;
    if (bytes.length - offset < 4) throw new Error('truncated Zstandard frame (magic)');
    if (bytes.readUInt32LE(offset) !== 0xfd2fb528) {
      throw new Error(`invalid Zstandard frame magic at byte ${offset}`);
    }
    offset += 4;
    if (offset === bytes.length) throw new Error('truncated Zstandard frame (descriptor)');
    const descriptor = bytes.readUInt8(offset);
    offset += 1;
    if ((descriptor & 24) !== 0) throw new Error('invalid Zstandard frame header (reserved bit)');
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 32) !== 0;
    const checksum = (descriptor & 4) !== 0;
    const dictionaryFlag = descriptor & 3;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const headerBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (bytes.length - offset < headerBytes) throw new Error('truncated Zstandard frame (header)');
    offset += headerBytes;
    for (;;) {
      if (bytes.length - offset < 3) throw new Error('truncated Zstandard frame (block header)');
      const blockHeader = bytes.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 3;
      const blockSize = blockHeader >>> 3;
      if (blockType === 3) throw new Error('invalid Zstandard frame (reserved block type)');
      const payloadBytes = blockType === 1 ? 1 : blockSize;
      if (bytes.length - offset < payloadBytes) throw new Error('truncated Zstandard frame (block payload)');
      offset += payloadBytes;
      if (lastBlock) break;
    }
    if (checksum) {
      if (bytes.length - offset < 4) throw new Error('truncated Zstandard frame (checksum)');
      offset += 4;
    }
    ranges.push({ start, end: offset });
  }
  return ranges;
}

/**
 * Decode a session log artifact to text. Zstandard artifacts (magic
 * `28 B5 2F FD`, possibly several concatenated frames) are decompressed;
 * anything else is interpreted as UTF-8 JSONL.
 *
 * @param {Buffer|Uint8Array|string} buffer
 * @returns {string}
 */
export function decodeSessionLog(buffer) {
  if (typeof buffer === 'string') return buffer;
  if (!(buffer instanceof Uint8Array)) throw new TypeError('decodeSessionLog: expected a Buffer');
  const bytes = Buffer.isBuffer(buffer)
    ? buffer
    : Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (hasZstdMagic(bytes)) {
    const ranges = zstdFrameRanges(bytes);
    if (ranges.length === 1) return zstdDecompressSync(bytes).toString('utf8');
    return Buffer.concat(
      ranges.map(({ start, end }) => zstdDecompressSync(bytes.subarray(start, end)))
    ).toString('utf8');
  }
  return bytes.toString('utf8');
}

/**
 * Encode session JSONL text in the DSH current artifact encoding: independent
 * checksummed Zstandard frames, the first frame containing only the header
 * line and one following frame with the remaining lines (DSH's reader
 * requires the first frame to be exactly the header line).
 *
 * @param {string|Buffer|Uint8Array} text
 * @returns {Buffer}
 */
export function encodeSessionLog(text) {
  const str = toSessionText(text);
  if (str.length === 0) throw new Error('cannot encode an empty session log');
  const firstNewline = str.indexOf('\n');
  const headerLine = firstNewline === -1 ? str : str.slice(0, firstNewline);
  if (headerLine.trim().length === 0) throw new Error('cannot encode a session log without a header line');
  let rest = firstNewline === -1 ? '' : str.slice(firstNewline + 1);
  const frames = [zstdCompressSync(Buffer.from(`${headerLine}\n`, 'utf8'), ZSTD_OPTIONS)];
  if (rest.length > 0) {
    if (!rest.endsWith('\n')) rest += '\n';
    frames.push(zstdCompressSync(Buffer.from(rest, 'utf8'), ZSTD_OPTIONS));
  }
  return Buffer.concat(frames);
}

/**
 * Encode session text for a concrete artifact path. DSH's default artifact is
 * `*.jsonl.zstd` (independent checksummed zstd frames); a `*.jsonl` artifact
 * comes from a backend configured with `compression: 'none'` and must be raw
 * UTF-8 JSONL. The suffix is derived from the located path so both root
 * encodings round-trip through the same adapter.
 *
 * @param {string} text
 * @param {string} destinationPath
 * @returns {Buffer}
 */
function encodeSessionArtifact(text, destinationPath) {
  if (typeof destinationPath === 'string' && destinationPath.toLowerCase().endsWith('.jsonl')) {
    return Buffer.from(text.endsWith('\n') ? text : `${text}\n`, 'utf8');
  }
  return encodeSessionLog(text);
}

/**
 * Parse a JSONL session log. The first line must be a JSON object with a
 * non-empty string `id` and a numeric `createdAt`. Every following non-empty
 * line must be a JSON object (a DSH event row). Remaining lines are returned
 * byte-for-byte (except that a missing final newline is added).
 *
 * @param {string} text
 * @returns {{ header: Record<string, unknown>, rest: string, events: Array<Record<string, unknown>> }}
 */
function parseSessionText(text) {
  if (typeof text !== 'string') throw new TypeError('session log text must be a string');
  if (text.length === 0) throw new Error('empty session log');
  const firstNewline = text.indexOf('\n');
  const headerLine = firstNewline === -1 ? text : text.slice(0, firstNewline);
  let rest = firstNewline === -1 ? '' : text.slice(firstNewline + 1);
  let header;
  try {
    header = JSON.parse(headerLine);
  } catch (error) {
    throw new Error('session header line is not valid JSON', { cause: error });
  }
  if (!isPlainObject(header)) throw new Error('session header is not a JSON object');
  if (typeof header.id !== 'string' || header.id.length === 0) {
    throw new Error('session header has no non-empty string id');
  }
  if (typeof header.createdAt !== 'number' || !Number.isFinite(header.createdAt)) {
    throw new Error('session header has no numeric createdAt');
  }
  const events = [];
  if (rest.length > 0) {
    const lines = rest.split('\n');
    if (rest.endsWith('\n')) lines.pop();
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      const lineNumber = index + 2;
      if (line.trim().length === 0) throw new Error(`session event line ${lineNumber} is empty`);
      let event;
      try {
        event = JSON.parse(line);
      } catch (error) {
        throw new Error(`session event line ${lineNumber} is not valid JSON`, { cause: error });
      }
      if (!isPlainObject(event)) throw new Error(`session event line ${lineNumber} is not a JSON object`);
      events.push(event);
    }
    if (!rest.endsWith('\n')) rest += '\n';
  }
  return { header, rest, events };
}

function serializeSession(header, rest) {
  return `${JSON.stringify(header)}\n${rest}`;
}

function sessionHashOfParsed(parsed) {
  const identityFree = omitSessionFields(parsed.header, ['id', 'cwd']);
  return sha256Hex(`${JSON.stringify(identityFree)}\n${parsed.rest}`);
}

/**
 * Normalize a session log for the sync store.
 *
 * `text` is upload-normalized JSONL: the header is re-stringified without
 * `cwd` (its `id` is kept) and all following lines are byte-for-byte
 * unchanged. `sha256` ignores both header `id` and `cwd`, so moving a session
 * between devices or conflict copies never change its sync hash. `size` is
 * the normalized text's UTF-8 byte length.
 *
 * Accepts raw artifact bytes (zstd or plaintext) or already-normalized text.
 *
 * @param {Buffer|Uint8Array|string} input
 * @returns {{ text: string, sha256: string, size: number }}
 */
export function sessionForSync(input) {
  const parsed = parseSessionText(toSessionText(input));
  const uploadHeader = omitSessionFields(parsed.header, ['cwd']);
  const text = serializeSession(uploadHeader, parsed.rest);
  return { text, sha256: sessionHashOfParsed(parsed), size: Buffer.byteLength(text, 'utf8') };
}

/**
 * Compute the sync hash of session JSONL text (normalized or not) ignoring
 * header `id` and `cwd`. Accepts a string or session artifact bytes.
 *
 * @param {string|Buffer|Uint8Array} input
 * @returns {string} lowercase hex SHA-256
 */
export function hashSessionText(input) {
  return sessionHashOfParsed(parseSessionText(toSessionText(input)));
}

/**
 * Rewrite a session's header `id` and `cwd` while keeping every other header
 * field and all event lines unchanged. Used when importing a normalized
 * session into a local workspace.
 *
 * @param {string|Buffer|Uint8Array} input
 * @param {{ id: string, cwd: string }} location
 * @returns {string}
 */
export function sessionWithLocation(input, location = {}) {
  const { id, cwd } = location ?? {};
  if (typeof id !== 'string' || id.length === 0) {
    throw new TypeError('sessionWithLocation: id must be a non-empty string');
  }
  if (typeof cwd !== 'string' || cwd.length === 0) {
    throw new TypeError('sessionWithLocation: cwd must be a non-empty string');
  }
  const parsed = parseSessionText(toSessionText(input));
  const header = { ...parsed.header, id, cwd };
  return serializeSession(header, parsed.rest);
}

/**
 * Strictly inspect a session log against the current DSH v4 JSONL constraints
 * that decide whether DSH can load it. This is intentionally stricter than
 * `parseSessionText` / `sessionForSync` (which only need to normalize a log)
 * and is the gate used before importing remote logs and before treating a
 * local log as safe to upload.
 *
 * Checked here (mirrors the installed readers/validators):
 *  - header shape: `type: 'session'`, `version: 4`, non-empty string `id`,
 *    non-negative safe-integer `createdAt`, boolean `isSeeded`, non-negative
 *    safe-integer `delegationDepth`, only the released header keys, absolute
 *    `cwd` when present, non-empty string `parentSession` when present, and
 *    `origin: 'subagent'` only with a `parentSession`.
 *  - events: one JSON object per line, only the released envelope keys,
 *    non-empty string `type`, non-negative safe-integer `time`, a `data`
 *    field, and dense seq `0..n-1`.
 *  - seed cut: an inherited `session/end-seed` marker (`data.inherited: true`)
 *    is required for `isSeeded: true` (and forbidden for `isSeeded: false`);
 *    the last such marker is the inherited prefix cut.
 *  - current-generation delivery markers (`session-log-deepseek/delivery-accepted`
 *    with `sessionFormatVersion` 4): `throughSeq` must be a non-negative safe
 *    integer preceding the marker, `sessionId` must be a nonempty string, and
 *    `sessionId` must match the header `id` — except inside the inherited
 *    prefix of a seeded child session (`parentSession` present and
 *    `seq < inheritedEventCount`), where the marker names an ancestor. This
 *    mirrors DSH's v3->v4 `validateDeliveryAccepted` /
 *    `assertReleasedV4Relationships` check and rejects rewritten-header copies
 *    such as `session-sync-*` logs whose markers still name the original id.
 *
 * Event payload schemas, known event vocabulary, and lifecycle/turn
 * relationships are left to DSH: rejecting an event type a newer DSH adds
 * would make LAN sync fragile. The structural checks above are exactly the
 * ones behind the "seeded session lacks an inherited end-seed marker",
 * "current-generation delivery marker names the wrong Session", and
 * header-only/stub corruption failure modes.
 *
 * @param {string|Buffer|Uint8Array} input JSONL text or session artifact bytes
 * @returns {{
 *   ok: boolean,
 *   reason: null|'malformed'|'invalid-header'|'invalid-event'|'non-dense-seq'|'seeded-missing-end-seed'|'unseeded-inherited-end-seed'|'delivery-mismatch',
 *   detail: string|null,
 *   header: Record<string, unknown>|null,
 *   eventCount: number,
 *   inheritedEventCount: number,
 *   seeded: boolean,
 *   empty: boolean
 * }}
 */
export function inspectSessionLog(input) {
  let parsed;
  try {
    parsed = parseSessionText(toSessionText(input));
  } catch (error) {
    return {
      ok: false,
      reason: 'malformed',
      detail: error?.message ?? 'malformed session log',
      header: null,
      eventCount: 0,
      inheritedEventCount: 0,
      seeded: false,
      empty: true
    };
  }
  return inspectParsedSession(parsed);
}

/**
 * Validate already-parsed session JSONL parts. Shared by `inspectSessionLog`,
 * `importSession`, and projection-cache priming so large logs are parsed once.
 *
 * @param {{ header: Record<string, unknown>, rest: string, events: Array<Record<string, unknown>> }} parsed
 * @returns {ReturnType<typeof inspectSessionLog>}
 */
function inspectParsedSession(parsed) {
  const { header, events } = parsed;
  const eventCount = events.length;
  const fail = (reason, detail, inheritedEventCount = 0) => ({
    ok: false,
    reason,
    detail,
    header,
    eventCount,
    inheritedEventCount,
    seeded: header.isSeeded === true,
    empty: eventCount === 0
  });

  // ----- header sanity -----------------------------------------------------
  for (const key of Object.keys(header)) {
    if (!SESSION_HEADER_ALLOWED_KEYS.includes(key)) {
      return fail('invalid-header', `session header has unexpected field "${key}"`);
    }
  }
  for (const key of SESSION_HEADER_REQUIRED_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(header, key)) {
      return fail('invalid-header', `session header lacks required field "${key}"`);
    }
  }
  if (header.type !== 'session') return fail('invalid-header', 'session header type must be "session"');
  if (header.version !== SESSION_FORMAT_VERSION) {
    return fail('invalid-header', `session header version must be ${SESSION_FORMAT_VERSION}, got ${String(header.version)}`);
  }
  if (typeof header.id !== 'string' || header.id.length === 0) {
    return fail('invalid-header', 'session header id must be a non-empty string');
  }
  if (
    typeof header.createdAt !== 'number' ||
    !Number.isSafeInteger(header.createdAt) ||
    header.createdAt < 0 ||
    Object.is(header.createdAt, -0)
  ) {
    return fail('invalid-header', 'session header createdAt must be a non-negative safe integer');
  }
  if (typeof header.isSeeded !== 'boolean') return fail('invalid-header', 'session header isSeeded must be a boolean');
  if (
    typeof header.delegationDepth !== 'number' ||
    !Number.isSafeInteger(header.delegationDepth) ||
    header.delegationDepth < 0 ||
    Object.is(header.delegationDepth, -0)
  ) {
    return fail('invalid-header', 'session header delegationDepth must be a non-negative safe integer');
  }
  if (header.cwd !== undefined && (typeof header.cwd !== 'string' || !path.isAbsolute(header.cwd))) {
    return fail('invalid-header', 'session header cwd must be an absolute path when present');
  }
  if (header.parentSession !== undefined && (typeof header.parentSession !== 'string' || header.parentSession.length === 0)) {
    return fail('invalid-header', 'session header parentSession must be a non-empty string when present');
  }
  if (header.origin !== undefined && header.origin !== 'subagent') {
    return fail('invalid-header', 'session header origin must be "subagent" when present');
  }
  if (header.origin === 'subagent' && header.parentSession === undefined) {
    return fail('invalid-header', 'subagent session header requires parentSession');
  }
  if (header.agentPreset !== undefined && typeof header.agentPreset !== 'string') {
    return fail('invalid-header', 'session header agentPreset must be a string when present');
  }

  // ----- event envelopes + dense seq --------------------------------------
  let inheritedMarker = -1;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    for (const key of Object.keys(event)) {
      if (!SESSION_EVENT_ALLOWED_KEYS.has(key)) {
        return fail('invalid-event', `session event ${index} has unexpected field "${key}"`);
      }
    }
    if (typeof event.type !== 'string' || event.type.length === 0) {
      return fail('invalid-event', `session event ${index} has no non-empty string type`);
    }
    if (event.seq !== index) {
      return fail(
        'non-dense-seq',
        `session event ${index} has seq ${String(event.seq)}; expected ${index} (events must be dense from 0)`
      );
    }
    if (typeof event.time !== 'number' || !Number.isSafeInteger(event.time)) {
      return fail('invalid-event', `session event ${index} has no safe-integer time`);
    }
    if (!Object.prototype.hasOwnProperty.call(event, 'data')) {
      return fail('invalid-event', `session event ${index} has no data field`);
    }
    if (event.ignorable !== undefined && event.ignorable !== true) {
      return fail('invalid-event', `session event ${index} ignorable must be true when present`);
    }
    if (event.type === 'session/end-seed' && isPlainObject(event.data)) {
      if (
        Object.prototype.hasOwnProperty.call(event.data, 'inherited') &&
        event.data.inherited !== true
      ) {
        return fail('invalid-event', `session event ${index} session/end-seed inherited must be true when present`);
      }
      if (event.data.inherited === true) inheritedMarker = index;
    }
  }

  // ----- seed cut consistency ---------------------------------------------
  if (header.isSeeded === true && inheritedMarker < 0) {
    return fail(
      'seeded-missing-end-seed',
      'seeded session lacks an inherited session/end-seed marker (data.inherited === true)'
    );
  }
  if (header.isSeeded === false && inheritedMarker >= 0) {
    return fail(
      'unseeded-inherited-end-seed',
      'unseeded session contains an inherited session/end-seed marker'
    );
  }

  // ----- current-generation delivery markers (v4) --------------------------
  // Mirrors DSH's v3->v4 `assertReleasedV4Relationships`: only a marker whose
  // `sessionFormatVersion` is the current format (4) is active for these
  // checks; older-generation markers are left to the migration reader.
  const inheritedEventCount = inheritedMarker >= 0 ? inheritedMarker : 0;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (event.type !== DELIVERY_ACCEPTED_EVENT) continue;
    const data = event.data;
    if (!isPlainObject(data)) {
      return fail('invalid-event', `session event ${index} delivery-accepted data must be an object`);
    }
    const rawVersion = data.sessionFormatVersion === undefined ? 0 : data.sessionFormatVersion;
    if (typeof rawVersion !== 'number' || !Number.isSafeInteger(rawVersion) || rawVersion < 0 || Object.is(rawVersion, -0)) {
      return fail('invalid-event', 'delivery sessionFormatVersion must be a non-negative safe integer');
    }
    if (rawVersion !== SESSION_FORMAT_VERSION) continue;
    const throughSeq = data.throughSeq;
    if (typeof throughSeq !== 'number' || !Number.isSafeInteger(throughSeq) || throughSeq < 0 || Object.is(throughSeq, -0)) {
      return fail('invalid-event', 'delivery throughSeq must be a non-negative safe integer');
    }
    if (throughSeq >= event.seq) {
      return fail('invalid-event', `session event ${index}: delivery throughSeq must precede its marker`);
    }
    const sessionId = data.sessionId;
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return fail('invalid-event', 'delivery requires a nonempty Session id');
    }
    // A seeded child's inherited prefix belongs to its ancestors, so markers
    // there legitimately name an ancestor session. Everything else must name
    // this session.
    const inherited = header.parentSession !== undefined && event.seq < inheritedEventCount;
    if (!inherited && sessionId !== header.id) {
      return fail(
        'delivery-mismatch',
        `current-generation delivery marker names the wrong Session: seq ${event.seq} names "${sessionId}", expected "${header.id}"`
      );
    }
  }

  return {
    ok: true,
    reason: null,
    detail: null,
    header,
    eventCount,
    inheritedEventCount,
    seeded: header.isSeeded === true,
    empty: eventCount === 0
  };
}

// ---------------------------------------------------------------------------
// Attachment references
// ---------------------------------------------------------------------------

function collectAttachmentRefs(value, refs) {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectAttachmentRefs(item, refs);
    return;
  }
  if (typeof value.attachmentId === 'string') {
    const match = ATTACHMENT_ID_PATTERN.exec(value.attachmentId);
    if (match !== null) {
      const sha256 = match[1];
      const bytes = Number.isSafeInteger(value.bytes) && value.bytes >= 0 ? value.bytes : undefined;
      let entry = refs.get(sha256);
      if (entry === undefined) {
        entry = { sha256, sizes: new Set() };
        refs.set(sha256, entry);
      }
      if (bytes !== undefined) entry.sizes.add(bytes);
    }
  }
  for (const child of Object.values(value)) collectAttachmentRefs(child, refs);
}

/**
 * Extract the content-addressed attachment references from a session log.
 *
 * DSH image/file attachment blocks carry `{ attachmentId: "sha256:<64hex>",
 * bytes, mediaType, width, height, name? }` inside event payloads; the object
 * lives at `<dshHome>/attachments/v1/objects/<first2>/<sha256>`. Only lines
 * that mention `attachmentId` are parsed (cheap for large logs), then every
 * nested object is walked. Ref order follows the log; the same sha referenced
 * multiple times is returned once. `size` is the `bytes` field when every
 * reference agrees on it (DSH validates the stored object size against it).
 * Malformed `attachmentId` values are ignored (they are not syncable refs and
 * session content is never rewritten).
 *
 * @param {string|Buffer|Uint8Array} input JSONL text or session artifact bytes
 * @returns {Array<{sha256: string, size?: number}>}
 */
export function extractAttachmentRefs(input) {
  let text;
  try {
    text = toSessionText(input);
  } catch {
    return [];
  }
  if (text === '' || !text.includes('attachmentId')) return [];
  const refs = new Map();
  const lines = text.split('\n');
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === '' || !line.includes('attachmentId')) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event === null || typeof event !== 'object') continue;
    collectAttachmentRefs(event.data, refs);
  }
  const out = [];
  for (const entry of refs.values()) {
    const ref = { sha256: entry.sha256 };
    if (entry.sizes.size === 1) ref.size = [...entry.sizes][0];
    out.push(ref);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Path safety helpers.
// ---------------------------------------------------------------------------

function validateRelativePath(input) {
  if (typeof input !== 'string' || input.length === 0) {
    throw new DshDataError('unsafe-path', 'path must be a non-empty string', {
      status: 400,
      path: typeof input === 'string' ? input : undefined
    });
  }
  const fail = (why) => {
    throw new DshDataError('unsafe-path', `unsafe path "${input}": ${why}`, { status: 400, path: input });
  };
  if (/[\u0000-\u001f\u007f]/.test(input)) fail('contains control characters');
  if (input.includes('\\')) fail('must use "/" separators');
  if (input.startsWith('/')) fail('must be relative');
  if (/^[A-Za-z]:/.test(input)) fail('must not carry a drive prefix');
  if (path.win32.isAbsolute(input) || path.posix.isAbsolute(input)) fail('must be relative');
  const segments = input.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      fail('contains an empty, "." or ".." segment');
    }
    if (EXCLUDED_SEGMENTS.has(segment)) fail(`path segment "${segment}" is excluded from sync`);
    if (process.platform === 'win32') {
      if (segment.includes(':')) fail('contains ":" which is unsafe on Windows');
      if (/[ .]$/.test(segment)) fail('segment ends with a space or dot (unsafe on Windows)');
      if (WINDOWS_RESERVED_NAME.test(segment)) fail('segment is a reserved Windows device name');
    }
  }
  return { rel: segments.join('/'), segments };
}

function normalizeLimit(value, fallback, name, { integer = false } = {}) {
  if (value === undefined || value === null) return fallback;
  const valid =
    typeof value === 'number' &&
    !Number.isNaN(value) &&
    value >= 0 &&
    (Number.isFinite(value) || value === Infinity) &&
    (!integer || value === Infinity || Number.isInteger(value));
  if (!valid) {
    throw new DshDataError('invalid-options', `${name} must be a non-negative ${integer ? 'integer' : 'number'}`, {
      status: 400
    });
  }
  return value;
}

// ---------------------------------------------------------------------------
// Adapter.
// ---------------------------------------------------------------------------

/**
 * DSH filesystem + service adapter. Every method is safe to call with
 * fake/in-memory services in tests; all filesystem work is real.
 */
export class DshDataAdapter {
  /**
   * @param {object} [options]
   * @param {{ list(): any, get(id: string): any }} [options.workspaceRegistry]
   * @param {{ locate?(meta: { id: string, cwd: string }): any, root?: string }} [options.sessionPersistence]
   * @param {{ get(id: string): any }} [options.agents] Optional live-agent service.
   * @param {{ get(id: string): any }} [options.sessions] Optional live-session service.
   * @param {{ warn?: Function, info?: Function, debug?: Function, error?: Function }} [options.logger]
   * @param {string} [options.dshHome] Fallback home directory for sessions when persistence exposes no root.
   * @param {string} [options.stateDir] Plugin state directory (defaults to `<dshHome>/lan-sync`).
   * @param {string} [options.backupDir] Session-artifact backup directory (defaults to `<stateDir>/backups`).
   * @param {number} [options.backupLimit] Max total session-artifact backups retained (default 40, min 1).
   * @param {number} [options.maxFileBytes] Limit enforced by readFile (scan options can override).
   */
  constructor(options = {}) {
    this.workspaceRegistry = options.workspaceRegistry ?? null;
    this.sessionPersistence = options.sessionPersistence ?? null;
    this.agents = options.agents ?? null;
    this.sessions = options.sessions ?? null;
    // Optional DSH `sessionProjectionCache` service (object or a lazy getter;
    // the host passes a getter so an unavailable/not-yet-active service stays
    // fail-soft and is picked up when it becomes available).
    this.projectionCache = options.projectionCache ?? null;
    this.projectionPrimeWaitMs = Number.isFinite(options.projectionPrimeWaitMs) && options.projectionPrimeWaitMs >= 0
      ? Math.floor(options.projectionPrimeWaitMs)
      : DEFAULT_PROJECTION_PRIME_WAIT_MS;
    this.logger = options.logger ?? null;
    this.dshHome = options.dshHome ?? process.env.DSH_HOME ?? null;
    const home =
      typeof this.dshHome === 'string' && this.dshHome.length > 0 ? this.dshHome : join(homedir(), '.dsh');
    const stateDir =
      typeof options.stateDir === 'string' && options.stateDir.length > 0
        ? options.stateDir
        : join(home, 'lan-sync');
    this.backupDir =
      typeof options.backupDir === 'string' && options.backupDir.length > 0
        ? resolve(options.backupDir)
        : join(stateDir, 'backups');
    const backupLimit = normalizeLimit(options.backupLimit, DEFAULT_BACKUP_LIMIT, 'backupLimit', { integer: true });
    this.backupLimit = Number.isFinite(backupLimit)
      ? Math.max(1, Math.min(Math.floor(backupLimit), 1000))
      : DEFAULT_BACKUP_LIMIT;
    this.maxFileBytes = normalizeLimit(options.maxFileBytes, DEFAULT_MAX_FILE_BYTES, 'maxFileBytes');
    // DSH's content-addressed attachment store:
    //   <dshHome>/attachments/v1/objects/<first2>/<sha256>
    this.attachmentsDir =
      typeof options.attachmentsDir === 'string' && options.attachmentsDir.length > 0
        ? resolve(options.attachmentsDir)
        : join(home, 'attachments', 'v1');
    /** @type {Map<string, { key: string, sha256: string }>} */
    this._fileCache = new Map();
    /** @type {Map<string, { key: string, sha256: string }>} */
    this._attachmentCache = new Map();
    /** @type {Map<string, { key: string, sha256: string, size: number, inspection: object }>} */
    this._sessionCache = new Map();
  }

  // ----- workspace lookup / discovery -------------------------------------

  _warn(message) {
    const logger = this.logger;
    if (logger && typeof logger.warn === 'function') {
      try {
        logger.warn(`dsh-lan-sync: ${message}`);
      } catch {
        /* logging must never break sync */
      }
    }
  }

  async _requireWorkspace(workspaceId) {
    const registry = this.workspaceRegistry;
    if (!registry || typeof registry.get !== 'function') {
      throw new DshDataError('workspace-not-found', 'workspace registry is unavailable', { status: 404 });
    }
    const workspace = await registry.get(workspaceId);
    if (workspace === undefined || workspace === null) {
      throw new DshDataError('workspace-not-found', `unknown workspace "${String(workspaceId)}"`, { status: 404 });
    }
    if (typeof workspace.path !== 'string' || workspace.path.length === 0) {
      throw new DshDataError('workspace-not-found', `workspace "${String(workspaceId)}" has no path`, {
        status: 404
      });
    }
    return workspace;
  }

  /**
   * Resolve the canonical workspace directory. Throws
   * `workspace-not-found` when the registered directory is gone.
   */
  async _workspaceRoot(workspace) {
    let root;
    try {
      root = await realpath(workspace.path);
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        throw new DshDataError('workspace-not-found', `workspace directory does not exist: ${workspace.path}`, {
          status: 404,
          path: workspace.path
        });
      }
      throw new DshDataError('workspace-unreadable', `cannot resolve workspace directory: ${workspace.path}`, {
        status: 500,
        path: workspace.path,
        cause: error
      });
    }
    let info;
    try {
      info = await stat(root);
    } catch (error) {
      throw new DshDataError('workspace-unreadable', `cannot stat workspace directory: ${workspace.path}`, {
        status: 500,
        path: workspace.path,
        cause: error
      });
    }
    if (!info.isDirectory()) {
      throw new DshDataError('workspace-not-found', `workspace path is not a directory: ${workspace.path}`, {
        status: 404,
        path: workspace.path
      });
    }
    return root;
  }

  /**
   * Registry workspaces in registry order.
   * @returns {Promise<Array<{ id: string, title: string, path: string, sessionCount: number }>>}
   */
  async listWorkspaces() {
    const registry = this.workspaceRegistry;
    if (!registry || typeof registry.list !== 'function') {
      throw new DshDataError('workspace-not-found', 'workspace registry is unavailable', { status: 404 });
    }
    const workspaces = await registry.list();
    if (!Array.isArray(workspaces)) return [];
    return workspaces.map((workspace) => ({
      id: workspace.id,
      title: workspace.title ?? '',
      path: workspace.path,
      sessionCount: Array.isArray(workspace.sessionIds) ? workspace.sessionIds.length : 0
    }));
  }

  // ----- live-session detection -------------------------------------------

  /**
   * Return both protection (`live`) and activity (`running`) state for a
   * session. A loaded but idle DSH agent can be exported (new sessions are
   * created as idle agents) without losing write protection: incoming sync
   * still never overwrites any attached/live session.
   */
  async _sessionLiveness(id) {
    const services = [this.agents, this.sessions];
    for (const service of services) {
      if (!service || typeof service.get !== 'function') continue;
      try {
        const live = await service.get(id);
        if (live !== undefined && live !== null) {
          // DSH's Agent.status is "idle" or "running". Unknown shapes (and the
          // conservative sessions-service handle) count as running.
          const status = live.status;
          return { live: true, running: status !== 'idle' };
        }
      } catch (error) {
        // Conservative: if liveness cannot be determined, treat it as live so
        // sync never overwrites a possibly running conversation.
        this._warn(`live detection failed for session "${id}": ${error?.code ?? error?.message ?? 'error'}`);
        return { live: true, running: true };
      }
    }
    return { live: false, running: false };
  }

  async _isLive(id) {
    return (await this._sessionLiveness(id)).live;
  }

  // ----- session path location --------------------------------------------

  // ----- attachment objects (content-addressed) ---------------------------

  _attachmentPath(sha256) {
    if (typeof sha256 !== 'string' || !ATTACHMENT_SHA_PATTERN.test(sha256)) {
      throw new DshDataError('invalid-attachment', 'attachment sha256 must be 64 lowercase hex characters', {
        status: 400,
        path: typeof sha256 === 'string' ? sha256 : undefined
      });
    }
    return join(this.attachmentsDir, 'objects', sha256.slice(0, 2), sha256);
  }

  /**
   * Verify one local attachment object at its content-addressed path:
   * regular file (never a symlink), SHA-256 of its bytes equals the path sha,
   * and — when a size hint from a session reference is provided — the byte
   * length matches it (DSH validates stored bytes against the ref's `bytes`).
   * Cached by stat key so unchanged objects are not rehashed.
   *
   * @private
   * @returns {Promise<{ok: boolean, reason?: string, size?: number, path?: string}>}
   */
  async _inspectAttachment(sha256, expectedSize) {
    if (typeof sha256 !== 'string' || !ATTACHMENT_SHA_PATTERN.test(sha256)) return { ok: false, reason: 'invalid-sha' };
    const path = this._attachmentPath(sha256);
    let lst;
    try {
      lst = await lstat(path, { bigint: true });
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { ok: false, reason: 'missing', path };
      return { ok: false, reason: 'unreadable', path };
    }
    if (lst.isSymbolicLink()) return { ok: false, reason: 'symlink', path };
    if (!lst.isFile()) return { ok: false, reason: 'not-regular-file', path };
    const key = `${lst.mtimeNs}:${lst.ctimeNs}:${lst.size}`;
    const cached = this._attachmentCache.get(path);
    let digest;
    if (cached && cached.key === key) {
      digest = cached.sha256;
    } else {
      let handle;
      try {
        handle = await open(path, READ_OPEN_FLAGS);
      } catch (error) {
        if (error?.code === 'ENOENT') return { ok: false, reason: 'missing', path };
        if (error?.code === 'ELOOP') return { ok: false, reason: 'symlink', path };
        return { ok: false, reason: 'unreadable', path };
      }
      try {
        const info = await handle.stat({ bigint: true });
        if (!info.isFile()) return { ok: false, reason: 'not-regular-file', path };
        const data = await handle.readFile();
        digest = sha256Hex(data);
        this._attachmentCache.set(path, { key, sha256: digest });
      } catch {
        return { ok: false, reason: 'unreadable', path };
      } finally {
        await handle.close().catch(() => {});
      }
    }
    if (digest !== sha256) return { ok: false, reason: 'hash-mismatch', path };
    const size = Number(lst.size);
    if (Number.isSafeInteger(expectedSize) && expectedSize >= 0 && size !== expectedSize) {
      return { ok: false, reason: 'size-mismatch', path, size };
    }
    return { ok: true, size, path };
  }

  /**
   * Check local presence of attachment refs (`{sha256, size?}`): returns
   * `present: {sha: {size}}` for verified local objects and `missing` entries
   * with the failure reason (missing/hash-mismatch/size-mismatch/symlink/...).
   * Never throws for individual files.
   *
   * @param {Array<{sha256: string, size?: number}>} refs
   */
  async inspectAttachments(refs = []) {
    const present = {};
    const missing = [];
    const seen = new Set();
    for (const ref of Array.isArray(refs) ? refs : []) {
      if (ref === null || typeof ref !== 'object' || typeof ref.sha256 !== 'string' || seen.has(ref.sha256)) continue;
      seen.add(ref.sha256);
      const expectedSize = Number.isSafeInteger(ref.size) && ref.size >= 0 ? ref.size : undefined;
      const result = await this._inspectAttachment(ref.sha256, expectedSize);
      if (result.ok) {
        present[ref.sha256] = { size: result.size };
      } else {
        missing.push({
          sha256: ref.sha256,
          ...(expectedSize === undefined ? {} : { size: expectedSize }),
          ...(Number.isSafeInteger(result.size) ? { actualSize: result.size } : {}),
          reason: result.reason
        });
      }
    }
    return { present, missing };
  }

  /** Read and verify one local attachment object (throws when missing/invalid). */
  async readAttachment(sha256) {
    const check = await this._inspectAttachment(sha256);
    if (!check.ok) {
      throw new DshDataError(
        check.reason === 'missing' ? 'attachment-missing' : 'invalid-attachment',
        `attachment ${String(sha256)} is ${check.reason}`,
        { status: check.reason === 'missing' ? 404 : 400, path: check.path }
      );
    }
    let handle;
    try {
      handle = await open(check.path, READ_OPEN_FLAGS);
    } catch (error) {
      throw new DshDataError('unreadable', `cannot read attachment ${sha256}`, {
        status: 500,
        path: check.path,
        cause: error
      });
    }
    try {
      const data = await handle.readFile();
      if (sha256Hex(data) !== sha256) {
        throw new DshDataError('invalid-attachment', `attachment ${sha256} content hash mismatch`, {
          status: 400,
          path: check.path
        });
      }
      return { data, sha256, size: data.length };
    } finally {
      await handle.close().catch(() => {});
    }
  }

  async _ensureAttachmentDir(sha256) {
    const objectsDir = join(this.attachmentsDir, 'objects');
    try {
      await mkdir(objectsDir, { recursive: true });
    } catch (error) {
      throw new DshDataError('io-error', 'cannot create attachment objects directory', {
        status: 500,
        path: objectsDir,
        cause: error
      });
    }
    let objectsInfo;
    try {
      objectsInfo = await lstat(objectsDir);
    } catch (error) {
      throw new DshDataError('unreadable', 'cannot access attachment objects directory', {
        status: 500,
        path: objectsDir,
        cause: error
      });
    }
    if (objectsInfo.isSymbolicLink() || !objectsInfo.isDirectory()) {
      throw new DshDataError('unsafe-path', 'attachment objects directory is not a real directory', {
        status: 400,
        path: objectsDir
      });
    }
    const prefixDir = join(objectsDir, sha256.slice(0, 2));
    try {
      await mkdir(prefixDir, { recursive: true });
    } catch (error) {
      throw new DshDataError('io-error', 'cannot create attachment prefix directory', {
        status: 500,
        path: prefixDir,
        cause: error
      });
    }
    let prefixInfo;
    try {
      prefixInfo = await lstat(prefixDir);
    } catch (error) {
      throw new DshDataError('unreadable', 'cannot access attachment prefix directory', {
        status: 500,
        path: prefixDir,
        cause: error
      });
    }
    if (prefixInfo.isSymbolicLink() || !prefixInfo.isDirectory()) {
      throw new DshDataError('unsafe-path', 'attachment prefix directory is not a real directory', {
        status: 400,
        path: prefixDir
      });
    }
  }

  /**
   * Materialize one verified attachment object at
   * `<dshHome>/attachments/v1/objects/<first2>/<sha256>`.
   *
   * The path is derived solely from a validated 64-hex sha (no traversal).
   * Writes are atomic (temp + rename) and no-overwrite when the object is
   * absent. A valid existing object is left untouched; an existing corrupt
   * file at the content-addressed path is repaired atomically (the verified
   * bytes are authoritative). Symlinks are refused. Never deletes objects.
   *
   * @param {string} sha256
   * @param {Buffer|Uint8Array} data
   * @returns {Promise<{written: boolean, exists: boolean, repaired?: true, size: number}>}
   */
  async writeAttachment(sha256, data) {
    if (typeof sha256 !== 'string' || !ATTACHMENT_SHA_PATTERN.test(sha256)) {
      throw new DshDataError('invalid-attachment', 'attachment sha256 must be 64 lowercase hex characters', {
        status: 400
      });
    }
    const bytes = Buffer.isBuffer(data)
      ? data
      : data instanceof Uint8Array
        ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
        : null;
    if (bytes === null) {
      throw new DshDataError('invalid-attachment', 'attachment data must be a Buffer or Uint8Array', {
        status: 400,
        path: sha256
      });
    }
    if (sha256Hex(bytes) !== sha256) {
      throw new DshDataError('invalid-attachment', `attachment content hash does not match ${sha256}`, {
        status: 400,
        path: sha256
      });
    }
    const destination = this._attachmentPath(sha256);
    await this._ensureAttachmentDir(sha256);
    let existing = null;
    try {
      existing = await lstat(destination);
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
        throw new DshDataError('unreadable', `cannot access attachment ${sha256}`, {
          status: 500,
          path: destination,
          cause: error
        });
      }
    }
    if (existing !== null) {
      if (existing.isSymbolicLink()) {
        throw new DshDataError('unsafe-path', `refusing to write attachment through a symbolic link: ${sha256}`, {
          status: 400,
          path: destination
        });
      }
      if (!existing.isFile()) {
        throw new DshDataError('unsupported-file', `attachment path is not a regular file: ${sha256}`, {
          status: 415,
          path: destination
        });
      }
      const check = await this._inspectAttachment(sha256);
      if (check.ok) return { written: false, exists: true, size: check.size };
      // Corrupt local object at the content-addressed path: repair atomically.
      await this._writeAtomic(destination, bytes, { noOverwrite: false });
      this._attachmentCache.delete(destination);
      return { written: true, exists: true, repaired: true, size: bytes.length };
    }
    try {
      await this._writeAtomic(destination, bytes, { noOverwrite: true });
    } catch (error) {
      if (error?.code === 'EEXIST') {
        const check = await this._inspectAttachment(sha256);
        if (check.ok) return { written: false, exists: true, size: check.size };
        await this._writeAtomic(destination, bytes, { noOverwrite: false });
        this._attachmentCache.delete(destination);
        return { written: true, exists: true, repaired: true, size: bytes.length };
      }
      throw new DshDataError('io-error', `cannot write attachment ${sha256}`, {
        status: 500,
        path: destination,
        cause: error
      });
    }
    this._attachmentCache.delete(destination);
    return { written: true, exists: false, size: bytes.length };
  }

  // ----- projection-cache priming -----------------------------------------

  /**
   * Resolve the optional DSH `sessionProjectionCache` service. Accepts an
   * object or a lazy getter; returns null when the service is unavailable.
   * Priming additionally requires `coldSnapshot` (checked by callers), while
   * cache-row reads/deletes only need `cachedSnapshot`/`table`.
   */
  _projectionCacheService() {
    const source = this.projectionCache;
    let cache = null;
    try {
      cache = typeof source === 'function' ? source() : source;
    } catch (error) {
      this._warn(`projection cache lookup failed: ${error?.code ?? error?.message ?? 'error'}`);
      return null;
    }
    if (cache === null || cache === undefined || typeof cache !== 'object') return null;
    return cache;
  }

  /** Whether a listing-visible projection-cache record exists for this header. */
  _hasProjectionCache(cache, header) {
    try {
      if (typeof cache.cachedSnapshot === 'function') {
        return cache.cachedSnapshot(header) !== undefined;
      }
      const table = cache.table;
      if (table !== undefined && table !== null && typeof table.get === 'function') {
        const record = table.get(header.id);
        return record !== undefined && record !== null;
      }
    } catch {
      // A cache that is not initialized/usable is treated as a miss; the
      // priming path is fail-soft and will report a single warning if needed.
    }
    return false;
  }

  /**
   * Prime the DSH projection cache for one valid session and wait (bounded)
   * until listing reads can see the record, so the title row lands before/at
   * the workspace attach. Calls `sessionProjectionCache.coldSnapshot(meta,
   * inheritedEventCount, events)` with the stored header as the identity
   * witness (`formatVersion` = header.version, `createdAt`, `cwd`, `isSeeded`,
   * plus the exact inherited cut). Fail-soft: never throws.
   *
   * @param {Record<string, unknown>} header stored session header (with cwd)
   * @param {number} inheritedEventCount last inherited session/end-seed index, or 0
   * @param {Array<Record<string, unknown>>} events complete log events in seq order
   * @returns {Promise<{available: boolean, primed: boolean, visible: boolean, error?: string}>}
   */
  async _primeSessionProjection(header, inheritedEventCount, events) {
    const cache = this._projectionCacheService();
    if (cache === null || typeof cache.coldSnapshot !== 'function') {
      return { available: false, primed: false, visible: false };
    }
    if (!isPlainObject(header) || typeof header.id !== 'string' || header.id === '') {
      return { available: true, primed: false, visible: false, error: 'missing session header' };
    }
    try {
      cache.coldSnapshot(header, inheritedEventCount, events);
    } catch (error) {
      const message = error?.message ?? String(error);
      this._warn(`projection cache priming failed for session "${header.id}": ${message}`);
      return { available: true, primed: false, visible: false, error: message };
    }
    // `coldSnapshot` schedules its cache write-back fire-and-forget. Wait until
    // the record is visible to listing reads so the title row is in place
    // before the workspace attach / client announcement.
    let visible = this._hasProjectionCache(cache, header);
    const deadline = Date.now() + this.projectionPrimeWaitMs;
    while (!visible && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      visible = this._hasProjectionCache(cache, header);
    }
    if (!visible) {
      this._warn(`projection cache write-back for session "${header.id}" was not visible before the priming deadline`);
    }
    return { available: true, primed: true, visible };
  }

  /** Remove a cache row after an import rollback; best effort. */
  async _deleteProjectionCacheRow(id) {
    const cache = this._projectionCacheService();
    if (cache === null) return;
    try {
      const table = cache.table;
      if (table !== undefined && table !== null && typeof table.delete === 'function') await table.delete(id);
    } catch {
      /* cache cleanup is derivative and best effort */
    }
  }

  /**
   * Warm missing projection-cache records for every valid session in a
   * workspace. This covers logs that exist without a cache row (for example
   * restored historical sessions or sessions pulled before priming existed):
   * titles are then available to the session list without opening the session.
   *
   * Sessions whose listing-visible cache record already exists are skipped
   * without reading their logs. Invalid/unreadable sessions are skipped by the
   * scan. Fail-soft: returns counts and per-session errors instead of throwing;
   * when the projection-cache service is unavailable the scan is skipped.
   *
   * @param {string} workspaceId
   * @param {{ scan?: object, ids?: string[] }} [options]
   * @returns {Promise<{workspaceId: string, available: boolean, scanned: number, alreadyCached: number, primed: number, skipped: number, primedIds: string[], errors: Array<object>}>}
   */
  async warmProjectionCache(workspaceId, options = {}) {
    const cache = this._projectionCacheService();
    const canPrime = cache !== null && typeof cache.coldSnapshot === 'function';
    const summary = {
      workspaceId: typeof workspaceId === 'string' ? workspaceId : '',
      available: canPrime,
      scanned: 0,
      alreadyCached: 0,
      primed: 0,
      skipped: 0,
      primedIds: [],
      errors: []
    };
    if (!canPrime) return summary;
    let scan = options?.scan;
    if (!isPlainObject(scan) || !Array.isArray(scan.sessions)) {
      try {
        scan = await this.scanWorkspace(workspaceId, { syncFiles: false });
      } catch (error) {
        summary.errors.push({
          code: error?.code ?? 'scan-failed',
          message: error?.message ?? 'workspace scan failed'
        });
        return summary;
      }
    }
    const wanted = Array.isArray(options?.ids) ? new Set(options.ids) : null;
    const sessions = Array.isArray(scan.sessions) ? scan.sessions : [];
    summary.scanned = sessions.length;
    summary.skipped = (Array.isArray(scan.skipped) ? scan.skipped : []).filter((entry) => entry?.kind === 'session').length;
    for (const session of sessions) {
      if (!session || typeof session.id !== 'string') continue;
      if (wanted !== null && !wanted.has(session.id)) continue;
      const header = isPlainObject(session.header) ? session.header : null;
      if (header === null) {
        summary.errors.push({ id: session.id, code: 'no-header', message: 'scan result carried no session header' });
        continue;
      }
      if (this._hasProjectionCache(cache, header)) {
        summary.alreadyCached += 1;
        continue;
      }
      let read;
      try {
        read = await this.readSession(workspaceId, session.id);
      } catch (error) {
        summary.errors.push({
          id: session.id,
          code: error?.code ?? 'read-failed',
          message: error?.message ?? 'cannot read session'
        });
        continue;
      }
      let parsed;
      try {
        parsed = parseSessionText(read.text);
      } catch (error) {
        summary.errors.push({ id: session.id, code: 'invalid-session', message: error?.message ?? 'malformed session log' });
        continue;
      }
      const inspection = inspectParsedSession(parsed);
      if (!inspection.ok) {
        summary.errors.push({ id: session.id, code: 'invalid-session', message: inspection.detail });
        continue;
      }
      const cut = Number.isSafeInteger(session.inheritedEventCount)
        ? session.inheritedEventCount
        : inspection.inheritedEventCount;
      const primed = await this._primeSessionProjection(header, cut, parsed.events);
      if (primed.primed) {
        summary.primed += 1;
        summary.primedIds.push(session.id);
      } else if (primed.error !== undefined) {
        summary.errors.push({ id: session.id, code: 'prime-failed', message: primed.error });
      }
    }
    return summary;
  }

  _sessionRoot() {
    const persistence = this.sessionPersistence;
    if (persistence && typeof persistence.root === 'string' && persistence.root.length > 0) {
      return resolve(persistence.root);
    }
    const home = this.dshHome && this.dshHome.length > 0 ? this.dshHome : join(homedir(), '.dsh');
    return resolve(join(home, 'sessions'));
  }

  async _locateSession(id, cwd) {
    const persistence = this.sessionPersistence;
    if (persistence && typeof persistence.locate === 'function') {
      try {
        const location = await persistence.locate({ id, cwd });
        const located =
          typeof location === 'string' ? location : location && typeof location.path === 'string' ? location.path : null;
        if (located) return resolve(located);
      } catch (error) {
        this._warn(`sessionPersistence.locate failed for session "${id}": ${error?.code ?? error?.message ?? 'error'}`);
      }
    }
    // Fallback: the installed JSONL backend layout with the current
    // generation filename (projectKey + encodeSegment + session.v4.jsonl.zstd).
    return join(this._sessionRoot(), projectKey(cwd), encodeSegment(id), SESSION_LOG_FILENAME);
  }

  /**
   * Read one session artifact. Returns `{ missing: true }`, `{ notRegular: true }`
   * or `{ data, key, mtimeMs }`. Unexpected I/O errors propagate.
   */
  async _readSessionFile(sessionPath) {
    let lst;
    try {
      lst = await lstat(sessionPath, { bigint: true });
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { missing: true };
      throw error;
    }
    if (lst.isSymbolicLink() || !lst.isFile()) return { notRegular: true };
    let handle;
    try {
      handle = await open(sessionPath, READ_OPEN_FLAGS);
    } catch (error) {
      if (error?.code === 'ENOENT') return { missing: true };
      if (error?.code === 'ELOOP' || error?.code === 'EISDIR') return { notRegular: true };
      throw error;
    }
    try {
      const info = await handle.stat({ bigint: true });
      if (!info.isFile()) return { notRegular: true };
      const data = await handle.readFile();
      return {
        data,
        key: `${info.mtimeNs}:${info.ctimeNs}:${info.size}`,
        mtimeMs: Number(info.mtimeNs) / 1e6
      };
    } finally {
      await handle.close().catch(() => {});
    }
  }

  // ----- scanning ----------------------------------------------------------

  /**
   * @param {string} workspaceId
   * @param {{ syncFiles?: boolean, maxFileBytes?: number, maxFiles?: number }} [options]
   * @returns {Promise<{
   *   workspace: { id: string, title: string, path: string },
   *   files: Array<{ path: string, sha256: string, size: number, mtimeMs: number }>,
   *   sessions: Array<{ id: string, sha256: string, size: number, mtimeMs: number, live: boolean }>,
   *   skipped: Array<{ kind: 'file'|'session', path?: string, id?: string, reason: string }>
   * }>}
   */
  async scanWorkspace(workspaceId, options = {}) {
    const workspace = await this._requireWorkspace(workspaceId);
    const opts = options ?? {};
    const syncFiles = opts.syncFiles !== false;
    const maxFileBytes = normalizeLimit(opts.maxFileBytes, this.maxFileBytes, 'maxFileBytes');
    const maxFiles = normalizeLimit(opts.maxFiles, DEFAULT_MAX_FILES, 'maxFiles', { integer: true });

    const files = [];
    const skipped = [];

    if (syncFiles) {
      const root = await this._workspaceRoot(workspace);
      const candidates = [];
      await this._walkWorkspace(root, '', candidates, skipped);
      candidates.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
      for (const rel of candidates) {
        if (files.length >= maxFiles) {
          skipped.push({ kind: 'file', path: rel, reason: 'max-files' });
          continue;
        }
        const absolute = join(root, ...rel.split('/'));
        const result = await this._inspectRegularFile(absolute, {
          maxBytes: maxFileBytes,
          cache: this._fileCache,
          wantData: false
        });
        if (!result.ok) {
          if (result.reason === 'gone') continue; // vanished mid-scan: treat as locally deleted
          skipped.push({
            kind: 'file',
            path: rel,
            reason: result.reason === 'symlink' ? 'not-regular-file' : result.reason
          });
          continue;
        }
        files.push({ path: rel, sha256: result.sha256, size: result.size, mtimeMs: result.mtimeMs });
      }
    }

    const sessions = await this._scanSessions(workspace, skipped);

    return {
      workspace: { id: workspace.id, title: workspace.title ?? '', path: workspace.path },
      files,
      sessions,
      skipped
    };
  }

  async _walkWorkspace(dirAbsolute, relPrefix, candidates, skipped) {
    let entries;
    try {
      entries = await readdir(dirAbsolute, { withFileTypes: true });
    } catch (error) {
      // A directory that vanished mid-scan has no remaining children to
      // report; the engine correctly treats its tracked files as deleted.
      if (relPrefix !== '' && (error?.code === 'ENOENT' || error?.code === 'ENOTDIR')) return;
      // An unreadable directory hides an unknown set of child files. Failing
      // the scan is safer than returning a partial tree the engine could
      // mistake for local deletions.
      throw new DshDataError(
        'workspace-unreadable',
        `cannot read workspace directory: ${relPrefix === '' ? dirAbsolute : relPrefix}`,
        { status: 500, path: relPrefix === '' ? dirAbsolute : relPrefix, cause: error }
      );
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const entry of entries) {
      const name = entry.name;
      if (EXCLUDED_SEGMENTS.has(name)) continue; // excluded trees are never synced and never reported
      const rel = relPrefix === '' ? name : `${relPrefix}/${name}`;
      const absolute = join(dirAbsolute, name);
      let isSymlink = entry.isSymbolicLink();
      let isDirectory = entry.isDirectory();
      let isFile = entry.isFile();
      if (!isSymlink && !isDirectory && !isFile) {
        // DT_UNKNOWN or a special type: fall back to lstat for a reliable answer.
        let info;
        try {
          info = await lstat(absolute, { bigint: true });
        } catch (error) {
          if (error?.code === 'ENOENT') continue;
          skipped.push({ kind: 'file', path: rel, reason: 'unreadable' });
          continue;
        }
        isSymlink = info.isSymbolicLink();
        isDirectory = info.isDirectory();
        isFile = info.isFile();
        if (!isSymlink && !isDirectory && !isFile) {
          skipped.push({ kind: 'file', path: rel, reason: 'not-regular-file' });
          continue;
        }
      }
      if (isSymlink) {
        // Never follow links (file links, directory links, or junctions).
        skipped.push({ kind: 'file', path: rel, reason: 'not-regular-file' });
      } else if (isDirectory) {
        await this._walkWorkspace(absolute, rel, candidates, skipped);
      } else if (isFile) {
        candidates.push(rel);
      } else {
        skipped.push({ kind: 'file', path: rel, reason: 'not-regular-file' });
      }
    }
  }

  async _scanSessions(workspace, skipped) {
    const rawIds = Array.isArray(workspace.sessionIds) ? workspace.sessionIds : [];
    const sessions = [];
    const seen = new Set();
    for (const rawId of rawIds) {
      const id = String(rawId);
      if (seen.has(id)) continue;
      seen.add(id);
      const liveness = await this._sessionLiveness(id);
      const live = liveness.live;
      let sessionPath;
      try {
        sessionPath = await this._locateSession(id, workspace.path);
      } catch (error) {
        skipped.push({ kind: 'session', id, reason: 'unreadable' });
        continue;
      }
      let read;
      try {
        read = await this._readSessionFile(sessionPath);
      } catch (error) {
        skipped.push({ kind: 'session', id, reason: 'unreadable' });
        continue;
      }
      if (read.missing) {
        skipped.push({ kind: 'session', id, reason: 'not-materialized' });
        continue;
      }
      if (read.notRegular) {
        skipped.push({ kind: 'session', id, reason: 'not-regular-file' });
        continue;
      }
      let sha256;
      let normalizedSize;
      let inspection;
      let contentSha256;
      let attachmentRefs;
      const cached = this._sessionCache.get(sessionPath);
      if (cached && cached.key === read.key) {
        sha256 = cached.sha256;
        normalizedSize = cached.size;
        inspection = cached.inspection;
        contentSha256 = cached.contentSha256;
        attachmentRefs = cached.attachments ?? [];
      } else {
        let normalized;
        try {
          normalized = sessionForSync(read.data);
        } catch (error) {
          // The artifact exists but cannot be parsed as JSONL. Hash its raw
          // bytes so LAN peers can tell "this device still has the session"
          // from "the session was deleted"; malformed content is never
          // uploaded as sync content.
          skipped.push({
            kind: 'session',
            id,
            reason: 'malformed',
            sha256: sha256Hex(read.data),
            size: read.data.length,
            live,
            running: liveness.running
          });
          continue;
        }
        sha256 = normalized.sha256;
        normalizedSize = normalized.size;
        contentSha256 = sha256Hex(Buffer.from(normalized.text, 'utf8'));
        inspection = inspectSessionLog(read.data);
        attachmentRefs = extractAttachmentRefs(normalized.text);
        this._sessionCache.set(sessionPath, {
          key: read.key,
          sha256,
          size: normalizedSize,
          inspection,
          contentSha256,
          attachments: attachmentRefs
        });
      }
      if (!inspection.ok) {
        // A structurally invalid local log is never uploaded. It is reported
        // as a skipped session so the engine can preserve it and (when a valid
        // remote copy exists) repair it, backing up the old artifact first.
        const entry = {
          kind: 'session',
          id,
          reason: 'invalid',
          detail: inspection.detail,
          // Advertise the artifact's hash/size so LAN peers can tell "this
          // device still has the session (invalidly)" from "this session was
          // deleted". Invalid local content is never uploaded as sync content.
          sha256,
          size: normalizedSize,
          live,
          running: liveness.running
        };
        if (!inspection.empty) entry.eventCount = inspection.eventCount;
        if (Number.isInteger(inspection.inheritedEventCount) && inspection.inheritedEventCount > 0) {
          entry.inheritedEventCount = inspection.inheritedEventCount;
        }
        skipped.push(entry);
        continue;
      }
      sessions.push({
        id,
        // Legacy identity-free sync hash (kept for existing LAN/engine callers);
        // hub backup manifests use `contentSha256` instead.
        sha256,
        size: normalizedSize,
        mtimeMs: read.mtimeMs,
        live,
        running: liveness.running,
        eventCount: inspection.eventCount,
        seeded: inspection.seeded,
        // Hub content hash: SHA-256 of the normalized session text bytes
        // (header without cwd, id retained, events unchanged). This is the
        // value stored in hub manifests/catalog and verified by the helper.
        contentSha256,
        contentSize: normalizedSize,
        // Stored header (identity witness, includes cwd) and seed cut for
        // projection-cache priming without re-reading the log.
        header: inspection.header,
        inheritedEventCount: inspection.inheritedEventCount,
        // Content-addressed attachment refs found in the log
        // (`attachmentId: sha256:<hex>`, optional `bytes` size hint).
        attachments: attachmentRefs
      });
    }
    return sessions;
  }

  /**
   * Inspect/read a regular workspace file without following symbolic links.
   * Used by scan (hash cache allowed) and readFile (fresh bytes and hash).
   *
   * @private
   * @returns {Promise<
   *   | { ok: true, sha256: string, size: number, mtimeMs: number, data?: Buffer }
   *   | { ok: false, reason: 'gone'|'symlink'|'not-regular-file'|'too-large'|'unreadable' }
   * >}
   */
  async _inspectRegularFile(absolute, { maxBytes, cache, wantData }) {
    let lst;
    try {
      lst = await lstat(absolute, { bigint: true });
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { ok: false, reason: 'gone' };
      return { ok: false, reason: 'unreadable' };
    }
    if (lst.isSymbolicLink()) return { ok: false, reason: 'symlink' };
    if (!lst.isFile()) return { ok: false, reason: 'not-regular-file' };
    if (Number(lst.size) > maxBytes) return { ok: false, reason: 'too-large' };

    let handle;
    try {
      handle = await open(absolute, READ_OPEN_FLAGS);
    } catch (error) {
      if (error?.code === 'ENOENT') return { ok: false, reason: 'gone' };
      if (error?.code === 'ELOOP') return { ok: false, reason: 'symlink' };
      if (error?.code === 'EISDIR') return { ok: false, reason: 'not-regular-file' };
      return { ok: false, reason: 'unreadable' };
    }
    try {
      const info = await handle.stat({ bigint: true });
      if (!info.isFile()) return { ok: false, reason: 'not-regular-file' };
      if (Number(info.size) > maxBytes) return { ok: false, reason: 'too-large' };
      const mtimeMs = Number(info.mtimeNs) / 1e6;
      const cacheKey = `${info.mtimeNs}:${info.ctimeNs}:${info.size}`;
      if (cache && !wantData) {
        const hit = cache.get(absolute);
        if (hit && hit.key === cacheKey) {
          return { ok: true, sha256: hit.sha256, size: Number(info.size), mtimeMs };
        }
      }
      const data = await handle.readFile();
      if (data.length > maxBytes) return { ok: false, reason: 'too-large' };
      const sha256 = sha256Hex(data);
      if (cache) cache.set(absolute, { key: cacheKey, sha256 });
      return wantData
        ? { ok: true, sha256, size: data.length, mtimeMs, data }
        : { ok: true, sha256, size: data.length, mtimeMs };
    } catch (error) {
      return { ok: false, reason: 'unreadable' };
    } finally {
      await handle.close().catch(() => {});
    }
  }

  // ----- workspace file reads ---------------------------------------------

  /**
   * Read a workspace file by POSIX relative path.
   * @param {string} workspaceId
   * @param {string} relativePath
   * @returns {Promise<{ data: Buffer, sha256: string, size: number }>}
   */
  async readFile(workspaceId, relativePath) {
    const workspace = await this._requireWorkspace(workspaceId);
    const { rel, segments } = validateRelativePath(relativePath);
    const root = await this._workspaceRoot(workspace);
    const parentsReady = await this._walkParents(root, segments, rel, false);
    if (!parentsReady) {
      throw new DshDataError('not-found', `file not found: ${rel}`, { status: 404, path: rel });
    }
    const result = await this._inspectRegularFile(join(root, ...segments), {
      maxBytes: this.maxFileBytes,
      cache: null,
      wantData: true
    });
    if (result.ok) {
      return { data: result.data, sha256: result.sha256, size: result.size };
    }
    switch (result.reason) {
      case 'gone':
        throw new DshDataError('not-found', `file not found: ${rel}`, { status: 404, path: rel });
      case 'symlink':
        throw new DshDataError('unsafe-path', `unsafe path "${rel}": target is a symbolic link`, {
          status: 400,
          path: rel
        });
      case 'not-regular-file':
        throw new DshDataError('unsupported-file', `not a regular file: ${rel}`, { status: 415, path: rel });
      case 'too-large':
        throw new DshDataError('too-large', `file is too large to sync: ${rel}`, { status: 413, path: rel });
      default:
        throw new DshDataError('unreadable', `cannot read file: ${rel}`, { status: 500, path: rel });
    }
  }

  /**
   * Verify every existing parent directory of a relative path is a real
   * directory (no symlinks) under `root`. With `create`, missing directories
   * are created one component at a time and re-checked.
   *
   * @private
   * @returns {Promise<boolean>} false when a parent is missing and create=false
   */
  async _walkParents(root, segments, rel, create) {
    let current = root;
    for (let index = 0; index < segments.length - 1; index += 1) {
      current = join(current, segments[index]);
      let info;
      try {
        info = await lstat(current);
      } catch (error) {
        if (error?.code === 'ENOENT') {
          if (!create) return false;
          try {
            await mkdir(current);
          } catch (mkdirError) {
            if (mkdirError?.code === 'EEXIST') {
              const again = await lstat(current);
              if (again.isSymbolicLink() || !again.isDirectory()) {
                throw new DshDataError('unsafe-path', `unsafe path "${rel}": parent component is not a directory`, {
                  status: 400,
                  path: rel
                });
              }
            } else if (mkdirError?.code === 'ENOTDIR') {
              throw new DshDataError('unsafe-path', `unsafe path "${rel}": parent component is not a directory`, {
                status: 400,
                path: rel
              });
            } else {
              throw new DshDataError(
                'io-error',
                `cannot create directory for "${rel}": ${mkdirError?.code ?? mkdirError?.message ?? 'error'}`,
                { status: 500, path: rel, cause: mkdirError }
              );
            }
          }
          continue;
        }
        if (error?.code === 'ENOTDIR') {
          if (create) {
            throw new DshDataError('unsafe-path', `unsafe path "${rel}": parent component is not a directory`, {
              status: 400,
              path: rel
            });
          }
          return false;
        }
        throw new DshDataError('unreadable', `cannot access path "${rel}": ${error?.code ?? error?.message ?? 'error'}`, {
          status: 500,
          path: rel,
          cause: error
        });
      }
      if (info.isSymbolicLink()) {
        throw new DshDataError('unsafe-path', `unsafe path "${rel}": path crosses a symbolic link`, {
          status: 400,
          path: rel
        });
      }
      if (!info.isDirectory()) {
        if (create) {
          throw new DshDataError('unsafe-path', `unsafe path "${rel}": parent component is not a directory`, {
            status: 400,
            path: rel
          });
        }
        return false;
      }
    }
    return true;
  }

  // ----- workspace file writes --------------------------------------------

  /**
   * @param {string} workspaceId
   * @param {string} relativePath
   * @param {Buffer|Uint8Array} data
   * @param {{ conflict?: boolean }} [options] When `conflict` is true, never
   *   overwrite existing different content (throw `conflict-exists`).
   * @returns {Promise<{ path: string, written: boolean, reason?: string }>}
   */
  async writeFile(workspaceId, relativePath, data, options = {}) {
    const workspace = await this._requireWorkspace(workspaceId);
    const { rel, segments } = validateRelativePath(relativePath);
    if (!(data instanceof Uint8Array)) {
      throw new DshDataError('invalid-options', 'data must be a Buffer or Uint8Array', { status: 400, path: rel });
    }
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const conflict = options?.conflict === true;
    const root = await this._workspaceRoot(workspace);
    const absolute = join(root, ...segments);

    const parentsReady = await this._walkParents(root, segments, rel, false);
    if (parentsReady) {
      let existing;
      try {
        existing = await lstat(absolute);
      } catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
          throw new DshDataError('unreadable', `cannot access path "${rel}": ${error?.code ?? error?.message ?? 'error'}`, {
            status: 500,
            path: rel,
            cause: error
          });
        }
        existing = null;
      }
      if (existing) {
        if (existing.isSymbolicLink()) {
          throw new DshDataError('unsafe-path', `unsafe path "${rel}": refusing to write through a symbolic link`, {
            status: 400,
            path: rel
          });
        }
        if (!existing.isFile()) {
          throw new DshDataError('unsupported-file', `not a regular file: ${rel}`, { status: 415, path: rel });
        }
        const current = await this._readExistingForCompare(absolute, rel);
        if (current.equals(bytes)) return { path: rel, written: false, reason: 'identical' };
        if (conflict) {
          throw new DshDataError('conflict-exists', `refusing to overwrite existing file: ${rel}`, {
            status: 409,
            path: rel
          });
        }
      }
    }

    if (!parentsReady) await this._walkParents(root, segments, rel, true);

    try {
      await this._writeAtomic(absolute, bytes, { noOverwrite: conflict });
    } catch (error) {
      if (conflict && error?.code === 'EEXIST') {
        // Lost a creation race: if the winner wrote identical bytes this is
        // still an idempotent success; otherwise refuse to overwrite.
        try {
          const current = await this._readExistingForCompare(absolute, rel);
          if (current.equals(bytes)) return { path: rel, written: false, reason: 'identical' };
        } catch {
          /* fall through to conflict-exists */
        }
        throw new DshDataError('conflict-exists', `refusing to overwrite existing file: ${rel}`, {
          status: 409,
          path: rel
        });
      }
      throw error;
    }
    this._fileCache.delete(absolute);
    return { path: rel, written: true };
  }

  async _readExistingForCompare(absolute, rel) {
    let handle;
    try {
      handle = await open(absolute, READ_OPEN_FLAGS);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        throw new DshDataError('not-found', `file not found: ${rel}`, { status: 404, path: rel });
      }
      if (error?.code === 'ELOOP') {
        throw new DshDataError('unsafe-path', `unsafe path "${rel}": target is a symbolic link`, {
          status: 400,
          path: rel
        });
      }
      throw new DshDataError('unreadable', `cannot read file: ${rel}`, { status: 500, path: rel, cause: error });
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        throw new DshDataError('unsupported-file', `not a regular file: ${rel}`, { status: 415, path: rel });
      }
      return await handle.readFile();
    } finally {
      await handle.close().catch(() => {});
    }
  }

  /**
   * Write bytes to a temp file in the target directory, then publish.
   * `noOverwrite` publishes atomically without replacing an existing file
   * (hard link when supported, exclusive create otherwise); the default
   * replaces an existing regular file via rename.
   *
   * @private
   */
  async _writeAtomic(absolute, bytes, { noOverwrite }) {
    const directory = dirname(absolute);
    const temp = join(directory, `.dsh-lan-sync-${randomBytes(8).toString('hex')}.tmp`);
    try {
      const handle = await open(temp, 'wx');
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close().catch(() => {});
      }
      if (noOverwrite) {
        try {
          await link(temp, absolute);
        } catch (error) {
          if (error?.code === 'EEXIST') throw error;
          // Filesystems without hard links: fall back to exclusive creation.
          const out = await open(absolute, 'wx');
          try {
            await out.writeFile(bytes);
            await out.sync();
          } finally {
            await out.close().catch(() => {});
          }
        }
      } else {
        await rename(temp, absolute);
      }
    } finally {
      await rm(temp, { force: true }).catch(() => {});
    }
  }

  // ----- workspace file deletion ------------------------------------------

  /**
   * @param {string} workspaceId
   * @param {string} relativePath
   * @returns {Promise<{ deleted: boolean }>}
   */
  async deleteFile(workspaceId, relativePath) {
    const workspace = await this._requireWorkspace(workspaceId);
    const { rel, segments } = validateRelativePath(relativePath);
    const root = await this._workspaceRoot(workspace);
    const parentsReady = await this._walkParents(root, segments, rel, false);
    if (!parentsReady) return { deleted: false };
    const absolute = join(root, ...segments);
    let info;
    try {
      info = await lstat(absolute);
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { deleted: false };
      throw new DshDataError('unreadable', `cannot access path "${rel}": ${error?.code ?? error?.message ?? 'error'}`, {
        status: 500,
        path: rel,
        cause: error
      });
    }
    if (info.isSymbolicLink()) {
      throw new DshDataError('unsafe-path', `unsafe path "${rel}": refusing to delete a symbolic link`, {
        status: 400,
        path: rel
      });
    }
    if (!info.isFile()) {
      throw new DshDataError('unsupported-file', `not a regular file: ${rel}`, { status: 415, path: rel });
    }
    try {
      await unlink(absolute);
    } catch (error) {
      if (error?.code === 'ENOENT') return { deleted: false };
      throw new DshDataError('io-error', `cannot delete file "${rel}": ${error?.code ?? error?.message ?? 'error'}`, {
        status: 500,
        path: rel,
        cause: error
      });
    }
    this._fileCache.delete(absolute);
    return { deleted: true };
  }

  // ----- session reads / imports ------------------------------------------

  /**
   * Copy raw session artifact bytes into the bounded backup store before a
   * destructive replace/delete. Layout:
   *   `<backupDir>/sessions/<safeSessionId>/<UTC-timestamp>-<sha8>-<rand>-<artifactBasename>`
   * The original artifact bytes are stored verbatim, so restoring is copying
   * the file back to the session artifact path (see README, "Session safety").
   * Per-session retention is 5 and total retention is `backupLimit` (default
   * 40), oldest pruned first.
   *
   * @private
   * @param {string} id session id
   * @param {string} sessionPath artifact path (used for the basename)
   * @param {Buffer|Uint8Array} bytes raw artifact bytes
   * @param {'replace'|'delete'} reason
   * @returns {Promise<string|null>} absolute backup path, or null when there was nothing to copy
   */
  async _backupSessionArtifact(id, sessionPath, bytes, reason = 'replace') {
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) return null;
    const encodedId = encodeSegment(String(id));
    // Bound the directory component (session ids may be long); append a digest
    // so truncation stays effectively collision-free and traversal-safe.
    const safeId =
      encodedId.length <= 120 ? encodedId : `${encodedId.slice(0, 100)}~${sha256Hex(String(id)).slice(0, 16)}`;
    const directory = join(this.backupDir, 'sessions', safeId);
    const rawBase = typeof sessionPath === 'string' && sessionPath.length > 0 ? path.basename(sessionPath) : '';
    const safeBase = (rawBase.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'session.bin').replace(/^\.+/, '');
    const stamp = new Date().toISOString().replace(/[-:.]/g, '');
    const filename = `${stamp}-${sha256Hex(bytes).slice(0, 8)}-${randomBytes(4).toString('hex')}-${safeBase}`;
    try {
      await mkdir(directory, { recursive: true });
      await this._writeAtomic(join(directory, filename), bytes, { noOverwrite: true });
    } catch (error) {
      throw new DshDataError(
        'backup-failed',
        `cannot back up session artifact for "${id}" before ${reason}: ${error?.code ?? error?.message ?? 'error'}`,
        { status: 500, path: sessionPath, cause: error }
      );
    }
    await this._pruneBackups();
    return join(directory, filename);
  }

  /**
   * Enforce the bounded backup policy (total + per-session). Best effort: a
   * pruning failure never invalidates the backup that was just written.
   * @private
   */
  async _pruneBackups() {
    const sessionsDir = join(this.backupDir, 'sessions');
    try {
      let dirs;
      try {
        dirs = await readdir(sessionsDir, { withFileTypes: true });
      } catch {
        return;
      }
      const files = [];
      for (const entry of dirs) {
        if (!entry.isDirectory()) continue;
        const directory = join(sessionsDir, entry.name);
        let children;
        try {
          children = await readdir(directory, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const child of children) {
          if (!child.isFile()) continue;
          files.push({ dir: directory, name: child.name, path: join(directory, child.name) });
        }
      }
      // Filenames start with a fixed-width UTC timestamp + sha + random, so a
      // descending name sort is newest-first.
      files.sort((left, right) => (left.name < right.name ? 1 : left.name > right.name ? -1 : 0));
      const perDir = new Map();
      const remove = [];
      let kept = 0;
      for (const file of files) {
        const dirCount = perDir.get(file.dir) ?? 0;
        if (kept < this.backupLimit && dirCount < BACKUP_PER_SESSION_LIMIT) {
          kept += 1;
          perDir.set(file.dir, dirCount + 1);
        } else {
          remove.push(file.path);
        }
      }
      for (const target of remove) {
        await rm(target, { force: true }).catch(() => {});
      }
      // Drop session directories that no longer hold any backup.
      for (const entry of dirs) {
        if (!entry.isDirectory()) continue;
        const directory = join(sessionsDir, entry.name);
        try {
          const remaining = await readdir(directory);
          if (remaining.length === 0) await rm(directory, { recursive: true, force: true });
        } catch {
          /* best effort */
        }
      }
    } catch (error) {
      this._warn(`could not prune session backups: ${error?.code ?? error?.message ?? 'error'}`);
    }
  }

  /**
   * Read, strictly validate, and normalize one session log for upload.
   *
   * @param {string} workspaceId
   * @param {string} id
   * @returns {Promise<{ text: string, sha256: string, size: number, eventCount: number }>}
   */
  async readSession(workspaceId, id) {
    const workspace = await this._requireWorkspace(workspaceId);
    if (typeof id !== 'string' || id.length === 0) {
      throw new DshDataError('invalid-session', 'session id must be a non-empty string', { status: 400 });
    }
    const sessionPath = await this._locateSession(id, workspace.path);
    let read;
    try {
      read = await this._readSessionFile(sessionPath);
    } catch (error) {
      throw new DshDataError('unreadable', `cannot read session "${id}"`, {
        status: 500,
        path: sessionPath,
        cause: error
      });
    }
    if (read.missing) {
      throw new DshDataError('not-found', `session "${id}" log is not materialized`, {
        status: 404,
        path: sessionPath
      });
    }
    if (read.notRegular) {
      throw new DshDataError('unsupported-file', `session "${id}" log is not a regular file`, {
        status: 415,
        path: sessionPath
      });
    }
    let normalized;
    try {
      normalized = sessionForSync(read.data);
    } catch (error) {
      throw new DshDataError('invalid-session', `session "${id}" log is malformed`, {
        status: 400,
        path: sessionPath,
        cause: error
      });
    }
    // Refuse to treat a structurally invalid log as uploadable content: DSH
    // would fail to load it, and propagating it would corrupt peers/repo.
    const inspection = inspectSessionLog(read.data);
    if (!inspection.ok) {
      throw new DshDataError('invalid-session', `session "${id}" log is invalid: ${inspection.detail}`, {
        status: 400,
        path: sessionPath,
        detail: inspection.detail
      });
    }
    return {
      text: normalized.text,
      // Legacy identity-free sync hash; hub manifests use `contentSha256`.
      sha256: normalized.sha256,
      // Hub content hash: SHA-256 of the normalized text bytes (`text`).
      contentSha256: sha256Hex(Buffer.from(normalized.text, 'utf8')),
      size: normalized.size,
      eventCount: inspection.eventCount
    };
  }

  /**
   * Import a normalized session from the sync store into the local
   * workspace: rewrite header `id`/`cwd`, zstd-compress with DSH's frame
   * layout, publish without overwriting, then attach to the workspace.
   *
   * Idempotent: if the destination artifact already exists with the same
   * normalized hash, only attachment is ensured. Existing different content
   * throws `session-exists` unless `replace === true`, in which case the
   * artifact is atomically replaced (temp + rename) and the result carries
   * `replaced: true` plus `backup` (path of the previous raw artifact saved
   * under `<stateDir>/backups/sessions`); if attachment then fails, the
   * previous artifact bytes are restored. A live session always throws
   * `session-live`, even when `replace === true`.
   *
   * Incoming logs must satisfy DSH v4 structure and contain at least one
   * event (header-only stubs are never imported). That includes current-
   * generation (`sessionFormatVersion: 4`) `session-log-deepseek/delivery-
   * accepted` markers naming this session id (except inside the inherited
   * prefix of a seeded child), so rewritten-header `session-sync-*` copies are
   * refused. When `replace` is true, a valid local artifact is never replaced
   * by a valid shorter log (`session-lossy`); an invalid local artifact may be
   * repaired.
   *
   * After installing the log (and before `attachSession`) the optional DSH
   * projection cache is primed with the installed header, exact inherited cut
   * and events via `sessionProjectionCache.coldSnapshot`, so the session's
   * title row is available to the session list immediately. Priming is
   * fail-soft (a missing/throwing cache never blocks the import).
   *
   * @param {string} workspaceId
   * @param {{ id: string, text: string, kind?: 'remote'|'conflict', replace?: boolean }} input
   * @returns {Promise<
   *   | { imported: boolean, exists: boolean, id: string, sha256: string, replaced?: true, backup?: string }
   * >}
   */
  async importSession(workspaceId, input = {}) {
    const workspace = await this._requireWorkspace(workspaceId);
    const { id, text, replace = false } = input ?? {};
    if (typeof id !== 'string' || id.length === 0) {
      throw new DshDataError('invalid-session', 'session id must be a non-empty string', { status: 400 });
    }
    await this._workspaceRoot(workspace); // cwd must resolve; also validates workspace dir

    if (await this._isLive(id)) {
      throw new DshDataError('session-live', `session "${id}" is live and cannot be imported over`, {
        status: 409,
        path: id
      });
    }

    let parsed;
    let raw;
    try {
      raw = typeof text === 'string' || text instanceof Uint8Array ? toSessionText(text) : null;
      if (raw === null) throw new Error('session text must be a string');
      parsed = parseSessionText(raw);
    } catch (error) {
      throw new DshDataError('invalid-session', `cannot import session "${id}": invalid session JSONL`, {
        status: 400,
        path: id,
        cause: error
      });
    }
    // Never import a log DSH cannot load (bad header, non-dense seq, seeded
    // without an inherited end-seed marker, wrong-session v4 delivery marker,
    // ...). The engine runs this check before merging so the sync skips the
    // remote log cleanly; repeating it here keeps direct callers safe as well.
    const inspection = inspectParsedSession(parsed);
    if (!inspection.ok) {
      throw new DshDataError('invalid-session', `cannot import session "${id}": ${inspection.detail}`, {
        status: 400,
        path: id,
        detail: inspection.detail
      });
    }
    if (inspection.eventCount === 0) {
      // Header-only logs are valid DSH artifacts for a brand-new session, but
      // syncing them would overwrite/mirror empty stubs. Never import one.
      throw new DshDataError('invalid-session', `cannot import session "${id}": empty session log (no events)`, {
        status: 400,
        path: id,
        detail: 'empty session log (no events)'
      });
    }
    const inputHash = sessionHashOfParsed(parsed);
    const installedHeader = { ...parsed.header, id, cwd: workspace.path };
    const localText = serializeSession(installedHeader, parsed.rest);
    const inheritedEventCount = inspection.inheritedEventCount;
    const destination = await this._locateSession(id, workspace.path);
    const encoded = encodeSessionArtifact(localText, destination);

    // Inspect an existing artifact at the destination (never follow links).
    let destinationStat = null;
    try {
      destinationStat = await lstat(destination);
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
        throw new DshDataError('io-error', `cannot access session artifact for "${id}"`, {
          status: 500,
          path: destination,
          cause: error
        });
      }
    }
    if (destinationStat) {
      if (destinationStat.isSymbolicLink()) {
        throw new DshDataError('unsafe-path', `unsafe path for session "${id}": artifact is a symbolic link`, {
          status: 400,
          path: destination
        });
      }
      if (!destinationStat.isFile()) {
        throw new DshDataError('session-exists', `session "${id}" artifact path is not a regular file`, {
          status: 409,
          path: destination
        });
      }
      let existingBytes = null;
      let existingHash = null;
      let existingInspection = null;
      try {
        const existing = await this._readSessionFile(destination);
        if (existing.data) {
          existingBytes = existing.data;
          existingHash = sessionForSync(existingBytes).sha256;
          existingInspection = inspectSessionLog(existingBytes);
        }
      } catch {
        existingHash = null;
      }
      if (existingHash === null || existingBytes === null) {
        throw new DshDataError('session-exists', `existing session "${id}" artifact cannot be read or normalized`, {
          status: 409,
          path: destination
        });
      }
      if (existingHash === inputHash) {
        // Same session content: ensure the workspace references it and prime a
        // missing projection-cache row for the stored header (for example a
        // restored log whose cache row was lost). Uses the stored header as the
        // cache identity witness.
        let storedHeader = installedHeader;
        try {
          storedHeader = parseSessionText(toSessionText(existingBytes)).header;
        } catch {
          /* keep the installed header */
        }
        await this._primeSessionProjection(storedHeader, inheritedEventCount, parsed.events);
        await workspace.attachSession(id);
        return { imported: false, exists: true, id, sha256: inputHash };
      }
      if (replace !== true) {
        throw new DshDataError('session-exists', `refusing to overwrite existing session "${id}" with different content`, {
          status: 409,
          path: destination
        });
      }
      // Defense in depth: a valid local log is never replaced by a valid remote
      // log with fewer events (the engine blocks this before import; this keeps
      // direct adapter callers safe too). An invalid local artifact may be
      // repaired by any valid imported log.
      if (
        existingInspection?.ok === true &&
        inspection.eventCount < existingInspection.eventCount
      ) {
        throw new DshDataError(
          'session-lossy',
          `refusing to replace session "${id}" (${existingInspection.eventCount} events) with a shorter log (${inspection.eventCount} events)`,
          { status: 409, path: destination }
        );
      }
      // Back up the previous raw artifact before the destructive replace.
      // A backup failure aborts the replacement: never lose the old bytes.
      let backup = null;
      try {
        backup = await this._backupSessionArtifact(id, destination, existingBytes, 'replace');
      } catch (error) {
        throw new DshDataError('backup-failed', `cannot back up session "${id}" before replacing`, {
          status: 500,
          path: destination,
          cause: error
        });
      }
      // `replace: true`: atomically swap in the new log (temp + rename). A
      // failed write leaves the previous artifact untouched.
      try {
        await this._writeAtomic(destination, encoded, { noOverwrite: false });
      } catch (error) {
        throw new DshDataError('io-error', `cannot replace session artifact for "${id}"`, {
          status: 500,
          path: destination,
          cause: error
        });
      }
      this._sessionCache.delete(destination);
      // Prime the projection cache with the installed header (cwd = workspace)
      // and wait for the listing-visible row before attaching the workspace, so
      // the session's title is available as soon as the list refreshes.
      await this._primeSessionProjection(installedHeader, inheritedEventCount, parsed.events);
      try {
        await workspace.attachSession(id);
      } catch (error) {
        // Restore the previous artifact bytes so a failed attach cannot lose
        // the old conversation; best effort, report the original failure.
        try {
          await this._writeAtomic(destination, existingBytes, { noOverwrite: false });
        } catch (restoreError) {
          this._warn(
            `could not restore previous artifact for session "${id}" after attach failure: ${restoreError?.code ?? 'error'}`
          );
        }
        this._sessionCache.delete(destination);
        await this._deleteProjectionCacheRow(id);
        throw error;
      }
      return {
        imported: true,
        exists: true,
        replaced: true,
        id,
        sha256: inputHash,
        ...(backup ? { backup } : {})
      };
    }

    try {
      await mkdir(dirname(destination), { recursive: true });
    } catch (error) {
      throw new DshDataError('io-error', `cannot create session directory for "${id}"`, {
        status: 500,
        path: destination,
        cause: error
      });
    }
    try {
      await this._writeAtomic(destination, encoded, { noOverwrite: true });
    } catch (error) {
      if (error?.code === 'EEXIST') {
        throw new DshDataError('session-exists', `refusing to overwrite existing session "${id}"`, {
          status: 409,
          path: destination
        });
      }
      throw new DshDataError('io-error', `cannot write session artifact for "${id}"`, {
        status: 500,
        path: destination,
        cause: error
      });
    }
    this._sessionCache.delete(destination);

    // Prime the projection cache with the installed header (cwd = workspace)
    // and wait for the listing-visible row before attaching the workspace, so
    // the session's title is available as soon as the list refreshes.
    await this._primeSessionProjection(installedHeader, inheritedEventCount, parsed.events);
    try {
      await workspace.attachSession(id);
    } catch (error) {
      // Roll back the artifact we just wrote; the session must not appear in
      // the workspace as a half-imported failure.
      try {
        await rm(destination, { force: true });
      } catch {
        /* best effort */
      }
      this._sessionCache.delete(destination);
      await this._deleteProjectionCacheRow(id);
      throw error;
    }

    return { imported: true, exists: false, id, sha256: inputHash };
  }

  /**
   * Permanently remove a synced session on this device after the peer deleted
   * it. Live agents/sessions are never deleted here (the merge skips them);
   * otherwise workspace accounting, the JSONL log directory, archive/pin
   * references and the projection cache are removed.
   */
  async deleteSession(workspaceId, id) {
    const workspace = await this._requireWorkspace(workspaceId);
    if (typeof id !== 'string' || id.length === 0 || id.length > 255) {
      throw new DshDataError('invalid-session', 'session id must be a non-empty string up to 255 characters', {
        status: 400,
        path: String(id)
      });
    }
    const liveness = await this._sessionLiveness(id);
    if (liveness.live) {
      throw new DshDataError('session-live', `session "${id}" is live and cannot be deleted over sync`, {
        status: 409,
        path: id
      });
    }

    let sessionPath = null;
    try {
      sessionPath = await this._locateSession(id, workspace.path);
    } catch (error) {
      this._warn(`session location failed while deleting "${id}": ${error?.code ?? 'error'}`);
    }

    const registry = this.workspaceRegistry;
    if (registry && typeof registry.list === 'function') {
      for (const entity of registry.list()) {
        if (!entity || !Array.isArray(entity.sessionIds) || !entity.sessionIds.includes(id)) continue;
        if (typeof entity.detachSession !== 'function') continue;
        try {
          await entity.detachSession(id);
        } catch (error) {
          throw new DshDataError('io-error', `cannot detach session "${id}" from workspace`, {
            status: 500,
            path: id,
            cause: error
          });
        }
      }
    }

    if (sessionPath) {
      const root = this._sessionRoot();
      const directory = dirname(sessionPath);
      const rel = path.relative(root, directory);
      if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new DshDataError('unsafe-path', `refusing to delete session "${id}" outside the session root`, {
          status: 400,
          path: directory
        });
      }
      // Back up every regular artifact in the session directory before the
      // destructive delete. A backup failure aborts the deletion.
      try {
        let entries = [];
        try {
          entries = await readdir(directory, { withFileTypes: true });
        } catch (error) {
          if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
        }
        for (const entry of entries) {
          if (!entry.isFile()) continue;
          const artifactPath = join(directory, entry.name);
          const current = await this._readSessionFile(artifactPath);
          if (current.data) await this._backupSessionArtifact(id, artifactPath, current.data, 'delete');
        }
      } catch (error) {
        throw new DshDataError('backup-failed', `cannot back up session "${id}" before deleting`, {
          status: 500,
          path: directory,
          cause: error
        });
      }
      try {
        await rm(directory, { recursive: true, force: true });
      } catch (error) {
        throw new DshDataError('io-error', `cannot delete session artifact for "${id}"`, {
          status: 500,
          path: directory,
          cause: error
        });
      }
      this._sessionCache.delete(sessionPath);
    }

    try {
      const cache = this._projectionCacheService();
      const table = cache?.table;
      if (table !== undefined && typeof table.delete === 'function') await table.delete(id);
    } catch {
      /* projection cache is derivative */
    }
    if (registry) {
      try { await registry.unpinSession?.(id); } catch { /* no-op */ }
      try { await registry.unarchiveSession?.(id); } catch { /* no-op */ }
    }
    return { deleted: true, id };
  }
}

export default DshDataAdapter;
