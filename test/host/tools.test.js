import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createJsonStore } from '../../host/store.js';
import { createLeadersService } from '../../host/leaders.js';
import {
  agentHasTool,
  createToolDefinitions,
  normalizeDrafts,
  resolveCreateTarget,
  restrictInteractiveTools,
  validateMemoryArgs,
} from '../../host/tools.js';
import { createFakeDsh, createTaskHarness, createTestLogger, createTestPaths } from './support/fake.js';

function parse(result) {
  assert.ok(result?.content?.[0]?.text, '工具应返回文本结果');
  return JSON.parse(result.content[0].text);
}

function setup(role = 'project', settings = {}) {
  const fake = createFakeDsh();
  const paths = createTestPaths('devassistant-tools-');
  const logger = createTestLogger();
  const ws = fake.addWorkspace({ title: 'Proj', path: '/tmp/proj' });
  const other = fake.addWorkspace({ title: 'Other', path: '/tmp/other' });
  const leaders = createLeadersService({
    store: createJsonStore({ file: paths.leadersFile, defaults: {}, logger }),
    workspaceRegistry: fake.services.workspaceRegistry,
    sessionController: fake.services.sessionController,
    logger,
    homeDir: paths.home,
  });
  const harness = createTaskHarness({ fake, paths });
  const definitions = createToolDefinitions({
    role: { role, workspaceId: role === 'project' ? ws : undefined, sessionId: 'leader1' },
    paths,
    tasks: harness.tasks,
    leaders,
    sessionController: fake.services.sessionController,
    agents: fake.services.agents,
    permissionPresets: fake.services.permissionPresets,
    settingsService: {
      read: () => ({ workerPermissionPreset: '', notifyLeaderOnTaskEnd: true, ...settings }),
    },
    logger,
  });
  const tool = (name) => definitions.find((item) => item.name === name);
  return { fake, paths, ws, other, leaders, harness, definitions, tool };
}

test('normalizeDrafts 校验 title/prompt 与数量上限', () => {
  assert.equal(normalizeDrafts({}).ok, false);
  assert.equal(normalizeDrafts({ tasks: [] }).ok, false);
  assert.equal(normalizeDrafts({ tasks: [{ title: 'a' }] }).ok, false);
  assert.equal(normalizeDrafts({ tasks: [{ prompt: 'p' }] }).ok, false);
  const okResult = normalizeDrafts({ tasks: [{ title: '  T  ', prompt: ' do ' }] });
  assert.deepEqual(okResult.items, [{ title: 'T', prompt: 'do', understanding: '' }]);
  const tooMany = normalizeDrafts({ tasks: Array.from({ length: 9 }, (_, index) => ({ title: `t${index}`, prompt: 'p' })) });
  assert.equal(tooMany.ok, false);
});

test('normalizeDrafts 保留并规范化 understanding', () => {
  const normalized = normalizeDrafts({
    tasks: [{ title: 'T', prompt: 'P', understanding: '  目标：A\n范围：B  ' }],
  });
  assert.equal(normalized.ok, true);
  assert.equal(normalized.items[0].understanding, '目标：A 范围：B');
  const long = normalizeDrafts({ tasks: [{ title: 'T', prompt: 'P', understanding: 'x'.repeat(500) }] });
  assert.equal(long.ok, true);
  assert.equal(long.items[0].understanding.length, 400);
  const missing = normalizeDrafts({ tasks: [{ title: 'T', prompt: 'P' }] });
  assert.equal(missing.ok, true);
  assert.equal(missing.items[0].understanding, '');
});

test('resolveCreateTarget：项目不越权、全局必须给 workspaceId', () => {
  assert.deepEqual(resolveCreateTarget({}, { role: 'project', workspaceId: 'w1' }), { ok: true, workspaceId: 'w1' });
  assert.equal(resolveCreateTarget({ workspaceId: 'w2' }, { role: 'project', workspaceId: 'w1' }).ok, false);
  assert.equal(resolveCreateTarget({}, { role: 'global' }).ok, false);
  assert.deepEqual(resolveCreateTarget({ workspaceId: 'w2' }, { role: 'global' }), { ok: true, workspaceId: 'w2' });
});

test('validateMemoryArgs 只允许 read/append 与固定 scope', () => {
  assert.equal(validateMemoryArgs({ action: 'read' }).ok, true);
  assert.equal(validateMemoryArgs({ action: 'append' }).ok, false);
  assert.equal(validateMemoryArgs({ action: 'append', text: 'x' }).scope, 'memory');
  assert.equal(validateMemoryArgs({ action: 'append', text: 'x', file: 'user' }).scope, 'user');
  assert.equal(validateMemoryArgs({ action: 'append', text: 'x', scope: 'project' }).scope, 'project');
  assert.equal(validateMemoryArgs({ action: 'append', text: 'x', scope: 'daily' }).scope, 'daily');
  assert.equal(validateMemoryArgs({ action: 'delete' }).ok, false);
  // 项目角色：只能写项目记忆和每日日志
  assert.equal(validateMemoryArgs({ action: 'append', text: 'x', scope: 'user' }, { role: 'project', workspaceId: 'w1' }).ok, false);
  assert.equal(validateMemoryArgs({ action: 'append', text: 'x', scope: 'memory' }, { role: 'project', workspaceId: 'w1' }).ok, false);
  assert.equal(validateMemoryArgs({ action: 'append', text: 'x', scope: 'project' }, { role: 'project', workspaceId: 'w1' }).ok, true);
});

test('小助工具集：全局与项目各 8 个，devassistant_memory 都有（作用域受限）', () => {
  const project = setup('project');
  assert.equal(project.definitions.length, 8);
  assert.ok(project.tool('devassistant_memory'));
  assert.deepEqual(
    project.definitions.map((item) => item.name).sort(),
    [
      'devassistant_memory',
      'devassistant_session_read',
      'devassistant_session_search',
      'devassistant_task_cancel',
      'devassistant_task_create',
      'devassistant_task_followup',
      'devassistant_task_list',
      'devassistant_workspace_list',
    ],
  );

  const globalScope = setup('global');
  assert.equal(globalScope.definitions.length, 8);
  assert.ok(globalScope.tool('devassistant_memory'));
});

test('workspace_list 只返回本项目的项目（项目角色）', async () => {
  const ctx = setup('project');
  const payload = parse(await ctx.tool('devassistant_workspace_list').execute({}));
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.workspaces.map((item) => item.id), [ctx.ws]);
});

test('task_create：项目助理跨项目被拒绝，本项目成功并立即投喂', async () => {
  const ctx = setup('project');
  const denied = await ctx.tool('devassistant_task_create').execute({
    workspaceId: ctx.other,
    tasks: [{ title: 'A', prompt: 'pa' }],
  });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /只能在本项目/);

  const created = parse(
    await ctx.tool('devassistant_task_create').execute({ tasks: [{ title: 'A', prompt: 'pa' }] }),
  );
  assert.equal(created.ok, true);
  assert.equal(created.created.length, 1);
  assert.equal(ctx.fake.state.prompts.length, 1);
  assert.equal(ctx.fake.state.sessions.size, 1);
  assert.equal(ctx.fake.state.sessions.get(created.created[0].sessionId).workspaceId, ctx.ws);
});

test('0.2.7 task_create：默认继承 leader 当前权限，设置页显式预设覆盖', async () => {
  const lead = setup('project');
  lead.fake.configurePermissionPresets(['workspace-write', 'danger-full-access'], { defaultPreset: 'workspace-write' });
  lead.fake.addSession({ id: 'leader1', title: '小助' });
  lead.fake.setPermission('leader1', { preset: 'danger-full-access' });
  const inherited = parse(
    await lead.tool('devassistant_task_create').execute({ tasks: [{ title: 'A', prompt: 'pa' }] }),
  );
  assert.equal(inherited.ok, true);
  assert.equal(lead.fake.permissionOf(inherited.created[0].sessionId).sandbox, 'danger-full-access');

  const override = setup('project', { workerPermissionPreset: 'workspace-write' });
  override.fake.configurePermissionPresets(['workspace-write', 'danger-full-access'], { defaultPreset: 'workspace-write' });
  override.fake.addSession({ id: 'leader1', title: '小助' });
  override.fake.setPermission('leader1', { preset: 'danger-full-access' });
  const overridden = parse(
    await override.tool('devassistant_task_create').execute({ tasks: [{ title: 'A', prompt: 'pa' }] }),
  );
  assert.equal(overridden.ok, true);
  assert.equal(override.fake.permissionOf(overridden.created[0].sessionId).sandbox, 'workspace-write');
});

test('task_create：全局助理必须指定存在的 workspaceId', async () => {
  const ctx = setup('global');
  const missing = await ctx.tool('devassistant_task_create').execute({ tasks: [{ title: 'A', prompt: 'pa' }] });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /必须指定 workspaceId/);

  const unknown = await ctx.tool('devassistant_task_create').execute({
    workspaceId: 'ws_missing',
    tasks: [{ title: 'A', prompt: 'pa' }],
  });
  assert.equal(unknown.isError, true);

  const created = parse(
    await ctx.tool('devassistant_task_create').execute({ workspaceId: ctx.other, tasks: [{ title: 'A', prompt: 'pa' }] }),
  );
  assert.equal(created.ok, true);
  assert.equal(ctx.fake.state.sessions.get(created.created[0].sessionId).workspaceId, ctx.other);
});

test('task_list / task_followup / task_cancel 的可见性', async () => {
  const ctx = setup('project');
  await ctx.harness.tasks.createTasks({
    leaderSessionId: 'leader1',
    scope: 'project',
    workspaceId: ctx.other,
    drafts: [{ title: 'OtherTask', prompt: 'p' }],
  });
  await ctx.harness.tasks.createTasks({
    leaderSessionId: 'leader1',
    scope: 'project',
    workspaceId: ctx.ws,
    drafts: [{ title: 'Mine', prompt: 'p' }],
  });

  const listed = parse(await ctx.tool('devassistant_task_list').execute({}));
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.tasks.map((item) => item.title), ['Mine']);

  const otherTask = ctx.harness.tasks.all().find((item) => item.title === 'OtherTask');
  const denied = await ctx.tool('devassistant_task_cancel').execute({ taskId: otherTask.id });
  assert.equal(denied.isError, true);

  const mine = ctx.harness.tasks.all().find((item) => item.title === 'Mine');
  const followed = parse(await ctx.tool('devassistant_task_followup').execute({ taskId: mine.id, message: '继续' }));
  assert.equal(followed.ok, true);
});

test('session_search 返回命中，空查询报错', async () => {
  const ctx = setup('project');
  const empty = await ctx.tool('devassistant_session_search').execute({ query: '' });
  assert.equal(empty.isError, true);

  const sid = ctx.fake.addSession({ title: '登录修复', workspaceId: ctx.ws });
  ctx.fake.state.searchResults = [{ sessionId: sid, snippet: '改了 auth' }];
  const payload = parse(await ctx.tool('devassistant_session_search').execute({ query: '登录' }));
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.hits, [{ sessionId: sid, title: '登录修复', excerpt: '改了 auth' }]);
});

test('session_read 返回最近消息', async () => {
  const ctx = setup('project');
  const sid = ctx.fake.addSession({ title: 'existing', workspaceId: ctx.ws });
  ctx.fake.pushEvent(sid, { type: 'user/message', content: '问题', source: { kind: 'user' } });
  ctx.fake.pushEvent(sid, { type: 'assistant/message', content: '回答' });

  const payload = parse(await ctx.tool('devassistant_session_read').execute({ sessionId: sid }));
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.messages.map((item) => item.text), ['问题', '回答']);

  const filtered = parse(await ctx.tool('devassistant_session_read').execute({ sessionId: sid, query: '回答' }));
  assert.deepEqual(filtered.messages.map((item) => item.text), ['回答']);
});

test('0.2.6 交互工具 guard：只放行 ask_user_question，审批/旧版交互名继续拒绝', () => {
  let guard;
  const agentCtx = {
    tools: {
      guard(fn) {
        guard = fn;
        return () => {};
      },
    },
  };
  assert.equal(restrictInteractiveTools(agentCtx), true);
  assert.equal(typeof guard, 'function');
  assert.equal(guard({ name: 'ask_user_question' }), undefined);
  assert.equal(guard({ name: 'read' }), undefined);
  assert.match(guard({ name: 'request_approval' }), /不能调用/);
  assert.match(guard({ name: 'confirm_action' }), /不能调用/);
  assert.match(guard({ name: 'request_approval' }), /当前会话生效的策略/);
  assert.match(guard({ name: 'ask_user' }), /不能调用/);
  assert.match(guard({ name: 'user_questions' }), /不能调用/);
  assert.match(guard({ name: 'request_user_input' }), /不能调用/);
});

test('0.2.6 agentHasTool：按 agent 作用域探测，探测不到时 fail closed', () => {
  const scope = { visible: new Map([['ask_user_question', {}]]) };
  assert.equal(agentHasTool({ get: (name, agent) => (name === 'ask_user_question' && agent === 'agent-1' ? {} : undefined) }, 'agent-1', 'ask_user_question'), true);
  assert.equal(agentHasTool({ get: () => undefined, view: () => scope }, 'agent-1', 'ask_user_question'), true);
  assert.equal(agentHasTool({ get: () => undefined }, 'agent-1', 'ask_user_question'), false);
  assert.equal(agentHasTool({}, 'agent-1', 'ask_user_question'), false);
  assert.equal(agentHasTool(null, 'agent-1', 'ask_user_question'), false);
});

test('memory 工具读写固定文件，路径不可越界', async () => {
  const ctx = setup('global');
  const read = parse(await ctx.tool('devassistant_memory').execute({ action: 'read' }));
  assert.equal(read.ok, true);
  assert.equal(read.scope, 'memory');
  assert.equal(read.content, '');

  const appended = parse(await ctx.tool('devassistant_memory').execute({ action: 'append', text: '用户偏好中文', file: 'user' }));
  assert.equal(appended.ok, true);
  assert.equal(appended.scope, 'user');
  assert.equal(fs.readFileSync(ctx.paths.userFile, 'utf8').trim(), '- 用户偏好中文');

  const after = parse(await ctx.tool('devassistant_memory').execute({ action: 'read', scope: 'user' }));
  assert.match(after.content, /用户偏好中文/);

  const daily = parse(await ctx.tool('devassistant_memory').execute({ action: 'append', text: '今天做了什么', scope: 'daily' }));
  assert.equal(daily.ok, true);
  assert.match(daily.appended, /daily\//);
});
