/**
 * Host half of DSH LAN Sync — SSH backup hub edition.
 *
 * Wires durable local settings, the DSH workspace/session adapter, the SSH hub
 * sync engine, and the same-origin routes consumed by the Web UI. There is no
 * GitHub API, no LAN UDP/HTTP service, and no automatic configuration: the
 * only network path is the SSH connection to the backup hub.
 *
 * Routes (all trust-fenced through ctx.connection.requestRejection, no-store):
 *   GET  /dsh-lan-sync/status    cached state only; never SSHes
 *   POST /dsh-lan-sync/settings  subset of settings; validates and persists
 *   POST /dsh-lan-sync/test      SSH connectivity + helper install + state
 *   POST /dsh-lan-sync/sync      push/pull once (409 while another sync runs)
 *   POST /dsh-lan-sync/cleanup   explicit server cleanup ({confirm:true})
 *
 * Auto sync: an interval timer (setting `autoSyncMinutes`, 0 = off) runs the
 * same SSH sync; nothing is synced automatically at plugin startup.
 */
import { StateStore } from './lib/store.js';
import { DshDataAdapter } from './lib/dsh-data.js';
import {
  HubSyncEngine,
  HubSyncError,
  asHubError,
  validateAutoSyncMinutes,
  validateChannel,
  validateRemoteRoot,
  validateSshKeyPath,
  validateSshPort,
  validateSshTarget,
} from './lib/hub.js';
import { SshHubTransport } from './lib/ssh.js';

export const inject = ['webServer', 'connection', 'workspaceRegistry', 'sessionPersistence', 'agents'];

const APP_VERSION = '0.3.1';
const API = '/dsh-lan-sync';
const MAX_JSON_BODY = 64 * 1024;
/** Settings that change how/where the SSH hub is reached; a change clears the cached server state. */
const SSH_SETTING_KEYS = ['sshTarget', 'sshPort', 'sshKeyPath', 'remoteRoot', 'channel'];

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(payload));
}

function sendMethodNotAllowed(res, allow) {
  res.statusCode = 405;
  res.setHeader('allow', allow);
  res.end();
}

function rejectUntrusted(ctx, req, res) {
  const connection = Reflect.get(ctx, 'connection');
  if (connection === undefined || typeof connection.requestRejection !== 'function') {
    sendJson(res, 503, {
      ok: false,
      error: { code: 'connection-unavailable', message: 'The Web connection trust fence is unavailable.' },
    });
    return true;
  }
  const rejection = connection.requestRejection(req);
  if (rejection === undefined || rejection === null || rejection === false) return false;
  res.statusCode = typeof rejection === 'number' ? rejection : 403;
  res.end();
  return true;
}

function sendError(res, error) {
  const hubError = asHubError(error);
  sendJson(res, hubError.status ?? 500, {
    ok: false,
    error: { code: hubError.code, message: hubError.message },
  });
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Read an optional Cordis service without requiring it in `inject` and without
 * ever throwing (the service may be absent or not active in other hosts/tests).
 */
function optionalService(ctx, name) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(name) : undefined;
  } catch {
    return undefined;
  }
}

async function readJsonBody(req, { maxBytes = MAX_JSON_BODY, emptyOk = true } = {}) {
  const length = Number(req.headers?.['content-length']);
  if (Number.isFinite(length) && length > maxBytes) {
    req.resume?.();
    throw new HubSyncError('payload-too-large', '请求体过大。', 413);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.byteLength;
    if (size > maxBytes) {
      req.resume?.();
      throw new HubSyncError('payload-too-large', '请求体过大。', 413);
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks, size).toString('utf8');
  if (text.trim() === '') {
    if (emptyOk) return {};
    throw new HubSyncError('bad-request', '请求体不能为空。', 400);
  }
  const type = String(req.headers?.['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase();
  if (type !== 'application/json') {
    throw new HubSyncError('unsupported-media-type', 'content-type 必须是 application/json。', 415);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HubSyncError('bad-request', '请求体不是有效的 JSON。', 400);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HubSyncError('bad-request', '请求体必须是 JSON 对象。', 400);
  }
  return parsed;
}

export function apply(ctx, config = {}) {
  const logger = ctx.logger ?? console;
  const stateDir = config.stateDir ?? process.env.DSH_LAN_SYNC_DIR;

  const store = new StateStore({ dir: stateDir, logger });
  const adapter = new DshDataAdapter({
    workspaceRegistry: ctx.workspaceRegistry,
    sessionPersistence: ctx.sessionPersistence,
    agents: ctx.agents,
    sessions: optionalService(ctx, 'sessions'),
    // Resolved lazily (optional, fail-soft): the projection cache service is
    // used only to prime missing rows for imported / restored sessions.
    projectionCache: () => optionalService(ctx, 'sessionProjectionCache'),
    logger,
    dshHome: process.env.DSH_HOME,
    // Session-artifact backups live under the plugin state dir
    // (`<stateDir>/backups/sessions`), never inside the synced workspace.
    stateDir: store.dir,
  });

  // Test/deployment hook: `config.transport` may be a transport instance or a
  // factory; the default is the real SSH transport built from saved settings.
  const transportOverride = config.transport;
  const createTransport = (options) => {
    if (transportOverride !== undefined) {
      return typeof transportOverride === 'function' ? transportOverride(options) : transportOverride;
    }
    return new SshHubTransport(options);
  };

  const engine = new HubSyncEngine({
    store,
    adapter,
    createTransport,
    logger,
    onSessionsAdded: announceSessionsAdded,
  });
  // Optional timer hooks (tests); production uses the real interval timer.
  const timers = config.timers ?? {
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (handle) => clearInterval(handle),
  };
  let autoTimer;
  let startupWarmTimer;
  let stopped = false;
  let initError = null;

  /**
   * Announce newly imported or cache-primed sessions to open Web clients.
   *
   * The Host `api-session/added` event is on DSH's forwarded-event allowlist;
   * clients merge the summary and its `cached` projection block, so a session
   * that was only imported on disk (no live Session is created) appears with
   * its title immediately. Summaries come from `sessionController.list()`
   * (the same shape the session list serves, including the cached projection
   * block read from the projection cache we just primed). Fail-soft: if the
   * controller or emit is unavailable, priming still happened and the next
   * list refresh serves the title.
   */
  async function announceSessionsAdded(ids) {
    if (!Array.isArray(ids) || ids.length === 0) return;
    const unique = [...new Set(ids.filter((id) => typeof id === 'string' && id !== ''))];
    if (unique.length === 0) return;
    if (typeof ctx.emit !== 'function') return;
    const wanted = new Set(unique);
    const summaries = new Map();
    try {
      const controller = optionalService(ctx, 'sessionController');
      if (controller !== undefined && controller !== null && typeof controller.list === 'function') {
        const listed = await controller.list({}, undefined);
        const items = Array.isArray(listed?.items) ? listed.items : Array.isArray(listed) ? listed : [];
        for (const item of items) {
          if (item !== null && typeof item === 'object' && typeof item.sessionId === 'string' && wanted.has(item.sessionId)) {
            summaries.set(item.sessionId, item);
          }
        }
      }
    } catch (error) {
      logger.debug?.(`dsh-lan-sync: session list read for announcements failed: ${messageOf(error)}`);
    }
    for (const id of unique) {
      const summary = summaries.get(id);
      if (summary === undefined) continue;
      try {
        ctx.emit('api-session/added', summary);
      } catch (error) {
        logger.debug?.(`dsh-lan-sync: api-session/added emit failed for ${id}: ${messageOf(error)}`);
      }
    }
  }

  function updateAutoTimer() {
    if (autoTimer) {
      timers.clearInterval(autoTimer);
      autoTimer = undefined;
    }
    if (stopped) return;
    const minutes = store.state.settings.autoSyncMinutes;
    if (!Number.isFinite(minutes) || minutes <= 0) return;
    autoTimer = timers.setInterval(() => {
      if (stopped || engine.busy) return;
      const settings = store.state.settings;
      if (!settings.workspaceId || !settings.sshTarget || !settings.channel) return;
      engine.sync({ trigger: 'auto' }).catch((error) => {
        logger.debug?.(`dsh-lan-sync: auto sync failed: ${messageOf(error)}`);
      });
    }, minutes * 60 * 1000);
    autoTimer.unref?.();
  }

  const ready = (async () => {
    await store.load();
    if (stopped) return;
    updateAutoTimer();
    // Warm missing projection-cache rows for existing local sessions (for
    // example restored historical logs) after startup, without blocking ready.
    // Local only, fail-soft; no SSH and no sync is started here. Tests can set
    // `warmOnStartup: false` and call POST /warm-cache instead.
    if (config.warmOnStartup !== false && store.state.settings.workspaceId) {
      startupWarmTimer = setTimeout(() => {
        startupWarmTimer = undefined;
        if (stopped) return;
        engine.warmProjectionCache().catch((error) => {
          logger.debug?.(`dsh-lan-sync: startup projection-cache warm-up failed: ${messageOf(error)}`);
        });
      }, 0);
      startupWarmTimer.unref?.();
    }
  })().catch((error) => {
    initError = error;
    logger.warn?.(`dsh-lan-sync: initialization failed: ${messageOf(error)}`);
  });

  ctx.effect(
    () => async () => {
      stopped = true;
      if (autoTimer) {
        timers.clearInterval(autoTimer);
        autoTimer = undefined;
      }
      if (startupWarmTimer !== undefined) {
        clearTimeout(startupWarmTimer);
        startupWarmTimer = undefined;
      }
    },
    'dsh-lan-sync: lifecycle',
  );

  function ensureReady() {
    if (initError) {
      throw new HubSyncError('initialization-failed', `同步插件初始化失败：${messageOf(initError)}`, 503);
    }
  }

  async function buildStatus() {
    const state = store.state;
    const settings = state.settings;
    let workspaces = [];
    try {
      workspaces = (await adapter.listWorkspaces()).map((workspace) => ({
        id: workspace.id,
        title: workspace.title ?? '',
        path: workspace.path,
      }));
    } catch {
      workspaces = [];
    }
    let workspace = workspaces.find((entry) => entry.id === settings.workspaceId) ?? null;
    if (!workspace && settings.workspaceId) {
      try {
        const entity = ctx.workspaceRegistry?.get?.(settings.workspaceId);
        if (entity) {
          workspace = {
            id: entity.id,
            title: entity.title ?? '',
            path: entity.path,
          };
        }
      } catch {
        // workspace details remain unavailable
      }
    }
    const channelState = store.channelState(settings.channel);
    return {
      ok: true,
      app: { version: APP_VERSION, deviceId: state.deviceId, deviceName: state.deviceName },
      settings: {
        sshTarget: settings.sshTarget,
        sshPort: settings.sshPort,
        sshKeyPath: settings.sshKeyPath,
        remoteRoot: settings.remoteRoot,
        channel: settings.channel,
        workspaceId: settings.workspaceId,
        syncFiles: settings.syncFiles,
        autoSyncMinutes: settings.autoSyncMinutes,
      },
      workspaces,
      workspace,
      client: {
        id: state.deviceId,
        name: state.deviceName,
        platform: process.platform,
      },
      // Cached from the last test/sync/cleanup; status itself never SSHes.
      server: engine.getCachedServer(),
      lastResult: channelState.lastResult ?? null,
      lastSyncAt: channelState.lastSyncAt ?? null,
      busy: engine.busy,
      operation: engine.operation,
      logs: state.log.slice(-40),
    };
  }

  /**
   * Validate and persist a subset of settings. Everything is validated before
   * any field is applied, so a rejected request never half-applies settings.
   */
  async function handleSettings(body) {
    const current = store.state.settings;
    const next = { ...current };
    const notes = [];

    if ('sshTarget' in body) next.sshTarget = validateSshTarget(body.sshTarget);
    if ('sshPort' in body) next.sshPort = validateSshPort(body.sshPort);
    if ('sshKeyPath' in body) next.sshKeyPath = validateSshKeyPath(body.sshKeyPath);
    if ('remoteRoot' in body) next.remoteRoot = validateRemoteRoot(body.remoteRoot);
    if ('channel' in body) next.channel = validateChannel(body.channel);
    if ('workspaceId' in body) {
      if (typeof body.workspaceId !== 'string') {
        throw new HubSyncError('invalid-workspace', '工作区 ID 必须是字符串。', 400);
      }
      const workspaceId = body.workspaceId.trim();
      if (workspaceId !== current.workspaceId && workspaceId !== '') {
        let workspaces;
        try {
          workspaces = await adapter.listWorkspaces();
        } catch (error) {
          throw new HubSyncError('workspace-unavailable', `无法读取本地工作区：${messageOf(error)}`, 500);
        }
        if (!workspaces.some((entry) => entry.id === workspaceId)) {
          throw new HubSyncError('workspace-not-found', '选择的工作区不存在，请刷新后重试。', 404);
        }
      }
      next.workspaceId = workspaceId;
    }
    if ('syncFiles' in body) {
      if (typeof body.syncFiles !== 'boolean') {
        throw new HubSyncError('invalid-settings', 'syncFiles 必须是布尔值。', 400);
      }
      next.syncFiles = body.syncFiles;
    }
    if ('autoSyncMinutes' in body) {
      next.autoSyncMinutes = validateAutoSyncMinutes(body.autoSyncMinutes);
    }

    const sshChanged = SSH_SETTING_KEYS.some((key) => next[key] !== current[key]);
    if (sshChanged) {
      notes.push('SSH 连接配置');
      engine.clearServerCache();
    }
    if (next.workspaceId !== current.workspaceId) {
      notes.push('工作区（同一通道内旧工作区的记录会在下次同步时按本机已移除处理，不会自动拉回）');
    }
    if (next.syncFiles !== current.syncFiles) notes.push(next.syncFiles ? '开启文件同步' : '关闭文件同步');
    if (next.autoSyncMinutes !== current.autoSyncMinutes) {
      notes.push(`自动同步 ${next.autoSyncMinutes} 分钟`);
    }

    store.state.settings = next;
    store.appendLog('info', notes.length > 0 ? `设置已更新：${notes.join('；')}。` : '设置已保存。');
    await store.save();
    updateAutoTimer();
    return buildStatus();
  }

  function requirePost(req, res) {
    if (req.method !== 'POST') {
      sendMethodNotAllowed(res, 'POST');
      return false;
    }
    return true;
  }

  function requireGet(req, res) {
    if (req.method !== 'GET') {
      sendMethodNotAllowed(res, 'GET');
      return false;
    }
    return true;
  }

  function route(handler) {
    return async (req, res) => {
      if (rejectUntrusted(ctx, req, res)) return;
      try {
        await ready;
        ensureReady();
        await handler(req, res);
      } catch (error) {
        sendError(res, error);
      }
    };
  }

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: `${API}/status`,
        handler: route(async (req, res) => {
          if (!requireGet(req, res)) return;
          sendJson(res, 200, await buildStatus());
        }),
      }),
    'dsh-lan-sync: GET status',
  );

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: `${API}/settings`,
        handler: route(async (req, res) => {
          if (!requirePost(req, res)) return;
          const body = await readJsonBody(req);
          const status = await engine.runExclusive('settings', () => handleSettings(body));
          sendJson(res, 200, { ok: true, status });
        }),
      }),
    'dsh-lan-sync: POST settings',
  );

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: `${API}/test`,
        handler: route(async (req, res) => {
          if (!requirePost(req, res)) return;
          await readJsonBody(req);
          const outcome = await engine.test();
          const status = await buildStatus();
          sendJson(res, 200, {
            ok: outcome.ok === true,
            test: outcome.ok === true ? outcome.test : null,
            status,
            ...(outcome.ok === true ? {} : { error: outcome.error }),
          });
        }),
      }),
    'dsh-lan-sync: POST test',
  );

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: `${API}/sync`,
        handler: route(async (req, res) => {
          if (!requirePost(req, res)) return;
          await readJsonBody(req);
          let outcome;
          try {
            outcome = await engine.sync({ trigger: 'manual' });
          } catch (error) {
            if (error instanceof HubSyncError && error.code === 'busy') {
              sendJson(res, 409, { ok: false, error: { code: 'busy', message: error.message } });
              return;
            }
            throw error;
          }
          const status = await buildStatus();
          sendJson(res, 200, {
            ok: outcome.ok === true,
            result: outcome.result,
            status,
            ...(outcome.ok === true ? {} : { error: outcome.error }),
          });
        }),
      }),
    'dsh-lan-sync: POST sync',
  );

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: `${API}/cleanup`,
        handler: route(async (req, res) => {
          if (!requirePost(req, res)) return;
          const body = await readJsonBody(req);
          if (body.confirm !== true) {
            throw new HubSyncError('confirmation-required', '清理服务端记录需要显式确认（confirm: true）。', 400);
          }
          let outcome;
          try {
            outcome = await engine.cleanup();
          } catch (error) {
            if (error instanceof HubSyncError && error.code === 'busy') {
              sendJson(res, 409, { ok: false, error: { code: 'busy', message: error.message } });
              return;
            }
            throw error;
          }
          const status = await buildStatus();
          sendJson(res, 200, {
            ok: outcome.ok === true,
            cleanup: outcome.ok === true ? outcome.cleanup : null,
            status,
            ...(outcome.ok === true ? {} : { error: outcome.error }),
          });
        }),
      }),
    'dsh-lan-sync: POST cleanup',
  );

  // Lightweight local-only warm-up trigger: prime missing projection-cache rows
  // for the selected workspace's valid sessions and announce them to open
  // clients. No SSH, no sync; used after deploying/restoring logs or by the UI.
  // Also runs for existing sessions during POST /sync and once at startup.
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: `${API}/warm-cache`,
        handler: route(async (req, res) => {
          if (!requirePost(req, res)) return;
          const body = await readJsonBody(req);
          let workspaceId = store.state.settings.workspaceId;
          if ('workspaceId' in body) {
            if (typeof body.workspaceId !== 'string') {
              throw new HubSyncError('invalid-workspace', '工作区 ID 必须是字符串。', 400);
            }
            const requested = body.workspaceId.trim();
            if (requested !== '') {
              let workspaces;
              try {
                workspaces = await adapter.listWorkspaces();
              } catch (error) {
                throw new HubSyncError('workspace-unavailable', `无法读取本地工作区：${messageOf(error)}`, 500);
              }
              if (!workspaces.some((entry) => entry.id === requested)) {
                throw new HubSyncError('workspace-not-found', '选择的工作区不存在，请刷新后重试。', 404);
              }
              workspaceId = requested;
            }
          }
          if (typeof workspaceId !== 'string' || workspaceId.trim() === '') {
            throw new HubSyncError('no-workspace', '请先在“本机工作区”中选择要预热的工作区。', 400);
          }
          const outcome = await engine.warmProjectionCache({ workspaceId });
          const status = await buildStatus();
          sendJson(res, 200, {
            ok: outcome.ok === true,
            result: outcome.result,
            status,
            ...(outcome.ok === true ? {} : { error: outcome.error }),
          });
        }),
      }),
    'dsh-lan-sync: POST warm-cache',
  );

  logger.debug?.(`dsh-lan-sync: loaded SSH backup host (stateDir=${store.dir})`);
}
