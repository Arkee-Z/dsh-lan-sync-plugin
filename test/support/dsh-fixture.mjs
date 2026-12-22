/**
 * Test fixtures for DSH LAN Sync.
 *
 * A fixture is a temporary DSH home with one or more fake workspaces and the
 * minimal real-shaped services DshDataAdapter consumes:
 *   - workspaceRegistry: get/list over mutable workspace entities
 *   - sessionPersistence: root + locate({id, cwd}) pointing at the JSONL layout
 *   - agents/sessions: live-session lookups
 *
 * Session imports are validated the same way the real adapter validates them
 * (zstd + header cwd rewrite + no overwrite); the fake workspace entity only
 * records attachment. This is deliberately not a fake of DshDataAdapter.
 */
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  DshDataAdapter,
  encodeSegment,
  encodeSessionLog,
  projectKey,
  sessionForSync,
  sessionWithLocation,
} from '../../lib/dsh-data.js';

export async function makeDshFixture(prefix = 'dsh-sync-test-') {
  const home = await mkdtemp(join(tmpdir(), prefix));
  const sessionsRoot = join(home, 'sessions');
  await mkdir(sessionsRoot, { recursive: true });

  /** @type {Map<string, FakeWorkspace>} */
  const workspaces = new Map();
  const liveAgents = new Map();
  const liveSessions = new Map();
  const attachLog = [];

  class FakeWorkspace {
    constructor(id, workspacePath, title) {
      this.id = id;
      this.path = workspacePath;
      this.title = title;
      this.sessionIds = [];
    }

    async attachSession(sessionId) {
      if (!this.sessionIds.includes(sessionId)) this.sessionIds.push(sessionId);
      attachLog.push({ workspaceId: this.id, sessionId });
    }

    async detachSession(sessionId) {
      this.sessionIds = this.sessionIds.filter((id) => id !== sessionId);
    }
  }

  const registry = {
    get(id) {
      return workspaces.get(id);
    },
    list() {
      return [...workspaces.values()];
    },
  };
  const persistence = {
    root: sessionsRoot,
    locate({ id, cwd }) {
      return {
        kind: 'jsonl',
        path: join(sessionsRoot, projectKey(cwd), encodeSegment(id), 'session.v4.jsonl.zstd'),
      };
    },
  };
  const agents = {
    get(id) {
      return liveAgents.get(id);
    },
  };
  const sessions = {
    get(id) {
      return liveSessions.get(id);
    },
  };

  const adapter = new DshDataAdapter({
    workspaceRegistry: registry,
    sessionPersistence: persistence,
    agents,
    sessions,
    logger: { warn() {}, info() {}, debug() {}, error() {} },
    dshHome: home,
  });

  async function addWorkspace({ id = `ws-${workspaces.size + 1}`, title, path }) {
    await mkdir(path, { recursive: true });
    // DSH stores the canonical realpath at registration; mirror that so the
    // adapter's cwd comparisons exercise the same shape as production.
    const canonical = await realpath(path);
    const workspace = new FakeWorkspace(id, canonical, title ?? id);
    workspaces.set(id, workspace);
    return workspace;
  }

  async function writeWorkspaceFile(workspace, relPath, content) {
    const target = join(workspace.path, ...relPath.split('/'));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }

  /**
   * Write a compressed DSH session log and account it under the workspace.
   * `events` are raw event objects; the header is valid for DSH's JSONL
   * normalizer. `cwd` defaults to the workspace path.
   */
  async function addSession(workspace, { id = `session-${Math.random().toString(36).slice(2, 10)}`, cwd = workspace.path, events = [], createdAt = Date.now(), live = false } = {}) {
    const header = {
      type: 'session',
      version: 4,
      id,
      createdAt,
      cwd,
      isSeeded: false,
      delegationDepth: 0
    };
    const text = `${JSON.stringify(header)}\n${events.map((event) => JSON.stringify(event)).join('\n')}${events.length ? '\n' : ''}`;
    const path = join(sessionsRoot, projectKey(cwd), encodeSegment(id), 'session.v4.jsonl.zstd');
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, encodeSessionLog(text));
    if (!workspace.sessionIds.includes(id)) workspace.sessionIds.push(id);
    if (live) {
      liveAgents.set(id, { id });
      liveSessions.set(id, { id });
    }
    return { id, path, text };
  }

  async function readSessionText(id, cwd) {
    const located = persistence.locate({ id, cwd });
    const raw = await readFile(located.path);
    return sessionForSync(raw).text;
  }

  async function dispose() {
    await rm(home, {
      recursive: true,
      force: true,
      maxRetries: 8,
      retryDelay: 40,
    });
  }

  return {
    home,
    sessionsRoot,
    workspaces,
    registry,
    persistence,
    agents,
    sessions,
    liveAgents,
    liveSessions,
    attachLog,
    adapter,
    addWorkspace,
    writeWorkspaceFile,
    addSession,
    readSessionText,
    dispose,
    encodeSessionLog,
    sessionWithLocation,
  };
}

/** A tiny valid event list; only needs to round-trip through normalization. */
export function sampleEvents(label = 'hello') {
  return [
    { type: 'turn/start', seq: 0, time: 1_700_000_000_000, data: { turn: 1 } },
    { type: 'user/message', seq: 1, time: 1_700_000_000_001, data: { message: { id: 'm1', role: 'user', content: [{ type: 'text', text: label }] } }, surfaceOp: 'append' },
    { type: 'turn/end', seq: 2, time: 1_700_000_000_002, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
}
