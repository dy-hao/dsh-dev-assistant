import test from 'node:test';
import assert from 'node:assert/strict';
import { createRuntimeHarness, flush } from './support/fake.js';

async function setupTask() {
  const harness = await createRuntimeHarness({ workspaces: [{ id: 'ws_demo', title: 'Demo', path: '/tmp/demo' }] });
  const leader = await harness.runtime.leaders.ensureProject('ws_demo');
  const results = await harness.runtime.tasks.createTasks({
    leaderSessionId: leader.sessionId,
    scope: 'project',
    workspaceId: 'ws_demo',
    drafts: [{ title: '导出', prompt: '详细提示词' }],
  });
  return { ...harness, taskId: results[0].taskId, workerSessionId: results[0].sessionId };
}

test('session/event 使用 (session, event) 两参与真实 data.reason 形状', async () => {
  const { fake, runtime, taskId, workerSessionId } = await setupTask();
  fake.ensureAgent(runtime.leaders.snapshot().projects.ws_demo.leaderSessionId);
  fake.pushEvent(workerSessionId, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '完成导出' }] } },
  });

  await fake.emit('session/event', { id: workerSessionId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
  assert.equal(runtime.tasks.get(taskId).status, 'done');
  assert.equal(runtime.tasks.get(taskId).lastSummary, '完成导出');
});

test('session/event 兼容 ({sessionId, event}) 单参形状', async () => {
  const { fake, runtime, taskId, workerSessionId } = await setupTask();
  await fake.emit('session/event', { sessionId: workerSessionId, event: { type: 'turn/end', reason: 'error', error: { message: '模型挂了' } } });
  assert.equal(runtime.tasks.get(taskId).status, 'failed');
  assert.match(runtime.tasks.get(taskId).error, /模型挂了/);
});

test('approval/request 使用真实 ApprovalRequestEvent 形状并原样放行', async () => {
  const { fake, runtime, taskId, workerSessionId } = await setupTask();
  const handler = fake.handlers.get('approval/request')[0];
  assert.equal(typeof handler, 'function');

  let release;
  const promise = handler(
    { agent: { id: workerSessionId }, toolName: 'bash', callId: 'call-42', reason: 'run a command' },
    () => new Promise((resolve) => {
      release = () => resolve('allowed-once');
    }),
  );
  await flush();
  assert.equal(runtime.tasks.get(taskId).status, 'needs_input');
  assert.equal(runtime.tasks.get(taskId).pendingRequests, 1);

  release();
  const result = await promise;
  assert.equal(result, 'allowed-once');
  assert.equal(runtime.tasks.get(taskId).status, 'running');
  assert.equal(runtime.tasks.get(taskId).pendingRequests, 0);
});

test('user-questions/request 使用真实请求形状，只观察计数，不改变结果', async () => {
  const { fake, runtime, taskId, workerSessionId } = await setupTask();
  const handler = fake.handlers.get('user-questions/request')[0];
  let release;
  const promise = handler(
    { agent: { id: workerSessionId }, questions: [{ id: 'q1', question: '继续吗？' }] },
    () => new Promise((resolve) => {
      release = () => resolve({ answers: [] });
    }),
  );
  await flush();
  assert.equal(runtime.tasks.get(taskId).status, 'needs_input');

  release();
  assert.deepEqual(await promise, { answers: [] });
  assert.equal(runtime.tasks.get(taskId).status, 'running');
});

test('agent/created 使用真实 { agent } 载荷时能完成安装', async () => {
  const { fake, runtime } = await createRuntimeHarness();
  const leader = await runtime.leaders.ensureGlobal();
  const agent = fake.ensureAgent(leader.sessionId);
  await fake.emit('agent/created', { agent, source: 'startup' });
  assert.equal(agent.record.tools.length, 8);
});

test('面板 send 会重试离线期间未汇报的任务', async () => {
  const { fake, runtime, taskId, workerSessionId, scheduler } = await setupTask();
  const leaderId = runtime.leaders.snapshot().projects.ws_demo.leaderSessionId;

  fake.state.failResolveAgent = true;
  await runtime.tasks.handleSessionEvent({ sessionId: workerSessionId, event: { type: 'turn/end', reason: 'completed' } });
  await scheduler.advance(1000);
  assert.equal(runtime.tasks.get(taskId).pendingReport, true);

  fake.state.failResolveAgent = false;
  fake.ensureAgent(leaderId);
  await fake.callRoute('/api/devassistant/send', { scope: { kind: 'project', workspaceId: 'ws_demo' }, text: '现在怎么样' });
  await scheduler.advance(1000);
  assert.equal(fake.state.followups.some((item) => item.sessionId === leaderId), true);
  assert.equal(runtime.tasks.get(taskId).pendingReport, false);
});
