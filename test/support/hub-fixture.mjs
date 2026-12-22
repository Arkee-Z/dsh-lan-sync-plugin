/**
 * Self-contained fixtures for the SSH hub backend tests (hub.js / store.js /
 * index.js). Deliberately does NOT import the removed GitHub/LAN modules.
 *
 *  - `makeDshFixture()`: temp DSH home + registry/persistence/agents/sessions
 *    services + a real DshDataAdapter, with helpers to create workspaces,
 *    valid sessions (zstd-compressed), workspace files, and to corrupt/delete
 *    them for safety tests.
 *  - `FakeHub` + `FakeTransport`: an in-memory stand-in for the SSH helper
 *    (catalog/client manifests/objects/suggestions/cleanup) implementing the
 *    DESIGN helper semantics closely enough to exercise the engine end to end.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  DshDataAdapter,
  encodeSegment,
  encodeSessionLog,
  projectKey,
} from '../../lib/dsh-data.js';

export const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };
export const HELPER_VERSION = '1.1.0-test';
export const CLIENT_SCHEMA = 'dsh-lan-sync/client@1';

export const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function fakeError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

// ---------------------------------------------------------------------------
// DSH data fixture (real adapter over a temp home)
// ---------------------------------------------------------------------------

export async function makeDshFixture(prefix = 'dsh-hub-test-', options = {}) {
  const home = await mkdtemp(join(tmpdir(), prefix));
  const sessionsRoot = join(home, 'sessions');
  await mkdir(sessionsRoot, { recursive: true });

  const workspaces = new Map();
  const liveAgents = new Map();
  const liveSessions = new Map();
  const attachLog = [];

  class FakeWorkspace {
    constructor(id, workspacePath, title) {
      this.id = id;
      this.path = workspacePath;
      this.title = title;
      this.sessionIds = [];
    }

    async attachSession(sessionId) {
      if (!this.sessionIds.includes(sessionId)) this.sessionIds.push(sessionId);
      attachLog.push({ workspaceId: this.id, sessionId });
    }

    async detachSession(sessionId) {
      this.sessionIds = this.sessionIds.filter((id) => id !== sessionId);
    }
  }

  const registry = {
    get(id) {
      return workspaces.get(id);
    },
    list() {
      return [...workspaces.values()];
    },
  };
  const persistence = {
    root: sessionsRoot,
    locate({ id, cwd }) {
      return {
        kind: 'jsonl',
        path: join(sessionsRoot, projectKey(cwd), encodeSegment(id), 'session.v4.jsonl.zstd'),
      };
    },
  };
  const agents = { get(id) { return liveAgents.get(id); } };
  const sessions = { get(id) { return liveSessions.get(id); } };

  const adapter = new DshDataAdapter({
    workspaceRegistry: registry,
    sessionPersistence: persistence,
    agents,
    sessions,
    logger: silentLogger,
    dshHome: home,
    ...(options.projectionCache !== undefined
      ? {
          // Accept an object or a getter, mirroring the host wiring.
          projectionCache: options.projectionCache,
          projectionPrimeWaitMs: options.projectionPrimeWaitMs ?? 400,
        }
      : {}),
  });

  async function addWorkspace({ id = `ws-${workspaces.size + 1}`, title, path } = {}) {
    await mkdir(path, { recursive: true });
    const canonical = await realpath(path);
    const workspace = new FakeWorkspace(id, canonical, title ?? id);
    workspaces.set(id, workspace);
    return workspace;
  }

  async function writeWorkspaceFile(workspace, relPath, content) {
    const target = join(workspace.path, ...relPath.split('/'));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }

  async function removeWorkspaceFile(workspace, relPath) {
    await rm(join(workspace.path, ...relPath.split('/')), { force: true });
  }

  function sessionPath(id, cwd) {
    return join(sessionsRoot, projectKey(cwd), encodeSegment(id), 'session.v4.jsonl.zstd');
  }

  /** Build a valid v4 log text with a prompt/title event sequence. */
  function sessionText({ id, cwd, prompt = 'hello', title = null, createdAt = 1_700_000_000_000, events = null, isSeeded = false, parentSession = undefined }) {
    let list = events;
    if (!Array.isArray(list)) {
      list = [];
      let seq = 0;
      let time = createdAt;
      list.push({ type: 'turn/start', seq: seq++, time: time++, data: { turn: 1 } });
      list.push({
        type: 'user/message',
        seq: seq++,
        time: time++,
        data: {
          id: 'm1',
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: prompt }],
        },
        surfaceOp: 'append',
      });
      if (title !== null) {
        list.push({
          type: 'session/title',
          seq: seq++,
          time: time++,
          data: { title, messageSeqs: [1], source: { kind: 'user' } },
        });
      }
      list.push({ type: 'turn/end', seq: seq++, time: time++, data: { turn: 1, reason: { kind: 'completed' } } });
    }
    const header = {
      type: 'session',
      version: 4,
      id,
      createdAt,
      cwd,
      isSeeded,
      delegationDepth: 0,
      ...(parentSession === undefined ? {} : { parentSession }),
    };
    const text = `${JSON.stringify(header)}\n${list.map((event) => JSON.stringify(event)).join('\n')}${list.length ? '\n' : ''}`;
    return text;
  }

  /** Write a compressed session artifact and account it under the workspace. */
  async function addSession(
    workspace,
    {
      id = `session-${randomUUID()}`,
      prompt = 'hello',
      title = null,
      events = null,
      live = false,
      cwd = workspace.path,
      createdAt = 1_700_000_000_000,
      isSeeded = false,
      parentSession = undefined,
    } = {},
  ) {
    const text = sessionText({ id, cwd, prompt, title, events, createdAt, isSeeded, parentSession });
    const file = sessionPath(id, cwd);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, encodeSessionLog(text));
    if (!workspace.sessionIds.includes(id)) workspace.sessionIds.push(id);
    if (live) {
      liveAgents.set(id, { id, status: 'idle' });
      liveSessions.set(id, { id });
    }
    return { id, path: file, text };
  }

  /** Overwrite the artifact with arbitrary (e.g. header-only) log text. */
  async function writeSessionText(workspace, id, text, { cwd = workspace.path } = {}) {
    const file = sessionPath(id, cwd);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, encodeSessionLog(text));
    return file;
  }

  /** Remove a session locally (artifact + workspace reference) — a user delete. */
  async function removeSession(workspace, id, { cwd = workspace.path } = {}) {
    const file = sessionPath(id, cwd);
    await rm(dirname(file), { recursive: true, force: true });
    workspace.sessionIds = workspace.sessionIds.filter((entry) => entry !== id);
  }

  async function readSessionText(id, cwd) {
    const file = sessionPath(id, cwd);
    const raw = await readFile(file);
    const { sessionForSync } = await import('../../lib/dsh-data.js');
    return sessionForSync(raw).text;
  }

  async function dispose() {
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 });
  }

  // Content-addressed attachment objects: <home>/attachments/v1/objects/<2>/<sha>.
  function attachmentPath(sha) {
    return join(home, 'attachments', 'v1', 'objects', sha.slice(0, 2), sha);
  }

  async function putAttachment(sha, data) {
    const file = attachmentPath(sha);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, data);
    return file;
  }

  async function readAttachment(sha) {
    return readFile(attachmentPath(sha));
  }

  async function attachmentExists(sha) {
    try {
      await readFile(attachmentPath(sha));
      return true;
    } catch {
      return false;
    }
  }

  async function removeAttachment(sha) {
    await rm(attachmentPath(sha), { force: true });
  }

  return {
    home,
    sessionsRoot,
    registry,
    persistence,
    agents,
    sessions,
    adapter,
    workspaces,
    liveAgents,
    liveSessions,
    attachLog,
    addWorkspace,
    addSession,
    sessionText,
    writeSessionText,
    writeWorkspaceFile,
    removeWorkspaceFile,
    removeSession,
    readSessionText,
    sessionPath,
    attachmentPath,
    putAttachment,
    readAttachment,
    attachmentExists,
    removeAttachment,
    dispose,
  };
}

// ---------------------------------------------------------------------------
// In-memory hub + fake transport
// ---------------------------------------------------------------------------

/**
 * In-memory SSH hub implementing the helper contract used by the engine:
 * catalog (all versions), client manifests, object store, retention
 * suggestions (>=2 clients, no client holds the id/path), explicit cleanup.
 */
export class FakeHub {
  constructor() {
    this.channels = new Map();
    /** Ordered log of transport operations (test/state/upload/fetch/cleanup). */
    this.ops = [];
    /** op name -> Error or factory; consumed by the next matching operation. */
    this.failures = new Map();
    this.uploads = [];
    this.cleanups = [];
  }

  channel(name = 'default') {
    if (!this.channels.has(name)) {
      this.channels.set(name, {
        catalog: { sessions: {}, files: {}, attachments: {} },
        clients: {},
        objects: new Map(),
      });
    }
    return this.channels.get(name);
  }

  failNext(op, error) {
    this.failures.set(op, error);
  }

  async begin(op) {
    this.ops.push(op);
    const failure = this.failures.get(op);
    if (failure !== undefined) {
      this.failures.delete(op);
      throw typeof failure === 'function' ? failure() : failure;
    }
  }

  suggestionsFor(channelName, channel) {
    const clients = Object.values(channel.clients);
    const ready = clients.length >= 2;
    const sessions = [];
    const files = [];
    if (!ready) return { ready, sessions, files };
    const clientHas = (kind, key) => clients.some((manifest) => manifest?.[kind] && manifest[kind][key]);
    for (const id of Object.keys(channel.catalog.sessions).sort()) {
      if (clientHas('sessions', id)) continue;
      const versions = channel.catalog.sessions[id];
      const ordered = Object.entries(versions).sort(
        (left, right) =>
          String(left[1].addedAt).localeCompare(String(right[1].addedAt)) || left[0].localeCompare(right[0]),
      );
      const latest = ordered[ordered.length - 1];
      const entry = {
        id,
        size: latest ? latest[1].size : 0,
        versions: ordered.map(([sha, version]) => ({ sha256: sha, size: version.size, addedAt: version.addedAt })),
        clients: [],
      };
      const title = ordered
        .map(([, version]) => version.title)
        .filter((value) => typeof value === 'string' && value !== '')
        .pop();
      if (title !== undefined) entry.title = title;
      sessions.push(entry);
    }
    for (const path of Object.keys(channel.catalog.files).sort()) {
      if (clientHas('files', path)) continue;
      const versions = channel.catalog.files[path];
      const ordered = Object.entries(versions).sort(
        (left, right) =>
          String(left[1].addedAt).localeCompare(String(right[1].addedAt)) || left[0].localeCompare(right[0]),
      );
      const latest = ordered[ordered.length - 1];
      files.push({
        path,
        size: latest ? latest[1].size : 0,
        versions: ordered.map(([sha, version]) => ({ sha256: sha, size: version.size, addedAt: version.addedAt })),
        clients: [],
      });
    }
    return { ready, sessions, files };
  }

  stateFor(channelName) {
    const channel = this.channel(channelName);
    const sessions = channel.catalog.sessions;
    const files = channel.catalog.files;
    const attachments = channel.catalog.attachments ?? {};
    const referenced = new Set();
    let sessionVersions = 0;
    let fileVersions = 0;
    for (const versions of Object.values(sessions)) {
      for (const sha of Object.keys(versions)) {
        sessionVersions += 1;
        referenced.add(`sessions/${sha}`);
      }
    }
    for (const versions of Object.values(files)) {
      for (const sha of Object.keys(versions)) {
        fileVersions += 1;
        referenced.add(`files/${sha}`);
      }
    }
    let attachmentBytes = 0;
    for (const sha of Object.keys(attachments)) {
      referenced.add(`attachments/${sha}`);
      const entry = attachments[sha];
      if (entry && Number.isSafeInteger(entry.size)) attachmentBytes += entry.size;
    }
    let objects = 0;
    let bytes = 0;
    for (const key of referenced) {
      const data = channel.objects.get(key);
      if (data === undefined) continue;
      objects += 1;
      bytes += data.length;
    }
    return {
      schema: 'dsh-lan-sync/state@1',
      helperVersion: HELPER_VERSION,
      channel: channelName,
      serverTime: new Date().toISOString(),
      clients: structuredClone(channel.clients),
      catalog: structuredClone({ sessions, files, attachments }),
      suggestions: structuredClone(this.suggestionsFor(channelName, channel)),
      stats: {
        clients: Object.keys(channel.clients).length,
        sessions: Object.keys(sessions).length,
        files: Object.keys(files).length,
        attachments: Object.keys(attachments).length,
        attachmentBytes,
        sessionVersions,
        fileVersions,
        objects,
        bytes,
      },
    };
  }

  uploadFor(channelName, manifest, objects) {
    const channel = this.channel(channelName);
    if (!manifest || typeof manifest !== 'object') throw fakeError('invalid-argument', 'manifest missing');
    if (manifest.schema !== CLIENT_SCHEMA) throw fakeError('invalid-argument', `bad manifest schema ${manifest.schema}`);
    if (manifest.channel !== channelName) throw fakeError('invalid-argument', 'manifest channel mismatch');
    if (typeof manifest.clientId !== 'string' || manifest.clientId === '') {
      throw fakeError('invalid-argument', 'manifest clientId missing');
    }
    const referenced = new Set();
    const objectMap = new Map();
    for (const object of objects ?? []) {
      if (!object || !['sessions', 'files', 'attachments'].includes(object.kind)) {
        throw fakeError('invalid-argument', 'bad object kind');
      }
      const data = Buffer.isBuffer(object.data) ? object.data : Buffer.from(object.data ?? []);
      if (sha256(data) !== object.sha256) throw fakeError('invalid-argument', `object hash mismatch for ${object.kind}`);
      const objectKey = `${object.kind}/${object.sha256}`;
      if (objectMap.has(objectKey)) throw fakeError('invalid-argument', `upload objects contain duplicate ${objectKey}`);
      objectMap.set(objectKey, data);
    }
    // Manifest attachments are optional (old manifests lack the field); when
    // present every entry requires verified bytes in the store or the tar.
    const manifestAttachments = manifest.attachments === undefined ? {} : manifest.attachments;
    if (manifestAttachments === null || typeof manifestAttachments !== 'object' || Array.isArray(manifestAttachments)) {
      throw fakeError('invalid-argument', 'manifest attachments must be an object');
    }
    for (const [sha, entry] of Object.entries(manifestAttachments)) {
      if (!/^[a-f0-9]{64}$/.test(sha) || !entry || !Number.isSafeInteger(entry.size) || entry.size < 0) {
        throw fakeError('invalid-argument', `bad manifest attachment entry ${sha}`);
      }
      referenced.add(`attachments/${sha}`);
      const data = channel.objects.get(`attachments/${sha}`) ?? objectMap.get(`attachments/${sha}`);
      if (data === undefined) throw fakeError('helper-failed', `manifest attachment ${sha} has no object`);
      if (data.length !== entry.size) throw fakeError('helper-failed', `manifest attachment ${sha} size mismatch`);
    }
    for (const [id, entry] of Object.entries(manifest.sessions ?? {})) {
      referenced.add(`sessions/${entry.sha256}`);
      const data = channel.objects.get(`sessions/${entry.sha256}`) ?? objectMap.get(`sessions/${entry.sha256}`);
      if (data === undefined) throw fakeError('helper-failed', `manifest session ${id} has no object`);
      if (data.length !== entry.size) throw fakeError('helper-failed', `manifest session ${id} size mismatch`);
    }
    for (const [path, entry] of Object.entries(manifest.files ?? {})) {
      referenced.add(`files/${entry.sha256}`);
      const data = channel.objects.get(`files/${entry.sha256}`) ?? objectMap.get(`files/${entry.sha256}`);
      if (data === undefined) throw fakeError('helper-failed', `manifest file ${path} has no object`);
      if (data.length !== entry.size) throw fakeError('helper-failed', `manifest file ${path} size mismatch`);
    }
    for (const key of objectMap.keys()) {
      if (!referenced.has(key)) throw fakeError('invalid-argument', `unreferenced object ${key}`);
    }
    for (const [key, data] of objectMap) channel.objects.set(key, data);
    for (const [id, entry] of Object.entries(manifest.sessions ?? {})) {
      channel.catalog.sessions[id] ??= {};
      if (channel.catalog.sessions[id][entry.sha256] === undefined) {
        channel.catalog.sessions[id][entry.sha256] = {
          size: entry.size,
          addedAt: manifest.updatedAt ?? new Date().toISOString(),
          ...(typeof entry.title === 'string' && entry.title !== '' ? { title: entry.title } : {}),
        };
      }
    }
    for (const [path, entry] of Object.entries(manifest.files ?? {})) {
      channel.catalog.files[path] ??= {};
      if (channel.catalog.files[path][entry.sha256] === undefined) {
        channel.catalog.files[path][entry.sha256] = {
          size: entry.size,
          addedAt: manifest.updatedAt ?? new Date().toISOString(),
        };
      }
    }
    for (const [sha, entry] of Object.entries(manifestAttachments)) {
      channel.catalog.attachments ??= {};
      if (channel.catalog.attachments[sha] === undefined) {
        channel.catalog.attachments[sha] = {
          size: entry.size,
          addedAt: manifest.updatedAt ?? new Date().toISOString(),
        };
      }
    }
    channel.clients[manifest.clientId] = structuredClone(manifest);
    this.uploads.push({ clientId: manifest.clientId, manifest: structuredClone(manifest), objects: [...objectMap.keys()] });
    return this.stateFor(channelName);
  }

  fetchFor(channelName, refs) {
    const channel = this.channel(channelName);
    const out = new Map();
    for (const ref of refs) {
      if (typeof ref !== 'string' || !/^(sessions|files|attachments)\/[a-f0-9]{64}$/.test(ref)) {
        throw fakeError('invalid-argument', `bad ref ${String(ref)}`);
      }
      const data = channel.objects.get(ref);
      if (data === undefined) throw fakeError('helper-failed', `missing object ${ref}`);
      out.set(ref, Buffer.from(data));
    }
    return out;
  }

  cleanupFor(channelName) {
    const channel = this.channel(channelName);
    const suggestions = this.suggestionsFor(channelName, channel);
    if (!suggestions.ready) throw fakeError('helper-failed', 'cleanup requires at least two registered clients');
    const removedSessions = suggestions.sessions.map((entry) => entry.id);
    const removedFiles = suggestions.files.map((entry) => entry.path);
    for (const id of removedSessions) delete channel.catalog.sessions[id];
    for (const path of removedFiles) delete channel.catalog.files[path];
    const referenced = new Set();
    for (const versions of Object.values(channel.catalog.sessions)) {
      for (const sha of Object.keys(versions)) referenced.add(`sessions/${sha}`);
    }
    for (const versions of Object.values(channel.catalog.files)) {
      for (const sha of Object.keys(versions)) referenced.add(`files/${sha}`);
    }
    // Attachments are retained conservatively: never suggested, never removed
    // from the catalog, and their objects are never deleted.
    for (const sha of Object.keys(channel.catalog.attachments ?? {})) referenced.add(`attachments/${sha}`);
    let objects = 0;
    let bytes = 0;
    for (const [key, data] of [...channel.objects.entries()]) {
      if (key.startsWith('attachments/')) continue;
      if (referenced.has(key)) continue;
      channel.objects.delete(key);
      objects += 1;
      bytes += data.length;
    }
    this.cleanups.push({ channel: channelName, removedSessions, removedFiles, objects, bytes });
    return {
      cleanup: { sessions: removedSessions, files: removedFiles, objects, bytes },
      state: this.stateFor(channelName),
    };
  }
}

/** Fake transport implementing the DESIGN transport API over a FakeHub. */
export class FakeTransport {
  constructor(hub, options = {}) {
    this.hub = hub;
    this.options = options;
    this.channel = options.channel ?? 'default';
    this.target = options.target ?? 'fake';
  }

  async test() {
    await this.hub.begin('test');
    const state = this.hub.stateFor(this.channel);
    return {
      ok: true,
      hostname: 'fake-hub',
      python: '3.13.0',
      helperVersion: HELPER_VERSION,
      state,
    };
  }

  async state() {
    await this.hub.begin('state');
    return this.hub.stateFor(this.channel);
  }

  async upload({ manifest, objects }) {
    await this.hub.begin('upload');
    return this.hub.uploadFor(this.channel, manifest, objects);
  }

  async fetch(refs) {
    await this.hub.begin('fetch');
    return this.hub.fetchFor(this.channel, refs);
  }

  async cleanup() {
    await this.hub.begin('cleanup');
    return this.hub.cleanupFor(this.channel);
  }
}

export function makeFakeTransportFactory(hub) {
  return (options) => new FakeTransport(hub, options);
}

// ---------------------------------------------------------------------------
// Fake DSH projection cache + session-controller list (for priming tests)
// ---------------------------------------------------------------------------

/**
 * In-memory stand-in for DSH's `sessionProjectionCache` service. It models the
 * parts the adapter relies on:
 *  - `coldSnapshot(meta, inheritedEventCount, events)` folds a minimal
 *    projection set synchronously (title from the last `session/title` event,
 *    `sessionListMetadata.blank`), and writes the record asynchronously
 *    (microtask) like the real fire-and-forget write-back;
 *  - `cachedSnapshot(meta, keys)` serves a record only when the lifecycle
 *    identity matches (`formatVersion`, `createdAt`, `cwd`, `isSeeded`);
 *  - `table.get/delete` for record checks and deleteSession cleanup.
 * Calls are recorded so tests can assert the exact identity/events passed.
 */
export class FakeProjectionCache {
  constructor({ asyncWrites = true } = {}) {
    this.records = new Map();
    this.calls = [];
    this.asyncWrites = asyncWrites;
    this.failNext = 0;
    this.table = {
      get: (id) => this.records.get(id),
      delete: async (id) => {
        this.records.delete(id);
        return true;
      },
      put: async (id, record) => {
        this.records.set(id, record);
        return true;
      },
    };
  }

  coldSnapshot(meta, inheritedEventCount, events) {
    this.calls.push({
      header: structuredClone(meta),
      inheritedEventCount,
      events: structuredClone(events),
    });
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new Error('projection restore failed (fake)');
    }
    const titleEvent = [...events].reverse().find((event) => event?.type === 'session/title' && typeof event.data?.title === 'string');
    const record = {
      header: structuredClone(meta),
      inheritedEventCount,
      inheritedMarker: events.findIndex((event) => event?.type === 'session/end-seed' && event.data?.inherited === true),
      title: titleEvent === undefined ? null : titleEvent.data.title,
      blank: !events.some((event) => event?.type === 'user/message'),
      asOfSeq: events.length - 1,
    };
    const write = () => {
      this.records.set(meta.id, record);
    };
    if (this.asyncWrites) Promise.resolve().then(write);
    else write();
    return { title: record.title };
  }

  cachedSnapshot(meta, keys) {
    const record = this.records.get(meta.id);
    if (record === undefined) return undefined;
    const stored = record.header;
    if (
      stored.version !== meta.version ||
      stored.createdAt !== meta.createdAt ||
      stored.cwd !== meta.cwd ||
      stored.isSeeded !== meta.isSeeded
    ) {
      return undefined;
    }
    const values = {};
    if (keys === undefined || keys.includes('title')) values.title = record.title;
    if (keys === undefined || keys.includes('sessionListMetadata')) {
      values.sessionListMetadata = { blank: record.blank, lastPromptAt: null };
    }
    if (Object.keys(values).length === 0) return undefined;
    return { asOfSeq: record.asOfSeq, values };
  }
}

/**
 * Fake `sessionController.list()` service: returns list summaries for every
 * session with a cached projection record, in the shape DSH's cold summary
 * uses (`projections: {kind:'cached', asOfSeq, values}`), so the host can emit
 * `api-session/added`.
 */
export function makeFakeSessionController(cache) {
  return {
    async list() {
      const items = [];
      for (const record of cache.records.values()) {
        const header = record.header;
        items.push({
          sessionId: header.id,
          updatedAt: header.createdAt,
          agentAvailable: false,
          formatStatus: 'current',
          running: false,
          blank: record.blank,
          ...(header.parentSession === undefined ? {} : { parentSessionId: header.parentSession }),
          ...(header.origin === undefined ? {} : { origin: header.origin }),
          ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
          projections: {
            kind: 'cached',
            asOfSeq: record.asOfSeq,
            values: { title: record.title, sessionListMetadata: { blank: record.blank, lastPromptAt: null } },
          },
        });
      }
      return { items };
    },
  };
}
