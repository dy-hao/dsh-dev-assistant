import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { flush, createRuntimeHarness } from './support/fake.js';
import { readBody, statusForCode } from '../../host/routes.js';

test('snapshot：懒创建全局小助会话并返回面板所需数据', async () => {
  const { fake } = await createRuntimeHarness();
  const result = await fake.callRoute('/api/devassistant/snapshot', { scope: { kind: 'global' } });

  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true);
  assert.equal(result.body.scope.kind, 'global');
  assert.ok(result.body.leader.sessionId);
  assert.equal(result.body.leader.error, null);
  assert.equal(result.body.leader.running, false);
  assert.deepEqual(result.body.conversation, []);
  assert.deepEqual(result.body.tasks, []);
  assert.equal(result.body.settings.notifyLeaderOnTaskEnd, true);
  assert.equal(result.body.settings.interceptWorkspaceClicks, true);
  assert.equal(result.body.capabilities.sessions, true);
  assert.equal(result.body.globalWorkspaceId, result.body.leader.workspaceId);
  assert.equal(fake.state.sessions.size, 1);
  assert.equal(fake.logger.warnings.length, 0);
});

test('snapshot：全局工作区 id 被当成项目传入时归一化为全局', async () => {
  const { fake } = await createRuntimeHarness();
  const first = await fake.callRoute('/api/devassistant/snapshot', { scope: { kind: 'global' } });
  const result = await fake.callRoute('/api/devassistant/snapshot', {
    scope: { kind: 'project', workspaceId: first.body.globalWorkspaceId },
  });
  assert.equal(result.body.scope.kind, 'global');
  assert.equal(result.body.leader.sessionId, first.body.leader.sessionId);
});

test('snapshot：项目范围创建项目小助并返回项目信息', async () => {
  const { fake } = await createRuntimeHarness({ workspaces: [{ id: 'ws_demo', title: 'Demo', path: '/tmp/demo' }] });
  const result = await fake.callRoute('/api/devassistant/snapshot', {
    scope: { kind: 'project', workspaceId: 'ws_demo' },
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.scope.kind, 'project');
  assert.equal(result.body.scope.title, 'Demo');
  assert.equal(result.body.project.path, '/tmp/demo');
  assert.ok(result.body.leader.sessionId);
  assert.equal(fake.state.sessions.get(result.body.leader.sessionId).workspaceId, 'ws_demo');
});

test('snapshot：项目不存在时返回可读的 leader.error，而不是空响应', async () => {
  const { fake } = await createRuntimeHarness();
  const result = await fake.callRoute('/api/devassistant/snapshot', {
    scope: { kind: 'project', workspaceId: 'ws_missing' },
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true);
  assert.equal(result.body.leader.sessionId, null);
  assert.equal(result.body.leader.error.code, 'workspace-not-found');
  assert.equal(result.body.capabilities.sessions, true);
});

test('send：投喂小助会话（queue），空文本返回 400', async () => {
  const { fake } = await createRuntimeHarness();
  const sent = await fake.callRoute('/api/devassistant/send', { scope: { kind: 'global' }, text: '帮我加导出' });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.ok, true);
  assert.ok(sent.body.leaderSessionId);
  assert.equal(fake.state.prompts.length, 1);
  assert.equal(fake.state.prompts[0].sessionId, sent.body.leaderSessionId);
  assert.equal(fake.state.prompts[0].mode, 'queue');
  assert.deepEqual(fake.state.prompts[0].content, [{ type: 'text', text: '帮我加导出' }]);

  const empty = await fake.callRoute('/api/devassistant/send', { scope: { kind: 'global' }, text: '   ' });
  assert.equal(empty.status, 400);
  assert.equal(empty.body.error.code, 'bad-request');
});

test('settings：默认值、patch 持久化与预设目录', async () => {
  const { fake, runtime } = await createRuntimeHarness();
  const read = await fake.callRoute('/api/devassistant/settings', {});
  assert.equal(read.status, 200);
  assert.deepEqual(read.body.settings, {
    workerPermissionPreset: '',
    notifyLeaderOnTaskEnd: true,
    interceptWorkspaceClicks: true,
    leaderName: '小助',
    globalScopeEnabled: true,
    projectScopeEnabled: true,
    pluginListIcon: true,
  });
  assert.deepEqual(read.body.enabled, { globalEnabled: true, projectEnabled: true, enabled: true });
  assert.deepEqual(read.body.presets, [
    { value: 'default', label: '默认' },
    { value: 'read-only', label: '只读' },
  ]);

  const patched = await fake.callRoute('/api/devassistant/settings', {
    patch: { notifyLeaderOnTaskEnd: false, workerPermissionPreset: 'read-only' },
  });
  assert.equal(patched.body.settings.notifyLeaderOnTaskEnd, false);
  assert.equal(patched.body.settings.workerPermissionPreset, 'read-only');
  assert.equal(runtime.settings.read().notifyLeaderOnTaskEnd, false);

  const invalid = await fake.callRoute('/api/devassistant/settings', { patch: 'nope' });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error.code, 'bad-request');
});

test('settings：范围隐藏开关默认全开，关闭后持久化且可找回；全关时 enabled=false', async () => {
  const { fake, runtime, paths } = await createRuntimeHarness();
  // 默认：与 0.2.4 行为一致，两个范围都开
  const initial = await fake.callRoute('/api/devassistant/settings', {});
  assert.equal(initial.body.settings.globalScopeEnabled, true);
  assert.equal(initial.body.settings.projectScopeEnabled, true);
  assert.equal(initial.body.enabled.enabled, true);

  // 只留全局：隐藏项目专用入口
  const onlyGlobal = await fake.callRoute('/api/devassistant/settings', { patch: { projectScopeEnabled: false } });
  assert.equal(onlyGlobal.body.settings.projectScopeEnabled, false);
  assert.equal(onlyGlobal.body.settings.globalScopeEnabled, true);
  assert.deepEqual(onlyGlobal.body.enabled, { globalEnabled: true, projectEnabled: false, enabled: true });
  // 持久化到 settings.json（重起 runtime 仍生效）
  const settingsJson = JSON.parse(fs.readFileSync(paths.settingsFile, 'utf8'));
  assert.equal(settingsJson.projectScopeEnabled, false);
  assert.equal(runtime.settings.read().projectScopeEnabled, false);

  // snapshot 带出 enabled，面板可据此显示「项目入口已隐藏」
  const snap = await fake.callRoute('/api/devassistant/snapshot', { scope: { kind: 'global' } });
  assert.deepEqual(snap.body.enabled, { globalEnabled: true, projectEnabled: false, enabled: true });

  // 两个都关：enabled=false，可找回提示
  const none = await fake.callRoute('/api/devassistant/settings', { patch: { globalScopeEnabled: false } });
  assert.deepEqual(none.body.enabled, { globalEnabled: false, projectEnabled: false, enabled: false });
  const snap2 = await fake.callRoute('/api/devassistant/snapshot', { scope: { kind: 'global' } });
  assert.equal(snap2.body.enabled.enabled, false);

  // 找回：设置页仍可打开，重新打开即可
  const restored = await fake.callRoute('/api/devassistant/settings', { patch: { globalScopeEnabled: true, projectScopeEnabled: true } });
  assert.deepEqual(restored.body.enabled, { globalEnabled: true, projectEnabled: true, enabled: true });
});

test('settings：0.2.4 旧 settings.json 向后兼容 —— 旧用户保留项目入口，新用户默认全开', async () => {
  // 模拟 0.2.4 的 settings.json（没有新字段）
  const legacy = await createRuntimeHarness({
    settings: {
      workerPermissionPreset: '',
      notifyLeaderOnTaskEnd: true,
      interceptWorkspaceClicks: true,
      leaderName: '小助',
    },
  });
  // 没有任何 leaders 记录时按默认（两个都开）
  const legacyRead = await legacy.fake.callRoute('/api/devassistant/settings', {});
  assert.equal(legacyRead.body.settings.globalScopeEnabled, true);
  assert.equal(legacyRead.body.settings.projectScopeEnabled, true);

  // 旧用户：leaders.json 里有全局 + 项目记录（用过项目助理）→ 保留项目入口
  const oldUser = await createRuntimeHarness({
    workspaces: [{ id: 'ws_old', title: 'Old', path: '/tmp/old' }],
    settings: {
      workerPermissionPreset: '',
      notifyLeaderOnTaskEnd: true,
      interceptWorkspaceClicks: true,
      leaderName: '小助',
    },
  });
  // 先确保有 global leader，再写入项目记录，模拟 0.2.4 用户的历史数据
  const first = await oldUser.fake.callRoute('/api/devassistant/snapshot', { scope: { kind: 'global' } });
  assert.ok(first.body.leader.sessionId);
  const leaders = JSON.parse(fs.readFileSync(oldUser.paths.leadersFile, 'utf8'));
  leaders.projects = { ws_old: { leaderSessionId: 'session-old' } };
  fs.writeFileSync(oldUser.paths.leadersFile, JSON.stringify(leaders), 'utf8');
  const oldRead = await oldUser.fake.callRoute('/api/devassistant/settings', {});
  assert.equal(oldRead.body.settings.globalScopeEnabled, true);
  assert.equal(oldRead.body.settings.projectScopeEnabled, true);

  // 但显式写入的 false 永远优先（旧 settings.json + 新字段）
  const explicit = await oldUser.fake.callRoute('/api/devassistant/settings', { patch: { projectScopeEnabled: false } });
  assert.equal(explicit.body.settings.projectScopeEnabled, false);
  const persisted = JSON.parse(fs.readFileSync(oldUser.paths.settingsFile, 'utf8'));
  assert.equal(persisted.projectScopeEnabled, false);

  // 关掉「点文件夹进小助」且没有项目记录的旧用户：默认不含项目入口
  const minimal = await createRuntimeHarness({ settings: { interceptWorkspaceClicks: false } });
  const minimalRead = await minimal.fake.callRoute('/api/devassistant/settings', {});
  assert.equal(minimalRead.body.settings.projectScopeEnabled, true, '新用户仍保持默认全开；隐藏是用户主动选择');
});

test('task：取消任务并返回错误码', async () => {
  const { fake, runtime } = await createRuntimeHarness({ workspaces: [{ id: 'ws_demo', title: 'Demo', path: '/tmp/demo' }] });
  const leader = await runtime.leaders.ensureProject('ws_demo');
  const results = await runtime.tasks.createTasks({
    leaderSessionId: leader.sessionId,
    scope: 'project',
    workspaceId: 'ws_demo',
    drafts: [{ title: '导出', prompt: 'p' }],
  });
  const taskId = results[0].taskId;

  const cancelled = await fake.callRoute('/api/devassistant/task', { taskId, action: 'cancel' });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.ok, true);
  assert.equal(runtime.tasks.get(taskId).status, 'cancelled');

  const missing = await fake.callRoute('/api/devassistant/task', { taskId: 'devassistant_missing', action: 'cancel' });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'task-not-found');

  const badAction = await fake.callRoute('/api/devassistant/task', { taskId, action: 'delete' });
  assert.equal(badAction.status, 400);
});

test('badge：未读/运行中/等待处理计数与项目快照', async () => {
  const { fake, runtime } = await createRuntimeHarness({ workspaces: [{ id: 'ws_demo', title: 'Demo', path: '/tmp/demo' }] });
  const leader = await runtime.leaders.ensureProject('ws_demo');
  const results = await runtime.tasks.createTasks({
    leaderSessionId: leader.sessionId,
    scope: 'project',
    workspaceId: 'ws_demo',
    drafts: [{ title: '导出', prompt: 'p' }],
  });

  let badge = await fake.callRoute('/api/devassistant/badge', {});
  assert.equal(badge.body.running, 1);
  assert.equal(badge.body.unread, 0);
  assert.deepEqual(badge.body.workspaces.map((item) => item.id), ['ws_demo']);

  let release;
  const pending = runtime.tasks.handlePendingRequest({ sessionId: results[0].sessionId, requestId: 'r1' }, () => new Promise((resolve) => {
    release = () => resolve('ok');
  }));
  await flush();
  badge = await fake.callRoute('/api/devassistant/badge', {});
  assert.equal(badge.body.needsInput, 1);
  assert.equal(badge.body.unread, 1);

  const snapshot = await fake.callRoute('/api/devassistant/snapshot', { scope: { kind: 'project', workspaceId: 'ws_demo' } });
  assert.equal(snapshot.body.tasks.length, 1);
  assert.equal(snapshot.body.tasks[0].projectTitle, 'Demo');

  badge = await fake.callRoute('/api/devassistant/badge', {});
  assert.equal(badge.body.unread, 0);

  release();
  await pending;
});

test('snapshot 对话投影：过滤 inject 通知，只留用户与助手文本', async () => {
  const { fake, runtime } = await createRuntimeHarness();
  const first = await fake.callRoute('/api/devassistant/snapshot', { scope: { kind: 'global' } });
  const leaderId = first.body.leader.sessionId;

  fake.pushEvent(leaderId, { type: 'user/message', content: '帮我看一下项目', source: { kind: 'user' } });
  fake.pushEvent(leaderId, { type: 'assistant/message', content: '我看过了，拆成两个任务。' });
  fake.pushEvent(leaderId, { type: 'user/message', content: '[小助任务通知] 任务完成', source: { kind: 'devassistant-task', form: 'notice' } });
  fake.pushEvent(leaderId, { type: 'tool/call', text: 'secret tool call' });

  const second = await fake.callRoute('/api/devassistant/snapshot', { scope: { kind: 'global' } });
  assert.deepEqual(second.body.conversation.map((item) => item.role), ['user', 'assistant']);
  assert.deepEqual(second.body.conversation.map((item) => item.text), ['帮我看一下项目', '我看过了，拆成两个任务。']);
  assert.equal(runtime.tasks.badge().unread, 0);
});

test('路由在会话服务缺失时返回结构化错误而不是崩溃', async () => {
  const { fake, runtime } = await createRuntimeHarness();
  runtime.services.sessionController = null;
  runtime.leaders = {
    ...runtime.leaders,
    ensure: async () => {
      const error = new Error('当前 DSH 版本缺少 sessionController');
      error.code = 'unavailable';
      throw error;
    },
  };
  const result = await fake.callRoute('/api/devassistant/send', { scope: { kind: 'global' }, text: 'hi' });
  assert.equal(result.status, 503);
  assert.equal(result.body.error.code, 'unavailable');
});

test('snapshot/badge：返回 leaders 会话 id（客户端用来隐藏对应范围的小助会话行）', async () => {
  const { fake } = await createRuntimeHarness({ workspaces: [{ id: 'ws_a', title: 'A', path: '/tmp/a' }] });
  const globalSnap = await fake.callRoute('/api/devassistant/snapshot', { scope: { kind: 'global' } });
  const globalLeaderId = globalSnap.body.leader.sessionId;
  assert.deepEqual(globalSnap.body.leaders, { global: globalLeaderId, projects: [] });

  const projectSnap = await fake.callRoute('/api/devassistant/snapshot', { scope: { kind: 'project', workspaceId: 'ws_a' } });
  const projectLeaderId = projectSnap.body.leader.sessionId;
  assert.deepEqual(projectSnap.body.leaders, { global: globalLeaderId, projects: [projectLeaderId] });

  const badge = await fake.callRoute('/api/devassistant/badge', {});
  assert.equal(badge.body.leaders.global, globalLeaderId);
  assert.deepEqual(badge.body.leaders.projects, [projectLeaderId]);
});

test('readBody 兼容对象、JSON 字符串与 Request-like', async () => {
  assert.deepEqual(await readBody({ body: { a: 1 } }), { a: 1 });
  assert.deepEqual(await readBody({ body: '{"a":2}' }), { a: 2 });
  assert.deepEqual(await readBody({ json: async () => ({ a: 3 }) }), { a: 3 });
  assert.deepEqual(await readBody({ text: async () => '{"a":4}' }), { a: 4 });
  assert.deepEqual(await readBody({}), {});
  assert.deepEqual(await readBody(null), {});
  await assert.rejects(() => readBody({ body: 'not json' }), (error) => error.code === 'bad-request');

  assert.equal(statusForCode('bad-request'), 400);
  assert.equal(statusForCode('workspace-not-found'), 404);
  assert.equal(statusForCode('unavailable'), 503);
  assert.equal(statusForCode('weird'), 500);
});

test('注册 7 条 /api/devassistant/* 路由（5 条 POST + 插件列表桥 2 条 GET）', async () => {
  const { fake } = await createRuntimeHarness();
  assert.equal(fake.routes.size, 7);
  for (const routePath of [
    '/api/devassistant/snapshot',
    '/api/devassistant/send',
    '/api/devassistant/settings',
    '/api/devassistant/task',
    '/api/devassistant/badge',
    '/api/devassistant/plugin-meta',
    '/api/devassistant/icon',
  ]) {
    assert.equal(fake.routes.has(routePath), true, `应注册 ${routePath}`);
  }
});

test('plugin-meta：只认 dsh-dev-assistant，返回包名/版本/描述；未知插件 404', async () => {
  const { fake } = await createRuntimeHarness();
  const meta = await fake.callRoute('/api/devassistant/plugin-meta', { pluginId: 'dsh-dev-assistant' });
  assert.equal(meta.status, 200);
  assert.equal(meta.body.ok, true);
  assert.equal(meta.body.packageName, 'dsh-dev-assistant');
  // 版本跟随包；不写死版本号，避免后续升级把用例弄坏
  const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(meta.body.version, pkg.version);
  assert.equal(typeof meta.body.description, 'string');
  assert.ok(meta.body.description.length > 0);

  const other = await fake.callRoute('/api/devassistant/plugin-meta', { pluginId: 'some-plugin' });
  assert.equal(other.status, 404);
  assert.equal(other.body.error.code, 'not-found');
});

test('icon：GET 返回机器人 SVG（image/svg+xml）', async () => {
  const { fake } = await createRuntimeHarness();
  const handler = fake.routes.get('/api/devassistant/icon');
  assert.equal(typeof handler, 'function');
  const response = await handler(new Request('http://localhost/api/devassistant/icon', { method: 'GET' }));
  assert.equal(response.status, 200);
  assert.match(String(response.headers.get('content-type')), /image\/svg\+xml/);
  const text = await response.text();
  assert.match(text, /<svg/);
});
