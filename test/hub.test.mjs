/**
 * Pure SSH hub logic tests: settings validators, title hints, manifest /
 * tombstone planning, pull planning (distinct current hashes, tombstones,
 * orphans, ambiguity), upload planning, and the server status mapping.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  HubSyncError,
  asHubError,
  buildServerStatus,
  cleanTitle,
  deriveSessionTitle,
  errorInfo,
  planAttachments,
  planLocalManifest,
  planPull,
  planUpload,
  validateAutoSyncMinutes,
  validateChannel,
  validateRemoteRoot,
  validateSshKeyPath,
  validateSshPort,
  validateSshTarget,
} from '../lib/hub.js';

const sha = (char) => char.repeat(64);
const NOW = '2026-12-22T10:00:00.000Z';

function event(type, seq, data, extra = {}) {
  return { type, seq, time: 1_700_000_000_000 + seq, data, ...extra };
}

function sessionLines({ id = 'session-1', events = [] } = {}) {
  const header = { type: 'session', version: 4, id, createdAt: 1_700_000_000_000, isSeeded: false, delegationDepth: 0 };
  return `${JSON.stringify(header)}\n${events.map((entry) => JSON.stringify(entry)).join('\n')}${events.length ? '\n' : ''}`;
}

// ---------------------------------------------------------------------------
// Settings validators
// ---------------------------------------------------------------------------

test('settings validators accept safe values and reject unsafe ones', () => {
  assert.equal(validateChannel('default'), 'default');
  assert.equal(validateChannel('work-2026_a.b'), 'work-2026_a.b');
  for (const bad of ['', 'a/b', 'a b', 'x'.repeat(65), '../etc', '通道']) {
    assert.throws(() => validateChannel(bad), (error) => error.code === 'invalid-channel' && error.status === 400);
  }

  assert.equal(validateSshTarget(' ch '), 'ch');
  assert.equal(validateSshTarget('backup@192.0.2.10'), 'backup@192.0.2.10');
  assert.equal(validateSshTarget('user@[::1]'), 'user@[::1]');
  for (const bad of ['', '-oProxyCommand=x', 'a b', 'a;rm', 'x'.repeat(201), 'bad\nline']) {
    assert.throws(() => validateSshTarget(bad), (error) => error.code === 'invalid-ssh-target');
  }

  assert.equal(validateSshPort(22), 22);
  assert.equal(validateSshPort('2222'), 2222);
  for (const bad of [0, 65536, 22.5, 'abc', null, -1]) {
    assert.throws(() => validateSshPort(bad), (error) => error.code === 'invalid-ssh-port');
  }

  assert.equal(validateSshKeyPath(' ~/.ssh/id_ed25519_dsh_hub '), '~/.ssh/id_ed25519_dsh_hub');
  for (const bad of ['', 'bad\nkey', 'x'.repeat(1025), 42]) {
    assert.throws(() => validateSshKeyPath(bad), (error) => error.code === 'invalid-ssh-key-path');
  }

  assert.equal(validateRemoteRoot(' ~/.dsh-lan-sync-hub '), '~/.dsh-lan-sync-hub');
  assert.equal(validateRemoteRoot('/srv/dsh backup/hub'), '/srv/dsh backup/hub');
  for (const bad of ['', "~/a'b", '~/a"b', '~/a$(x)', '~/a;b', '~/a`b`', 'x'.repeat(1025), 'bad\nroot']) {
    assert.throws(() => validateRemoteRoot(bad), (error) => error.code === 'invalid-remote-root');
  }

  assert.equal(validateAutoSyncMinutes(0), 0);
  assert.equal(validateAutoSyncMinutes(15), 15);
  assert.equal(validateAutoSyncMinutes('30'), 30);
  for (const bad of [-1, 1441, 1.5, 'x', null]) {
    assert.throws(() => validateAutoSyncMinutes(bad), (error) => error.code === 'invalid-settings');
  }
});

test('error helpers normalize arbitrary errors to {code,message} without leaking extra fields', () => {
  const hub = new HubSyncError('invalid-channel', 'bad', 400);
  assert.equal(asHubError(hub), hub);
  const transport = Object.assign(new Error('ssh failed'), { code: 'ssh-failed', stderr: 'secret-stderr', status: 502 });
  const info = errorInfo(transport);
  assert.deepEqual(info, { code: 'ssh-failed', message: 'ssh failed' });
  assert.ok(!JSON.stringify(info).includes('secret-stderr'));
  assert.equal(asHubError(transport).status, 502);
  assert.equal(asHubError(new Error('plain')).code, 'hub-error');
  assert.deepEqual(errorInfo('string error'), { code: 'hub-error', message: 'string error' });
});

// ---------------------------------------------------------------------------
// Title hints
// ---------------------------------------------------------------------------

test('deriveSessionTitle prefers the last session/title event and cleans/truncates it', () => {
  const text = sessionLines({
    id: 'session-title',
    events: [
      event('user/message', 0, {
        id: 'm1',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'first prompt text' }],
      }),
      event('session/title', 1, { title: 'First  Title', messageSeqs: [], source: { kind: 'auto' } }),
      event('session/title', 2, { title: '  Final\tTitle\nwith   spaces  ', messageSeqs: [], source: { kind: 'user' } }),
    ],
  });
  assert.equal(deriveSessionTitle(text), 'Final Title with spaces');
  assert.equal(deriveSessionTitle(Buffer.from(text, 'utf8')), 'Final Title with spaces');
  assert.equal(cleanTitle('a\n b\tc'), 'a b c');
  assert.equal(cleanTitle('   '), null);
  assert.equal(cleanTitle('x'.repeat(200), 10), 'x'.repeat(10));
});

test('deriveSessionTitle falls back to the first real user message, skipping runtime-context and non-text blocks', () => {
  const text = sessionLines({
    id: 'session-prompt',
    events: [
      event('user/message', 0, {
        id: 'ctx',
        role: 'user',
        source: { kind: 'runtime-context' },
        content: [{ type: 'text', text: 'runtime snapshot' }],
      }),
      event('user/message', 1, {
        id: 'm1',
        role: 'user',
        source: { kind: 'user' },
        content: [
          { type: 'text', text: 'Please fix the build' },
          { type: 'image', data: 'x' },
          { type: 'text', text: 'and tests' },
        ],
      }),
      event('user/message', 2, {
        id: 'm2',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'second prompt' }],
      }),
    ],
  });
  assert.equal(deriveSessionTitle(text), 'Please fix the build and tests');
  // Nested data.message.content (system/assistant style) is supported too.
  const nested = sessionLines({
    id: 'session-nested',
    events: [event('user/message', 0, { message: { content: [{ type: 'text', text: 'nested prompt' }] } })],
  });
  assert.equal(deriveSessionTitle(nested), 'nested prompt');
  assert.equal(deriveSessionTitle(sessionLines({ events: [event('turn/start', 0, { turn: 1 })] })), null);
  assert.equal(deriveSessionTitle(''), null);
  assert.equal(deriveSessionTitle('not json\n{"type":"session/title"}'), null);
});

// ---------------------------------------------------------------------------
// planLocalManifest
// ---------------------------------------------------------------------------

test('planLocalManifest builds a manifest from valid scan records with title hints', () => {
  const scan = {
    sessions: [
      { id: 's1', sha256: sha('a'), size: 100 },
      { id: 's2', sha256: sha('b'), size: 200 },
    ],
    files: [
      { path: 'docs/a.md', sha256: sha('c'), size: 10 },
      { path: 'src/main.js', sha256: sha('d'), size: 20 },
    ],
    skipped: [{ kind: 'session', id: 's-bad', reason: 'invalid', detail: 'header-only' }],
  };
  const result = planLocalManifest({
    scan,
    previous: { sessions: {}, files: {} },
    tombstones: { sessions: {}, files: {} },
    syncFiles: true,
    titles: { s1: 'My session' },
    now: NOW,
  });
  assert.deepEqual(result.manifest.sessions, {
    s1: { sha256: sha('a'), size: 100, title: 'My session' },
    s2: { sha256: sha('b'), size: 200 },
  });
  assert.deepEqual(result.manifest.files, {
    'docs/a.md': { sha256: sha('c'), size: 10 },
    'src/main.js': { sha256: sha('d'), size: 20 },
  });
  assert.deepEqual(result.tombstones, { sessions: {}, files: {} });
  assert.deepEqual(result.skipped, [{ kind: 'session', id: 's-bad', reason: 'invalid', detail: 'header-only' }]);
  // A skipped record that was never known locally is neither tombstoned nor added.
  assert.equal(result.manifest.sessions['s-bad'], undefined);
  assert.equal(result.tombstones.sessions['s-bad'], undefined);
});

test('planLocalManifest carries forward skipped/invalid records without tombstoning them', () => {
  const previous = {
    sessions: {
      s1: { sha256: sha('a'), size: 100, title: 'Held title' },
      s2: { sha256: sha('b'), size: 200 },
    },
    files: {
      'docs/a.md': { sha256: sha('c'), size: 10 },
      'old.txt': { sha256: sha('d'), size: 20 },
    },
  };
  const scan = {
    sessions: [{ id: 's2', sha256: sha('b'), size: 200 }],
    files: [],
    skipped: [
      { kind: 'session', id: 's1', reason: 'invalid', detail: 'seeded session lacks inherited end-seed marker' },
      { kind: 'file', path: 'docs/a.md', reason: 'unreadable' },
    ],
  };
  const result = planLocalManifest({ scan, previous, tombstones: { sessions: {}, files: {} }, syncFiles: true, now: NOW });
  // Held records keep their previous entries (and title) and are not tombstoned.
  assert.deepEqual(result.manifest.sessions.s1, { sha256: sha('a'), size: 100, title: 'Held title' });
  assert.deepEqual(result.manifest.files['docs/a.md'], { sha256: sha('c'), size: 10 });
  assert.equal(result.tombstones.sessions.s1, undefined);
  assert.equal(result.tombstones.files['docs/a.md'], undefined);
  // `old.txt` was known before, is absent now and was NOT skipped -> local deletion.
  assert.deepEqual(result.tombstones.files['old.txt'], { at: NOW, sha256: sha('d'), size: 20 });
});

test('planLocalManifest tombstones local deletions, clears tombstones when records reappear, and never tombstones skipped records', () => {
  const previous = {
    sessions: {
      keep: { sha256: sha('a'), size: 1 },
      gone: { sha256: sha('b'), size: 2 },
      bad: { sha256: sha('c'), size: 3 },
    },
    files: {
      'keep.txt': { sha256: sha('d'), size: 4 },
      'gone.txt': { sha256: sha('e'), size: 5 },
    },
  };
  const tombstones = {
    sessions: {
      keep: { at: '2026-01-01T00:00:00.000Z', sha256: sha('a'), size: 1 },
      restored: { at: '2026-01-01T00:00:00.000Z', sha256: sha('f'), size: 6 },
    },
    files: {
      'keep.txt': { at: '2026-01-01T00:00:00.000Z' },
      'restored.txt': { at: '2026-01-01T00:00:00.000Z' },
    },
  };
  const scan = {
    sessions: [
      { id: 'keep', sha256: sha('a'), size: 1 },
      { id: 'restored', sha256: sha('f'), size: 6 },
    ],
    files: [
      { path: 'keep.txt', sha256: sha('d'), size: 4 },
      { path: 'restored.txt', sha256: sha('e'), size: 5 },
    ],
    skipped: [{ kind: 'session', id: 'bad', reason: 'unreadable' }],
  };
  const result = planLocalManifest({ scan, previous, tombstones, syncFiles: true, now: NOW });
  // Deleted records get tombstones with the old hash/size.
  assert.deepEqual(result.tombstones.sessions.gone, { at: NOW, sha256: sha('b'), size: 2 });
  assert.deepEqual(result.tombstones.files['gone.txt'], { at: NOW, sha256: sha('e'), size: 5 });
  // Skipped record is carried forward from previous and NOT tombstoned.
  assert.deepEqual(result.manifest.sessions.bad, { sha256: sha('c'), size: 3 });
  assert.equal(result.tombstones.sessions.bad, undefined);
  // Reappeared records clear their tombstones.
  assert.equal(result.tombstones.sessions.keep, undefined);
  assert.equal(result.tombstones.sessions.restored, undefined);
  assert.equal(result.tombstones.files['keep.txt'], undefined);
  assert.equal(result.tombstones.files['restored.txt'], undefined);
});

test('planLocalManifest keeps a tombstone for a local deletion that is not in the previous manifest', () => {
  // A tombstone from an earlier deletion (record had already left the manifest)
  // persists until the record reappears locally.
  const result = planLocalManifest({
    scan: { sessions: [], files: [], skipped: [] },
    previous: { sessions: {}, files: {} },
    tombstones: {
      sessions: { old: { at: '2026-01-01T00:00:00.000Z' } },
      files: { 'old.txt': { at: '2026-01-01T00:00:00.000Z' } },
    },
    syncFiles: true,
    now: NOW,
  });
  assert.deepEqual(result.tombstones.sessions.old, { at: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual(result.tombstones.files['old.txt'], { at: '2026-01-01T00:00:00.000Z' });
});

test('planLocalManifest with syncFiles off carries forward previous file entries and creates no file tombstones', () => {
  const previous = {
    sessions: { s1: { sha256: sha('a'), size: 1 } },
    files: {
      'a.txt': { sha256: sha('b'), size: 2 },
      'b.txt': { sha256: sha('c'), size: 3 },
    },
  };
  const result = planLocalManifest({
    scan: { sessions: [{ id: 's1', sha256: sha('a'), size: 1 }], files: [], skipped: [] },
    previous,
    tombstones: { sessions: {}, files: { 'old.txt': { at: '2026-01-01T00:00:00.000Z' } } },
    syncFiles: false,
    now: NOW,
  });
  assert.deepEqual(result.manifest.files, {
    'a.txt': { sha256: sha('b'), size: 2 },
    'b.txt': { sha256: sha('c'), size: 3 },
  });
  // No new tombstone for the files absent from the (file-less) scan; the
  // pre-existing tombstone is kept.
  assert.deepEqual(result.tombstones.files, { 'old.txt': { at: '2026-01-01T00:00:00.000Z' } });
  assert.deepEqual(result.manifest.sessions, { s1: { sha256: sha('a'), size: 1 } });
});

test('planLocalManifest reuses a previous title only when the content hash is unchanged', () => {
  const previous = {
    sessions: {
      same: { sha256: sha('a'), size: 1, title: 'Previous title' },
      changed: { sha256: sha('b'), size: 2, title: 'Stale title' },
    },
    files: {},
  };
  const scan = {
    sessions: [
      { id: 'same', sha256: sha('a'), size: 1 },
      { id: 'changed', sha256: sha('c'), size: 3 },
    ],
    files: [],
    skipped: [],
  };
  const result = planLocalManifest({ scan, previous, tombstones: {}, syncFiles: true, now: NOW });
  assert.equal(result.manifest.sessions.same.title, 'Previous title');
  assert.equal(result.manifest.sessions.changed.title, undefined);
  // A fresh hint wins over the previous title.
  const retitled = planLocalManifest({
    scan,
    previous,
    tombstones: {},
    syncFiles: true,
    titles: { changed: 'New title' },
    now: NOW,
  });
  assert.equal(retitled.manifest.sessions.changed.title, 'New title');
});

// ---------------------------------------------------------------------------
// planPull
// ---------------------------------------------------------------------------

function catalogState() {
  return {
    sessions: {
      // Multiple catalog versions, but only one client currently holds a hash:
      // must auto-pull the current one.
      's-updated': {
        [sha('a')]: { size: 10, addedAt: '2026-12-20T00:00:00.000Z', title: 'Old title' },
        [sha('b')]: { size: 12, addedAt: '2026-12-21T00:00:00.000Z', title: 'Current title' },
      },
      // Two clients hold different current hashes -> ambiguous.
      's-diverged': {
        [sha('c')]: { size: 20, addedAt: '2026-12-20T00:00:00.000Z' },
        [sha('d')]: { size: 21, addedAt: '2026-12-21T00:00:00.000Z' },
      },
      // Catalog-only orphan (neither client holds it) -> never pulled.
      's-orphan': {
        [sha('e')]: { size: 30, addedAt: '2026-12-20T00:00:00.000Z' },
      },
      // Locally present -> not pulled.
      's-local': {
        [sha('f')]: { size: 40, addedAt: '2026-12-20T00:00:00.000Z' },
      },
      // Tombstoned -> not pulled even though one client holds it.
      's-deleted': {
        [sha('1')]: { size: 50, addedAt: '2026-12-20T00:00:00.000Z' },
      },
    },
    files: {
      'docs/updated.md': {
        [sha('3')]: { size: 100, addedAt: '2026-12-20T00:00:00.000Z' },
        [sha('4')]: { size: 101, addedAt: '2026-12-21T00:00:00.000Z' },
      },
      'docs/diverged.md': {
        [sha('5')]: { size: 200, addedAt: '2026-12-20T00:00:00.000Z' },
        [sha('6')]: { size: 201, addedAt: '2026-12-21T00:00:00.000Z' },
      },
      'docs/orphan.md': {
        [sha('7')]: { size: 300, addedAt: '2026-12-20T00:00:00.000Z' },
      },
      'docs/local.md': {
        [sha('8')]: { size: 400, addedAt: '2026-12-20T00:00:00.000Z' },
      },
      'docs/deleted.md': {
        [sha('9')]: { size: 500, addedAt: '2026-12-20T00:00:00.000Z' },
      },
    },
  };
}

const CLIENTS = {
  'client-a': {
    sessions: {
      's-updated': { sha256: sha('b'), size: 12, title: 'Current title' },
      's-diverged': { sha256: sha('c'), size: 20 },
      's-local': { sha256: sha('f'), size: 40 },
      's-deleted': { sha256: sha('1'), size: 50 },
      // Held by a client manifest but absent from the catalog (corrupt/partial
      // server state): cannot be fetched -> skipped, never fetched blindly.
      's-client-only': { sha256: sha('2'), size: 60 },
    },
    files: {
      'docs/updated.md': { sha256: sha('4'), size: 101 },
      'docs/diverged.md': { sha256: sha('5'), size: 200 },
      'docs/local.md': { sha256: sha('8'), size: 400 },
      'docs/deleted.md': { sha256: sha('9'), size: 500 },
    },
  },
  'client-b': {
    sessions: {
      's-diverged': { sha256: sha('d'), size: 21 },
      // Also references s-updated with the same current hash: still one distinct hash.
      's-updated': { sha256: sha('b'), size: 12 },
    },
    files: {
      'docs/diverged.md': { sha256: sha('6'), size: 201 },
      'docs/updated.md': { sha256: sha('4'), size: 101 },
    },
  },
};

test('planPull auto-pulls the single distinct current hash even when the catalog has older versions', () => {
  const result = planPull({
    catalog: catalogState(),
    clients: CLIENTS,
    localManifest: {
      sessions: { 's-local': { sha256: sha('f'), size: 40 } },
      files: { 'docs/local.md': { sha256: sha('8'), size: 400 } },
    },
    tombstones: {
      sessions: { 's-deleted': { at: NOW } },
      files: { 'docs/deleted.md': { at: NOW } },
    },
    syncFiles: true,
  });
  assert.deepEqual(
    result.pulls.sessions.map((entry) => entry.id),
    ['s-updated'],
  );
  assert.deepEqual(result.pulls.sessions[0], {
    id: 's-updated',
    sha256: sha('b'),
    size: 12,
    title: 'Current title',
  });
  assert.deepEqual(
    result.pulls.files.map((entry) => entry.path),
    ['docs/updated.md'],
  );
  assert.deepEqual(result.pulls.files[0], { path: 'docs/updated.md', sha256: sha('4'), size: 101 });
  // Diverged current hashes -> ambiguous, never pulled.
  assert.deepEqual(result.ambiguous.sessions, ['s-diverged']);
  assert.deepEqual(result.ambiguous.files, ['docs/diverged.md']);
  // Tombstoned + orphan + missing-from-catalog + local-present are reported/skipped correctly.
  const reasons = new Map(result.skipped.map((entry) => [`${entry.kind}:${entry.id ?? entry.path}`, entry.reason]));
  assert.equal(reasons.get('session:s-deleted'), 'tombstoned');
  assert.equal(reasons.get('file:docs/deleted.md'), 'tombstoned');
  assert.equal(reasons.get('session:s-orphan'), 'orphan');
  assert.equal(reasons.get('file:docs/orphan.md'), 'orphan');
  assert.equal(reasons.get('session:s-client-only'), 'not-in-catalog');
  assert.equal(reasons.get('session:s-local'), undefined);
  assert.equal(reasons.get('file:docs/local.md'), undefined);
  assert.ok(
    !result.pulls.sessions.some(
      (entry) => entry.id === 's-diverged' || entry.id === 's-deleted' || entry.id === 's-orphan' || entry.id === 's-client-only',
    ),
  );
});

test('planPull ignores catalog-only history and does not pull records nobody currently holds', () => {
  const catalog = {
    sessions: {
      old: {
        [sha('a')]: { size: 1, addedAt: '2026-12-01T00:00:00.000Z' },
        [sha('b')]: { size: 2, addedAt: '2026-12-02T00:00:00.000Z' },
      },
    },
    files: { 'old.txt': { [sha('c')]: { size: 3, addedAt: '2026-12-01T00:00:00.000Z' } } },
  };
  const result = planPull({
    catalog,
    clients: { 'client-a': { sessions: {}, files: {} } },
    localManifest: { sessions: {}, files: {} },
    tombstones: {},
    syncFiles: true,
  });
  assert.deepEqual(result.pulls, { sessions: [], files: [] });
  assert.deepEqual(result.ambiguous, { sessions: [], files: [] });
  assert.deepEqual(
    result.skipped.map((entry) => `${entry.kind}:${entry.id ?? entry.path}:${entry.reason}`).sort(),
    ['file:old.txt:orphan', 'session:old:orphan'],
  );
});

test('planPull keeps held locally-invalid records and skips all file planning when syncFiles is off', () => {
  const result = planPull({
    catalog: catalogState(),
    clients: CLIENTS,
    localManifest: { sessions: { 's-local': { sha256: sha('f'), size: 40 } }, files: {} },
    tombstones: { sessions: { 's-deleted': { at: NOW } } },
    held: { sessions: ['s-updated'], files: ['docs/updated.md'] },
    syncFiles: false,
  });
  assert.deepEqual(result.pulls.sessions, []);
  assert.deepEqual(result.pulls.files, []);
  assert.deepEqual(result.ambiguous.files, []);
  assert.deepEqual(result.ambiguous.sessions, ['s-diverged']);
  assert.ok(!result.skipped.some((entry) => entry.kind === 'file'));
  // No pull for the locally held (invalid/unreadable) session.
  assert.ok(!result.pulls.sessions.some((entry) => entry.id === 's-updated'));
});

test('planPull skips quarantined (rejected) remote sessions for the same hash and retries a changed hash', () => {
  const catalog = {
    sessions: {
      's-bad': {
        [sha('a')]: { size: 10, addedAt: '2026-12-22T00:00:00.000Z' },
        [sha('b')]: { size: 12, addedAt: '2026-12-22T01:00:00.000Z' },
      },
      's-good': { [sha('c')]: { size: 20, addedAt: '2026-12-22T00:00:00.000Z' } },
    },
    files: {},
  };
  const clients = {
    'client-a': {
      sessions: {
        's-bad': { sha256: sha('a'), size: 10 },
        's-good': { sha256: sha('c'), size: 20 },
      },
      files: {},
    },
  };
  const rejected = {
    sessions: {
      's-bad': {
        sha256: sha('a'),
        reason: 'current-generation delivery marker names the wrong Session',
        at: '2026-12-22T02:00:00.000Z',
      },
    },
  };
  const same = planPull({
    catalog,
    clients,
    localManifest: { sessions: {}, files: {} },
    tombstones: {},
    rejected,
    syncFiles: true,
  });
  assert.deepEqual(same.pulls.sessions.map((entry) => entry.id), ['s-good']);
  assert.deepEqual(same.skipped, [
    {
      kind: 'session',
      id: 's-bad',
      reason: 'rejected',
      detail: 'current-generation delivery marker names the wrong Session',
    },
  ]);
  assert.deepEqual(same.ambiguous, { sessions: [], files: [] });

  // Remote hash changes (the holder now has a different hash) -> retried.
  const changedClients = {
    'client-a': {
      sessions: {
        's-bad': { sha256: sha('b'), size: 12 },
        's-good': { sha256: sha('c'), size: 20 },
      },
      files: {},
    },
  };
  const retried = planPull({
    catalog,
    clients: changedClients,
    localManifest: { sessions: {}, files: {} },
    tombstones: {},
    rejected,
    syncFiles: true,
  });
  assert.deepEqual(retried.pulls.sessions.map((entry) => entry.id).sort(), ['s-bad', 's-good']);
  assert.equal(retried.pulls.sessions.find((entry) => entry.id === 's-bad').sha256, sha('b'));
  assert.equal(retried.skipped.length, 0);

  // Tombstone still wins over rejected; a locally-present record is neither
  // pulled nor reported as rejected.
  const tombstoned = planPull({
    catalog,
    clients,
    localManifest: { sessions: {}, files: {} },
    tombstones: { sessions: { 's-bad': { at: NOW } } },
    rejected,
    syncFiles: true,
  });
  assert.ok(tombstoned.skipped.some((entry) => entry.id === 's-bad' && entry.reason === 'tombstoned'));
  assert.ok(!tombstoned.skipped.some((entry) => entry.reason === 'rejected'));
  const local = planPull({
    catalog,
    clients,
    localManifest: { sessions: { 's-bad': { sha256: sha('a'), size: 10 } }, files: {} },
    tombstones: {},
    rejected,
    syncFiles: true,
  });
  assert.ok(!local.skipped.some((entry) => entry.id === 's-bad'));
  assert.ok(!local.pulls.sessions.some((entry) => entry.id === 's-bad'));
});

test('planPull reports no pulls when the catalog is empty', () => {
  const result = planPull({
    catalog: { sessions: {}, files: {} },
    clients: {},
    localManifest: { sessions: {}, files: {} },
    tombstones: {},
    syncFiles: true,
  });
  assert.deepEqual(result, { pulls: { sessions: [], files: [] }, ambiguous: { sessions: [], files: [] }, skipped: [] });
});

// ---------------------------------------------------------------------------
// planUpload
// ---------------------------------------------------------------------------

test('planUpload lists local records whose hash is absent from the catalog (including new versions)', () => {
  const localManifest = {
    sessions: {
      's-new': { sha256: sha('a'), size: 10, title: 'New' },
      's-same': { sha256: sha('b'), size: 20 },
      's-v2': { sha256: sha('c'), size: 30 },
    },
    files: {
      'new.txt': { sha256: sha('d'), size: 40 },
      'same.txt': { sha256: sha('e'), size: 50 },
      'v2.txt': { sha256: sha('f'), size: 60 },
    },
  };
  const catalog = {
    sessions: {
      's-same': { [sha('b')]: { size: 20, addedAt: NOW } },
      's-v2': { [sha('9')]: { size: 31, addedAt: NOW } },
    },
    files: {
      'same.txt': { [sha('e')]: { size: 50, addedAt: NOW } },
      'v2.txt': { [sha('8')]: { size: 61, addedAt: NOW } },
    },
  };
  const plan = planUpload({ localManifest, catalog, syncFiles: true });
  assert.deepEqual(
    plan.sessions.map((entry) => entry.id).sort(),
    ['s-new', 's-v2'],
  );
  assert.deepEqual(plan.sessions.find((entry) => entry.id === 's-new'), {
    id: 's-new',
    sha256: sha('a'),
    size: 10,
    title: 'New',
  });
  assert.deepEqual(
    plan.files.map((entry) => entry.path).sort(),
    ['new.txt', 'v2.txt'],
  );
  // Files are not planned when the file toggle is off.
  const noFiles = planUpload({ localManifest, catalog, syncFiles: false });
  assert.deepEqual(noFiles.files, []);
  assert.equal(noFiles.sessions.length, 2);
});

// ---------------------------------------------------------------------------
// planAttachments
// ---------------------------------------------------------------------------

test('planAttachments builds manifest/uploads/fetches/missing from refs, local presence, and catalog', () => {
  const a = sha('a');
  const b = sha('b');
  const c = sha('c');
  const d = sha('d');
  const refs = [
    { sha256: a, size: 10, sessions: ['s1'] }, // local present, absent from catalog -> upload
    { sha256: b, size: 20, sessions: ['s2', 's1'] }, // local present, in catalog -> manifest only
    { sha256: c, size: 30, sessions: ['s1'] }, // missing locally, in catalog -> fetch
    { sha256: d, size: 40, sessions: ['s3'] }, // missing locally, absent from catalog -> missing
    { sha256: d, size: 40, sessions: ['s1'] }, // duplicate sha is ignored
  ];
  const local = { [a]: { size: 10 }, [b]: { size: 20 } };
  const catalog = {
    [b]: { size: 20, addedAt: NOW },
    [c]: { size: 30, addedAt: NOW },
  };
  const plan = planAttachments({ refs, local, catalog });
  assert.deepEqual(plan.manifest, { [a]: { size: 10 }, [b]: { size: 20 } });
  assert.deepEqual(plan.upload, [{ sha256: a, size: 10 }]);
  assert.deepEqual(plan.toFetch, [{ sha256: c, size: 30, sessions: ['s1'] }]);
  assert.deepEqual(plan.missing, [{ sha256: d, size: 40, sessions: ['s3'] }]);

  // Empty / malformed inputs never throw and produce empty plans.
  assert.deepEqual(planAttachments({}), { manifest: {}, toFetch: [], missing: [], upload: [] });
  assert.deepEqual(planAttachments({ refs: [{ sha256: 'nope' }, null] }), {
    manifest: {},
    toFetch: [],
    missing: [],
    upload: [],
  });

  // Local presence without a size hint uses the local verified size; manifest
  // keys are sorted deterministically.
  const unsized = planAttachments({
    refs: [
      { sha256: b, sessions: ['s2'] },
      { sha256: a, sessions: ['s1'] },
    ],
    local: { [a]: { size: 11 }, [b]: { size: 22 } },
    catalog: {},
  });
  assert.deepEqual(Object.keys(unsized.manifest), [a, b]);
  assert.deepEqual(unsized.manifest, { [a]: { size: 11 }, [b]: { size: 22 } });
  assert.deepEqual(unsized.upload.map((entry) => entry.sha256), [a, b]);
});

// ---------------------------------------------------------------------------
// buildServerStatus
// ---------------------------------------------------------------------------

test('buildServerStatus maps helper state to the status.server contract and marks self', () => {
  const raw = {
    schema: 'dsh-lan-sync/state@1',
    helperVersion: '1.2.3',
    channel: 'default',
    clients: {
      'client-b': {
        name: 'B machine',
        platform: 'linux',
        workspaceTitle: 'Work',
        updatedAt: '2026-12-22T09:00:00.000Z',
        sessions: { s1: { sha256: sha('a'), size: 1 } },
        files: { 'a.txt': { sha256: sha('b'), size: 2 } },
      },
      'client-a': {
        name: 'A machine',
        platform: 'win32',
        workspaceTitle: 'Work',
        updatedAt: '2026-12-22T10:00:00.000Z',
        sessions: { s1: { sha256: sha('a'), size: 1 }, s2: { sha256: sha('c'), size: 3 } },
        files: { 'b.txt': { sha256: sha('d'), size: 4 } },
        attachments: { [sha('e')]: { size: 4 } },
      },
    },
    catalog: {
      sessions: {
        s1: {
          [sha('a')]: { size: 1, addedAt: '2026-12-20T00:00:00.000Z' },
          [sha('c')]: { size: 3, addedAt: '2026-12-21T00:00:00.000Z', title: 'Session two' },
        },
        s2: { [sha('c')]: { size: 3, addedAt: '2026-12-21T00:00:00.000Z' } },
      },
      files: { 'a.txt': { [sha('b')]: { size: 2, addedAt: '2026-12-20T00:00:00.000Z' } } },
      attachments: { [sha('e')]: { size: 4, addedAt: '2026-12-21T00:00:00.000Z' } },
    },
    suggestions: {
      ready: true,
      sessions: [
        {
          id: 's2',
          title: 'Session two',
          size: 3,
          versions: [{ sha256: sha('c'), size: 3, addedAt: '2026-12-21T00:00:00.000Z' }],
          clients: [],
        },
      ],
      files: [{ path: 'a.txt', size: 2, versions: [{ sha256: sha('b'), size: 2, addedAt: '2026-12-20T00:00:00.000Z' }], clients: [] }],
    },
    stats: {
      clients: 2,
      sessions: 2,
      files: 1,
      attachments: 1,
      attachmentBytes: 4,
      sessionVersions: 3,
      fileVersions: 1,
      objects: 4,
      bytes: 10,
    },
  };
  const server = buildServerStatus(raw, { selfClientId: 'client-a', checkedAt: '2026-12-22T10:01:00.000Z' });
  assert.equal(server.connected, true);
  assert.equal(server.checkedAt, '2026-12-22T10:01:00.000Z');
  assert.equal(server.error, null);
  assert.equal(server.channel, 'default');
  assert.equal(server.helperVersion, '1.2.3');
  assert.deepEqual(
    server.clients.map((client) => [client.clientId, client.isSelf, client.sessions, client.files]),
    [
      ['client-a', true, 2, 1],
      ['client-b', false, 1, 1],
    ],
  );
  assert.equal(server.clients[0].name, 'A machine');
  assert.equal(server.clients[0].workspaceTitle, 'Work');
  assert.equal(server.clients[0].updatedAt, '2026-12-22T10:00:00.000Z');
  assert.deepEqual(server.totals, {
    sessions: 2,
    files: 1,
    attachments: 1,
    sessionVersions: 3,
    fileVersions: 1,
    objects: 4,
    bytes: 10,
  });
  assert.equal(server.clients[0].attachments, 1);
  assert.equal(server.clients[1].attachments, 0);
  assert.equal(server.suggestions.ready, true);
  assert.deepEqual(server.suggestions.sessions[0], {
    id: 's2',
    title: 'Session two',
    size: 3,
    versions: [{ sha256: sha('c'), size: 3, addedAt: '2026-12-21T00:00:00.000Z' }],
    clients: [],
  });
  assert.deepEqual(server.suggestions.files[0], {
    path: 'a.txt',
    size: 2,
    versions: [{ sha256: sha('b'), size: 2, addedAt: '2026-12-20T00:00:00.000Z' }],
    clients: [],
  });
});

test('buildServerStatus derives totals from the catalog when helper stats are absent, and handles errors/malformed state', () => {
  const raw = {
    clients: {},
    catalog: {
      sessions: {
        s1: {
          [sha('a')]: { size: 5, addedAt: NOW },
          [sha('b')]: { size: 7, addedAt: NOW },
        },
      },
      files: { 'x': { [sha('c')]: { size: 11, addedAt: NOW } } },
      attachments: { [sha('e')]: { size: 4, addedAt: NOW } },
    },
  };
  const server = buildServerStatus(raw, { selfClientId: 'self' });
  assert.deepEqual(server.totals, {
    sessions: 1,
    files: 1,
    attachments: 1,
    sessionVersions: 2,
    fileVersions: 1,
    objects: 4,
    bytes: 27,
  });
  assert.deepEqual(server.suggestions, { ready: false, sessions: [], files: [] });
  assert.equal(server.error, null);

  const failed = buildServerStatus(null, {
    selfClientId: 'self',
    checkedAt: NOW,
    error: { code: 'ssh-failed', message: 'connection refused' },
    channel: 'default',
  });
  assert.equal(failed.connected, false);
  assert.equal(failed.checkedAt, NOW);
  assert.deepEqual(failed.error, { code: 'ssh-failed', message: 'connection refused' });
  assert.equal(failed.channel, 'default');
  assert.equal(failed.helperVersion, null);
  assert.deepEqual(failed.clients, []);
  assert.deepEqual(failed.totals, { sessions: 0, files: 0, attachments: 0, sessionVersions: 0, fileVersions: 0, objects: 0, bytes: 0 });
  assert.deepEqual(failed.suggestions, { ready: false, sessions: [], files: [] });

  // Malformed server payloads never throw; they become an empty connected view
  // (only an explicit error/null means disconnected).
  const malformed = buildServerStatus({ clients: 'nope', catalog: { sessions: [] }, suggestions: 42 }, { selfClientId: 'x' });
  assert.equal(malformed.connected, true);
  assert.deepEqual(malformed.clients, []);
  assert.deepEqual(malformed.suggestions, { ready: false, sessions: [], files: [] });

  const unchecked = buildServerStatus(null, { selfClientId: 'self' });
  assert.equal(unchecked.connected, false);
  assert.deepEqual(unchecked.error, { code: 'not-checked', message: '尚未连接 SSH 服务端。' });
});
