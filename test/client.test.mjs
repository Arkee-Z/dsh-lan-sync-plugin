/**
 * Tests for the DSH LAN Sync SSH backup client (Web UI).
 *
 * The first half loads client.js in a VM with a fake module loader and
 * inspects its registration, dictionaries, routes and pure helpers. The second
 * half runs the page component through a tiny hooks renderer against a fake
 * HTTP backend to exercise mount/poll/test/save/sync/cleanup behaviour without
 * a browser. The Lead performs live browser verification after enabling the
 * plugin.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const clientPath = join(root, 'client.js');
const source = readFileSync(clientPath, 'utf8');
const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

// ---------------------------------------------------------------------------
// Tiny hooks runtime. It implements just enough of React's hook contract
// (useState, useRef, useCallback, useEffect with deps) to render the page.
// ---------------------------------------------------------------------------
let activeRenderer = null;

function depsEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (!Object.is(a[index], b[index])) return false;
  }
  return true;
}

function currentRenderer() {
  if (!activeRenderer) throw new Error('hook called outside of a component render');
  return activeRenderer;
}

const fakeReact = {
  createElement(type, props, ...children) {
    const flat = [];
    for (const child of children) {
      if (Array.isArray(child)) flat.push(...child.flat(Infinity));
      else flat.push(child);
    }
    return { type, props: props || {}, children: flat };
  },
  useState(initial) {
    const renderer = currentRenderer();
    const index = renderer.index++;
    if (!(index in renderer.hooks)) {
      renderer.hooks[index] = { value: typeof initial === 'function' ? initial() : initial };
    }
    const hook = renderer.hooks[index];
    const set = (next) => {
      const value = typeof next === 'function' ? next(hook.value) : next;
      if (Object.is(value, hook.value)) return;
      hook.value = value;
      renderer.scheduleRender();
    };
    return [hook.value, set];
  },
  useRef(initial) {
    const renderer = currentRenderer();
    const index = renderer.index++;
    if (!(index in renderer.hooks)) renderer.hooks[index] = { current: initial };
    return renderer.hooks[index];
  },
  useCallback(fn, deps) {
    const renderer = currentRenderer();
    const index = renderer.index++;
    const previous = renderer.hooks[index];
    if (previous && depsEqual(previous.deps, deps)) return previous.fn;
    renderer.hooks[index] = { fn, deps };
    return fn;
  },
  useEffect(fn, deps) {
    const renderer = currentRenderer();
    const index = renderer.index++;
    const previous = renderer.hooks[index];
    if (!previous) {
      renderer.hooks[index] = { deps, cleanup: null };
      renderer.pendingEffects.push({ index, fn });
      return;
    }
    if (deps === undefined || !depsEqual(previous.deps, deps)) {
      previous.deps = deps;
      renderer.pendingEffects.push({ index, fn });
    }
  },
};

function collectNodes(node, out = []) {
  if (!node) return out;
  if (Array.isArray(node)) {
    for (const item of node) collectNodes(item, out);
    return out;
  }
  if (typeof node === 'object') {
    if (node.type) out.push(node);
    for (const child of node.children || []) collectNodes(child, out);
  }
  return out;
}

function textOf(node) {
  if (node === null || node === undefined || node === false || node === true) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object') return (node.children || []).map(textOf).join('');
  return '';
}

class TestRenderer {
  constructor(component, props) {
    this.component = component;
    this.props = props;
    this.hooks = [];
    this.index = 0;
    this.pendingEffects = [];
    this.tree = null;
    this.dirty = false;
    this.mounted = true;
    this.render();
  }

  scheduleRender() {
    if (!this.mounted || this.dirty) return;
    this.dirty = true;
    queueMicrotask(() => {
      if (!this.mounted) return;
      this.dirty = false;
      this.render();
    });
  }

  render() {
    activeRenderer = this;
    this.index = 0;
    this.pendingEffects = [];
    let tree;
    try {
      tree = this.component(this.props);
    } finally {
      activeRenderer = null;
    }
    this.tree = tree;
    const effects = this.pendingEffects;
    this.pendingEffects = [];
    for (const effect of effects) {
      const entry = this.hooks[effect.index];
      if (entry && typeof entry.cleanup === 'function') {
        const cleanup = entry.cleanup;
        entry.cleanup = null;
        try {
          cleanup();
        } catch {
          /* unmount/subscription cleanup must not break the test */
        }
      }
      const cleanup = effect.fn();
      if (entry) entry.cleanup = typeof cleanup === 'function' ? cleanup : null;
    }
  }

  nodes() {
    return collectNodes(this.tree);
  }

  byTestId(id) {
    return this.nodes().find((node) => node.props && node.props['data-testid'] === id) || null;
  }

  byId(id) {
    return this.nodes().find((node) => node.props && node.props.id === id) || null;
  }

  text() {
    return textOf(this.tree);
  }

  async flush(rounds = 14) {
    for (let index = 0; index < rounds; index += 1) {
      await Promise.resolve();
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  unmount() {
    this.mounted = false;
    for (const hook of this.hooks) {
      if (hook && typeof hook.cleanup === 'function') {
        const cleanup = hook.cleanup;
        hook.cleanup = null;
        try {
          cleanup();
        } catch {
          /* ignore cleanup errors on teardown */
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Load the module exactly the way the host's client loader does.
// ---------------------------------------------------------------------------
let registration = null;
let currentFetch = async () => {
  throw new Error('fetch is not configured');
};
const timers = { nextId: 1, timeouts: new Map(), intervals: new Map() };

const sandbox = {
  window: {
    __ModuleLoader__: {
      load(reg) {
        registration = reg;
      },
    },
  },
  console,
  document: { visibilityState: 'visible' },
  setTimeout(fn, ms) {
    const id = timers.nextId++;
    timers.timeouts.set(id, { fn, ms });
    return id;
  },
  clearTimeout(id) {
    timers.timeouts.delete(id);
  },
  setInterval(fn, ms) {
    const id = timers.nextId++;
    timers.intervals.set(id, { fn, ms });
    return id;
  },
  clearInterval(id) {
    timers.intervals.delete(id);
  },
  fetch(...args) {
    return currentFetch(...args);
  },
};

vm.runInNewContext(source, sandbox, { filename: 'client.js' });
assert.ok(registration, 'window.__ModuleLoader__.load() must be called');

const required = [];
const plugin = registration.factory((name) => {
  required.push(name);
  if (name === 'react') return fakeReact;
  throw new Error(`unexpected require: ${name}`);
});

function applyPlugin(instance) {
  const locales = [];
  const slots = [];
  const effects = [];
  const boundNamespaces = [];
  const ctx = {
    effect(fn, label) {
      const dispose = fn();
      effects.push({ label, dispose });
    },
    locale: {
      bind(ns) {
        boundNamespaces.push(ns);
        return (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key);
      },
      register(ns, locale, dict) {
        locales.push({ ns, locale, dict });
        return () => {};
      },
    },
    slots: {
      inject(name, fn) {
        fn();
      },
      register(options, component) {
        slots.push({ options, component });
        return () => {};
      },
    },
  };
  instance.apply(ctx);
  return { locales, slots, effects, boundNamespaces, ctx };
}

const applied = applyPlugin(plugin);
const mainSlot = applied.slots.find((entry) => entry.options.name === 'main');
const sidebarSlot = applied.slots.find((entry) => entry.options.name === 'sidebar.panellist');
const pageComponent = mainSlot.component;
const zhDict = applied.locales.find((entry) => entry.locale === 'zh').dict;
const enDict = applied.locales.find((entry) => entry.locale === 'en').dict;
const helpers = plugin.__test;

function makeT(dict) {
  return (key, vars) => {
    let text = Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : key;
    if (vars && typeof vars === 'object') {
      for (const [name, value] of Object.entries(vars)) text = text.split(`{${name}}`).join(String(value));
    }
    return text;
  };
}

const zhT = makeT(zhDict);

// ---------------------------------------------------------------------------
// Fake HTTP backend + harness.
// ---------------------------------------------------------------------------
const DEFAULT_SETTINGS = {
  sshTarget: 'ch',
  sshPort: 22,
  sshKeyPath: '~/.ssh/id_ed25519_dsh_hub',
  remoteRoot: '~/.dsh-lan-sync-hub',
  channel: 'default',
  workspaceId: 'ws-1',
  syncFiles: true,
  autoSyncMinutes: 15,
};

const DEFAULT_SERVER = {
  connected: true,
  checkedAt: '2026-12-22T10:00:00.000Z',
  error: null,
  channel: 'default',
  helperVersion: '1.0.0',
  clients: [
    {
      clientId: 'client-self',
      name: 'Workstation',
      platform: 'win32',
      workspaceTitle: 'Work',
      updatedAt: '2026-12-22T09:59:00.000Z',
      isSelf: true,
      sessions: 3,
      files: 5,
    },
    {
      clientId: 'client-other',
      name: 'Chy',
      platform: 'linux',
      workspaceTitle: 'Work',
      updatedAt: '2026-12-22T09:50:00.000Z',
      isSelf: false,
      sessions: 2,
      files: 4,
    },
  ],
  totals: { sessions: 4, files: 7, sessionVersions: 6, fileVersions: 9, objects: 8, bytes: 2048 },
  suggestions: { ready: true, sessions: [], files: [] },
};

const DEFAULT_SYNC_RESULT = {
  at: '2026-12-22T10:05:00.000Z',
  trigger: 'manual',
  channel: 'default',
  pulled: { sessions: 1, files: 2 },
  pushed: { sessions: 3, files: 4 },
  uploadedObjects: 5,
  skipped: [{ kind: 'session', id: 'session-bad', reason: 'invalid', detail: 'bad header' }],
  ambiguous: { sessions: ['session-multi'], files: ['src/ambiguous.txt'] },
  errors: [],
};

function makeStatus(overrides = {}) {
  const settings = { ...DEFAULT_SETTINGS, ...(overrides.settings || {}) };
  const rest = { ...overrides };
  delete rest.settings;
  return {
    ok: true,
    settings,
    workspaces: [
      { id: 'ws-1', title: 'Work', path: 'C:/work' },
      { id: 'ws-2', title: 'Notes', path: 'C:/notes' },
    ],
    workspace: { id: settings.workspaceId || 'ws-1', title: 'Work', path: 'C:/work' },
    client: { id: 'client-self', name: 'Workstation', platform: 'win32' },
    server: null,
    lastResult: null,
    lastSyncAt: null,
    busy: false,
    logs: [],
    ...rest,
  };
}

function makeServer(overrides = {}) {
  return { ...plain(DEFAULT_SERVER), ...overrides };
}

function createHarness(options = {}) {
  const backend = {
    status: plain(options.initial || makeStatus()),
    calls: [],
    routes: options.routes || {},
    handle({ method, path, body }) {
      const key = `${method} ${path}`;
      const route = this.routes[key];
      if (route) return route({ method, path, body, backend: this });
      switch (key) {
        case 'GET /status':
          return { status: 200, body: plain(this.status) };
        case 'POST /settings': {
          const previous = this.status.settings;
          const next = { ...previous, ...body };
          const sshKeys = ['sshTarget', 'sshPort', 'sshKeyPath', 'remoteRoot', 'channel'];
          const sshChanged = sshKeys.some((field) => String(previous[field]) !== String(next[field]));
          this.status = { ...this.status, settings: next, ...(sshChanged ? { server: null } : {}) };
          return { status: 200, body: { ok: true, status: plain(this.status) } };
        }
        case 'POST /test': {
          if (options.testFailure) {
            const failedServer = {
              connected: false,
              checkedAt: '2026-12-22T10:00:00.000Z',
              error: { code: 'ssh-failed', message: 'ssh unreachable' },
              channel: this.status.settings.channel,
              helperVersion: null,
              clients: [],
              totals: { sessions: 0, files: 0, sessionVersions: 0, fileVersions: 0, objects: 0, bytes: 0 },
              suggestions: { ready: false, sessions: [], files: [] },
            };
            this.status = { ...this.status, server: failedServer };
            return {
              status: 200,
              body: {
                ok: false,
                test: null,
                error: { code: 'ssh-failed', message: 'ssh unreachable' },
                status: plain(this.status),
              },
            };
          }
          const server = plain(options.testServer || this.status.server || DEFAULT_SERVER);
          this.status = { ...this.status, server };
          return {
            status: 200,
            body: {
              ok: true,
              test: plain(options.testInfo || { hostname: 'ch', python: '3.13.0', helperVersion: '1.0.0' }),
              status: plain(this.status),
            },
          };
        }
        case 'POST /sync': {
          const result = plain(options.syncResult || DEFAULT_SYNC_RESULT);
          this.status = { ...this.status, lastResult: result, lastSyncAt: result.at };
          return { status: 200, body: { ok: true, result, status: plain(this.status) } };
        }
        case 'POST /cleanup': {
          if (!body || body.confirm !== true) {
            return { status: 400, body: { ok: false, error: { code: 'confirmation-required', message: 'confirmation required' } } };
          }
          const server = this.status.server || plain(DEFAULT_SERVER);
          const suggestions = server.suggestions || { sessions: [], files: [] };
          const cleanup = plain(
            options.cleanup || {
              sessions: suggestions.sessions.length,
              files: suggestions.files.length,
              objects: 2,
              bytes: 1024,
            },
          );
          this.status = {
            ...this.status,
            server: { ...server, suggestions: { ready: true, sessions: [], files: [] } },
          };
          return { status: 200, body: { ok: true, cleanup, status: plain(this.status) } };
        }
        default:
          return { status: 404, body: { ok: false, error: { code: 'not-found', message: `no route for ${key}` } } };
      }
    },
  };

  currentFetch = async (url, init = {}) => {
    const method = String(init.method || 'GET').toUpperCase();
    const path = String(url).slice('/dsh-lan-sync'.length);
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    backend.calls.push({ method, path, body: plain(body) });
    const result = backend.handle({ method, path, body });
    const text = typeof result.body === 'string' ? result.body : JSON.stringify(result.body);
    return {
      ok: result.status >= 200 && result.status < 300,
      status: result.status,
      text: async () => text,
    };
  };

  const renderer = new TestRenderer(pageComponent, { t: zhT });
  return { backend, renderer };
}

function callList(harness) {
  return harness.backend.calls.map((call) => `${call.method} ${call.path}`);
}

async function setInput(harness, testId, value) {
  const node = harness.renderer.byTestId(testId);
  assert.ok(node, `input ${testId} should be rendered`);
  assert.notEqual(node.props.disabled, true, `input ${testId} should be enabled`);
  node.props.onChange({ target: { value } });
  await harness.renderer.flush();
}

async function click(harness, testId) {
  const node = harness.renderer.byTestId(testId);
  assert.ok(node, `control ${testId} should be rendered`);
  assert.notEqual(node.props.disabled, true, `control ${testId} should be enabled`);
  node.props.onClick({ preventDefault() {} });
  await harness.renderer.flush();
}

async function submitForm(harness, testId) {
  const node = harness.renderer.byTestId(testId);
  assert.ok(node, `form ${testId} should be rendered`);
  node.props.onSubmit({ preventDefault() {} });
  await harness.renderer.flush();
}

async function poll(harness) {
  for (const entry of [...timers.intervals.values()]) entry.fn();
  await harness.renderer.flush();
}

// ---------------------------------------------------------------------------
// Static / registration checks.
// ---------------------------------------------------------------------------
test('client module registers under the package id and requires only react', () => {
  assert.equal(registration.id, '@local/dsh-lan-sync');
  assert.deepEqual(required, ['react']);
  assert.deepEqual([...plugin.inject], ['slots', 'locale']);
  assert.equal(typeof plugin.apply, 'function');
});

test('client source stays a module-loader factory with no DSH imports, iframes, or body appends', () => {
  assert.ok(!/^\s*import\s/m.test(source), 'client.js must not use ESM imports');
  assert.ok(!/^\s*export\s/m.test(source), 'client.js must not use ESM exports');
  assert.ok(!/@deepseek-ai\//.test(source), 'must not reference DSH client packages');
  assert.ok(!/\biframe\b/i.test(source), 'must not use iframes');
  assert.ok(!/document\.body/.test(source), 'must not append to document.body');
  assert.ok(!/dangerouslySetInnerHTML/.test(source), 'must not inject raw HTML');
  const requires = [...source.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((match) => match[1]);
  assert.deepEqual(requires, ['react']);
});

test('apply registers the sidebar entry and main page for lan-sync', () => {
  assert.ok(sidebarSlot, 'sidebar.panellist registration is missing');
  assert.ok(mainSlot, 'main registration is missing');
  assert.equal(applied.slots.length, 2);

  assert.equal(sidebarSlot.options.id, 'lan-sync');
  assert.equal(sidebarSlot.options.locale, 'lan-sync');
  assert.equal(typeof sidebarSlot.options.order, 'number');
  assert.ok(sidebarSlot.options.order >= 20 && sidebarSlot.options.order <= 40);
  assert.equal(typeof sidebarSlot.options.label, 'function');
  assert.equal(sidebarSlot.options.label(), 'panel', 'label must resolve through the bound locale namespace');
  assert.equal(typeof sidebarSlot.component, 'function');

  assert.equal(mainSlot.options.key, 'lan-sync');
  assert.equal(mainSlot.options.locale, 'lan-sync');
  assert.equal(typeof mainSlot.component, 'function');
  assert.equal(zhDict.panel, '局域网同步');
  assert.equal(enDict.panel, 'LAN Sync');
});

test('sidebar panel icon is a currentColor two-device sync SVG', () => {
  const tree = sidebarSlot.component({ size: 20, active: false });
  assert.equal(tree.type, 'svg');
  assert.equal(tree.props.width, 20);
  assert.equal(tree.props.height, 20);
  assert.equal(tree.props.viewBox, '0 0 24 24');
  assert.equal(tree.props.stroke, 'currentColor');
  assert.equal(tree.props['aria-hidden'], true);
  const children = tree.children.flat(Infinity).filter(Boolean);
  assert.ok(children.filter((child) => child.type === 'rect').length >= 2, 'two devices are required');
  assert.ok(children.filter((child) => child.type === 'path').length >= 2, 'sync arrows are required');
  assert.ok(!children.some((child) => child.type === 'text'), 'no text reliance at small sizes');
});

test('locales are complete, localized, and free of the old GitHub/LAN UI wording', () => {
  const zhKeys = Object.keys(zhDict).sort();
  const enKeys = Object.keys(enDict).sort();
  assert.deepEqual(zhKeys, enKeys, 'zh and en dictionaries must carry the same key set');
  assert.ok(zhKeys.length >= 170, `expected a complete dictionary, got ${zhKeys.length} keys`);

  const placeholders = (value) => [...String(value).matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((match) => match[1]).sort();
  for (const key of zhKeys) {
    assert.equal(typeof zhDict[key], 'string', `zh.${key} must be a string`);
    assert.equal(typeof enDict[key], 'string', `en.${key} must be a string`);
    assert.ok(zhDict[key].trim() !== '', `zh.${key} must not be empty`);
    assert.ok(enDict[key].trim() !== '', `en.${key} must not be empty`);
    assert.deepEqual(placeholders(zhDict[key]), placeholders(enDict[key]), `placeholder mismatch for ${key}`);
  }
  assert.deepEqual(applied.locales[0], { ns: 'lan-sync', locale: 'zh', dict: zhDict });
  assert.deepEqual(applied.locales[1], { ns: 'lan-sync', locale: 'en', dict: enDict });
  assert.deepEqual(applied.boundNamespaces, ['lan-sync']);

  // Required SSH backup copy.
  assert.equal(zhDict.title, 'SSH 备份');
  assert.equal(enDict.title, 'SSH Backup');
  assert.equal(zhDict.sectionSsh, 'SSH 服务器');
  assert.equal(enDict.sectionSsh, 'SSH server');
  assert.equal(zhDict.sectionWorkspace, '本机工作区');
  assert.equal(enDict.sectionWorkspace, 'Local workspace');
  assert.equal(zhDict.sectionServer, '服务端备份');
  assert.equal(enDict.sectionServer, 'Server backup');
  assert.equal(zhDict.cleanupWaitingTitle, '等待两个客户端');
  assert.equal(enDict.cleanupWaitingTitle, 'Waiting for two clients');
  assert.equal(zhDict.cleanupButton, '清理服务端记录');
  assert.equal(enDict.cleanupButton, 'Clean up server records');
  assert.match(zhDict.cleanupConfirmTitle, /确认/);
  assert.match(zhDict.cleanupConfirmText, /永久删除/);
  assert.match(enDict.cleanupConfirmTitle, /Clean up server records\?/);
  assert.match(enDict.cleanupConfirmText, /permanently removes/);
  assert.match(zhDict.syncHint, /不会自动拉取/);
  assert.match(enDict.syncHint, /not pulled automatically/);

  const allText = `${JSON.stringify(zhDict)}\n${JSON.stringify(enDict)}`;
  assert.ok(!/github/i.test(allText), 'no GitHub wording may remain in the UI dictionaries');
  for (const oldKey of [
    'sectionGithub', 'repoLabel', 'branchLabel', 'tokenLabel', 'tokenConfigured', 'sectionLan',
    'lanKeyLabel', 'peers', 'peerSync', 'rotate', 'advancedMaintenance', 'resetBase', 'autoConfigure',
  ]) {
    assert.ok(!(oldKey in zhDict), `old key ${oldKey} must not remain`);
    assert.ok(!(oldKey in enDict), `old key ${oldKey} must not remain`);
  }
  assert.ok(!/局域网直连|对端设备|配对口令|GitHub 仓库|访问令牌/.test(allText));
  assert.ok(!/LAN peer|pairing passphrase|GitHub repo|access token/i.test(allText));
});

test('every literal t() key exists in both dictionaries; dynamic key maps are complete too', () => {
  const keys = new Set([...source.matchAll(/\bt\(\s*'([A-Za-z0-9_]+)'/g)].map((match) => match[1]));
  assert.ok(keys.size >= 140, `expected many localized keys, found ${keys.size}`);
  for (const key of keys) {
    assert.ok(Object.prototype.hasOwnProperty.call(zhDict, key), `zh.${key} is referenced but missing`);
    assert.ok(Object.prototype.hasOwnProperty.call(enDict, key), `en.${key} is referenced but missing`);
  }
  // Trigger/kind/platform/reason maps resolve through t() with dynamic keys.
  const dynamic = new Set([
    'triggerManual', 'triggerAuto', 'kindSession', 'kindFile', 'kindOther',
    'platformWindows', 'platformMac', 'platformLinux', 'platformUnknown',
    'reasonInvalidSession', 'reasonUnreadable', 'reasonMalformed', 'reasonSymlink',
    'reasonNotRegularFile', 'reasonUnsupported', 'reasonTooLarge', 'reasonNotMaterialized',
    'reasonMaxFiles', 'reasonTombstoned', 'reasonOrphan', 'reasonNotInCatalog',
    'reasonUnavailable', 'reasonImportFailed', 'reasonPullFailed', 'reasonHeld',
    'targetRequired', 'portInvalid', 'keyPathRequired', 'remoteRootRequired', 'channelInvalid',
  ]);
  for (const key of dynamic) {
    assert.ok(Object.prototype.hasOwnProperty.call(zhDict, key), `zh.${key} is referenced dynamically but missing`);
    assert.ok(Object.prototype.hasOwnProperty.call(enDict, key), `en.${key} is referenced dynamically but missing`);
  }
});

test('client uses only the SSH backup contract routes and polling rules', () => {
  assert.ok(source.includes("const API_BASE = '/dsh-lan-sync'"));
  assert.ok(source.includes('const POLL_MS = 5000'), 'status must be polled every 5 seconds');
  assert.ok(source.includes('setInterval('), 'polling timer must exist');
  assert.ok(source.includes("document.visibilityState === 'hidden'"), 'polling should pause in hidden tabs');
  assert.ok(source.includes('ctx.locale.bind(NS)'), 'must bind the locale namespace');
  assert.ok(source.includes("ctx.locale.register(NS, 'zh', zh)"), 'must register the zh dictionary');
  assert.ok(source.includes("ctx.locale.register(NS, 'en', en)"), 'must register the en dictionary');
  assert.ok(source.includes("ctx.slots.inject('sidebar.panellist'"), 'must inject into sidebar.panellist');
  assert.ok(source.includes("ctx.slots.inject('main'"), 'must inject into main');
  assert.ok(source.includes("apiRequest('/status')"), 'status must be read with GET');
  assert.ok(source.includes("apiRequest('/settings', { method: 'POST', body: validation.payload })"), 'settings must POST the validated payload');
  assert.ok(source.includes("apiRequest('/test', { method: 'POST' })"), 'test must POST');
  assert.ok(source.includes("apiRequest('/sync', { method: 'POST' })"), 'sync must POST');
  assert.ok(source.includes("apiRequest('/cleanup', { method: 'POST', body: { confirm: true } })"), 'cleanup must POST an explicit confirmation');

  const requested = [...new Set([...source.matchAll(/apiRequest\(\s*'([^']+)'/g)].map((match) => match[1]))].sort();
  assert.deepEqual(requested, ['/cleanup', '/settings', '/status', '/sync', '/test']);
  for (const oldPath of ["'/lan-sync'", "'/lan/rotate'", "'/auto'", "'/reset'"]) {
    assert.ok(!source.includes(oldPath), `old route ${oldPath} must be gone`);
  }
  assert.ok(!/github/i.test(source), 'no GitHub code or wording may remain in the UI');
  assert.ok(!/githubToken|tokenLabel|tokenPlaceholder|lanKey|rotateKey|lan-scan|peersEmpty|peerSync/.test(source));
  assert.ok(!/局域网直连|对端|配对口令|仓库|令牌/.test(source));
});

test('primary buttons use host button fill/foreground tokens (dark-mode legible)', () => {
  const start = source.indexOf('.ls-btn-primary {');
  const end = source.indexOf('.ls-btn-danger {');
  assert.ok(start !== -1 && end > start, 'primary button CSS block is missing');
  const block = source.slice(start, end);
  assert.ok(block.includes('--dsw-alias-button-primary-fill'), 'primary background/border must use button-primary-fill');
  assert.ok(block.includes('--dsw-alias-label-primary-foreground'), 'primary label must use label-primary-foreground');
  assert.ok(block.includes('--dsw-alias-button-primary-hover-fill'), 'primary hover must use button-primary-hover-fill');
  assert.ok(!/color:\s*#fff/i.test(block), 'no hardcoded white label in the primary button');
  assert.ok(!/filter:\s*brightness/.test(block), 'hover must rely on the host hover token, not brightness()');
  assert.ok(!/color:\s*#ffffff/i.test(source), 'no hardcoded white text anywhere in the page CSS');
});

test('locale resource files carry SSH backup metadata without GitHub wording', () => {
  const zhLocale = JSON.parse(readFileSync(join(root, 'locale', 'zh.json'), 'utf8'));
  const enLocale = JSON.parse(readFileSync(join(root, 'locale', 'en.json'), 'utf8'));
  assert.ok(zhLocale.meta && enLocale.meta, 'meta block is required');
  assert.match(zhLocale.meta.title, /SSH 备份/, 'zh meta title should name the SSH backup feature');
  assert.match(enLocale.meta.title, /SSH Backup/, 'en meta title should name the SSH backup feature');
  assert.match(zhLocale.meta.description, /SSH/);
  assert.match(enLocale.meta.description, /SSH/);
  assert.ok(zhLocale.meta.description.trim().length >= 20);
  assert.ok(enLocale.meta.description.trim().length >= 20);
  assert.match(zhLocale.meta.description, /清理/);
  assert.match(enLocale.meta.description, /explicit confirmation/);
  assert.ok(!/github/i.test(JSON.stringify(zhLocale) + JSON.stringify(enLocale)));
  const zhRaw = readFileSync(join(root, 'locale', 'zh.json'), 'utf8');
  const enRaw = readFileSync(join(root, 'locale', 'en.json'), 'utf8');
  assert.ok(!/github|令牌|仓库/i.test(zhRaw + enRaw));
});

test('icon.svg remains a self-contained SVG', () => {
  const icon = readFileSync(join(root, 'icon.svg'), 'utf8');
  assert.match(icon, /^<svg\b/);
  assert.match(icon, /viewBox="0 0 512 512"/);
  assert.ok(!/<script\b/i.test(icon), 'icon must not contain scripts');
  assert.ok(!/<image\b/i.test(icon), 'icon must not embed bitmaps');
  assert.ok(!/href\s*=/.test(icon), 'icon must not reference external resources');
});

// ---------------------------------------------------------------------------
// Pure helper checks.
// ---------------------------------------------------------------------------
test('fromSettings normalizes the eight SSH backup settings', () => {
  assert.deepEqual(plain(helpers.fromSettings(undefined)), {
    sshTarget: 'ch',
    sshPort: '22',
    sshKeyPath: '~/.ssh/id_ed25519_dsh_hub',
    remoteRoot: '~/.dsh-lan-sync-hub',
    channel: 'default',
    workspaceId: '',
    syncFiles: true,
    autoSyncMinutes: 15,
  });
  const seeded = helpers.fromSettings({
    sshTarget: 'laptop',
    sshPort: 2222,
    sshKeyPath: '~/.ssh/custom',
    remoteRoot: '~/root',
    channel: 'team-a',
    workspaceId: 'ws-2',
    syncFiles: false,
    autoSyncMinutes: 30,
    githubToken: 'must-not-leak',
    token: 'must-not-leak',
  });
  assert.equal(seeded.sshTarget, 'laptop');
  assert.equal(seeded.sshPort, '2222');
  assert.equal(seeded.sshKeyPath, '~/.ssh/custom');
  assert.equal(seeded.remoteRoot, '~/root');
  assert.equal(seeded.channel, 'team-a');
  assert.equal(seeded.workspaceId, 'ws-2');
  assert.equal(seeded.syncFiles, false);
  assert.equal(seeded.autoSyncMinutes, 30);
  assert.ok(!('githubToken' in seeded) && !('token' in seeded), 'unknown/secret fields must not be carried into the form');
  assert.equal(helpers.fromSettings({ autoSyncMinutes: 9999 }).autoSyncMinutes, 15);
  assert.equal(helpers.fromSettings({ autoSyncMinutes: 0 }).autoSyncMinutes, 0);
  assert.equal(helpers.fromSettings({ sshPort: 0 }).sshPort, '22');
  assert.equal(helpers.fromSettings({ sshPort: 'abc' }).sshPort, '22');
  assert.equal(helpers.fromSettings({}).syncFiles, true);
});

test('validateSettingsForm trims values, builds the payload, and reports field errors', () => {
  const valid = helpers.validateSettingsForm({
    sshTarget: ' ch ',
    sshPort: '2222',
    sshKeyPath: ' ~/.ssh/id_ed25519_dsh_hub ',
    remoteRoot: ' ~/.dsh-lan-sync-hub ',
    channel: 'team-a',
    workspaceId: ' ws-1 ',
    syncFiles: false,
    autoSyncMinutes: 7.6,
  });
  assert.equal(valid.ok, true);
  assert.deepEqual(plain(valid.errors), {});
  assert.deepEqual(plain(valid.payload), {
    sshTarget: 'ch',
    sshPort: 2222,
    sshKeyPath: '~/.ssh/id_ed25519_dsh_hub',
    remoteRoot: '~/.dsh-lan-sync-hub',
    channel: 'team-a',
    workspaceId: 'ws-1',
    syncFiles: false,
    autoSyncMinutes: 8,
  });
  assert.ok(!('token' in valid.payload) && !('sshKeyContent' in valid.payload), 'payload carries no secret content');

  const invalid = helpers.validateSettingsForm({
    sshTarget: '   ',
    sshPort: '70000',
    sshKeyPath: '',
    remoteRoot: '',
    channel: 'bad channel',
    workspaceId: '',
    syncFiles: true,
    autoSyncMinutes: 15,
  });
  assert.equal(invalid.ok, false);
  assert.deepEqual(plain(invalid.errors), {
    sshTarget: 'targetRequired',
    sshPort: 'portInvalid',
    sshKeyPath: 'keyPathRequired',
    remoteRoot: 'remoteRootRequired',
    channel: 'channelInvalid',
  });
  for (const badPort of ['', '0', '1.5', '-1', 'abc', '65536']) {
    const result = helpers.validateSettingsForm({
      sshTarget: 'ch', sshPort: badPort, sshKeyPath: 'k', remoteRoot: 'r', channel: 'default',
    });
    assert.equal(result.errors.sshPort, 'portInvalid', `port ${JSON.stringify(badPort)} must be rejected`);
  }
  assert.equal(helpers.validateSettingsForm({
    sshTarget: 'ch', sshPort: 65535, sshKeyPath: 'k', remoteRoot: 'r', channel: 'default',
  }).ok, true);
  assert.equal(helpers.validateSettingsForm({
    sshTarget: 'ch', sshPort: 22, sshKeyPath: 'k', remoteRoot: 'r', channel: 'has/slash',
  }).errors.channel, 'channelInvalid');
});

test('validChannel enforces the helper channel grammar', () => {
  assert.equal(helpers.validChannel('default'), true);
  assert.equal(helpers.validChannel('team_a.b-c'), true);
  assert.equal(helpers.validChannel('a'.repeat(64)), true);
  assert.equal(helpers.validChannel('a'.repeat(65)), false);
  assert.equal(helpers.validChannel(''), false);
  assert.equal(helpers.validChannel('bad space'), false);
  assert.equal(helpers.validChannel('has/slash'), false);
  assert.equal(helpers.validChannel('~home'), false);
  assert.equal(helpers.validChannel(null), false);
  assert.equal(helpers.validChannel(123), false);
});

test('errorText normalizes string and {code,message} errors', () => {
  assert.equal(helpers.errorText('plain failure'), 'plain failure');
  assert.equal(helpers.errorText({ code: 'ssh-failed', message: 'ssh: connect failed' }), 'ssh: connect failed');
  assert.equal(helpers.errorText({ message: 'nested message' }), 'nested message');
  assert.equal(helpers.errorText({ error: { code: 'helper-failed', message: 'helper exploded' } }), 'helper exploded');
  assert.equal(helpers.errorText({ code: 'timeout' }), 'timeout');
  assert.equal(helpers.errorText(null), '');
  assert.equal(helpers.errorText(undefined), '');
  assert.equal(helpers.errorText(true), 'true');
});

test('formatBytes and countOf tolerate the backend count shapes', () => {
  assert.equal(helpers.formatBytes(0), '0 B');
  assert.equal(helpers.formatBytes(undefined), '0 B');
  assert.equal(helpers.formatBytes(1023), '1023 B');
  assert.equal(helpers.formatBytes(1024), '1 KB');
  assert.equal(helpers.formatBytes(1536), '1.5 KB');
  assert.equal(helpers.formatBytes(1024 * 1024), '1 MB');
  assert.equal(helpers.formatBytes(1024 * 1024 * 1024), '1 GB');

  assert.equal(helpers.countOf(3), 3);
  assert.equal(helpers.countOf([1, 2]), 2);
  assert.equal(helpers.countOf({ a: {}, b: {} }), 2);
  assert.equal(helpers.countOf({ count: 7 }), 7);
  assert.equal(helpers.countOf(null), 0);
  assert.equal(helpers.countOf('x'), 0);
});

test('sshFieldSignature detects only SSH/channel changes', () => {
  const base = helpers.fromSettings(DEFAULT_SETTINGS);
  const payload = helpers.validateSettingsForm(base).payload;
  assert.equal(helpers.sshFieldSignature(base), helpers.sshFieldSignature(payload));
  assert.equal(
    helpers.sshFieldSignature(base),
    helpers.sshFieldSignature({ ...base, workspaceId: 'ws-2', syncFiles: false, autoSyncMinutes: 60 }),
  );
  assert.notEqual(helpers.sshFieldSignature(base), helpers.sshFieldSignature({ ...base, sshTarget: 'laptop' }));
  assert.notEqual(helpers.sshFieldSignature(base), helpers.sshFieldSignature({ ...base, sshPort: '2222' }));
  assert.notEqual(helpers.sshFieldSignature(base), helpers.sshFieldSignature({ ...base, channel: 'team-a' }));
});

test('suggestionsOf and resultView normalize the server and sync result shapes', () => {
  assert.deepEqual(plain(helpers.suggestionsOf(null)), { ready: false, sessions: [], files: [], total: 0 });
  const view = helpers.suggestionsOf({
    suggestions: {
      ready: true,
      sessions: [{ id: 's1', title: 'One', size: 10, versions: [] }],
      files: [{ path: 'a.txt', size: 20, versions: [] }],
    },
  });
  assert.equal(view.ready, true);
  assert.equal(view.total, 2);

  const result = helpers.resultView({
    at: '2026-12-22T10:05:00.000Z',
    trigger: 'auto',
    channel: 'default',
    pulled: { sessions: 1, files: 2 },
    pushed: { sessions: 3, files: 4 },
    uploadedObjects: 5,
    skipped: [{ kind: 'file', path: 'a.bin', reason: 'too-large' }],
    ambiguous: { sessions: ['s1'], files: ['a.txt'] },
    errors: [{ code: 'pull-failed', message: 'boom' }],
  });
  assert.equal(result.pulledSessions, 1);
  assert.equal(result.pulledFiles, 2);
  assert.equal(result.pushedSessions, 3);
  assert.equal(result.pushedFiles, 4);
  assert.equal(result.uploadedObjects, 5);
  assert.deepEqual(result.ambiguousSessions, ['s1']);
  assert.deepEqual(result.ambiguousFiles, ['a.txt']);
  assert.equal(result.ambiguousSessionCount, 1);
  assert.equal(result.ambiguousFileCount, 1);
  assert.equal(result.skipped.length, 1);
  assert.equal(result.errors.length, 1);
  assert.equal(result.hasErrors, true);
  assert.equal(result.failed, false);

  const failed = helpers.resultView({ ok: false, error: { code: 'x', message: 'sync exploded' } });
  assert.equal(failed.failed, true);
  assert.equal(failed.error, 'sync exploded');
  assert.equal(failed.hasErrors, true);
});

test('resultView normalizes missing attachments and attachment counts', () => {
  const none = helpers.resultView({});
  assert.equal(none.missingAttachments.length, 0);
  assert.equal(none.attachments, null);

  const view = helpers.resultView({
    missingAttachments: [
      {
        sha256: 'a'.repeat(64),
        size: 2048,
        reason: 'not-on-server',
        sessions: ['session-11111111-1111-4111-8111-111111111111'],
      },
      'b'.repeat(64),
    ],
    attachments: { fetched: 1, uploaded: 2, present: 3 },
  });
  assert.equal(view.missingAttachments.length, 2);
  assert.equal(view.missingAttachments[0].sha256, 'a'.repeat(64));
  assert.equal(view.missingAttachments[0].size, 2048);
  assert.equal(view.missingAttachments[0].reason, 'not-on-server');
  assert.deepEqual(plain(view.missingAttachments[0].sessions), ['session-11111111-1111-4111-8111-111111111111']);
  assert.equal(view.missingAttachments[1].sha256, 'b'.repeat(64), 'bare sha strings are tolerated');
  assert.deepEqual(plain(view.attachments), { fetched: 1, uploaded: 2, present: 3 });
});

test('reason, kind, trigger, and platform labels resolve through the dictionaries', () => {
  const t = (key) => key;
  assert.equal(helpers.reasonLabel('invalid', t), 'reasonInvalidSession');
  assert.equal(helpers.reasonLabel('tombstoned', t), 'reasonTombstoned');
  assert.equal(helpers.reasonLabel('orphan', t), 'reasonOrphan');
  assert.equal(helpers.reasonLabel('not-in-catalog', t), 'reasonNotInCatalog');
  assert.equal(helpers.reasonLabel('not-materialized', t), 'reasonNotMaterialized');
  assert.equal(helpers.reasonLabel('unknown-reason', t), 'unknown-reason');
  assert.equal(helpers.reasonLabel(null, t), '—');
  assert.equal(helpers.kindLabel('session', t), 'kindSession');
  assert.equal(helpers.kindLabel('file', t), 'kindFile');
  assert.equal(helpers.kindLabel('weird', t), 'kindOther');
  assert.equal(helpers.triggerLabel('manual', t), 'triggerManual');
  assert.equal(helpers.triggerLabel('auto', t), 'triggerAuto');
  assert.equal(helpers.triggerLabel('other', t), 'other');
  assert.equal(helpers.platformLabel('win32', t), 'platformWindows');
  assert.equal(helpers.platformLabel('darwin', t), 'platformMac');
  assert.equal(helpers.platformLabel('linux', t), 'platformLinux');
  assert.equal(helpers.platformLabel('plan9', t), 'platformUnknown');
  assert.equal(helpers.attachmentReasonLabel('not-on-server', t), 'reasonAttachmentNotOnServer');
  assert.equal(helpers.attachmentReasonLabel('fetch-failed', t), 'reasonAttachmentFetchFailed');
  assert.equal(helpers.attachmentReasonLabel('write-failed', t), 'reasonAttachmentWriteFailed');
  assert.equal(helpers.attachmentReasonLabel('missing-object', t), 'reasonAttachmentMissingObject');
  assert.equal(helpers.attachmentReasonLabel('hash-mismatch', t), 'reasonAttachmentHashMismatch');
  assert.equal(helpers.attachmentReasonLabel('size-mismatch', t), 'reasonAttachmentSizeMismatch');
  assert.equal(helpers.attachmentReasonLabel('unreadable', t), 'reasonAttachmentUnreadable');
  assert.equal(helpers.attachmentReasonLabel('invalid-object', t), 'reasonAttachmentInvalidObject');
  assert.equal(helpers.attachmentReasonLabel('invalid-sha', t), 'reasonAttachmentInvalidObject');
  assert.equal(helpers.attachmentReasonLabel('symlink', t), 'reasonAttachmentSymlink');
  assert.equal(helpers.attachmentReasonLabel('not-regular-file', t), 'reasonAttachmentNotRegular');
  assert.equal(helpers.attachmentReasonLabel('check-failed', t), 'reasonAttachmentCheckFailed');
  assert.equal(helpers.attachmentReasonLabel('unsupported', t), 'reasonAttachmentUnsupported');
  assert.equal(helpers.attachmentReasonLabel('unavailable', t), 'reasonUnavailable');
  assert.equal(helpers.attachmentReasonLabel('missing', t), 'reasonAttachmentNotOnServer');
  assert.equal(helpers.attachmentReasonLabel('opaque-reason', t), 'opaque-reason');
  assert.equal(helpers.attachmentReasonLabel('', t), '');
  assert.equal(helpers.attachmentReasonLabel(null, t), '');
});

test('session sync refresher reloads the DSH list after a pull and hydrates new untitled rows', async () => {
  const { createSessionSyncRefresher } = helpers;
  let rows = [{ id: 'old', title: 'Old', blank: false }];
  const calls = { refresh: 0, projections: [] };
  const sessions = {
    list: {
      getSnapshot: () => ({
        ids: rows.map((row) => row.id),
        byId: Object.fromEntries(rows.map((row) => [row.id, row])),
      }),
    },
    async refresh() {
      calls.refresh += 1;
      if (calls.refresh === 1) {
        rows = [
          { id: 'new-untitled', blank: false },
          { id: 'new-titled', title: 'Cached title', blank: false },
          ...rows,
        ];
      } else if (calls.refresh === 2) {
        rows = [{ id: 'newer-untitled', blank: false }, ...rows];
      }
    },
    async refreshProjections(id) {
      calls.projections.push(id);
      rows = rows.map((row) => (row.id === id ? { ...row, title: `Title for ${id}` } : row));
    },
  };
  const refresher = createSessionSyncRefresher(sessions);

  assert.equal(await refresher.noteSync({ at: 't0', pulled: { sessions: 0, files: 4 } }), false);
  assert.equal(calls.refresh, 0, 'a file-only pull does not change the session list');

  assert.equal(await refresher.noteSync({ at: 't1', pulled: { sessions: 2, files: 0 } }), true);
  assert.equal(calls.refresh, 1);
  assert.deepEqual(calls.projections, ['new-untitled'], 'only new rows without a title need a projection read');
  assert.equal(refresher.lastHandledKey(), 't1');

  assert.equal(await refresher.noteSync({ at: 't1', pulled: { sessions: 2, files: 0 } }), false);
  assert.equal(calls.refresh, 1, 'the same sync result must not refresh the list twice');

  assert.equal(await refresher.noteSync({ at: 't2', pulled: { sessions: 1, files: 0 } }), true);
  assert.equal(calls.refresh, 2);
  assert.deepEqual(calls.projections, ['new-untitled', 'newer-untitled']);
  assert.equal(refresher.lastHandledKey(), 't2');
});

test('session sync refresher fails soft and only records a successful refresh key', async () => {
  const { createSessionSyncRefresher } = helpers;
  let fail = true;
  let calls = 0;
  const sessions = {
    list: { getSnapshot: () => ({ ids: [], byId: {} }) },
    async refresh() {
      calls += 1;
      if (fail) throw new Error('offline');
    },
  };
  const refresher = createSessionSyncRefresher(sessions);
  assert.equal(await refresher.noteSync({ at: 't1', pulled: { sessions: 1, files: 0 } }), false);
  assert.equal(refresher.lastHandledKey(), null, 'a failed refresh must be retryable');
  fail = false;
  assert.equal(await refresher.noteSync({ at: 't1', pulled: { sessions: 1, files: 0 } }), true);
  assert.equal(calls, 2);
  assert.equal(refresher.lastHandledKey(), 't1');
  assert.equal(await createSessionSyncRefresher(null).noteSync({ at: 't1', pulled: { sessions: 1 } }), false);
});

test('session watcher refreshes after a sync and after a server test', async () => {
  const { createSessionSyncWatcher } = helpers;
  let rows = [{ id: 'old', title: 'Old', blank: false }];
  const calls = { refresh: 0, projections: [] };
  let pendingAdd = null;
  const sessions = {
    list: {
      getSnapshot: () => ({
        ids: rows.map((row) => row.id),
        byId: Object.fromEntries(rows.map((row) => [row.id, row])),
      }),
    },
    async refresh() {
      calls.refresh += 1;
      if (pendingAdd !== null) {
        rows = [{ id: pendingAdd, blank: false }, ...rows];
        pendingAdd = null;
      }
    },
    async refreshProjections(id) {
      calls.projections.push(id);
    },
  };
  let status = {
    lastSyncAt: 't0',
    lastResult: { at: 't0', pulled: { sessions: 0, files: 0 } },
    server: { checkedAt: 'c0' },
  };
  const watcher = createSessionSyncWatcher(sessions, { readStatus: async () => status, intervalMs: 10 });

  await watcher.poll(); // seed only
  assert.equal(calls.refresh, 0);

  // A push-only sync still re-lists (a sync can warm restored projection
  // caches without pulling sessions); no projection read is needed.
  status = {
    lastSyncAt: 't1',
    lastResult: { at: 't1', pulled: { sessions: 0, files: 3 } },
    server: { checkedAt: 'c1' },
  };
  await watcher.poll();
  assert.equal(calls.refresh, 1);

  // A sync that pulled sessions triggers another re-list; the new untitled
  // row is hydrated.
  pendingAdd = 'pulled-new';
  status = {
    lastSyncAt: 't2',
    lastResult: { at: 't2', pulled: { sessions: 1, files: 0 } },
    server: { checkedAt: 'c2' },
  };
  await watcher.poll();
  assert.equal(calls.refresh, 2);
  assert.deepEqual(calls.projections, ['pulled-new']);

  // Same status again: nothing to do.
  await watcher.poll();
  assert.equal(calls.refresh, 2);

  // A connectivity test/server refresh changes checkedAt -> re-list so primed
  // titles appear even though no sync happened (e.g. warm-up while open).
  status = {
    lastSyncAt: 't2',
    lastResult: { at: 't2', pulled: { sessions: 1, files: 0 } },
    server: { checkedAt: 'c3' },
  };
  await watcher.poll();
  assert.equal(calls.refresh, 3);
});

test('session watcher ignores an unavailable /status and hidden tabs', async () => {
  const { createSessionSyncWatcher } = helpers;
  const sessions = { refresh: async () => {}, list: { getSnapshot: () => ({ ids: [], byId: {} }) } };
  let reads = 0;
  let fail = false;
  const watcher = createSessionSyncWatcher(sessions, {
    readStatus: async () => {
      reads += 1;
      if (fail) throw new Error('404');
      return { lastSyncAt: null, lastResult: null, server: null };
    },
  });
  try {
    await watcher.poll(); // seeds even while hidden
    await watcher.poll();
    assert.equal(reads, 2);

    sandbox.document.visibilityState = 'hidden';
    await watcher.poll();
    assert.equal(reads, 2, 'hidden tabs skip the status read');
    sandbox.document.visibilityState = 'visible';

    fail = true;
    await watcher.poll();
    assert.equal(reads, 3, 'poll failures are swallowed');
    fail = false;
    await watcher.poll();
    assert.equal(reads, 4);
  } finally {
    sandbox.document.visibilityState = 'visible';
  }
});

test('apply soft-injects the DSH sessions service and starts the refresh watcher with cleanup', async () => {
  const fakeSessions = {
    list: { getSnapshot: () => ({ ids: [], byId: {} }) },
    refresh: async () => {},
    refreshProjections: async () => {},
  };
  const childEffects = [];
  let injectedDeps = null;
  const previousFetch = currentFetch;
  currentFetch = async () => {
    throw new Error('offline');
  };
  const ctx = {
    effect(fn) {
      return fn();
    },
    locale: { bind: () => (key) => key, register: () => () => {} },
    slots: {
      inject(name, fn) {
        fn();
      },
      register() {
        return () => {};
      },
    },
    inject(deps, cb) {
      injectedDeps = deps;
      const child = {
        sessions: fakeSessions,
        get(name) {
          return name === 'sessions' ? fakeSessions : undefined;
        },
        effect(fn, label) {
          const dispose = fn();
          childEffects.push({ label, dispose });
        },
      };
      cb(child);
    },
  };
  try {
    plugin.apply(ctx);
    assert.deepEqual(plain(injectedDeps), ['sessions'], 'apply must softly inject the DSH sessions service');
    assert.equal(childEffects.length, 1);
    assert.match(childEffects[0].label, /session list refresh/);
    const intervals = [...timers.intervals.values()];
    assert.equal(intervals.length, 1, 'the watcher registers a polling interval');
    assert.equal(intervals[0].ms, 5000);
    childEffects[0].dispose();
    assert.equal(timers.intervals.size, 0, 'disposing the plugin clears the watcher interval');
  } finally {
    for (const effect of childEffects) {
      try {
        effect.dispose?.();
      } catch {}
    }
    currentFetch = previousFetch;
  }
});

// ---------------------------------------------------------------------------
// Behaviour checks through the hooks renderer + fake backend.
// ---------------------------------------------------------------------------
test('mount loads /status then calls /test once; polling reads only /status', async (t) => {
  const harness = createHarness({ initial: makeStatus() });
  t.after(() => harness.renderer.unmount());
  await harness.renderer.flush();

  assert.deepEqual(callList(harness), ['GET /status', 'POST /test']);
  assert.equal(timers.intervals.size, 1, 'one polling timer should be registered');
  const [timer] = [...timers.intervals.values()];
  assert.equal(timer.ms, 5000, 'status must be polled every 5 seconds');

  const text = harness.renderer.text();
  assert.match(text, /SSH 备份/);
  assert.match(text, /SSH 服务器/);
  assert.match(text, /本机工作区/);
  assert.match(text, /服务端备份/);
  assert.match(text, /立即同步/);
  assert.match(text, /Workstation/);
  assert.match(text, /Chy/);
  assert.equal(harness.renderer.byTestId('ssh-target').props.value, 'ch');
  assert.equal(harness.renderer.byTestId('ssh-port').props.value, '22');
  assert.equal(harness.renderer.byTestId('ssh-key-path').props.value, '~/.ssh/id_ed25519_dsh_hub');
  assert.equal(harness.renderer.byTestId('remote-root').props.value, '~/.dsh-lan-sync-hub');
  assert.equal(harness.renderer.byTestId('channel').props.value, 'default');
  assert.equal(harness.renderer.byTestId('workspace-select').props.value, 'ws-1');
  assert.equal(harness.renderer.byTestId('sync-files').props.checked, true);
  assert.equal(harness.renderer.byTestId('auto-sync').props.value, '15');
  assert.match(textOf(harness.renderer.byTestId('server-pill')), /已连接/);

  harness.backend.calls.length = 0;
  await poll(harness);
  assert.deepEqual(callList(harness), ['GET /status'], 'polling must not call /test or SSH');
  assert.equal(harness.backend.calls.filter((call) => call.path === '/test').length, 0);

  // Hidden tabs skip the poll entirely.
  sandbox.document.visibilityState = 'hidden';
  harness.backend.calls.length = 0;
  await poll(harness);
  assert.deepEqual(callList(harness), []);
  sandbox.document.visibilityState = 'visible';
});

test('SSH settings are saved before testing when the form is dirty', async (t) => {
  const harness = createHarness({ initial: makeStatus() });
  t.after(() => harness.renderer.unmount());
  await harness.renderer.flush();

  await setInput(harness, 'ssh-target', 'laptop');
  assert.match(harness.renderer.text(), /有未保存的修改/);
  assert.equal(harness.renderer.byTestId('sync-now').props.disabled, true, 'sync must wait for a save');
  harness.backend.calls.length = 0;

  await click(harness, 'ssh-test');
  assert.deepEqual(callList(harness), ['POST /settings', 'POST /test']);
  const saved = harness.backend.calls.find((call) => call.path === '/settings');
  assert.deepEqual(saved.body, {
    sshTarget: 'laptop',
    sshPort: 22,
    sshKeyPath: '~/.ssh/id_ed25519_dsh_hub',
    remoteRoot: '~/.dsh-lan-sync-hub',
    channel: 'default',
    workspaceId: 'ws-1',
    syncFiles: true,
    autoSyncMinutes: 15,
  });
  assert.ok(!('sshKeyContent' in saved.body) && !('token' in saved.body), 'settings payload carries no secrets');
  assert.equal(harness.renderer.byTestId('ssh-target').props.value, 'laptop');
  assert.ok(!/有未保存的修改/.test(harness.renderer.text()), 'saving must clear the dirty state');
  assert.match(harness.renderer.text(), /连接成功：ch/, 'a successful test reports the connected host');
  assert.match(textOf(harness.renderer.byTestId('ssh-connection')), /3\.13\.0/);
});

test('invalid settings are rejected client-side with field errors and no requests', async (t) => {
  const harness = createHarness({ initial: makeStatus() });
  t.after(() => harness.renderer.unmount());
  await harness.renderer.flush();
  harness.backend.calls.length = 0;

  await setInput(harness, 'ssh-port', '0');
  await submitForm(harness, 'ssh-form');
  assert.deepEqual(callList(harness), [], 'an invalid port must not be posted');
  assert.match(harness.renderer.text(), /端口必须是 1–65535 之间的整数。/);
  assert.match(harness.renderer.text(), /请先修正标红的设置项。/);
  assert.equal(harness.renderer.byTestId('ssh-port').props['aria-invalid'], true);

  harness.backend.calls.length = 0;
  await click(harness, 'ssh-test');
  assert.deepEqual(callList(harness), [], 'test must not run while save validation fails');

  // Editing the field clears its inline error.
  await setInput(harness, 'ssh-port', '22');
  assert.ok(!/端口必须是 1–65535 之间的整数。/.test(harness.renderer.text()));
});

test('workspace, file-sync, and auto-sync changes save through the same settings route', async (t) => {
  const harness = createHarness({ initial: makeStatus() });
  t.after(() => harness.renderer.unmount());
  await harness.renderer.flush();
  harness.backend.calls.length = 0;

  await setInput(harness, 'workspace-select', 'ws-2');
  await setInput(harness, 'auto-sync', '30');
  harness.renderer.byTestId('sync-files').props.onChange({ target: { checked: false } });
  await harness.renderer.flush();
  assert.equal(harness.renderer.byTestId('workspace-select').props.value, 'ws-2');
  assert.equal(harness.renderer.byTestId('sync-files').props.checked, false);
  assert.match(harness.renderer.byTestId('selected-workspace') ? textOf(harness.renderer.byTestId('selected-workspace')) : '', /C:\/notes/);

  await click(harness, 'workspace-save');
  assert.deepEqual(callList(harness), ['POST /settings']);
  const saved = harness.backend.calls[0];
  assert.equal(saved.body.workspaceId, 'ws-2');
  assert.equal(saved.body.syncFiles, false);
  assert.equal(saved.body.autoSyncMinutes, 30);
  assert.match(harness.renderer.text(), /设置已保存。/);
  assert.ok(!/有未保存的修改/.test(harness.renderer.text()));
});

test('polling never overwrites unsaved form edits', async (t) => {
  const harness = createHarness({ initial: makeStatus() });
  t.after(() => harness.renderer.unmount());
  await harness.renderer.flush();

  await setInput(harness, 'ssh-target', 'edited-host');
  harness.backend.calls.length = 0;
  await poll(harness);
  assert.deepEqual(callList(harness), ['GET /status']);
  assert.equal(harness.renderer.byTestId('ssh-target').props.value, 'edited-host');
  assert.match(harness.renderer.text(), /有未保存的修改/);
  assert.ok(harness.renderer.byTestId('sync-now').props.disabled);
});

test('refresh calls /test (and saves dirty settings first), never the polling path', async (t) => {
  const harness = createHarness({ initial: makeStatus() });
  t.after(() => harness.renderer.unmount());
  await harness.renderer.flush();

  harness.backend.calls.length = 0;
  await click(harness, 'header-refresh');
  assert.deepEqual(callList(harness), ['GET /status', 'POST /test']);

  await setInput(harness, 'ssh-target', 'refreshed-host');
  harness.backend.calls.length = 0;
  await click(harness, 'server-refresh');
  assert.deepEqual(callList(harness), ['POST /settings', 'POST /test']);
  assert.equal(harness.backend.calls[0].body.sshTarget, 'refreshed-host');
});

test('cleanup suggestions wait for two clients and never trigger cleanup automatically', async (t) => {
  const waitingServer = makeServer({
    clients: [DEFAULT_SERVER.clients[0]],
    suggestions: { ready: false, sessions: [], files: [] },
  });
  const harness = createHarness({ initial: makeStatus({ server: waitingServer }) });
  t.after(() => harness.renderer.unmount());
  await harness.renderer.flush();

  assert.ok(harness.renderer.byTestId('cleanup-waiting'), 'the waiting-for-two-clients state must be visible');
  assert.match(textOf(harness.renderer.byTestId('cleanup-waiting')), /等待两个客户端/);
  assert.match(textOf(harness.renderer.byTestId('cleanup-waiting')), /当前已登记 1 个/);
  assert.equal(harness.renderer.byTestId('cleanup-trigger'), null, 'no cleanup control before two clients register');
  assert.equal(harness.renderer.byTestId('cleanup-confirm'), null);
  assert.ok(!callList(harness).includes('POST /cleanup'));

  harness.backend.calls.length = 0;
  await poll(harness);
  assert.deepEqual(callList(harness), ['GET /status']);
});

test('cleanup requires explicit confirmation, then posts {confirm:true} and refreshes suggestions', async (t) => {
  const suggestions = {
    ready: true,
    sessions: [
      {
        id: 'session-1',
        title: 'Hello world',
        size: 2048,
        versions: [{ sha256: 'a'.repeat(64), size: 2048, addedAt: '2026-12-20T08:00:00.000Z' }],
        clients: [],
      },
      { id: 'session-untitled', size: 10, versions: [], clients: [] },
    ],
    files: [
      {
        path: 'src/old.txt',
        size: 100,
        versions: [{ sha256: 'b'.repeat(64), size: 100, addedAt: '2026-12-20T08:00:00.000Z' }],
        clients: [],
      },
    ],
  };
  const harness = createHarness({ initial: makeStatus({ server: makeServer({ suggestions }) }) });
  t.after(() => harness.renderer.unmount());
  await harness.renderer.flush();

  const suggestionsNode = harness.renderer.byTestId('cleanup-suggestions');
  assert.ok(suggestionsNode);
  const suggestionsText = textOf(suggestionsNode);
  assert.match(suggestionsText, /Hello world/);
  assert.match(suggestionsText, /session-1/);
  assert.match(suggestionsText, /未命名会话/);
  assert.match(suggestionsText, /session-untitled/);
  assert.match(suggestionsText, /src\/old\.txt/);
  assert.match(suggestionsText, /2 KB/);
  assert.match(suggestionsText, /1 个版本/);
  assert.match(textOf(harness.renderer.byTestId('retention-note')), /不会自动删除/);

  assert.equal(harness.backend.calls.filter((call) => call.path === '/cleanup').length, 0, 'no auto cleanup');
  assert.ok(harness.renderer.byTestId('cleanup-trigger'));

  // Editing settings disables cleanup until saved.
  await setInput(harness, 'channel', 'other');
  assert.equal(harness.renderer.byTestId('cleanup-trigger').props.disabled, true);
  assert.match(harness.renderer.text(), /有未保存的修改，请先保存设置再清理。/);
  await setInput(harness, 'channel', 'default');
  // The dirty marker is explicit (editing then reverting still needs a save).
  await submitForm(harness, 'ssh-form');
  assert.equal(harness.renderer.byTestId('cleanup-trigger').props.disabled, false);

  await click(harness, 'cleanup-trigger');
  assert.ok(harness.renderer.byTestId('cleanup-confirm-panel'));
  assert.equal(harness.backend.calls.filter((call) => call.path === '/cleanup').length, 0, 'opening the confirmation must not delete anything');
  const confirmText = textOf(harness.renderer.byTestId('cleanup-confirm-panel'));
  assert.match(confirmText, /确认清理服务端记录？/);
  assert.match(confirmText, /2 条会话记录与 1 条文件记录/);
  assert.match(confirmText, /无法从服务器恢复/);

  // Cancel leaves everything untouched.
  await click(harness, 'cleanup-cancel');
  assert.equal(harness.renderer.byTestId('cleanup-confirm-panel'), null);
  assert.equal(harness.backend.calls.filter((call) => call.path === '/cleanup').length, 0);

  await click(harness, 'cleanup-trigger');
  await click(harness, 'cleanup-confirm');
  const cleanupCalls = harness.backend.calls.filter((call) => call.path === '/cleanup');
  assert.equal(cleanupCalls.length, 1);
  assert.deepEqual(cleanupCalls[0].body, { confirm: true });
  assert.match(harness.renderer.text(), /已清理服务端记录：会话 2 条、文件 1 条，删除对象 2 个（1 KB）。/);
  assert.ok(harness.renderer.byTestId('cleanup-none'), 'suggestions empty out after cleanup');
  assert.equal(harness.renderer.byTestId('cleanup-confirm-panel'), null);
  assert.equal(harness.renderer.byTestId('cleanup-trigger'), null);
});

test('cleanup with ready server but no suggestions shows the empty state', async (t) => {
  const harness = createHarness({
    initial: makeStatus({ server: makeServer({ suggestions: { ready: true, sessions: [], files: [] } }) }),
  });
  t.after(() => harness.renderer.unmount());
  await harness.renderer.flush();
  assert.ok(harness.renderer.byTestId('cleanup-none'));
  assert.match(textOf(harness.renderer.byTestId('cleanup-none')), /没有可清理的记录/);
  assert.equal(harness.renderer.byTestId('cleanup-trigger'), null);
  assert.equal(harness.backend.calls.filter((call) => call.path === '/cleanup').length, 0);
});

test('sync posts /sync, renders counts and details, and never cleans up server records', async (t) => {
  const harness = createHarness({ initial: makeStatus() });
  t.after(() => harness.renderer.unmount());
  await harness.renderer.flush();
  harness.backend.calls.length = 0;

  await click(harness, 'sync-now');
  assert.deepEqual(callList(harness), ['POST /sync']);
  assert.deepEqual(harness.backend.calls[0].body, undefined, 'sync must not send a body');
  const resultText = textOf(harness.renderer.byTestId('last-result'));
  assert.match(resultText, /成功/);
  assert.match(resultText, /手动/);
  assert.match(resultText, /拉取会话/);
  assert.match(resultText, /拉取文件/);
  assert.match(resultText, /推送会话/);
  assert.match(resultText, /推送文件/);
  assert.match(resultText, /上传对象/);
  assert.match(resultText, /内容不一致，未自动拉取/);
  assert.match(resultText, /session-multi/);
  assert.match(resultText, /src\/ambiguous\.txt/);
  assert.match(resultText, /本机跳过/);
  assert.match(resultText, /session-bad/);
  assert.match(resultText, /bad header/);
  assert.match(harness.renderer.text(), /同步完成。/);
  assert.equal(harness.renderer.byTestId('missing-attachments'), null, 'no warning block without missing attachments');
  assert.equal(harness.renderer.byTestId('result-attachments'), null, 'no attachment counts line without them');
  assert.equal(harness.backend.calls.filter((call) => call.path === '/cleanup').length, 0, 'sync must never delete server records');

  await poll(harness);
  assert.equal(harness.backend.calls.filter((call) => call.path === '/cleanup').length, 0);
});

test('a sync result with errors renders the errors and warning notice', async (t) => {
  const syncResult = {
    ...plain(DEFAULT_SYNC_RESULT),
    skipped: [],
    ambiguous: { sessions: [], files: [] },
    errors: [{ code: 'pull-failed', message: 'could not import session-9', kind: 'session', id: 'session-9' }],
  };
  const harness = createHarness({ initial: makeStatus(), syncResult });
  t.after(() => harness.renderer.unmount());
  await harness.renderer.flush();
  harness.backend.calls.length = 0;

  await click(harness, 'sync-now');
  const resultText = textOf(harness.renderer.byTestId('last-result'));
  assert.match(resultText, /部分完成/);
  assert.match(resultText, /错误/);
  assert.match(resultText, /could not import session-9/);
  assert.match(resultText, /session-9/);
  assert.match(harness.renderer.text(), /同步完成，但有错误/);
  assert.match(textOf(harness.renderer.byTestId('last-result')), /没有内容不一致的记录/);
  assert.match(textOf(harness.renderer.byTestId('last-result')), /没有被跳过的记录/);
});

test('a sync result with missing attachments shows a warning block, notice, and attachment counts', async (t) => {
  const syncResult = {
    ...plain(DEFAULT_SYNC_RESULT),
    skipped: [],
    ambiguous: { sessions: [], files: [] },
    errors: [],
    missingAttachments: [
      {
        sha256: 'a'.repeat(64),
        size: 2048,
        reason: 'not-on-server',
        sessions: ['session-11111111-1111-4111-8111-111111111111'],
      },
      { sha256: 'b'.repeat(64), reason: 'odd-reason', sessions: [] },
    ],
    attachments: { fetched: 1, uploaded: 2, present: 3 },
  };
  const harness = createHarness({ initial: makeStatus(), syncResult });
  t.after(() => harness.renderer.unmount());
  await harness.renderer.flush();
  harness.backend.calls.length = 0;

  await click(harness, 'sync-now');
  const warning = harness.renderer.byTestId('missing-attachments');
  assert.ok(warning, 'the missing attachments block must render');
  const warningText = textOf(warning);
  assert.match(warningText, /会话附件缺失/);
  assert.match(warningText, /服务端尚无此附件/);
  assert.match(warningText, /odd-reason/, 'unknown reasons are shown verbatim');
  assert.match(warningText, /2 KB/);
  assert.match(warningText, /aaaaaaaaaa…/);
  assert.match(warningText, /相关会话：session-11111111-1111-4111-8111-111111111111/);
  assert.match(warningText, /会话记录本身未被修改/);
  assert.equal(
    harness.renderer.nodes().filter((node) => node.props && node.props['data-testid'] === 'missing-attachment').length,
    2,
  );

  const resultText = textOf(harness.renderer.byTestId('last-result'));
  assert.match(resultText, /有警告/);
  assert.match(harness.renderer.text(), /附件：拉取 1 · 上传 2 · 本地已有 3/);
  assert.match(harness.renderer.text(), /同步完成，但有 2 个会话附件缺失，相关会话可能无法继续。/);
  assert.equal(harness.backend.calls.filter((call) => call.path === '/cleanup').length, 0);
});

test('a failed SSH test is displayed without crashing and shows the server error', async (t) => {
  const harness = createHarness({ initial: makeStatus(), testFailure: true });
  t.after(() => harness.renderer.unmount());
  await harness.renderer.flush();

  assert.deepEqual(callList(harness), ['GET /status', 'POST /test']);
  assert.match(textOf(harness.renderer.byTestId('ssh-connection')), /测试失败：ssh unreachable/);
  assert.match(textOf(harness.renderer.byTestId('server-pill')), /连接异常/);
  assert.match(textOf(harness.renderer.byTestId('server-error')), /无法读取服务端状态：ssh unreachable/);
  assert.equal(harness.renderer.byTestId('cleanup-waiting'), null, 'disconnected server should not show cleanup readiness');
  // The initial test failure does not pop a sticky notice; the cards carry it.
  assert.ok(!/测试失败：ssh unreachable/.test(textOf(harness.renderer.byTestId('last-result'))));
});

test('a manual failed test shows an error notice and the error is not treated as a crash', async (t) => {
  const harness = createHarness({ initial: makeStatus() });
  t.after(() => harness.renderer.unmount());
  await harness.renderer.flush();

  harness.backend.routes['POST /test'] = ({ backend }) => {
    const failedServer = {
      connected: false,
      checkedAt: '2026-12-22T10:05:00.000Z',
      error: { code: 'ssh-failed', message: 'host key changed' },
      channel: backend.status.settings.channel,
      helperVersion: null,
      clients: [],
      totals: { sessions: 0, files: 0, sessionVersions: 0, fileVersions: 0, objects: 0, bytes: 0 },
      suggestions: { ready: false, sessions: [], files: [] },
    };
    backend.status = { ...backend.status, server: failedServer };
    return {
      status: 200,
      body: { ok: false, test: null, error: { code: 'ssh-failed', message: 'host key changed' }, status: plain(backend.status) },
    };
  };
  await click(harness, 'ssh-test');
  assert.match(harness.renderer.text(), /测试失败：host key changed/);
  assert.match(textOf(harness.renderer.byTestId('ssh-connection')), /测试失败：host key changed/);
  assert.match(textOf(harness.renderer.byTestId('server-pill')), /连接异常/);
  assert.equal(harness.renderer.byTestId('cleanup-trigger'), null);
});

test('an initial status failure shows the error state, and retry loads status and tests', async (t) => {
  const harness = createHarness({
    initial: makeStatus(),
    routes: {
      'GET /status': () => ({ status: 503, body: { ok: false, error: { code: 'unavailable', message: 'temporarily down' } } }),
    },
  });
  t.after(() => harness.renderer.unmount());
  await harness.renderer.flush();

  assert.deepEqual(callList(harness), ['GET /status']);
  assert.ok(harness.renderer.byTestId('retry'), 'the error state must offer retry');
  assert.match(harness.renderer.text(), /无法加载备份状态/);
  assert.equal(harness.renderer.byTestId('ssh-target'), null);

  delete harness.backend.routes['GET /status'];
  harness.backend.calls.length = 0;
  await click(harness, 'retry');
  assert.deepEqual(callList(harness), ['GET /status', 'POST /test']);
  assert.ok(harness.renderer.byTestId('ssh-target'), 'retry must render the page');
  assert.equal(harness.renderer.byTestId('ssh-target').props.value, 'ch');
});

test('status poll failures keep the last snapshot and show a stale warning', async (t) => {
  const harness = createHarness({ initial: makeStatus() });
  t.after(() => harness.renderer.unmount());
  await harness.renderer.flush();

  harness.backend.routes['GET /status'] = () => ({
    status: 503,
    body: { ok: false, error: { code: 'unavailable', message: 'temporarily down' } },
  });
  await poll(harness);
  assert.ok(harness.renderer.byTestId('ssh-target'), 'the last known form must remain');
  assert.match(harness.renderer.text(), /状态刷新失败，当前显示的是上次获取的状态。/);
  assert.match(harness.renderer.text(), /temporarily down/);

  delete harness.backend.routes['GET /status'];
  await poll(harness);
  assert.ok(!/状态刷新失败/.test(harness.renderer.text()));
});
