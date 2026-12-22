/**
 * Session-artifact safety regression tests for the DSH adapter.
 *
 * The 2026-12-21 incident showed that header-only/stub session logs can destroy
 * valid history if imported carelessly. These tests pin down the adapter-level
 * safety net that the SSH hub relies on:
 *  - strict DSH v4 inspection (header, seed cut, dense seq, empty detection),
 *  - invalid local logs are skipped with a reason + diagnostic, never imported,
 *  - replacing an artifact backs up the old bytes under <stateDir>/backups and
 *    refuses lossy downgrades,
 *  - deleting a session backs up the artifact first.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { makeDshFixture, sampleEvents } from './support/dsh-fixture.mjs';
import {
  DshDataAdapter,
  encodeSessionLog,
  hashSessionText,
  inspectSessionLog
} from '../lib/dsh-data.js';

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const T = 1_700_000_000_000;

/* ------------------------------------------------------------------ helpers */

function ev(type, seq, data) {
  return { type, seq, time: T + seq, data };
}

/** A dense, valid three-event conversation. */
function fullEvents(label = 'full') {
  return [
    ev('turn/start', 0, { turn: 1 }),
    ev('user/message', 1, {
      message: { id: 'm1', role: 'user', content: [{ type: 'text', text: label }] }
    }),
    ev('turn/end', 2, { turn: 1, reason: { kind: 'completed' } })
  ];
}

/** A valid seeded (fork) log: inherited prefix followed by the end-seed marker. */
function seededEvents(label = 'seeded full') {
  return [...fullEvents(label), ev('session/end-seed', 3, { inherited: true })];
}

/** `count` dense events; useful for growing logs. */
function growEvents(count, label = 'grow') {
  const events = [];
  for (let index = 0; index < count; index += 1) {
    events.push(ev(index % 2 === 0 ? 'turn/start' : 'turn/end', index, { turn: index + 1, note: label }));
  }
  return events;
}

function unseededText({ id, cwd, events = [] }) {
  const header = {
    type: 'session',
    version: 4,
    id,
    createdAt: T,
    ...(cwd === undefined ? {} : { cwd }),
    isSeeded: false,
    delegationDepth: 0
  };
  return `${JSON.stringify(header)}\n${events.map((event) => JSON.stringify(event)).join('\n')}${events.length ? '\n' : ''}`;
}

function seededText({ id, cwd, events = [] }) {
  const header = {
    type: 'session',
    version: 4,
    id,
    createdAt: T,
    ...(cwd === undefined ? {} : { cwd }),
    parentSession: 'session-parent',
    isSeeded: true,
    delegationDepth: 1
  };
  return `${JSON.stringify(header)}\n${events.map((event) => JSON.stringify(event)).join('\n')}${events.length ? '\n' : ''}`;
}

/** Write a compressed session artifact and account it in the fake workspace. */
async function writeSessionArtifact(fixture, workspace, id, text) {
  const target = fixture.persistence.locate({ id, cwd: workspace.path }).path;
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, encodeSessionLog(text));
  if (!workspace.sessionIds.includes(id)) workspace.sessionIds.push(id);
  return target;
}

/** Read a session artifact's raw bytes. */
async function readSessionArtifact(fixture, workspace, id) {
  return readFile(fixture.persistence.locate({ id, cwd: workspace.path }).path);
}

async function listFilesRecursive(directory) {
  const out = [];
  async function walk(dir, prefix) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return;
      throw error;
    }
    for (const entry of entries) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const absolute = join(dir, entry.name);
      if (entry.isDirectory()) await walk(absolute, relative);
      else if (entry.isFile()) out.push({ relative, absolute });
    }
  }
  await walk(directory, '');
  return out.sort((left, right) => (left.relative < right.relative ? -1 : left.relative > right.relative ? 1 : 0));
}

function sessionSyncCopies(workspace) {
  return workspace.sessionIds.filter((id) => String(id).startsWith('session-sync-'));
}

async function makeAdapterWithStateDir(fixture, options = {}) {
  return new DshDataAdapter({
    workspaceRegistry: fixture.registry,
    sessionPersistence: fixture.persistence,
    agents: fixture.agents,
    sessions: fixture.sessions,
    logger: silent,
    dshHome: fixture.home,
    stateDir: join(fixture.home, 'state'),
    ...options
  });
}

/* ------------------------------------------------- inspectSessionLog tests */

test('inspectSessionLog: validates DSH v4 header, seed cut, dense seq, and detects empty logs', () => {
  const valid = inspectSessionLog(unseededText({ id: 's-valid', cwd: '/ws', events: fullEvents('ok') }));
  assert.equal(valid.ok, true);
  assert.equal(valid.eventCount, 3);
  assert.equal(valid.empty, false);
  assert.equal(valid.seeded, false);
  assert.equal(valid.inheritedEventCount, 0);

  // Header-only unseeded is structurally valid for DSH, but empty.
  const emptyUnseeded = inspectSessionLog(unseededText({ id: 's-empty', cwd: '/ws', events: [] }));
  assert.equal(emptyUnseeded.ok, true);
  assert.equal(emptyUnseeded.empty, true);
  assert.equal(emptyUnseeded.eventCount, 0);

  // Header-only seeded is invalid: DSH requires an inherited end-seed marker.
  const seededStub = inspectSessionLog(seededText({ id: 's-seeded-stub', cwd: '/ws', events: [] }));
  assert.equal(seededStub.ok, false);
  assert.equal(seededStub.reason, 'seeded-missing-end-seed');
  assert.match(seededStub.detail, /inherited session\/end-seed marker/);

  const seededFull = inspectSessionLog(seededText({ id: 's-seeded', cwd: '/ws', events: seededEvents('full') }));
  assert.equal(seededFull.ok, true);
  assert.equal(seededFull.seeded, true);
  assert.equal(seededFull.inheritedEventCount, 3);
  assert.equal(seededFull.eventCount, 4);

  // Unseeded logs may not carry an inherited marker.
  const unseededWithMarker = inspectSessionLog(
    unseededText({
      id: 's-marker',
      cwd: '/ws',
      events: [...fullEvents('x'), ev('session/end-seed', 3, { inherited: true })]
    })
  );
  assert.equal(unseededWithMarker.ok, false);
  assert.equal(unseededWithMarker.reason, 'unseeded-inherited-end-seed');

  // Dense seq from 0 is mandatory.
  const gap = inspectSessionLog(
    unseededText({
      id: 's-gap',
      cwd: '/ws',
      events: [ev('turn/start', 0, { turn: 1 }), ev('turn/end', 2, { turn: 1 })]
    })
  );
  assert.equal(gap.ok, false);
  assert.equal(gap.reason, 'non-dense-seq');

  // Header sanity (missing fields / wrong version / bad origin-parent pairing).
  const missingDelegation = `${JSON.stringify({ type: 'session', version: 4, id: 's-x', createdAt: T, isSeeded: false })}\n`;
  assert.equal(inspectSessionLog(missingDelegation).reason, 'invalid-header');
  const missingType = `${JSON.stringify({ version: 4, id: 's-x', createdAt: T, isSeeded: false, delegationDepth: 0 })}\n`;
  assert.equal(inspectSessionLog(missingType).reason, 'invalid-header');
  const wrongVersion = `${JSON.stringify({ type: 'session', version: 3, id: 's-x', createdAt: T, isSeeded: false, delegationDepth: 0 })}\n`;
  assert.equal(inspectSessionLog(wrongVersion).reason, 'invalid-header');
  const subagentWithoutParent = `${JSON.stringify({
    type: 'session',
    version: 4,
    id: 's-x',
    createdAt: T,
    isSeeded: false,
    delegationDepth: 0,
    origin: 'subagent'
  })}\n`;
  assert.equal(inspectSessionLog(subagentWithoutParent).reason, 'invalid-header');
  const unparseable = inspectSessionLog('{not json}\n');
  assert.equal(unparseable.reason, 'malformed');
});

/* ----------------------------------------------------------- adapter tests */

test('adapter: scan skips invalid local logs (with diagnostic), readSession and importSession refuse them', async () => {
  const fixture = await makeDshFixture('dsh-safety-adapter-');
  try {
    const workspace = await fixture.addWorkspace({ id: 'ws-1', path: join(fixture.home, 'workspace') });
    await writeSessionArtifact(
      fixture,
      workspace,
      's-valid',
      unseededText({ id: 's-valid', cwd: workspace.path, events: fullEvents('valid') })
    );
    await writeSessionArtifact(fixture, workspace, 's-seeded-stub', seededText({ id: 's-seeded-stub', cwd: workspace.path, events: [] }));

    const scan = await fixture.adapter.scanWorkspace('ws-1');
    assert.deepEqual(scan.sessions.map((session) => session.id), ['s-valid']);
    assert.equal(scan.sessions[0].eventCount, 3);
    const skipped = scan.skipped.find((item) => item.kind === 'session' && item.id === 's-seeded-stub');
    assert.ok(skipped, 'invalid local session should be reported');
    assert.equal(skipped.reason, 'invalid');
    assert.match(skipped.detail, /inherited session\/end-seed marker/);
    assert.equal(typeof skipped.sha256, 'string');
    assert.ok(skipped.size > 0);

    await assert.rejects(
      fixture.adapter.readSession('ws-1', 's-seeded-stub'),
      (error) => error.code === 'invalid-session' && /inherited session\/end-seed marker/.test(error.message)
    );

    // Importing the same invalid log (or an empty unseeded stub) is refused.
    await assert.rejects(
      fixture.adapter.importSession('ws-1', { id: 's-remote-seeded', text: seededText({ id: 's-remote-seeded', events: [] }) }),
      (error) => error.code === 'invalid-session' && /inherited session\/end-seed marker/.test(error.message)
    );
    await assert.rejects(
      fixture.adapter.importSession('ws-1', { id: 's-remote-empty', text: unseededText({ id: 's-remote-empty', events: [] }) }),
      (error) => error.code === 'invalid-session' && /empty session log/.test(error.message)
    );
    await assert.rejects(
      fixture.adapter.importSession('ws-1', {
        id: 's-remote-gap',
        text: unseededText({
          id: 's-remote-gap',
          events: [ev('turn/start', 0, { turn: 1 }), ev('turn/end', 2, { turn: 1 })]
        })
      }),
      (error) => error.code === 'invalid-session' && /non-dense|seq|dense/i.test(error.message)
    );
    assert.equal(workspace.sessionIds.includes('s-remote-seeded'), false);
    assert.equal(workspace.sessionIds.includes('s-remote-empty'), false);
    assert.equal(workspace.sessionIds.includes('s-remote-gap'), false);
  } finally {
    await fixture.dispose();
  }
});

test('adapter: replacement backs up the previous artifact under <stateDir>, is bounded, and refuses lossy replace', async () => {
  const fixture = await makeDshFixture('dsh-safety-backup-');
  try {
    const workspace = await fixture.addWorkspace({ id: 'ws-1', path: join(fixture.home, 'workspace') });
    const adapter = await makeAdapterWithStateDir(fixture, { backupLimit: 2 });
    assert.equal(adapter.backupDir, join(fixture.home, 'state', 'backups'));

    // Grow a valid log via repeated replacements; each replacement must back up
    // the previous artifact first.
    const bytesByVersion = [];
    for (let version = 1; version <= 4; version += 1) {
      const result = await adapter.importSession('ws-1', {
        id: 's-grow',
        text: unseededText({ id: 's-grow', events: growEvents(version, `v${version}`) }),
        replace: true
      });
      assert.equal(result.imported, true);
      if (version > 1) {
        assert.equal(result.replaced, true);
        assert.equal(typeof result.backup, 'string');
        const expectedOld = bytesByVersion[version - 2];
        assert.ok((await readFile(result.backup)).equals(expectedOld), `backup for v${version} must hold v${version - 1}`);
      }
      bytesByVersion.push(await readSessionArtifact(fixture, workspace, 's-grow'));
    }

    // backupLimit 2: only the two newest backups (previous v2 and v3) remain.
    const backups = await listFilesRecursive(join(fixture.home, 'state', 'backups', 'sessions'));
    assert.equal(backups.length, 2);
    const stored = await Promise.all(backups.map((entry) => readFile(entry.absolute)));
    for (const expected of [bytesByVersion[1], bytesByVersion[2]]) {
      assert.ok(stored.some((bytes) => bytes.equals(expected)), 'expected previous artifact bytes must be retained');
    }

    // A shorter valid remote is refused by the adapter itself (defense in depth),
    // leaving bytes and backups untouched.
    const before = await readSessionArtifact(fixture, workspace, 's-grow');
    await assert.rejects(
      adapter.importSession('ws-1', {
        id: 's-grow',
        text: unseededText({ id: 's-grow', events: growEvents(2, 'short') }),
        replace: true
      }),
      (error) => error.code === 'session-lossy'
    );
    assert.ok((await readSessionArtifact(fixture, workspace, 's-grow')).equals(before));
    assert.equal((await listFilesRecursive(join(fixture.home, 'state', 'backups', 'sessions'))).length, 2);

    // A locally invalid artifact may be repaired by a valid remote log; the
    // invalid artifact is backed up before being replaced.
    const invalidBytes = encodeSessionLog(seededText({ id: 's-repair', cwd: workspace.path, events: [] }));
    const repairPath = fixture.persistence.locate({ id: 's-repair', cwd: workspace.path }).path;
    await mkdir(dirname(repairPath), { recursive: true });
    await writeFile(repairPath, invalidBytes);
    workspace.sessionIds.push('s-repair');
    const repaired = await adapter.importSession('ws-1', {
      id: 's-repair',
      text: seededText({ id: 's-repair', events: seededEvents('repaired') }),
      replace: true
    });
    assert.equal(repaired.imported, true);
    assert.equal(repaired.replaced, true);
    assert.equal(typeof repaired.backup, 'string');
    assert.ok((await readFile(repaired.backup)).equals(invalidBytes));
    assert.match(hashSessionText(await readSessionArtifact(fixture, workspace, 's-repair')), /^[0-9a-f]{64}$/);
  } finally {
    await fixture.dispose();
  }
});

test('adapter: deleteSession backs up the session artifact before removing it', async () => {
  const fixture = await makeDshFixture('dsh-safety-delete-');
  try {
    const workspace = await fixture.addWorkspace({ id: 'ws-1', path: join(fixture.home, 'workspace') });
    const adapter = await makeAdapterWithStateDir(fixture);
    await adapter.importSession('ws-1', {
      id: 's-delete',
      text: unseededText({ id: 's-delete', events: fullEvents('delete me') })
    });
    const before = await readSessionArtifact(fixture, workspace, 's-delete');
    const result = await adapter.deleteSession('ws-1', 's-delete');
    assert.deepEqual(result, { deleted: true, id: 's-delete' });
    const backups = await listFilesRecursive(join(fixture.home, 'state', 'backups', 'sessions'));
    assert.equal(backups.length, 1);
    assert.ok((await readFile(backups[0].absolute)).equals(before));
    await assert.rejects(adapter.readSession('ws-1', 's-delete'), (error) => error.code === 'not-found');
  } finally {
    await fixture.dispose();
  }
});

/* ------------------------------------------------------------- merge tests */

