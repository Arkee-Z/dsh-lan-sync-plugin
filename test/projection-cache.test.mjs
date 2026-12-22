/**
 * Projection-cache priming + warm-up tests (adapter level).
 *
 * Covers:
 *  - importSession primes the DSH projection cache with
 *    `sessionProjectionCache.coldSnapshot(storedHeader, inheritedEventCount,
 *    events)` BEFORE workspace.attachSession, with an identity matching DSH
 *    (header.version/createdAt/cwd/isSeeded + exact inherited cut);
 *  - seeded logs pass the inherited cut; the installed cwd (workspace path) is
 *    the identity witness, not the remote cwd;
 *  - priming is fail-soft (a throwing cache or a missing service never blocks
 *    attach/import);
 *  - the idempotent existing-artifact branch also primes a missing row;
 *  - warmProjectionCache primes missing rows for all valid workspace sessions
 *    (including a seeded session with an inherited cut), skips already-cached
 *    sessions, skips invalid logs, re-primes an identity-mismatched record, and
 *    is a no-op without the cache service.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { FakeProjectionCache, makeDshFixture, silentLogger } from './support/hub-fixture.mjs';

const T = 1_700_000_600_000;

function ev(type, seq, data, extra = {}) {
  return { type, seq, time: T + seq, data, ...extra };
}

function userMessage(seq, text = 'prompt') {
  return ev(
    'user/message',
    seq,
    { id: `m${seq}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
    { surfaceOp: 'append' },
  );
}

/** Build a valid remote log text (unseeded or seeded child). */
function remoteSessionText({
  id,
  cwd = '/work/remote-workspace',
  isSeeded = false,
  parentSession = undefined,
  title = 'Remote title',
  createdAt = T,
}) {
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
  const events = [];
  let seq = 0;
  events.push(ev('turn/start', seq++, { turn: 1 }));
  if (isSeeded) {
    events.push(userMessage(seq++, 'inherited prompt'));
    events.push(ev('session/end-seed', seq++, { inherited: true }));
    events.push(userMessage(seq++, 'child prompt'));
  } else {
    events.push(userMessage(seq++, 'remote prompt'));
  }
  events.push(ev('session/title', seq++, { title, messageSeqs: [], source: { kind: 'user' } }));
  events.push(ev('turn/end', seq++, { turn: 1, reason: { kind: 'completed' } }));
  return `${JSON.stringify(header)}\n${events.map((event) => JSON.stringify(event)).join('\n')}\n`;
}

async function setup(t, options = {}) {
  const cache = options.cache ?? new FakeProjectionCache();
  const fixture = await makeDshFixture('dsh-hub-projcache-', {
    projectionCache: cache,
    projectionPrimeWaitMs: options.waitMs ?? 500,
  });
  t.after(() => fixture.dispose());
  const workspace = await fixture.addWorkspace({ id: 'ws-1', title: 'Projection WS', path: join(fixture.home, 'workspace') });
  return { cache, fixture, workspace };
}

// ---------------------------------------------------------------------------
// importSession priming
// ---------------------------------------------------------------------------

test('importSession primes the projection cache with the installed header before attaching the workspace', async (t) => {
  const { cache, fixture, workspace } = await setup(t);
  const order = [];
  const originalCold = cache.coldSnapshot.bind(cache);
  cache.coldSnapshot = (...args) => {
    order.push(`cold:${args[0].id}`);
    return originalCold(...args);
  };
  const originalAttach = workspace.attachSession.bind(workspace);
  workspace.attachSession = async (id) => {
    order.push(`attach:${id}`);
    return originalAttach(id);
  };

  const text = remoteSessionText({ id: 'session-imported', cwd: '/work/other-machine', title: 'Imported title', createdAt: T + 10 });
  const result = await fixture.adapter.importSession('ws-1', { id: 'session-imported', text, kind: 'remote', replace: false });
  assert.equal(result.imported, true);

  // Priming happened before the workspace attach.
  assert.deepEqual(order, ['cold:session-imported', 'attach:session-imported']);
  assert.equal(cache.calls.length, 1);
  const call = cache.calls[0];
  // Identity: DSH lifecycle fields from the *installed* header; cwd is the
  // workspace path (rewritten from the remote cwd), isSeeded false, cut 0.
  assert.equal(call.header.id, 'session-imported');
  assert.equal(call.header.version, 4);
  assert.equal(call.header.createdAt, T + 10);
  assert.equal(call.header.cwd, workspace.path);
  assert.equal(call.header.isSeeded, false);
  assert.equal(call.inheritedEventCount, 0);
  assert.equal(call.events.length, 4);
  assert.ok(call.events.some((event) => event.type === 'session/title' && event.data.title === 'Imported title'));
  // The write-back was awaited until the row is visible to listing reads.
  const record = cache.records.get('session-imported');
  assert.ok(record, 'cache row must be visible when importSession resolves');
  assert.equal(record.title, 'Imported title');
  assert.equal(record.header.cwd, workspace.path);
  // Listing-style cached view matches the header and carries the title.
  const block = cache.cachedSnapshot(record.header);
  assert.equal(block.values.title, 'Imported title');
  assert.equal(block.values.sessionListMetadata.blank, false);
});

test('importSession of a seeded child passes the exact inherited cut and installs cwd=workspace path', async (t) => {
  const { cache, fixture, workspace } = await setup(t);
  const text = remoteSessionText({
    id: 'session-seeded-import',
    cwd: '/work/parent-machine',
    isSeeded: true,
    parentSession: 'session-parent',
    title: 'Seeded import',
    createdAt: T + 20,
  });
  // Events: start 0, inherited user 1, end-seed 2, child user 3, title 4, end 5
  // -> inherited cut = 2.
  const result = await fixture.adapter.importSession('ws-1', { id: 'session-seeded-import', text, kind: 'remote', replace: false });
  assert.equal(result.imported, true);
  assert.equal(cache.calls.length, 1);
  const call = cache.calls[0];
  assert.equal(call.header.isSeeded, true);
  assert.equal(call.header.parentSession, 'session-parent');
  assert.equal(call.header.cwd, workspace.path);
  assert.equal(call.inheritedEventCount, 2);
  assert.equal(call.events[2].type, 'session/end-seed');
  assert.equal(cache.records.get('session-seeded-import').inheritedEventCount, 2);
  // The local read preserves the inherited cut and the installed cwd.
  const storedRecord = cache.records.get('session-seeded-import');
  assert.equal(cache.cachedSnapshot(storedRecord.header, ['title']).values.title, 'Seeded import');
});

test('projection-cache priming is fail-soft: a throwing coldSnapshot never blocks import or attach', async (t) => {
  const cache = new FakeProjectionCache();
  const fixture = await makeDshFixture('dsh-hub-projcache-fail-', { projectionCache: cache, projectionPrimeWaitMs: 50 });
  t.after(() => fixture.dispose());
  const workspace = await fixture.addWorkspace({ id: 'ws-1', path: join(fixture.home, 'workspace') });
  const warnings = [];
  fixture.adapter.logger = { debug() {}, info() {}, warn: (message) => warnings.push(message), error() {} };
  cache.failNext = 1;

  const text = remoteSessionText({ id: 'session-failsoft', title: 'Fail-soft' });
  const result = await fixture.adapter.importSession('ws-1', { id: 'session-failsoft', text, kind: 'remote', replace: false });
  assert.equal(result.imported, true);
  assert.ok(workspace.sessionIds.includes('session-failsoft'));
  assert.equal(cache.records.has('session-failsoft'), false);
  assert.ok(warnings.some((message) => message.includes('projection cache priming failed for session "session-failsoft"')));
  // The artifact is still readable despite the missing cache row.
  const read = await fixture.adapter.readSession('ws-1', 'session-failsoft');
  assert.equal(read.text.includes('"id":"session-failsoft"'), true);
});

test('the idempotent existing-artifact import branch primes a missing cache row from the stored header', async (t) => {
  const { cache, fixture, workspace } = await setup(t);
  await fixture.addSession(workspace, { id: 'session-existing', prompt: 'existing prompt', title: 'Existing title' });
  assert.equal(cache.records.size, 0);
  const normalized = await fixture.readSessionText('session-existing', workspace.path);
  const result = await fixture.adapter.importSession('ws-1', {
    id: 'session-existing',
    text: normalized,
    kind: 'remote',
    replace: false,
  });
  assert.equal(result.imported, false);
  assert.equal(result.exists, true);
  assert.equal(cache.calls.length, 1);
  // The stored header (with cwd) is the identity witness, not the normalized
  // text header (which has no cwd).
  assert.equal(cache.calls[0].header.id, 'session-existing');
  assert.equal(cache.calls[0].header.cwd, workspace.path);
  assert.equal(cache.records.get('session-existing').title, 'Existing title');
});

// ---------------------------------------------------------------------------
// warmProjectionCache
// ---------------------------------------------------------------------------

test('warmProjectionCache primes only missing valid sessions, handles seeded cuts, skips invalid logs, and detects identity mismatches', async (t) => {
  const { cache, fixture, workspace } = await setup(t);
  // s1: valid unseeded; s2: valid seeded child (cut at seq 2); s3: valid unseeded;
  // s-bad: header-only seeded stub (invalid -> skipped by the scan).
  await fixture.addSession(workspace, { id: 'session-warm-s1', prompt: 'one', title: 'First warm' });
  await fixture.addSession(workspace, {
    id: 'session-warm-s2',
    isSeeded: true,
    parentSession: 'session-parent',
    title: 'Seeded warm',
    events: [
      ev('turn/start', 0, { turn: 1 }),
      userMessage(1, 'inherited'),
      ev('session/end-seed', 2, { inherited: true }),
      userMessage(3, 'child'),
      ev('session/title', 4, { title: 'Seeded warm', messageSeqs: [], source: { kind: 'user' } }),
      ev('turn/end', 5, { turn: 1, reason: { kind: 'completed' } }),
    ],
  });
  await fixture.addSession(workspace, { id: 'session-warm-s3', prompt: 'three', title: 'Third warm' });
  await fixture.addSession(workspace, { id: 'session-warm-bad', isSeeded: true, events: [], prompt: 'bad' });

  const scan = await fixture.adapter.scanWorkspace('ws-1', { syncFiles: false });
  assert.deepEqual(
    scan.sessions.map((session) => session.id).sort(),
    ['session-warm-s1', 'session-warm-s2', 'session-warm-s3'],
  );
  assert.ok(scan.skipped.some((entry) => entry.kind === 'session' && entry.id === 'session-warm-bad'));
  // Scan exposes the stored header + exact inherited cut for priming without a re-read.
  const s2Scan = scan.sessions.find((session) => session.id === 'session-warm-s2');
  assert.equal(s2Scan.header.cwd, workspace.path);
  assert.equal(s2Scan.inheritedEventCount, 2);

  // Pre-seed a matching cache record for s1 only (as if it was cached earlier).
  const s1Scan = scan.sessions.find((session) => session.id === 'session-warm-s1');
  cache.coldSnapshot(s1Scan.header, 0, []);
  await Promise.resolve();
  await Promise.resolve();
  assert.ok(cache.records.has('session-warm-s1'));
  const callsBefore = cache.calls.length;

  const warmed = await fixture.adapter.warmProjectionCache('ws-1');
  assert.equal(warmed.available, true);
  assert.equal(warmed.scanned, 3);
  assert.equal(warmed.alreadyCached, 1);
  assert.equal(warmed.primed, 2);
  assert.equal(warmed.skipped, 1);
  assert.deepEqual([...warmed.primedIds].sort(), ['session-warm-s2', 'session-warm-s3']);
  assert.deepEqual(warmed.errors, []);
  // Only the missing sessions were actually primed (s1 was skipped without a read).
  const newCalls = cache.calls.slice(callsBefore);
  assert.deepEqual(newCalls.map((call) => call.header.id).sort(), ['session-warm-s2', 'session-warm-s3']);
  for (const call of newCalls) {
    assert.equal(call.header.version, 4);
    assert.equal(call.header.cwd, workspace.path);
    assert.ok(call.events.length > 0);
  }
  const seededCall = newCalls.find((call) => call.header.id === 'session-warm-s2');
  assert.equal(seededCall.header.isSeeded, true);
  assert.equal(seededCall.header.parentSession, 'session-parent');
  assert.equal(seededCall.inheritedEventCount, 2);
  const unseededCall = newCalls.find((call) => call.header.id === 'session-warm-s3');
  assert.equal(unseededCall.inheritedEventCount, 0);
  // Titles are now available to listing reads.
  assert.equal(cache.records.get('session-warm-s2').title, 'Seeded warm');
  assert.equal(cache.records.get('session-warm-s3').title, 'Third warm');

  // Second warm: everything is cached -> no priming calls.
  const callsAfter = cache.calls.length;
  const again = await fixture.adapter.warmProjectionCache('ws-1');
  assert.equal(again.primed, 0);
  assert.equal(again.alreadyCached, 3);
  assert.equal(again.skipped, 1);
  assert.equal(cache.calls.length, callsAfter);

  // A cache record with a mismatched lifecycle (different createdAt) is not
  // accepted by the listing view; warm re-primes it.
  const s3Record = cache.records.get('session-warm-s3');
  cache.records.set('session-warm-s3', {
    ...s3Record,
    header: { ...s3Record.header, createdAt: s3Record.header.createdAt + 1 },
  });
  const mismatched = await fixture.adapter.warmProjectionCache('ws-1');
  assert.equal(mismatched.primed, 1);
  assert.deepEqual(mismatched.primedIds, ['session-warm-s3']);
  assert.equal(mismatched.alreadyCached, 2);
  const s3Scan = scan.sessions.find((session) => session.id === 'session-warm-s3');
  assert.equal(cache.records.get('session-warm-s3').header.createdAt, s3Scan.header.createdAt);
  assert.equal(cache.calls.length, callsAfter + 1);

  // No projection-cache service: warm-up is a no-op that does not scan/throw.
  fixture.adapter.projectionCache = null;
  const unavailable = await fixture.adapter.warmProjectionCache('ws-1');
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.scanned, 0);
  assert.equal(unavailable.primed, 0);
  assert.deepEqual(unavailable.errors, []);
  fixture.adapter.projectionCache = cache;
});

test('warmProjectionCache accepts an explicit scan and an ids filter, and fails soft on a missing workspace', async (t) => {
  const { cache, fixture, workspace } = await setup(t);
  await fixture.addSession(workspace, { id: 'session-filter-1', prompt: 'one', title: 'Filter one' });
  await fixture.addSession(workspace, { id: 'session-filter-2', prompt: 'two', title: 'Filter two' });
  const scan = await fixture.adapter.scanWorkspace('ws-1', { syncFiles: false });
  const filtered = await fixture.adapter.warmProjectionCache('ws-1', { scan, ids: ['session-filter-2'] });
  assert.equal(filtered.primed, 1);
  assert.deepEqual(filtered.primedIds, ['session-filter-2']);
  assert.equal(cache.records.has('session-filter-1'), false);
  assert.equal(cache.records.has('session-filter-2'), true);

  const missing = await fixture.adapter.warmProjectionCache('missing-workspace');
  assert.equal(missing.available, true);
  assert.equal(missing.primed, 0);
  assert.equal(missing.errors.length, 1);
  assert.equal(missing.errors[0].code, 'workspace-not-found');
});
