import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';

import {
  DshDataAdapter,
  DshDataError,
  DEFAULT_EXCLUDES,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_FILES,
  encodeSegment,
  projectKey,
  decodeSessionLog,
  encodeSessionLog,
  sessionForSync,
  sessionWithLocation,
  hashSessionText
} from '../lib/dsh-data.js';

// ---------------------------------------------------------------------------
// Test helpers / fakes
// ---------------------------------------------------------------------------

const ZSTD_OPTS = { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } };
const silentLogger = { warn() {}, info() {}, debug() {}, error() {} };

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

function sessionHeader({ id, cwd, createdAt = 1700000000000 } = {}) {
  return {
    type: 'session',
    version: 4,
    id,
    createdAt,
    ...(cwd === undefined ? {} : { cwd }),
    isSeeded: false,
    delegationDepth: 0
  };
}

/** Build a DSH-shaped JSONL session text. Events may be pre-serialized strings. */
function sessionText({ id, cwd, events = [], createdAt } = {}) {
  const lines = [JSON.stringify(sessionHeader({ id, cwd, createdAt }))];
  for (const event of events) lines.push(typeof event === 'string' ? event : JSON.stringify(event));
  return `${lines.join('\n')}\n`;
}

function firstLine(text) {
  return text.slice(0, text.indexOf('\n'));
}

function restAfterHeader(text) {
  return text.slice(text.indexOf('\n') + 1);
}

async function makeTemp(t, prefix = 'dsh-lan-sync-data-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

async function trySymlink(target, linkPath, type) {
  try {
    await symlink(target, linkPath, type);
    return true;
  } catch {
    return false;
  }
}

async function listRelativeFiles(root) {
  const out = [];
  async function walk(dir, prefix) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(join(dir, entry.name), rel);
      else out.push(rel);
    }
  }
  try {
    await walk(root, '');
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  return out.sort();
}

function expectCode(code) {
  return (error) => {
    assert.ok(error instanceof DshDataError, `expected DshDataError, got ${error}`);
    assert.equal(error.code, code);
    return true;
  };
}

class FakeAgents {
  constructor() {
    this.live = new Set();
  }
  markLive(id) {
    this.live.add(id);
  }
  unmarkLive(id) {
    this.live.delete(id);
  }
  get(id) {
    return this.live.has(id) ? { id } : undefined;
  }
}

class FakeWorkspace {
  constructor({ id, title = id, path, sessionIds = [], failAttach = false }) {
    this.id = id;
    this.title = title;
    this.path = path;
    this._sessionIds = [...sessionIds];
    this.failAttach = failAttach;
    this.attachCalls = [];
  }
  get sessionIds() {
    return [...this._sessionIds];
  }
  async attachSession(sessionId) {
    this.attachCalls.push(sessionId);
    if (this.failAttach) throw new Error(`attach failed for ${sessionId}`);
    if (!this._sessionIds.includes(sessionId)) this._sessionIds = [sessionId, ...this._sessionIds];
  }
}

class FakeRegistry {
  constructor(workspaces = []) {
    this.workspaces = workspaces;
  }
  list() {
    return [...this.workspaces];
  }
  get(id) {
    return this.workspaces.find((workspace) => workspace.id === id);
  }
}

/** In-temp-root fake of the JSONL persistence `locate()` / `.root` surface. */
class FakePersistence {
  constructor(root, { compression = 'zstd', useLocate = true } = {}) {
    this.root = root;
    this.compression = compression;
    this.useLocate = useLocate;
    this.overrides = new Map();
    this.locateCalls = [];
  }
  artifactPath(id, cwd, compression = this.compression) {
    const suffix = compression === 'none' ? 'jsonl' : 'jsonl.zstd';
    return join(this.root, projectKey(cwd), encodeSegment(id), `session.v4.${suffix}`);
  }
  locate(meta) {
    this.locateCalls.push(meta);
    if (!this.useLocate) throw new Error('locate is disabled in this fake');
    if (this.overrides.has(meta.id)) return { kind: 'jsonl', path: this.overrides.get(meta.id) };
    return { kind: 'jsonl', path: this.artifactPath(meta.id, meta.cwd) };
  }
  pathFor(id, cwd, compression = this.compression) {
    return this.artifactPath(id, cwd, compression);
  }
  override(id, absolutePath) {
    this.overrides.set(id, absolutePath);
  }
  async write(id, cwd, bytes, compression = this.compression) {
    const target = this.pathFor(id, cwd, compression);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes);
    return target;
  }
}

/**
 * Common fixture: a temp workspace dir + temp sessions root + fake registry,
 * persistence, agents and live-session store.
 */
async function setup(t, { sessionIds = [], failAttach = false, maxFileBytes, compression = 'zstd' } = {}) {
  const base = await makeTemp(t);
  const wsDir = join(base, 'workspace');
  const sessionsRoot = join(base, 'sessions');
  await mkdir(wsDir, { recursive: true });
  await mkdir(sessionsRoot, { recursive: true });
  const workspace = new FakeWorkspace({
    id: 'ws-1',
    title: 'Test Workspace',
    path: wsDir,
    sessionIds,
    failAttach
  });
  const persistence = new FakePersistence(sessionsRoot, { compression });
  const registry = new FakeRegistry([workspace]);
  const agents = new FakeAgents();
  const liveSessions = new FakeAgents();
  const adapter = new DshDataAdapter({
    workspaceRegistry: registry,
    sessionPersistence: persistence,
    agents,
    sessions: liveSessions,
    logger: silentLogger,
    dshHome: join(base, 'dsh-home'),
    maxFileBytes
  });
  return { base, wsDir, sessionsRoot, workspace, persistence, registry, agents, liveSessions, adapter };
}

// ---------------------------------------------------------------------------
// Pure helpers: DSH path algorithm
// ---------------------------------------------------------------------------

test('encodeSegment matches the installed DSH JSONL path algorithm', () => {
  assert.equal(encodeSegment('session-abc_123'), 'session-abc_123');
  assert.equal(encodeSegment('a.b'), 'a.b');
  assert.equal(encodeSegment('.hidden'), '.hidden');
  assert.equal(encodeSegment('.'), '~002E');
  assert.equal(encodeSegment('..'), '~002E~002E');
  assert.equal(encodeSegment('~'), '~007E');
  assert.equal(encodeSegment('a/b'), 'a~002Fb');
  assert.equal(encodeSegment('a\\b'), 'a~005Cb');
  assert.equal(encodeSegment('a b'), 'a~0020b');
  assert.equal(encodeSegment('~/x'), '~007E~002Fx');
  // Lone surrogates and astral code points are escaped per UTF-16 code unit.
  assert.equal(encodeSegment('\uD83D\uDE00'), '~D83D~DE00');
  assert.throws(() => encodeSegment(''), /empty path segment/);
  assert.throws(() => encodeSegment(42), TypeError);
});

test('projectKey matches the installed DSH JSONL project directory algorithm', () => {
  assert.equal(projectKey('C:\\Users\\me\\proj'), '--C-Users-me-proj--');
  assert.equal(projectKey('/home/me/proj'), '--home-me-proj--');
  assert.equal(projectKey('/'), '--root--');
  assert.equal(projectKey('C:\\'), '--C---');
  assert.equal(projectKey('C:\\a b'), '--C-a~0020b--');
  assert.equal(projectKey('C:\\a//b'), '--C-a-b--');
  assert.equal(projectKey('---abc'), '--abc--');
  assert.equal(projectKey('~/x'), '--~007E-x--');
  const long = projectKey(`/${'a'.repeat(300)}`);
  assert.equal(long, `--${'a'.repeat(251)}--`);
  assert.equal(long.length, 255);
  assert.throws(() => projectKey(''), /empty project path/);
  assert.throws(() => projectKey(42), TypeError);
});

test('DEFAULT_EXCLUDES and default limits are exported', () => {
  assert.deepEqual([...DEFAULT_EXCLUDES], ['.git', 'node_modules', '.DS_Store', 'Thumbs.db', '.dsh-lan-sync', '.tmp-work']);
  assert.equal(DEFAULT_MAX_FILE_BYTES, 10 * 1024 * 1024);
  assert.equal(DEFAULT_MAX_FILES, 5000);
  assert.ok(Object.isFrozen(DEFAULT_EXCLUDES));
});

// ---------------------------------------------------------------------------
// Session codec and normalization
// ---------------------------------------------------------------------------

test('encodeSessionLog/decodeSessionLog round trip in DSH zstd frame layout', () => {
  const header = JSON.stringify(sessionHeader({ id: 'session-codec', cwd: '/tmp/ws' }));
  const events = ['{"type":"user/message","data":{"text":"hi"}}', '{ "type" : "assistant/message", "data" : {} }'];
  const text = `${header}\n${events.join('\n')}\n`;

  const encoded = encodeSessionLog(text);
  // zstd magic, checksummed frames.
  assert.deepEqual([...encoded.subarray(0, 4)], [0x28, 0xb5, 0x2f, 0xfd]);
  assert.equal(decodeSessionLog(encoded), text);
  assert.equal(decodeSessionLog(Buffer.from(text, 'utf8')), text);

  // DSH's reader requires the first frame to contain only the header line.
  const expectedHeaderFrame = zstdCompressSync(Buffer.from(`${header}\n`, 'utf8'), ZSTD_OPTS);
  assert.ok(encoded.subarray(0, expectedHeaderFrame.length).equals(expectedHeaderFrame));
  assert.equal(zstdDecompressSync(encoded.subarray(expectedHeaderFrame.length)).toString('utf8'), `${events.join('\n')}\n`);

  // Header-only logs consist of a single header frame.
  const headerOnly = decodeSessionLog(encodeSessionLog(`${header}\n`));
  assert.equal(headerOnly, `${header}\n`);
  assert.ok(encodeSessionLog(`${header}\n`).equals(expectedHeaderFrame));

  // Plaintext input is not zstd-compressed by decode.
  assert.equal(decodeSessionLog(Buffer.from('{"a":1}\n', 'utf8')), '{"a":1}\n');
  assert.throws(() => encodeSessionLog(''), /empty/);
  assert.throws(() => encodeSessionLog('\n'), /header line/);
});

test('decodeSessionLog reads every concatenated zstd frame (Node 26.3 compatibility)', () => {
  const parts = [
    '{"type":"session","version":4,"id":"session-frames","createdAt":1}\n',
    '{"type":"session/end-seed","seq":0,"data":{}}\n',
    '{"type":"user/message","seq":1,"data":{"text":"hi"}}\n'
  ];
  const frames = parts.map((part) => zstdCompressSync(Buffer.from(part, 'utf8'), ZSTD_OPTS));
  const artifact = Buffer.concat(frames);
  assert.equal(decodeSessionLog(artifact), parts.join(''));
  // A truncated trailing frame must not silently yield a partial log.
  assert.throws(
    () => decodeSessionLog(Buffer.concat([frames[0], frames[1].subarray(0, 8)])),
    /Zstandard|Zstd|zstd|truncated/i
  );
});

test('sessionForSync: upload text drops cwd and keeps id; events stay byte-for-byte; hash ignores id and cwd', () => {
  const events = [
    '{"type":"user/message","data":{"text":"hello  world"}}',
    '{ "type" : "assistant/message",  "data" : { "n" : 1 } }',
    '{"type":"tool/result","data":{"raw":"a\\u00e9b"}}'
  ];
  const original = sessionText({ id: 'session-a', cwd: 'C:\\device-a\\ws', events });

  const result = sessionForSync(Buffer.from(original, 'utf8'));
  const uploadHeader = JSON.parse(firstLine(result.text));
  assert.equal(uploadHeader.id, 'session-a');
  assert.equal('cwd' in uploadHeader, false);
  assert.equal(restAfterHeader(result.text), restAfterHeader(original), 'event lines must be byte-for-byte unchanged');
  assert.ok(result.text.endsWith('\n'));
  assert.equal(result.size, Buffer.byteLength(result.text, 'utf8'));

  // Independent hash: header without id/cwd, re-stringified, then the exact remaining lines.
  const hashable = { ...sessionHeader({ id: 'ignored', cwd: 'ignored' }) };
  delete hashable.id;
  delete hashable.cwd;
  const expectedHashInput = `${JSON.stringify(hashable)}\n${restAfterHeader(original)}`;
  assert.equal(result.sha256, sha256(Buffer.from(expectedHashInput, 'utf8')));

  // Moving between devices (new id + new cwd) keeps the hash; upload text changes.
  const moved = sessionText({ id: 'session-b', cwd: '/other/device/ws', events });
  const movedResult = sessionForSync(Buffer.from(moved, 'utf8'));
  assert.equal(movedResult.sha256, result.sha256);
  assert.notEqual(movedResult.text, result.text);
  assert.equal(movedResult.size, result.size);

  // The hash is computed over the id-less header, so adding the upload id back does not change it.
  assert.equal(hashSessionText(result.text), result.sha256);
  assert.equal(hashSessionText(encodeSessionLog(original)), result.sha256);
  // sessionForSync accepts already-normalized raw JSONL text.
  const again = sessionForSync(result.text);
  assert.equal(again.sha256, result.sha256);
  assert.equal(again.text, result.text);
  assert.equal(again.size, result.size);

  // Header with cwd absent is already normalized apart from re-stringification.
  const noCwd = sessionForSync(Buffer.from(sessionText({ id: 'session-a', events }), 'utf8'));
  assert.equal(noCwd.sha256, result.sha256);
  assert.deepEqual(JSON.parse(firstLine(noCwd.text)), JSON.parse(firstLine(result.text)));
});

test('sessionWithLocation rewrites header id and cwd, preserves events, and keeps the sync hash', () => {
  const events = ['{"type":"user/message","data":{"text":"x"}}', '{ "type" : "assistant/message" }'];
  const original = sessionText({ id: 'session-source', cwd: '/old/ws', events });
  const normalized = sessionForSync(Buffer.from(original, 'utf8'));

  const located = sessionWithLocation(normalized.text, { id: 'session-target', cwd: 'C:\\new\\ws' });
  const header = JSON.parse(firstLine(located));
  assert.equal(header.id, 'session-target');
  assert.equal(header.cwd, 'C:\\new\\ws');
  assert.equal(header.version, 4);
  assert.equal(restAfterHeader(located), restAfterHeader(original));
  assert.equal(hashSessionText(located), normalized.sha256);

  // Works directly on a full (not yet normalized) log too, replacing id/cwd.
  const replaced = sessionWithLocation(original, { id: 'session-other', cwd: '/replaced' });
  const replacedHeader = JSON.parse(firstLine(replaced));
  assert.equal(replacedHeader.id, 'session-other');
  assert.equal(replacedHeader.cwd, '/replaced');
  assert.equal(hashSessionText(replaced), normalized.sha256);

  assert.throws(() => sessionWithLocation(normalized.text, { id: '', cwd: '/x' }), TypeError);
  assert.throws(() => sessionWithLocation(normalized.text, { id: 'x', cwd: '' }), TypeError);
});

test('session parsers reject malformed logs', () => {
  const malformed = [
    '',
    '{not json}\n',
    '[]\n',
    '"string"\n',
    '{"id":"x"}\n',
    '{"createdAt":1}\n',
    '{"id":"","createdAt":1}\n',
    '{"id":"x","createdAt":"1"}\n',
    '{"id":"x","createdAt":1}\nnot-json\n',
    '{"id":"x","createdAt":1}\n[]\n',
    '{"id":"x","createdAt":1}\n\n{"type":"x"}\n',
    '{"id":"x","createdAt":1}\n \n'
  ];
  for (const text of malformed) {
    assert.throws(() => sessionForSync(Buffer.from(text, 'utf8')), Error, `expected malformed: ${JSON.stringify(text)}`);
    assert.throws(() => hashSessionText(text), Error);
  }
  const valid = sessionForSync('{"id":"x","createdAt":1}\n');
  assert.equal(valid.text, '{"id":"x","createdAt":1}\n');
  assert.equal(valid.sha256, sha256('{"createdAt":1}\n'));
});

// ---------------------------------------------------------------------------
// Workspace listing
// ---------------------------------------------------------------------------

test('listWorkspaces returns registry order, fields and session counts', async (t) => {
  const base = await makeTemp(t);
  const dirA = join(base, 'a');
  const dirB = join(base, 'b');
  await mkdir(dirA);
  await mkdir(dirB);
  const wsA = new FakeWorkspace({ id: 'ws-a', title: 'Alpha', path: dirA, sessionIds: ['s1', 's2'] });
  const wsB = new FakeWorkspace({ id: 'ws-b', title: 'Beta', path: dirB });
  // Registry order is authoritative (not sorted by id).
  const adapter = new DshDataAdapter({
    workspaceRegistry: new FakeRegistry([wsB, wsA]),
    sessionPersistence: new FakePersistence(join(base, 'sessions')),
    logger: silentLogger
  });
  assert.deepEqual(await adapter.listWorkspaces(), [
    { id: 'ws-b', title: 'Beta', path: dirB, sessionCount: 0 },
    { id: 'ws-a', title: 'Alpha', path: dirA, sessionCount: 2 }
  ]);
});

// ---------------------------------------------------------------------------
// scanWorkspace: files
// ---------------------------------------------------------------------------

test('scanWorkspace files: POSIX paths, raw hashes, excludes, size limit, symlinks', async (t) => {
  const { base, wsDir, workspace, adapter } = await setup(t, { maxFileBytes: 10 });
  const outside = join(base, 'outside');
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, 'secret.txt'), 'outside secret');

  const content = {
    'a.txt': Buffer.from('alpha'),
    'big.bin': Buffer.alloc(20, 7),
    'dir/b.txt': Buffer.from('beta'),
    'dir/deep/c.bin': Buffer.from([0, 1, 2, 255]),
    'keep/.env': Buffer.from('KEEP=1'),
    'sub/Thumbs.db': Buffer.from('excluded-by-name'),
    'sub/.DS_Store': Buffer.from('excluded-by-name'),
    '.DS_Store': Buffer.from('excluded-by-name'),
    '.git/config': Buffer.from('excluded-tree'),
    '.git/objects/deep/blob': Buffer.from('excluded-tree'),
    'node_modules/pkg/index.js': Buffer.from('excluded-tree'),
    'sub/node_modules/x.js': Buffer.from('excluded-tree'),
    '.dsh-lan-sync/state.json': Buffer.from('excluded-tree')
  };
  for (const [rel, data] of Object.entries(content)) {
    const absolute = join(wsDir, ...rel.split('/'));
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, data);
  }

  const dirLink = await trySymlink(outside, join(wsDir, 'linkdir'), process.platform === 'win32' ? 'junction' : 'dir');
  const fileLink = await trySymlink(join(wsDir, 'a.txt'), join(wsDir, 'alink.txt'), 'file');

  const result = await adapter.scanWorkspace('ws-1', { maxFileBytes: 10 });
  assert.deepEqual(result.files.map((file) => file.path), ['a.txt', 'dir/b.txt', 'dir/deep/c.bin', 'keep/.env']);
  for (const file of result.files) {
    assert.equal(file.sha256, sha256(content[file.path]));
    assert.equal(file.size, content[file.path].length);
    assert.equal(typeof file.mtimeMs, 'number');
    assert.ok(file.mtimeMs > 0);
    assert.ok(!file.path.includes('\\'), 'paths on the sync wire are POSIX relative paths');
  }
  assert.deepEqual(result.workspace, { id: 'ws-1', title: 'Test Workspace', path: wsDir });

  // Too-large and symlink entries are reported; nothing excluded is ever reported or returned.
  assert.ok(result.skipped.some((skip) => skip.kind === 'file' && skip.path === 'big.bin' && skip.reason === 'too-large'));
  if (dirLink) {
    assert.ok(
      result.skipped.some((skip) => skip.kind === 'file' && skip.path === 'linkdir' && skip.reason === 'not-regular-file')
    );
    assert.ok(!result.files.some((file) => file.path.startsWith('linkdir')));
  }
  if (fileLink) {
    assert.ok(
      result.skipped.some((skip) => skip.kind === 'file' && skip.path === 'alink.txt' && skip.reason === 'not-regular-file')
    );
    assert.ok(!result.files.some((file) => file.path === 'alink.txt'));
  }
  const excludedHits = result.skipped.filter((skip) => {
    if (skip.kind !== 'file' || !skip.path) return false;
    return skip.path.split('/').some((segment) => DEFAULT_EXCLUDES.includes(segment));
  });
  assert.deepEqual(excludedHits, []);
  assert.ok(!result.files.some((file) => file.path.includes('secret')));
  assert.deepEqual(workspace.sessionIds, []);
});

test('scanWorkspace files: maxFiles cap is deterministic and reported as max-files', async (t) => {
  const { wsDir, adapter } = await setup(t);
  // Create in non-sorted order; scan order must still be sorted.
  await writeFile(join(wsDir, 'c.txt'), 'c');
  await writeFile(join(wsDir, 'a.txt'), 'a');
  await writeFile(join(wsDir, 'b.txt'), 'b');

  const capped = await adapter.scanWorkspace('ws-1', { maxFiles: 2 });
  assert.deepEqual(capped.files.map((file) => file.path), ['a.txt', 'b.txt']);
  assert.deepEqual(capped.skipped, [{ kind: 'file', path: 'c.txt', reason: 'max-files' }]);

  const none = await adapter.scanWorkspace('ws-1', { maxFiles: 0 });
  assert.deepEqual(none.files, []);
  assert.deepEqual(none.skipped, [
    { kind: 'file', path: 'a.txt', reason: 'max-files' },
    { kind: 'file', path: 'b.txt', reason: 'max-files' },
    { kind: 'file', path: 'c.txt', reason: 'max-files' }
  ]);

  // Cap is applied after the too-large files (only included files count), but
  // once the cap is reached everything remaining is max-files.
  const withBig = await adapter.scanWorkspace('ws-1', { maxFiles: 1, maxFileBytes: 0 });
  assert.deepEqual(withBig.files, []);
  assert.deepEqual(withBig.skipped, [
    { kind: 'file', path: 'a.txt', reason: 'too-large' },
    { kind: 'file', path: 'b.txt', reason: 'too-large' },
    { kind: 'file', path: 'c.txt', reason: 'too-large' }
  ]);
});

test('scanWorkspace: syncFiles false returns no files and no file skips, sessions still scanned', async (t) => {
  const { wsDir, persistence, adapter } = await setup(t, { sessionIds: ['s1'], maxFileBytes: 1 });
  await writeFile(join(wsDir, 'a.txt'), 'a');
  await writeFile(join(wsDir, 'big.bin'), Buffer.alloc(20));
  const text = sessionText({ id: 's1', cwd: wsDir, events: [] });
  await persistence.write('s1', wsDir, encodeSessionLog(text));

  const result = await adapter.scanWorkspace('ws-1', { syncFiles: false });
  assert.deepEqual(result.files, []);
  assert.ok(!result.skipped.some((skip) => skip.kind === 'file'));
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0].id, 's1');
  assert.equal(result.sessions[0].sha256, sessionForSync(Buffer.from(text)).sha256);
});

test('scanWorkspace files: dangling symlinks are reported as not-regular-file', async (t) => {
  const { wsDir, adapter } = await setup(t);
  await writeFile(join(wsDir, 'ok.txt'), 'ok');
  // A dangling symlink is the portable "not a regular file" case.
  const dangling = await trySymlink(join(wsDir, 'does-not-exist'), join(wsDir, 'dangling'), 'file');
  const result = await adapter.scanWorkspace('ws-1');
  assert.deepEqual(result.files.map((file) => file.path), ['ok.txt']);
  if (dangling) {
    assert.deepEqual(result.skipped, [
      { kind: 'file', path: 'dangling', reason: 'not-regular-file' }
    ]);
  }
});

// ---------------------------------------------------------------------------
// scanWorkspace: sessions
// ---------------------------------------------------------------------------

test('scanWorkspace sessions: sessionIds order, zstd/plain decode, live flags, skips', async (t) => {
  const { wsDir, ws, persistence, agents, liveSessions, adapter } = await setup(t, {
    sessionIds: ['s-live-agent', 's-normal', 's-live-session', 's-plain', 's-missing', 's-malformed']
  });
  const events = [
    '{"type":"user/message","seq":0,"time":1700000000001,"data":{"text":"hello"}}',
    '{"type":"assistant/message","seq":1,"time":1700000000002,"data":{"x":1}}'
  ];

  const liveAgentText = sessionText({ id: 's-live-agent', cwd: wsDir, events: [events[0]] });
  await persistence.write('s-live-agent', wsDir, encodeSessionLog(liveAgentText));
  agents.markLive('s-live-agent');

  const normalText = sessionText({ id: 's-normal', cwd: wsDir, events });
  await persistence.write('s-normal', wsDir, encodeSessionLog(normalText));

  const liveSessionText = sessionText({ id: 's-live-session', cwd: wsDir, events: [] });
  await persistence.write('s-live-session', wsDir, encodeSessionLog(liveSessionText));
  liveSessions.markLive('s-live-session');

  const plainText = sessionText({ id: 's-plain', cwd: wsDir, events: [] });
  const plainPath = persistence.pathFor('s-plain', wsDir, 'none');
  await mkdir(dirname(plainPath), { recursive: true });
  await writeFile(plainPath, Buffer.from(plainText, 'utf8'));
  persistence.override('s-plain', plainPath);

  const malformedPath = persistence.pathFor('s-malformed', wsDir);
  await mkdir(dirname(malformedPath), { recursive: true });
  await writeFile(malformedPath, encodeSessionLog('{"id":"s-malformed","createdAt":1}\nnot-json\n'));

  const result = await adapter.scanWorkspace('ws-1');
  assert.deepEqual(result.sessions.map((session) => session.id), ['s-live-agent', 's-normal', 's-live-session', 's-plain']);
  const byId = new Map(result.sessions.map((session) => [session.id, session]));
  assert.equal(byId.get('s-live-agent').live, true);
  assert.equal(byId.get('s-normal').live, false);
  assert.equal(byId.get('s-live-session').live, true);
  assert.equal(byId.get('s-plain').live, false);
  for (const [id, text] of [
    ['s-live-agent', liveAgentText],
    ['s-normal', normalText],
    ['s-live-session', liveSessionText],
    ['s-plain', plainText]
  ]) {
    const expected = sessionForSync(Buffer.from(text, 'utf8'));
    assert.equal(byId.get(id).sha256, expected.sha256, `hash mismatch for ${id}`);
    assert.equal(byId.get(id).size, expected.size);
    assert.ok(byId.get(id).mtimeMs > 0);
  }
  assert.ok(result.skipped.some((skip) => skip.kind === 'session' && skip.id === 's-missing' && skip.reason === 'not-materialized'));
  assert.ok(
    result.skipped.some((skip) => skip.kind === 'session' && skip.id === 's-malformed' && skip.reason === 'malformed')
  );
  assert.ok(!result.skipped.some((skip) => skip.kind === 'session' && skip.reason === 'not-materialized' && skip.id !== 's-missing'));

  // readSession returns upload-normalized text/hash matching the scan.
  const read = await adapter.readSession('ws-1', 's-normal');
  const normalized = sessionForSync(Buffer.from(normalText, 'utf8'));
  assert.equal(read.text, normalized.text);
  assert.equal(read.sha256, normalized.sha256);
  assert.equal(read.size, normalized.size);
  // readSession does not care about live flags (reads are safe); it still
  // reads live sessions.
  const liveRead = await adapter.readSession('ws-1', 's-live-agent');
  assert.equal(liveRead.sha256, sessionForSync(Buffer.from(liveAgentText, 'utf8')).sha256);

  await assert.rejects(adapter.readSession('ws-1', 's-missing'), expectCode('not-found'));
  await assert.rejects(adapter.readSession('ws-1', 's-malformed'), expectCode('invalid-session'));
  await assert.rejects(adapter.readSession('ws-1', 'never-heard-of-it'), expectCode('not-found'));
});

test('scanWorkspace sessions: live but unmaterialized sessions are skipped as not-materialized', async (t) => {
  const { agents, adapter } = await setup(t, { sessionIds: ['s-live-new'] });
  agents.markLive('s-live-new');
  const result = await adapter.scanWorkspace('ws-1');
  assert.deepEqual(result.sessions, []);
  assert.deepEqual(result.skipped, [{ kind: 'session', id: 's-live-new', reason: 'not-materialized' }]);
});

test('scanWorkspace hash cache reuses unchanged stat but never hides changed bytes', async (t) => {
  const { wsDir, persistence, adapter } = await setup(t, { sessionIds: ['s-cache'] });
  const filePath = join(wsDir, 'note.txt');
  await writeFile(filePath, 'aaaa');

  const sessionOne = sessionText({
    id: 's-cache',
    cwd: wsDir,
    events: ['{"type":"a","seq":0,"time":1700000000001,"data":{}}']
  });
  await persistence.write('s-cache', wsDir, encodeSessionLog(sessionOne));

  const first = await adapter.scanWorkspace('ws-1');
  assert.equal(first.files[0].sha256, sha256('aaaa'));
  assert.equal(first.sessions[0].sha256, sessionForSync(Buffer.from(sessionOne, 'utf8')).sha256);

  // Unchanged scan reuses the cached hash and returns identical results.
  const second = await adapter.scanWorkspace('ws-1');
  assert.deepEqual(second.files, first.files);
  assert.deepEqual(second.sessions, first.sessions);

  // Modify a file; readFile is fresh immediately even before any rescan.
  await writeFile(filePath, 'bbbb');
  const freshRead = await adapter.readFile('ws-1', 'note.txt');
  assert.equal(freshRead.data.toString('utf8'), 'bbbb');
  assert.equal(freshRead.sha256, sha256('bbbb'));
  const third = await adapter.scanWorkspace('ws-1');
  assert.equal(third.files[0].sha256, sha256('bbbb'));
  assert.notEqual(third.files[0].sha256, first.files[0].sha256);

  // Future mtime + new same-size bytes: stat changes, scan must notice.
  const future = new Date(Date.now() + 5000);
  await writeFile(filePath, 'cccc');
  await utimes(filePath, future, future);
  const fourth = await adapter.scanWorkspace('ws-1');
  assert.equal(fourth.files[0].sha256, sha256('cccc'));

  // Session log changes are detected by scan and readSession reads fresh bytes.
  const sessionTwo = sessionText({
    id: 's-cache',
    cwd: '/different/device/ws',
    events: [
      '{"type":"a","seq":0,"time":1700000000001,"data":{}}',
      '{"type":"b","seq":1,"time":1700000000002,"data":{}}'
    ]
  });
  await persistence.write('s-cache', wsDir, encodeSessionLog(sessionTwo));
  const freshSession = await adapter.readSession('ws-1', 's-cache');
  assert.equal(freshSession.sha256, sessionForSync(Buffer.from(sessionTwo, 'utf8')).sha256);
  const fifth = await adapter.scanWorkspace('ws-1');
  assert.equal(fifth.sessions[0].sha256, freshSession.sha256);
  assert.equal(fifth.sessions[0].sha256, sessionForSync(Buffer.from(sessionTwo, 'utf8')).sha256);
});

// ---------------------------------------------------------------------------
// Path safety / readFile
// ---------------------------------------------------------------------------

const UNSAFE_PATHS = [
  '',
  '.',
  '..',
  '../escape.txt',
  'a/../../escape.txt',
  '/abs.txt',
  'C:/abs.txt',
  'C:\\abs.txt',
  '\\\\server\\share\\x.txt',
  '//server/share/x.txt',
  'a\\b.txt',
  'a//b.txt',
  './a.txt',
  'a/./b.txt',
  'a/..',
  'a/',
  'a\u0000b.txt',
  'a\nb.txt',
  'a\u007fb.txt',
  '.git/config',
  '.git',
  'node_modules/x.js',
  'sub/.DS_Store',
  'Thumbs.db',
  '.dsh-lan-sync/state.json'
];

test('unsafe paths are rejected by readFile, writeFile and deleteFile', async (t) => {
  const { base, wsDir, adapter } = await setup(t);
  // Create decoys that must never be touched or read.
  await mkdir(join(base, 'escape.txt'), { recursive: true });
  await writeFile(join(base, 'escape.txt', 'keep'), 'keep');
  await writeFile(join(wsDir, 'a.txt'), 'a');
  await mkdir(join(wsDir, '.git'), { recursive: true });
  await writeFile(join(wsDir, '.git', 'config'), 'git-config');

  for (const bad of UNSAFE_PATHS) {
    await assert.rejects(adapter.readFile('ws-1', bad), expectCode('unsafe-path'), `readFile(${JSON.stringify(bad)})`);
    await assert.rejects(
      adapter.writeFile('ws-1', bad, Buffer.from('x')),
      expectCode('unsafe-path'),
      `writeFile(${JSON.stringify(bad)})`
    );
    await assert.rejects(adapter.deleteFile('ws-1', bad), expectCode('unsafe-path'), `deleteFile(${JSON.stringify(bad)})`);
  }
  // No side effects from the traversal/write attempts.
  assert.equal(await readFile(join(base, 'escape.txt', 'keep'), 'utf8'), 'keep');
  assert.equal(await readFile(join(wsDir, '.git', 'config'), 'utf8'), 'git-config');
  assert.equal(await readFile(join(wsDir, 'a.txt'), 'utf8'), 'a');
  assert.equal(existsSync(join(wsDir, 'escape.txt')), false);
});

test('readFile: data/hash/size, limits, missing, directories, symlinked target and parents', async (t) => {
  const { base, wsDir, adapter } = await setup(t, { maxFileBytes: 4 });
  await writeFile(join(wsDir, 'ok.txt'), 'abcd'); // exactly at the limit is allowed
  await writeFile(join(wsDir, 'big.txt'), 'abcde');
  await mkdir(join(wsDir, 'dir'), { recursive: true });
  await writeFile(join(wsDir, 'dir', 'inner.txt'), 'x');
  const outside = join(base, 'outside');
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, 'secret.txt'), 'outside secret');
  const dirLink = await trySymlink(outside, join(wsDir, 'linkdir'), process.platform === 'win32' ? 'junction' : 'dir');
  const fileLink = await trySymlink(join(wsDir, 'ok.txt'), join(wsDir, 'alink.txt'), 'file');

  const ok = await adapter.readFile('ws-1', 'ok.txt');
  assert.deepEqual(ok.data, Buffer.from('abcd'));
  assert.equal(ok.sha256, sha256('abcd'));
  assert.equal(ok.size, 4);

  const nested = await adapter.readFile('ws-1', 'dir/inner.txt');
  assert.equal(nested.data.toString('utf8'), 'x');

  await assert.rejects(adapter.readFile('ws-1', 'big.txt'), expectCode('too-large'));
  await assert.rejects(adapter.readFile('ws-1', 'missing.txt'), expectCode('not-found'));
  await assert.rejects(adapter.readFile('ws-1', 'dir'), expectCode('unsupported-file'));
  await assert.rejects(adapter.readFile('ws-1', 'ok.txt/nested'), expectCode('not-found'));
  if (dirLink) {
    await assert.rejects(adapter.readFile('ws-1', 'linkdir'), expectCode('unsafe-path'));
    await assert.rejects(adapter.readFile('ws-1', 'linkdir/secret.txt'), expectCode('unsafe-path'));
  }
  if (fileLink) {
    await assert.rejects(adapter.readFile('ws-1', 'alink.txt'), expectCode('unsafe-path'));
  }
  // Excluded files are never readable through the adapter even though they exist.
  await mkdir(join(wsDir, '.git'), { recursive: true });
  await writeFile(join(wsDir, '.git', 'config'), '[core]');
  await assert.rejects(adapter.readFile('ws-1', '.git/config'), expectCode('unsafe-path'));
  // Unknown workspace.
  await assert.rejects(adapter.readFile('nope', 'ok.txt'), expectCode('workspace-not-found'));
});

// ---------------------------------------------------------------------------
// writeFile / deleteFile
// ---------------------------------------------------------------------------

test('writeFile: creates parents atomically, is idempotent for identical bytes, overwrites regular files', async (t) => {
  const { wsDir, adapter } = await setup(t);

  const target = join(wsDir, 'nested', 'deep', 'note.txt');
  const first = await adapter.writeFile('ws-1', 'nested/deep/note.txt', Buffer.from('hello'));
  assert.deepEqual(first, { path: 'nested/deep/note.txt', written: true });
  assert.equal(await readFile(target, 'utf8'), 'hello');
  const dirEntries = await readdir(join(wsDir, 'nested', 'deep'));
  assert.deepEqual(dirEntries, ['note.txt'], 'no temp files may be left behind');

  // Identical bytes: no rewrite, reported as not written.
  const before = await lstat(target, { bigint: true });
  const second = await adapter.writeFile('ws-1', 'nested/deep/note.txt', Buffer.from('hello'));
  assert.equal(second.path, 'nested/deep/note.txt');
  assert.equal(second.written, false);
  assert.equal(second.reason, 'identical');
  assert.equal((await lstat(target, { bigint: true })).mtimeNs, before.mtimeNs);

  // Different bytes (same length) replace the file.
  const third = await adapter.writeFile('ws-1', 'nested/deep/note.txt', Buffer.from('world'));
  assert.deepEqual(third, { path: 'nested/deep/note.txt', written: true });
  assert.equal(await readFile(target, 'utf8'), 'world');

  // A Uint8Array view (not a Buffer) is accepted.
  const view = new Uint8Array([0, 1, 2, 3]);
  const fourth = await adapter.writeFile('ws-1', 'raw.bin', view);
  assert.equal(fourth.written, true);
  assert.deepEqual([...(await readFile(join(wsDir, 'raw.bin')))], [0, 1, 2, 3]);

  // Invalid data type.
  await assert.rejects(adapter.writeFile('ws-1', 'x.txt', 'not-bytes'), expectCode('invalid-options'));
  // Unknown workspace.
  await assert.rejects(adapter.writeFile('nope', 'x.txt', Buffer.from('x')), expectCode('workspace-not-found'));
});

test('writeFile conflict mode never overwrites different content', async (t) => {
  const { wsDir, adapter } = await setup(t);
  const target = join(wsDir, 'doc.txt');
  await writeFile(target, 'original');

  const bytesBefore = await readFile(target);
  await assert.rejects(
    adapter.writeFile('ws-1', 'doc.txt', Buffer.from('remote'), { conflict: true }),
    expectCode('conflict-exists')
  );
  assert.ok((await readFile(target)).equals(bytesBefore), 'existing content must survive conflict-exists');

  // Identical content in conflict mode is an idempotent no-op.
  const same = await adapter.writeFile('ws-1', 'doc.txt', Buffer.from('original'), { conflict: true });
  assert.equal(same.written, false);

  // New path in conflict mode is written.
  const created = await adapter.writeFile('ws-1', 'new/conflict-copy.txt', Buffer.from('remote bytes'), { conflict: true });
  assert.deepEqual(created, { path: 'new/conflict-copy.txt', written: true });
  assert.equal(await readFile(join(wsDir, 'new', 'conflict-copy.txt'), 'utf8'), 'remote bytes');
  assert.deepEqual(await readdir(join(wsDir, 'new')), ['conflict-copy.txt']);
});

test('writeFile: refuses directories, symlink targets and symlink parents', async (t) => {
  const { base, wsDir, adapter } = await setup(t);
  await mkdir(join(wsDir, 'dir'), { recursive: true });
  await assert.rejects(adapter.writeFile('ws-1', 'dir', Buffer.from('x')), expectCode('unsupported-file'));

  const outside = join(base, 'outside');
  await mkdir(outside, { recursive: true });
  const dirLink = await trySymlink(outside, join(wsDir, 'linkdir'), process.platform === 'win32' ? 'junction' : 'dir');
  const fileLink = await trySymlink(join(wsDir, 'anything.txt'), join(wsDir, 'alink.txt'), 'file');

  if (dirLink) {
    await assert.rejects(adapter.writeFile('ws-1', 'linkdir', Buffer.from('x')), expectCode('unsafe-path'));
    await assert.rejects(adapter.writeFile('ws-1', 'linkdir/x.txt', Buffer.from('x')), expectCode('unsafe-path'));
    assert.equal(existsSync(join(outside, 'x.txt')), false);
    assert.equal(existsSync(join(outside, 'anything.txt')), false);
  }
  if (fileLink) {
    await assert.rejects(adapter.writeFile('ws-1', 'alink.txt', Buffer.from('x')), expectCode('unsafe-path'));
    assert.equal(existsSync(join(wsDir, 'anything.txt')), false);
  }
});

test('deleteFile: removes regular files, reports absence, refuses directories and symlinks', async (t) => {
  const { base, wsDir, adapter } = await setup(t);
  await writeFile(join(wsDir, 'gone.txt'), 'bye');
  await writeFile(join(wsDir, 'stay.txt'), 'stay');
  await mkdir(join(wsDir, 'dir'), { recursive: true });
  await mkdir(join(wsDir, 'dir', 'child'), { recursive: true });
  await writeFile(join(wsDir, 'dir', 'child', 'deep.txt'), 'deep');

  assert.deepEqual(await adapter.deleteFile('ws-1', 'gone.txt'), { deleted: true });
  assert.equal(existsSync(join(wsDir, 'gone.txt')), false);
  assert.deepEqual(await adapter.deleteFile('ws-1', 'gone.txt'), { deleted: false });
  assert.deepEqual(await adapter.deleteFile('ws-1', 'missing.txt'), { deleted: false });
  assert.deepEqual(await adapter.deleteFile('ws-1', 'no/such/parent/file.txt'), { deleted: false });
  // A file used as a parent is treated as absent, not deleted.
  assert.deepEqual(await adapter.deleteFile('ws-1', 'stay.txt/child'), { deleted: false });
  assert.equal(existsSync(join(wsDir, 'stay.txt')), true);

  await assert.rejects(adapter.deleteFile('ws-1', 'dir'), expectCode('unsupported-file'));
  await assert.rejects(adapter.deleteFile('ws-1', 'dir/child'), expectCode('unsupported-file'));
  assert.equal(existsSync(join(wsDir, 'dir', 'child', 'deep.txt')), true);
  await assert.rejects(adapter.deleteFile('nope', 'stay.txt'), expectCode('workspace-not-found'));

  const outside = join(base, 'outside');
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, 'secret.txt'), 'secret');
  const dirLink = await trySymlink(outside, join(wsDir, 'linkdir'), process.platform === 'win32' ? 'junction' : 'dir');
  const fileLink = await trySymlink(join(wsDir, 'stay.txt'), join(wsDir, 'alink.txt'), 'file');
  if (dirLink) {
    await assert.rejects(adapter.deleteFile('ws-1', 'linkdir'), expectCode('unsafe-path'));
    await assert.rejects(adapter.deleteFile('ws-1', 'linkdir/secret.txt'), expectCode('unsafe-path'));
    assert.equal(await readFile(join(outside, 'secret.txt'), 'utf8'), 'secret');
    assert.equal(existsSync(join(wsDir, 'linkdir')), true);
  }
  if (fileLink) {
    await assert.rejects(adapter.deleteFile('ws-1', 'alink.txt'), expectCode('unsafe-path'));
    assert.equal(existsSync(join(wsDir, 'stay.txt')), true);
  }
});

// ---------------------------------------------------------------------------
// importSession / attach / rollback
// ---------------------------------------------------------------------------

test('importSession: rewrites header id/cwd into DSH zstd frames, attaches, and is idempotent', async (t) => {
  const {
    wsDir,
    sessionsRoot,
    workspace: ws,
    persistence,
    adapter
  } = await setup(t, { sessionIds: [] });
  const events = [
    '{"type":"user/message","seq":0,"time":1700000000001,"data":{"text":"hello"}}',
    '{"type":"assistant/message","seq":1,"time":1700000000002,"data":{"x":1}}'
  ];
  const sourceText = sessionText({ id: 'session-source', cwd: 'C:\\device-a\\workspace', events });
  const normalized = sessionForSync(Buffer.from(sourceText, 'utf8'));

  const first = await adapter.importSession('ws-1', { id: 'session-target', text: normalized.text });
  assert.deepEqual(first, { imported: true, exists: false, id: 'session-target', sha256: normalized.sha256 });

  const destination = persistence.pathFor('session-target', wsDir);
  const onDisk = await readFile(destination);
  assert.deepEqual([...onDisk.subarray(0, 4)], [0x28, 0xb5, 0x2f, 0xfd]);

  // Written bytes use DSH's layout: header-only frame followed by event frame.
  const localText = sessionWithLocation(normalized.text, { id: 'session-target', cwd: wsDir });
  const localHeader = firstLine(localText);
  const localRest = restAfterHeader(localText);
  const headerFrame = zstdCompressSync(Buffer.from(`${localHeader}\n`, 'utf8'), ZSTD_OPTS);
  assert.ok(onDisk.subarray(0, headerFrame.length).equals(headerFrame));
  assert.equal(zstdDecompressSync(onDisk.subarray(headerFrame.length)).toString('utf8'), localRest);

  const decoded = decodeSessionLog(onDisk);
  assert.equal(decoded, localText);
  const header = JSON.parse(firstLine(decoded));
  assert.equal(header.id, 'session-target');
  assert.equal(header.cwd, wsDir);
  assert.equal(header.version, 4);
  assert.equal(restAfterHeader(decoded), restAfterHeader(sourceText));

  // Attached to the workspace; sessionIds shows the imported session.
  assert.deepEqual(ws.attachCalls, ['session-target']);
  assert.deepEqual(ws.sessionIds, ['session-target']);
  assert.equal(ws.failAttach, false);

  // Only the session artifact was written (no projection cache or other files).
  assert.deepEqual(await listRelativeFiles(sessionsRoot), [
    `${projectKey(wsDir)}/session-target/session.v4.jsonl.zstd`
  ]);
  assert.deepEqual(await listRelativeFiles(wsDir), []);

  // The imported session scans with the source's normalized hash.
  const scan = await adapter.scanWorkspace('ws-1');
  assert.equal(scan.sessions.length, 1);
  assert.equal(scan.sessions[0].id, 'session-target');
  assert.equal(scan.sessions[0].sha256, normalized.sha256);
  assert.equal(scan.sessions[0].live, false);
  assert.equal(hashSessionText(onDisk), normalized.sha256);

  // readSession returns normalized text for upload (no cwd, target id).
  const read = await adapter.readSession('ws-1', 'session-target');
  assert.equal(read.sha256, normalized.sha256);
  assert.equal(read.text, sessionForSync(Buffer.from(localText, 'utf8')).text);
  assert.equal(read.size, sessionForSync(Buffer.from(localText, 'utf8')).size);

  // Idempotent second import: no rewrite, attachment ensured again.
  const bytesBefore = await readFile(destination);
  const statBefore = await lstat(destination, { bigint: true });
  const second = await adapter.importSession('ws-1', { id: 'session-target', text: normalized.text });
  assert.deepEqual(second, { imported: false, exists: true, id: 'session-target', sha256: normalized.sha256 });
  assert.ok((await readFile(destination)).equals(bytesBefore));
  assert.equal((await lstat(destination, { bigint: true })).mtimeNs, statBefore.mtimeNs);
  assert.deepEqual(ws.attachCalls, ['session-target', 'session-target']);
  assert.deepEqual(ws.sessionIds, ['session-target']);

  // Conflict-copy style import: the source content keeps its hash under a new target id.
  const copy = await adapter.importSession('ws-1', { id: 'session-sync-conflict', text: normalized.text });
  assert.deepEqual(copy, { imported: true, exists: false, id: 'session-sync-conflict', sha256: normalized.sha256 });
  const copyPath = persistence.pathFor('session-sync-conflict', wsDir);
  const copyHeader = JSON.parse(firstLine(decodeSessionLog(await readFile(copyPath))));
  assert.equal(copyHeader.id, 'session-sync-conflict');
  assert.equal(copyHeader.cwd, wsDir);
  assert.deepEqual(ws.sessionIds, ['session-sync-conflict', 'session-target']);
});

test('importSession: refuses overwrite and live sessions, rolls back failed attach', async (t) => {
  const {
    wsDir,
    workspace: ws,
    persistence,
    agents,
    liveSessions,
    adapter
  } = await setup(t, { sessionIds: [] });
  const source = sessionForSync(
    Buffer.from(
      sessionText({
        id: 'session-remote',
        cwd: '/remote/ws',
        events: ['{"type":"a","seq":0,"time":1700000000001,"data":{}}']
      }),
      'utf8'
    )
  );

  // Existing artifact with different content: throw, never overwrite, never attach.
  const existingPath = persistence.pathFor('session-dup', wsDir);
  const existingText = sessionText({
    id: 'session-dup',
    cwd: wsDir,
    events: ['{"type":"different","seq":0,"time":1700000000001,"data":{}}']
  });
  await persistence.write('session-dup', wsDir, encodeSessionLog(existingText));
  const existingBytes = await readFile(existingPath);
  await assert.rejects(
    adapter.importSession('ws-1', { id: 'session-dup', text: source.text }),
    expectCode('session-exists')
  );
  assert.ok((await readFile(existingPath)).equals(existingBytes));
  assert.deepEqual(ws.sessionIds, []);
  assert.deepEqual(ws.attachCalls, []);

  // Existing malformed artifact: also refused (never overwritten).
  const malformedPath = persistence.pathFor('session-bad', wsDir);
  await mkdir(dirname(malformedPath), { recursive: true });
  await writeFile(malformedPath, Buffer.from('garbage'));
  await assert.rejects(
    adapter.importSession('ws-1', { id: 'session-bad', text: source.text }),
    expectCode('session-exists')
  );
  assert.equal((await readFile(malformedPath)).toString('utf8'), 'garbage');
  assert.deepEqual(ws.attachCalls, []);

  // Live session (agents.get) is refused before any write.
  agents.markLive('session-live-agent');
  await assert.rejects(
    adapter.importSession('ws-1', { id: 'session-live-agent', text: source.text }),
    expectCode('session-live')
  );
  assert.equal(existsSync(persistence.pathFor('session-live-agent', wsDir)), false);
  assert.deepEqual(ws.attachCalls, []);

  // Live session (ctx.sessions.get) is refused too.
  liveSessions.markLive('session-live-session');
  await assert.rejects(
    adapter.importSession('ws-1', { id: 'session-live-session', text: source.text }),
    expectCode('session-live')
  );
  assert.equal(existsSync(persistence.pathFor('session-live-session', wsDir)), false);
  assert.deepEqual(ws.attachCalls, []);

  // Attach failure after a fresh write removes the just-written artifact.
  ws.failAttach = true;
  await assert.rejects(
    adapter.importSession('ws-1', { id: 'session-rollback', text: source.text }),
    /attach failed/
  );
  assert.equal(existsSync(persistence.pathFor('session-rollback', wsDir)), false);
  assert.deepEqual(ws.sessionIds, []);
  assert.deepEqual(await listRelativeFiles(wsDir), []); // rollback touched neither the workspace nor its own artifact

  // Attach failure for an already-existing equal artifact must NOT delete it.
  ws.failAttach = false;
  const first = await adapter.importSession('ws-1', { id: 'session-equal', text: source.text });
  assert.equal(first.imported, true);
  const equalPath = persistence.pathFor('session-equal', wsDir);
  const equalBytes = await readFile(equalPath);
  const statBefore = await lstat(equalPath, { bigint: true });
  ws.failAttach = true;
  await assert.rejects(adapter.importSession('ws-1', { id: 'session-equal', text: source.text }), /attach failed/);
  assert.ok((await readFile(equalPath)).equals(equalBytes));
  assert.equal((await lstat(equalPath, { bigint: true })).mtimeNs, statBefore.mtimeNs);

  // Invalid inputs fail cleanly.
  ws.failAttach = false;
  await assert.rejects(
    adapter.importSession('ws-1', { id: 'session-invalid', text: 'not json\n' }),
    expectCode('invalid-session')
  );
  await assert.rejects(
    adapter.importSession('ws-1', { id: 'session-invalid', text: '{"id":"x","createdAt":1}\nnot-json\n' }),
    expectCode('invalid-session')
  );
  await assert.rejects(adapter.importSession('ws-1', { id: '', text: source.text }), expectCode('invalid-session'));
  await assert.rejects(adapter.importSession('ws-1', { text: source.text }), expectCode('invalid-session'));
  await assert.rejects(adapter.importSession('ws-1', { id: 'session-invalid' }), expectCode('invalid-session'));
  assert.equal(existsSync(persistence.pathFor('session-invalid', wsDir)), false);
  await assert.rejects(adapter.importSession('nope', { id: 'session-x', text: source.text }), expectCode('workspace-not-found'));
});

test('importSession: existing equal artifact is attached even when workspace accounting lost it', async (t) => {
  const { wsDir, workspace: ws, persistence, adapter } = await setup(t, { sessionIds: [] });
  const source = sessionForSync(
    Buffer.from(
      sessionText({
        id: 'session-known',
        cwd: wsDir,
        events: ['{"type":"user/message","seq":0,"time":1700000000001,"data":{"text":"known"}}']
      }),
      'utf8'
    )
  );
  const localText = sessionWithLocation(source.text, { id: 'session-known', cwd: wsDir });
  const path = await persistence.write('session-known', wsDir, encodeSessionLog(localText));
  const bytesBefore = await readFile(path);

  const result = await adapter.importSession('ws-1', { id: 'session-known', text: source.text });
  assert.deepEqual(result, { imported: false, exists: true, id: 'session-known', sha256: source.sha256 });
  assert.ok((await readFile(path)).equals(bytesBefore));
  assert.deepEqual(ws.attachCalls, ['session-known']);
  assert.deepEqual(ws.sessionIds, ['session-known']);
});

test('importSession replace: false refuses different content; replace true atomically swaps, attaches, and restores on attach failure', async (t) => {
  const { wsDir, workspace: ws, persistence, agents, adapter } = await setup(t, { sessionIds: [] });
  const eventsA = [
    '{"type":"user/message","seq":0,"time":1700000000001,"data":{"text":"first"}}',
    '{"type":"assistant/message","seq":1,"time":1700000000002,"data":{"text":"first reply"}}'
  ];
  const eventsB = [
    ...eventsA,
    '{"type":"user/message","seq":2,"time":1700000000003,"data":{"text":"continued elsewhere"}}'
  ];
  const eventsC = [
    ...eventsB,
    '{"type":"assistant/message","seq":3,"time":1700000000004,"data":{"text":"and again"}}'
  ];
  const normalizedA = sessionForSync(Buffer.from(sessionText({ id: 'session-replace', cwd: '/old', events: eventsA }), 'utf8'));
  const normalizedB = sessionForSync(Buffer.from(sessionText({ id: 'session-replace', cwd: '/old', events: eventsB }), 'utf8'));
  const normalizedC = sessionForSync(Buffer.from(sessionText({ id: 'session-replace', cwd: '/old', events: eventsC }), 'utf8'));
  assert.notEqual(normalizedA.sha256, normalizedB.sha256);
  assert.notEqual(normalizedB.sha256, normalizedC.sha256);

  // First import creates the artifact.
  const created = await adapter.importSession('ws-1', { id: 'session-replace', text: normalizedA.text });
  assert.deepEqual(created, { imported: true, exists: false, id: 'session-replace', sha256: normalizedA.sha256 });
  const destination = persistence.pathFor('session-replace', wsDir);
  const bytesA = await readFile(destination);

  // replace omitted or false: different existing content is refused, bytes untouched.
  await assert.rejects(
    adapter.importSession('ws-1', { id: 'session-replace', text: normalizedB.text }),
    expectCode('session-exists')
  );
  await assert.rejects(
    adapter.importSession('ws-1', { id: 'session-replace', text: normalizedB.text, replace: false }),
    expectCode('session-exists')
  );
  assert.ok((await readFile(destination)).equals(bytesA));

  // replace true: atomically replaces the artifact, attaches, and reports replaced.
  const replaced = await adapter.importSession('ws-1', {
    id: 'session-replace',
    text: normalizedB.text,
    kind: 'remote',
    replace: true
  });
  assert.equal(replaced.imported, true);
  assert.equal(replaced.exists, true);
  assert.equal(replaced.replaced, true);
  assert.equal(replaced.id, 'session-replace');
  assert.equal(replaced.sha256, normalizedB.sha256);
  // The replaced artifact is backed up outside the session directory first.
  assert.equal(typeof replaced.backup, 'string');
  assert.ok((await readFile(replaced.backup)).equals(bytesA), 'backup must hold the previous artifact bytes');
  const bytesB = await readFile(destination);
  assert.ok(!bytesB.equals(bytesA));
  const localB = sessionWithLocation(normalizedB.text, { id: 'session-replace', cwd: wsDir });
  assert.equal(decodeSessionLog(bytesB), localB);
  assert.equal(hashSessionText(bytesB), normalizedB.sha256);
  // The session directory holds only the current artifact (the backup lives
  // under the LAN-sync state dir).
  assert.deepEqual(await readdir(dirname(destination)), ['session.v4.jsonl.zstd']);
  const read = await adapter.readSession('ws-1', 'session-replace');
  assert.equal(read.sha256, normalizedB.sha256);
  assert.equal(read.text, sessionForSync(Buffer.from(localB, 'utf8')).text);
  const scan = await adapter.scanWorkspace('ws-1');
  assert.equal(scan.sessions.find((session) => session.id === 'session-replace').sha256, normalizedB.sha256);

  // replace true with identical content stays idempotent: no rewrite, no replaced flag.
  const statBefore = await lstat(destination, { bigint: true });
  const same = await adapter.importSession('ws-1', {
    id: 'session-replace',
    text: normalizedB.text,
    replace: true
  });
  assert.deepEqual(same, { imported: false, exists: true, id: 'session-replace', sha256: normalizedB.sha256 });
  assert.equal((await lstat(destination, { bigint: true })).mtimeNs, statBefore.mtimeNs);

  // Live sessions are refused even with replace true; the artifact is untouched.
  agents.markLive('session-replace');
  await assert.rejects(
    adapter.importSession('ws-1', { id: 'session-replace', text: normalizedA.text, replace: true }),
    expectCode('session-live')
  );
  assert.ok((await readFile(destination)).equals(bytesB));
  agents.unmarkLive('session-replace');

  // A failed attach after replacement restores the previous artifact (the old log is not lost).
  ws.failAttach = true;
  await assert.rejects(
    adapter.importSession('ws-1', { id: 'session-replace', text: normalizedC.text, replace: true }),
    /attach failed/
  );
  assert.ok((await readFile(destination)).equals(bytesB), 'previous artifact must be restored when attach fails');
  assert.deepEqual(await readdir(dirname(destination)), ['session.v4.jsonl.zstd']);
  ws.failAttach = false;

  // After the failed attempt, replacement works again and the session is still attached exactly once.
  const again = await adapter.importSession('ws-1', {
    id: 'session-replace',
    text: normalizedC.text,
    replace: true
  });
  assert.equal(again.imported, true);
  assert.equal(again.replaced, true);
  assert.equal(hashSessionText(await readFile(destination)), normalizedC.sha256);
  assert.deepEqual(ws.sessionIds, ['session-replace']);
});

test('importSession honors a plaintext .jsonl destination when locate reports a compression:none backend', async (t) => {
  const { wsDir, workspace: ws, persistence, adapter } = await setup(t, { compression: 'none', sessionIds: [] });
  const source = sessionForSync(
    Buffer.from(
      sessionText({
        id: 'session-plain',
        cwd: '/remote',
        events: ['{"type":"x","seq":0,"time":1700000000001,"data":{}}']
      }),
      'utf8'
    )
  );
  const result = await adapter.importSession('ws-1', { id: 'session-plain', text: source.text });
  assert.deepEqual(result, { imported: true, exists: false, id: 'session-plain', sha256: source.sha256 });

  const destination = persistence.pathFor('session-plain', wsDir);
  assert.ok(destination.endsWith('.jsonl'));
  const onDisk = await readFile(destination);
  assert.notDeepEqual([...onDisk.subarray(0, 4)], [0x28, 0xb5, 0x2f, 0xfd], 'plaintext roots must not get zstd bytes');
  assert.equal(onDisk.toString('utf8'), sessionWithLocation(source.text, { id: 'session-plain', cwd: wsDir }));

  // Reads, scans and the idempotence check auto-detect the encoding from content.
  assert.equal((await adapter.readSession('ws-1', 'session-plain')).sha256, source.sha256);
  const scan = await adapter.scanWorkspace('ws-1');
  assert.equal(scan.sessions[0].sha256, source.sha256);
  const second = await adapter.importSession('ws-1', { id: 'session-plain', text: source.text });
  assert.deepEqual(second, { imported: false, exists: true, id: 'session-plain', sha256: source.sha256 });
  assert.deepEqual(ws.sessionIds, ['session-plain']);
});

test('session location falls back to projectKey + encodeSegment + session.v4.jsonl.zstd when locate is unavailable', async (t) => {
  const { base, wsDir, sessionsRoot, workspace, registry, agents } = await setup(t, { sessionIds: [] });
  // Persistence exposes only `.root`; no locate(). The adapter must derive the
  // DSH JSONL path itself (and must encode unsafe ids rather than traverse).
  const adapter = new DshDataAdapter({
    workspaceRegistry: registry,
    sessionPersistence: { root: sessionsRoot },
    agents,
    logger: silentLogger,
    dshHome: join(base, 'dsh-home')
  });
  const source = sessionForSync(
    Buffer.from(
      sessionText({
        id: 'session-fallback',
        cwd: '/remote/ws',
        events: ['{"type":"x","seq":0,"time":1700000000001,"data":{}}']
      }),
      'utf8'
    )
  );
  const imported = await adapter.importSession('ws-1', { id: 'session-fallback', text: source.text });
  assert.equal(imported.imported, true);
  const expected = join(sessionsRoot, projectKey(wsDir), encodeSegment('session-fallback'), 'session.v4.jsonl.zstd');
  assert.equal(existsSync(expected), true);
  assert.deepEqual(await listRelativeFiles(sessionsRoot), [
    `${projectKey(wsDir)}/session-fallback/session.v4.jsonl.zstd`
  ]);

  const scan = await adapter.scanWorkspace('ws-1');
  assert.equal(scan.sessions.length, 1);
  assert.equal(scan.sessions[0].sha256, source.sha256);
  const read = await adapter.readSession('ws-1', 'session-fallback');
  assert.equal(read.sha256, source.sha256);

  // A traversal-shaped id is encoded into one directory segment, never escaped.
  const unsafeId = '../escape';
  const weird = await adapter.importSession('ws-1', { id: unsafeId, text: source.text });
  assert.equal(weird.imported, true);
  const weirdPath = join(sessionsRoot, projectKey(wsDir), encodeSegment(unsafeId), 'session.v4.jsonl.zstd');
  assert.equal(existsSync(weirdPath), true);
  assert.equal(existsSync(join(sessionsRoot, 'escape')), false);
  assert.equal(existsSync(join(wsDir, '..', 'escape')), false);
  assert.equal(decodeSessionLog(await readFile(weirdPath)).includes(`"id":"../escape"`), true);
  assert.ok(workspace.sessionIds.includes(unsafeId));

  // dshHome fallback when persistence exposes neither root nor locate.
  const home = join(base, 'custom-dsh-home');
  const adapter2 = new DshDataAdapter({
    workspaceRegistry: registry,
    dshHome: home,
    agents,
    logger: silentLogger
  });
  const second = await adapter2.importSession('ws-1', { id: 'session-home', text: source.text });
  assert.equal(second.imported, true);
  const homePath = join(home, 'sessions', projectKey(wsDir), encodeSegment('session-home'), 'session.v4.jsonl.zstd');
  assert.equal(existsSync(homePath), true);
});

// ---------------------------------------------------------------------------
// Workspace lookup errors
// ---------------------------------------------------------------------------

test('unknown workspace and missing workspace directory produce DshDataError codes', async (t) => {
  const { wsDir, adapter } = await setup(t);
  await writeFile(join(wsDir, 'a.txt'), 'a');

  for (const call of [
    () => adapter.scanWorkspace('missing'),
    () => adapter.readFile('missing', 'a.txt'),
    () => adapter.writeFile('missing', 'a.txt', Buffer.from('x')),
    () => adapter.deleteFile('missing', 'a.txt'),
    () => adapter.readSession('missing', 's1'),
    () => adapter.importSession('missing', { id: 's1', text: sessionText({ id: 's1', events: [] }) })
  ]) {
    await assert.rejects(call(), (error) => {
      assert.ok(error instanceof DshDataError);
      assert.equal(error.code, 'workspace-not-found');
      assert.equal(error.status, 404);
      return true;
    });
  }

  // listWorkspaces is registry-level and keeps working after the directory vanishes.
  await rm(wsDir, { recursive: true, force: true });
  assert.equal((await adapter.listWorkspaces()).length, 1);
  await assert.rejects(adapter.scanWorkspace('ws-1'), expectCode('workspace-not-found'));
  await assert.rejects(adapter.readFile('ws-1', 'a.txt'), expectCode('workspace-not-found'));
  await assert.rejects(adapter.deleteFile('ws-1', 'a.txt'), expectCode('workspace-not-found'));
  await assert.rejects(adapter.writeFile('ws-1', 'a.txt', Buffer.from('x')), expectCode('workspace-not-found'));
  await assert.rejects(
    adapter.importSession('ws-1', { id: 's1', text: sessionText({ id: 's1', events: [] }) }),
    expectCode('workspace-not-found')
  );
  // With syncFiles false the workspace directory is not touched.
  const sessionOnly = await adapter.scanWorkspace('ws-1', { syncFiles: false });
  assert.deepEqual(sessionOnly.files, []);
});
