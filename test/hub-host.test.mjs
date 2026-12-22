/**
 * Host route tests for the SSH backup backend. Loads index.js into a fake
 * Cordis context backed by a real DshDataAdapter over temp DSH homes and a fake
 * SSH transport (config.transport) over the in-memory FakeHub.
 *
 * Covers: status contract (no SSH), trust fence, method guards, settings
 * validation/persistence/cache invalidation, test success/failure shapes,
 * sync end-to-end + second client, cleanup confirmation/retention, busy 409,
 * auto timer (SSH only), legacy state migration through the host, and the
 * absence of GitHub/LAN routes or secrets.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { apply } from '../index.js';
import { StateStore, STATE_SCHEMA, STATE_BACKUP_NAME, SECRET_BACKUP_NAME } from '../lib/store.js';
import {
  FakeHub,
  FakeProjectionCache,
  FakeTransport,
  makeDshFixture,
  makeFakeSessionController,
  makeFakeTransportFactory,
  silentLogger,
} from './support/hub-fixture.mjs';

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const API = '/dsh-lan-sync';

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(key, value) {
      this.headers[key.toLowerCase()] = String(value);
    },
    end(chunk = '') {
      this.body = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    },
  };
}

function makeReq(method, body, options = {}) {
  const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  return {
    method,
    headers: {
      ...(body === undefined
        ? {}
        : {
            'content-type': options.contentType ?? 'application/json',
            'content-length': String(Buffer.byteLength(text)),
          }),
      ...(options.headers ?? {}),
    },
    async *[Symbol.asyncIterator]() {
      if (text !== '') yield Buffer.from(text, 'utf8');
    },
    resume() {},
  };
}

function makeFakeTimers() {
  const intervals = [];
  return {
    intervals,
    setInterval(fn, ms) {
      const handle = { fn, ms, cleared: false, unref() {} };
      intervals.push(handle);
      return handle;
    },
    clearInterval(handle) {
      if (handle) handle.cleared = true;
    },
  };
}

function makeHarness({ fixture, stateDir, transport, connection, timers, services, warmOnStartup }) {
  const routes = new Map();
  const disposers = [];
  const emitted = [];
  const ctx = {
    logger: silent,
    connection: connection ?? { requestRejection() { return false; } },
    webServer: {
      register(route) {
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      },
    },
    workspaceRegistry: fixture.registry,
    sessionPersistence: fixture.persistence,
    agents: fixture.agents,
    get(name) {
      if (services !== undefined && Object.prototype.hasOwnProperty.call(services, name)) return services[name];
      if (name === 'sessions') return fixture.sessions;
      return undefined;
    },
    emit(name, ...args) {
      emitted.push({ name, args });
    },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
  };
  apply(ctx, {
    stateDir: stateDir ?? join(fixture.home, 'state'),
    transport,
    timers,
    ...(warmOnStartup === undefined ? {} : { warmOnStartup }),
  });
  async function call(method, path, body, reqOptions) {
    const route = routes.get(path);
    assert.ok(route, `route ${path} should be registered`);
    const res = makeRes();
    await route.handler(makeReq(method, body, reqOptions), res);
    let json = null;
    if (res.body) {
      try {
        json = JSON.parse(res.body);
      } catch {
        json = null;
      }
    }
    return { status: res.statusCode, headers: res.headers, json, text: res.body };
  }
  async function dispose() {
    for (const fn of disposers.reverse()) {
      try {
        await fn();
      } catch {
        /* best-effort test cleanup */
      }
    }
  }
  return { call, dispose, routes, emitted };
}

async function waitFor(predicate, { timeout = 3000, interval = 10 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error('waitFor timed out');
}

async function setupWorkspace(fixture, { title = 'Workspace One' } = {}) {
  return fixture.addWorkspace({ id: 'ws-1', title, path: join(fixture.home, 'workspace') });
}

async function saveWorkspace(harness, workspace, extra = {}) {
  const response = await harness.call('POST', `${API}/settings`, { workspaceId: workspace.id, ...extra });
  assert.equal(response.status, 200, `settings save failed: ${response.text}`);
  assert.equal(response.json.ok, true);
  return response;
}

function makeBlockingFactory(hub) {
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
  return { factory, entered, release: () => releaseState() };
}

// ---------------------------------------------------------------------------

test('status has the DESIGN shape, uses defaults, never SSHes, and enforces method guards', async (t) => {
  const fixture = await makeDshFixture();
  t.after(() => fixture.dispose());
  const workspace = await setupWorkspace(fixture);
  const hub = new FakeHub();
  const harness = makeHarness({ fixture, transport: makeFakeTransportFactory(hub) });
  t.after(() => harness.dispose());

  const status = await harness.call('GET', `${API}/status`);
  assert.equal(status.status, 200);
  assert.equal(status.headers['cache-control'], 'no-store');
  assert.match(status.headers['content-type'], /application\/json/);
  const body = status.json;
  assert.equal(body.ok, true);
  assert.deepEqual(body.settings, {
    sshTarget: 'ch',
    sshPort: 22,
    sshKeyPath: '~/.ssh/id_ed25519_dsh_hub',
    remoteRoot: '~/.dsh-lan-sync-hub',
    channel: 'default',
    workspaceId: '',
    syncFiles: true,
    autoSyncMinutes: 15,
  });
  assert.deepEqual(body.workspaces, [{ id: 'ws-1', title: 'Workspace One', path: workspace.path }]);
  assert.equal(body.workspace, null);
  assert.equal(typeof body.client.id, 'string');
  assert.ok(body.client.id.length > 0);
  assert.equal(typeof body.client.name, 'string');
  assert.equal(body.client.platform, process.platform);
  assert.equal(body.server, null);
  assert.equal(body.lastResult, null);
  assert.equal(body.lastSyncAt, null);
  assert.equal(body.busy, false);
  assert.equal(body.operation, null);
  assert.deepEqual(body.logs, []);
  assert.equal(body.app.version, '0.3.1');
  assert.equal(body.app.deviceId, body.client.id);
  assert.equal(body.app.deviceName, body.client.name);
  // The status route never touches the SSH transport.
  assert.deepEqual(hub.ops, []);

  // 405 method guards.
  const postStatus = await harness.call('POST', `${API}/status`, {});
  assert.equal(postStatus.status, 405);
  assert.equal(postStatus.headers.allow, 'GET');
  for (const path of ['settings', 'test', 'sync', 'cleanup']) {
    const response = await harness.call('GET', `${API}/${path}`);
    assert.equal(response.status, 405, `GET ${path}`);
    assert.equal(response.headers.allow, 'POST');
  }
  // No GitHub/LAN/auto-config/reset routes are registered.
  assert.deepEqual(
    [...harness.routes.keys()].sort(),
    ['cleanup', 'settings', 'status', 'sync', 'test', 'warm-cache'].map((name) => `${API}/${name}`).sort(),
  );
  for (const old of ['lan-sync', 'lan/rotate', 'auto', 'reset', 'refresh']) {
    assert.equal(harness.routes.has(`${API}/${old}`), false, `old route ${old} must be gone`);
  }
  // No secret material in status.
  assert.ok(!/githubToken|lanKey|password|private key/i.test(status.text));
});

test('the connection trust fence rejects requests before any route work', async (t) => {
  const fixture = await makeDshFixture();
  t.after(() => fixture.dispose());
  await setupWorkspace(fixture);
  const hub = new FakeHub();
  const harness = makeHarness({
    fixture,
    transport: makeFakeTransportFactory(hub),
    connection: { requestRejection() { return 403; } },
  });
  t.after(() => harness.dispose());
  const response = await harness.call('GET', `${API}/status`);
  assert.equal(response.status, 403);
  assert.equal(response.text, '');
  assert.deepEqual(hub.ops, []);
});

test('settings validate every field, preserve untouched values, persist, and clear the server cache only on SSH-setting changes', async (t) => {
  const fixture = await makeDshFixture();
  t.after(() => fixture.dispose());
  const workspace = await setupWorkspace(fixture);
  const hub = new FakeHub();
  const harness = makeHarness({ fixture, transport: makeFakeTransportFactory(hub) });
  t.after(() => harness.dispose());
  const initial = (await harness.call('GET', `${API}/status`)).json;
  const deviceId = initial.client.id;

  // --- validation (each rejected without half-applying anything) -----------
  const cases = [
    [{ sshTarget: 'bad target' }, 400, 'invalid-ssh-target'],
    [{ sshTarget: '-oProxyCommand=x' }, 400, 'invalid-ssh-target'],
    [{ sshPort: 0 }, 400, 'invalid-ssh-port'],
    [{ sshPort: 70000 }, 400, 'invalid-ssh-port'],
    [{ sshPort: 'abc' }, 400, 'invalid-ssh-port'],
    [{ sshKeyPath: '' }, 400, 'invalid-ssh-key-path'],
    [{ sshKeyPath: 'bad\nkey' }, 400, 'invalid-ssh-key-path'],
    [{ remoteRoot: '~/x;rm' }, 400, 'invalid-remote-root'],
    [{ remoteRoot: '~/x"y' }, 400, 'invalid-remote-root'],
    [{ channel: 'bad channel' }, 400, 'invalid-channel'],
    [{ channel: 'a/b' }, 400, 'invalid-channel'],
    [{ channel: 'x'.repeat(65) }, 400, 'invalid-channel'],
    [{ syncFiles: 'yes' }, 400, 'invalid-settings'],
    [{ autoSyncMinutes: 2.5 }, 400, 'invalid-settings'],
    [{ autoSyncMinutes: 1441 }, 400, 'invalid-settings'],
    [{ workspaceId: 42 }, 400, 'invalid-workspace'],
  ];
  for (const [body, status, code] of cases) {
    const response = await harness.call('POST', `${API}/settings`, body);
    assert.equal(response.status, status, JSON.stringify(body));
    assert.equal(response.json.ok, false);
    assert.equal(response.json.error.code, code, JSON.stringify(body));
    assert.equal(typeof response.json.error.message, 'string');
  }
  const missingWorkspace = await harness.call('POST', `${API}/settings`, { workspaceId: 'missing' });
  assert.equal(missingWorkspace.status, 404);
  assert.equal(missingWorkspace.json.error.code, 'workspace-not-found');
  // A batch with one invalid field must not apply the valid one.
  const mixed = await harness.call('POST', `${API}/settings`, { sshTarget: 'changed', sshPort: 0 });
  assert.equal(mixed.status, 400);
  assert.equal((await harness.call('GET', `${API}/status`)).json.settings.sshTarget, 'ch');

  // Body/content-type errors.
  assert.equal((await harness.call('POST', `${API}/settings`, undefined)).status, 200, 'empty body is an empty subset');
  const badJson = await harness.call('POST', `${API}/settings`, '{not json');
  assert.equal(badJson.status, 400);
  assert.equal(badJson.json.error.code, 'bad-request');
  const arrayBody = await harness.call('POST', `${API}/settings`, [1, 2]);
  assert.equal(arrayBody.status, 400);
  assert.equal(arrayBody.json.error.code, 'bad-request');
  const wrongType = await harness.call('POST', `${API}/settings`, { sshTarget: 'x' }, { contentType: 'text/plain' });
  assert.equal(wrongType.status, 415);
  assert.equal(wrongType.json.error.code, 'unsupported-media-type');

  // --- valid save -----------------------------------------------------------
  const saved = await harness.call('POST', `${API}/settings`, {
    sshTarget: 'backup@192.0.2.10',
    sshPort: 2222,
    sshKeyPath: '~/.ssh/id_ed25519_dsh_hub',
    remoteRoot: '~/dsh backup/hub',
    channel: 'team-a',
    workspaceId: workspace.id,
    syncFiles: false,
    autoSyncMinutes: 30,
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.ok, true);
  const status = saved.json.status;
  assert.deepEqual(status.settings, {
    sshTarget: 'backup@192.0.2.10',
    sshPort: 2222,
    sshKeyPath: '~/.ssh/id_ed25519_dsh_hub',
    remoteRoot: '~/dsh backup/hub',
    channel: 'team-a',
    workspaceId: 'ws-1',
    syncFiles: false,
    autoSyncMinutes: 30,
  });
  assert.deepEqual(status.workspace, { id: 'ws-1', title: 'Workspace One', path: workspace.path });
  assert.equal(status.client.id, deviceId, 'deviceId must be stable across settings changes');
  assert.equal(status.server, null);

  // Untouched fields survive a partial save; old GitHub/LAN fields are ignored
  // and never persisted or returned.
  const partial = await harness.call('POST', `${API}/settings`, {
    autoSyncMinutes: 0,
    githubToken: 'super-secret-token',
    repository: 'Arkee-Z/dsh-lan-sync',
    lanKey: 'PAIR-CODE',
    deviceName: 'ignored-name',
  });
  assert.equal(partial.status, 200);
  assert.equal(partial.json.status.settings.sshTarget, 'backup@192.0.2.10');
  assert.equal(partial.json.status.settings.channel, 'team-a');
  assert.equal(partial.json.status.settings.workspaceId, 'ws-1');
  assert.equal(partial.json.status.settings.autoSyncMinutes, 0);
  assert.ok(!partial.text.includes('super-secret-token'));
  assert.ok(!partial.text.includes('PAIR-CODE'));
  assert.ok(!/githubToken|lanKey|repository/i.test(partial.text));
  const stateText = await readFile(join(fixture.home, 'state', 'state.json'), 'utf8');
  assert.ok(!stateText.includes('super-secret-token'));
  assert.ok(!stateText.includes('PAIR-CODE'));
  assert.ok(!/github|repository|lanKey/i.test(stateText));
  const onDisk = JSON.parse(stateText);
  assert.equal(onDisk.schema, STATE_SCHEMA);
  assert.equal(onDisk.deviceId, deviceId);

  // --- server-cache invalidation rules --------------------------------------
  const tested = await harness.call('POST', `${API}/test`);
  assert.equal(tested.json.ok, true);
  assert.equal(tested.json.status.server.connected, true);
  assert.equal(tested.json.status.server.channel, 'team-a');
  // Changing workspace/syncFiles/autoSyncMinutes keeps the cached server view.
  const keepCache = await harness.call('POST', `${API}/settings`, { syncFiles: true, autoSyncMinutes: 5 });
  assert.equal(keepCache.json.status.server.connected, true);
  assert.equal(keepCache.json.status.server.channel, 'team-a');
  // Changing any SSH/channel setting clears it until the next test/sync/cleanup.
  for (const change of [{ channel: 'team-b' }, { sshTarget: 'other-host' }, { sshPort: 22 }, { sshKeyPath: '~/.ssh/other_key' }, { remoteRoot: '~/other-hub' }]) {
    await harness.call('POST', `${API}/test`);
    const response = await harness.call('POST', `${API}/settings`, change);
    assert.equal(response.status, 200, JSON.stringify(change));
    assert.equal(response.json.status.server, null, `cache should clear for ${JSON.stringify(change)}`);
    // Restore defaults for the next iteration.
    await harness.call('POST', `${API}/settings`, { channel: 'team-a', sshTarget: 'ch', sshPort: 2222, sshKeyPath: '~/.ssh/id_ed25519_dsh_hub', remoteRoot: '~/dsh backup/hub' });
  }
  assert.equal((await harness.call('GET', `${API}/status`)).json.server, null, 'status never SSHes to rebuild the cache');
});

test('test route reports host/python/helper on success and a structured error on failure; status caches it without SSH', async (t) => {
  const fixture = await makeDshFixture();
  t.after(() => fixture.dispose());
  await setupWorkspace(fixture);
  const hub = new FakeHub();
  const harness = makeHarness({ fixture, transport: makeFakeTransportFactory(hub) });
  t.after(() => harness.dispose());
  await saveWorkspace(harness, fixture.registry.list()[0]);

  const ok = await harness.call('POST', `${API}/test`);
  assert.equal(ok.status, 200);
  assert.equal(ok.json.ok, true);
  assert.deepEqual(ok.json.test, { hostname: 'fake-hub', python: '3.13.0', helperVersion: '1.1.0-test' });
  assert.equal(ok.json.error, undefined);
  const server = ok.json.status.server;
  assert.equal(server.connected, true);
  assert.equal(server.error, null);
  assert.equal(typeof server.checkedAt, 'string');
  assert.equal(server.channel, 'default');
  assert.equal(server.helperVersion, '1.1.0-test');
  assert.deepEqual(server.clients, []);
  assert.deepEqual(server.totals, { sessions: 0, files: 0, attachments: 0, sessionVersions: 0, fileVersions: 0, objects: 0, bytes: 0 });
  assert.deepEqual(server.suggestions, { ready: false, sessions: [], files: [] });
  assert.ok(ok.json.status.logs.some((entry) => entry.message.includes('SSH 连接正常')));
  assert.deepEqual(hub.ops, ['test']);

  // /status reuses the cached server state and never SSHes.
  for (let i = 0; i < 3; i += 1) {
    const status = await harness.call('GET', `${API}/status`);
    assert.equal(status.json.server.connected, true);
    assert.equal(status.json.server.helperVersion, '1.1.0-test');
  }
  assert.deepEqual(hub.ops, ['test']);

  // Failed test: HTTP 200 with ok:false, test:null, error:{code,message}; the
  // transport stderr is not exposed; the cache becomes disconnected.
  hub.failNext('test', Object.assign(new Error('Permission denied (publickey).'), { code: 'ssh-failed', stderr: 'debug1: secret-looking stderr' }));
  const failed = await harness.call('POST', `${API}/test`);
  assert.equal(failed.status, 200);
  assert.equal(failed.json.ok, false);
  assert.equal(failed.json.test, null);
  assert.deepEqual(failed.json.error, { code: 'ssh-failed', message: 'Permission denied (publickey).' });
  assert.ok(!failed.text.includes('secret-looking stderr'));
  const disconnected = failed.json.status.server;
  assert.equal(disconnected.connected, false);
  assert.deepEqual(disconnected.error, { code: 'ssh-failed', message: 'Permission denied (publickey).' });
  assert.equal(disconnected.helperVersion, null);
  assert.deepEqual(disconnected.clients, []);
  assert.deepEqual(disconnected.totals, { sessions: 0, files: 0, attachments: 0, sessionVersions: 0, fileVersions: 0, objects: 0, bytes: 0 });
  assert.equal(disconnected.suggestions.ready, false);
  assert.ok(failed.json.status.logs.some((entry) => entry.level === 'warn' && entry.message.includes('SSH 连接测试失败')));
  assert.deepEqual(hub.ops, ['test', 'test']);
  // A later successful test replaces the error cache.
  const recovered = await harness.call('POST', `${API}/test`);
  assert.equal(recovered.json.ok, true);
  assert.equal(recovered.json.status.server.connected, true);
  assert.equal(recovered.json.status.server.error, null);
});

test('sync route end to end: push, second-client pull, retention suggestions, explicit cleanup with confirmation', async (t) => {
  const hub = new FakeHub();
  const fixtureA = await makeDshFixture();
  const fixtureB = await makeDshFixture();
  t.after(() => fixtureA.dispose());
  t.after(() => fixtureB.dispose());
  const workspaceA = await setupWorkspace(fixtureA, { title: 'Shared Workspace' });
  const workspaceB = await setupWorkspace(fixtureB, { title: 'Shared Workspace' });
  const harnessA = makeHarness({ fixture: fixtureA, transport: makeFakeTransportFactory(hub) });
  const harnessB = makeHarness({ fixture: fixtureB, transport: makeFakeTransportFactory(hub) });
  t.after(() => harnessA.dispose());
  t.after(() => harnessB.dispose());
  await saveWorkspace(harnessA, workspaceA);
  await saveWorkspace(harnessB, workspaceB);

  await fixtureA.addSession(workspaceA, { id: 'session-both', prompt: 'shared session', title: 'Shared' });
  await fixtureA.addSession(workspaceA, { id: 'session-a-only', prompt: 'only A', title: 'A only' });
  await fixtureA.writeWorkspaceFile(workspaceA, 'notes/both.md', 'both content');

  // First sync on A: push sessions + file; the route response shape is exact.
  const syncA1 = await harnessA.call('POST', `${API}/sync`);
  assert.equal(syncA1.status, 200);
  assert.equal(syncA1.json.ok, true);
  const result = syncA1.json.result;
  assert.deepEqual(Object.keys(result).sort(), [
    'ambiguous',
    'at',
    'attachments',
    'channel',
    'errors',
    'missingAttachments',
    'pulled',
    'pushed',
    'skipped',
    'trigger',
    'uploadedObjects',
  ]);
  assert.equal(result.trigger, 'manual');
  assert.equal(result.channel, 'default');
  assert.deepEqual(result.pushed, { sessions: 2, files: 1 });
  assert.deepEqual(result.pulled, { sessions: 0, files: 0 });
  assert.equal(result.uploadedObjects, 3);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.ambiguous, { sessions: [], files: [] });
  assert.deepEqual(result.skipped, []);
  const statusA1 = syncA1.json.status;
  assert.deepEqual(statusA1.lastResult, result);
  assert.equal(statusA1.lastSyncAt, result.at);
  assert.equal(statusA1.busy, false);
  assert.equal(statusA1.server.connected, true);
  assert.equal(statusA1.server.clients.length, 1);
  assert.equal(statusA1.server.clients[0].isSelf, true);
  assert.equal(statusA1.server.clients[0].sessions, 2);
  assert.equal(statusA1.server.clients[0].files, 1);
  assert.equal(statusA1.server.suggestions.ready, false);
  assert.ok(statusA1.logs.some((entry) => entry.message.includes('SSH 备份同步完成')));
  assert.equal(syncA1.json.error, undefined);

  // Second client syncs: auto-pulls the single current hashes and registers.
  const syncB1 = await harnessB.call('POST', `${API}/sync`);
  assert.equal(syncB1.status, 200);
  assert.equal(syncB1.json.ok, true);
  assert.deepEqual(syncB1.json.result.pulled, { sessions: 2, files: 1 });
  assert.deepEqual(syncB1.json.result.pushed, { sessions: 0, files: 0 });
  assert.equal(syncB1.json.result.uploadedObjects, 0);
  assert.ok(workspaceB.sessionIds.includes('session-both'));
  assert.ok(workspaceB.sessionIds.includes('session-a-only'));
  assert.equal(await readFile(join(workspaceB.path, 'notes', 'both.md'), 'utf8'), 'both content');
  const serverB = syncB1.json.status.server;
  assert.equal(serverB.clients.length, 2);
  assert.equal(serverB.clients.filter((client) => client.isSelf).length, 1);
  assert.equal(serverB.clients.find((client) => client.isSelf).clientId, syncB1.json.status.client.id);
  assert.equal(serverB.totals.sessions, 2);
  assert.equal(serverB.totals.files, 1);
  assert.equal(serverB.suggestions.ready, true);
  assert.deepEqual(serverB.suggestions.sessions, []);
  assert.deepEqual(serverB.suggestions.files, []);
  // No session-sync-* conflict copies were created on the second client.
  const copyDirs = [];
  const walkSessions = async (dir) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.includes('session-sync')) copyDirs.push(entry.name);
      if (entry.isDirectory()) await walkSessions(join(dir, entry.name));
    }
  };
  await walkSessions(fixtureB.sessionsRoot);
  assert.deepEqual(copyDirs, []);
  // Second sync on B is a no-op: no new objects/pulls.
  const syncB2 = await harnessB.call('POST', `${API}/sync`);
  assert.equal(syncB2.json.ok, true);
  assert.deepEqual(syncB2.json.result.pulled, { sessions: 0, files: 0 });
  assert.deepEqual(syncB2.json.result.pushed, { sessions: 0, files: 0 });
  assert.equal(syncB2.json.result.uploadedObjects, 0);

  // --- cleanup requires explicit confirmation ------------------------------
  for (const body of [{}, { confirm: false }, { confirm: 'true' }, { confirm: 1 }]) {
    const rejected = await harnessA.call('POST', `${API}/cleanup`, body);
    assert.equal(rejected.status, 400, JSON.stringify(body));
    assert.equal(rejected.json.ok, false);
    assert.equal(rejected.json.error.code, 'confirmation-required');
    assert.deepEqual(hub.cleanups, []);
  }
  // Confirmed cleanup with nothing orphaned removes nothing and succeeds.
  const emptyCleanup = await harnessA.call('POST', `${API}/cleanup`, { confirm: true });
  assert.equal(emptyCleanup.status, 200);
  assert.equal(emptyCleanup.json.ok, true);
  assert.deepEqual(emptyCleanup.json.cleanup, {
    sessions: 0,
    files: 0,
    objects: 0,
    bytes: 0,
    sessionIds: [],
    filePaths: [],
  });
  assert.equal(emptyCleanup.json.status.server.suggestions.ready, true);
  assert.ok(hub.channel('default').catalog.sessions['session-both']);

  // Both clients strip session-both + the file (the user deleted them); each
  // client's local deletion is tombstoned and only becomes a suggestion after
  // NO client manifest holds the record.
  await fixtureA.removeSession(workspaceA, 'session-both');
  await fixtureA.removeWorkspaceFile(workspaceA, 'notes/both.md');
  const delA = await harnessA.call('POST', `${API}/sync`);
  assert.equal(delA.json.ok, true);
  assert.deepEqual(delA.json.result.pushed, { sessions: 0, files: 0 });
  assert.deepEqual(delA.json.status.server.suggestions.sessions, []);
  assert.deepEqual(delA.json.status.server.suggestions.files, []);
  assert.ok(hub.channel('default').catalog.sessions['session-both'], 'local delete must not delete server catalog');

  await fixtureB.removeSession(workspaceB, 'session-both');
  await fixtureB.removeWorkspaceFile(workspaceB, 'notes/both.md');
  const delB = await harnessB.call('POST', `${API}/sync`);
  assert.equal(delB.json.ok, true);
  const suggestions = delB.json.status.server.suggestions;
  assert.equal(suggestions.ready, true);
  assert.deepEqual(suggestions.sessions.map((entry) => entry.id), ['session-both']);
  assert.equal(suggestions.sessions[0].title, 'Shared');
  assert.deepEqual(suggestions.sessions[0].clients, []);
  assert.deepEqual(suggestions.files.map((entry) => entry.path), ['notes/both.md']);
  assert.equal(suggestions.files[0].clients.length, 0);
  // A-only session is still listed by A/B? A holds session-a-only; B pulled it,
  // so it is definitely not suggested.
  assert.ok(!suggestions.sessions.some((entry) => entry.id === 'session-a-only'));
  assert.ok(hub.channel('default').catalog.sessions['session-both'], 'still no automatic deletion');
  assert.ok(hub.channel('default').catalog.files['notes/both.md']);

  // Explicit cleanup removes only the orphaned records.
  const clientManifestsBefore = structuredClone(hub.channel('default').clients);
  const cleanup = await harnessA.call('POST', `${API}/cleanup`, { confirm: true });
  assert.equal(cleanup.status, 200);
  assert.equal(cleanup.json.ok, true);
  assert.equal(cleanup.json.error, undefined);
  const summary = cleanup.json.cleanup;
  assert.equal(summary.sessions, 1);
  assert.equal(summary.files, 1);
  assert.deepEqual(summary.sessionIds, ['session-both']);
  assert.deepEqual(summary.filePaths, ['notes/both.md']);
  assert.ok(summary.objects >= 2);
  assert.ok(summary.bytes > 0);
  const channel = hub.channel('default');
  assert.equal(channel.catalog.sessions['session-both'], undefined);
  assert.equal(channel.catalog.files['notes/both.md'], undefined);
  assert.ok(channel.catalog.sessions['session-a-only']);
  assert.deepEqual(channel.clients, clientManifestsBefore, 'cleanup must not modify client manifests');
  const afterCleanup = cleanup.json.status;
  assert.deepEqual(afterCleanup.server.suggestions, { ready: true, sessions: [], files: [] });
  assert.equal(afterCleanup.server.totals.sessions, 1);
  assert.equal(afterCleanup.server.totals.files, 0);
  assert.ok(afterCleanup.logs.some((entry) => entry.message.includes('服务端清理完成')));
  // Local deletion left the other local records intact on both clients.
  assert.ok(!workspaceA.sessionIds.includes('session-both'));
  assert.ok(workspaceA.sessionIds.includes('session-a-only'));
  assert.ok(!workspaceB.sessionIds.includes('session-both'));
  assert.ok(workspaceB.sessionIds.includes('session-a-only'));
});

test('overlapping sync/cleanup are rejected with 409 busy while a sync is in flight; status stays responsive and test queues', async (t) => {
  const fixture = await makeDshFixture();
  t.after(() => fixture.dispose());
  const workspace = await setupWorkspace(fixture);
  await fixture.addSession(workspace, { id: 'session-busy', prompt: 'busy test' });
  const hub = new FakeHub();
  const blocking = makeBlockingFactory(hub);
  const harness = makeHarness({ fixture, transport: blocking.factory });
  t.after(() => harness.dispose());
  await saveWorkspace(harness, workspace);

  const firstSync = harness.call('POST', `${API}/sync`);
  await blocking.entered;
  const busyStatus = await harness.call('GET', `${API}/status`);
  assert.equal(busyStatus.status, 200);
  assert.equal(busyStatus.json.busy, true);
  assert.equal(busyStatus.json.operation, 'sync');
  assert.equal(busyStatus.json.server, null);

  const secondSync = await harness.call('POST', `${API}/sync`);
  assert.equal(secondSync.status, 409);
  assert.equal(secondSync.json.ok, false);
  assert.equal(secondSync.json.error.code, 'busy');
  assert.equal(typeof secondSync.json.error.message, 'string');

  const busyCleanup = await harness.call('POST', `${API}/cleanup`, { confirm: true });
  assert.equal(busyCleanup.status, 409);
  assert.equal(busyCleanup.json.error.code, 'busy');

  // /test waits for the running sync instead of failing.
  const queuedTest = harness.call('POST', `${API}/test`);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(hub.ops.includes('test'), false, 'test must not overlap the sync');
  blocking.release();

  const first = await firstSync;
  assert.equal(first.status, 200);
  assert.equal(first.json.ok, true);
  assert.deepEqual(first.json.result.pushed, { sessions: 1, files: 0 });
  const tested = await queuedTest;
  assert.equal(tested.status, 200);
  assert.equal(tested.json.ok, true);
  assert.deepEqual(hub.ops, ['state', 'upload', 'test']);
  const status = await harness.call('GET', `${API}/status`);
  assert.equal(status.json.busy, false);
  assert.equal(status.json.lastResult.trigger, 'manual');
  assert.equal(status.json.server.connected, true);
  assert.equal(status.json.server.clients.length, 1);
  // Manual sync route does not let the caller fake the trigger.
  const spoof = await harness.call('POST', `${API}/sync`, { trigger: 'auto' });
  assert.equal(spoof.json.ok, true);
  assert.equal(spoof.json.result.trigger, 'manual');
});

test('auto sync timer runs SSH sync only, skips without a workspace, and restarts/clears on settings changes', async (t) => {
  const fixture = await makeDshFixture();
  t.after(() => fixture.dispose());
  const workspace = await setupWorkspace(fixture, { title: 'Timer WS' });
  await fixture.addSession(workspace, { id: 'session-timer', prompt: 'timer prompt', title: 'Timer session' });
  const hub = new FakeHub();
  const timers = makeFakeTimers();
  const harness = makeHarness({ fixture, transport: makeFakeTransportFactory(hub), timers });
  t.after(() => harness.dispose());

  // Fresh state defaults to 15 minutes; the timer exists but syncs nothing
  // until a workspace is selected.
  const initial = await harness.call('GET', `${API}/status`);
  assert.equal(initial.json.settings.autoSyncMinutes, 15);
  assert.equal(timers.intervals.length, 1);
  assert.equal(timers.intervals[0].ms, 15 * 60 * 1000);
  await timers.intervals[0].fn();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(hub.ops, [], 'auto timer must not sync without a selected workspace');

  // Select the workspace: the timer restarts (old handle cleared).
  const saved = await saveWorkspace(harness, workspace);
  assert.equal(saved.json.status.settings.autoSyncMinutes, 15);
  assert.equal(timers.intervals[0].cleared, true);
  assert.equal(timers.intervals.length, 2);
  const active = timers.intervals[1];
  assert.equal(active.cleared, false);
  assert.equal(active.ms, 15 * 60 * 1000);

  // Fire the timer: it runs the same SSH sync with trigger 'auto'.
  await active.fn();
  await waitFor(() => hub.uploads.length === 1);
  const afterAuto = await harness.call('GET', `${API}/status`);
  assert.equal(afterAuto.json.busy, false);
  assert.equal(afterAuto.json.lastResult.trigger, 'auto');
  assert.deepEqual(afterAuto.json.lastResult.pushed, { sessions: 1, files: 0 });
  assert.ok(typeof afterAuto.json.lastSyncAt === 'string');
  assert.equal(afterAuto.json.server.connected, true);
  // Only SSH hub operations happened; no GitHub/LAN/test calls were made.
  assert.deepEqual(hub.ops, ['state', 'upload']);

  // Setting the interval to 0 clears the timer; a new value creates a new one.
  const off = await harness.call('POST', `${API}/settings`, { autoSyncMinutes: 0 });
  assert.equal(off.status, 200);
  assert.equal(off.json.status.settings.autoSyncMinutes, 0);
  assert.equal(active.cleared, true);
  assert.equal(timers.intervals.length, 2);
  const on = await harness.call('POST', `${API}/settings`, { autoSyncMinutes: 7 });
  assert.equal(on.status, 200);
  assert.equal(timers.intervals.length, 3);
  assert.equal(timers.intervals[2].cleared, false);
  assert.equal(timers.intervals[2].ms, 7 * 60 * 1000);
  // A failed auto sync records an error result and does not crash; the timer
  // callback catches the busy race / sync errors internally.
  hub.failNext('state', Object.assign(new Error('connection refused'), { code: 'ssh-failed' }));
  await timers.intervals[2].fn();
  await waitFor(async () => {
    const status = await harness.call('GET', `${API}/status`);
    return status.json.busy === false && status.json.lastResult && status.json.lastResult.errors.length === 1;
  });
  const failedStatus = await harness.call('GET', `${API}/status`);
  assert.equal(failedStatus.json.lastResult.trigger, 'auto');
  assert.equal(failedStatus.json.lastResult.errors[0].code, 'ssh-failed');
  assert.equal(failedStatus.json.server.connected, false);
  assert.equal(failedStatus.json.server.error.code, 'ssh-failed');
  assert.equal(failedStatus.json.busy, false);
});

test('legacy GitHub/LAN state is migrated on host start with rollback backups and preserved identity/workspace', async (t) => {
  const fixture = await makeDshFixture();
  t.after(() => fixture.dispose());
  const workspace = await setupWorkspace(fixture);
  const stateDir = join(fixture.home, 'state');
  await mkdir(stateDir, { recursive: true });
  const legacy = {
    schema: 'dsh-lan-sync/state@1',
    deviceId: 'legacy-device-id',
    deviceName: 'Workstation',
    settings: {
      repository: 'Arkee-Z/dsh-lan-sync',
      branch: 'dsh-sync',
      apiBase: 'https://api.github.com',
      workspaceId: 'ws-1',
      syncFiles: true,
      autoSyncMinutes: 0,
    },
    github: { lastSyncAt: null, lastError: 'GitHub rate limited', account: { login: 'demo-user' } },
    base: { files: { 'x': { sha256: 'a'.repeat(64), size: 1 } }, sessions: {} },
    peerBases: {},
    workspaceKeys: {},
    workspaceMap: {},
    log: [{ time: '2026-12-21T00:00:00.000Z', level: 'error', message: 'GitHub 同步失败' }],
  };
  const legacyText = JSON.stringify(legacy, null, 2) + '\n';
  await writeFile(join(stateDir, 'state.json'), legacyText, 'utf8');
  await writeFile(join(stateDir, 'secret.json'), JSON.stringify({ githubToken: 'old-token-value', lanKey: 'OLD-KEY' }), 'utf8');

  const hub = new FakeHub();
  const timers = makeFakeTimers();
  const harness = makeHarness({
    fixture,
    stateDir,
    transport: makeFakeTransportFactory(hub),
    timers,
  });
  t.after(() => harness.dispose());

  const status = await harness.call('GET', `${API}/status`);
  assert.equal(status.status, 200);
  assert.equal(status.json.ok, true);
  assert.equal(status.json.app.deviceId, 'legacy-device-id');
  assert.equal(status.json.client.name, 'Workstation');
  assert.deepEqual(status.json.settings, {
    sshTarget: 'ch',
    sshPort: 22,
    sshKeyPath: '~/.ssh/id_ed25519_dsh_hub',
    remoteRoot: '~/.dsh-lan-sync-hub',
    channel: 'default',
    workspaceId: 'ws-1',
    syncFiles: true,
    autoSyncMinutes: 0,
  });
  assert.deepEqual(status.json.workspace, { id: 'ws-1', title: 'Workspace One', path: workspace.path });
  assert.equal(status.json.server, null);
  assert.ok(status.json.logs.some((entry) => entry.message.includes(STATE_BACKUP_NAME)));
  assert.ok(status.json.logs.every((entry) => !/GitHub/i.test(entry.message)));
  assert.ok(!/GitHub/i.test(status.text));
  assert.ok(!status.text.includes('old-token-value'));
  // autoSyncMinutes 0 -> no timer created.
  assert.equal(timers.intervals.length, 0);

  // Rollback artifacts and removal of the live legacy secret.
  assert.equal(await readFile(join(stateDir, STATE_BACKUP_NAME), 'utf8'), legacyText);
  assert.ok(existsSync(join(stateDir, SECRET_BACKUP_NAME)));
  assert.equal(existsSync(join(stateDir, 'secret.json')), false);
  const migratedText = await readFile(join(stateDir, 'state.json'), 'utf8');
  assert.ok(!/github|repository|old-token-value|OLD-KEY/i.test(migratedText));
  assert.equal(JSON.parse(migratedText).schema, STATE_SCHEMA);
  // The host can sync right away with the preserved workspace selection.
  await harness.call('POST', `${API}/settings`, { autoSyncMinutes: 0 });
  await fixture.addSession(workspace, { id: 'session-legacy', prompt: 'after migration' });
  const sync = await harness.call('POST', `${API}/sync`);
  assert.equal(sync.status, 200);
  assert.equal(sync.json.ok, true);
  assert.deepEqual(sync.json.result.pushed, { sessions: 1, files: 0 });
  assert.equal(sync.json.status.server.clients[0].isSelf, true);
});

test('POST warm-cache primes missing projection caches, emits api-session/added with cached titles, and is local-only', async (t) => {
  const cache = new FakeProjectionCache();
  const fixture = await makeDshFixture('dsh-hub-host-warm-', { projectionCache: cache });
  t.after(() => fixture.dispose());
  const workspace = await setupWorkspace(fixture);
  await fixture.addSession(workspace, { id: 'session-restored-1', prompt: 'restored one', title: 'Restored One' });
  await fixture.addSession(workspace, { id: 'session-restored-2', prompt: 'restored two', title: 'Restored Two' });
  const hub = new FakeHub();
  const timers = makeFakeTimers();
  const harness = makeHarness({
    fixture,
    transport: makeFakeTransportFactory(hub),
    timers,
    warmOnStartup: false,
    services: { sessionProjectionCache: cache, sessionController: makeFakeSessionController(cache) },
  });
  t.after(() => harness.dispose());
  await saveWorkspace(harness, workspace, { autoSyncMinutes: 0 });
  assert.equal(cache.records.size, 0, 'nothing primed before the trigger');

  const response = await harness.call('POST', `${API}/warm-cache`);
  assert.equal(response.status, 200);
  assert.equal(response.json.ok, true);
  const result = response.json.result;
  assert.equal(result.workspaceId, 'ws-1');
  assert.equal(result.available, true);
  assert.equal(result.scanned, 2);
  assert.equal(result.alreadyCached, 0);
  assert.equal(result.primed, 2);
  assert.deepEqual([...result.primedIds].sort(), ['session-restored-1', 'session-restored-2']);
  assert.deepEqual(result.errors, []);
  assert.equal(response.json.error, undefined);
  assert.equal(response.json.status.lastResult, null);
  assert.equal(response.json.status.server, null);
  assert.ok(response.json.status.logs.some((entry) => entry.message.includes('投影缓存已预热')));
  // Local only: no SSH and no sync/test/cleanup occurred.
  assert.deepEqual(hub.ops, []);
  assert.equal(cache.records.size, 2);

  // Open clients receive api-session/added with the cached projection block
  // (title + sessionListMetadata) so the row/title refresh without a click.
  const added = harness.emitted
    .filter((event) => event.name === 'api-session/added')
    .map((event) => event.args[0]);
  assert.equal(added.length, 2);
  for (const summary of added) {
    assert.ok(['session-restored-1', 'session-restored-2'].includes(summary.sessionId));
    assert.equal(summary.agentAvailable, false);
    assert.equal(summary.running, false);
    assert.equal(summary.formatStatus, 'current');
    assert.equal(summary.cwd, workspace.path);
    assert.equal(summary.blank, false);
    assert.equal(summary.projections.kind, 'cached');
    assert.equal(summary.projections.values.title.startsWith('Restored '), true);
    assert.equal(summary.projections.values.sessionListMetadata.blank, false);
  }
  assert.deepEqual(added.map((summary) => summary.sessionId).sort(), ['session-restored-1', 'session-restored-2']);

  // Second call: everything is cached -> no priming and no duplicate events.
  const again = await harness.call('POST', `${API}/warm-cache`);
  assert.equal(again.status, 200);
  assert.equal(again.json.ok, true);
  assert.equal(again.json.result.primed, 0);
  assert.equal(again.json.result.alreadyCached, 2);
  assert.equal(again.json.result.scanned, 2);
  assert.equal(again.json.result.primedIds.length, 0);
  assert.equal(harness.emitted.filter((event) => event.name === 'api-session/added').length, 2);
  assert.deepEqual(hub.ops, []);

  // Validation and method guard.
  const missing = await harness.call('POST', `${API}/warm-cache`, { workspaceId: 'missing' });
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.code, 'workspace-not-found');
  const badType = await harness.call('POST', `${API}/warm-cache`, { workspaceId: 42 });
  assert.equal(badType.status, 400);
  assert.equal(badType.json.error.code, 'invalid-workspace');
  const wrongMethod = await harness.call('GET', `${API}/warm-cache`);
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.allow, 'POST');
  const badJson = await harness.call('POST', `${API}/warm-cache`, '{oops');
  assert.equal(badJson.status, 400);
  assert.equal(badJson.json.error.code, 'bad-request');
});

test('startup warm-up primes missing caches and announces sessions without SSH or auto sync', async (t) => {
  const cache = new FakeProjectionCache();
  const fixture = await makeDshFixture('dsh-hub-host-startup-', { projectionCache: cache });
  t.after(() => fixture.dispose());
  const workspace = await setupWorkspace(fixture);
  await fixture.addSession(workspace, { id: 'session-cold-1', prompt: 'cold one', title: 'Cold One' });
  await fixture.addSession(workspace, { id: 'session-cold-2', prompt: 'cold two', title: 'Cold Two' });
  // Simulate a previously persisted state with the workspace selected and auto
  // sync off; plugin start triggers the background warm-up.
  const store = new StateStore({ dir: join(fixture.home, 'state'), logger: silent });
  await store.load();
  store.state.settings.workspaceId = workspace.id;
  store.state.settings.autoSyncMinutes = 0;
  await store.save();
  const hub = new FakeHub();
  const timers = makeFakeTimers();
  const harness = makeHarness({
    fixture,
    transport: makeFakeTransportFactory(hub),
    timers,
    services: { sessionProjectionCache: cache, sessionController: makeFakeSessionController(cache) },
  });
  t.after(() => harness.dispose());

  await waitFor(
    () =>
      cache.records.size === 2 &&
      harness.emitted.filter((event) => event.name === 'api-session/added').length === 2,
  );
  assert.deepEqual(hub.ops, [], 'startup warm-up is local only and never SSHes');
  assert.equal(timers.intervals.length, 0, 'auto sync stays off (autoSyncMinutes 0)');
  const status = await harness.call('GET', `${API}/status`);
  assert.equal(status.status, 200);
  assert.equal(status.json.server, null);
  assert.ok(status.json.logs.some((entry) => entry.message.includes('投影缓存已预热')));
  const added = harness.emitted
    .filter((event) => event.name === 'api-session/added')
    .map((event) => event.args[0]);
  assert.deepEqual(added.map((summary) => summary.sessionId).sort(), ['session-cold-1', 'session-cold-2']);
  for (const summary of added) {
    assert.equal(summary.projections.kind, 'cached');
    assert.ok(summary.projections.values.title.startsWith('Cold '));
  }
});

test('warm-up is fail-soft when the sessionController or projection-cache service is unavailable', async (t) => {
  // No sessionController: priming still happens, no event is emitted, no throw.
  const cache = new FakeProjectionCache();
  const fixture = await makeDshFixture('dsh-hub-host-nocontroller-', { projectionCache: cache });
  t.after(() => fixture.dispose());
  const workspace = await setupWorkspace(fixture);
  await fixture.addSession(workspace, { id: 'session-nocontroller', prompt: 'x', title: 'No controller' });
  const hub = new FakeHub();
  const harness = makeHarness({
    fixture,
    transport: makeFakeTransportFactory(hub),
    timers: makeFakeTimers(),
    warmOnStartup: false,
    services: { sessionProjectionCache: cache },
  });
  t.after(() => harness.dispose());
  await saveWorkspace(harness, workspace, { autoSyncMinutes: 0 });
  const response = await harness.call('POST', `${API}/warm-cache`);
  assert.equal(response.status, 200);
  assert.equal(response.json.ok, true);
  assert.equal(response.json.result.primed, 1);
  assert.ok(cache.records.has('session-nocontroller'));
  assert.equal(harness.emitted.filter((event) => event.name === 'api-session/added').length, 0);

  // No projection-cache service at all: the route succeeds as a no-op.
  const fixture2 = await makeDshFixture('dsh-hub-host-nocache-');
  t.after(() => fixture2.dispose());
  const workspace2 = await setupWorkspace(fixture2);
  const harness2 = makeHarness({
    fixture: fixture2,
    transport: makeFakeTransportFactory(hub),
    timers: makeFakeTimers(),
    warmOnStartup: false,
  });
  t.after(() => harness2.dispose());
  await saveWorkspace(harness2, workspace2, { autoSyncMinutes: 0 });
  const noCache = await harness2.call('POST', `${API}/warm-cache`);
  assert.equal(noCache.status, 200);
  assert.equal(noCache.json.ok, true);
  assert.equal(noCache.json.result.available, false);
  assert.equal(noCache.json.result.primed, 0);
  assert.equal(noCache.json.result.scanned, 0);
  assert.deepEqual(noCache.json.result.errors, []);
});

test('a sync pull primes the pulled session cache and emits api-session/added to the open client', async (t) => {
  const hub = new FakeHub();
  const cacheA = new FakeProjectionCache();
  const cacheB = new FakeProjectionCache();
  const fixtureA = await makeDshFixture('dsh-hub-host-pull-a-', { projectionCache: cacheA });
  const fixtureB = await makeDshFixture('dsh-hub-host-pull-b-', { projectionCache: cacheB });
  t.after(() => fixtureA.dispose());
  t.after(() => fixtureB.dispose());
  const workspaceA = await fixtureA.addWorkspace({ id: 'ws-a', title: 'Pull WS', path: join(fixtureA.home, 'workspace') });
  const workspaceB = await fixtureB.addWorkspace({ id: 'ws-a', title: 'Pull WS', path: join(fixtureB.home, 'workspace') });
  const harnessA = makeHarness({
    fixture: fixtureA,
    transport: makeFakeTransportFactory(hub),
    timers: makeFakeTimers(),
    warmOnStartup: false,
    services: { sessionProjectionCache: cacheA, sessionController: makeFakeSessionController(cacheA) },
  });
  const harnessB = makeHarness({
    fixture: fixtureB,
    transport: makeFakeTransportFactory(hub),
    timers: makeFakeTimers(),
    warmOnStartup: false,
    services: { sessionProjectionCache: cacheB, sessionController: makeFakeSessionController(cacheB) },
  });
  t.after(() => harnessA.dispose());
  t.after(() => harnessB.dispose());
  await saveWorkspace(harnessA, workspaceA, { autoSyncMinutes: 0 });
  await saveWorkspace(harnessB, workspaceB, { autoSyncMinutes: 0 });
  await fixtureA.addSession(workspaceA, { id: 'session-pulled', prompt: 'pulled prompt', title: 'Pulled title' });

  const syncA = await harnessA.call('POST', `${API}/sync`);
  assert.equal(syncA.status, 200);
  assert.equal(syncA.json.ok, true);
  assert.equal(syncA.json.result.pushed.sessions, 1);
  // A's own new session was primed and announced too.
  assert.deepEqual(
    harnessA.emitted.filter((event) => event.name === 'api-session/added').map((event) => event.args[0].sessionId),
    ['session-pulled'],
  );

  const syncB = await harnessB.call('POST', `${API}/sync`);
  assert.equal(syncB.status, 200);
  assert.equal(syncB.json.ok, true);
  assert.deepEqual(syncB.json.result.pulled, { sessions: 1, files: 0 });
  // The pulled session was primed before attach and announced with the cached
  // projection block, so an open client shows the row and title immediately.
  assert.ok(cacheB.records.has('session-pulled'));
  assert.equal(cacheB.records.get('session-pulled').title, 'Pulled title');
  const addedB = harnessB.emitted
    .filter((event) => event.name === 'api-session/added')
    .map((event) => event.args[0]);
  assert.equal(addedB.length, 1);
  assert.equal(addedB[0].sessionId, 'session-pulled');
  assert.equal(addedB[0].projections.kind, 'cached');
  assert.equal(addedB[0].projections.values.title, 'Pulled title');
  assert.equal(addedB[0].cwd, workspaceB.path);
  assert.equal(addedB[0].agentAvailable, false);
  assert.ok(workspaceB.sessionIds.includes('session-pulled'));
});
