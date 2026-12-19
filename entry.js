import {
  ensureDataDirs,
  resolvePaths,
} from './host/paths.js';
import { SETTING_DEFAULTS, createJsonStore, createSettingsService } from './host/store.js';
import { createLeadersService } from './host/leaders.js';
import { createTaskManager } from './host/tasks.js';
import { LEADER_PROMPT_ID, buildLeaderPrompt } from './host/prompt.js';
import { memoryPaths } from './host/memory.js';
import {
  INTERACTIVE_TOOL_NAMES,
  createToolDefinitions,
  installAgentCapabilities,
} from './host/tools.js';
import { registerRoutes } from './host/routes.js';
import { messageOf } from './host/extract.js';

export const name = 'dsh-dev-assistant';
export const inject = ['sessionController', 'workspaceRegistry'];

export function apply(ctx) {
  const runtime = createRuntime(ctx);
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => runtime.dispose());
  }
  return () => runtime.dispose();
}

function serviceOf(ctx, key) {
  try {
    const value = ctx?.get?.(key);
    if (value) return value;
  } catch {
    /* ignore */
  }
  try {
    if (ctx?.[key]) return ctx[key];
  } catch {
    /* ignore */
  }
  try {
    if (ctx?.services?.[key]) return ctx.services[key];
  } catch {
    /* ignore */
  }
  return null;
}

function agentSessionId(agent) {
  return String(agent?.session?.id ?? agent?.sessionId ?? agent?.session?.sessionId ?? agent?.id ?? '');
}

/**
 * 0.3.0：小助（leader）默认使用 DSH 的「完全权限」预设。
 * 优先走 `permissionPresets.set(session, 'danger-full-access')`；部署目录里没有这个
 * 预设名（或 set 不可用 / 失败）时，按该预设定义的 sandbox + approval 两个旋钮写
 * `sandbox/mode` 与 `approval/policy` 事件。DSH 内置的 danger-full-access 定义是
 * `{ sandbox: 'danger-full-access', approval: 'never' }`；如果部署把它改了名或改了
 * 审批旋钮，优先从服务/目录里解析到的定义取值，而不是写死。
 */
const LEADER_DEFAULT_PERMISSION_PRESET = 'danger-full-access';
const SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const APPROVAL_POLICIES = new Set(['ask', 'never']);
const DSH_FULL_ACCESS_FALLBACK = Object.freeze({ sandbox: 'danger-full-access', approval: 'never' });

function permissionSpecOf(spec) {
  if (!spec || typeof spec !== 'object') return null;
  const sandbox = SANDBOX_MODES.has(spec.sandbox) ? spec.sandbox : null;
  const approval = APPROVAL_POLICIES.has(spec.approval) ? spec.approval : null;
  if (!sandbox || !approval) return null;
  return { sandbox, approval };
}

function presetNameOf(option) {
  if (typeof option === 'string') return option;
  if (!option || typeof option !== 'object') return '';
  return String(option.value ?? option.name ?? '');
}

function permissionCatalogOptions(permissionPresets) {
  try {
    const catalog = permissionPresets?.catalog?.();
    if (Array.isArray(catalog)) return catalog;
    if (Array.isArray(catalog?.options)) return catalog.options;
    if (Array.isArray(catalog?.defaultOptions)) return catalog.defaultOptions;
  } catch {
    /* 目录读不到时由调用方决定是否尝试 set */
  }
  return [];
}

function resolvePermissionSpec(permissionPresets, name) {
  if (!name || name === 'custom') return null;
  try {
    return permissionSpecOf(permissionPresets?.resolve?.(name));
  } catch {
    return null;
  }
}

/** 解析部署里 danger-full-access 的定义；解析不到时退回 DSH 内置定义。 */
function fullAccessPermissionSpec(permissionPresets) {
  const direct = resolvePermissionSpec(permissionPresets, LEADER_DEFAULT_PERMISSION_PRESET);
  if (direct) return direct;
  const options = permissionCatalogOptions(permissionPresets);
  for (const option of options) {
    const name = presetNameOf(option);
    const inline = permissionSpecOf(option);
    if (inline && (name === LEADER_DEFAULT_PERMISSION_PRESET || inline.sandbox === 'danger-full-access')) return inline;
  }
  // 部署可能把完全权限预设换了名字；用同一份定义，而不是退回只读。
  for (const option of options) {
    const spec = resolvePermissionSpec(permissionPresets, presetNameOf(option));
    if (spec?.sandbox === 'danger-full-access') return spec;
  }
  return { ...DSH_FULL_ACCESS_FALLBACK };
}

/** 兼容 (session, event) 与 ({sessionId, event}) 两种事件形状。 */
function normalizeSessionEventArgs(args) {
  if (!Array.isArray(args) || !args.length) return {};
  if (args.length >= 2 && args[0] && typeof args[0] === 'object' && args[1] && typeof args[1] === 'object') {
    const first = args[0];
    const second = args[1];
    const firstId = first.sessionId ?? first.id ?? first.session?.id;
    if (firstId && (second.type || second.kind)) return { sessionId: String(firstId), event: second, session: first };
  }
  return args[0] ?? {};
}

function normalizeRequestArgs(args) {
  if (!Array.isArray(args) || !args.length) return { payload: {}, next: null };
  const next = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : null;
  const objects = args.filter((item) => item && typeof item === 'object');
  const payload =
    objects.find((item) => item.requestId || item.request || item.sessionId || item.session) ?? objects[0] ?? {};
  let sessionId = payload.sessionId ?? payload.session?.sessionId ?? payload.session?.id ?? '';
  if (!sessionId) {
    for (const candidate of objects) {
      if (candidate === payload) continue;
      const id = candidate.sessionId ?? candidate.id ?? candidate.session?.id;
      if (id) {
        sessionId = String(id);
        break;
      }
    }
  }
  const normalized = sessionId && !(payload.sessionId || payload.session) ? { ...payload, sessionId: String(sessionId) } : payload;
  return { payload: normalized, next };
}

/**
 * 组装插件运行时。导出以便 node:test 用假服务直接构造。
 */
export function createRuntime(ctx, options = {}) {
  const logger = options.logger ?? ctx?.logger ?? console;
  const paths = options.paths ?? ensureDataDirs(resolvePaths(options.env ?? process.env));

  const leadersStore = createJsonStore({
    file: paths.leadersFile,
    defaults: { global: { leaderSessionId: null, workspaceId: null }, projects: {} },
    logger,
    label: 'leaders.json',
  });
  const tasksStore = createJsonStore({
    file: paths.tasksFile,
    defaults: { version: 1, tasks: [] },
    logger,
    label: 'tasks.json',
  });
  const settingsStore = createJsonStore({
    file: paths.settingsFile,
    defaults: { ...SETTING_DEFAULTS },
    logger,
    label: 'settings.json',
  });

  const sessionController = options.sessionController ?? serviceOf(ctx, 'sessionController');
  const workspaceRegistry = options.workspaceRegistry ?? serviceOf(ctx, 'workspaceRegistry');
  // Optional services are read through ctx.get; reading ctx.agents directly
  // throws in Cordis unless "agents" is in `inject`.
  const agentRegistry = options.agents ?? serviceOf(ctx, 'agents');
  const permissionPresets = options.permissionPresets ?? serviceOf(ctx, 'permissionPresets');
  const approval = options.approval ?? serviceOf(ctx, 'approval');
  const sandboxPolicy = options.sandboxPolicy ?? serviceOf(ctx, 'sandboxPolicy');
  const connection = options.connection ?? serviceOf(ctx, 'connection');

  const settings = createSettingsService({
    store: settingsStore,
    logger,
    permissionPresets,
    // 0.2.5：range 开关的旧设置兼容需要看 leaders.json（旧用户是否用过项目助理）
    getLeaders: () => leadersStore.read(),
  });
  const leaders = createLeadersService({
    store: leadersStore,
    workspaceRegistry,
    sessionController,
    logger,
    homeDir: paths.home,
    getTitle: () => settings.read().leaderName,
    // 新建/恢复 leader 后，如果 agent 已经在线，补一次安装（防止 agent/created 早于记录落盘）
    onLeader: (info) => {
      const agent = agentRegistry?.get?.(info.sessionId) ?? null;
      return agent ? installLeaderAgent(agent) : null;
    },
  });
  const tasks = createTaskManager({
    store: tasksStore,
    sessionController,
    agents: agentRegistry,
    permissionPresets,
    sandboxPolicy,
    approval,
    getSettings: () => settings.read(),
    logger,
    now: options.now,
    scheduler: options.scheduler,
    wakeWindowMs: options.wakeWindowMs,
  });

  // sessionId -> { agent, disposers }. Kept per leader session so a repeat
  // install for the *same* live agent can be skipped instead of tearing down
  // and re-registering the prompt/tools on every /snapshot poll.
  const installedAgents = new Map();
  // Leader sessions that already received their initial full-access policy in
  // this Host process. This is deliberately per session per process:
  // ensure/announce/snapshot must never overwrite a permission the user later
  // picked in DSH. A new Host process starts with a clean set and re-applies
  // the full-access default once.
  const initialPolicyApplied = new Set();
  // Serialize installs for the same session (agent/created and onLeader can
  // overlap), so two concurrent calls cannot both register capabilities.
  const installQueues = new Map();

  function warn(message) {
    try {
      logger?.warn?.(`[devassistant] ${message}`);
    } catch {
      /* ignore */
    }
  }

  /**
   * 回退路径：不经过 preset 名，直接把 danger-full-access 的 sandbox + approval
   * 两个旋钮写成 DSH 的持久事件（与 DSH 自己的 setSandboxMode / setApprovalPolicy
   * 同一写路径）。只写与当前生效值不同的旋钮，避免无意义事件。
   */
  async function applyLeaderFullAccessFallback(agent) {
    const session = agent?.session;
    const spec = fullAccessPermissionSpec(permissionPresets);
    const append = (type, data) => {
      if (typeof session?.append !== 'function') return false;
      try {
        session.append(type, data);
        return true;
      } catch (error) {
        warn(`写小助权限事件 ${type} 失败：${messageOf(error)}`);
        return false;
      }
    };

    let currentSandbox;
    try {
      currentSandbox = sandboxPolicy?.overrideOf?.(session);
    } catch {
      currentSandbox = undefined;
    }
    if (currentSandbox !== spec.sandbox) {
      if (!append('sandbox/mode', { mode: spec.sandbox })) {
        warn('无法设置小助完全权限沙箱：session.append 不可用，只能靠提示词约束');
      }
    }

    let currentApproval;
    try {
      if (typeof approval?.overrideOf === 'function') currentApproval = approval.overrideOf(session);
      else if (typeof approval?.effectivePolicy === 'function') currentApproval = approval.effectivePolicy(session);
    } catch {
      currentApproval = undefined;
    }
    if (currentApproval !== spec.approval) {
      if (!append('approval/policy', { policy: spec.approval })) {
        if (approval?.setPolicy) {
          try {
            await approval.setPolicy(agent, spec.approval);
          } catch (error) {
            warn(`设置小助完全权限审批策略失败：${messageOf(error)}`);
          }
        } else {
          warn('无法设置小助完全权限审批策略：session.append 与 approval.setPolicy 均不可用');
        }
      }
    }
  }

  function withInstallLock(sessionId, task) {
    const previous = installQueues.get(sessionId) ?? Promise.resolve();
    const next = previous.then(task, task);
    const settled = next.catch(() => {});
    installQueues.set(sessionId, settled);
    settled.then(() => {
      if (installQueues.get(sessionId) === settled) installQueues.delete(sessionId);
    });
    return next;
  }

  async function disposeAgent(sessionId) {
    const entry = installedAgents.get(sessionId);
    if (!entry) return;
    installedAgents.delete(sessionId);
    for (const disposer of entry.disposers ?? []) {
      try {
        // Cordis fiber disposal is asynchronous; await it so a resume never
        // overlaps a second prompt/tool registration with the old one.
        if (typeof disposer === 'function') await disposer();
      } catch {
        /* ignore */
      }
    }
  }

  /** True when this exact live agent already has our capabilities registered. */
  function isInstalledFor(sessionId, agent) {
    const entry = installedAgents.get(sessionId);
    return Boolean(entry && entry.agent === agent);
  }

  function installLeaderAgent(agent) {
    const sessionId = agentSessionId(agent);
    if (!sessionId) return Promise.resolve(false);
    return withInstallLock(sessionId, () => installLeaderAgentLocked(agent, sessionId));
  }

  async function installLeaderAgentLocked(agent, sessionId) {
    const role = leaders.roleOf(sessionId);
    if (!role) return false;

    // A repeat announce / snapshot poll / agent-created event for the agent we
    // already installed on must be a no-op. This is what stops the panel's
    // ~2.5s polling from disposing and re-installing (and re-locking) the
    // leader. A different agent object for the same session (e.g. after a
    // resume created a new agent scope) still gets its capabilities installed.
    if (isInstalledFor(sessionId, agent)) return true;

    await disposeAgent(sessionId);
    const disposers = [];
    const agentCtx = agent?.ctx ?? agent;

    let project = null;
    if (role.role === 'project') {
      const list = await leaders.listWorkspaces();
      project = list.find((workspace) => workspace.id === role.workspaceId) ?? { id: role.workspaceId, title: '项目', path: '' };
    }

    const homeFiles = {
      home: paths.home,
      userFile: paths.userFile,
      memoryFile: paths.memoryFile,
      projectFile: role.role === 'project' ? memoryPaths(paths, role.workspaceId).project : null,
    };
    const currentSettings = settings.read();
    const definitions = createToolDefinitions({
      role: { role: role.role, workspaceId: role.workspaceId, sessionId },
      paths,
      tasks,
      leaders,
      sessionController,
      agents: agentRegistry,
      permissionPresets,
      settingsService: settings,
      logger,
    });

    // systemPrompt and tools are agent-scoped services. Install inside an
    // inject scope and await it, so the prompt/tools are present before the
    // queued first message is admitted. 0.2.6: the prompt is built inside the
    // scope so it can reflect whether this agent actually has ask_user_question.
    try {
      const installed = await installAgentCapabilities(agentCtx, {
        agent,
        promptId: LEADER_PROMPT_ID,
        prompt: ({ questionToolAvailable } = {}) =>
          buildLeaderPrompt({
            role: role.role,
            project,
            homeFiles,
            settings: currentSettings,
            questionToolAvailable,
          }),
        definitions,
        interactiveNames: INTERACTIVE_TOOL_NAMES,
        logger,
      });
      if (installed) disposers.push(() => installed.dispose?.());
    } catch (error) {
      warn(`安装小助提示词与工具失败：${messageOf(error)}`);
    }

    // Make the leader default to DSH's full-access preset — but only the first
    // time this leader session is installed in this Host process. Later
    // ensure/announce/snapshot calls (and even a resumed agent for the same
    // session) must not overwrite the permission the user switched to in DSH.
    // Prefer `permissionPresets.set(session, 'danger-full-access')`; if the
    // deployment's catalog does not expose that name (or set fails), write the
    // two knob events from the same preset definition instead of forcing the
    // old read-only + approval-never pair.
    if (!initialPolicyApplied.has(sessionId)) {
      initialPolicyApplied.add(sessionId);
      let presetApplied = false;
      if (permissionPresets?.set && agent?.session) {
        const options = permissionCatalogOptions(permissionPresets);
        const available =
          options.length === 0 ||
          options.some((item) => presetNameOf(item) === LEADER_DEFAULT_PERMISSION_PRESET);
        if (available) {
          try {
            await permissionPresets.set(agent.session, LEADER_DEFAULT_PERMISSION_PRESET);
            presetApplied = true;
          } catch (error) {
            warn(`设置小助完全权限预设失败：${messageOf(error)}`);
          }
        }
      }
      if (!presetApplied) await applyLeaderFullAccessFallback(agent);
    }

    // Record only when the capability install actually succeeded; otherwise a
    // later event may retry it (the initial policy above still runs once).
    if (disposers.length > 0) installedAgents.set(sessionId, { agent, disposers });
    return true;
  }

  async function installKnownAgents() {
    try {
      const list = await agentRegistry?.list?.();
      if (!Array.isArray(list)) return 0;
      let count = 0;
      for (const agent of list) {
        if (await installLeaderAgent(agent)) count += 1;
      }
      return count;
    } catch (error) {
      warn(`补装在线小助会话失败：${messageOf(error)}`);
      return 0;
    }
  }

  const runtime = {
    paths,
    stores: { leaders: leadersStore, tasks: tasksStore, settings: settingsStore },
    settings,
    leaders,
    tasks,
    sessionController,
    workspaceRegistry,
    agents: agentRegistry,
    permissionPresets,
    approval,
    connection,
    services: { sessionController, workspaceRegistry, agents: agentRegistry, permissionPresets, approval, sandboxPolicy, connection },
    capabilities: {
      sessions: Boolean(sessionController?.create),
      workspaces: Boolean(workspaceRegistry?.list),
      permissions: Boolean(permissionPresets?.set),
      approval: Boolean(approval?.setPolicy),
      fetch: Boolean(connection?.fetch?.register),
    },
    installLeaderAgent,
    installKnownAgents,
    disposeAgent,
    async dispose() {
      tasks.dispose();
      await Promise.all([...installedAgents.keys()].map((sessionId) => disposeAgent(sessionId)));
    },
  };

  const subscribe = (event, handler) => {
    try {
      const disposer = ctx?.on?.(event, handler);
      return disposer;
    } catch (error) {
      warn(`订阅事件 ${event} 失败：${messageOf(error)}`);
      return () => {};
    }
  };

  const disposers = [];

  disposers.push(
    subscribe('agent/created', (payload) => {
      // The event payload is { agent, source, signal }.
      const agent = payload?.agent ?? payload;
      return installLeaderAgent(agent).catch((error) => warn(`安装小助能力失败：${messageOf(error)}`));
    }),
  );

  disposers.push(
    subscribe('session/event', (...args) => {
      const payload = normalizeSessionEventArgs(args);
      return tasks.handleSessionEvent(payload).catch((error) => warn(`处理会话事件失败：${messageOf(error)}`));
    }),
  );

  for (const event of ['approval/request', 'user-questions/request']) {
    disposers.push(
      subscribe(event, (...args) => {
        const { payload, next } = normalizeRequestArgs(args);
        return tasks.handlePendingRequest(payload, next, event).catch((error) => {
          warn(`处理 ${event} 失败：${messageOf(error)}`);
          return typeof next === 'function' ? next() : undefined;
        });
      }),
    );
  }

  const closeRoutes = registerRoutes(connection, runtime, logger);
  if (typeof closeRoutes === 'function') disposers.push(closeRoutes);

  const originalDispose = runtime.dispose;
  runtime.dispose = async () => {
    const pending = [];
    for (const disposer of disposers) {
      try {
        if (typeof disposer === 'function') pending.push(disposer());
      } catch {
        /* ignore */
      }
    }
    await Promise.allSettled(pending);
    await originalDispose();
  };

  // 冷启动：先给已在线的小助会话补装能力，再做任务索引对账。
  // 失败只记录，不阻断插件。
  Promise.resolve()
    .then(async () => {
      try {
        await installKnownAgents();
      } catch (error) {
        warn(`补装在线小助会话失败：${messageOf(error)}`);
      }
      try {
        await tasks.reconcile();
      } catch (error) {
        warn(`冷启动任务对账失败：${messageOf(error)}`);
      }
    })
    .catch((error) => warn(`冷启动恢复失败：${messageOf(error)}`));

  return runtime;
}
