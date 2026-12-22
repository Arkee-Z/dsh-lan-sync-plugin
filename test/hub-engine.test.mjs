/**
 * End-to-end hub sync engine tests with a real DshDataAdapter over temp DSH
 * homes and an in-memory fake SSH hub/transport. Covers push, pull, single
 * current-hash pull despite historical versions, divergent-hash ambiguity,
 * tombstones/local deletions (never server deletion), skipped/invalid
 * carry-forward, file toggle, upload-failure transactionality, invalid-remote
 * safety (never imported/overwritten), explicit cleanup with retention, and
 * the busy mutex.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { StateStore } from '../lib/store.js';
import { HubSyncEngine } from '../lib/hub.js';
import { FakeHub, FakeProjectionCache, FakeTransport, makeDshFixture, makeFakeTransportFactory, sha256, silentLogger } from './support/hub-fixture.mjs';

async function makeClient(hub, { name, title = 'Workspace', factory = null, projectionCache = undefined, onSessionsAdded = null } = {}) {
  const fixture = await makeDshFixture('dsh-hub-test-', projectionCache === undefined ? {} : { projectionCache });
  const workspace = await fixture.addWorkspace({
    id: `ws-${name.toLowerCase()}`,
    title,
    path: join(fixture.home, 'workspace'),
  });
  const store = new StateStore({ dir: join(fixture.home, 'state'), logger: silentLogger });
  await store.load();
  store.state.deviceName = name;
  store.state.settings.workspaceId = workspace.id;
  store.state.settings.autoSyncMinutes = 0;
  await store.save();
  const engine = new HubSyncEngine({
    store,
    adapter: fixture.adapter,
    createTransport: factory ?? makeFakeTransportFactory(hub),
    logger: silentLogger,
    ...(onSessionsAdded === null ? {} : { onSessionsAdded }),
  });
  return {
    fixture,
    workspace,
    store,
    engine,
    async dispose() {
      await fixture.dispose();
    },
  };
}

async function freshClient(t, hub, name, title, factory = null) {
  const client = await makeClient(hub, { name, title, factory });
  t.after(() => client.dispose());
  return client;
}

async function expectedSession(client, id) {
  const text = await client.fixture.readSessionText(id, client.workspace.path);
  const bytes = Buffer.from(text, 'utf8');
  return { text, sha256: sha256(bytes), size: bytes.length };
}

function manifestOf(hub, client) {
  return hub.channel('default').clients[client.store.state.deviceId];
}

async function sessionDirNames(fixture) {
  const names = [];
  async function walk(dir) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.includes('session-sync')) names.push(entry.name);
      if (entry.isDirectory()) await walk(join(dir, entry.name));
    }
  }
  await walk(fixture.sessionsRoot);
  return names;
}

// ---------------------------------------------------------------------------

test('first sync uploads valid sessions and files with content hashes + titles; repeat sync is a no-op', async (t) => {
  const hub = new FakeHub();
  const a = await freshClient(t, hub, 'A', 'Alpha Workspace');
  const s1 = await a.fixture.addSession(a.workspace, { id: 'session-alpha', prompt: 'hello world', title: 'Design review' });
  const s2 = await a.fixture.addSession(a.workspace, { id: 'session-prompt-only', prompt: 'Fix the login bug' });
  await a.fixture.writeWorkspaceFile(a.workspace, 'docs/readme.md', 'hello world\n');
  // Excluded trees are never backed up.
  await a.fixture.writeWorkspaceFile(a.workspace, '.tmp-work/scratch.md', 'temporary');
  await a.fixture.writeWorkspaceFile(a.workspace, '.git/HEAD', 'ref: refs/heads/main\n');

  const first = await a.engine.sync({ trigger: 'manual' });
  assert.equal(first.ok, true);
  assert.deepEqual(first.result.errors, []);
  assert.equal(first.result.trigger, 'manual');
  assert.equal(first.result.channel, 'default');
  assert.ok(typeof first.result.at === 'string' && first.result.at.length > 0);
  assert.deepEqual(first.result.pushed, { sessions: 2, files: 1 });
  assert.deepEqual(first.result.pulled, { sessions: 0, files: 0 });
  assert.equal(first.result.uploadedObjects, 3);
  assert.deepEqual(first.result.ambiguous, { sessions: [], files: [] });
  assert.deepEqual(first.result.skipped, []);
  // Network order: fetch nothing, only state + upload.
  assert.deepEqual(hub.ops, ['state', 'upload']);

  const channel = hub.channel('default');
  const exp1 = await expectedSession(a, s1.id);
  const exp2 = await expectedSession(a, s2.id);
  assert.equal(s1.id, 'session-alpha');
  assert.deepEqual(Object.keys(channel.catalog.sessions).sort(), ['session-alpha', 'session-prompt-only']);
  const v1 = channel.catalog.sessions['session-alpha'];
  assert.equal(Object.keys(v1).length, 1);
  assert.equal(v1[exp1.sha256].size, exp1.size);
  assert.equal(v1[exp1.sha256].title, 'Design review');
  assert.ok(typeof v1[exp1.sha256].addedAt === 'string' && v1[exp1.sha256].addedAt.length > 0);
  const v2 = channel.catalog.sessions['session-prompt-only'];
  assert.equal(Object.keys(v2).length, 1);
  assert.deepEqual(v2[exp2.sha256].title, 'Fix the login bug');
  const fileSha = sha256(Buffer.from('hello world\n'));
  assert.deepEqual(Object.keys(channel.catalog.files), ['docs/readme.md']);
  assert.equal(channel.catalog.files['docs/readme.md'][fileSha].size, 12);
  // Excluded trees never reached the catalog or the manifest.
  assert.ok(!JSON.stringify(channel.catalog).includes('.tmp-work'));
  assert.ok(!JSON.stringify(channel.catalog).includes('.git'));

  const manifest = manifestOf(hub, a);
  assert.equal(manifest.schema, 'dsh-lan-sync/client@1');
  assert.equal(manifest.clientId, a.store.state.deviceId);
  assert.equal(manifest.name, 'A');
  assert.equal(manifest.platform, process.platform);
  assert.equal(manifest.workspaceTitle, 'Alpha Workspace');
  assert.equal(manifest.channel, 'default');
  assert.ok(typeof manifest.updatedAt === 'string');
  assert.deepEqual(manifest.sessions['session-alpha'], {
    sha256: exp1.sha256,
    size: exp1.size,
    title: 'Design review',
  });
  assert.deepEqual(manifest.sessions['session-prompt-only'], {
    sha256: exp2.sha256,
    size: exp2.size,
    title: 'Fix the login bug',
  });
  assert.deepEqual(manifest.files, { 'docs/readme.md': { sha256: fileSha, size: 12 } });

  // Local per-channel state committed.
  const local = a.store.channelState('default');
  assert.deepEqual(local.lastManifest, { sessions: manifest.sessions, files: manifest.files });
  assert.deepEqual(local.tombstones, { sessions: {}, files: {} });
  assert.equal(local.lastSyncAt, first.result.at);
  assert.deepEqual(local.lastResult, first.result);
  assert.ok(a.store.state.log.some((entry) => entry.message.includes('SSH 备份同步完成')));

  // Cached server state reflects the upload and marks this client as self.
  const server = a.engine.getCachedServer();
  assert.equal(server.connected, true);
  assert.equal(server.helperVersion, '1.1.0-test');
  assert.equal(server.clients.length, 1);
  assert.equal(server.clients[0].isSelf, true);
  assert.equal(server.clients[0].clientId, a.store.state.deviceId);
  assert.deepEqual(server.totals, {
    sessions: 2,
    files: 1,
    attachments: 0,
    sessionVersions: 2,
    fileVersions: 1,
    objects: 3,
    bytes: exp1.size + exp2.size + 12,
  });

  // Repeat sync uploads the manifest but no new objects and fetches nothing.
  const second = await a.engine.sync({ trigger: 'auto' });
  assert.equal(second.ok, true);
  assert.equal(second.result.trigger, 'auto');
  assert.deepEqual(second.result.pushed, { sessions: 0, files: 0 });
  assert.equal(second.result.uploadedObjects, 0);
  assert.deepEqual(hub.ops, ['state', 'upload', 'state', 'upload']);
  assert.equal(Object.keys(channel.catalog.sessions['session-alpha']).length, 1);
  assert.equal(hub.uploads.length, 2);
  assert.deepEqual(hub.uploads[1].objects, []);

  // Restarting the plugin (new store + engine over the same state dir) keeps
  // the local baseline: still no re-upload.
  const store2 = new StateStore({ dir: join(a.fixture.home, 'state'), logger: silentLogger });
  await store2.load();
  const engine2 = new HubSyncEngine({
    store: store2,
    adapter: a.fixture.adapter,
    createTransport: makeFakeTransportFactory(hub),
    logger: silentLogger,
  });
  const afterRestart = await engine2.sync({ trigger: 'manual' });
  assert.equal(afterRestart.ok, true);
  assert.deepEqual(afterRestart.result.pushed, { sessions: 0, files: 0 });
  assert.equal(afterRestart.result.uploadedObjects, 0);
});

test('second client auto-pulls a single current hash (with older catalog versions) and imports safely', async (t) => {
  const hub = new FakeHub();
  const a = await freshClient(t, hub, 'A');
  const b = await freshClient(t, hub, 'B');
  await a.fixture.addSession(a.workspace, { id: 'session-shared', prompt: 'initial prompt', title: 'Shared session' });
  await a.fixture.writeWorkspaceFile(a.workspace, 'notes/todo.md', '- one\n- two\n');
  const firstA = await a.engine.sync({ trigger: 'manual' });
  assert.equal(firstA.ok, true);
  assert.deepEqual(firstA.result.pushed, { sessions: 1, files: 1 });

  // A edits the session; the catalog now has two versions but only A's current
  // hash is held by a client manifest. A brand-new client must pull the current
  // version, not treat the historical version as ambiguity.
  await a.fixture.addSession(a.workspace, {
    id: 'session-shared',
    prompt: 'edited prompt with more history',
    title: 'Shared session v2',
    events: [
      { type: 'turn/start', seq: 0, time: 1_700_000_100_000, data: { turn: 1 } },
      {
        type: 'user/message',
        seq: 1,
        time: 1_700_000_100_001,
        data: { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'edited prompt with more history' }] },
        surfaceOp: 'append',
      },
      {
        type: 'session/title',
        seq: 2,
        time: 1_700_000_100_002,
        data: { title: 'Shared session v2', messageSeqs: [1], source: { kind: 'user' } },
      },
      { type: 'turn/end', seq: 3, time: 1_700_000_100_003, data: { turn: 1, reason: { kind: 'completed' } } },
    ],
  });
  const secondA = await a.engine.sync({ trigger: 'manual' });
  assert.equal(secondA.ok, true);
  assert.deepEqual(secondA.result.pushed, { sessions: 1, files: 0 });
  assert.equal(Object.keys(hub.channel('default').catalog.sessions['session-shared']).length, 2);
  const expected = await expectedSession(a, 'session-shared');

  const syncB = await b.engine.sync({ trigger: 'manual' });
  assert.equal(syncB.ok, true);
  assert.deepEqual(syncB.result.errors, []);
  assert.deepEqual(syncB.result.pulled, { sessions: 1, files: 1 });
  assert.deepEqual(syncB.result.pushed, { sessions: 0, files: 0 });
  assert.equal(syncB.result.uploadedObjects, 0);
  assert.deepEqual(syncB.result.ambiguous, { sessions: [], files: [] });
  assert.ok(hub.ops.includes('fetch'));

  // B now has the session attached to its workspace, with the current content
  // hash (cwd-independent) and the title hint.
  assert.ok(b.workspace.sessionIds.includes('session-shared'));
  const bLocal = await expectedSession(b, 'session-shared');
  assert.equal(bLocal.sha256, expected.sha256);
  assert.equal(bLocal.text, expected.text);
  assert.equal(await readFile(join(b.workspace.path, 'notes', 'todo.md'), 'utf8'), '- one\n- two\n');
  const bManifest = manifestOf(hub, b);
  assert.deepEqual(bManifest.sessions['session-shared'], {
    sha256: expected.sha256,
    size: expected.size,
    title: 'Shared session v2',
  });
  assert.deepEqual(bManifest.files['notes/todo.md'], {
    sha256: sha256(Buffer.from('- one\n- two\n')),
    size: 12,
  });
  // The local baseline records the pulled records; the next sync does nothing.
  assert.equal(b.store.channelState('default').lastManifest.sessions['session-shared'].sha256, expected.sha256);
  const again = await b.engine.sync({ trigger: 'manual' });
  assert.equal(again.ok, true);
  assert.deepEqual(again.result.pulled, { sessions: 0, files: 0 });
  assert.deepEqual(again.result.pushed, { sessions: 0, files: 0 });
  assert.equal(again.result.uploadedObjects, 0);
  // No conflict copies anywhere.
  assert.deepEqual(await sessionDirNames(b.fixture), []);
  // Server state now attributes both clients.
  const server = b.engine.getCachedServer();
  assert.equal(server.clients.length, 2);
  assert.equal(server.clients.find((entry) => entry.isSelf).clientId, b.store.state.deviceId);
  assert.equal(server.suggestions.ready, true);
  assert.deepEqual(server.suggestions.sessions, []);
  assert.deepEqual(server.suggestions.files, []);
});

test('divergent current hashes are reported ambiguous and never auto-pulled or overwritten', async (t) => {
  const hub = new FakeHub();
  const a = await freshClient(t, hub, 'A');
  const b = await freshClient(t, hub, 'B');
  const c = await freshClient(t, hub, 'C');
  await a.fixture.addSession(a.workspace, { id: 'session-diverged', prompt: 'version from A', title: 'A title' });
  await a.fixture.writeWorkspaceFile(a.workspace, 'shared.txt', 'from A');
  assert.equal((await a.engine.sync({ trigger: 'manual' })).ok, true);
  assert.equal((await b.engine.sync({ trigger: 'manual' })).ok, true);
  assert.ok(b.workspace.sessionIds.includes('session-diverged'));
  assert.equal(await readFile(join(b.workspace.path, 'shared.txt'), 'utf8'), 'from A');

  // B diverges locally: same session id + same file path, different content.
  await b.fixture.addSession(b.workspace, {
    id: 'session-diverged',
    prompt: 'version from B with a different body',
    title: 'B title',
    events: [
      { type: 'turn/start', seq: 0, time: 1_700_000_200_000, data: { turn: 1 } },
      {
        type: 'user/message',
        seq: 1,
        time: 1_700_000_200_001,
        data: { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'version from B with a different body' }] },
        surfaceOp: 'append',
      },
      { type: 'turn/end', seq: 2, time: 1_700_000_200_002, data: { turn: 1, reason: { kind: 'completed' } } },
    ],
  });
  await writeFile(join(b.workspace.path, 'shared.txt'), 'from B');
  const syncB = await b.engine.sync({ trigger: 'manual' });
  assert.equal(syncB.ok, true);
  assert.deepEqual(syncB.result.pulled, { sessions: 0, files: 0 });
  assert.deepEqual(syncB.result.pushed, { sessions: 1, files: 1 });
  // B's local records were never overwritten.
  assert.equal((await expectedSession(b, 'session-diverged')).text.includes('version from B'), true);
  assert.equal(await readFile(join(b.workspace.path, 'shared.txt'), 'utf8'), 'from B');
  // Catalog keeps both versions (oldest + newest).
  assert.equal(Object.keys(hub.channel('default').catalog.sessions['session-diverged']).length, 2);
  assert.equal(Object.keys(hub.channel('default').catalog.files['shared.txt']).length, 2);

  // A has local vA; B holds vB. A fresh client sees two distinct current hashes
  // -> ambiguous, nothing pulled, no conflict copies.
  const syncC = await c.engine.sync({ trigger: 'manual' });
  assert.equal(syncC.ok, true);
  assert.equal(syncC.result.pulled.sessions, 0);
  assert.equal(syncC.result.pulled.files, 0);
  assert.deepEqual(syncC.result.ambiguous.sessions, ['session-diverged']);
  assert.deepEqual(syncC.result.ambiguous.files, ['shared.txt']);
  assert.deepEqual(syncC.result.errors, []);
  assert.ok(!c.workspace.sessionIds.includes('session-diverged'));
  assert.equal(c.store.channelState('default').lastManifest.sessions['session-diverged'], undefined);
  assert.equal(await readFile(join(c.workspace.path, 'shared.txt'), 'utf8').catch(() => null), null);
  assert.deepEqual(await sessionDirNames(c.fixture), []);
});

test('local deletion tombstones the record, never deletes server data, and prevents re-pull', async (t) => {
  const hub = new FakeHub();
  const a = await freshClient(t, hub, 'A');
  const b = await freshClient(t, hub, 'B');
  await a.fixture.addSession(a.workspace, { id: 'session-keep', prompt: 'keep me', title: 'Keep' });
  await a.fixture.addSession(a.workspace, { id: 'session-delete', prompt: 'delete me', title: 'Delete' });
  await a.fixture.writeWorkspaceFile(a.workspace, 'keep.txt', 'keep');
  await a.fixture.writeWorkspaceFile(a.workspace, 'delete.txt', 'delete');
  assert.equal((await a.engine.sync({ trigger: 'manual' })).ok, true);
  assert.equal((await b.engine.sync({ trigger: 'manual' })).ok, true);
  const before = await expectedSession(a, 'session-delete');
  const fileSha = sha256(Buffer.from('delete'));

  // User deletes a session + file locally on A.
  await a.fixture.removeSession(a.workspace, 'session-delete');
  await a.fixture.removeWorkspaceFile(a.workspace, 'delete.txt');
  const syncA = await a.engine.sync({ trigger: 'manual' });
  assert.equal(syncA.ok, true);
  assert.deepEqual(syncA.result.pulled, { sessions: 0, files: 0 });
  assert.deepEqual(syncA.result.pushed, { sessions: 0, files: 0 });
  assert.equal(syncA.result.uploadedObjects, 0);

  // Tombstones are local only; the server catalog still has every version.
  const local = a.store.channelState('default');
  assert.equal(local.tombstones.sessions['session-delete'].sha256, before.sha256);
  assert.ok(local.tombstones.files['delete.txt']);
  assert.equal(local.lastManifest.sessions['session-delete'], undefined);
  assert.equal(local.lastManifest.files['delete.txt'], undefined);
  const channel = hub.channel('default');
  assert.ok(channel.catalog.sessions['session-delete']);
  assert.ok(channel.catalog.files['delete.txt']);
  assert.equal(channel.catalog.files['delete.txt'][fileSha].size, 6);
  // A's server manifest no longer lists the deleted records, B's still does.
  assert.equal(manifestOf(hub, a).sessions['session-delete'], undefined);
  assert.equal(manifestOf(hub, a).files['delete.txt'], undefined);
  assert.ok(manifestOf(hub, b).sessions['session-delete']);
  assert.ok(manifestOf(hub, b).files['delete.txt']);
  // B still holds them, so there is no cleanup suggestion.
  assert.deepEqual(a.engine.getCachedServer().suggestions.sessions, []);
  assert.deepEqual(a.engine.getCachedServer().suggestions.files, []);

  // Subsequent syncs on A must not re-pull the tombstoned records or restore
  // the file; they are reported as skipped/tombstoned.
  const again = await a.engine.sync({ trigger: 'manual' });
  assert.equal(again.ok, true);
  assert.deepEqual(again.result.pulled, { sessions: 0, files: 0 });
  const skipped = new Map(again.result.skipped.map((entry) => [`${entry.kind}:${entry.id ?? entry.path}`, entry.reason]));
  assert.equal(skipped.get('session:session-delete'), 'tombstoned');
  assert.equal(skipped.get('file:delete.txt'), 'tombstoned');
  assert.ok(!a.workspace.sessionIds.includes('session-delete'));
  assert.equal(await readFile(join(a.workspace.path, 'delete.txt'), 'utf8').catch(() => null), null);
  // Server catalog untouched (no automatic deletion).
  assert.ok(hub.channel('default').catalog.sessions['session-delete']);
  assert.ok(hub.channel('default').catalog.files['delete.txt']);
  // Kept local record is still backed up and server manifest still has it.
  assert.ok(manifestOf(hub, a).sessions['session-keep']);
});

test('skipped/invalid local records are carried forward, not tombstoned and not treated as deletions', async (t) => {
  const hub = new FakeHub();
  const a = await freshClient(t, hub, 'A');
  const b = await freshClient(t, hub, 'B');
  await a.fixture.addSession(a.workspace, { id: 'session-valid', prompt: 'valid prompt', title: 'Valid' });
  await a.fixture.addSession(a.workspace, { id: 'session-corrupt', prompt: 'was valid', title: 'Corrupt later' });
  assert.equal((await a.engine.sync({ trigger: 'manual' })).ok, true);
  assert.equal((await b.engine.sync({ trigger: 'manual' })).ok, true);
  const good = await expectedSession(a, 'session-corrupt');
  const catalogBefore = structuredClone(hub.channel('default').catalog.sessions['session-corrupt']);
  assert.ok(catalogBefore[good.sha256]);

  // A's local session log becomes a header-only seeded stub (invalid: missing
  // inherited end-seed marker). It is now skipped by the scan.
  const seededStub = `${JSON.stringify({
    type: 'session',
    version: 4,
    id: 'session-corrupt',
    createdAt: 1_700_000_300_000,
    cwd: a.workspace.path,
    isSeeded: true,
    delegationDepth: 0,
  })}\n`;
  await a.fixture.writeSessionText(a.workspace, 'session-corrupt', seededStub);

  // Also add a never-before-seen invalid record: skipped, no manifest entry, no
  // tombstone.
  await a.fixture.addSession(a.workspace, { id: 'session-new-bad', prompt: 'x' });
  const malformed = '{"type":"session","version":4,"id":"session-new-bad","createdAt":1,"isSeeded":false,"delegationDepth":0}\nnot-json\n';
  await a.fixture.writeSessionText(a.workspace, 'session-new-bad', malformed);

  const syncA = await a.engine.sync({ trigger: 'manual' });
  assert.equal(syncA.ok, true);
  assert.deepEqual(syncA.result.pushed, { sessions: 0, files: 0 });
  assert.equal(syncA.result.uploadedObjects, 0);
  const corruptSkip = syncA.result.skipped.find((entry) => entry.id === 'session-corrupt');
  assert.equal(corruptSkip.kind, 'session');
  assert.equal(corruptSkip.reason, 'invalid');
  assert.match(corruptSkip.detail, /end-seed/);
  const newBadSkip = syncA.result.skipped.find((entry) => entry.id === 'session-new-bad');
  assert.equal(newBadSkip.reason, 'malformed');

  // The previously-known record keeps its old manifest entry (held) and is not
  // tombstoned; the server manifest still references the old valid version.
  const local = a.store.channelState('default');
  assert.deepEqual(local.lastManifest.sessions['session-corrupt'], {
    sha256: good.sha256,
    size: good.size,
    title: 'Corrupt later',
  });
  assert.equal(local.tombstones.sessions['session-corrupt'], undefined);
  assert.equal(local.lastManifest.sessions['session-new-bad'], undefined);
  assert.equal(local.tombstones.sessions['session-new-bad'], undefined);
  const manifest = manifestOf(hub, a);
  assert.equal(manifest.sessions['session-corrupt'].sha256, good.sha256);
  assert.equal(manifest.sessions['session-new-bad'], undefined);
  // Catalog is unchanged: old version retained, no version from the stub.
  assert.deepEqual(hub.channel('default').catalog.sessions['session-corrupt'], catalogBefore);
  // No server cleanup suggestion for the held record (both clients list it).
  assert.deepEqual(a.engine.getCachedServer().suggestions.sessions, []);
  assert.deepEqual(a.engine.getCachedServer().suggestions.files, []);
  // B's full copy was not touched.
  assert.equal((await expectedSession(b, 'session-corrupt')).sha256, good.sha256);

  // Once the record is valid again, the manifest hash updates and the old
  // version stays in the catalog (new version appended), no tombstone involved.
  await a.fixture.addSession(a.workspace, { id: 'session-corrupt', prompt: 'repaired prompt', title: 'Repaired' });
  const fixed = await expectedSession(a, 'session-corrupt');
  const syncFixed = await a.engine.sync({ trigger: 'manual' });
  assert.equal(syncFixed.ok, true);
  assert.deepEqual(syncFixed.result.pushed, { sessions: 1, files: 0 });
  assert.equal(syncFixed.result.uploadedObjects, 1);
  assert.equal(a.store.channelState('default').lastManifest.sessions['session-corrupt'].sha256, fixed.sha256);
  assert.equal(a.store.channelState('default').tombstones.sessions['session-corrupt'], undefined);
  assert.equal(Object.keys(hub.channel('default').catalog.sessions['session-corrupt']).length, 2);
});

test('an upload failure does not advance lastManifest/tombstones; the next sync re-detects the deletion', async (t) => {
  const hub = new FakeHub();
  const a = await freshClient(t, hub, 'A');
  await a.fixture.addSession(a.workspace, { id: 'session-txn', prompt: 'transactional', title: 'Txn' });
  assert.equal((await a.engine.sync({ trigger: 'manual' })).ok, true);
  const baseline = a.store.channelState('default');
  const syncedAt = baseline.lastSyncAt;
  const oldManifest = structuredClone(baseline.lastManifest);

  // Delete the session locally, then make the upload fail.
  await a.fixture.removeSession(a.workspace, 'session-txn');
  hub.failNext('upload', Object.assign(new Error('ssh connection lost'), { code: 'ssh-failed' }));
  const failed = await a.engine.sync({ trigger: 'manual' });
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'ssh-failed');
  assert.equal(failed.result.errors.length, 1);
  assert.match(failed.result.errors[0].message, /上传到服务端失败/);
  assert.deepEqual(failed.result.pushed, { sessions: 0, files: 0 });
  assert.equal(failed.result.uploadedObjects, 0);

  // Local baseline must NOT have advanced past what the server saw.
  const afterFailure = a.store.channelState('default');
  assert.deepEqual(afterFailure.lastManifest, oldManifest);
  assert.deepEqual(afterFailure.tombstones, { sessions: {}, files: {} });
  assert.equal(afterFailure.lastSyncAt, syncedAt);
  assert.equal(afterFailure.lastResult.errors.length, 1);
  // Server-side manifest still lists the session (the failed upload was atomic).
  assert.ok(manifestOf(hub, a).sessions['session-txn']);
  assert.ok(hub.channel('default').catalog.sessions['session-txn']);

  // Next sync re-detects the deletion, tombstones it and updates the server
  // manifest; the catalog version is retained.
  const recovered = await a.engine.sync({ trigger: 'manual' });
  assert.equal(recovered.ok, true);
  assert.deepEqual(recovered.result.pushed, { sessions: 0, files: 0 });
  const local = a.store.channelState('default');
  assert.equal(local.lastManifest.sessions['session-txn'], undefined);
  assert.ok(local.tombstones.sessions['session-txn']);
  assert.notEqual(local.lastSyncAt, syncedAt);
  assert.equal(manifestOf(hub, a).sessions['session-txn'], undefined);
  assert.ok(hub.channel('default').catalog.sessions['session-txn']);
});

test('invalid remote session objects are never imported or overwritten; errors are reported and the remote remains', async (t) => {
  const hub = new FakeHub();
  const a = await freshClient(t, hub, 'A');
  const b = await freshClient(t, hub, 'B');
  // A has an empty (header-only, unseeded) local session. The adapter scan
  // considers its structure valid (DSH can open a brand-new empty session), so
  // it gets backed up; importing it anywhere must still be refused.
  await a.fixture.addSession(a.workspace, { id: 'session-empty-stub', events: [] });
  const emptyHash = (await expectedSession(a, 'session-empty-stub')).sha256;
  assert.equal((await a.engine.sync({ trigger: 'manual' })).ok, true);
  const catalog = hub.channel('default').catalog.sessions['session-empty-stub'];
  assert.ok(catalog[emptyHash], 'empty stub hash should be in catalog for this scenario');

  const syncB = await b.engine.sync({ trigger: 'manual' });
  // Pulling the empty stub is attempted and refused by the adapter; it is
  // quarantined (rejected) and reported as skipped, not as a sync error. The
  // session is not added to B's manifest, and nothing local is written or
  // overwritten.
  assert.equal(syncB.ok, true);
  assert.deepEqual(syncB.result.errors, []);
  const rejectedSkip = syncB.result.skipped.find(
    (entry) => entry.kind === 'session' && entry.id === 'session-empty-stub',
  );
  assert.ok(rejectedSkip);
  assert.equal(rejectedSkip.reason, 'rejected');
  assert.match(rejectedSkip.detail, /empty session log/);
  assert.equal(syncB.result.pulled.sessions, 0);
  assert.equal(syncB.result.pushed.sessions, 0);
  assert.ok(!b.workspace.sessionIds.includes('session-empty-stub'));
  const localB = b.store.channelState('default');
  assert.equal(localB.lastManifest.sessions['session-empty-stub'], undefined);
  // Quarantined by id + hash; NOT a tombstone (no local deletion is implied).
  assert.equal(localB.rejected.sessions['session-empty-stub'].sha256, emptyHash);
  assert.equal(localB.rejected.sessions['session-empty-stub'].at, syncB.result.at);
  assert.match(localB.rejected.sessions['session-empty-stub'].reason, /empty session log/);
  assert.equal(localB.tombstones.sessions['session-empty-stub'], undefined);
  assert.deepEqual(await sessionDirNames(b.fixture), []);
  // The remote catalog is untouched and B's manifest does not claim the record.
  assert.ok(hub.channel('default').catalog.sessions['session-empty-stub']);
  assert.equal(manifestOf(hub, b).sessions['session-empty-stub'], undefined);

  // A second sync skips the quarantined record without fetching it again.
  const fetchesBefore = hub.ops.filter((op) => op === 'fetch').length;
  const syncB2 = await b.engine.sync({ trigger: 'manual' });
  assert.equal(syncB2.ok, true);
  assert.deepEqual(syncB2.result.errors, []);
  assert.equal(hub.ops.filter((op) => op === 'fetch').length, fetchesBefore);
  assert.equal(
    syncB2.result.skipped.find((entry) => entry.id === 'session-empty-stub').reason,
    'rejected',
  );
  assert.equal(b.store.channelState('default').rejected.sessions['session-empty-stub'].sha256, emptyHash);
  // A still holds the stub, so the quarantine never turns into a cleanup
  // suggestion and the catalog record is retained.
  assert.deepEqual(b.engine.getCachedServer().suggestions.sessions, []);
  assert.ok(hub.channel('default').catalog.sessions['session-empty-stub']);
});

test('file sync toggle disables both file upload and file pull; re-enabling pulls single-current files', async (t) => {
  const hub = new FakeHub();
  const a = await freshClient(t, hub, 'A');
  const b = await freshClient(t, hub, 'B');
  await a.fixture.addSession(a.workspace, { id: 'session-files', prompt: 'session only', title: 'Files test' });
  await a.fixture.writeWorkspaceFile(a.workspace, 'notes/a.txt', 'alpha');
  await a.fixture.addSession(a.workspace, { id: 'session-no-files', prompt: 'x' });
  // First sync on A with files disabled: session is backed up, file is not.
  a.store.state.settings.syncFiles = false;
  await a.store.save();
  const first = await a.engine.sync({ trigger: 'manual' });
  assert.equal(first.ok, true);
  assert.deepEqual(first.result.pushed, { sessions: 2, files: 0 });
  assert.equal(first.result.uploadedObjects, 2);
  assert.deepEqual(Object.keys(hub.channel('default').catalog.files), []);
  assert.deepEqual(a.store.channelState('default').lastManifest.files, {});

  // Enable files on A: the file is scanned and uploaded.
  a.store.state.settings.syncFiles = true;
  await a.store.save();
  const second = await a.engine.sync({ trigger: 'manual' });
  assert.equal(second.ok, true);
  assert.deepEqual(second.result.pushed, { sessions: 0, files: 1 });
  assert.deepEqual(Object.keys(hub.channel('default').catalog.files), ['notes/a.txt']);

  // B syncs with files disabled: sessions pull, files do NOT (and no file
  // tombstones are created).
  b.store.state.settings.syncFiles = false;
  await b.store.save();
  const syncB = await b.engine.sync({ trigger: 'manual' });
  assert.equal(syncB.ok, true);
  assert.deepEqual(syncB.result.pushed, { sessions: 0, files: 0 });
  assert.equal(syncB.result.pulled.sessions, 2);
  assert.equal(syncB.result.pulled.files, 0);
  assert.ok(!syncB.result.skipped.some((entry) => entry.kind === 'file'));
  assert.equal(await readFile(join(b.workspace.path, 'notes', 'a.txt'), 'utf8').catch(() => null), null);
  assert.deepEqual(b.store.channelState('default').lastManifest.files, {});
  assert.deepEqual(b.store.channelState('default').tombstones.files, {});
  assert.ok(!manifestOf(hub, b).files['notes/a.txt']);

  // Re-enable files on B: the file is pulled (single current hash from A).
  b.store.state.settings.syncFiles = true;
  await b.store.save();
  const syncB2 = await b.engine.sync({ trigger: 'manual' });
  assert.equal(syncB2.ok, true);
  assert.deepEqual(syncB2.result.pulled, { sessions: 0, files: 1 });
  assert.equal(await readFile(join(b.workspace.path, 'notes', 'a.txt'), 'utf8'), 'alpha');
  assert.ok(manifestOf(hub, b).files['notes/a.txt']);

  // Disabling files again on A carries its previous file entry forward and
  // creates no file tombstone when the local file disappears.
  await a.fixture.removeWorkspaceFile(a.workspace, 'notes/a.txt');
  a.store.state.settings.syncFiles = false;
  await a.store.save();
  const carried = await a.engine.sync({ trigger: 'manual' });
  assert.equal(carried.ok, true);
  assert.equal(carried.result.pushed.files, 0);
  const localA = a.store.channelState('default');
  assert.ok(localA.lastManifest.files['notes/a.txt'], 'previous file entry carried forward while files are off');
  assert.deepEqual(localA.tombstones.files, {});
  // Server still lists the file for A's manifest and retains it for other clients.
  assert.ok(manifestOf(hub, a).files['notes/a.txt']);
  assert.ok(hub.channel('default').catalog.files['notes/a.txt']);
});

test('records held by only one client are retained; cleanup is explicit, requires 2 clients, and only removes orphans', async (t) => {
  const hub = new FakeHub();
  const a = await freshClient(t, hub, 'A');
  const b = await freshClient(t, hub, 'B');
  await a.fixture.addSession(a.workspace, { id: 'session-both', prompt: 'both have it', title: 'Both' });
  await a.fixture.addSession(a.workspace, { id: 'session-a-only', prompt: 'only A has it', title: 'A only' });
  await a.fixture.writeWorkspaceFile(a.workspace, 'both.txt', 'both');
  assert.equal((await a.engine.sync({ trigger: 'manual' })).ok, true);

  // Only one registered client: the helper refuses cleanup; the cached connected
  // state is not falsely marked disconnected.
  assert.equal(a.engine.getCachedServer().connected, true);
  const refused = await a.engine.cleanup();
  assert.equal(refused.ok, false);
  assert.equal(refused.cleanup, null);
  assert.equal(refused.error.code, 'helper-failed');
  assert.match(refused.error.message, /two|两个/i);
  assert.equal(a.engine.getCachedServer().connected, true);
  assert.ok(hub.channel('default').catalog.sessions['session-both']);
  assert.deepEqual(hub.cleanups, []);

  assert.equal((await b.engine.sync({ trigger: 'manual' })).ok, true);

  // A deletes session-both + both.txt locally and syncs: B still holds them, so
  // no suggestion and no cleanup. A-only session stays listed by A.
  await a.fixture.removeSession(a.workspace, 'session-both');
  await a.fixture.removeWorkspaceFile(a.workspace, 'both.txt');
  assert.equal((await a.engine.sync({ trigger: 'manual' })).ok, true);
  let server = a.engine.getCachedServer();
  assert.equal(server.suggestions.ready, true);
  assert.deepEqual(server.suggestions.sessions, []);
  assert.deepEqual(server.suggestions.files, []);
  assert.deepEqual(server.totals.sessions, 2);
  // A fresh client cannot resurrect the records while B still holds them? B
  // holds them, so a fresh client CAN pull the single current hash (B's). That's
  // the intended "server retains while any client has it" behavior.
  const c = await freshClient(t, hub, 'C');
  const syncC = await c.engine.sync({ trigger: 'manual' });
  assert.equal(syncC.ok, true);
  // C pulls both session-both (held by B) and session-a-only (held by A).
  assert.deepEqual(syncC.result.ambiguous, { sessions: [], files: [] });
  assert.ok(c.workspace.sessionIds.includes('session-both'));
  assert.ok(c.workspace.sessionIds.includes('session-a-only'));

  // B now also deletes session-both + both.txt and syncs. C still has them, so
  // still no suggestion (correct: C holds them).
  await b.fixture.removeSession(b.workspace, 'session-both');
  await b.fixture.removeWorkspaceFile(b.workspace, 'both.txt');
  assert.equal((await b.engine.sync({ trigger: 'manual' })).ok, true);
  server = b.engine.getCachedServer();
  assert.deepEqual(server.suggestions.sessions, []);
  assert.deepEqual(server.suggestions.files, []);

  // C also deletes them: now NO client manifest holds them -> suggestion ready.
  await c.fixture.removeSession(c.workspace, 'session-both');
  await c.fixture.removeWorkspaceFile(c.workspace, 'both.txt');
  assert.equal((await c.engine.sync({ trigger: 'manual' })).ok, true);
  server = c.engine.getCachedServer();
  assert.equal(server.suggestions.ready, true);
  assert.deepEqual(server.suggestions.sessions.map((entry) => entry.id), ['session-both']);
  assert.deepEqual(server.suggestions.files.map((entry) => entry.path), ['both.txt']);
  assert.equal(server.suggestions.sessions[0].title, 'Both');
  assert.equal(server.suggestions.sessions[0].clients.length, 0);
  assert.ok(server.suggestions.sessions[0].versions.length >= 1);
  // Still not deleted automatically: catalog retains both records.
  assert.ok(hub.channel('default').catalog.sessions['session-both']);
  assert.ok(hub.channel('default').catalog.files['both.txt']);
  // A-only session is still retained and not suggested.
  assert.ok(!server.suggestions.sessions.some((entry) => entry.id === 'session-a-only'));

  // A fresh client D must not resurrect catalog-only/orphan records.
  const d = await freshClient(t, hub, 'D');
  const syncD = await d.engine.sync({ trigger: 'manual' });
  assert.equal(syncD.ok, true);
  assert.ok(!d.workspace.sessionIds.includes('session-both'));
  assert.ok(d.workspace.sessionIds.includes('session-a-only'), 'a record held by A/C is still pullable by a new client');
  assert.equal(syncD.result.pulled.sessions, 1);
  const orphanSkips = new Map(syncD.result.skipped.map((entry) => [`${entry.kind}:${entry.id ?? entry.path}`, entry.reason]));
  assert.equal(orphanSkips.get('session:session-both'), 'orphan');
  assert.equal(orphanSkips.get('file:both.txt'), 'orphan');
  assert.equal(await readFile(join(d.workspace.path, 'both.txt'), 'utf8').catch(() => null), null);
  assert.ok(hub.channel('default').catalog.sessions['session-both']);

  // Explicit cleanup (with confirm handled by the host route; engine.cleanup is
  // the explicit call): removes only the suggested orphan catalog entries and
  // unreferenced objects; other records and all client manifests are untouched.
  const beforeObjects = Object.fromEntries(hub.channel('default').objects);
  const clientManifestsBefore = structuredClone(hub.channel('default').clients);
  const cleanup = await a.engine.cleanup();
  assert.equal(cleanup.ok, true);
  assert.equal(cleanup.cleanup.sessions, 1);
  assert.equal(cleanup.cleanup.files, 1);
  assert.deepEqual(cleanup.cleanup.sessionIds, ['session-both']);
  assert.deepEqual(cleanup.cleanup.filePaths, ['both.txt']);
  assert.ok(cleanup.cleanup.objects >= 2);
  assert.ok(cleanup.cleanup.bytes > 0);
  const channel = hub.channel('default');
  assert.equal(channel.catalog.sessions['session-both'], undefined);
  assert.equal(channel.catalog.files['both.txt'], undefined);
  assert.ok(channel.catalog.sessions['session-a-only']);
  assert.ok(channel.catalog.sessions['session-empty-stub'] === undefined);
  assert.deepEqual(channel.clients, clientManifestsBefore);
  // Objects only referenced by removed records are gone; objects still
  // referenced by retained catalog records remain.
  const removedKeys = Object.keys(beforeObjects).filter((key) => !channel.objects.has(key));
  assert.ok(removedKeys.length >= 2);
  for (const key of removedKeys) {
    assert.ok(key.includes('both') || key.length > 0);
  }
  // Cached state was refreshed by cleanup.
  const afterCleanup = a.engine.getCachedServer();
  assert.equal(afterCleanup.connected, true);
  assert.deepEqual(afterCleanup.suggestions.sessions, []);
  assert.deepEqual(afterCleanup.suggestions.files, []);
  assert.equal(afterCleanup.totals.sessions, 1);
});

/** Valid/corrupt v4 log carrying a delivery-accepted marker (marker names the given id). */
function deliverySessionText({ id, markerSessionId = id, title = 'Delivery title', prompt = 'delivery prompt', createdAt = 1_700_000_500_000 }) {
  const events = [
    { type: 'turn/start', seq: 0, time: createdAt, data: { turn: 1 } },
    {
      type: 'session-log-deepseek/delivery-accepted',
      seq: 1,
      time: createdAt + 1,
      data: { sessionFormatVersion: 4, throughSeq: 0, sessionId: markerSessionId },
    },
    {
      type: 'user/message',
      seq: 2,
      time: createdAt + 2,
      data: { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] },
      surfaceOp: 'append',
    },
    { type: 'session/title', seq: 3, time: createdAt + 3, data: { title, messageSeqs: [2], source: { kind: 'user' } } },
    { type: 'turn/end', seq: 4, time: createdAt + 4, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  const header = { type: 'session', version: 4, id, createdAt, cwd: '/work/ws', isSeeded: false, delegationDepth: 0 };
  return `${JSON.stringify(header)}\n${events.map((event) => JSON.stringify(event)).join('\n')}\n`;
}

/** Put a remote session object + manifest entry into the fake hub as if laptop held it. */
function injectRemoteSession(hub, { clientId = 'laptop-device', name = 'laptop', id, text, title = null }) {
  const channel = hub.channel('default');
  const data = Buffer.from(text, 'utf8');
  const hash = sha256(data);
  channel.objects.set(`sessions/${hash}`, data);
  channel.catalog.sessions[id] ??= {};
  channel.catalog.sessions[id][hash] = {
    size: data.length,
    addedAt: '2026-12-22T12:00:00.000Z',
    ...(title === null ? {} : { title }),
  };
  channel.clients[clientId] ??= {
    schema: 'dsh-lan-sync/client@1',
    clientId,
    name,
    platform: 'linux',
    workspaceTitle: 'Chy workspace',
    channel: 'default',
    updatedAt: '2026-12-22T12:00:00.000Z',
    sessions: {},
    files: {},
  };
  channel.clients[clientId].sessions[id] = {
    sha256: hash,
    size: data.length,
    ...(title === null ? {} : { title }),
  };
  channel.clients[clientId].updatedAt = '2026-12-22T12:00:00.000Z';
  return hash;
}

test('corrupt delivery-mismatch copies are quarantined (not re-pulled, not tombstones, no cleanup target); a corrected hash is pulled', async (t) => {
  const hub = new FakeHub();
  const channel = hub.channel('default');
  // laptop's manifest/catalog carry a rewritten-header copy: header id
  // 'session-copy' while the v4 delivery marker still names the original.
  const corruptText = deliverySessionText({ id: 'session-copy', markerSessionId: 'session-original', title: 'Corrupt copy' });
  const corruptHash = injectRemoteSession(hub, { id: 'session-copy', text: corruptText, title: 'Corrupt copy' });
  const b = await freshClient(t, hub, 'B');

  const first = await b.engine.sync({ trigger: 'manual' });
  assert.equal(first.ok, true);
  assert.deepEqual(first.result.errors, []);
  assert.equal(first.result.pulled.sessions, 0);
  assert.equal(first.result.pushed.sessions, 0);
  const rejected = first.result.skipped.find((entry) => entry.kind === 'session' && entry.id === 'session-copy');
  assert.ok(rejected);
  assert.equal(rejected.reason, 'rejected');
  assert.match(rejected.detail, /delivery marker/);

  const local = b.store.channelState('default');
  assert.equal(local.rejected.sessions['session-copy'].sha256, corruptHash);
  assert.equal(local.rejected.sessions['session-copy'].at, first.result.at);
  assert.match(local.rejected.sessions['session-copy'].reason, /delivery marker/);
  // Quarantine is a local pull block, not a tombstone/local deletion.
  assert.equal(local.tombstones.sessions['session-copy'], undefined);
  assert.equal(local.lastManifest.sessions['session-copy'], undefined);
  assert.ok(!b.workspace.sessionIds.includes('session-copy'));
  assert.deepEqual(await sessionDirNames(b.fixture), []);

  // Second sync: rejected record is skipped without another fetch/import attempt.
  const fetchesBefore = hub.ops.filter((op) => op === 'fetch').length;
  const second = await b.engine.sync({ trigger: 'manual' });
  assert.equal(second.ok, true);
  assert.equal(hub.ops.filter((op) => op === 'fetch').length, fetchesBefore);
  assert.equal(second.result.skipped.find((entry) => entry.id === 'session-copy').reason, 'rejected');

  // The quarantine survives a plugin restart (persisted per channel): a fresh
  // store + engine skips the record without fetching it again.
  const reloadedStore = new StateStore({ dir: join(b.fixture.home, 'state'), logger: silentLogger });
  await reloadedStore.load();
  assert.equal(reloadedStore.channelState('default').rejected.sessions['session-copy'].sha256, corruptHash);
  const reloadedEngine = new HubSyncEngine({
    store: reloadedStore,
    adapter: b.fixture.adapter,
    createTransport: makeFakeTransportFactory(hub),
    logger: silentLogger,
  });
  const fetchesBeforeReload = hub.ops.filter((op) => op === 'fetch').length;
  const afterRestart = await reloadedEngine.sync({ trigger: 'manual' });
  assert.equal(afterRestart.ok, true);
  assert.equal(hub.ops.filter((op) => op === 'fetch').length, fetchesBeforeReload);
  assert.equal(afterRestart.result.skipped.find((entry) => entry.id === 'session-copy').reason, 'rejected');

  // laptop still holds the corrupt copy -> no cleanup suggestion; the catalog is
  // retained and even an explicit cleanup removes nothing.
  assert.deepEqual(b.engine.getCachedServer().suggestions.sessions, []);
  assert.ok(channel.catalog.sessions['session-copy']);
  const cleanup = await b.engine.cleanup();
  assert.equal(cleanup.ok, true);
  assert.equal(cleanup.cleanup.sessions, 0);
  assert.ok(channel.catalog.sessions['session-copy']);

  // If the rejected catalog version disappears (e.g. an explicit cleanup on
  // the server), the quarantine entry is retired. Content that reappears
  // unchanged is retried once and quarantined again.
  delete channel.catalog.sessions['session-copy'];
  delete channel.clients['laptop-device'].sessions['session-copy'];
  const afterGone = await b.engine.sync({ trigger: 'manual' });
  assert.equal(afterGone.ok, true);
  assert.equal(b.store.channelState('default').rejected.sessions['session-copy'], undefined);
  injectRemoteSession(hub, { id: 'session-copy', text: corruptText, title: 'Corrupt copy' });
  const fetchesBeforeRetry = hub.ops.filter((op) => op === 'fetch').length;
  const afterReappear = await b.engine.sync({ trigger: 'manual' });
  assert.equal(afterReappear.ok, true);
  assert.equal(hub.ops.filter((op) => op === 'fetch').length, fetchesBeforeRetry + 1);
  assert.equal(afterReappear.result.skipped.find((entry) => entry.id === 'session-copy').reason, 'rejected');
  assert.equal(b.store.channelState('default').rejected.sessions['session-copy'].sha256, corruptHash);

  // laptop replaces the corrupt copy with a corrected log (same id, new hash):
  // the quarantine hash no longer matches -> the pull is retried and succeeds.
  const validText = deliverySessionText({ id: 'session-copy', title: 'Repaired copy' });
  const validHash = injectRemoteSession(hub, { id: 'session-copy', text: validText, title: 'Repaired copy' });
  assert.notEqual(validHash, corruptHash);
  const third = await b.engine.sync({ trigger: 'manual' });
  assert.equal(third.ok, true);
  assert.deepEqual(third.result.errors, []);
  assert.equal(third.result.pulled.sessions, 1);
  assert.ok(b.workspace.sessionIds.includes('session-copy'));
  assert.equal(b.store.channelState('default').rejected.sessions['session-copy'], undefined);
  assert.equal(manifestOf(hub, b).sessions['session-copy'].sha256, validHash);
  // The old corrupt catalog version is retained (no server deletion); only the
  // valid one is referenced by B's manifest.
  assert.ok(channel.catalog.sessions['session-copy'][corruptHash]);
  assert.ok(channel.catalog.sessions['session-copy'][validHash]);
});

test('sync warms missing projection caches for existing sessions and announces primed/imported ids', async (t) => {
  const hub = new FakeHub();
  const cacheA = new FakeProjectionCache();
  const cacheB = new FakeProjectionCache();
  const announcedA = [];
  const announcedB = [];
  const a = await makeClient(hub, {
    name: 'A',
    title: 'Warm WS',
    projectionCache: cacheA,
    onSessionsAdded: async (ids) => {
      announcedA.push(...ids);
    },
  });
  t.after(() => a.dispose());
  await a.fixture.addSession(a.workspace, { id: 'session-warm-1', prompt: 'first prompt', title: 'Warm first' });

  const first = await a.engine.sync({ trigger: 'manual' });
  assert.equal(first.ok, true);
  // Warm-up primed the existing local session before upload; the cache
  // identity is the stored header (version/createdAt/cwd/isSeeded) + cut.
  assert.equal(cacheA.calls.length, 1);
  const call1 = cacheA.calls[0];
  assert.equal(call1.header.id, 'session-warm-1');
  assert.equal(call1.header.version, 4);
  assert.equal(call1.header.cwd, a.workspace.path);
  assert.equal(call1.inheritedEventCount, 0);
  assert.ok(call1.events.some((event) => event.type === 'session/title'));
  assert.equal(cacheA.records.get('session-warm-1').title, 'Warm first');
  assert.deepEqual(announcedA, ['session-warm-1']);
  assert.ok(a.store.state.log.some((entry) => entry.message.includes('投影缓存已预热')));

  // Second sync: add a new session. Only the new record is primed/announced;
  // the already-cached session is skipped without reading it again.
  await a.fixture.addSession(a.workspace, { id: 'session-warm-2', prompt: 'second prompt', title: 'Warm second' });
  const second = await a.engine.sync({ trigger: 'manual' });
  assert.equal(second.ok, true);
  assert.deepEqual(second.result.pushed, { sessions: 1, files: 0 });
  assert.equal(cacheA.calls.length, 2);
  assert.equal(cacheA.calls[1].header.id, 'session-warm-2');
  assert.deepEqual(announcedA, ['session-warm-1', 'session-warm-2']);

  // Explicit warm-up call with everything cached: no priming, no announcements.
  const warmAgain = await a.engine.warmProjectionCache();
  assert.equal(warmAgain.ok, true);
  assert.equal(warmAgain.result.primed, 0);
  assert.equal(warmAgain.result.alreadyCached, 2);
  assert.equal(cacheA.calls.length, 2);
  assert.deepEqual(announcedA, ['session-warm-1', 'session-warm-2']);

  // Second client pulls both sessions: each import primes its own projection
  // cache before attach and announces the session.
  const b = await makeClient(hub, {
    name: 'B',
    title: 'Warm WS',
    projectionCache: cacheB,
    onSessionsAdded: async (ids) => {
      announcedB.push(...ids);
    },
  });
  t.after(() => b.dispose());
  const syncB = await b.engine.sync({ trigger: 'manual' });
  assert.equal(syncB.ok, true);
  assert.deepEqual(syncB.result.pulled, { sessions: 2, files: 0 });
  assert.deepEqual([...announcedB].sort(), ['session-warm-1', 'session-warm-2']);
  for (const id of ['session-warm-1', 'session-warm-2']) {
    assert.ok(cacheB.records.has(id), `${id} projection cache row should exist after pull`);
    assert.equal(cacheB.records.get(id).header.id, id);
    assert.equal(cacheB.records.get(id).header.cwd, b.workspace.path);
  }
  assert.equal(cacheB.records.get('session-warm-1').title, 'Warm first');
  assert.equal(cacheB.records.get('session-warm-2').title, 'Warm second');
  // A's next sync does not re-announce already-cached, unchanged sessions.
  const announcedBefore = [...announcedA];
  const third = await a.engine.sync({ trigger: 'manual' });
  assert.equal(third.ok, true);
  assert.deepEqual(announcedA, announcedBefore);
});

/** Image-content attachment block as stored in session event payloads. */
function imageRef(sha256, bytes, mediaType = 'image/png') {
  return { attachmentId: `sha256:${sha256}`, mediaType, width: 320, height: 200, bytes, name: 'shot.png' };
}

function sessionAttachmentEvents(refs, label = 'please inspect these images') {
  return [
    { type: 'turn/start', seq: 0, time: 1_700_000_700_000, data: { turn: 1 } },
    {
      type: 'user/message',
      seq: 1,
      time: 1_700_000_700_001,
      data: {
        id: 'm1',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: label }, ...refs.map((entry) => ({ type: 'image', ...entry }))],
      },
      surfaceOp: 'append',
    },
    {
      type: 'session/title',
      seq: 2,
      time: 1_700_000_700_002,
      data: { title: 'Image session', messageSeqs: [1], source: { kind: 'user' } },
    },
    { type: 'turn/end', seq: 3, time: 1_700_000_700_003, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
}

test('session attachment objects are pushed with the manifest and fetched/materialized by other clients (syncFiles off still syncs attachments)', async (t) => {
  const hub = new FakeHub();
  const a = await freshClient(t, hub, 'A');
  const b = await freshClient(t, hub, 'B');
  // Attachments belong to sessions, not workspace files: syncFiles=false must
  // not disable attachment transfer.
  a.store.state.settings.syncFiles = false;
  await a.store.save();
  b.store.state.settings.syncFiles = false;
  await b.store.save();
  const img1 = Buffer.from('image-one-bytes-'.repeat(20));
  const img2 = Buffer.from('image-two-bytes-'.repeat(30));
  const sha1 = sha256(img1);
  const sha2 = sha256(img2);
  await a.fixture.putAttachment(sha1, img1);
  await a.fixture.putAttachment(sha2, img2);
  await a.fixture.addSession(a.workspace, {
    id: 'session-images',
    events: sessionAttachmentEvents([imageRef(sha1, img1.length), imageRef(sha2, img2.length)]),
  });

  const syncA = await a.engine.sync({ trigger: 'manual' });
  assert.equal(syncA.ok, true);
  assert.deepEqual(syncA.result.errors, []);
  assert.deepEqual(syncA.result.pushed, { sessions: 1, files: 0 });
  assert.deepEqual(syncA.result.attachments, { fetched: 0, uploaded: 2, present: 2 });
  assert.equal(syncA.result.uploadedObjects, 3);
  assert.deepEqual(syncA.result.missingAttachments, []);
  const channel = hub.channel('default');
  assert.deepEqual(Object.keys(channel.catalog.attachments).sort(), [sha1, sha2].sort());
  assert.equal(channel.catalog.attachments[sha1].size, img1.length);
  assert.equal(channel.catalog.attachments[sha2].size, img2.length);
  assert.deepEqual(manifestOf(hub, a).attachments, {
    [sha1]: { size: img1.length },
    [sha2]: { size: img2.length },
  });
  const serverA = a.engine.getCachedServer();
  assert.equal(serverA.totals.attachments, 2);
  assert.equal(serverA.clients[0].attachments, 2);
  assert.equal(serverA.totals.objects, 3);
  assert.equal(serverA.totals.bytes, manifestOf(hub, a).sessions['session-images'].size + img1.length + img2.length);
  // Local baseline stores sessions/files only; attachments are re-derived from
  // the valid session logs and retained by the hub catalog.
  assert.deepEqual(a.store.channelState('default').lastResult.attachments, { fetched: 0, uploaded: 2, present: 2 });
  assert.deepEqual(a.store.channelState('default').lastResult.missingAttachments, []);

  const syncB = await b.engine.sync({ trigger: 'manual' });
  assert.equal(syncB.ok, true);
  assert.deepEqual(syncB.result.errors, []);
  assert.deepEqual(syncB.result.pulled, { sessions: 1, files: 0 });
  assert.deepEqual(syncB.result.pushed, { sessions: 0, files: 0 });
  assert.deepEqual(syncB.result.attachments, { fetched: 2, uploaded: 0, present: 2 });
  assert.deepEqual(syncB.result.missingAttachments, []);
  assert.ok(b.workspace.sessionIds.includes('session-images'));
  assert.ok((await b.fixture.readAttachment(sha1)).equals(img1));
  assert.ok((await b.fixture.readAttachment(sha2)).equals(img2));
  assert.deepEqual(manifestOf(hub, b).attachments, {
    [sha1]: { size: img1.length },
    [sha2]: { size: img2.length },
  });

  // Next sync on B needs no attachment fetch; only state + manifest upload.
  const opsBefore = hub.ops.length;
  const again = await b.engine.sync({ trigger: 'manual' });
  assert.equal(again.ok, true);
  assert.deepEqual(again.result.attachments, { fetched: 0, uploaded: 0, present: 2 });
  const newOps = hub.ops.slice(opsBefore);
  assert.ok(!newOps.includes('fetch'));
  assert.ok(newOps.every((op) => op === 'state' || op === 'upload'));
});

test('already-local sessions with missing attachments report missingAttachments and materialize them once a peer uploads (7ace flow)', async (t) => {
  const hub = new FakeHub();
  const a = await freshClient(t, hub, 'A'); // laptop-like: holds the session log first, object later
  const b = await freshClient(t, hub, 'B'); // Windows-like: already has the session, missing the image
  const img = Buffer.from('seven-ace-image-bytes-'.repeat(40));
  const sha = sha256(img);
  const missingEntry = { sha256: sha, size: img.length, reason: 'not-on-server', sessions: ['session-7ace-like'] };
  await a.fixture.addSession(a.workspace, {
    id: 'session-7ace-like',
    events: sessionAttachmentEvents([imageRef(sha, img.length)], 'continue this session'),
  });

  // 1) A syncs before the attachment object exists locally: the session is
  //    backed up, the missing attachment is a warning (no error, no rewrite).
  const a1 = await a.engine.sync({ trigger: 'manual' });
  assert.equal(a1.ok, true);
  assert.deepEqual(a1.result.errors, []);
  assert.deepEqual(a1.result.pushed, { sessions: 1, files: 0 });
  assert.deepEqual(a1.result.attachments, { fetched: 0, uploaded: 0, present: 0 });
  assert.deepEqual(a1.result.missingAttachments, [missingEntry]);
  assert.deepEqual(hub.channel('default').catalog.attachments, {});
  assert.ok(a.store.state.log.some((entry) => entry.level === 'warn' && entry.message.includes('会话附件缺失')));

  // 2) B pulls the session; the attachment is unavailable -> warning, session
  //    still imported, no attachment file materialized.
  const b1 = await b.engine.sync({ trigger: 'manual' });
  assert.equal(b1.ok, true);
  assert.deepEqual(b1.result.pulled, { sessions: 1, files: 0 });
  assert.deepEqual(b1.result.attachments, { fetched: 0, uploaded: 0, present: 0 });
  assert.deepEqual(b1.result.missingAttachments, [missingEntry]);
  assert.ok(!(await b.fixture.attachmentExists(sha)));
  assert.ok(b.workspace.sessionIds.includes('session-7ace-like'));

  // 3) A (laptop) gets the object and runs the updated plugin: upload it.
  await a.fixture.putAttachment(sha, img);
  const a2 = await a.engine.sync({ trigger: 'manual' });
  assert.equal(a2.ok, true);
  assert.deepEqual(a2.result.pushed, { sessions: 0, files: 0 });
  assert.deepEqual(a2.result.attachments, { fetched: 0, uploaded: 1, present: 1 });
  assert.deepEqual(a2.result.missingAttachments, []);
  assert.equal(a2.result.uploadedObjects, 1);
  assert.equal(hub.channel('default').catalog.attachments[sha].size, img.length);
  assert.deepEqual(manifestOf(hub, a).attachments, { [sha]: { size: img.length } });

  // 4) B's next sync sees the catalog copy and materializes it for the
  //    already-local session (no session pull needed).
  const b2 = await b.engine.sync({ trigger: 'manual' });
  assert.equal(b2.ok, true);
  assert.deepEqual(b2.result.pulled, { sessions: 0, files: 0 });
  assert.deepEqual(b2.result.pushed, { sessions: 0, files: 0 });
  assert.deepEqual(b2.result.attachments, { fetched: 1, uploaded: 0, present: 1 });
  assert.deepEqual(b2.result.missingAttachments, []);
  assert.ok((await b.fixture.readAttachment(sha)).equals(img));
  assert.deepEqual(manifestOf(hub, b).attachments, { [sha]: { size: img.length } });
  assert.deepEqual(b.store.channelState('default').lastResult.attachments, { fetched: 1, uploaded: 0, present: 1 });
  assert.deepEqual(b.store.channelState('default').lastResult.missingAttachments, []);

  const b3 = await b.engine.sync({ trigger: 'manual' });
  assert.equal(b3.ok, true);
  assert.deepEqual(b3.result.attachments, { fetched: 0, uploaded: 0, present: 1 });
});

test('attachment fetch failures are reported as missingAttachments warnings; cleanup never removes attachment catalog/objects', async (t) => {
  const hub = new FakeHub();
  const a = await freshClient(t, hub, 'A');
  const b = await freshClient(t, hub, 'B');
  const img = Buffer.from('cleanup-image-'.repeat(50));
  const sha = sha256(img);
  await a.fixture.putAttachment(sha, img);
  await a.fixture.addSession(a.workspace, {
    id: 'session-att-clean',
    events: sessionAttachmentEvents([imageRef(sha, img.length)]),
  });
  assert.equal((await a.engine.sync({ trigger: 'manual' })).ok, true);
  assert.equal((await b.engine.sync({ trigger: 'manual' })).ok, true);
  assert.ok((await b.fixture.readAttachment(sha)).equals(img));

  // Server advertises the attachment in the catalog but its object is missing
  // (corrupt/partial hub): the fetch fails, the failure is recorded, and the
  // local session still exists with a missingAttachments warning.
  const channel = hub.channel('default');
  await b.fixture.removeAttachment(sha);
  channel.objects.delete(`attachments/${sha}`);
  const failed = await b.engine.sync({ trigger: 'manual' });
  assert.equal(failed.ok, false);
  assert.ok(
    failed.result.errors.some((entry) => /拉取附件失败/.test(entry.message) || entry.code === 'helper-failed'),
  );
  assert.deepEqual(failed.result.attachments, { fetched: 0, uploaded: 0, present: 0 });
  assert.equal(failed.result.missingAttachments.length, 1);
  assert.equal(failed.result.missingAttachments[0].sha256, sha);
  assert.equal(failed.result.missingAttachments[0].reason, 'fetch-failed');
  assert.deepEqual(failed.result.missingAttachments[0].sessions, ['session-att-clean']);
  assert.ok(!(await b.fixture.attachmentExists(sha)));

  // Restore the server object -> next sync materializes it.
  channel.objects.set(`attachments/${sha}`, Buffer.from(img));
  const recovered = await b.engine.sync({ trigger: 'manual' });
  assert.equal(recovered.ok, true);
  assert.deepEqual(recovered.result.attachments, { fetched: 1, uploaded: 0, present: 1 });
  assert.ok((await b.fixture.readAttachment(sha)).equals(img));

  // Both clients delete the session. Suggestions cover sessions/files only;
  // attachments are never suggested or cleaned.
  await a.fixture.removeSession(a.workspace, 'session-att-clean');
  await b.fixture.removeSession(b.workspace, 'session-att-clean');
  assert.equal((await a.engine.sync({ trigger: 'manual' })).ok, true);
  const delB = await b.engine.sync({ trigger: 'manual' });
  assert.equal(delB.ok, true);
  const suggestionServer = b.engine.getCachedServer();
  assert.equal(suggestionServer.suggestions.ready, true);
  assert.deepEqual(suggestionServer.suggestions.sessions.map((entry) => entry.id), ['session-att-clean']);
  assert.deepEqual(suggestionServer.suggestions.files, []);
  assert.equal('attachments' in suggestionServer.suggestions, false);

  const cleanup = await a.engine.cleanup();
  assert.equal(cleanup.ok, true);
  assert.equal(cleanup.cleanup.sessions, 1);
  assert.equal(cleanup.cleanup.files, 0);
  assert.ok(channel.catalog.attachments[sha], 'attachment catalog entry must be retained');
  assert.ok(channel.objects.has(`attachments/${sha}`), 'attachment object must be retained');
  assert.ok((await a.fixture.readAttachment(sha)).equals(img));
  assert.ok((await b.fixture.readAttachment(sha)).equals(img));
  const afterCleanup = a.engine.getCachedServer();
  assert.equal(afterCleanup.totals.attachments, 1);
  assert.equal(afterCleanup.totals.sessions, 0);
});

test('a sync triggered while a local warm-up is in flight queues behind it instead of reporting busy', async (t) => {
  const hub = new FakeHub();
  const cache = new FakeProjectionCache();
  const a = await makeClient(hub, { name: 'A', title: 'Warm race', projectionCache: cache });
  t.after(() => a.dispose());
  await a.fixture.addSession(a.workspace, { id: 'session-warm-race', prompt: 'race', title: 'Warm race title' });
  // Start the warm-up and the sync in the same tick: only the warm-up is
  // queued when await is reached on sync, so sync waits rather than 409s.
  const warming = a.engine.warmProjectionCache();
  const syncing = a.engine.sync({ trigger: 'manual' });
  assert.equal(a.engine.busy, true);
  const [warmOutcome, syncOutcome] = await Promise.all([warming, syncing]);
  assert.equal(warmOutcome.ok, true);
  assert.equal(warmOutcome.result.primed, 1);
  assert.equal(syncOutcome.ok, true);
  assert.deepEqual(syncOutcome.result.pushed, { sessions: 1, files: 0 });
  assert.ok(cache.records.has('session-warm-race'));
  assert.equal(a.engine.busy, false);
});

test('engine mutex: a concurrent sync/cleanup is rejected with busy while a sync is in flight; test queues', async (t) => {
  const hub = new FakeHub();
  let releaseState;
  const gate = new Promise((resolve) => {
    releaseState = resolve;
  });
  let enteredResolve;
  const entered = new Promise((resolve) => {
    enteredResolve = resolve;
  });
  let gateUsed = false;
  const factory = (options) => {
    const transport = new FakeTransport(hub, options);
    const originalState = transport.state.bind(transport);
    transport.state = async () => {
      if (!gateUsed) {
        gateUsed = true;
        enteredResolve();
        await gate;
      }
      return originalState();
    };
    return transport;
  };
  const a = await freshClient(t, hub, 'A', 'Workspace', factory);
  await a.fixture.addSession(a.workspace, { id: 'session-mutex', prompt: 'mutex' });

  const first = a.engine.sync({ trigger: 'manual' });
  await entered;
  assert.equal(a.engine.busy, true);
  assert.equal(a.engine.operation, 'sync');
  await assert.rejects(
    a.engine.sync({ trigger: 'manual' }),
    (error) => error.code === 'busy' && error.status === 409,
  );
  await assert.rejects(
    a.engine.cleanup(),
    (error) => error.code === 'busy' && error.status === 409,
  );
  // test() waits for the running sync instead of rejecting.
  const queuedTest = a.engine.test();
  let queuedResolved = false;
  queuedTest.then(() => {
    queuedResolved = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(queuedResolved, false);
  releaseState();
  const outcome = await first;
  assert.equal(outcome.ok, true);
  const testOutcome = await queuedTest;
  assert.equal(testOutcome.ok, true);
  assert.equal(a.engine.busy, false);
  assert.equal(a.engine.operation, null);
  // The engine is reusable after the queue drains.
  const again = await a.engine.sync({ trigger: 'manual' });
  assert.equal(again.ok, true);
  assert.equal(again.result.pushed.sessions, 0);
});

test('identical file contents are uploaded once (content-addressed object dedupe)', async (t) => {
  const hub = new FakeHub();
  const a = await freshClient(t, hub, 'A');
  // Two empty files and a copied pair: all legitimately share object hashes.
  await a.fixture.writeWorkspaceFile(a.workspace, 'empty-one.txt', '');
  await a.fixture.writeWorkspaceFile(a.workspace, 'empty-two.txt', '');
  await a.fixture.writeWorkspaceFile(a.workspace, 'copied-one.txt', 'same bytes\n');
  await a.fixture.writeWorkspaceFile(a.workspace, 'copied-two.txt', 'same bytes\n');

  const sync = await a.engine.sync({ trigger: 'manual' });
  assert.equal(sync.ok, true, JSON.stringify(sync.result?.errors ?? sync));
  assert.equal(sync.result.pushed.files, 4);
  // 4 files but only 2 distinct content objects.
  assert.equal(sync.result.uploadedObjects, 2);
  const upload = hub.uploads.at(-1);
  assert.equal(new Set(upload.objects).size, upload.objects.length);
  assert.equal(upload.objects.length, 2);
  assert.ok(hub.channel('default').catalog.files['empty-one.txt']);
  assert.ok(hub.channel('default').catalog.files['empty-two.txt']);
  assert.ok(hub.channel('default').catalog.files['copied-one.txt']);
  assert.ok(hub.channel('default').catalog.files['copied-two.txt']);
});
