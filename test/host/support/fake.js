import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../../entry.js';
import { resolvePaths, ensureDataDirs } from '../../../host/paths.js';
import { createJsonStore } from '../../../host/store.js';
import { createTaskManager } from '../../../host/tasks.js';

/** 假调度器：手动推进时间，便于验证唤醒合并窗口。 */
export function createFakeScheduler() {
  let now = 0;
  let seq = 0;
  let timers = [];
  return {
    setTimeout(fn, ms = 0) {
      const handle = { id: ++seq, at: now + ms, fn };
      timers.push(handle);
      return handle;
    },
    clearTimeout(handle) {
      timers = timers.filter((timer) => timer !== handle);
    },
    get pending() {
      return timers.length;
    },
    async advance(ms = 0) {
      now += ms;
      const due = timers.filter((timer) => timer.at <= now).sort((a, b) => a.at - b.at);
      timers = timers.filter((timer) => timer.at > now);
      for (const timer of due) timer.fn();
      await flush();
    },
  };
}

export async function flush(times = 3) {
  for (let i = 0; i < times; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

export function createTestPaths(prefix = 'devassistant-test-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return ensureDataDirs(resolvePaths({ DSH_HOME: root }, root));
}

export function createTestLogger() {
  const warnings = [];
  return {
    warnings,
    warn(message) {
      warnings.push(String(message));
    },
    info() {},
    error(message) {
      warnings.push(String(message));
    },
    debug() {},
  };
}

function createAgentCtx(record) {
  // Mirrors the real agent scope closely enough to catch shape mistakes:
  // tools.register(output contract), tools.guard, systemPrompt.section and
  // ctx.inject(...) returning a fiber with dispose().
  const makeServices = (disposers) => {
    const collect = (disposer) => {
      if (typeof disposer === 'function') disposers.push(disposer);
      return disposer;
    };
    return {
      systemPrompt: {
        section(section) {
          record.promptSections.push(section);
          return collect(() => {
            record.promptSections = record.promptSections.filter((item) => item !== section);
          });
        },
        getSectionOrder() {
          return 450;
        },
      },
      tools: {
        register(definition) {
          record.tools.push(definition);
          return collect(() => {
            record.tools = record.tools.filter((item) => item !== definition);
          });
        },
        guard(guard) {
          record.guards.push(guard);
          return collect(() => {
            record.guards = record.guards.filter((item) => item !== guard);
          });
        },
        restrict(arg) {
          record.restricted.push(arg);
          return () => {};
        },
        // 0.2.6：真实 tools.get(name, scope) 用来探测 preset 注册的提问工具。
        // 假实现按 record.availableTools 报告该 agent 实际可见的工具。
        get(name) {
          return record.availableTools?.has?.(name) ? { name } : undefined;
        },
        view() {
          return { visible: new Map([...(record.availableTools ?? [])].map((name) => [name, { name }])) };
        },
      },
    };
  };
  const ctx = {
    ...makeServices([]),
    inject(_deps, callback) {
      const disposers = [];
      callback(makeServices(disposers));
      const fiber = Promise.resolve();
      fiber.dispose = async () => {
        // Cordis fiber disposal is asynchronous; mirror that so duplicate
        // installations on resume are caught by the tests.
        await Promise.resolve();
        for (const dispose of disposers.splice(0)) {
          try {
            await dispose();
          } catch {
            /* ignore */
          }
        }
      };
      record.fibers.push(fiber);
      return fiber;
    },
  };
  return ctx;
}

/**
 * 内存假 DSH：sessionController / workspaceRegistry / agents / permissionPresets /
 * approval / connection.fetch.register + 事件总线。
 */
export function createFakeDsh({ workspaces = [], routePrefix = true } = {}) {
  const logger = createTestLogger();
  // 0.2.7：模拟 DSH 的权限事件折叠。默认目录保持 0.2.6 测试里的
  // default / read-only 两项；需要 danger-full-access / workspace-write 的
  // 继承测试可以调用 configurePermissionPresets()。
  const BUILTIN_PRESET_SPECS = {
    default: { sandbox: 'workspace-write', approval: 'ask', name: '默认' },
    'read-only': { sandbox: 'read-only', approval: 'never', name: '只读' },
    'workspace-write': { sandbox: 'workspace-write', approval: 'ask', name: 'workspace-write' },
    'danger-full-access': { sandbox: 'danger-full-access', approval: 'never', name: 'danger-full-access' },
  };
  let presetSpecs = new Map(
    Object.entries({
      default: BUILTIN_PRESET_SPECS.default,
      'read-only': BUILTIN_PRESET_SPECS['read-only'],
    }),
  );
  let presetOrder = ['default', 'read-only'];
  let defaultPreset = 'default';

  function permissionEventsOf(session) {
    let preset = null;
    let sandbox = null;
    let approval = null;
    for (const event of Array.isArray(session?.events) ? session.events : []) {
      if (event?.type === 'permission/preset' && typeof event.data?.preset === 'string') preset = event.data.preset;
      else if (event?.type === 'sandbox/mode' && typeof event.data?.mode === 'string') sandbox = event.data.mode;
      else if (event?.type === 'approval/policy' && typeof event.data?.policy === 'string') approval = event.data.policy;
    }
    return { preset, sandbox, approval };
  }

  const state = {
    workspaces: new Map(),
    sessions: new Map(),
    agents: new Map(),
    prompts: [],
    renames: [],
    cancels: [],
    followups: [],
    permissionSets: [],
    approvalPolicies: [],
    archives: [],
    counter: 0,
    failCreate: false,
    failPrompt: false,
    failFollowupSource: null,
    failResolveAgent: false,
    searchResults: [],
  };

  function nextId(prefix) {
    state.counter += 1;
    return `${prefix}_${state.counter}`;
  }

  for (const workspace of workspaces) {
    const id = workspace.id ?? nextId('ws');
    state.workspaces.set(id, { id, title: workspace.title ?? id, path: workspace.path ?? '' });
  }

  function ensureSession(sessionId) {
    const session = state.sessions.get(sessionId);
    if (!session) throw new Error(`session not found: ${sessionId}`);
    return session;
  }

  /** Give a fake Session the durable-event write path (`session.append`). */
  function withAppend(session) {
    if (typeof session.append !== 'function') {
      session.append = (type, data) => {
        const event = { seq: session.events.length + 1, type, data };
        session.events.push(event);
        return event;
      };
    }
    return session;
  }

  function agentOf(sessionId) {
    if (!state.agents.has(sessionId)) {
      const record = {
        promptSections: [],
        tools: [],
        restricted: [],
        guards: [],
        fibers: [],
        // 默认模拟 DSH 的 standard preset（挂载 tool-ask-user）；测试可清空来模拟 minimal。
        availableTools: new Set(['ask_user_question']),
      };
      const session = state.sessions.get(sessionId) ?? { id: sessionId };
      state.agents.set(sessionId, {
        id: sessionId,
        session,
        ctx: createAgentCtx(record),
        record,
        followup: async (message) => {
          if (state.failFollowupSource && message?.source?.kind === state.failFollowupSource) {
            throw new Error(`source not accepted: ${state.failFollowupSource}`);
          }
          state.followups.push({ sessionId, message });
        },
        steer: async (message) => {
          state.followups.push({ sessionId, message, steer: true });
        },
      });
    }
    return state.agents.get(sessionId);
  }

  const sessionController = {
    async create(input) {
      if (state.failCreate) throw new Error('create failed');
      const sessionId = nextId('sess');
      const workspaceId = input?.workspaceId ?? '';
      state.sessions.set(
        sessionId,
        withAppend({
          id: sessionId,
          title: '',
          workspaceId,
          cwd: state.workspaces.get(workspaceId)?.path ?? '',
          running: false,
          archived: false,
          events: [],
        }),
      );
      state.lastCreate = input;
      return { sessionId };
    },
    async prompt(input, signal) {
      if (state.failPrompt) throw new Error('prompt failed');
      if (!input || !Array.isArray(input.content)) throw new Error('prompt content must be an array');
      if (!signal || typeof signal.throwIfAborted !== 'function') throw new Error('prompt requires an AbortSignal');
      state.prompts.push({ ...input });
      const session = state.sessions.get(input?.sessionId);
      if (session) session.running = true;
      return { ok: true };
    },
    async rename(input) {
      state.renames.push({ ...input });
      const session = ensureSession(input.sessionId);
      session.title = input.title;
      return { ok: true };
    },
    async cancel(input) {
      state.cancels.push(input.sessionId);
      const session = state.sessions.get(input.sessionId);
      if (session) session.running = false;
      return { ok: true };
    },
    async list() {
      // Real shape: { items: SessionSummary[] }. Titles live in projections.values.
      return {
        items: [...state.sessions.values()].map((session) => ({
          sessionId: session.id,
          cwd: session.cwd,
          running: session.running,
          updatedAt: 0,
          projections: { values: { title: session.title } },
        })),
      };
    },
    async search({ query }, signal) {
      if (!signal || typeof signal.throwIfAborted !== 'function') throw new Error('search requires an AbortSignal');
      const items = (state.searchResults ?? []).map((item) => ({
        sessionId: item.sessionId ?? item.id,
        snippet: item.snippet ?? item.excerpt ?? '',
      }));
      return { items, hasMore: false };
    },
    async inspect(sessionId) {
      const session = ensureSession(sessionId);
      return { meta: { id: session.id }, inheritedEventCount: 0, events: session.events };
    },
    async resolveAgent(sessionId) {
      if (state.failResolveAgent) return { error: { code: 'session/not-found', message: 'agent unavailable' } };
      ensureSession(sessionId);
      return { agent: agentOf(sessionId) };
    },
  };

  const workspaceRegistry = {
    get archivedSessionIds() {
      return [...state.sessions.values()].filter((session) => session.archived).map((session) => session.id);
    },
    async list() {
      return [...state.workspaces.values()].map((workspace) => ({ ...workspace }));
    },
    async create(workspacePath, title) {
      const id = nextId('ws');
      const workspace = { id, title: title ?? id, path: workspacePath };
      state.workspaces.set(id, workspace);
      return { ...workspace };
    },
    async resolveByPath(workspacePath) {
      const found = [...state.workspaces.values()].find((workspace) => workspace.path === workspacePath);
      return found ? { ...found } : null;
    },
    async archiveSession(sessionId) {
      state.archives.push({ sessionId, archived: true });
      const session = state.sessions.get(sessionId);
      if (session) session.archived = true;
    },
    async unarchiveSession(sessionId) {
      state.archives.push({ sessionId, archived: false });
      const session = state.sessions.get(sessionId);
      if (session) session.archived = false;
    },
  };

  const agents = {
    get(sessionId) {
      return state.agents.get(sessionId) ?? null;
    },
    list() {
      return [...state.agents.values()];
    },
  };

  /** Replace the fake permission catalog/spec table (for danger-full-access etc.). */
  function configurePermissionPresets(presets = [], options = {}) {
    const next = new Map();
    const order = [];
    for (const item of presets) {
      const value = typeof item === 'string' ? item : item?.value ?? item?.name;
      if (!value) continue;
      const builtin = BUILTIN_PRESET_SPECS[value] ?? {};
      const base = typeof item === 'string' ? builtin : item;
      const sandbox = base.sandbox ?? builtin.sandbox;
      const approvalPolicy = base.approval ?? builtin.approval;
      if (!sandbox || !approvalPolicy) throw new Error(`fake preset ${value} needs sandbox and approval`);
      next.set(String(value), {
        sandbox,
        approval: approvalPolicy,
        name: base.name ?? builtin.name ?? String(value),
      });
      order.push(String(value));
    }
    presetSpecs = next;
    presetOrder = order;
    defaultPreset = options.defaultPreset ?? order[0] ?? null;
    return permissionPresets.catalog();
  }

  const permissionPresets = {
    set(session, name) {
      state.permissionSets.push({ session, name });
      const spec = presetSpecs.get(name);
      if (!spec) throw new Error(`unknown preset ${name}`);
      if (permissionPresets.current(session) !== name) session.append('permission/preset', { preset: name });
      session.append('sandbox/mode', { mode: spec.sandbox });
      session.append('approval/policy', { policy: spec.approval });
      return true;
    },
    catalog() {
      const options = presetOrder.map((name) => ({
        value: name,
        name: presetSpecs.get(name)?.name ?? name,
      }));
      return { options, defaultOptions: options, defaultPreset };
    },
    resolve(name) {
      const spec = presetSpecs.get(name);
      if (!spec) throw new Error(`unknown preset ${name}`);
      return { ...spec };
    },
    current(session) {
      const folded = permissionEventsOf(session);
      const sandbox = folded.sandbox ?? 'read-only';
      const approvalPolicy = folded.approval ?? 'ask';
      if (folded.preset) {
        const chosen = presetSpecs.get(folded.preset);
        if (chosen && chosen.sandbox === sandbox && chosen.approval === approvalPolicy) return folded.preset;
      }
      for (const [name, spec] of presetSpecs) {
        if (spec.sandbox === sandbox && spec.approval === approvalPolicy) return name;
      }
      return 'custom';
    },
    permissionState(session) {
      const folded = permissionEventsOf(session);
      return {
        preset: folded.preset,
        sandbox: folded.sandbox ?? 'read-only',
        approval: folded.approval ?? 'ask',
        seeded: false,
      };
    },
  };

  const approval = {
    async setPolicy(agent, policy) {
      state.approvalPolicies.push({ agent, policy });
      if (agent?.session?.append) agent.session.append('approval/policy', { policy });
      return true;
    },
    overrideOf(session) {
      const events = Array.isArray(session?.events) ? session.events : [];
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index];
        if (event?.type === 'approval/policy') return event.data?.policy;
      }
      return undefined;
    },
    effectivePolicy(session) {
      return approval.overrideOf(session) ?? 'ask';
    },
  };

  const sandboxPolicy = {
    overrideOf(session) {
      return permissionEventsOf(session).sandbox ?? undefined;
    },
    resolve(request = {}) {
      return {
        mode: sandboxPolicy.overrideOf(request.session) ?? 'read-only',
        workspaceRoot: request.session?.cwd ?? '',
        ...(request.session === undefined ? {} : { sessionId: request.session.id }),
      };
    },
  };

  const routes = new Map();
  const connection = {
    fetch: {
      register(spec) {
        if (!spec || typeof spec !== 'object' || typeof spec.fetch !== 'function') {
          throw new Error('register expects a ConnectionFetchRoute with a fetch handler');
        }
        routes.set(spec.path, spec.fetch);
        return () => routes.delete(spec.path);
      },
    },
  };

  const handlers = new Map();
  const ctx = {
    logger,
    get(name) {
      return {
        sessionController,
        workspaceRegistry,
        agents,
        permissionPresets,
        sandboxPolicy,
        approval,
        connection,
      }[name];
    },
    agents,
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
      return () => {
        handlers.set(event, handlers.get(event).filter((item) => item !== handler));
      };
    },
  };

  async function emit(event, ...args) {
    for (const handler of handlers.get(event) ?? []) await handler(...args);
    await flush();
  }

  async function emitApproval(payload) {
    let resolved = false;
    const next = async () => {
      resolved = true;
      return 'approved';
    };
    for (const handler of handlers.get('approval/request') ?? []) await handler(payload, next);
    await flush();
    return resolved;
  }

  async function emitSessionEvent(sessionId, event) {
    await emit('session/event', { sessionId, event });
  }

  function addSession({ id: requestedId, title = '', workspaceId = '', running = false, cwd } = {}) {
    const id = requestedId ?? nextId('sess');
    state.sessions.set(
      id,
      withAppend({
        id,
        title,
        workspaceId,
        cwd: cwd ?? state.workspaces.get(workspaceId)?.path ?? '',
        running,
        archived: false,
        events: [],
      }),
    );
    return id;
  }

  function pushEvent(sessionId, event) {
    const session = ensureSession(sessionId);
    session.events.push({ seq: session.events.length + 1, ...event });
  }

  function addWorkspace({ title = 'ws', path = '' } = {}) {
    const id = nextId('ws');
    state.workspaces.set(id, { id, title, path });
    return id;
  }

  /** Simulate DSH's permission write path (the three durable knob events). */
  function setPermission(sessionId, { preset, sandbox, approval: approvalPolicy } = {}) {
    const session = ensureSession(sessionId);
    const spec = preset ? presetSpecs.get(preset) ?? BUILTIN_PRESET_SPECS[preset] : null;
    if (preset) session.append('permission/preset', { preset });
    const mode = sandbox ?? spec?.sandbox;
    const policy = approvalPolicy ?? spec?.approval;
    if (mode) session.append('sandbox/mode', { mode });
    if (policy) session.append('approval/policy', { policy });
    return permissionOf(sessionId);
  }

  /** Read one fake Session's effective permission the way DSH does. */
  function permissionOf(sessionId) {
    const session = ensureSession(sessionId);
    const folded = permissionEventsOf(session);
    return {
      preset: permissionPresets.current(session),
      sandbox: sandboxPolicy.resolve({ session }).mode,
      approval: approval.effectivePolicy(session),
      events: folded,
    };
  }

  return {
    ctx,
    services: { sessionController, workspaceRegistry, agents, permissionPresets, sandboxPolicy, approval, connection },
    state,
    logger,
    routes,
    handlers,
    emit,
    emitApproval,
    emitSessionEvent,
    addSession,
    addWorkspace,
    pushEvent,
    setPermission,
    permissionOf,
    configurePermissionPresets,
    ensureAgent: agentOf,
    ensureSession,
    async callRoute(routePath, body) {
      const handler = routes.get(routePath);
      if (!handler) throw new Error(`route not registered: ${routePath}`);
      const request = new Request(`http://localhost${routePath}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
      const response = await handler(request);
      if (response && typeof response.json === 'function') {
        return { status: response.status, body: await response.json() };
      }
      return { status: response?.status ?? 200, body: JSON.parse(response?.body ?? '{}') };
    },
  };
}

/** 直接构造 TaskManager（不经路由），用于状态机测试。 */
export function createTaskHarness({ fake = createFakeDsh(), scheduler = createFakeScheduler(), settings = {}, wakeWindowMs = 1000, paths = null } = {}) {
  const testPaths = paths ?? createTestPaths('devassistant-tasks-');
  const store = createJsonStore({ file: testPaths.tasksFile, defaults: { version: 1, tasks: [] }, logger: fake.logger, label: 'tasks.json' });
  const current = {
    workerPermissionPreset: '',
    notifyLeaderOnTaskEnd: true,
    interceptWorkspaceClicks: true,
    ...settings,
  };
  const tasks = createTaskManager({
    store,
    sessionController: fake.services.sessionController,
    agents: fake.services.agents,
    permissionPresets: fake.services.permissionPresets,
    sandboxPolicy: fake.services.sandboxPolicy,
    approval: fake.services.approval,
    getSettings: () => current,
    logger: fake.logger,
    scheduler,
    wakeWindowMs,
    reconcileGraceMs: 0,
  });
  return { fake, paths: testPaths, store, tasks, settings: current, scheduler };
}

/** 构造完整 runtime（含路由与 agent/created 安装），用于集成测试。 */
export async function createRuntimeHarness({ workspaces = [], scheduler = createFakeScheduler(), settings = {}, wakeWindowMs = 1000 } = {}) {
  const fake = createFakeDsh({ workspaces });
  const paths = createTestPaths('devassistant-runtime-');
  if (Object.keys(settings).length) {
    const store = createJsonStore({ file: paths.settingsFile, defaults: {}, logger: fake.logger, label: 'settings.json' });
    store.write({ ...store.read(), ...settings });
  }
  const runtime = createRuntime(fake.ctx, {
    paths,
    logger: fake.logger,
    scheduler,
    wakeWindowMs,
    now: () => 1000,
  });
  await flush();
  return { fake, paths, runtime, scheduler };
}
