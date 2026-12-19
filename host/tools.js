import path from 'node:path';
import {
  eventsOf,
  messageOf,
  projectConversation,
  truncate,
  truncateTitle,
} from './extract.js';
import {
  MEMORY_SCOPES,
  appendMemory,
  describeMemoryError,
  readMemory,
  validateMemoryArgs as validateMemoryScopeArgs,
} from './memory.js';

export { validateMemoryArgs } from './memory.js';

const MAX_TASKS_PER_CALL = 8;
const MAX_PROMPT_CHARS = 20000;
const MAX_UNDERSTANDING_CHARS = 400;

/**
 * 0.2.6：DSH 0.2.1-rc.2 实际提供的「向用户提问」工具。
 * `@deepseek-ai/dsh-tool-ask-user` 只注册 `ask_user_question`，standard / ptc / cordis
 * 三个内置 preset 都挂载它（minimal 不挂载）。只按这个精确名字放行；其余交互式
 * 提问/审批/确认类工具名继续拒绝，避免只因版本差异就误放行一个并不存在的工具。
 */
export const ASK_USER_TOOL_NAME = 'ask_user_question';
export const ASK_USER_TOOL_NAMES = [ASK_USER_TOOL_NAME];

/** 审批 / 确认类工具：小助不能直接调用；审批由 DSH 按当前会话生效的策略处理。 */
export const APPROVAL_TOOL_NAMES = ['request_approval', 'confirm_action'];

/**
 * 交互式提问/审批/确认类工具名（0.2.6）。`ask_user_question` 由
 * ASK_USER_TOOL_NAMES 精确放行，其余一律拒绝（包括旧版/别版可能出现的名字）。
 */
export const INTERACTIVE_TOOL_NAMES = [
  'ask_user',
  'ask_user_question',
  'user_questions',
  'request_user_input',
  ...APPROVAL_TOOL_NAMES,
];

/**
 * 只读探测某个 agent 当前真正可见的工具（按 DSH 0.2.1-rc.2 的 tools 服务 API）。
 * 探测不到就返回 false，让提示词退回「用对话文字提问并给出选项」，不凭猜测
 * 声称提问工具可用。`get(name, scope)` 的 scope 必须是 agent 本身：提问工具挂在
 * preset 的祖先作用域，只查全局视图会漏掉它。
 */
export function agentHasTool(tools, agent, name) {
  if (!tools || typeof name !== 'string') return false;
  try {
    if (typeof tools.get === 'function' && tools.get(name, agent)) return true;
  } catch {
    /* try the next reflection path */
  }
  try {
    const view = typeof tools.view === 'function' ? tools.view(agent) : undefined;
    if (view?.visible?.has?.(name)) return true;
  } catch {
    /* ignore */
  }
  try {
    const list = typeof tools.schemas === 'function' ? tools.schemas(agent) : undefined;
    if (Array.isArray(list) && list.some((item) => item?.name === name)) return true;
  } catch {
    /* ignore */
  }
  return false;
}

function textResult(payload, isError = false) {
  return {
    content: [{ type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2) }],
    isError,
  };
}

function fail(message) {
  return textResult({ ok: false, error: message }, true);
}

function ok(payload) {
  return textResult({ ok: true, ...payload });
}

function parseLimit(value, fallback, max) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return fallback;
  return Math.min(Math.floor(number), max);
}

/** 校验 task_create 参数；返回 { ok, items } 或 { ok:false, error }。 */
export function normalizeDrafts(args) {
  const raw = Array.isArray(args?.tasks) ? args.tasks : [];
  if (!raw.length) return { ok: false, error: 'tasks 至少需要一项，每项包含 title 与 prompt' };
  if (raw.length > MAX_TASKS_PER_CALL) return { ok: false, error: `一次最多创建 ${MAX_TASKS_PER_CALL} 个任务` };
  const items = [];
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index];
    const title = String(item?.title ?? '').replace(/\s+/g, ' ').trim();
    const prompt = String(item?.prompt ?? '').trim();
    const understanding = truncate(
      String(item?.understanding ?? '').replace(/\s+/g, ' ').trim(),
      MAX_UNDERSTANDING_CHARS,
    );
    if (!title) return { ok: false, error: `第 ${index + 1} 个任务缺少 title` };
    if (!prompt) return { ok: false, error: `第 ${index + 1} 个任务缺少 prompt` };
    if (prompt.length > MAX_PROMPT_CHARS) return { ok: false, error: `第 ${index + 1} 个任务的 prompt 过长（上限 ${MAX_PROMPT_CHARS} 字）` };
    items.push({ title: truncateTitle(title), prompt, understanding });
  }
  return { ok: true, items };
}

/** 项目助理不能跨项目；全局助理必须明确 workspaceId。 */
export function resolveCreateTarget(args, role) {
  const workspaceId = typeof args?.workspaceId === 'string' ? args.workspaceId.trim() : '';
  if (role?.role === 'project') {
    if (workspaceId && workspaceId !== role.workspaceId) {
      return { ok: false, error: '项目小助只能在本项目内创建任务' };
    }
    return { ok: true, workspaceId: role.workspaceId };
  }
  if (!workspaceId) return { ok: false, error: '全局小助创建任务时必须指定 workspaceId（见 devassistant_workspace_list）' };
  return { ok: true, workspaceId };
}

function contentText(result) {
  if (typeof result === 'string') return result;
  if (Array.isArray(result?.content)) {
    return result.content
      .map((part) => (part?.type === 'text' ? part.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  try {
    return JSON.stringify(result ?? null);
  } catch {
    return String(result);
  }
}

/** The real tools registry requires an output schema and a renderer. */
const TOOL_OUTPUT_SCHEMA = {
  type: 'object',
  properties: { text: { type: 'string' } },
  required: ['text'],
  additionalProperties: false,
};

/**
 * Adapt this plugin's `{ content, isError }` tool bodies to DSH's ToolDefinition:
 * a validated output value plus a renderer, and an exception for failed calls.
 */
export function adaptToolDefinition(definition) {
  const adapted = {
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters,
    output: {
      schema: TOOL_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: typeof value?.text === 'string' ? value.text : '' }],
    },
    async execute(args, exec) {
      const result = await definition.execute(args, exec);
      if (result?.isError) throw new Error(contentText(result) || `${definition.name} failed`);
      return { text: contentText(result) };
    },
  };
  if (definition.isConcurrencySafe !== undefined) adapted.isConcurrencySafe = definition.isConcurrencySafe;
  return adapted;
}

function warnOf(logger, message) {
  try {
    logger?.warn?.(`[devassistant] ${message}`);
  } catch {
    /* ignore */
  }
}

/** Register one tool in the calling (agent) scope. */
export function registerAgentTool(agentCtx, definition, logger = console) {
  if (!agentCtx?.tools?.register) {
    warnOf(logger, `工具 ${definition?.name} 注册失败：缺少 tools 服务`);
    return null;
  }
  try {
    return agentCtx.tools.register(adaptToolDefinition(definition));
  } catch (error) {
    warnOf(logger, `工具 ${definition?.name} 注册失败：${messageOf(error)}`);
    return null;
  }
}

/** Register the leader section on this agent's own SystemPrompt scope. */
export function registerPromptSection(agentCtx, { id, content }, logger = console) {
  if (!agentCtx?.systemPrompt?.section) {
    warnOf(logger, '系统提示词注册失败：缺少 systemPrompt 服务');
    return null;
  }
  try {
    return agentCtx.systemPrompt.section({ name: id, order: 450, text: content });
  } catch (error) {
    warnOf(logger, `系统提示词注册失败：${messageOf(error)}`);
    return null;
  }
}

/**
 * Deny interactive tools for this one agent via a scoped guard.
 *
 * 0.2.6：只精确放行当前 DSH 实际提供的提问工具（ask_user_question）；审批/确认类
 * 以及旧版/别版的交互工具名继续拒绝。guard 只注册在小助 leader 的 agent
 * 作用域，不影响 worker 会话；审批策略由 DSH 按当前会话生效值处理，插件不再
 * 把它固定为 never，也不因为放行提问工具而放宽任何审批。
 */
export function restrictInteractiveTools(
  agentCtx,
  names = INTERACTIVE_TOOL_NAMES,
  logger = console,
  allowedQuestionNames = ASK_USER_TOOL_NAMES,
) {
  if (!agentCtx?.tools?.guard) {
    warnOf(logger, '交互工具限制未生效：缺少 tools.guard');
    return false;
  }
  const allowed = new Set(allowedQuestionNames);
  const denied = new Set(names.filter((name) => !allowed.has(name)));
  try {
    agentCtx.tools.guard((exec) => {
      const name = exec?.name ?? exec?.toolName;
      if (typeof name !== 'string' || !denied.has(name)) return undefined;
      return APPROVAL_TOOL_NAMES.includes(name)
        ? `小助不能调用审批/确认类工具：${name}；审批由 DSH 按当前会话生效的策略处理。`
        : `小助只允许使用当前 DSH 实际提供的提问工具（${allowedQuestionNames.join(' / ')}），不能调用其他交互式提问/输入工具：${name}。`;
    });
    return true;
  } catch (error) {
    warnOf(logger, `交互工具限制未生效（已由系统提示词约束）：${messageOf(error)}`);
    return false;
  }
}

/**
 * Install the leader prompt, tools, and tool guard on one live agent.
 * `agentCtx.inject` gives a scope tied to that agent; wait for the fiber so
 * the capabilities exist before `agent/created` releases queued input.
 *
 * 0.2.6: `prompt` may be a function receiving `{ questionToolAvailable }`; it is
 * called after `tools` is injected so the prompt only advertises the question
 * tool this agent actually sees (the preset owns `ask_user_question`).
 */
export async function installAgentCapabilities(
  agentCtx,
  { agent, promptId, prompt, definitions, interactiveNames = INTERACTIVE_TOOL_NAMES, logger = console } = {},
) {
  if (typeof agentCtx?.inject !== 'function') {
    warnOf(logger, '无法安装小助能力：agent 缺少 ctx.inject');
    return null;
  }
  const fiber = agentCtx.inject(['systemPrompt', 'tools'], (scope) => {
    const questionToolAvailable = agentHasTool(scope.tools, agent, ASK_USER_TOOL_NAME);
    const content = typeof prompt === 'function' ? prompt({ questionToolAvailable }) : prompt;
    registerPromptSection(scope, { id: promptId, content }, logger);
    for (const definition of definitions) registerAgentTool(scope, definition, logger);
    restrictInteractiveTools(scope, interactiveNames, logger);
  });
  // Do not return the fiber itself from an async function: awaiting a thenable
  // resolves to undefined and loses its dispose(). Return an explicit handle.
  await fiber;
  return {
    dispose() {
      try {
        return fiber.dispose?.();
      } catch {
        return undefined;
      }
    },
  };
}

function sessionListOf(result) {
  if (Array.isArray(result)) return result;
  if (Array.isArray(result?.items)) return result.items;
  return [];
}

function sessionTitleOf(entry) {
  const title = entry?.projections?.values?.title ?? entry?.title;
  if (typeof title === 'string' && title.trim()) return title;
  if (title && typeof title === 'object') {
    const nested = title.title ?? title.text ?? title.name;
    if (typeof nested === 'string' && nested.trim()) return nested;
  }
  return '(无标题)';
}

function isInside(child, parent) {
  if (!child || !parent) return false;
  let a = path.resolve(String(child));
  let b = path.resolve(String(parent));
  if (process.platform === 'win32') {
    a = a.toLowerCase();
    b = b.toLowerCase();
  }
  const rel = path.relative(b, a);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function normalizeSearchHit(hit) {
  if (!hit || typeof hit !== 'object') return null;
  const sessionId = hit.sessionId ?? hit.id ?? hit.session?.id;
  if (!sessionId) return null;
  return {
    sessionId: String(sessionId),
    title: String(hit.title ?? hit.session?.title ?? hit.name ?? '(无标题)'),
    excerpt: truncate(String(hit.excerpt ?? hit.snippet ?? hit.text ?? hit.summary ?? ''), 240),
  };
}

/**
 * 构造 8 个 devassistant_* 工具。所有工具只对小助 agent 可见。
 * role: { role: 'global'|'project', workspaceId, sessionId }
 */
export function createToolDefinitions({
  role,
  paths,
  tasks,
  leaders,
  sessionController,
  agents,
  permissionPresets = null,
  settingsService,
  logger = console,
}) {
  const roleInfo = role;

  /**
   * 会话当前最后一条事件的 seq。task_create 用它在 leader 会话里定位
   * 「派活消息」锚点（任务记录 originSeq），对话流里的任务胶囊据此插入。
   */
  function currentSeqOfSession(sessionId) {
    try {
      const agent = agents?.get?.(sessionId);
      const direct = agent?.session?.lastSeq ?? agent?.session?.seq;
      if (Number.isFinite(Number(direct)) && Number(direct) > 0) return Number(direct);
    } catch {
      /* fall through */
    }
    return 0;
  }

  async function listWorkspaces() {
    const list = await leaders.listWorkspaces();
    const running = new Map();
    for (const task of tasks.all()) {
      if (task.status !== 'running' && task.status !== 'needs_input') continue;
      running.set(task.workspaceId, (running.get(task.workspaceId) ?? 0) + 1);
    }
    return list.map((workspace) => ({
      id: workspace.id,
      title: workspace.title,
      path: workspace.path,
      runningTasks: running.get(workspace.id) ?? 0,
    }));
  }

  function accessibleWorkspaceId() {
    return roleInfo.role === 'project' ? roleInfo.workspaceId : null;
  }

  function taskVisible(task) {
    const scopeWorkspace = accessibleWorkspaceId();
    return !scopeWorkspace || task.workspaceId === scopeWorkspace;
  }

  const definitions = [
    {
      name: 'devassistant_workspace_list',
      description: '列出 DSH 项目（workspaceId、标题、路径、运行中任务数）。派活前用来确认目标项目。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute() {
        try {
          const list = await listWorkspaces();
          const visible = accessibleWorkspaceId() ? list.filter((item) => item.id === accessibleWorkspaceId()) : list;
          return ok({ workspaces: visible });
        } catch (error) {
          return fail(`读取项目列表失败：${messageOf(error)}`);
        }
      },
    },
    {
      name: 'devassistant_session_search',
      description: '搜索可见的 DSH 会话（标题/内容），可限定项目。返回会话 id、标题与摘录，用于理解历史与决策。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键词' },
          workspaceId: { type: 'string', description: '限定项目；项目小助可省略' },
          limit: { type: 'number', description: '返回条数，默认 8，最多 20' },
        },
        required: ['query'],
      },
      async execute(args) {
        const query = String(args?.query ?? '').trim();
        if (!query) return fail('query 不能为空');
        const limit = parseLimit(args?.limit, 8, 20);
        const workspaceId = accessibleWorkspaceId() ?? (typeof args?.workspaceId === 'string' ? args.workspaceId : '');
        const signal = new AbortController().signal;

        let project = null;
        if (workspaceId) {
          const projects = await leaders.listWorkspaces();
          project = projects.find((item) => item.id === workspaceId) ?? null;
          if (!project) return fail(`项目不存在或不可见：${workspaceId}`);
        }

        let index = new Map();
        try {
          const listing = await sessionController.list({}, signal);
          for (const entry of sessionListOf(listing)) {
            const id = String(entry?.sessionId ?? entry?.id ?? entry?.session?.id ?? '');
            if (id) index.set(id, entry);
          }
        } catch (error) {
          logger?.warn?.(`[devassistant] 读取会话列表失败：${messageOf(error)}`);
        }

        const allowed = (id) => {
          if (!project || !project.path) return true;
          const entry = index.get(String(id));
          return Boolean(entry && isInside(entry.cwd, project.path));
        };

        let hits = [];
        try {
          if (sessionController?.search) {
            const result = await sessionController.search({ query }, signal);
            const list = Array.isArray(result) ? result : Array.isArray(result?.items) ? result.items : [];
            hits = list
              .map((hit) => {
                const id = String(hit?.sessionId ?? hit?.id ?? '');
                if (!id || !allowed(id)) return null;
                return {
                  sessionId: id,
                  title: sessionTitleOf(index.get(id)),
                  excerpt: truncate(String(hit?.snippet ?? hit?.excerpt ?? hit?.text ?? ''), 240),
                };
              })
              .filter(Boolean);
          }
        } catch (error) {
          logger?.warn?.(`[devassistant] session_search 失败，退回本地过滤：${messageOf(error)}`);
        }

        if (!hits.length) {
          const needle = query.toLowerCase();
          hits = [...index.values()]
            .filter((entry) => {
              const id = String(entry?.sessionId ?? entry?.id ?? '');
              return id && allowed(id) && sessionTitleOf(entry).toLowerCase().includes(needle);
            })
            .slice(0, limit)
            .map((entry) => ({
              sessionId: String(entry.sessionId ?? entry.id),
              title: sessionTitleOf(entry),
              excerpt: '',
            }));
        }

        return ok({ query, hits: hits.slice(0, limit) });
      },
    },
    {
      name: 'devassistant_session_read',
      description: '读取某个会话的最近消息，或围绕关键词的片段。用于核对历史结论，避免编造。',
      parameters: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          query: { type: 'string', description: '可选关键词，只返回包含它的片段' },
          limit: { type: 'number', description: '返回条数，默认 12，最多 30' },
        },
        required: ['sessionId'],
      },
      async execute(args) {
        const sessionId = String(args?.sessionId ?? '').trim();
        if (!sessionId) return fail('sessionId 不能为空');
        const limit = parseLimit(args?.limit, 12, 30);
        const query = String(args?.query ?? '').trim().toLowerCase();

        // A project leader may only read Sessions that live inside its own project.
        if (roleInfo.role === 'project') {
          try {
            const projects = await leaders.listWorkspaces();
            const project = projects.find((item) => item.id === roleInfo.workspaceId);
            if (project?.path) {
              const listing = await sessionController.list({}, new AbortController().signal);
              const entry = sessionListOf(listing).find((item) => String(item?.sessionId ?? item?.id ?? '') === sessionId);
              if (!entry || !isInside(entry.cwd, project.path)) return fail('会话不存在或不属于当前项目');
            }
          } catch (error) {
            return fail(`校验会话范围失败：${messageOf(error)}`);
          }
        }

        try {
          const inspected = await sessionController.inspect(sessionId);
          const events = eventsOf(inspected);
          let messages = projectConversation(events, query ? 200 : limit);
          if (query) {
            messages = messages.filter((item) => item.text.toLowerCase().includes(query)).slice(-limit);
          }
          return ok({
            sessionId,
            messages: messages.map((item) => ({ role: item.role, text: truncate(item.text, 1200) })),
          });
        } catch (error) {
          return fail(`读取会话失败：${messageOf(error)}`);
        }
      },
    },
    {
      name: 'devassistant_task_create',
      description:
        '在项目里创建 1..N 个任务并立即新建普通 DSH 会话执行。每项必须给 title、自包含的详细 prompt（执行会话看不到本对话）和 understanding（对这条任务的精简理解，会显示在任务看板「理解」一行，便于用户快速核对）。创建后立即开跑，不需要用户确认。执行会话默认继承小助当前权限（设置页显式选择的权限预设优先）。',
      parameters: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string', description: '目标项目 id；项目小助可省略' },
          tasks: {
            type: 'array',
            description: '任务列表，1..8 项',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string', description: '任务名，会成为执行会话标题' },
                prompt: { type: 'string', description: '自包含的详细执行提示词' },
                understanding: {
                  type: 'string',
                  description:
                    '对这条任务的精简理解（2-3 句：用户目标 / 任务范围 / 交付物）。给用户看，不要贴原始执行提示词，也不要编造用户没说过的目标。',
                },
              },
              required: ['title', 'prompt', 'understanding'],
            },
          },
        },
        required: ['tasks'],
      },
      async execute(args, exec) {
        const target = resolveCreateTarget(args, roleInfo);
        if (!target.ok) return fail(target.error);
        const drafts = normalizeDrafts(args);
        if (!drafts.ok) return fail(drafts.error);

        const workspaces = await listWorkspaces();
        const workspace = workspaces.find((item) => item.id === target.workspaceId);
        if (!workspace) return fail(`项目不存在或不可见：${target.workspaceId}`);

        // Anchor the task capsules to the leader message that called this tool.
        let originSeq = 0;
        try {
          const last =
            exec?.agent?.session?.lastSeq ??
            exec?.agent?.session?.seq ??
            currentSeqOfSession(roleInfo.sessionId);
          originSeq = Number(last) || 0;
        } catch {
          originSeq = 0;
        }

        const settings = settingsService?.read?.() ?? {};
        const results = await tasks.createTasks({
          leaderSessionId: roleInfo.sessionId,
          scope: roleInfo.role,
          workspaceId: workspace.id,
          projectPath: workspace.path,
          drafts: drafts.items,
          permissionPreset: settings.workerPermissionPreset || '',
          originSeq,
        });
        const created = results.filter((item) => item.ok);
        // 记忆日志：项目助理记项目记忆；每次都往每日日志追加一条派活记录。
        try {
          const stamp = new Date().toTimeString().slice(0, 5);
          for (const item of created) {
            appendMemory(
              paths,
              'daily',
              workspace.id,
              `${stamp} 派活：${item.title}${workspace.title ? `（${workspace.title}）` : ''} → 会话 ${item.sessionId}`,
            );
          }
        } catch {
          /* 记忆写失败不影响派活 */
        }
        return textResult({
          ok: created.length > 0,
          created,
          failed: results.filter((item) => !item.ok),
        });
      },
    },
    {
      name: 'devassistant_task_list',
      description: '列出任务及状态、执行会话 id、最后摘要、产物。用于查看进度与核对结果，不会唤醒执行会话。',
      parameters: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string', description: '只看某个项目' },
          status: { type: 'string', enum: ['running', 'needs_input', 'done', 'failed', 'cancelled'] },
          limit: { type: 'number', description: '默认 20，最多 50' },
        },
      },
      async execute(args) {
        const limit = parseLimit(args?.limit, 20, 50);
        const status = typeof args?.status === 'string' ? args.status : '';
        const workspaceId = accessibleWorkspaceId() ?? (typeof args?.workspaceId === 'string' ? args.workspaceId : '');
        const list = tasks
          .all()
          .filter(taskVisible)
          .filter((task) => (workspaceId ? task.workspaceId === workspaceId : true))
          .filter((task) => (status ? task.status === status : true))
          .sort((a, b) => b.createdAt - a.createdAt)
          .slice(0, limit)
          .map((task) => tasks.toPublic(task));
        return ok({ tasks: list });
      },
    },
    {
      name: 'devassistant_task_followup',
      description: '给某个任务的执行会话追加指令（默认排队，可打断）。用于延续旧任务，不要用它冒充用户新需求。',
      parameters: {
        type: 'object',
        properties: {
          taskId: { type: 'string' },
          message: { type: 'string' },
          mode: { type: 'string', enum: ['queue', 'steer'], description: '默认 queue' },
        },
        required: ['taskId', 'message'],
      },
      async execute(args) {
        const taskId = String(args?.taskId ?? '').trim();
        const message = String(args?.message ?? '').trim();
        if (!taskId) return fail('taskId 不能为空');
        if (!message) return fail('message 不能为空');
        const task = tasks.get(taskId);
        if (!task || !taskVisible(task)) return fail('任务不存在或不属于当前项目');
        const result = await tasks.followupTask(taskId, message, args?.mode === 'steer' ? 'steer' : 'queue');
        return result.ok ? ok(result) : fail(result.error);
      },
    },
    {
      name: 'devassistant_task_cancel',
      description: '取消某个任务正在跑的回合。任务记录与产物保留。',
      parameters: {
        type: 'object',
        properties: { taskId: { type: 'string' } },
        required: ['taskId'],
      },
      async execute(args) {
        const taskId = String(args?.taskId ?? '').trim();
        if (!taskId) return fail('taskId 不能为空');
        const task = tasks.get(taskId);
        if (!task || !taskVisible(task)) return fail('任务不存在或不属于当前项目');
        const result = await tasks.cancelTask(taskId);
        return result.ok ? ok(result) : fail(result.error);
      },
    },
  ];

  definitions.push({
    name: 'devassistant_memory',
    description:
      '读写小助的记忆。scope：user=全局用户偏好（USER.md，仅全局）；memory=全局跨项目结论（MEMORY.md，仅全局）；project=本项目记忆（MEMORY.md，项目角色）；daily=每日日志。action: read 或 append。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['read', 'append'] },
        scope: { type: 'string', enum: MEMORY_SCOPES, description: '默认 memory（全局）；项目角色默认 project' },
        file: { type: 'string', enum: ['user', 'memory', 'project', 'daily'], description: 'scope 的旧别名' },
        text: { type: 'string', description: 'append 时必填' },
      },
      required: ['action'],
    },
    async execute(args) {
      const validated = validateMemoryScopeArgs(args, roleInfo);
      if (!validated.ok) return fail(validated.error);
      const workspaceId = roleInfo.role === 'project' ? roleInfo.workspaceId : '';
      if (validated.scope === 'project' && !workspaceId) {
        return fail('全局小助读写项目记忆时请用 devassistant_session_read 或直接读取项目文件；devassistant_memory 的 project 仅供项目角色使用');
      }
      try {
        if (validated.action === 'read') {
          return ok({
            scope: validated.scope,
            content: truncate(readMemory(paths, validated.scope, workspaceId), 8000),
          });
        }
        const result = appendMemory(paths, validated.scope, workspaceId, validated.text);
        return ok({ scope: validated.scope, appended: result.file, text: result.text });
      } catch (error) {
        return fail(describeMemoryError(error));
      }
    },
  });

  return definitions;
}

export { textResult, fail, ok, parseLimit };
