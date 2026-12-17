import { codedError, messageOf } from './extract.js';
import { isSamePath } from './paths.js';

export const LEADER_TITLE = '小助';

function str(value) {
  return typeof value === 'string' ? value : '';
}

function emptyState() {
  return { global: { leaderSessionId: null, workspaceId: null }, projects: {} };
}

function normalizeState(raw) {
  const state = emptyState();
  if (raw && typeof raw === 'object') {
    state.global.leaderSessionId = str(raw.global?.leaderSessionId) || null;
    state.global.workspaceId = str(raw.global?.workspaceId) || null;
    if (raw.projects && typeof raw.projects === 'object') {
      for (const [workspaceId, value] of Object.entries(raw.projects)) {
        const leaderSessionId = str(value?.leaderSessionId);
        if (workspaceId && leaderSessionId) state.projects[workspaceId] = { leaderSessionId };
      }
    }
  }
  return state;
}

function sessionIdOfEntry(entry) {
  return entry?.id ?? entry?.sessionId ?? entry?.session?.id ?? '';
}

function normalizeWorkspace(workspace) {
  if (!workspace || typeof workspace !== 'object') return null;
  const id = workspace.id ?? workspace.workspaceId ?? workspace.key;
  if (!id) return null;
  return {
    id: String(id),
    title: String(workspace.title ?? workspace.name ?? workspace.label ?? workspace.path ?? id),
    path: String(workspace.path ?? workspace.cwd ?? workspace.root ?? ''),
    raw: workspace,
  };
}

/** 串行化同 key 的异步操作，避免并发 ensure 建出两个会话。 */
function createMutex() {
  const tails = new Map();
  return function withLock(key, task) {
    const previous = tails.get(key) ?? Promise.resolve();
    const next = previous.then(task, task);
    tails.set(
      key,
      next.catch(() => {}),
    );
    return next;
  };
}

/**
 * leaders：全局/项目小助会话的创建、持久化、恢复。
 * 一个 workspace 只有一个项目小助；全局一个。
 */
export function createLeadersService({ store, workspaceRegistry, sessionController, logger = console, homeDir, title = LEADER_TITLE, onLeader = null, getTitle = null }) {
  // 用户可给小助改名字（settings.leaderName）；未设置用默认标题。
  const currentTitle = () => {
    try {
      const value = typeof getTitle === 'function' ? getTitle() : '';
      return typeof value === 'string' && value.trim() ? value.trim().slice(0, 40) : title;
    } catch {
      return title;
    }
  };
  const state = normalizeState(store.read());
  const known = new Map(); // sessionId -> { role, workspaceId }
  const withLock = createMutex();

  const warn = (message) => {
    try {
      logger?.warn?.(`[devassistant] ${message}`);
    } catch {
      /* ignore */
    }
  };

  function remember(sessionId, role, workspaceId) {
    if (sessionId) known.set(sessionId, { role, workspaceId });
  }

  async function announce(info) {
    if (typeof onLeader !== 'function') return;
    try {
      await onLeader(info);
    } catch (error) {
      warn(`leader 创建回调失败：${messageOf(error)}`);
    }
  }

  function persist() {
    try {
      store.write(state);
    } catch (error) {
      warn(`保存 leaders.json 失败（会话仍然可用）：${messageOf(error)}`);
    }
  }

  function assertSessions() {
    if (!sessionController?.create || !sessionController?.list) {
      throw codedError('unavailable', '当前 DSH 版本缺少 sessionController，小助暂不可用');
    }
  }

  function assertWorkspaces() {
    if (!workspaceRegistry?.list || !workspaceRegistry?.create) {
      throw codedError('unavailable', '当前 DSH 版本缺少 workspaceRegistry，小助暂不可用');
    }
  }

  async function sessions() {
    try {
      // The real SessionController returns `{ items }`; keep accepting an array for older builds and tests.
      const result = await sessionController.list({}, new AbortController().signal);
      if (Array.isArray(result)) return result;
      if (Array.isArray(result?.items)) return result.items;
      return [];
    } catch (error) {
      warn(`读取会话列表失败：${messageOf(error)}`);
      return null;
    }
  }

  async function workspaces() {
    try {
      const list = await workspaceRegistry.list();
      return (Array.isArray(list) ? list : []).map(normalizeWorkspace).filter(Boolean);
    } catch (error) {
      warn(`读取项目列表失败：${messageOf(error)}`);
      return [];
    }
  }

  async function resolveWorkspaceByPath(path) {
    if (!workspaceRegistry?.resolveByPath) return null;
    try {
      return normalizeWorkspace(await workspaceRegistry.resolveByPath(path));
    } catch (error) {
      warn(`按路径解析项目失败：${messageOf(error)}`);
      return null;
    }
  }

  async function createWorkspace(path, workspaceTitle) {
    const workspace = normalizeWorkspace(await workspaceRegistry.create(path, workspaceTitle));
    if (!workspace) throw codedError('workspace-create-failed', `创建项目失败：${path}`);
    return workspace;
  }

  async function createLeaderSession(workspaceId) {
    const created = await sessionController.create({ workspaceId });
    const sessionId = created?.sessionId ?? created?.id;
    if (!sessionId) throw codedError('session-create-failed', 'sessionController.create 未返回 sessionId');
    try {
      await sessionController.rename({ sessionId, title: currentTitle() });
    } catch (error) {
      warn(`重命名小助会话失败：${messageOf(error)}`);
    }
    return String(sessionId);
  }

  async function reviveOrCreate(workspaceId, recordedId, list) {
    if (recordedId) {
      // 会话列表暂时不可读时保留旧记录，避免重复建会话
      if (!list) return { sessionId: recordedId, created: false };
      const entry = list.find((item) => sessionIdOfEntry(item) === recordedId);
      if (entry) {
        const archived = entry.archived === true || Boolean(workspaceRegistry?.archivedSessionIds?.includes?.(recordedId));
        if (archived && workspaceRegistry?.unarchiveSession) {
          try {
            await workspaceRegistry.unarchiveSession(recordedId);
          } catch (error) {
            warn(`恢复已归档的小助会话失败，将新建：${messageOf(error)}`);
          }
        }
        return { sessionId: recordedId, created: false };
      }
    }
    const sessionId = await createLeaderSession(workspaceId);
    return { sessionId, created: true };
  }

  async function ensureGlobalLocked() {
    assertSessions();
    assertWorkspaces();
    if (!homeDir) throw codedError('home-missing', '无法确定小助的全局工作目录');
    const list = await sessions();
    const allWorkspaces = await workspaces();

    let workspaceId = state.global.workspaceId;
    let workspace = workspaceId ? allWorkspaces.find((item) => item.id === workspaceId) : null;
    if (!workspace) {
      workspace = await resolveWorkspaceByPath(homeDir);
      if (!workspace) workspace = await createWorkspace(homeDir, currentTitle());
      workspaceId = workspace.id;
    }

    const { sessionId, created } = await reviveOrCreate(workspaceId, state.global.leaderSessionId, list);
    state.global = { leaderSessionId: sessionId, workspaceId };
    remember(sessionId, 'global', workspaceId);
    persist();
    const info = { role: 'global', workspaceId, sessionId, created, project: { id: workspaceId, title: currentTitle(), path: homeDir } };
    await announce(info);
    return info;
  }

  async function ensureProjectLocked(workspaceId) {
    assertSessions();
    assertWorkspaces();
    const allWorkspaces = await workspaces();
    const workspace = allWorkspaces.find((item) => item.id === workspaceId);
    if (!workspace) throw codedError('workspace-not-found', `项目不存在或已被移除：${workspaceId}`);
    if (homeDir && workspace.path && isSamePath(workspace.path, homeDir)) {
      return withLock('global', ensureGlobalLocked);
    }
    const list = await sessions();
    const recordedId = state.projects[workspaceId]?.leaderSessionId;
    const { sessionId, created } = await reviveOrCreate(workspaceId, recordedId, list);
    state.projects[workspaceId] = { leaderSessionId: sessionId };
    remember(sessionId, 'project', workspaceId);
    persist();
    const info = { role: 'project', workspaceId, sessionId, created, project: workspace };
    await announce(info);
    return info;
  }

  /** Host 侧范围归一化：全局「小助」工作区一律按全局处理。 */
  function normalizeScope(scope) {
    if (!scope || scope.kind !== 'project' || scope.workspaceId == null || scope.workspaceId === '') {
      return { kind: 'global' };
    }
    const workspaceId = String(scope.workspaceId);
    if (state.global.workspaceId && workspaceId === state.global.workspaceId) return { kind: 'global' };
    return { kind: 'project', workspaceId };
  }

  function ensure(scope) {
    const normalized = normalizeScope(scope);
    if (normalized.kind === 'global') return withLock('global', ensureGlobalLocked);
    return withLock(`project:${normalized.workspaceId}`, () => ensureProjectLocked(normalized.workspaceId));
  }

  function roleOf(sessionId) {
    if (!sessionId) return null;
    const id = String(sessionId);
    if (known.has(id)) return known.get(id);
    if (state.global.leaderSessionId === id) return { role: 'global', workspaceId: state.global.workspaceId };
    for (const [workspaceId, value] of Object.entries(state.projects)) {
      if (value.leaderSessionId === id) return { role: 'project', workspaceId };
    }
    return null;
  }

  function forget(sessionId) {
    const id = String(sessionId ?? '');
    if (!id) return;
    known.delete(id);
    let changed = false;
    if (state.global.leaderSessionId === id) {
      state.global.leaderSessionId = null;
      changed = true;
    }
    for (const [workspaceId, value] of Object.entries(state.projects)) {
      if (value.leaderSessionId === id) {
        delete state.projects[workspaceId];
        changed = true;
      }
    }
    if (changed) persist();
  }

  function leaderIds() {
    const ids = new Set(known.keys());
    if (state.global.leaderSessionId) ids.add(state.global.leaderSessionId);
    for (const value of Object.values(state.projects)) ids.add(value.leaderSessionId);
    return [...ids];
  }

  function snapshot() {
    return normalizeState(state);
  }

  return {
    title,
    getTitle: currentTitle,
    ensure,
    ensureGlobal: () => withLock('global', ensureGlobalLocked),
    ensureProject: (workspaceId) => withLock(`project:${workspaceId}`, () => ensureProjectLocked(String(workspaceId))),
    normalizeScope,
    roleOf,
    forget,
    leaderIds,
    snapshot,
    homeDir,
    getGlobalWorkspaceId: () => state.global.workspaceId,
    markLeader: remember,
    listWorkspaces: workspaces,
  };
}
