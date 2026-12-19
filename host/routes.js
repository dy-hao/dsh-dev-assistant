import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLUGIN_LIST_ICON_SVG } from './meta.js';
import { codedError, eventsOf, messageOf, projectConversation, randomId } from './extract.js';

const CONVERSATION_LIMIT = 40;
const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** enabled 的语义：全局 + 项目是否可用（至少一个开关为真），用于「全部隐藏」的可找回提示。 */
function scopeFlags(settings) {
  const globalEnabled = settings?.globalScopeEnabled !== false;
  const projectEnabled = settings?.projectScopeEnabled !== false;
  return { globalEnabled, projectEnabled, enabled: globalEnabled || projectEnabled };
}

/**
 * 插件列表桥：只有请求路径/查询里带 `dsh-dev-assistant` 且像插件列表/市场接口时才返回包元数据。
 * 给插件列表条目显示与小助界面一致的名字/描述（列表里的名字来自这里的包元数据，
 * 而界面里显示的是可改的设置项 leaderName，所以两处天生会不一致）。
 */
function pluginMetaFrom(request) {
  try {
    let raw = typeof request?.url === 'string' ? request.url : '';
    if (!raw && typeof request?.mode === 'string') raw = request.mode;
    const parsed = new URL(raw || '/', 'http://localhost');
    const pathname = parsed.pathname || '';
    const search = parsed.search || '';
    if (!/plugin|market/i.test(pathname + search)) return null;
    if (!/dsh-dev-assistant/i.test(`${pathname}${search}`)) return null;
    const pkg = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'));
    return { ok: true, packageName: 'dsh-dev-assistant', version: pkg?.version ?? null, description: pkg?.description ?? null };
  } catch {
    return null;
  }
}

function jsonResponse(status, payload) {
  const body = JSON.stringify(payload);
  const headers = { 'content-type': 'application/json; charset=utf-8' };
  if (typeof Response === 'function') return new Response(body, { status, headers });
  return { status, headers, body };
}

async function readBody(request) {
  if (request == null) return {};
  if (typeof request === 'string') {
    if (!request.trim()) return {};
    try {
      return JSON.parse(request);
    } catch {
      throw codedError('bad-request', '请求体不是合法 JSON');
    }
  }
  if (typeof request !== 'object') return {};
  // Real `connection.fetch` handlers receive a web Request. Its `.body` is a
  // ReadableStream, so parse `.json()`/`.text()` before treating `.body` as data.
  if (typeof request.json === 'function') {
    try {
      const value = await request.json();
      return value && typeof value === 'object' ? value : {};
    } catch {
      // The test harness and some adapters pass a plain `{ body }` object.
      if (typeof request.text !== 'function' && request.body === undefined) return {};
    }
  }
  if (typeof request.text === 'function') {
    try {
      const text = await request.text();
      if (!text?.trim()) return {};
      return JSON.parse(text);
    } catch {
      // fall through to the plain-object shape below
    }
  }
  if (request.body !== undefined) {
    if (typeof request.body === 'string') {
      if (!request.body.trim()) return {};
      try {
        return JSON.parse(request.body);
      } catch {
        throw codedError('bad-request', '请求体不是合法 JSON');
      }
    }
    if (request.body && typeof request.body === 'object' && typeof request.body.getReader !== 'function') return request.body;
  }
  return {};
}

function statusForCode(code) {
  if (code === 'bad-request' || code === 'invalid-scope') return 400;
  if (code === 'task-action-failed') return 409;
  if (code === 'not-found' || code === 'task-not-found' || code === 'workspace-not-found') return 404;
  if (code === 'unavailable') return 503;
  return 500;
}

/**
 * /api/devassistant/* 路由：全部 POST + JSON。
 * 沿用 DSH connection.fetch.register 的连接准入，不另开端口。
 */
export function createDevAssistantRoutes(runtime) {
  const conversationCache = new Map();
  let lastReconcileAt = 0;

  async function workspaces() {
    try {
      return await runtime.leaders.listWorkspaces();
    } catch (error) {
      runtime.logger?.warn?.(`[devassistant] 读取项目列表失败：${messageOf(error)}`);
      return [];
    }
  }

  /**
   * 0.2.5：把全局/项目小助会话 id 告诉 Client，用于「隐藏某个范围入口」时
   * 同时把该范围的小助会话行从侧栏藏起来（只隐藏；数据/会话保留）。
   */
  function leaderSessionIds() {
    try {
      const state = runtime.leaders.snapshot?.() ?? {};
      const projects = state.projects && typeof state.projects === 'object' ? state.projects : {};
      return {
        global: state.global?.leaderSessionId ?? null,
        projects: Object.values(projects)
          .map((item) => item?.leaderSessionId)
          .filter(Boolean),
      };
    } catch {
      return { global: null, projects: [] };
    }
  }

  async function sessionEntry(sessionId) {
    try {
      const result = await runtime.sessionController.list({}, new AbortController().signal);
      const list = Array.isArray(result) ? result : Array.isArray(result?.items) ? result.items : [];
      return list.find((entry) => String(entry?.sessionId ?? entry?.id ?? entry?.session?.id ?? '') === sessionId) ?? null;
    } catch {
      return null;
    }
  }

  async function conversationOf(sessionId) {
    const cached = conversationCache.get(sessionId);
    try {
      const inspected = await runtime.sessionController.inspect(sessionId);
      const events = eventsOf(inspected);
      const seq = Number(events.at(-1)?.seq ?? inspected?.seq ?? inspected?.lastSeq ?? events.length) || 0;
      if (cached && cached.seq === seq) return cached.items;
      const items = projectConversation(events, CONVERSATION_LIMIT);
      conversationCache.set(sessionId, { seq, items });
      return items;
    } catch (error) {
      if (cached) return cached.items;
      throw codedError('conversation-unavailable', `读取小助对话失败：${messageOf(error)}`);
    }
  }

  function decorateTasks(list) {
    const titles = new Map(runtime.workspaceTitles ?? []);
    return list.map((task) => ({
      ...task,
      projectTitle: titles.get(task.workspaceId) ?? task.projectPath ?? task.workspaceId,
    }));
  }

  async function handleSnapshot(body) {
    const scope = runtime.leaders.normalizeScope(body?.scope);
    // 轻量对账：避免面板显示幽灵「运行中」；节流到 3 秒一次
    if (runtime.tasks?.reconcile) {
      const timestamp = Date.now();
      if (timestamp - lastReconcileAt > 3000) {
        lastReconcileAt = timestamp;
        try {
          await runtime.tasks.reconcile();
        } catch (error) {
          runtime.logger?.warn?.(`[devassistant] 任务对账失败：${messageOf(error)}`);
        }
      }
    }
    const settings = runtime.settings.read();
    const list = await workspaces();
    const titleMap = new Map(list.map((workspace) => [workspace.id, workspace.title]));
    runtime.workspaceTitles = [...titleMap.entries()];

    let leader = null;
    let leaderError = null;
    try {
      leader = await runtime.leaders.ensure(scope);
    } catch (error) {
      leaderError = { code: error?.code ?? 'leader-unavailable', message: messageOf(error) };
    }

    const project = scope.kind === 'project' ? list.find((workspace) => workspace.id === scope.workspaceId) ?? null : null;
    if (scope.kind === 'project' && !project && !leaderError) {
      leaderError = { code: 'workspace-not-found', message: `项目不存在或已被移除：${scope.workspaceId}` };
    }

    let leaderRunning = false;
    let conversation = [];
    if (leader?.sessionId) {
      const entry = await sessionEntry(leader.sessionId);
      leaderRunning = entry?.running === true;
      try {
        conversation = await conversationOf(leader.sessionId);
      } catch (error) {
        if (!leaderError) leaderError = { code: error?.code ?? 'conversation-unavailable', message: messageOf(error) };
      }
    }

    const tasks = decorateTasks(runtime.tasks.snapshot(scope));
    return {
      ok: true,
      scope:
        scope.kind === 'global'
          ? { kind: 'global', title: '全局', workspaceId: leader?.workspaceId ?? runtime.leaders.getGlobalWorkspaceId() ?? null }
          : { kind: 'project', workspaceId: scope.workspaceId, title: project?.title ?? '' },
      /** 0.2.5：两个范围入口是否开启。至少一个为真；全部关闭时 Client 显示「全部隐藏」提示条。 */
      enabled: scopeFlags(settings),
      leader: {
        sessionId: leader?.sessionId ?? null,
        workspaceId: leader?.workspaceId ?? null,
        running: leaderRunning,
        error: leaderError,
      },
      project: project ? { id: project.id, title: project.title, path: project.path } : null,
      conversation,
      tasks,
      counts: runtime.tasks.badge(),
      /** 0.3.0：本次范围的状态分组计数（已完成 / 进行中 / 等你处理 / 失败 / 已停止）。 */
      taskCounts: runtime.tasks.countsOf(scope),
      settings,
      presets: runtime.settings.presets(),
      globalWorkspaceId: runtime.leaders.getGlobalWorkspaceId(),
      leaders: leaderSessionIds(),
      workspaces: list,
      capabilities: runtime.capabilities,
    };
  }

  async function handleSend(body) {
    const text = String(body?.text ?? '').trim();
    if (!text) throw codedError('bad-request', 'text 不能为空');
    if (text.length > 20000) throw codedError('bad-request', 'text 过长（上限 20000 字）');
    const scope = runtime.leaders.normalizeScope(body?.scope);
    const leader = await runtime.leaders.ensure(scope);
    // 面板发消息前，把离线期间攒下的任务结果重新入队汇报
    try {
      runtime.tasks.retryPendingReports?.();
    } catch (error) {
      runtime.logger?.warn?.(`[devassistant] 重试未汇报任务失败：${messageOf(error)}`);
    }
    await runtime.sessionController.prompt(
      {
        requestId: randomId('devassistant-panel-'),
        sessionId: leader.sessionId,
        mode: 'queue',
        content: [{ type: 'text', text }],
      },
      new AbortController().signal,
    );
    return { ok: true, leaderSessionId: leader.sessionId };
  }

  async function handleSettings(body) {
    const hasPatch = body && Object.prototype.hasOwnProperty.call(body, 'patch');
    let settings = runtime.settings.read();
    if (hasPatch) {
      if (!body.patch || typeof body.patch !== 'object' || Array.isArray(body.patch)) {
        throw codedError('bad-request', 'patch 必须是对象');
      }
      settings = runtime.settings.patch(body.patch);
    }
    return { ok: true, settings, presets: runtime.settings.presets(), enabled: scopeFlags(settings) };
  }

  /**
   * 0.3.0：任务卡的「操作」统一入口。
   * - cancel：取消执行会话（原有）
   * - rework：向执行会话追加纠错/返工指令（复用同一会话）
   * - redispatch：旧任务停止 + 新建执行会话重新派活
   * - hide / unhide：在任务板默认视图里隐藏 / 恢复（数据保留）
   */
  async function handleTask(body) {
    const taskId = String(body?.taskId ?? '').trim();
    const action = String(body?.action ?? '').trim();
    if (!taskId) throw codedError('bad-request', 'taskId 不能为空');
    if (action === 'cancel') {
      const result = await runtime.tasks.cancelTask(taskId);
      if (!result.ok) throw codedError(result.error === '任务不存在' ? 'task-not-found' : 'task-action-failed', result.error);
      return { ok: true, taskId, action };
    }
    if (action === 'rework') {
      const instructions = body?.instructions ?? body?.message ?? '';
      if (!String(instructions).trim()) throw codedError('bad-request', '请填写纠错指令');
      const result = await runtime.tasks.reworkTask(taskId, instructions, body?.mode === 'steer' ? 'steer' : 'queue');
      if (!result.ok) throw codedError(result.error === '任务不存在' ? 'task-not-found' : 'task-action-failed', result.error);
      return { ok: true, taskId, action, reworkCount: result.reworkCount ?? 0 };
    }
    if (action === 'redispatch') {
      const result = await runtime.tasks.redispatchTask(taskId, body?.instructions ?? body?.message ?? '');
      if (!result.ok) throw codedError(result.error === '任务不存在' ? 'task-not-found' : 'task-action-failed', result.error);
      return { ok: true, oldTaskId: taskId, taskId: result.taskId, action, sessionId: result.sessionId ?? null };
    }
    if (action === 'hide' || action === 'unhide') {
      const result = runtime.tasks.setHidden(taskId, action === 'hide');
      if (!result.ok) throw codedError('task-not-found', result.error);
      return { ok: true, taskId, action, hidden: result.hidden };
    }
    throw codedError('bad-request', `不支持的 action：${action || '(空)'}（支持 cancel / rework / redispatch / hide / unhide）`);
  }

  async function handleBadge() {
    const list = await workspaces();
    runtime.workspaceTitles = list.map((workspace) => [workspace.id, workspace.title]);
    return {
      ok: true,
      ...runtime.tasks.badge(),
      globalWorkspaceId: runtime.leaders.getGlobalWorkspaceId(),
      leaders: leaderSessionIds(),
      workspaces: list,
    };
  }

  return [
    { path: '/api/devassistant/snapshot', handle: handleSnapshot },
    { path: '/api/devassistant/send', handle: handleSend },
    { path: '/api/devassistant/settings', handle: handleSettings },
    { path: '/api/devassistant/task', handle: handleTask },
    { path: '/api/devassistant/badge', handle: handleBadge },
    // 0.2.5：插件列表桥（GET，只回包元数据）+ 机器人图标（GET，给插件列表条目用）
    { path: '/api/devassistant/plugin-meta', method: 'GET', handle: (body) => handlePluginMeta(body) },
    { path: '/api/devassistant/icon', method: 'GET', raw: true, handle: () => iconResponse() },
  ];
}

function handlePluginMeta(body) {
  // invoke() 把 GET 查询串归一成 body.query（{ pluginId }），这里只认自己的包
  const pluginId = String(body?.pluginId ?? body?.id ?? 'dsh-dev-assistant').trim();
  if (pluginId !== 'dsh-dev-assistant' && pluginId !== 'devassistant') {
    throw codedError('not-found', `未找到插件：${pluginId}`);
  }
  return pluginMetaFrom({ url: `?pluginId=${pluginId}` }) ?? { ok: true, packageName: 'dsh-dev-assistant', version: null, description: null };
}
function iconResponse() {
  const headers = { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'max-age=3600' };
  if (typeof Response === 'function') {
    return new Response(PLUGIN_LIST_ICON_SVG, { status: 200, headers });
  }
  return { status: 200, headers, body: PLUGIN_LIST_ICON_SVG };
}

async function invoke(entry, request) {
  try {
    if (entry.raw) return entry.handle();
    let body = await readBody(request);
    // 0.2.5：GET 路由（plugin-meta）把查询串归一进 body，方便统一 handle(body)。
    if (entry.method === 'GET') {
      try {
        const parsed = new URL(typeof request?.url === 'string' ? request.url : '/', 'http://localhost');
        const query = {};
        for (const [key, value] of parsed.searchParams.entries()) query[key] = value;
        body = { ...body, ...query, query };
      } catch {
        /* keep body */
      }
    }
    const payload = await entry.handle(body);
    return jsonResponse(200, payload);
  } catch (error) {
    const code = error?.code ?? 'internal';
    return jsonResponse(statusForCode(code), {
      ok: false,
      error: { code, message: messageOf(error) },
    });
  }
}

export function registerRoutes(connection, runtime, logger = console) {
  const fetcher = connection?.fetch;
  const register = fetcher?.register;
  if (typeof register !== 'function') {
    try {
      logger?.warn?.('[devassistant] 缺少 connection.fetch.register，面板路由不可用');
    } catch {
      /* ignore */
    }
    return () => {};
  }
  // ConnectionFetchRoute shape: { path, methods, requestBody, fetch }.
  // The command's handler receives a web Request and must return a Response.
  const disposers = [];
  for (const entry of createDevAssistantRoutes(runtime)) {
    try {
      const methods = Array.isArray(entry.methods) ? entry.methods : entry.method === 'GET' ? ['GET'] : ['POST'];
      const options = { path: entry.path, methods, requestBody: 'buffered', fetch: (request) => invoke(entry, request) };
      const disposer = register.call(fetcher, options);
      if (typeof disposer === 'function') disposers.push(disposer);
    } catch (error) {
      try {
        logger?.warn?.(`[devassistant] 注册路由 ${entry.path} 失败：${messageOf(error)}`);
      } catch {
        /* ignore */
      }
    }
  }
  return () => {
    for (const disposer of disposers) {
      try {
        disposer();
      } catch {
        /* ignore */
      }
    }
  };
}

export { jsonResponse, readBody, invoke, statusForCode, scopeFlags, pluginMetaFrom };
