import test from 'node:test';
import assert from 'node:assert/strict';
import { createJsonStore } from '../../host/store.js';
import { createLeadersService, LEADER_TITLE } from '../../host/leaders.js';
import { createFakeDsh, createTestLogger, createTestPaths } from './support/fake.js';

function setup(options = {}) {
  const fake = createFakeDsh();
  const paths = createTestPaths('devassistant-leaders-');
  const logger = createTestLogger();
  const store = createJsonStore({
    file: paths.leadersFile,
    defaults: { global: { leaderSessionId: null, workspaceId: null }, projects: {} },
    logger,
  });
  const leaders = createLeadersService({
    store,
    workspaceRegistry: fake.services.workspaceRegistry,
    sessionController: fake.services.sessionController,
    logger,
    homeDir: paths.home,
  });
  return { fake, paths, logger, store, leaders, ...options };
}

test('ensureGlobal 创建 home 工作区与全局小助会话并持久化', async () => {
  const { fake, paths, leaders } = setup();
  const result = await leaders.ensureGlobal();

  assert.equal(result.role, 'global');
  assert.ok(result.workspaceId);
  assert.ok(result.sessionId);
  assert.equal(result.created, true);
  const workspace = fake.state.workspaces.get(result.workspaceId);
  assert.equal(workspace.title, LEADER_TITLE);
  assert.equal(workspace.path, paths.home);
  assert.equal(fake.state.sessions.get(result.sessionId).title, LEADER_TITLE);
  assert.equal(leaders.getGlobalWorkspaceId(), result.workspaceId);
  assert.equal(leaders.roleOf(result.sessionId).role, 'global');

  const again = await leaders.ensureGlobal();
  assert.equal(again.sessionId, result.sessionId);
  assert.equal(again.created, false);
  assert.equal(fake.state.sessions.size, 1);
});

test('并发 ensureGlobal 只创建一个会话（互斥锁）', async () => {
  const { fake, leaders } = setup();
  const [a, b, c] = await Promise.all([leaders.ensureGlobal(), leaders.ensureGlobal(), leaders.ensureGlobal()]);
  assert.equal(a.sessionId, b.sessionId);
  assert.equal(b.sessionId, c.sessionId);
  assert.equal(fake.state.sessions.size, 1);
  assert.equal(fake.state.workspaces.size, 1);
});

test('ensureGlobal 复用同名 home 工作区，不重复创建', async () => {
  const { fake, paths, leaders } = setup();
  const existing = fake.addWorkspace({ title: '小助', path: paths.home });
  const result = await leaders.ensureGlobal();
  assert.equal(result.workspaceId, existing);
  assert.equal(fake.state.workspaces.size, 1);
});

test('ensureProject 校验项目存在并复用会话', async () => {
  const { fake, leaders } = setup();
  const ws = fake.addWorkspace({ title: 'Demo', path: '/tmp/demo' });

  const first = await leaders.ensureProject(ws);
  assert.equal(first.role, 'project');
  assert.equal(first.workspaceId, ws);
  assert.equal(first.project.title, 'Demo');
  assert.equal(fake.state.sessions.get(first.sessionId).title, LEADER_TITLE);

  const second = await leaders.ensureProject(ws);
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(fake.state.sessions.size, 1);

  await assert.rejects(() => leaders.ensureProject('ws_missing'), (error) => {
    assert.equal(error.code, 'workspace-not-found');
    return true;
  });
});

test('normalizeScope 把全局工作区按全局处理', async () => {
  const { leaders } = setup();
  const global = await leaders.ensureGlobal();

  assert.deepEqual(leaders.normalizeScope({ kind: 'project', workspaceId: global.workspaceId }), { kind: 'global' });
  assert.deepEqual(leaders.normalizeScope({ kind: 'project', workspaceId: 'ws_x' }), { kind: 'project', workspaceId: 'ws_x' });
  assert.deepEqual(leaders.normalizeScope(null), { kind: 'global' });
  assert.deepEqual(leaders.normalizeScope({ kind: 'project' }), { kind: 'global' });
});

test('ensureProject 传入 home 路径的项目时按全局处理', async () => {
  const { fake, paths, leaders } = setup();
  const homeWorkspace = fake.addWorkspace({ title: '小助', path: paths.home });
  const result = await leaders.ensureProject(homeWorkspace);
  assert.equal(result.role, 'global');
  assert.equal(result.sessionId.length > 0, true);
});

test('leader 会话被删除后自动重建；被归档则恢复', async () => {
  const { fake, leaders } = setup();
  const first = await leaders.ensureGlobal();
  fake.state.sessions.delete(first.sessionId);

  const rebuilt = await leaders.ensureGlobal();
  assert.notEqual(rebuilt.sessionId, first.sessionId);
  assert.equal(fake.state.sessions.size, 1);

  fake.state.sessions.get(rebuilt.sessionId).archived = true;
  const revived = await leaders.ensureGlobal();
  assert.equal(revived.sessionId, rebuilt.sessionId);
  assert.equal(fake.state.sessions.get(rebuilt.sessionId).archived, false);
  assert.equal(fake.state.archives.length, 1);
});

test('重启后从 leaders.json 恢复角色识别', async () => {
  const { fake, paths, store, leaders } = setup();
  const global = await leaders.ensureGlobal();
  const ws = fake.addWorkspace({ title: 'P', path: '/tmp/p' });
  const project = await leaders.ensureProject(ws);

  const logger = createTestLogger();
  const revived = createLeadersService({
    store,
    workspaceRegistry: fake.services.workspaceRegistry,
    sessionController: fake.services.sessionController,
    logger,
    homeDir: paths.home,
  });
  assert.equal(revived.roleOf(global.sessionId).role, 'global');
  assert.equal(revived.roleOf(project.sessionId).role, 'project');
  assert.equal(revived.roleOf(project.sessionId).workspaceId, ws);
  assert.deepEqual(revived.leaderIds().sort(), [global.sessionId, project.sessionId].sort());
  assert.equal(revived.roleOf('sess_unknown'), null);
});

test('forget 清理记录，避免误装工具', async () => {
  const { leaders } = setup();
  const global = await leaders.ensureGlobal();
  leaders.forget(global.sessionId);
  assert.equal(leaders.roleOf(global.sessionId), null);
  assert.deepEqual(leaders.leaderIds(), []);
});

test('缺服务时给出不可用错误而不是崩溃', async () => {
  const paths = createTestPaths('devassistant-leaders-missing-');
  const leaders = createLeadersService({
    store: createJsonStore({ file: paths.leadersFile, defaults: {}, logger: createTestLogger() }),
    workspaceRegistry: null,
    sessionController: null,
    logger: createTestLogger(),
    homeDir: paths.home,
  });
  await assert.rejects(() => leaders.ensureGlobal(), (error) => {
    assert.equal(error.code, 'unavailable');
    return true;
  });
});
