import test from 'node:test';
import assert from 'node:assert/strict';
import { flush, createRuntimeHarness } from './support/fake.js';

test('installLeaderAgent：全局小助拿到提示词、8 个工具、只读与审批策略', async () => {
  const { fake, runtime } = await createRuntimeHarness();
  const leader = await runtime.leaders.ensureGlobal();
  const agent = fake.ensureAgent(leader.sessionId);

  const installed = await runtime.installLeaderAgent(agent);
  assert.equal(installed, true);

  const record = agent.record;
  assert.equal(record.promptSections.length, 1);
  assert.equal(record.promptSections[0].name, 'devassistant-leader');
  assert.equal(record.promptSections[0].order, 450);
  assert.match(record.promptSections[0].text, /小助/);
  assert.match(record.promptSections[0].text, /全局/);
  assert.match(record.promptSections[0].text, /只读/);
  assert.match(record.promptSections[0].text, /USER\.md/);

  assert.equal(record.tools.length, 8);
  assert.deepEqual(
    record.tools.map((tool) => tool.name).sort(),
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
  assert.equal(record.tools.every((tool) => tool.parameters?.type === 'object'), true);
  assert.equal(record.tools.every((tool) => tool.output && typeof tool.output.render === 'function'), true);
  assert.equal(record.tools.every((tool) => tool.output.schema?.type === 'object'), true);

  assert.equal(fake.state.permissionSets.at(-1).name, 'read-only');
  assert.equal(fake.state.approvalPolicies.at(-1).policy, 'never');

  // 0.2.6：提示词要求信息不足时用提问工具给出 2–4 个选项并等回答。
  assert.match(record.promptSections[0].text, /ask_user_question/);
  assert.match(record.promptSections[0].text, /2–4 个/);
  assert.match(record.promptSections[0].text, /（推荐）/);
  assert.match(record.promptSections[0].text, /一次最多问 2–3 个/);
  assert.match(record.promptSections[0].text, /等用户回答/);
  assert.match(record.promptSections[0].text, /拿到回答前不要派活/);

  // 0.2.6：guard 精确放行 DSH 当前的提问工具，继续拒绝审批/确认和其它交互工具。
  assert.equal(record.guards.length >= 1, true);
  assert.equal(record.guards[0]({ name: 'ask_user_question' }), undefined);
  for (const name of ['request_approval', 'confirm_action', 'ask_user', 'user_questions', 'request_user_input']) {
    assert.match(record.guards[0]({ name }), /不能调用/);
  }
  assert.match(record.guards[0]({ name: 'request_approval' }), /never/);
  assert.equal(record.guards[0]({ name: 'read' }), undefined);
});

test('installLeaderAgent：agent 看不到提问工具时，提示词如实退回文字提问', async () => {
  const { fake, runtime } = await createRuntimeHarness();
  const leader = await runtime.leaders.ensureGlobal();
  const agent = fake.ensureAgent(leader.sessionId);
  agent.record.availableTools.clear();

  const installed = await runtime.installLeaderAgent(agent);
  assert.equal(installed, true);
  const prompt = agent.record.promptSections[0].text;
  assert.match(prompt, /当前部署没有提供向用户提问的工具/);
  assert.match(prompt, /用对话文字向用户提问/);
  assert.match(prompt, /2–4 个/);
  assert.match(prompt, /等用户回答/);
  assert.equal(prompt.includes('ask_user_question'), false);
  // 即使 preset 没装这个工具，guard 的拒绝边界不变：审批类仍被拒绝。
  assert.match(agent.record.guards[0]({ name: 'request_approval' }), /never/);
});

test('installLeaderAgent：项目小助拿到 8 个工具（含项目记忆），提示词含项目路径', async () => {
  const { fake, runtime } = await createRuntimeHarness({ workspaces: [{ id: 'ws_demo', title: 'Demo', path: '/tmp/demo' }] });
  const leader = await runtime.leaders.ensureProject('ws_demo');
  const agent = fake.ensureAgent(leader.sessionId);
  await runtime.installLeaderAgent(agent);

  const record = agent.record;
  assert.equal(record.tools.length, 8);
  assert.equal(record.tools.some((tool) => tool.name === 'devassistant_memory'), true);
  assert.match(record.promptSections[0].text, /\/tmp\/demo/);
  assert.match(record.promptSections[0].text, /只服务这个项目/);
});

test('installLeaderAgent：普通会话不装任何小助能力', async () => {
  const { fake, runtime } = await createRuntimeHarness();
  const sid = fake.addSession({ title: '普通会话', workspaceId: 'ws_x' });
  const agent = fake.ensureAgent(sid);
  const installed = await runtime.installLeaderAgent(agent);
  assert.equal(installed, false);
  assert.equal(agent.record.promptSections.length, 0);
  assert.equal(agent.record.tools.length, 0);
  assert.equal(fake.state.permissionSets.length, 0);
  assert.equal(fake.state.approvalPolicies.length, 0);
});

test('agent/created 事件触发安装，重复触发不会重复注册', async () => {
  const { fake, runtime } = await createRuntimeHarness();
  const leader = await runtime.leaders.ensureGlobal();
  const agent = fake.ensureAgent(leader.sessionId);

  await fake.emit('agent/created', { agent, source: 'startup' });
  await flush();
  assert.equal(agent.record.promptSections.length, 1);
  assert.equal(agent.record.tools.length, 8);

  await fake.emit('agent/created', { agent, source: 'resume' });
  await flush();
  assert.equal(agent.record.promptSections.length, 1);
  assert.equal(agent.record.tools.length, 8);
});

test('installKnownAgents：只补装 leaders 里的在线会话', async () => {
  const { fake, runtime } = await createRuntimeHarness();
  const leader = await runtime.leaders.ensureGlobal();
  const leaderAgent = fake.ensureAgent(leader.sessionId);
  const normalSession = fake.addSession({ title: '普通', workspaceId: 'ws_x' });
  const normalAgent = fake.ensureAgent(normalSession);

  const count = await runtime.installKnownAgents();
  assert.equal(count, 1);
  assert.equal(leaderAgent.record.tools.length, 8);
  assert.equal(normalAgent.record.tools.length, 0);
});

test('dispose 清理提示词与工具注册', async () => {
  const { fake, runtime } = await createRuntimeHarness();
  const leader = await runtime.leaders.ensureGlobal();
  const agent = fake.ensureAgent(leader.sessionId);
  await runtime.installLeaderAgent(agent);
  assert.equal(agent.record.tools.length, 8);

  await runtime.dispose();
  assert.equal(agent.record.promptSections.length, 0);
  assert.equal(agent.record.tools.length, 0);
});

test('部署没有 read-only 预设时退回 sandbox/mode 事件', async () => {
  const { fake, runtime } = await createRuntimeHarness();
  fake.services.permissionPresets.catalog = () => ({
    options: [{ value: 'default', name: '默认' }],
    defaultOptions: [],
    defaultPreset: 'default',
  });
  const leader = await runtime.leaders.ensureGlobal();
  const agent = fake.ensureAgent(leader.sessionId);
  const events = [];
  const session = fake.state.sessions.get(leader.sessionId);
  session.append = (type, data) => events.push({ type, data });

  const installed = await runtime.installLeaderAgent(agent);
  assert.equal(installed, true);
  assert.deepEqual(events.filter((event) => event.type === 'sandbox/mode').map((event) => event.data.mode), ['read-only']);
  assert.equal(fake.state.permissionSets.length, 0);
  assert.equal(fake.state.approvalPolicies.at(-1).policy, 'never');
});

test('只读设置失败只告警，不阻断安装', async () => {
  const { fake, runtime } = await createRuntimeHarness();
  fake.services.permissionPresets.set = async () => {
    throw new Error('denied by deployment');
  };
  const leader = await runtime.leaders.ensureGlobal();
  const agent = fake.ensureAgent(leader.sessionId);

  const installed = await runtime.installLeaderAgent(agent);
  assert.equal(installed, true);
  assert.equal(agent.record.tools.length, 8);
  assert.equal(
    fake.logger.warnings.some((message) => message.includes('只读') && message.includes('失败')),
    true,
  );
});

test('0.3.0 重复 snapshot/ensure/announce 不重复安装，也不覆盖用户切换的权限', async () => {
  const { fake, runtime } = await createRuntimeHarness();
  fake.configurePermissionPresets([
    { value: 'read-only', sandbox: 'read-only', approval: 'never' },
    { value: 'workspace-write', sandbox: 'workspace-write', approval: 'ask' },
    { value: 'danger-full-access', sandbox: 'danger-full-access', approval: 'ask' },
  ]);
  const leader = await runtime.leaders.ensureGlobal();
  const agent = fake.ensureAgent(leader.sessionId);

  // First install still applies the safe default exactly once.
  assert.equal(await runtime.installLeaderAgent(agent), true);
  assert.equal(fake.state.permissionSets.length, 1);
  assert.equal(fake.state.permissionSets[0].name, 'read-only');
  assert.equal(fake.state.approvalPolicies.length, 1);
  assert.equal(fake.state.approvalPolicies[0].policy, 'never');

  // The user then switches the leader to full access in DSH.
  fake.setPermission(leader.sessionId, { preset: 'danger-full-access' });
  const session = fake.state.sessions.get(leader.sessionId);
  const eventCount = session.events.length;
  const setCount = fake.state.permissionSets.length;
  const approvalCount = fake.state.approvalPolicies.length;

  // Panel polling: ensure -> announce -> onLeader, plus direct reinstall,
  // agent resume, and the real /snapshot route.
  for (let i = 0; i < 3; i += 1) {
    await runtime.leaders.ensureGlobal();
    await runtime.installLeaderAgent(agent);
    await fake.emit('agent/created', { agent, source: 'resume' });
    const snapshot = await fake.callRoute('/api/devassistant/snapshot', { scope: { kind: 'global' } });
    assert.equal(snapshot.status, 200);
    assert.equal(snapshot.body.leader.sessionId, leader.sessionId);
  }
  await flush();

  // No teardown/reinstall and no permission writes after the user's switch.
  assert.equal(agent.record.promptSections.length, 1);
  assert.equal(agent.record.tools.length, 8);
  assert.equal(session.events.length, eventCount);
  assert.equal(fake.state.permissionSets.length, setCount);
  assert.equal(fake.state.approvalPolicies.length, approvalCount);
  const permission = fake.permissionOf(leader.sessionId);
  assert.equal(permission.sandbox, 'danger-full-access');
  assert.equal(permission.approval, 'ask');
  assert.equal(permission.preset, 'danger-full-access');
});

test('0.3.0 同一会话恢复成新 agent：重装提示词/工具，但不重复应用初始只读策略', async () => {
  const { fake, runtime } = await createRuntimeHarness();
  const leader = await runtime.leaders.ensureGlobal();
  const agent = fake.ensureAgent(leader.sessionId);
  await runtime.installLeaderAgent(agent);
  assert.equal(agent.record.tools.length, 8);
  assert.equal(fake.state.permissionSets.length, 1);
  assert.equal(fake.state.approvalPolicies.length, 1);
  const eventCount = fake.state.sessions.get(leader.sessionId).events.length;

  // Mirror a resume: the old agent scope is gone and a new agent object is
  // created for the same leader session.
  fake.state.agents.delete(leader.sessionId);
  const resumed = fake.ensureAgent(leader.sessionId);
  assert.notEqual(resumed, agent);
  await runtime.installLeaderAgent(resumed);

  assert.equal(resumed.record.promptSections.length, 1);
  assert.equal(resumed.record.tools.length, 8);
  assert.equal(fake.state.permissionSets.length, 1);
  assert.equal(fake.state.approvalPolicies.length, 1);
  assert.equal(fake.state.sessions.get(leader.sessionId).events.length, eventCount);
});

