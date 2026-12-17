/**
 * 记忆存储：三层
 *   - user    ：全局用户偏好         <base>/home/USER.md
 *   - memory  ：全局跨项目记忆       <base>/home/MEMORY.md
 *   - project ：项目记忆             <base>/projects/<workspaceId>/MEMORY.md
 *   - daily   ：每日日志             <base>/daily/<YYYY-MM-DD>.md
 * 路径固定，做越界校验；读写都只碰这些文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { messageOf } from './extract.js';

export const MEMORY_SCOPES = ['user', 'memory', 'project', 'daily'];
const LIMITS = { read: 8000, append: 4000 };

function safeSegment(value) {
  return String(value ?? '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || '_';
}

export function memoryPaths(paths, workspaceId) {
  return {
    user: paths.userFile,
    memory: paths.memoryFile,
    project: path.join(paths.base, 'projects', safeSegment(workspaceId), 'MEMORY.md'),
    daily: path.join(paths.base, 'daily', `${new Date().toISOString().slice(0, 10)}.md`),
  };
}

/** 校验 memory 工具参数；返回 { ok, scope, action, text } 或 { ok:false, error }。 */
export function validateMemoryArgs(args, role = { role: 'global' }) {
  const action = args?.action === 'append' ? 'append' : args?.action === 'read' ? 'read' : '';
  if (!action) return { ok: false, error: 'action 必须是 read 或 append' };
  const explicit = typeof args?.file === 'string' || typeof args?.scope === 'string';
  const requested = explicit
    ? typeof args?.file === 'string'
      ? args.file
      : args.scope
    : role?.role === 'project'
      ? 'project'
      : 'memory';
  const scope = requested === 'user' ? 'user' : requested === 'project' ? 'project' : requested === 'daily' ? 'daily' : 'memory';
  if (scope !== 'memory' && scope !== 'user' && scope !== 'daily' && scope !== 'project') {
    return { ok: false, error: `scope 必须是 ${MEMORY_SCOPES.join(' / ')}` };
  }
  if (role?.role === 'project' && (scope === 'memory' || scope === 'user')) {
    // 项目助理有自己的项目记忆；全局的 USER/MEMORY 不给它写。
    if (scope === 'user') return { ok: false, error: '项目小助只能写项目记忆或每日日志' };
    if (scope === 'memory') return { ok: false, error: '项目小助只能写项目记忆或每日日志（用 scope: "project"）' };
  }
  if (action === 'append') {
    const text = String(args?.text ?? '').trim();
    if (!text) return { ok: false, error: 'append 需要非空 text' };
    if (text.length > LIMITS.append) return { ok: false, error: `text 过长（上限 ${LIMITS.append} 字）` };
    return { ok: true, action, scope, text };
  }
  return { ok: true, action, scope };
}

function resolveFile(paths, scope, workspaceId) {
  const all = memoryPaths(paths, workspaceId);
  const file = all[scope];
  if (!file) throw new Error(`未知记忆 scope：${scope}`);
  // 防御性越界检查：所有目标必须在数据目录内。
  const base = path.resolve(paths.base);
  const resolved = path.resolve(file);
  const rel = path.relative(base, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('记忆路径越界');
  return resolved;
}

export function readMemory(paths, scope, workspaceId) {
  const file = resolveFile(paths, scope, workspaceId);
  try {
    return fs.readFileSync(file, 'utf8').slice(0, LIMITS.read);
  } catch (error) {
    if (error?.code === 'ENOENT') return '';
    throw error;
  }
}

export function appendMemory(paths, scope, workspaceId, text) {
  const file = resolveFile(paths, scope, workspaceId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const stamp = new Date().toISOString().slice(0, 10);
  const line = scope === 'daily' ? `- [${stamp} ${new Date().toTimeString().slice(0, 5)}] ${text}` : `- ${text}`;
  fs.appendFileSync(file, `${line}\n`, 'utf8');
  return { file: path.relative(path.resolve(paths.base), file).replaceAll('\\', '/'), text: line };
}

export function describeMemoryError(error) {
  return `读写记忆失败：${messageOf(error)}`;
}
