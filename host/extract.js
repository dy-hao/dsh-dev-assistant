/**
 * 纯函数：从会话事件/检查结果里抽取文本、产物、状态、对话投影。
 * 本模块不碰文件系统与网络，便于 node:test 直接覆盖。
 */
import { createHash, randomUUID } from 'node:crypto';

const MAX_TEXT = 4000;

export function randomId(prefix = 'devassistant_') {
  return `${prefix}${randomUUID().replaceAll('-', '').slice(0, 16)}`;
}

/** 兼容 string / content blocks / 嵌套 message。 */
export function textOf(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => textOf(part))
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  if (typeof content === 'object') {
    // DSH 的 assistant content 同时含 text / reasoning / tool-call 等块。
    // 只取用户可见的 text；reasoning 是模型内部思考，不能投影进小助的对话、
    // 任务摘要或任务卡。真实事件里块标记字段是 kind（旧测试/旧版本里也用 type）。
    const kind = typeof content.kind === 'string' ? content.kind : typeof content.type === 'string' ? content.type : '';
    if (kind && kind !== 'text') return '';
    if (typeof content.text === 'string') return content.text;
    if (typeof content.content !== 'undefined') return textOf(content.content);
    if (typeof content.value === 'string') return content.value;
  }
  return '';
}

export function eventType(event) {
  if (!event || typeof event !== 'object') return '';
  return String(event.type ?? event.kind ?? event.event?.type ?? event.event?.kind ?? '');
}

/** 事件的 sessionId，兼容 {sessionId}、{session:{id}}、待审批/提问请求的 {agent:{id}}。 */
export function sessionIdOf(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const direct =
    payload.sessionId ??
    payload.session_id ??
    payload.session?.sessionId ??
    payload.session?.id ??
    payload.session?.session?.id ??
    payload.agent?.session?.id ??
    payload.agent?.sessionId ??
    payload.agent?.id;
  if (direct) return String(direct);
  if (payload.session && typeof payload.session === 'string') return payload.session;
  return '';
}

export function requestIdOf(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const direct = payload.requestId ?? payload.request_id ?? payload.id ?? payload.request?.id;
  return direct ? String(direct) : '';
}

export function sourceOf(event) {
  return event?.source ?? event?.data?.source ?? event?.payload?.source ?? null;
}

export function isUserSourcedMessage(event) {
  const source = sourceOf(event);
  if (!source) return true;
  return source.kind === 'user' || source.type === 'user';
}

/** 从多种可能的事件形状里取文本。 */
export function eventText(event) {
  if (!event || typeof event !== 'object') return '';
  const candidates = [
    event.text,
    event.content,
    event.message?.content,
    event.data?.text,
    event.data?.content,
    event.data?.message?.content,
    event.payload?.content,
    event.payload?.text,
  ];
  for (const candidate of candidates) {
    const text = textOf(candidate);
    if (text) return text.slice(0, MAX_TEXT);
  }
  return '';
}

export function isAssistantEvent(event) {
  return /^assistant\/(message|text|delta)$/.test(eventType(event));
}

export function isUserEvent(event) {
  return /^user\/(message|input)$/.test(eventType(event));
}

/** 归一化 inspect() / list() 的返回，拿到事件数组。 */
export function eventsOf(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  if (typeof value !== 'object') return [];
  if (Array.isArray(value.events)) return value.events;
  if (Array.isArray(value.messages)) {
    return value.messages.map((message) => ({
      type: message?.role === 'assistant' ? 'assistant/message' : 'user/message',
      content: message?.content,
      source: message?.source,
      seq: message?.seq ?? message?.id,
    }));
  }
  if (Array.isArray(value.log)) return value.log;
  if (Array.isArray(value.items)) return value.items;
  return [];
}

export function extractLastAssistantText(events) {
  const list = Array.isArray(events) ? events : eventsOf(events);
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (!isAssistantEvent(list[i])) continue;
    const text = eventText(list[i]).trim();
    if (text) return text;
  }
  return '';
}

export function extractLastTurnEnd(events) {
  const list = Array.isArray(events) ? events : eventsOf(events);
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (eventType(list[i]) !== 'turn/end') continue;
    return normalizeTurnReason(list[i]?.reason ?? list[i]?.data?.reason ?? list[i]?.payload?.reason);
  }
  return null;
}

function normalizeDeliverable(item) {
  if (!item) return null;
  if (typeof item === 'string') return item.trim() ? { path: item.trim(), description: '' } : null;
  const filePath = item.path ?? item.absolutePath ?? item.file ?? item.filePath ?? item.uri;
  if (!filePath || typeof filePath !== 'string') return null;
  return { path: filePath, description: String(item.description ?? item.title ?? item.note ?? '') };
}

/** 收集事件里的 deliverables/presented，按 path 去重。 */
export function extractDeliverables(events, limit = 20) {
  const list = Array.isArray(events) ? events : eventsOf(events);
  const out = [];
  const seen = new Set();
  for (const event of list) {
    const type = eventType(event);
    if (type && type !== 'deliverables/presented' && type !== 'deliverable/presented') continue;
    // Real DSH `deliverables/presented` events carry the file list in `data.files`.
    const raw = event?.data?.files ?? event?.files ?? event?.deliverables ?? event?.data?.deliverables ?? event?.data?.presented ?? event?.presented ?? [];
    const items = Array.isArray(raw) ? raw : raw ? [raw] : [];
    for (const rawItem of items) {
      const item = normalizeDeliverable(rawItem);
      if (!item || seen.has(item.path)) continue;
      seen.add(item.path);
      out.push(item);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

export function normalizeTurnReason(reason) {
  if (reason == null) return 'completed';
  if (typeof reason === 'string') return reason.toLowerCase();
  const value = reason.kind ?? reason.reason ?? reason.type ?? reason.name ?? '';
  return String(value || 'completed').toLowerCase();
}

/** completed → done；aborted* → cancelled；其余（error/max-tokens/blocked/forked…）→ failed。 */
export function turnEndStatus(reason) {
  const normalized = normalizeTurnReason(reason);
  if (normalized.startsWith('abort')) return 'cancelled';
  if (['completed', 'complete', 'success', 'done', 'ok'].includes(normalized)) return 'done';
  return 'failed';
}

export function errorTextOf(event) {
  const candidates = [
    event?.data?.reason?.error?.message,
    event?.reason?.error?.message,
    event?.error?.message,
    event?.data?.error?.message,
    event?.payload?.error?.message,
    typeof event?.error === 'string' ? event.error : '',
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim().slice(0, 500);
  }
  return '';
}

/** 面板对话投影：只保留用户（source.kind === 'user'）与 assistant 文本。 */
export function projectConversation(events, limit = 40) {
  const list = Array.isArray(events) ? events : eventsOf(events);
  const projected = [];
  list.forEach((event, index) => {
    const type = eventType(event);
    if (isUserEvent(event)) {
      if (!isUserSourcedMessage(event)) return;
      const text = eventText(event).trim();
      if (!text) return;
      projected.push({ role: 'user', text, seq: Number(event?.seq ?? index), at: Number(event?.time ?? event?.at ?? event?.timestamp ?? 0) });
      return;
    }
    if (isAssistantEvent(event)) {
      const text = eventText(event).trim();
      if (!text) return;
      projected.push({ role: 'assistant', text, seq: Number(event?.seq ?? index), at: Number(event?.time ?? event?.at ?? event?.timestamp ?? 0) });
    }
  });
  return projected.slice(-Math.max(1, limit));
}

export function truncate(text, max = 400) {
  const value = String(text ?? '').replace(/\s+\n/g, '\n').trim();
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1))}…`;
}

export function truncateTitle(title, max = 60) {
  const value = String(title ?? '').replace(/\s+/g, ' ').trim();
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;
}

export function hashPrompt(prompt) {
  return createHash('sha256').update(String(prompt ?? '')).digest('hex').slice(0, 16);
}

export function messageOf(error) {
  if (!error) return '未知错误';
  if (typeof error === 'string') return error;
  return String(error.message ?? error.error ?? error.code ?? error);
}

/** 带 code 的错误，路由据此返回结构化错误码。 */
export function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
