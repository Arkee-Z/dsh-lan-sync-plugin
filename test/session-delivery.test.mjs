/**
 * Regression tests for DSH v4 `session-log-deepseek/delivery-accepted`
 * validation (mirrors dsh-session-format-v3-to-v4 `validateDeliveryAccepted` /
 * `assertReleasedV4Relationships`).
 *
 * The 2026-12-22 laptop sync pulled `session-sync-*` copies whose header id had
 * been rewritten while the v4 delivery markers still named the original
 * session; DSH rejects such logs with "current-generation delivery marker names
 * the wrong Session". They must be rejected by inspectSessionLog, skipped by
 * the scan, and refused by importSession — while a seeded child's inherited
 * prefix (markers naming an ancestor) stays valid.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { inspectSessionLog } from '../lib/dsh-data.js';
import { makeDshFixture } from './support/hub-fixture.mjs';

const T = 1_700_000_000_000;

function textOf(header, events) {
  return `${JSON.stringify(header)}\n${events.map((event) => JSON.stringify(event)).join('\n')}${events.length ? '\n' : ''}`;
}

function headerOf(overrides = {}) {
  return {
    type: 'session',
    version: 4,
    id: 'session-x',
    createdAt: T,
    cwd: '/ws',
    isSeeded: false,
    delegationDepth: 0,
    ...overrides,
  };
}

function ev(type, seq, data, extra = {}) {
  return { type, seq, time: T + seq, data, ...extra };
}

function delivery(seq, overrides = {}) {
  return ev('session-log-deepseek/delivery-accepted', seq, {
    sessionFormatVersion: 4,
    throughSeq: Math.max(0, seq - 1),
    sessionId: 'session-x',
    ...overrides,
  });
}

function userMessage(seq, label = 'prompt') {
  return ev('user/message', seq, {
    id: 'm1',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: label }],
  }, { surfaceOp: 'append' });
}

// ---------------------------------------------------------------------------
// inspectSessionLog
// ---------------------------------------------------------------------------

test('inspectSessionLog accepts a v4 delivery marker that names the session itself', () => {
  const text = textOf(headerOf(), [ev('turn/start', 0, { turn: 1 }), delivery(1), userMessage(2), ev('turn/end', 3, { turn: 1 })]);
  const result = inspectSessionLog(text);
  assert.equal(result.ok, true);
  assert.equal(result.reason, null);
  assert.equal(result.eventCount, 4);
});

test('inspectSessionLog rejects a rewritten-header copy whose v4 delivery marker names the original session', () => {
  // The laptop `session-sync-*` shape: full history with the header id rewritten
  // to the copy, while the markers still name the original.
  const text = textOf(headerOf({ id: 'session-sync-copy' }), [
    ev('turn/start', 0, { turn: 1 }),
    delivery(1, { sessionId: 'session-original' }),
    userMessage(2, 'full history'),
    delivery(3, { sessionId: 'session-original' }),
    ev('turn/end', 4, { turn: 1 }),
  ]);
  const result = inspectSessionLog(text);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'delivery-mismatch');
  assert.match(result.detail, /current-generation delivery marker names the wrong Session/);
  assert.match(result.detail, /session-original/);
  assert.match(result.detail, /session-sync-copy/);
  assert.equal(result.eventCount, 5);
  assert.equal(result.header.id, 'session-sync-copy');
});

test('seeded child inherited-prefix markers may name an ancestor; markers after the inherited cut must name the child', () => {
  const seededHeader = headerOf({ id: 'session-child', isSeeded: true, parentSession: 'session-parent' });
  const inheritedEndSeed = ev('session/end-seed', 4, { inherited: true });

  // Markers at seq 1 and 2 are inside the inherited prefix (cut = 4) -> exempt,
  // even naming the parent (or another ancestor). Marker at seq 5 names the
  // child -> valid.
  const valid = textOf(seededHeader, [
    ev('turn/start', 0, { turn: 1 }),
    delivery(1, { sessionId: 'session-parent' }),
    delivery(2, { sessionId: 'session-grandparent' }),
    userMessage(3, 'inherited prompt'),
    inheritedEndSeed,
    delivery(5, { sessionId: 'session-child' }),
    userMessage(6, 'child prompt'),
    ev('turn/end', 7, { turn: 1 }),
  ]);
  const validResult = inspectSessionLog(valid);
  assert.equal(validResult.ok, true);
  assert.equal(validResult.inheritedEventCount, 4);

  // A marker after the cut that still names the parent is rejected.
  const staleMarker = textOf(seededHeader, [
    ev('turn/start', 0, { turn: 1 }),
    userMessage(1, 'inherited'),
    delivery(2, { sessionId: 'session-parent' }),
    ev('session/end-seed', 3, { inherited: true }),
    delivery(4, { sessionId: 'session-parent' }),
    userMessage(5, 'child'),
    ev('turn/end', 6, { turn: 1 }),
  ]);
  const staleResult = inspectSessionLog(staleMarker);
  assert.equal(staleResult.ok, false);
  assert.equal(staleResult.reason, 'delivery-mismatch');
  assert.match(staleResult.detail, /seq 4/);
  assert.match(staleResult.detail, /session-parent/);
});

test('the inherited-prefix exemption requires parentSession and a seeded inherited cut', () => {
  // A parentSession header without isSeeded/end-seed has no inherited cut:
  // a marker naming the parent is a mismatch.
  const unseededChild = textOf(headerOf({ id: 'session-child', parentSession: 'session-parent' }), [
    ev('turn/start', 0, { turn: 1 }),
    delivery(1, { sessionId: 'session-parent' }),
    userMessage(2),
    ev('turn/end', 3, { turn: 1 }),
  ]);
  const result = inspectSessionLog(unseededChild);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'delivery-mismatch');

  // Without parentSession even a seeded session does not exempt markers
  // outside... and there is no inherited cut when the marker isn't inherited.
  const seededNoParent = textOf(
    headerOf({ id: 'session-child', isSeeded: true }),
    [ev('turn/start', 0, { turn: 1 }), userMessage(1), delivery(2, { sessionId: 'someone-else' }), ev('session/end-seed', 3, { inherited: true })],
  );
  assert.equal(inspectSessionLog(seededNoParent).reason, 'delivery-mismatch');
});

test('only current-generation (v4) markers are validated; older-generation markers are ignored', () => {
  const v3Marker = textOf(headerOf(), [
    ev('turn/start', 0, { turn: 1 }),
    delivery(1, { sessionFormatVersion: 3, sessionId: 'session-other' }),
    userMessage(2),
    ev('turn/end', 3, { turn: 1 }),
  ]);
  assert.equal(inspectSessionLog(v3Marker).ok, true);

  // Missing sessionFormatVersion means generation 0 (not current) -> ignored.
  const v0Marker = textOf(headerOf(), [
    ev('turn/start', 0, { turn: 1 }),
    ev('session-log-deepseek/delivery-accepted', 1, { throughSeq: 0, sessionId: 'session-other' }),
    userMessage(2),
    ev('turn/end', 3, { turn: 1 }),
  ]);
  assert.equal(inspectSessionLog(v0Marker).ok, true);
});

test('inspectSessionLog validates v4 delivery marker data shape, throughSeq and sessionId', () => {
  const base = [ev('turn/start', 0, { turn: 1 }), userMessage(2), ev('turn/end', 3, { turn: 1 })];

  function withMarker(marker) {
    // marker at seq 1; [start, marker, user, end] but user/end seqs are 2/3.
    return textOf(headerOf(), [base[0], marker, base[1], base[2]]);
  }

  // throughSeq must be a non-negative safe integer preceding the marker.
  for (const badThrough of [undefined, -1, 1.5, '0', 1, 2]) {
    const result = inspectSessionLog(
      withMarker(ev('session-log-deepseek/delivery-accepted', 1, { sessionFormatVersion: 4, throughSeq: badThrough, sessionId: 'session-x' })),
    );
    assert.equal(result.ok, false, `throughSeq ${String(badThrough)}`);
    assert.equal(result.reason, 'invalid-event');
    assert.match(result.detail, /throughSeq/);
  }
  // sessionId must be a nonempty string.
  for (const badId of [undefined, '', 42]) {
    const result = inspectSessionLog(
      withMarker(ev('session-log-deepseek/delivery-accepted', 1, { sessionFormatVersion: 4, throughSeq: 0, sessionId: badId })),
    );
    assert.equal(result.ok, false, `sessionId ${String(badId)}`);
    assert.equal(result.reason, 'invalid-event');
    assert.match(result.detail, /nonempty Session id/);
  }
  // data must be an object.
  const nonObject = inspectSessionLog(
    withMarker(ev('session-log-deepseek/delivery-accepted', 1, 'not-an-object')),
  );
  assert.equal(nonObject.reason, 'invalid-event');
  assert.match(nonObject.detail, /must be an object/);
  // sessionFormatVersion must be a non-negative safe integer when present.
  for (const badVersion of [-1, 1.5, '4']) {
    const result = inspectSessionLog(
      withMarker(ev('session-log-deepseek/delivery-accepted', 1, { sessionFormatVersion: badVersion, throughSeq: 0, sessionId: 'session-x' })),
    );
    assert.equal(result.ok, false, `version ${String(badVersion)}`);
    assert.equal(result.reason, 'invalid-event');
    assert.match(result.detail, /sessionFormatVersion/);
  }
});

// ---------------------------------------------------------------------------
// Adapter: scan / read / import
// ---------------------------------------------------------------------------

test('adapter scan skips a delivery-mismatched copy and importSession/readSession refuse it', async (t) => {
  const fixture = await makeDshFixture('dsh-delivery-');
  t.after(() => fixture.dispose());
  const workspace = await fixture.addWorkspace({ id: 'ws-1', path: join(fixture.home, 'workspace') });

  // A valid session and a corrupt rewritten-header copy written as artifacts.
  await fixture.addSession(workspace, { id: 'session-valid', prompt: 'valid', title: 'Valid' });
  const corruptText = textOf(headerOf({ id: 'session-copy', cwd: workspace.path }), [
    ev('turn/start', 0, { turn: 1 }),
    delivery(1, { sessionId: 'session-original' }),
    userMessage(2, 'full history'),
    ev('turn/end', 3, { turn: 1 }),
  ]);
  await fixture.addSession(workspace, { id: 'session-copy', prompt: 'placeholder' });
  await fixture.writeSessionText(workspace, 'session-copy', corruptText);

  const scan = await fixture.adapter.scanWorkspace('ws-1');
  assert.deepEqual(scan.sessions.map((session) => session.id), ['session-valid']);
  const skipped = scan.skipped.find((entry) => entry.kind === 'session' && entry.id === 'session-copy');
  assert.ok(skipped);
  assert.equal(skipped.reason, 'invalid');
  assert.match(skipped.detail, /delivery marker names the wrong Session/);

  await assert.rejects(
    fixture.adapter.readSession('ws-1', 'session-copy'),
    (error) => error.code === 'invalid-session' && /delivery marker names the wrong Session/.test(error.message),
  );
  await assert.rejects(
    fixture.adapter.importSession('ws-1', { id: 'session-copy', text: corruptText }),
    (error) => error.code === 'invalid-session' && /delivery marker names the wrong Session/.test(error.message),
  );

  // A corrected log (marker names the session itself) imports and validates.
  const validText = textOf(headerOf({ id: 'session-fixed', cwd: workspace.path }), [
    ev('turn/start', 0, { turn: 1 }),
    delivery(1, { sessionId: 'session-fixed' }),
    userMessage(2, 'fixed history'),
    ev('turn/end', 3, { turn: 1 }),
  ]);
  const imported = await fixture.adapter.importSession('ws-1', { id: 'session-fixed', text: validText, kind: 'remote', replace: false });
  assert.equal(imported.imported, true);
  assert.ok(workspace.sessionIds.includes('session-fixed'));
  assert.equal((await fixture.adapter.readSession('ws-1', 'session-fixed')).text.includes('session-fixed'), true);
});

test('adapter importSession accepts a seeded child with inherited-prefix markers naming the parent', async (t) => {
  const fixture = await makeDshFixture('dsh-delivery-seeded-');
  t.after(() => fixture.dispose());
  const workspace = await fixture.addWorkspace({ id: 'ws-1', path: join(fixture.home, 'workspace') });
  const seededText = textOf(
    headerOf({ id: 'session-child', isSeeded: true, parentSession: 'session-parent', cwd: workspace.path }),
    [
      ev('turn/start', 0, { turn: 1 }),
      delivery(1, { sessionId: 'session-parent' }),
      userMessage(2, 'inherited prompt'),
      ev('session/end-seed', 3, { inherited: true }),
      delivery(4, { sessionId: 'session-child' }),
      userMessage(5, 'child prompt'),
      ev('turn/end', 6, { turn: 1 }),
    ],
  );
  const imported = await fixture.adapter.importSession('ws-1', {
    id: 'session-child',
    text: seededText,
    kind: 'remote',
    replace: false,
  });
  assert.equal(imported.imported, true);
  assert.ok(workspace.sessionIds.includes('session-child'));
  const read = await fixture.adapter.readSession('ws-1', 'session-child');
  assert.equal(read.text.includes('"isSeeded":true'), true);
});
