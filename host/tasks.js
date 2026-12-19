import {
  errorTextOf,
  eventType,
  eventText,
  eventsOf,
  extractDeliverables,
  extractLastAssistantText,
  extractLastTurnEnd,
  hashPrompt,
  messageOf,
  projectConversation,
  randomId,
  requestIdOf,
  sessionIdOf,
  truncate,
  truncateTitle,
  turnEndStatus,
} from './extract.js';
import { buildPendingNotice, buildTaskNotice } from './prompt.js';

export const TASK_STATUSES = ['running', 'needs_input', 'done', 'failed', 'cancelled'];
export const TERMINAL_STATUSES = new Set(['done', 'failed', 'cancelled']);
const ACTIVE_STATUSES = new Set(['running', 'needs_input']);

const SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const APPROVAL_POLICIES = new Set(['ask', 'never']);

/**
 * 0.2.7：DSH 0.2.1-rc.2 里一个会话的权限是日志里的三个「旋钮」事件：
 * `permission/preset`、`sandbox/mode`、`approval/policy`。这里只在离线
 * （leader 不在线）时按同样的折叠顺序读取事件；在线时优先用 DSH 服务本身
 * 的读取结果（见 readLeaderPermission）。
 */
function permissionStateFromEvents(events) {
  let preset = null;
  let sandbox = null;
  let approval = null;
  for (const event of Array.isArray(events) ? events : []) {
    const type = eventType(event);
    const data = event?.data ?? event?.payload ?? event;
    if (type === 'permission/preset' && typeof data?.preset === 'string') preset = data.preset;
    else if (type === 'sandbox/mode' && SANDBOX_MODES.has(data?.mode)) sandbox = data.mode;
    else if (type === 'approval/policy' && APPROVAL_POLICIES.has(data?.policy)) approval = data.policy;
  }
  return { preset, sandbox, approval };
}

function permissionSpecOf(spec) {
  if (!spec || typeof spec !== 'object') return null;
  const sandbox = SANDBOX_MODES.has(spec.sandbox) ? spec.sandbox : null;
  const approval = APPROVAL_POLICIES.has(spec.approval) ? spec.approval : null;
  if (!sandbox && !approval) return null;
  return { sandbox, approval };
}

/** Read a configured preset's sandbox + approval bundle via the public `resolve()` API. */
function resolvePresetSpec(permissionPresets, name) {
  if (!name || name === 'custom') return null;
  try {
    return permissionSpecOf(permissionPresets?.resolve?.(name));
  } catch {
    return null;
  }
}

/** Find the first configured preset matching an effective sandbox + approval pair. */
function matchingPresetName(permissionPresets, sandbox, approval) {
  if (!sandbox && !approval) return null;
  try {
    const catalog = permissionPresets?.catalog?.();
    const options = Array.isArray(catalog)
      ? catalog
      : Array.isArray(catalog?.options)
        ? catalog.options
        : [];
    for (const option of options) {
      const name = typeof option === 'string' ? option : option?.value ?? option?.name;
      if (!name || name === 'custom') continue;
      const spec = resolvePresetSpec(permissionPresets, name);
      if (!spec) continue;
      if ((!sandbox || spec.sandbox === sandbox) && (!approval || spec.approval === approval)) return String(name);
    }
  } catch {
    /* ignore */
  }
  return null;
}

/**
 * Derive the apply-able permission from already-read knob values.
 *
 * A named preset is only kept when the observed `sandbox/mode` and
 * `approval/policy` actually agree with that preset. DSH writes
 * `permission/preset` as a hint and then appends the two knob events; when the
 * user changes one knob (or a preset's definition differs from the event
 * log), the effective permission is `custom` even though the last preset
 * event still names the old preset. Trusting that name would hand the worker
 * a different permission than the leader really has (e.g. leader is
 * danger-full-access + approval never but the preset resolves to approval
 * ask). Such mismatches, and the literal `custom`, fall back to writing the
 * two knobs.
 */
function permissionTargetOf(permissionPresets, state) {
  const explicitCustom = state.preset === 'custom';
  let preset = state.preset && !explicitCustom ? state.preset : null;
  let sandbox = state.sandbox ?? null;
  let approval = state.approval ?? null;
  const spec = resolvePresetSpec(permissionPresets, preset);
  if (!sandbox) sandbox = spec?.sandbox ?? null;
  if (!approval) approval = spec?.approval ?? null;

  let mismatch = false;
  if (preset) {
    if (spec) {
      mismatch =
        (Boolean(state.sandbox) && state.sandbox !== spec.sandbox) ||
        (Boolean(state.approval) && state.approval !== spec.approval);
    } else if (state.sandbox || state.approval) {
      // The preset name cannot be resolved, but the leader does have concrete
      // knob values. Those observed values win over an unverifiable name.
      mismatch = true;
    }
  }
  if (mismatch) preset = null;

  // Only infer a preset from a plain `{sandbox, approval}` read (no preset
  // hint at all). A declared-but-mismatched combination stays custom.
  if (!preset && !explicitCustom && state.preset == null && sandbox && approval) {
    preset = matchingPresetName(permissionPresets, sandbox, approval);
  }
  return { preset, sandbox, approval };
}

/**
 * 展示给用户的「任务理解」精简内容：
 * 1) 优先用 leader 在 task_create 里给的 understanding（真正理解后的 2-3 句）；
 * 2) 没给时从实际投喂的 prompt 里提取 目标 / 验收标准，避免展示整段提示词；
 * 3) 再退回首行或空串（客户端会退回任务标题）。不编造用户没说过的话。
 */
function deriveUnderstanding(draft) {
  const provided = String(draft?.understanding ?? '').replace(/\s+/g, ' ').trim();
  if (provided) return truncate(provided, 400);
  const prompt = String(draft?.prompt ?? '');
  const field = (pattern) => {
    const match = prompt.match(pattern);
    return match ? match[1].replace(/\s+/g, ' ').trim() : '';
  };
  const goal = field(/(?:^|\n)\s*目标\s*[:：]\s*([^\n]+)/);
  const acceptance = field(/(?:^|\n)\s*验收标准\s*[:：]\s*([^\n]+)/);
  const parts = [];
  if (goal) parts.push(goal);
  if (acceptance) parts.push(`验收：${acceptance}`);
  if (parts.length) return truncate(parts.join('；'), 400);
  const first = prompt.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? '';
  return truncate(first.replace(/^[^:：]{1,20}[:：]\s*/, '').replace(/\s+/g, ' '), 400);
}

function defaultScheduler() {
  return {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle),
  };
}

/**
 * `sessionController.resolveAgent()` returns `{ agent } | { error }`.
 * Older fakes returned the Agent itself; accept both and surface the error.
 */
function unwrapResolvedAgent(result) {
  if (!result) return null;
  if (result.agent !== undefined) return result.agent;
  if (result.error) {
    const error = result.error;
    throw error instanceof Error ? error : new Error(error.message ?? String(error));
  }
  return result;
}

function sessionListOf(result) {
  if (Array.isArray(result)) return result;
  if (Array.isArray(result?.items)) return result.items;
  return [];
}

function sanitizeTask(raw) {
  if (!raw || typeof raw !== 'object' || !raw.id || !raw.workerSessionId) return null;
  const pendingKinds = raw.pendingRequestKinds && typeof raw.pendingRequestKinds === 'object' ? raw.pendingRequestKinds : {};
  return {
    id: String(raw.id),
    leaderSessionId: String(raw.leaderSessionId ?? ''),
    scope: raw.scope === 'project' ? 'project' : 'global',
    workspaceId: String(raw.workspaceId ?? ''),
    projectPath: String(raw.projectPath ?? ''),
    title: String(raw.title ?? ''),
    understanding: String(raw.understanding ?? ''),
    promptHash: String(raw.promptHash ?? ''),
    originSeq: Number(raw.originSeq) || 0,
    workerSessionId: String(raw.workerSessionId),
    status: TASK_STATUSES.includes(raw.status) ? raw.status : 'running',
    createdAt: Number(raw.createdAt) || 0,
    updatedAt: Number(raw.updatedAt) || 0,
    finishedAt: Number(raw.finishedAt) || 0,
    pendingRequests: Number(raw.pendingRequests) || 0,
    pendingRequestIds: Array.isArray(raw.pendingRequestIds) ? raw.pendingRequestIds.map(String) : [],
    // 0.3.0：请求 id → 类型（approval / user_question），让任务卡能说清「等什么」。
    pendingRequestKinds: Object.fromEntries(
      Object.entries(pendingKinds)
        .filter(([id, kind]) => id && (kind === 'approval' || kind === 'user_question'))
        .map(([id, kind]) => [String(id), kind]),
    ),
    pendingReport: raw.pendingReport === true,
    reportedSeq: Number(raw.reportedSeq) || 0,
    userUnread: raw.userUnread === true,
    // 0.3.0：用户手动隐藏的任务（只影响任务板默认视图，数据保留）。
    hidden: raw.hidden === true,
    // 0.3.0：返工次数与重新派活指向的新任务 id（持久化，重启后仍可追溯）。
    reworkCount: Number(raw.reworkCount) || 0,
    redispatchTo: typeof raw.redispatchTo === 'string' && raw.redispatchTo ? raw.redispatchTo : null,
    lastSummary: String(raw.lastSummary ?? ''),
    deliverables: Array.isArray(raw.deliverables)
      ? raw.deliverables
          .filter((item) => item && typeof item.path === 'string' && item.path)
          .map((item) => ({ path: item.path, description: String(item.description ?? '') }))
      : [],
    error: typeof raw.error === 'string' ? raw.error : null,
  };
}

function loadState(store, logger) {
  const raw = store.read();
  const tasks = Array.isArray(raw?.tasks) ? raw.tasks.map(sanitizeTask).filter(Boolean) : [];
  if (raw?.tasks && !Array.isArray(raw.tasks)) {
    try {
      logger?.warn?.('[devassistant] tasks.json 结构异常，已按空索引重建');
    } catch {
      /* ignore */
    }
  }
  return { version: 1, tasks };
}

function matchScope(task, scope) {
  if (!scope || scope.kind !== 'project') return true;
  return task.workspaceId === scope.workspaceId;
}

/**
 * 任务索引 + 状态机 + 唤醒汇总。
 * 会话日志是事实来源；这里只存索引，每次读取做轻量对账。
 */
export function createTaskManager({
  store,
  sessionController,
  agents = null,
  permissionPresets = null,
  sandboxPolicy = null,
  approval = null,
  getSettings = () => ({ workerPermissionPreset: '', notifyLeaderOnTaskEnd: true }),
  logger = console,
  now = () => Date.now(),
  scheduler = defaultScheduler(),
  wakeWindowMs = 1500,
  maxDeliverables = 20,
  maxSummary = 600,
  reconcileGraceMs = 30000,
}) {
  const state = loadState(store, logger);
  const wakeQueue = new Map(); // leaderSessionId -> { ids:Set, timer }
  let chain = Promise.resolve();

  const warn = (message) => {
    try {
      logger?.warn?.(`[devassistant] ${message}`);
    } catch {
      /* ignore */
    }
  };

  function persist() {
    try {
      store.write(state);
    } catch (error) {
      warn(`保存 tasks.json 失败：${messageOf(error)}`);
    }
  }

  function enqueue(operation) {
    chain = chain.then(operation, operation);
    return chain;
  }

  function all() {
    return state.tasks;
  }

  function get(taskId) {
    if (!taskId) return null;
    return state.tasks.find((task) => task.id === taskId) ?? null;
  }

  function findByWorker(sessionId) {
    if (!sessionId) return null;
    return state.tasks.find((task) => task.workerSessionId === sessionId) ?? null;
  }

  function touch(task) {
    task.updatedAt = now();
  }

  function toPublic(task) {
    // 0.3.0：把待处理请求的类型暴露给界面，任务卡能说清「在等审批」还是「在等你回答」。
    const pendingKinds = Object.values(task.pendingRequestKinds ?? {});
    const pendingRequestType = pendingKinds.includes('user_question')
      ? 'user_question'
      : pendingKinds.includes('approval')
        ? 'approval'
        : null;
    return {
      id: task.id,
      leaderSessionId: task.leaderSessionId,
      scope: task.scope,
      workspaceId: task.workspaceId,
      projectPath: task.projectPath,
      title: task.title,
      understanding: task.understanding,
      originSeq: task.originSeq ?? 0,
      workerSessionId: task.workerSessionId,
      status: task.status,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      finishedAt: task.finishedAt,
      pendingRequests: task.pendingRequests,
      pendingRequestType,
      userUnread: task.userUnread,
      hidden: task.hidden === true,
      reworkCount: task.reworkCount ?? 0,
      redispatchTo: task.redispatchTo ?? null,
      lastSummary: task.lastSummary,
      deliverables: task.deliverables.slice(0, maxDeliverables),
      error: task.error,
    };
  }

  async function promptSession(sessionId, text, mode = 'queue') {
    // SessionController.prompt requires content blocks and an AbortSignal.
    return sessionController.prompt(
      {
        requestId: randomId('devassistant-req-'),
        sessionId,
        mode,
        content: [{ type: 'text', text }],
      },
      new AbortController().signal,
    );
  }

  async function resolveTargetSession(sessionId, warnings, label = '执行会话') {
    let agent = null;
    try {
      agent = agents?.get?.(sessionId) ?? null;
    } catch {
      agent = null;
    }
    if (!agent && sessionController?.resolveAgent) {
      try {
        agent = unwrapResolvedAgent(await sessionController.resolveAgent(sessionId));
      } catch (error) {
        warnings.push(`解析${label}失败：${messageOf(error)}`);
      }
    }
    return agent?.session ?? null;
  }

  async function setPermissionPreset(sessionId, preset, warnings) {
    if (!preset) return;
    if (!permissionPresets?.set) {
      warnings.push(`当前 DSH 版本缺少 permissionPresets，未设置权限预设 ${preset}`);
      return;
    }
    const session = await resolveTargetSession(sessionId, warnings);
    if (!session) {
      warnings.push(`执行会话尚未就绪，未设置权限预设 ${preset}`);
      return;
    }
    try {
      await permissionPresets.set(session, preset);
    } catch (error) {
      warnings.push(`设置执行会话权限预设失败：${messageOf(error)}`);
    }
  }

  /**
   * 0.2.7：读取小助（leader）会话当前生效的权限。
   *
   * DSH 0.2.1-rc.2 的权威读取是 `permissionPresets.current(session)`（返回预设名，
   * 不匹配任何预设时为 `custom`）与 `sandboxPolicy.resolve({session}).mode` /
   * `approval.effectivePolicy(session)`（两个旋钮的有效值）。leader 在线时直接用
   * 这些服务；不在线时先 `sessionController.inspect` 读事件日志（不唤醒 agent）；
   * inspect 成功但没有权限事件就视为读不到（不再 resolveAgent，避免唤醒 leader），
   * 只有 inspect 不可用/失败才尝试 `resolveAgent`。都读不到就返回 ok:false，
   * 由调用方回退并告警。
   */
  async function readLeaderPermission(leaderSessionId) {
    if (!leaderSessionId) return { ok: false, reason: '缺少小助会话 id' };
    let session = null;
    let source = '';
    let readError = '';
    try {
      session = agents?.get?.(leaderSessionId)?.session ?? null;
    } catch {
      session = null;
    }
    if (session) source = 'live';

    let inspected = false;
    if (!session && sessionController?.inspect) {
      try {
        const read = await sessionController.inspect(leaderSessionId);
        inspected = true;
        const state = permissionStateFromEvents(eventsOf(read));
        if (state.preset || state.sandbox || state.approval) {
          return { ok: true, source: 'inspect', ...permissionTargetOf(permissionPresets, state) };
        }
      } catch (error) {
        readError = messageOf(error);
      }
    }

    // Do not resolve (resume/wake) the leader just to read its permission when
    // inspect already succeeded; a session without permission facts stays
    // "unknown" and the caller falls back with a warning.
    if (!session && !inspected && sessionController?.resolveAgent) {
      try {
        const agent = unwrapResolvedAgent(await sessionController.resolveAgent(leaderSessionId));
        session = agent?.session ?? null;
        if (session) source = 'resolved';
      } catch (error) {
        readError = readError || messageOf(error);
      }
    }

    if (!session) {
      return {
        ok: false,
        reason: readError
          ? `无法读取小助会话 ${leaderSessionId} 的当前权限（${readError}）`
          : `无法读取小助会话 ${leaderSessionId} 的当前权限`,
      };
    }

    let preset = null;
    try {
      preset = permissionPresets?.current?.(session) ?? null;
    } catch {
      preset = null;
    }
    let sandbox = null;
    try {
      const resolved = sandboxPolicy?.resolve?.({ session });
      sandbox = (typeof resolved === 'string' ? resolved : resolved?.mode) ?? null;
    } catch {
      sandbox = null;
    }
    if (!sandbox) {
      try {
        sandbox = sandboxPolicy?.overrideOf?.(session) ?? sandboxPolicy?.defaultMode ?? null;
      } catch {
        sandbox = null;
      }
    }
    let approvalPolicy = null;
    try {
      if (typeof approval?.effectivePolicy === 'function') approvalPolicy = approval.effectivePolicy(session);
      else if (typeof approval?.overrideOf === 'function') approvalPolicy = approval.overrideOf(session);
    } catch {
      approvalPolicy = null;
    }
    if (!approvalPolicy) {
      try {
        approvalPolicy = approval?.config?.policy ?? null;
      } catch {
        approvalPolicy = null;
      }
    }
    if (!sandbox || !approvalPolicy) {
      try {
        const state = permissionPresets?.permissionState?.(session);
        if (!sandbox) sandbox = state?.sandbox ?? null;
        if (!approvalPolicy) approvalPolicy = state?.approval ?? null;
      } catch {
        /* the documented service reads above are the primary source */
      }
    }

    const target = permissionTargetOf(permissionPresets, { preset, sandbox, approval: approvalPolicy });
    if (!target.preset && !target.sandbox && !target.approval) {
      return { ok: false, reason: `小助会话 ${leaderSessionId} 没有可读取的权限信息` };
    }
    return { ok: true, source, ...target };
  }

  /** 0.2.7：把一个已读取的权限目标写到新建的执行会话上。 */
  async function applyInheritedPermission(sessionId, target, warnings) {
    const session = await resolveTargetSession(sessionId, warnings);
    if (!session) {
      warnings.push('执行会话尚未就绪，未继承小助当前权限');
      return;
    }
    // Never send the pseudo-name `custom` to permissionPresets.set: it is not a
    // configured preset. A custom combination is written through the two knob
    // events below. If switching a real preset fails, fall through to those
    // events as well instead of leaving the worker at the DSH default.
    if (target.preset && target.preset !== 'custom' && permissionPresets?.set) {
      try {
        await permissionPresets.set(session, target.preset);
        return;
      } catch (error) {
        warnings.push(`继承小助权限预设 ${target.preset} 失败：${messageOf(error)}`);
      }
    }
    if (!target.sandbox && !target.approval) {
      warnings.push('没有可应用的小助权限信息（沙箱/审批），执行会话沿用 DSH 默认');
      return;
    }
    if (typeof session?.append !== 'function') {
      warnings.push('执行会话 session.append 不可用，未能继承小助当前权限');
      return;
    }
    try {
      // Same durable write path DSH's own setSandboxMode / setApprovalPolicy use.
      if (target.sandbox) session.append('sandbox/mode', { mode: target.sandbox });
      if (target.approval) session.append('approval/policy', { policy: target.approval });
    } catch (error) {
      warnings.push(`继承小助当前权限失败：${messageOf(error)}`);
    }
  }

  /** 创建 1..N 个任务：建会话 → 改名 → 投喂 → 记索引。逐项返回结果。 */
  async function createTasks({ leaderSessionId, scope, workspaceId, projectPath = '', drafts, permissionPreset = '', originSeq = 0 }) {
    const results = [];
    // 0.2.7：显式预设优先；为空（默认）时读取 leader 当前权限，供本次创建的
    // 所有执行会话继承。读取失败只告警、回退 DSH 默认，不阻断任务创建。
    let inherited = null;
    if (!permissionPreset) {
      try {
        inherited = await readLeaderPermission(leaderSessionId);
      } catch (error) {
        inherited = { ok: false, reason: `读取小助当前权限失败：${messageOf(error)}` };
      }
      if (!inherited?.ok) warn(`未读取到小助当前权限，执行会话沿用 DSH 默认：${inherited?.reason ?? '未知原因'}`);
    }
    for (const draft of drafts) {
      const task = {
        id: randomId('devassistant_'),
        leaderSessionId: String(leaderSessionId ?? ''),
        scope: scope === 'project' ? 'project' : 'global',
        workspaceId: String(workspaceId ?? ''),
        projectPath: String(projectPath ?? ''),
        title: truncateTitle(draft.title),
        understanding: deriveUnderstanding(draft),
        promptHash: hashPrompt(draft.prompt),
        originSeq: Number(originSeq) || 0,
        workerSessionId: '',
        status: 'running',
        createdAt: now(),
        updatedAt: now(),
        finishedAt: 0,
        pendingRequests: 0,
        pendingRequestIds: [],
        pendingRequestKinds: {},
        pendingReport: true,
        reportedSeq: 0,
        userUnread: false,
        hidden: false,
        reworkCount: 0,
        redispatchTo: null,
        lastSummary: '',
        deliverables: [],
        error: null,
      };
      const warnings = [];
      try {
        const created = await sessionController.create({ workspaceId });
        const sessionId = created?.sessionId ?? created?.id;
        if (!sessionId) throw new Error('sessionController.create 未返回 sessionId');
        task.workerSessionId = String(sessionId);
        // Register the index before prompting: a fast first turn can fire
        // session/event before prompt() resolves, and those events must find
        // the task by workerSessionId.
        state.tasks.push(task);
        persist();
        try {
          await sessionController.rename({ sessionId: task.workerSessionId, title: task.title });
        } catch (error) {
          warnings.push(`重命名执行会话失败：${messageOf(error)}`);
        }
        if (permissionPreset) {
          await setPermissionPreset(task.workerSessionId, permissionPreset, warnings);
        } else if (inherited?.ok) {
          await applyInheritedPermission(task.workerSessionId, inherited, warnings);
        } else {
          warnings.push(
            `未读取到小助当前权限（${inherited?.reason ?? '未知原因'}），执行会话沿用 DSH 默认权限`,
          );
        }
        await promptSession(task.workerSessionId, draft.prompt, 'queue');
        results.push({
          ok: true,
          taskId: task.id,
          sessionId: task.workerSessionId,
          title: task.title,
          understanding: task.understanding,
          warnings,
        });
      } catch (error) {
        task.status = 'failed';
        task.error = messageOf(error);
        task.finishedAt = now();
        task.pendingReport = false;
        task.userUnread = true;
        // The task was already indexed after its Session was created. Only a
        // Session-creation failure leaves no record to persist.
        if (task.workerSessionId) persist();
        results.push({
          ok: false,
          taskId: task.workerSessionId ? task.id : null,
          sessionId: task.workerSessionId || null,
          title: task.title,
          error: task.error,
          warnings,
        });
      }
    }
    return results;
  }

  function mergeDeliverables(task, items) {
    if (!Array.isArray(items) || !items.length) return false;
    const seen = new Set(task.deliverables.map((item) => item.path));
    let changed = false;
    for (const item of items) {
      if (!item?.path || seen.has(item.path)) continue;
      seen.add(item.path);
      task.deliverables.push({ path: item.path, description: String(item.description ?? '') });
      if (task.deliverables.length >= maxDeliverables) break;
      changed = true;
    }
    return changed;
  }

  async function readSessionInfo(sessionId) {
    try {
      const inspected = await sessionController.inspect(sessionId);
      const events = eventsOf(inspected);
      return {
        summary: truncate(extractLastAssistantText(events), maxSummary),
        deliverables: extractDeliverables(events, maxDeliverables),
        lastTurnEnd: extractLastTurnEnd(events),
        conversation: projectConversation(events, 40),
        events,
      };
    } catch (error) {
      warn(`读取会话 ${sessionId} 失败：${messageOf(error)}`);
      return { summary: '', deliverables: [], lastTurnEnd: null, conversation: [], events: [], failed: true };
    }
  }

  async function resolveLeaderAgent(leaderSessionId) {
    try {
      const online = agents?.get?.(leaderSessionId);
      if (online) return online;
    } catch (error) {
      warn(`获取小助会话失败：${messageOf(error)}`);
    }
    if (sessionController?.resolveAgent) {
      try {
        return unwrapResolvedAgent(await sessionController.resolveAgent(leaderSessionId));
      } catch (error) {
        warn(`唤醒小助失败：${messageOf(error)}`);
        return null;
      }
    }
    return null;
  }

  async function sendNotice(leaderSessionId, tasksToReport) {
    const summary = buildTaskNotice(tasksToReport);
    const message = {
      id: randomId('devassistant-notice-'),
      role: 'user',
      content: [{ type: 'text', text: summary }],
      source: { kind: 'devassistant-task', form: 'notice', summary },
    };
    const agent = await resolveLeaderAgent(leaderSessionId);
    if (!agent || typeof agent.followup !== 'function') {
      warn('小助会话不在线，保留待汇报');
      return false;
    }
    try {
      await agent.followup(message);
      return true;
    } catch (error) {
      warn(`以 devassistant-task 来源唤醒失败，退回 runtime-context：${messageOf(error)}`);
    }
    try {
      await agent.followup({ ...message, source: { kind: 'runtime-context', form: 'notice', summary } });
      return true;
    } catch (error) {
      warn(`唤醒小助失败，保留待汇报：${messageOf(error)}`);
      return false;
    }
  }

  async function flushLeader(leaderSessionId) {
    const entry = wakeQueue.get(leaderSessionId);
    if (!entry) return;
    if (entry.timer) {
      try {
        scheduler.clearTimeout(entry.timer);
      } catch {
        /* ignore */
      }
    }
    wakeQueue.delete(leaderSessionId);
    const tasksToReport = [...entry.ids].map((id) => get(id)).filter((task) => task && task.pendingReport && TERMINAL_STATUSES.has(task.status));
    if (!tasksToReport.length) return;

    const settings = getSettings() ?? {};
    if (settings.notifyLeaderOnTaskEnd === false) {
      for (const task of tasksToReport) task.pendingReport = false;
      persist();
      return;
    }

    const sent = await sendNotice(leaderSessionId, tasksToReport);
    if (!sent) return;
    for (const task of tasksToReport) {
      task.pendingReport = false;
      task.reportedSeq = (task.reportedSeq ?? 0) + 1;
      task.updatedAt = now();
    }
    persist();
  }

  function queueWake(task) {
    const settings = getSettings() ?? {};
    if (settings.notifyLeaderOnTaskEnd === false) {
      task.pendingReport = false;
      return;
    }
    if (!task.leaderSessionId) {
      task.pendingReport = false;
      return;
    }
    let entry = wakeQueue.get(task.leaderSessionId);
    if (!entry) {
      entry = { ids: new Set(), timer: null };
      wakeQueue.set(task.leaderSessionId, entry);
    }
    entry.ids.add(task.id);
    if (!entry.timer) {
      entry.timer = scheduler.setTimeout(() => {
        void flushLeader(task.leaderSessionId);
      }, wakeWindowMs);
    }
  }

  async function onTurnEnd(task, event) {
    const reason = event?.reason ?? event?.data?.reason ?? event?.payload?.reason;
    const status = turnEndStatus(reason);
    task.status = status;
    task.finishedAt = now();
    task.pendingRequests = 0;
    task.pendingRequestIds = [];
    task.pendingRequestKinds = {};
    touch(task);
    task.error = status === 'failed' ? errorTextOf(event) || `回合结束原因：${String(reason ?? 'error')}` : null;

    const info = await readSessionInfo(task.workerSessionId);
    if (info.summary) task.lastSummary = info.summary;
    mergeDeliverables(task, info.deliverables);
    task.userUnread = true;
    if (task.pendingReport) queueWake(task);
    persist();
  }

  async function handleSessionEventInternal(payload) {
    const sessionId = sessionIdOf(payload);
    if (!sessionId) return;
    const event = payload?.event ?? payload?.data ?? payload;
    const type = eventType(event);
    if (!type) return;
    const task = findByWorker(sessionId);
    if (!task) return;

    if (type === 'turn/start') {
      // 0.3.0：用户主动取消（或已结束）的任务不会被后续迟到的 turn 事件改回运行中；
      // 只有 followupTask / reworkTask 这类明确的「重新激活」动作才会把终态置回 running。
      return;
    }

    if (type === 'turn/end') {
      await onTurnEnd(task, event);
      return;
    }

    if (type === 'assistant/message' || type === 'assistant/text') {
      const text = eventText(event);
      if (text) {
        task.lastSummary = truncate(text, maxSummary);
        touch(task);
        persist();
      }
      return;
    }

    if (type === 'deliverables/presented' || type === 'deliverable/presented') {
      if (mergeDeliverables(task, extractDeliverables([event], maxDeliverables))) {
        touch(task);
        persist();
      }
    }
  }

  function handleSessionEvent(payload) {
    return enqueue(() => handleSessionEventInternal(payload));
  }

  /** 审批/提问瀑布事件：只观察计数并原样返回 next()，不改变审批结果。 */
  async function handlePendingRequest(payload, next, eventName = '') {
    const sessionId = sessionIdOf(payload);
    const task = findByWorker(sessionId);
    const requestId = requestIdOf(payload) || randomId('devassistant-pending-');
    const requestKind = pendingRequestKindOf(payload, eventName);
    let counted = false;
    if (task && !task.pendingRequestIds.includes(requestId)) {
      const wasNeedsInput = task.status === 'needs_input';
      task.pendingRequestIds.push(requestId);
      task.pendingRequestKinds = { ...(task.pendingRequestKinds ?? {}), [requestId]: requestKind };
      task.pendingRequests = (task.pendingRequests ?? 0) + 1;
      task.status = 'needs_input';
      task.userUnread = true;
      touch(task);
      // 0.3.0：首次进入「等你处理」时发一条低优先级提示给 leader（不改 pendingReport，
      // 不触发重新派活；leader 不在线时不 resolveAgent，保持「needs_input 不会自动唤醒 leader」）。
      if (!wasNeedsInput && !task.hidden) {
        const noticeTask = toPublic(task);
        void Promise.resolve()
          .then(() => notifyLeaderOnNeedsInput(noticeTask))
          .catch((error) => warn(`发送待处理通知失败：${messageOf(error)}`));
      }
      persist();
      counted = true;
    }
    try {
      return typeof next === 'function' ? await next() : undefined;
    } finally {
      if (counted && task) {
        task.pendingRequestIds = task.pendingRequestIds.filter((id) => id !== requestId);
        if (task.pendingRequestKinds) delete task.pendingRequestKinds[requestId];
        task.pendingRequests = Math.max(0, (task.pendingRequests ?? 1) - 1);
        if (task.pendingRequests === 0 && task.status === 'needs_input') task.status = 'running';
        touch(task);
        persist();
      }
    }
  }

  function pendingRequestKindOf(payload, eventName = '') {
    // 0.3.0：优先按触发的事件名判断（entry.js 传入），payload 形状只作兜底，
    // 这样即使提问/审批载荷本身没有足够线索，任务卡也能说清在等什么。
    if (/user-questions|question/i.test(String(eventName))) return 'user_question';
    if (/approval/i.test(String(eventName))) return 'approval';
    const explicit = payload?.kind ?? payload?.event ?? payload?.type ?? payload?.request?.kind ?? '';
    if (/question/i.test(String(explicit))) return 'user_question';
    if (/approval/i.test(String(explicit))) return 'approval';
    // 真实形状的区分点：审批请求带 toolName，提问请求带 questions。
    if (Array.isArray(payload?.questions) || Array.isArray(payload?.request?.questions)) return 'user_question';
    if (payload?.toolName || payload?.request?.toolName) return 'approval';
    return 'approval';
  }

  async function notifyLeaderOnNeedsInput(taskPublic) {
    const settings = getSettings() ?? {};
    if (settings.notifyLeaderOnNeedsInput === false) return false;
    if (!taskPublic?.leaderSessionId) return false;
    // 通知只走「leader 在线」路径：不 resolveAgent，避免把 needs_input 变成自动唤醒 leader。
    let agent = null;
    try {
      agent = agents?.get?.(taskPublic.leaderSessionId) ?? null;
    } catch {
      agent = null;
    }
    if (!agent || typeof agent.followup !== 'function') return false;
    // 0.3.0：用「待处理」专用 source，与任务结束通知（devassistant-task）区分开；
    // leader 的提示词按 source 区分「只是提示用户去处理」，不触发重新派活。
    const summary = buildPendingNotice([taskPublic]);
    const message = {
      id: randomId('devassistant-pending-notice-'),
      role: 'user',
      content: [{ type: 'text', text: summary }],
      source: { kind: 'devassistant-pending', form: 'notice', summary },
    };
    try {
      await agent.followup(message);
      return true;
    } catch (error) {
      warn(`发送待处理通知失败：${messageOf(error)}`);
      return false;
    }
  }

  async function cancelTask(taskId) {
    const task = get(taskId);
    if (!task) return { ok: false, error: '任务不存在' };
    if (TERMINAL_STATUSES.has(task.status)) return { ok: false, error: '任务已结束，无法取消' };
    if (!sessionController?.cancel) return { ok: false, error: '当前 DSH 版本不支持取消会话' };
    try {
      await sessionController.cancel({ sessionId: task.workerSessionId });
    } catch (error) {
      return { ok: false, error: `取消失败：${messageOf(error)}` };
    }
    task.status = 'cancelled';
    task.finishedAt = now();
    task.error = null;
    task.userUnread = true;
    task.pendingRequests = 0;
    task.pendingRequestIds = [];
    task.pendingRequestKinds = {};
    task.pendingReport = true;
    touch(task);
    queueWake(task);
    persist();
    return { ok: true, taskId: task.id };
  }

  async function followupTask(taskId, message, mode = 'queue') {
    const task = get(taskId);
    if (!task) return { ok: false, error: '任务不存在' };
    let agent = null;
    try {
      agent = agents?.get?.(task.workerSessionId) ?? null;
      if (!agent && sessionController?.resolveAgent) agent = unwrapResolvedAgent(await sessionController.resolveAgent(task.workerSessionId));
    } catch (error) {
      return { ok: false, error: `执行会话不在线：${messageOf(error)}` };
    }
    if (!agent) return { ok: false, error: '执行会话不在线，无法追加指令' };
    const verb = mode === 'steer' ? 'steer' : 'followup';
    if (typeof agent[verb] !== 'function') return { ok: false, error: `执行会话不支持 ${verb}` };
    const payload = {
      id: randomId('devassistant-msg-'),
      role: 'user',
      content: [{ type: 'text', text: message }],
      source: { kind: 'devassistant-task', form: 'instructions' },
    };
    try {
      await agent[verb](payload);
    } catch (error) {
      try {
        await agent[verb]({ ...payload, source: { kind: 'runtime-context', form: 'instructions' } });
      } catch (fallbackError) {
        return { ok: false, error: `追加指令失败：${messageOf(fallbackError)}` };
      }
    }
    task.pendingReport = true;
    if (TERMINAL_STATUSES.has(task.status) || task.status === 'needs_input') task.status = 'running';
    task.finishedAt = 0;
    task.error = null;
    task.userUnread = false;
    touch(task);
    persist();
    return { ok: true, taskId: task.id };
  }

  /**
   * 0.3.0：用户对任务卡「理解不对」的返工 / 追加纠错指令入口。
   * 复用同一执行会话追加一条明确来源的指令（不新建任务、不回 leader 对话），
   * 已结束或等处理的任务会被重新激活为 running。
   */
  async function reworkTask(taskId, instructions, mode = 'queue') {
    const task = get(taskId);
    if (!task) return { ok: false, error: '任务不存在' };
    const text = String(instructions ?? '').trim();
    if (!text) return { ok: false, error: '请填写纠错指令' };
    if (text.length > 4000) return { ok: false, error: '纠错指令过长（上限 4000 字）' };
    const wrapped = `【用户对任务理解的纠错/返工指令】\n${text}\n\n请按以上新要求继续：先核对与之前结果的差异，再修改并重新汇报。`;
    const result = await followupTask(taskId, wrapped, mode === 'steer' ? 'steer' : 'queue');
    if (!result.ok) return result;
    task.reworkCount = (task.reworkCount ?? 0) + 1;
    touch(task);
    persist();
    return { ok: true, taskId: task.id, reworkCount: task.reworkCount };
  }

  /**
   * 0.3.0：用户把任务「重新派活」：旧任务标记为已停止（保留记录），
   * 在同一项目新建执行会话，把新指令作为任务提示词投喂。返回新任务。
   */
  async function redispatchTask(taskId, instructions) {
    const task = get(taskId);
    if (!task) return { ok: false, error: '任务不存在' };
    const text = String(instructions ?? '').trim();
    const prompt = text || task.understanding || task.title;
    const oldStatus = task.status;
    if (ACTIVE_STATUSES.has(oldStatus)) {
      try {
        await cancelTask(taskId);
      } catch {
        /* ignore */
      }
    }
    const results = await createTasks({
      leaderSessionId: task.leaderSessionId,
      scope: task.scope,
      workspaceId: task.workspaceId,
      projectPath: task.projectPath,
      drafts: [
        {
          title: task.title,
          prompt,
          understanding: task.understanding,
        },
      ],
      originSeq: task.originSeq,
    });
    const created = results[0];
    if (!created?.ok) {
      return { ok: false, error: created?.error ?? '重新派活失败' };
    }
    task.redispatchTo = created.taskId;
    touch(task);
    persist();
    return { ok: true, taskId: created.taskId, oldTaskId: task.id, sessionId: created.sessionId };
  }

  /** 0.3.0：隐藏 / 取消隐藏（只影响任务板默认视图，数据保留）。 */
  function setHidden(taskId, hidden) {
    const task = get(taskId);
    if (!task) return { ok: false, error: '任务不存在' };
    task.hidden = hidden === true;
    touch(task);
    persist();
    return { ok: true, taskId: task.id, hidden: task.hidden };
  }

  function snapshot(scope, limit = 60) {
    const selected = state.tasks.filter((task) => matchScope(task, scope)).sort((a, b) => b.createdAt - a.createdAt);
    let changed = false;
    for (const task of selected) {
      if (task.userUnread) {
        task.userUnread = false;
        changed = true;
      }
    }
    if (changed) persist();
    return selected.slice(0, limit).map(toPublic);
  }

  /** 0.3.0：任务板分组计数（本次范围）。needsInput 单独列出，方便右栏/头部提示；未开始=待处理。 */
  function countsOf(scope) {
    const tasks = state.tasks.filter((task) => matchScope(task, scope));
    const byStatus = { running: 0, needs_input: 0, done: 0, failed: 0, cancelled: 0 };
    for (const task of tasks) {
      if (byStatus[task.status] !== undefined) byStatus[task.status] += 1;
    }
    return {
      total: tasks.length,
      running: byStatus.running,
      needsInput: byStatus.needs_input,
      done: byStatus.done,
      failed: byStatus.failed,
      cancelled: byStatus.cancelled,
      // 「未开始 / 被阻塞」= 等用户处理的任务 + 还没跑出结果的任务（对应用户要的三类汇报）。
      notStarted: byStatus.needs_input,
      inProgress: byStatus.running,
      finished: byStatus.done,
    };
  }

  function badge() {
    const tasks = state.tasks;
    return {
      unread: tasks.filter((task) => task.userUnread).length,
      running: tasks.filter((task) => task.status === 'running').length,
      needsInput: tasks.filter((task) => task.status === 'needs_input').length,
      total: tasks.length,
    };
  }

  /** 轻量对账：会话不存在 → failed；会话空闲但仍标运行 → 读日志收尾，避免幽灵运行中。 */
  async function reconcileInternal() {
    if (!sessionController?.list) return { checked: 0, changed: 0 };
    let list = [];
    try {
      list = sessionListOf(await sessionController.list({}, new AbortController().signal));
    } catch (error) {
      warn(`对账失败：${messageOf(error)}`);
      return { checked: 0, changed: 0 };
    }
    const byId = new Map(list.map((entry) => [String(entry?.id ?? entry?.sessionId ?? entry?.session?.id ?? ''), entry]));
    let changed = 0;
    let checked = 0;
    for (const task of state.tasks) {
      if (!ACTIVE_STATUSES.has(task.status)) continue;
      checked += 1;
      if (!task.workerSessionId) {
        task.status = 'failed';
        task.error = '任务缺少执行会话';
        task.finishedAt = now();
        changed += 1;
        continue;
      }
      const entry = byId.get(task.workerSessionId);
      if (!entry) {
        task.status = 'failed';
        task.error = '执行会话已不存在';
        task.finishedAt = now();
        task.userUnread = true;
        task.pendingReport = false;
        changed += 1;
        continue;
      }
      if (entry.running === true) continue;
      const idleFor = now() - (task.updatedAt || 0);
      const info = await readSessionInfo(task.workerSessionId);
      if (info.failed) continue;
      if (task.status === 'needs_input') {
        // 只有能确认真实回合已经结束时才改状态，避免把仍在等待审批的任务误判为完成
        if (!info.lastTurnEnd) continue;
        task.pendingRequests = 0;
        task.pendingRequestIds = [];
        task.pendingRequestKinds = {};
        task.status = turnEndStatus(info.lastTurnEnd);
        task.finishedAt = now();
        task.userUnread = true;
        task.pendingReport = false;
        changed += 1;
        continue;
      }
      // 刚创建的任务可能只是还没开始跑，给一段宽限期，避免误标完成
      if (idleFor < reconcileGraceMs) continue;
      if (info.summary) task.lastSummary = info.summary;
      mergeDeliverables(task, info.deliverables);
      task.status = info.lastTurnEnd ? turnEndStatus(info.lastTurnEnd) : 'done';
      if (task.status === 'failed' && !task.error) task.error = '回合未能正常完成（重启后对账）';
      task.finishedAt = now();
      task.userUnread = true;
      task.pendingReport = false;
      changed += 1;
    }
    if (changed) persist();
    return { checked, changed };
  }

  function reconcile() {
    return enqueue(reconcileInternal);
  }

  async function flushWakeQueue() {
    for (const leaderSessionId of [...wakeQueue.keys()]) {
      await flushLeader(leaderSessionId);
    }
  }

  /** 面板发送消息前重试一次：把离线期间攒下的未汇报结果重新入队。 */
  function retryPendingReports() {
    for (const task of state.tasks) {
      if (!task.pendingReport || !TERMINAL_STATUSES.has(task.status) || !task.leaderSessionId) continue;
      queueWake(task);
    }
  }

  function dispose() {
    for (const entry of wakeQueue.values()) {
      if (entry.timer) {
        try {
          scheduler.clearTimeout(entry.timer);
        } catch {
          /* ignore */
        }
      }
    }
    wakeQueue.clear();
  }

  return {
    state,
    all,
    get,
    findByWorker,
    createTasks,
    handleSessionEvent,
    handlePendingRequest,
    cancelTask,
    followupTask,
    reworkTask,
    redispatchTask,
    setHidden,
    snapshot,
    countsOf,
    badge,
    reconcile,
    readSessionInfo,
    flushWakeQueue,
    retryPendingReports,
    flushLeader,
    dispose,
    toPublic,
    promptSession,
  };
}
