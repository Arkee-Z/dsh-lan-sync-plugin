/**
 * State store tests: fresh defaults, atomic persistence, legacy GitHub/LAN
 * migration with rollback backups, secret archival/removal, corrupt/unknown
 * state handling, per-channel state, and sanitization/bounds.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SECRET_BACKUP_NAME,
  STATE_BACKUP_NAME,
  STATE_SCHEMA,
  UNKNOWN_SCHEMA_BACKUP_NAME,
  UNREADABLE_BACKUP_NAME,
  LOG_LIMIT,
  StateStore,
  defaultChannelState,
  defaultSettings,
  migrateLegacyState,
} from '../lib/store.js';

const sha = (char) => char.repeat(64);

async function tempDir(prefix = 'dsh-hub-store-') {
  return mkdtemp(join(tmpdir(), prefix));
}

const silent = { debug() {}, info() {}, warn() {}, error() {} };

test('fresh state uses the SSH defaults, persists deviceId, and reloads stably', async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new StateStore({ dir, logger: silent });
  const state = await store.load();
  assert.equal(state.schema, STATE_SCHEMA);
  assert.ok(typeof state.deviceId === 'string' && state.deviceId.length >= 16);
  assert.ok(typeof state.deviceName === 'string' && state.deviceName.length > 0);
  assert.deepEqual(state.settings, {
    sshTarget: 'ch',
    sshPort: 22,
    sshKeyPath: '~/.ssh/id_ed25519_dsh_hub',
    remoteRoot: '~/.dsh-lan-sync-hub',
    channel: 'default',
    workspaceId: '',
    syncFiles: true,
    autoSyncMinutes: 15,
  });
  assert.deepEqual(state.channels, {});
  assert.deepEqual(state.log, []);
  assert.deepEqual(defaultSettings(), state.settings);
  assert.deepEqual(defaultChannelState(), {
    lastManifest: { sessions: {}, files: {} },
    tombstones: { sessions: {}, files: {} },
    rejected: { sessions: {} },
    lastSyncAt: null,
    lastResult: null,
  });

  // Fresh state is persisted immediately so deviceId is stable across restarts.
  const onDisk = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'));
  assert.equal(onDisk.schema, STATE_SCHEMA);
  assert.equal(onDisk.deviceId, state.deviceId);
  const again = new StateStore({ dir, logger: silent });
  const reloaded = await again.load();
  assert.equal(reloaded.deviceId, state.deviceId);
  assert.equal(reloaded.deviceName, state.deviceName);
  assert.equal(existsSync(join(dir, 'secret.json')), false);
  assert.equal(existsSync(join(dir, 'secret.pre-ssh.backup.json')), false);
});

test('legacy state@1 is backed up verbatim before migration, preserving identity/workspace/preferences', async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const legacy = {
    schema: 'dsh-lan-sync/state@1',
    deviceId: 'legacy-device-id',
    deviceName: 'Workstation',
    settings: {
      repository: 'Arkee-Z/dsh-lan-sync',
      branch: 'dsh-sync',
      apiBase: 'https://api.github.com',
      workspaceId: 'ws-legacy',
      syncFiles: false,
      autoSyncMinutes: 7,
    },
    github: { lastSyncAt: null, lastCommit: 'abc', lastError: 'GitHub API rate limit', account: { login: 'x' }, autoConfig: { done: true } },
    base: { files: { 'a.txt': { sha256: sha('a'), size: 1 } }, sessions: { s1: { sha256: sha('b'), size: 2 } } },
    peerBases: { peer: { files: {}, sessions: {} } },
    workspaceKeys: { 'ws-legacy': 'key' },
    workspaceMap: { key: 'ws-legacy' },
    log: [{ time: '2026-12-21T00:00:00.000Z', level: 'error', message: 'GitHub 同步失败：速率限制' }],
  };
  const legacyText = JSON.stringify(legacy, null, 2) + '\n';
  await writeFile(join(dir, 'state.json'), legacyText, 'utf8');
  const secretText = JSON.stringify({ githubToken: 'super-secret-token', lanKey: 'PAIR-CODE' }, null, 2) + '\n';
  await writeFile(join(dir, 'secret.json'), secretText, 'utf8');

  const store = new StateStore({ dir, logger: silent });
  const state = await store.load();
  assert.equal(store.migrated, true);
  assert.equal(state.schema, STATE_SCHEMA);
  assert.equal(state.deviceId, 'legacy-device-id');
  assert.equal(state.deviceName, 'Workstation');
  assert.deepEqual(state.settings, {
    sshTarget: 'ch',
    sshPort: 22,
    sshKeyPath: '~/.ssh/id_ed25519_dsh_hub',
    remoteRoot: '~/.dsh-lan-sync-hub',
    channel: 'default',
    workspaceId: 'ws-legacy',
    syncFiles: false,
    autoSyncMinutes: 7,
  });
  // No GitHub/LAN baseline, peers, account, auto-config or old log survive.
  assert.deepEqual(state.channels, {});
  assert.equal('github' in state, false);
  assert.equal('base' in state, false);
  assert.equal('peerBases' in state, false);
  assert.equal('workspaceKeys' in state, false);
  assert.equal('workspaceMap' in state, false);
  assert.ok(state.log.every((entry) => !entry.message.includes('GitHub')));
  assert.ok(state.log.some((entry) => entry.message.includes(STATE_BACKUP_NAME)));

  // Backups are byte-exact rollback artifacts.
  assert.equal(await readFile(join(dir, STATE_BACKUP_NAME), 'utf8'), legacyText);
  assert.equal(await readFile(join(dir, SECRET_BACKUP_NAME), 'utf8'), secretText);
  // The legacy secret is archived and removed from the live directory.
  assert.equal(existsSync(join(dir, 'secret.json')), false);

  // New live state has no token or GitHub/LAN fields.
  const stateText = await readFile(join(dir, 'state.json'), 'utf8');
  assert.ok(!stateText.includes('super-secret-token'));
  assert.ok(!stateText.includes('PAIR-CODE'));
  assert.ok(!stateText.includes('githubToken'));
  assert.ok(!stateText.includes('repository'));
  assert.ok(!stateText.includes('github'));
  const onDisk = JSON.parse(stateText);
  assert.equal(onDisk.schema, STATE_SCHEMA);
  assert.equal(onDisk.deviceId, 'legacy-device-id');

  // A second load is idempotent: no migration, backups untouched.
  await writeFile(join(dir, STATE_BACKUP_NAME), 'marker', 'utf8');
  const second = new StateStore({ dir, logger: silent });
  const reloaded = await second.load();
  assert.equal(second.migrated, false);
  assert.equal(reloaded.deviceId, 'legacy-device-id');
  assert.equal(reloaded.settings.workspaceId, 'ws-legacy');
  assert.equal(await readFile(join(dir, STATE_BACKUP_NAME), 'utf8'), 'marker');
});

test('migration fills defaults for missing/invalid legacy preferences', () => {
  const migrated = migrateLegacyState({
    schema: 'dsh-lan-sync/state@1',
    deviceId: '',
    settings: { syncFiles: 'yes', autoSyncMinutes: 9999 },
  });
  assert.equal(migrated.schema, STATE_SCHEMA);
  assert.ok(migrated.deviceId.length >= 16);
  assert.equal(migrated.settings.workspaceId, '');
  assert.equal(migrated.settings.syncFiles, true);
  assert.equal(migrated.settings.autoSyncMinutes, 15);
  assert.equal(migrated.settings.sshTarget, 'ch');
});

test('a pre-existing backup is never overwritten by migration', async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'state.json'), JSON.stringify({ schema: 'dsh-lan-sync/state@1', deviceId: 'old', settings: {} }), 'utf8');
  await writeFile(join(dir, STATE_BACKUP_NAME), 'keep-this-old-backup', 'utf8');
  const store = new StateStore({ dir, logger: silent });
  const state = await store.load();
  assert.equal(state.deviceId, 'old');
  assert.equal(await readFile(join(dir, STATE_BACKUP_NAME), 'utf8'), 'keep-this-old-backup');
});

test('an unreadable state file is backed up before defaults replace it', async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'state.json'), '{ this is not json', 'utf8');
  const store = new StateStore({ dir, logger: silent });
  const state = await store.load();
  assert.equal(state.schema, STATE_SCHEMA);
  assert.equal(await readFile(join(dir, UNREADABLE_BACKUP_NAME), 'utf8'), '{ this is not json');
  assert.ok(state.log.some((entry) => entry.level === 'warn' && entry.message.includes(UNREADABLE_BACKUP_NAME)));
});

test('an unknown future schema is preserved for rollback instead of being migrated', async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const future = JSON.stringify({ schema: 'dsh-lan-sync/state@99', secretField: 'future-value' });
  await writeFile(join(dir, 'state.json'), future, 'utf8');
  const store = new StateStore({ dir, logger: silent });
  const state = await store.load();
  assert.equal(state.schema, STATE_SCHEMA);
  assert.equal(await readFile(join(dir, UNKNOWN_SCHEMA_BACKUP_NAME), 'utf8'), future);
  assert.ok(state.log.some((entry) => entry.level === 'warn' && entry.message.includes('state@99')));
});

test('per-channel state persists lastManifest/tombstones/lastResult/lastSyncAt and sanitizes bad entries', async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new StateStore({ dir, logger: silent });
  await store.load();
  assert.equal(store.channelState('default').lastManifest.sessions && Object.keys(store.channelState('default').lastManifest.sessions).length, 0);
  assert.throws(() => store.ensureChannel('bad/name'), TypeError);
  assert.throws(() => store.setChannelState('../x', {}), TypeError);
  assert.deepEqual(store.channelState('bad/name'), defaultChannelState());

  const channel = store.ensureChannel('default');
  assert.equal(store.channelState('default'), channel);
  store.setChannelState('work', {
    lastManifest: {
      sessions: {
        s1: { sha256: sha('a'), size: 10, title: '  A\tTitle  ' },
        'bad sha': { sha256: 'nope', size: 1 },
        'bad size': { sha256: sha('b'), size: -1 },
        'bad id\n': { sha256: sha('c'), size: 1 },
      },
      files: {
        'docs/a.md': { sha256: sha('d'), size: 20 },
        '../escape.txt': { sha256: sha('e'), size: 1 },
        '/abs.txt': { sha256: sha('f'), size: 1 },
        'trailing/': { sha256: sha('9'), size: 1 },
      },
    },
    tombstones: {
      sessions: {
        gone: { at: '2026-12-22T00:00:00.000Z', sha256: sha('a'), size: 10 },
        bad: { sha256: 'nope' },
      },
      files: {
        'gone.txt': { at: '2026-12-22T00:00:00.000Z' },
        '../bad': { at: '2026-12-22T00:00:00.000Z' },
      },
    },
    rejected: {
      sessions: {
        quarantined: {
          sha256: sha('f'),
          reason: 'current-generation delivery marker names the wrong Session',
          at: '2026-12-22T09:00:00.000Z',
        },
        'bad sha': { sha256: 'nope', reason: 'drop me' },
        'bad\nid': { sha256: sha('a'), reason: 'drop me' },
        missinghash: { reason: 'drop me' },
      },
    },
    lastSyncAt: '2026-12-22T10:00:00.000Z',
    lastResult: {
      at: '2026-12-22T10:00:00.000Z',
      trigger: 'manual',
      channel: 'work',
      pulled: { sessions: 2, files: 1 },
      pushed: { sessions: 3, files: 4 },
      uploadedObjects: 5,
      skipped: [{ kind: 'session', id: 'bad', reason: 'invalid', detail: 'header-only', extra: 'drop' }],
      ambiguous: { sessions: ['s-div'], files: ['f-div'] },
      errors: [{ code: 'ssh-failed', message: 'boom', extra: 'drop' }],
    },
  });
  const saved = store.channelState('work');
  assert.deepEqual(saved.lastManifest.sessions, { s1: { sha256: sha('a'), size: 10, title: 'A Title' } });
  assert.deepEqual(saved.lastManifest.files, { 'docs/a.md': { sha256: sha('d'), size: 20 } });
  // A valid key with a bad hash still keeps its tombstone (conservative: the
  // record stays deleted); unsafe keys are dropped.
  assert.deepEqual(saved.tombstones.sessions, {
    gone: { at: '2026-12-22T00:00:00.000Z', sha256: sha('a'), size: 10 },
    bad: {},
  });
  assert.deepEqual(saved.tombstones.files, { 'gone.txt': { at: '2026-12-22T00:00:00.000Z' } });
  // Rejected/quarantine entries require a safe id + valid content hash; they
  // are keyed by id and bound to the rejected hash.
  assert.deepEqual(saved.rejected.sessions, {
    quarantined: {
      sha256: sha('f'),
      reason: 'current-generation delivery marker names the wrong Session',
      at: '2026-12-22T09:00:00.000Z',
    },
  });
  assert.equal(saved.lastSyncAt, '2026-12-22T10:00:00.000Z');
  assert.deepEqual(saved.lastResult.skipped, [{ kind: 'session', id: 'bad', reason: 'invalid', detail: 'header-only' }]);
  assert.deepEqual(saved.lastResult.errors, [{ code: 'ssh-failed', message: 'boom' }]);
  assert.deepEqual(saved.lastResult.ambiguous, { sessions: ['s-div'], files: ['f-div'] });

  await store.save();
  const reloaded = new StateStore({ dir, logger: silent });
  await reloaded.load();
  assert.deepEqual(reloaded.channelState('work'), saved);
  assert.equal(reloaded.state.deviceId, store.state.deviceId);
});

test('logs are bounded, truncated, and level-checked', async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new StateStore({ dir, logger: silent });
  await store.load();
  for (let i = 0; i < LOG_LIMIT + 10; i += 1) store.appendLog(i % 2 === 0 ? 'info' : 'weird', `message-${i}-${'x'.repeat(700)}`);
  assert.equal(store.state.log.length, LOG_LIMIT);
  assert.equal(store.state.log[0].message, `message-10-${'x'.repeat(700)}`.slice(0, 600));
  assert.ok(store.state.log.every((entry) => entry.message.length <= 600));
  assert.ok(store.state.log.every((entry) => ['info', 'warn', 'error'].includes(entry.level)));
  assert.equal(store.state.log[LOG_LIMIT - 1].message, `message-${LOG_LIMIT + 9}-${'x'.repeat(700)}`.slice(0, 600));
  await store.save();
  const reloaded = new StateStore({ dir, logger: silent });
  await reloaded.load();
  assert.equal(reloaded.state.log.length, LOG_LIMIT);
});
