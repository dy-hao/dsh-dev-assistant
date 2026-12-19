import test from 'node:test';
import assert from 'node:assert/strict';
import { createTaskHarness, flush } from './support/fake.js';

function setup(settings = {}) {
  const harness = createTaskHarness({ settings });
  const ws = harness.fake.addWorkspace({ title: 'Proj', path: '/tmp/proj' });
  return { ...harness, ws };
}

async function createOne(ctx, overrides = {}) {
  const results = await ctx.tasks.createTasks({
    leaderSessionId: 'leader1',
    scope: 'project',
    workspaceId: ctx.ws,
    projectPath: '/tmp/proj',
    drafts: [{ title: '加导出', prompt: '详细提示词' }],
    permissionPreset: '',
    ...overrides,
  });
  assert.equal(results[0].ok, true);
  return ctx.tasks.get(results[0].taskId);
}

test('task_create：建会话、改名、立即投喂、状态 running', async () => {
  const ctx = setup();
  const task = await createOne(ctx);

  assert.equal(task.status, 'running');
  assert.ok(task.workerSessionId);
  assert.equal(task.promptHash.length, 16);
  assert.equal(task.pendingReport, true);
  assert.equal(ctx.fake.state.sessions.get(task.workerSessionId).title, '加导出');
  assert.equal(ctx.fake.state.prompts.length, 1);
  assert.equal(ctx.fake.state.prompts[0].sessionId, task.workerSessionId);
  assert.deepEqual(ctx.fake.state.prompts[0].content, [{ type: 'text', text: '详细提示词' }]);
  assert.equal(ctx.fake.state.prompts[0].mode, 'queue');
  assert.equal(ctx.tasks.all().length, 1);
});

test('task_create：保存任务理解（understanding）并随快照返回', async () => {
  const ctx = setup();
  const understanding = '用户想把当前项目的数据导出为 CSV；范围是导出按钮与文件生成；交付物是可下载的 CSV 文件。';
  const task = await createOne(ctx, {
    drafts: [{ title: '加导出', prompt: '背景：…\n目标：支持导出 CSV\n验收标准：按钮可下载文件', understanding }],
  });
  assert.equal(task.understanding, understanding);
  assert.equal(ctx.tasks.get(task.id).understanding, understanding);
  const snapshot = ctx.tasks.snapshot({ kind: 'global' });
  assert.equal(snapshot[0].understanding, understanding);
});

test('task_create：未提供 understanding 时从 prompt 的目标/验收标准提取，不返回整段提示词', async () => {
  const ctx = setup();
  const task = await createOne(ctx, {
    drafts: [{ title: '加导出', prompt: '背景：这是很长的背景，不应被整段展示。\n目标：支持导出 CSV\n约束：只改必要文件\n验收标准：按钮可下载文件' }],
  });
  assert.match(task.understanding, /支持导出 CSV/);
  assert.match(task.understanding, /验收：按钮可下载文件/);
  assert.ok(!task.understanding.includes('这是很长的背景'));
  assert.ok(task.understanding.length < 200);
});

test('task_create：多个任务并行创建，逐项返回', async () => {
  const ctx = setup();
  const results = await ctx.tasks.createTasks({
    leaderSessionId: 'leader1',
    scope: 'project',
    workspaceId: ctx.ws,
    drafts: [
      { title: 'A', prompt: 'pa' },
      { title: 'B', prompt: 'pb' },
    ],
  });
  assert.equal(results.length, 2);
  assert.equal(results.every((item) => item.ok), true);
  assert.notEqual(results[0].sessionId, results[1].sessionId);
  assert.equal(ctx.fake.state.prompts.length, 2);
});

test('task_create：设置权限预设后再投喂', async () => {
  const ctx = setup();
  await createOne(ctx, { permissionPreset: 'read-only' });
  assert.equal(ctx.fake.state.permissionSets.length, 1);
  assert.equal(ctx.fake.state.permissionSets[0].name, 'read-only');
});

test('0.2.7 task_create：leader 完全权限（在线）→ worker 继承完全权限', async () => {
  const ctx = setup();
  ctx.fake.configurePermissionPresets(['workspace-write', 'danger-full-access'], { defaultPreset: 'workspace-write' });
  const leaderId = ctx.fake.addSession({ title: '小助' });
  ctx.fake.ensureAgent(leaderId);
  ctx.fake.setPermission(leaderId, { preset: 'danger-full-access' });

  const task = await createOne(ctx, { leaderSessionId: leaderId });

  const permission = ctx.fake.permissionOf(task.workerSessionId);
  assert.equal(permission.sandbox, 'danger-full-access');
  assert.equal(permission.approval, 'never');
  assert.equal(permission.preset, 'danger-full-access');
  assert.equal(ctx.fake.state.permissionSets.at(-1).name, 'danger-full-access');
  assert.equal(ctx.fake.state.permissionSets.at(-1).session.id, task.workerSessionId);
});

test('0.2.7 task_create：leader 离线时从 inspect 事件日志读权限，只读 → worker 只读', async () => {
  const ctx = setup();
  // DSH 默认部署没有 read-only 预设：leader 的只读是 sandbox/mode + approval/policy 两个事件。
  ctx.fake.configurePermissionPresets(['workspace-write', 'danger-full-access'], { defaultPreset: 'workspace-write' });
  const leaderId = ctx.fake.addSession({ title: '小助' });
  ctx.fake.setPermission(leaderId, { sandbox: 'read-only', approval: 'never' });

  const task = await createOne(ctx, { leaderSessionId: leaderId });

  const permission = ctx.fake.permissionOf(task.workerSessionId);
  assert.equal(permission.sandbox, 'read-only');
  assert.equal(permission.approval, 'never');
  assert.equal(permission.preset, 'custom');
  assert.equal(ctx.fake.state.permissionSets.length, 0);
  const events = ctx.fake.state.sessions.get(task.workerSessionId).events;
  assert.deepEqual(events.map((event) => event.type), ['sandbox/mode', 'approval/policy']);
  assert.deepEqual(events.map((event) => event.data.mode ?? event.data.policy), ['read-only', 'never']);
});

test('0.2.7 task_create：leader workspace-write → worker workspace-write', async () => {
  const ctx = setup();
  ctx.fake.configurePermissionPresets(['workspace-write', 'danger-full-access'], { defaultPreset: 'workspace-write' });
  const leaderId = ctx.fake.addSession({ title: '小助' });
  ctx.fake.ensureAgent(leaderId);
  ctx.fake.setPermission(leaderId, { preset: 'workspace-write' });

  const task = await createOne(ctx, { leaderSessionId: leaderId });

  const permission = ctx.fake.permissionOf(task.workerSessionId);
  assert.equal(permission.sandbox, 'workspace-write');
  assert.equal(permission.approval, 'ask');
  assert.equal(permission.preset, 'workspace-write');
});

test('0.2.7 task_create：显式权限预设覆盖 leader 当前权限', async () => {
  const ctx = setup();
  ctx.fake.configurePermissionPresets(['workspace-write', 'danger-full-access'], { defaultPreset: 'workspace-write' });
  const leaderId = ctx.fake.addSession({ title: '小助' });
  ctx.fake.setPermission(leaderId, { preset: 'danger-full-access' });

  const task = await createOne(ctx, { leaderSessionId: leaderId, permissionPreset: 'workspace-write' });

  const permission = ctx.fake.permissionOf(task.workerSessionId);
  assert.equal(permission.sandbox, 'workspace-write');
  assert.equal(permission.preset, 'workspace-write');
  assert.equal(ctx.fake.permissionOf(leaderId).sandbox, 'danger-full-access');
  assert.equal(ctx.fake.state.permissionSets.length, 1);
});

test('0.3.0 task_create：leader 在线为 custom（danger-full-access + never）→ worker 用旋钮事件继承同样组合', async () => {
  const ctx = setup();
  // Match DSH's real catalog: the full-access preset itself asks for approval.
  // The leader's effective combination is therefore custom (full access + never).
  ctx.fake.configurePermissionPresets(
    [
      { value: 'workspace-write', sandbox: 'workspace-write', approval: 'ask' },
      { value: 'danger-full-access', sandbox: 'danger-full-access', approval: 'ask' },
    ],
    { defaultPreset: 'workspace-write' },
  );
  const leaderId = ctx.fake.addSession({ title: '小助' });
  ctx.fake.ensureAgent(leaderId);
  ctx.fake.setPermission(leaderId, { preset: 'danger-full-access', approval: 'never' });
  assert.equal(ctx.fake.permissionOf(leaderId).preset, 'custom');

  const task = await createOne(ctx, { leaderSessionId: leaderId });

  const permission = ctx.fake.permissionOf(task.workerSessionId);
  assert.equal(permission.sandbox, 'danger-full-access');
  assert.equal(permission.approval, 'never');
  assert.equal(permission.preset, 'custom');
  // `custom` is not a configured preset name: do not call permissionPresets.set.
  assert.equal(ctx.fake.state.permissionSets.length, 0);
  const events = ctx.fake.state.sessions.get(task.workerSessionId).events;
  assert.deepEqual(events.map((event) => event.type), ['sandbox/mode', 'approval/policy']);
  assert.deepEqual(events.map((event) => event.data.mode ?? event.data.policy), ['danger-full-access', 'never']);
});

test('0.3.0 task_create：leader 离线且 preset 事件与旋钮不一致时，按实际旋钮继承而不是预设名', async () => {
  const ctx = setup();
  ctx.fake.configurePermissionPresets(
    [
      { value: 'workspace-write', sandbox: 'workspace-write', approval: 'ask' },
      { value: 'danger-full-access', sandbox: 'danger-full-access', approval: 'ask' },
    ],
    { defaultPreset: 'workspace-write' },
  );
  const leaderId = ctx.fake.addSession({ title: '小助' });
  // Last permission/preset event still names danger-full-access, but approval
  // was changed to never: the effective permission is custom. No agent is
  // online, so this is read from the event log via inspect.
  ctx.fake.setPermission(leaderId, { preset: 'danger-full-access', approval: 'never' });

  const task = await createOne(ctx, { leaderSessionId: leaderId });

  const permission = ctx.fake.permissionOf(task.workerSessionId);
  assert.equal(permission.sandbox, 'danger-full-access');
  assert.equal(permission.approval, 'never');
  assert.equal(permission.preset, 'custom');
  assert.equal(ctx.fake.state.permissionSets.length, 0);
  const events = ctx.fake.state.sessions.get(task.workerSessionId).events;
  assert.deepEqual(events.map((event) => event.type), ['sandbox/mode', 'approval/policy']);
  assert.deepEqual(events.map((event) => event.data.mode ?? event.data.policy), ['danger-full-access', 'never']);
});

test('0.3.0 task_create：继承预设 set 失败时回退到旋钮事件写入', async () => {
  const ctx = setup();
  ctx.fake.configurePermissionPresets(
    [
      { value: 'workspace-write', sandbox: 'workspace-write', approval: 'ask' },
      { value: 'danger-full-access', sandbox: 'danger-full-access', approval: 'ask' },
    ],
    { defaultPreset: 'workspace-write' },
  );
  const leaderId = ctx.fake.addSession({ title: '小助' });
  ctx.fake.ensureAgent(leaderId);
  ctx.fake.setPermission(leaderId, { preset: 'workspace-write' });
  ctx.fake.services.permissionPresets.set = async () => {
    throw new Error('denied by deployment');
  };

  const results = await ctx.tasks.createTasks({
    leaderSessionId: leaderId,
    scope: 'project',
    workspaceId: ctx.ws,
    projectPath: '/tmp/proj',
    drafts: [{ title: '加导出', prompt: '详细提示词' }],
    permissionPreset: '',
  });
  assert.equal(results[0].ok, true);

  const permission = ctx.fake.permissionOf(results[0].sessionId);
  assert.equal(permission.sandbox, 'workspace-write');
  assert.equal(permission.approval, 'ask');
  assert.equal(permission.preset, 'workspace-write');
  assert.equal(ctx.fake.state.permissionSets.length, 0);
  const events = ctx.fake.state.sessions.get(results[0].sessionId).events;
  assert.deepEqual(events.map((event) => event.type), ['sandbox/mode', 'approval/policy']);
  assert.deepEqual(events.map((event) => event.data.mode ?? event.data.policy), ['workspace-write', 'ask']);
  assert.equal(
    results[0].warnings.some((message) => message.includes('继承小助权限预设 workspace-write 失败')),
    true,
  );
});

test('0.2.7 task_create：读不到 leader 当前权限时不阻塞，回退 DSH 默认并返回告警', async () => {
  const ctx = setup();
  // 会话存在但没有任何权限事件，且没有在线 agent：inspect 读不到权限事实。
  const leaderId = ctx.fake.addSession({ title: '小助' });
  const results = await ctx.tasks.createTasks({
    leaderSessionId: leaderId,
    scope: 'project',
    workspaceId: ctx.ws,
    drafts: [{ title: '加导出', prompt: '详细提示词' }],
  });

  assert.equal(results[0].ok, true);
  assert.equal(ctx.fake.state.permissionSets.length, 0);
  assert.equal(ctx.fake.state.prompts.length, 1);
  assert.equal(ctx.fake.state.sessions.get(results[0].sessionId).events.length, 0);
  assert.equal(
    results[0].warnings.some((message) => message.includes('未读取到小助当前权限') && message.includes('DSH 默认')),
    true,
  );
  assert.equal(
    ctx.fake.logger.warnings.some((message) => message.includes('未读取到小助当前权限')),
    true,
  );
});

test('task_create：建会话失败不产生任务，返回可读原因', async () => {
  const ctx = setup();
  ctx.fake.state.failCreate = true;
  const results = await ctx.tasks.createTasks({
    leaderSessionId: 'leader1',
    scope: 'project',
    workspaceId: ctx.ws,
    drafts: [{ title: 'A', prompt: 'pa' }],
  });
  assert.equal(results[0].ok, false);
  assert.match(results[0].error, /create failed/);
  assert.equal(ctx.tasks.all().length, 0);
});

test('task_create：投喂失败保留失败任务记录', async () => {
  const ctx = setup();
  ctx.fake.state.failPrompt = true;
  const results = await ctx.tasks.createTasks({
    leaderSessionId: 'leader1',
    scope: 'project',
    workspaceId: ctx.ws,
    drafts: [{ title: 'A', prompt: 'pa' }],
  });
  assert.equal(results[0].ok, false);
  const task = ctx.tasks.get(results[0].taskId);
  assert.equal(task.status, 'failed');
  assert.match(task.error, /prompt failed/);
});

test('turn/end completed：done + 摘要 + 产物 + 唤醒一次', async () => {
  const ctx = setup();
  const task = await createOne(ctx);
  const sid = task.workerSessionId;
  ctx.fake.ensureAgent('leader1');
  ctx.fake.pushEvent(sid, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '已完成 CSV 导出' }] } },
  });
  ctx.fake.pushEvent(sid, {
    type: 'deliverables/presented',
    data: { turn: 1, callId: 'call-1', files: [{ path: '/tmp/proj/export.csv', description: '导出文件' }] },
  });

  await ctx.tasks.handleSessionEvent({ sessionId: sid, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } });

  const updated = ctx.tasks.get(task.id);
  assert.equal(updated.status, 'done');
  assert.equal(updated.lastSummary, '已完成 CSV 导出');
  assert.deepEqual(updated.deliverables.map((item) => item.path), ['/tmp/proj/export.csv']);
  assert.equal(updated.userUnread, true);
  assert.ok(updated.finishedAt > 0);

  await ctx.scheduler.advance(1000);
  assert.equal(ctx.fake.state.followups.length, 1);
  const notice = ctx.fake.state.followups[0];
  assert.equal(notice.sessionId, 'leader1');
  assert.equal(notice.message.source.kind, 'devassistant-task');
  assert.equal(notice.message.source.form, 'notice');
  assert.match(notice.message.content[0].text, /加导出/);
  assert.match(notice.message.content[0].text, /export\.csv/);
  assert.equal(ctx.tasks.get(task.id).pendingReport, false);
  assert.equal(ctx.tasks.get(task.id).reportedSeq, 1);
});

test('turn/end error → failed 并保留原因；aborted → cancelled', async () => {
  const ctx = setup();
  const failed = await createOne(ctx);
  await ctx.tasks.handleSessionEvent({
    sessionId: failed.workerSessionId,
    event: { type: 'turn/end', reason: 'max-tokens' },
  });
  assert.equal(ctx.tasks.get(failed.id).status, 'failed');
  assert.match(ctx.tasks.get(failed.id).error, /max-tokens/);

  const cancelled = await createOne(ctx);
  await ctx.tasks.handleSessionEvent({
    sessionId: cancelled.workerSessionId,
    event: { type: 'turn/end', reason: 'aborted(user)' },
  });
  assert.equal(ctx.tasks.get(cancelled.id).status, 'cancelled');
  assert.equal(ctx.tasks.get(cancelled.id).error, null);
});

test('approval/request：进入 needs_input 且不唤醒；settle 后回到 running', async () => {
  const ctx = setup();
  const task = await createOne(ctx);
  ctx.fake.ensureAgent('leader1');

  const next = async () => {
    const current = ctx.tasks.get(task.id);
    assert.equal(current.status, 'needs_input');
    assert.equal(current.pendingRequests, 1);
    return 'approved';
  };
  const result = await ctx.tasks.handlePendingRequest({ sessionId: task.workerSessionId, requestId: 'req-1' }, next);
  assert.equal(result, 'approved');
  assert.equal(ctx.tasks.get(task.id).status, 'running');
  assert.equal(ctx.tasks.get(task.id).pendingRequests, 0);

  await ctx.scheduler.advance(5000);
  // 0.3.0：needs_input 会补发一条「待处理」提示（专用 source，不等同于任务结束汇总）。
  // 它不增加 reportedSeq、不会把任务算作已汇报，只提醒用户去处理。
  const notices = ctx.fake.state.followups.filter((item) => item.message?.source?.kind === 'devassistant-pending');
  assert.equal(notices.length, 1);
  assert.match(notices[0].message.content[0].text, /等你处理/);
  assert.equal(ctx.tasks.get(task.id).reportedSeq, 0);
  assert.equal(ctx.fake.state.followups.filter((item) => item.message?.source?.kind === 'devassistant-task').length, 0);
});

test('need_input 状态在面板可见为未读，snapshot 后清零', async () => {
  const ctx = setup();
  const task = await createOne(ctx);
  await ctx.tasks.handlePendingRequest({ sessionId: task.workerSessionId, requestId: 'r1' }, async () => {
    await flush();
    return 'ok';
  });
  const badge = ctx.tasks.badge();
  assert.equal(badge.needsInput, 0);

  // 挂起未 settle 的请求
  let release;
  const pending = ctx.tasks.handlePendingRequest({ sessionId: task.workerSessionId, requestId: 'r2' }, () => new Promise((resolve) => {
    release = () => resolve('ok');
  }));
  await flush();
  assert.equal(ctx.tasks.get(task.id).status, 'needs_input');
  assert.equal(ctx.tasks.badge().needsInput, 1);
  assert.equal(ctx.tasks.badge().unread, 1);

  const snapshot = ctx.tasks.snapshot({ kind: 'global' });
  assert.equal(snapshot.length, 1);
  assert.equal(ctx.tasks.badge().unread, 0);

  release();
  await pending;
});

test('多个任务在唤醒窗口内合并为一条通知，且只报告一次', async () => {
  const ctx = setup();
  ctx.fake.ensureAgent('leader1');
  const a = await createOne(ctx);
  ctx.fake.state.prompts.length = 0;
  const b = await createOne(ctx);

  await ctx.tasks.handleSessionEvent({ sessionId: a.workerSessionId, event: { type: 'turn/end', reason: 'completed' } });
  await ctx.tasks.handleSessionEvent({ sessionId: b.workerSessionId, event: { type: 'turn/end', reason: 'completed' } });
  await ctx.scheduler.advance(1000);
  assert.equal(ctx.fake.state.followups.length, 1);
  const text = ctx.fake.state.followups[0].message.content[0].text;
  assert.match(text, /加导出/);
  assert.equal(ctx.tasks.get(a.id).reportedSeq, 1);
  assert.equal(ctx.tasks.get(b.id).reportedSeq, 1);

  // 已在完成时报告过，用户自己继续对话不会再唤醒
  ctx.fake.pushEvent(a.workerSessionId, { type: 'turn/start' });
  await ctx.tasks.handleSessionEvent({ sessionId: a.workerSessionId, event: { type: 'turn/start' } });
  await ctx.tasks.handleSessionEvent({ sessionId: a.workerSessionId, event: { type: 'turn/end', reason: 'completed' } });
  await ctx.scheduler.advance(2000);
  assert.equal(ctx.fake.state.followups.length, 1);
  assert.equal(ctx.tasks.get(a.id).reportedSeq, 1);
});

test('关闭汇总设置后不唤醒小助', async () => {
  const ctx = setup({ notifyLeaderOnTaskEnd: false });
  ctx.fake.ensureAgent('leader1');
  const task = await createOne(ctx);
  await ctx.tasks.handleSessionEvent({ sessionId: task.workerSessionId, event: { type: 'turn/end', reason: 'completed' } });
  await ctx.scheduler.advance(5000);
  assert.equal(ctx.fake.state.followups.length, 0);
  assert.equal(ctx.tasks.get(task.id).pendingReport, false);
});

test('自定义 source 被拒时退回 runtime-context 再试', async () => {
  const ctx = setup();
  ctx.fake.ensureAgent('leader1');
  ctx.fake.state.failFollowupSource = 'devassistant-task';
  const task = await createOne(ctx);
  await ctx.tasks.handleSessionEvent({ sessionId: task.workerSessionId, event: { type: 'turn/end', reason: 'completed' } });
  await ctx.scheduler.advance(1000);
  assert.equal(ctx.fake.state.followups.length, 1);
  assert.equal(ctx.fake.state.followups[0].message.source.kind, 'runtime-context');
  assert.equal(ctx.tasks.get(task.id).pendingReport, false);
});

test('小助不在线时保留 pendingReport，后续可重试', async () => {
  const ctx = setup();
  const task = await createOne(ctx);
  await ctx.tasks.handleSessionEvent({ sessionId: task.workerSessionId, event: { type: 'turn/end', reason: 'completed' } });
  await ctx.scheduler.advance(1000);
  assert.equal(ctx.fake.state.followups.length, 0);
  assert.equal(ctx.tasks.get(task.id).pendingReport, true);

  ctx.fake.ensureAgent('leader1');
  await ctx.tasks.flushWakeQueue();
  // 已被 flush 清空，需要重新入队
  await ctx.tasks.handleSessionEvent({ sessionId: task.workerSessionId, event: { type: 'turn/end', reason: 'completed' } });
  await ctx.scheduler.advance(1000);
  assert.equal(ctx.fake.state.followups.length, 1);
});

test('retryPendingReports 重新入队离线期间未汇报的任务', async () => {
  const ctx = setup();
  const task = await createOne(ctx);
  await ctx.tasks.handleSessionEvent({ sessionId: task.workerSessionId, event: { type: 'turn/end', reason: 'completed' } });
  await ctx.scheduler.advance(1000);
  assert.equal(ctx.tasks.get(task.id).pendingReport, true);

  ctx.fake.ensureAgent('leader1');
  ctx.tasks.retryPendingReports();
  await ctx.scheduler.advance(1000);
  assert.equal(ctx.fake.state.followups.length, 1);
  assert.equal(ctx.tasks.get(task.id).pendingReport, false);
});

test('cancelTask：取消执行会话、标记 cancelled 并通知', async () => {
  const ctx = setup();
  ctx.fake.ensureAgent('leader1');
  const task = await createOne(ctx);
  const result = await ctx.tasks.cancelTask(task.id);
  assert.equal(result.ok, true);
  assert.deepEqual(ctx.fake.state.cancels, [task.workerSessionId]);
  assert.equal(ctx.tasks.get(task.id).status, 'cancelled');
  await ctx.scheduler.advance(1000);
  assert.equal(ctx.fake.state.followups.length, 1);

  const again = await ctx.tasks.cancelTask(task.id);
  assert.equal(again.ok, false);
});

test('followupTask：给执行会话追加来源明确的指令', async () => {
  const ctx = setup();
  const task = await createOne(ctx);
  ctx.fake.ensureAgent(task.workerSessionId);
  const result = await ctx.tasks.followupTask(task.id, '再补一个测试');
  assert.equal(result.ok, true);
  assert.equal(ctx.fake.state.followups.length, 1);
  assert.equal(ctx.fake.state.followups[0].message.source.kind, 'devassistant-task');
  assert.equal(ctx.fake.state.followups[0].message.content[0].text, '再补一个测试');
  assert.equal(ctx.tasks.get(task.id).pendingReport, true);
});

test('reconcile：会话被删 → failed；空闲会话仍标运行 → 读日志收尾', async () => {
  const ctx = setup();
  const ghost = await createOne(ctx);
  ctx.fake.state.sessions.delete(ghost.workerSessionId);
  const result = await ctx.tasks.reconcile();
  assert.equal(result.changed >= 1, true);
  assert.equal(ctx.tasks.get(ghost.id).status, 'failed');
  assert.match(ctx.tasks.get(ghost.id).error, /会话已不存在/);

  const idle = await createOne(ctx);
  const session = ctx.fake.state.sessions.get(idle.workerSessionId);
  session.running = false;
  ctx.fake.pushEvent(idle.workerSessionId, { type: 'assistant/message', content: '收尾摘要' });
  ctx.fake.pushEvent(idle.workerSessionId, { type: 'turn/end', reason: 'completed' });
  await ctx.tasks.reconcile();
  assert.equal(ctx.tasks.get(idle.id).status, 'done');
  assert.equal(ctx.tasks.get(idle.id).lastSummary, '收尾摘要');
});

test('任务索引持久化，重建后仍可读', async () => {
  const ctx = setup();
  const task = await createOne(ctx);
  assert.equal(ctx.store.read().tasks.length, 1);
  assert.equal(ctx.store.read().tasks[0].id, task.id);
  assert.equal(ctx.store.read().tasks[0].workerSessionId, task.workerSessionId);
});

/* ------------------------------ 0.3.0：P2 等你处理可见 ------------------------------ */

test('0.3.0 P2：needs_input 时给 leader 发待处理提示（含类型），不置 pendingReport 不增加 reportedSeq', async () => {
  const ctx = setup();
  const task = await createOne(ctx);
  ctx.fake.ensureAgent('leader1');
  ctx.fake.state.followups.length = 0;

  // 审批挂起
  let release;
  const pending = ctx.tasks.handlePendingRequest(
    { sessionId: task.workerSessionId, requestId: 'req-appr', toolName: 'bash' },
    () => new Promise((resolve) => {
      release = () => resolve('allowed');
    }),
  );
  await flush();
  assert.equal(ctx.tasks.get(task.id).status, 'needs_input');
  const publicTask = ctx.tasks.snapshot({ kind: 'global' })[0];
  assert.equal(publicTask.pendingRequests, 1);
  assert.equal(publicTask.pendingRequestType, 'approval');

  const notices = ctx.fake.state.followups.filter((item) => item.message?.source?.kind === 'devassistant-pending');
  assert.equal(notices.length, 1);
  assert.match(notices[0].message.content[0].text, /加导出/);
  assert.match(notices[0].message.content[0].text, /等待审批/);
  assert.equal(ctx.tasks.get(task.id).reportedSeq, 0);

  release();
  await pending;
  assert.equal(ctx.tasks.get(task.id).status, 'running');
  // 回到 running 后再进入 needs_input（另一个请求）应再发一条；同一次挂起期间重复进入不重复发
  let release2;
  const pending2 = ctx.tasks.handlePendingRequest(
    { sessionId: task.workerSessionId, requestId: 'req-q', questions: [{ id: 'q1', question: '继续吗？' }] },
    () => new Promise((resolve) => {
      release2 = () => resolve({ answers: [] });
    }),
  );
  await flush();
  assert.equal(ctx.tasks.toPublic(ctx.tasks.get(task.id)).pendingRequestType, 'user_question');
  const notices2 = ctx.fake.state.followups.filter((item) => item.message?.source?.kind === 'devassistant-pending');
  assert.equal(notices2.length, 2);
  assert.match(notices2[1].message.content[0].text, /等待你回答/);
  release2();
  await pending2;
});

test('0.3.0 P2：leader 不在线时不唤醒（不 resolveAgent）也不报错', async () => {
  const ctx = setup();
  const task = await createOne(ctx);
  // 没有 ensureAgent('leader1')：leader 不在线
  let release;
  const pending = ctx.tasks.handlePendingRequest(
    { sessionId: task.workerSessionId, requestId: 'req-offline' },
    () => new Promise((resolve) => {
      release = () => resolve('ok');
    }),
  );
  await flush();
  assert.equal(ctx.tasks.get(task.id).status, 'needs_input');
  // fake 的 resolveAgent 会创建 agent；这里必须没有被调用（否则 leader 会被唤起）
  assert.equal(ctx.fake.state.agents.has('leader1'), false);
  assert.equal(ctx.fake.state.followups.length, 0);
  release();
  await pending;
});

test('0.3.0 P2：关闭“等你处理时通知小助”后不发提示', async () => {
  const ctx = setup({ notifyLeaderOnNeedsInput: false });
  const task = await createOne(ctx);
  ctx.fake.ensureAgent('leader1');
  ctx.fake.state.followups.length = 0;
  await ctx.tasks.handlePendingRequest({ sessionId: task.workerSessionId, requestId: 'r1' }, async () => 'ok');
  await flush();
  assert.equal(ctx.fake.state.followups.filter((item) => item.message?.source?.kind === 'devassistant-pending').length, 0);
});

test('0.3.0 P4：countsOf 按状态分组计数', async () => {
  const ctx = setup();
  const running = await createOne(ctx);
  const done = await createOne(ctx, { drafts: [{ title: '已完成任务', prompt: 'p2' }] });
  const failed = await createOne(ctx, { drafts: [{ title: '失败任务', prompt: 'p3' }] });
  const needs = await createOne(ctx, { drafts: [{ title: '待你处理', prompt: 'p4' }] });
  await ctx.tasks.handleSessionEvent({ sessionId: done.workerSessionId, event: { type: 'turn/end', reason: 'completed' } });
  await ctx.tasks.handleSessionEvent({ sessionId: failed.workerSessionId, event: { type: 'turn/end', reason: 'error', error: { message: 'boom' } } });
  let release;
  const pending = ctx.tasks.handlePendingRequest({ sessionId: needs.workerSessionId, requestId: 'r1' }, () => new Promise((resolve) => {
    release = () => resolve('ok');
  }));
  await flush();

  const counts = ctx.tasks.countsOf({ kind: 'global' });
  assert.equal(counts.total, 4);
  assert.equal(counts.running, 1);
  assert.equal(counts.done, 1);
  assert.equal(counts.failed, 1);
  assert.equal(counts.needsInput, 1);
  assert.equal(counts.cancelled, 0);
  assert.equal(counts.inProgress, 1);
  assert.equal(counts.finished, 1);
  assert.equal(counts.notStarted, 1);
  assert.equal(running.status, 'running');

  release();
  await pending;
  assert.equal(ctx.tasks.countsOf({ kind: 'global' }).needsInput, 0);
  assert.equal(ctx.tasks.countsOf({ kind: 'global' }).running, 2);
});

/* ------------------------------ 0.3.0：P3 理解不对的出口 ------------------------------ */

test('0.3.0 P3：reworkTask 向执行会话追加纠错指令并重新激活已结束任务', async () => {
  const ctx = setup();
  const task = await createOne(ctx);
  ctx.fake.ensureAgent('leader1');
  await ctx.tasks.handleSessionEvent({ sessionId: task.workerSessionId, event: { type: 'turn/end', reason: 'completed' } });
  await flush();
  assert.equal(ctx.tasks.get(task.id).status, 'done');

  ctx.fake.ensureAgent(task.workerSessionId);
  ctx.fake.state.followups.length = 0;
  const result = await ctx.tasks.reworkTask(task.id, '不是导出 CSV，是 TSV；另外补一个按钮');
  assert.equal(result.ok, true);
  assert.equal(result.reworkCount, 1);
  assert.equal(ctx.tasks.get(task.id).status, 'running');
  assert.equal(ctx.tasks.get(task.id).finishedAt, 0);
  assert.equal(ctx.fake.state.followups.length, 1);
  const msg = ctx.fake.state.followups[0].message;
  assert.equal(msg.source.kind, 'devassistant-task');
  assert.match(msg.content[0].text, /不是导出 CSV/);
  assert.match(msg.content[0].text, /纠错/);
  // 不新建任务
  assert.equal(ctx.tasks.all().length, 1);
});

test('0.3.0 P3：redispatchTask 停止旧任务并在新会话重新派活', async () => {
  const ctx = setup();
  const task = await createOne(ctx);
  ctx.fake.ensureAgent('leader1');
  ctx.fake.state.cancels.length = 0;
  const result = await ctx.tasks.redispatchTask(task.id, '这次只改 README 的第一节');
  assert.equal(result.ok, true);
  assert.notEqual(result.taskId, task.id);
  const oldTask = ctx.tasks.get(task.id);
  const newTask = ctx.tasks.get(result.taskId);
  assert.equal(oldTask.status, 'cancelled');
  assert.equal(oldTask.redispatchTo, newTask.id);
  assert.equal(newTask.status, 'running');
  assert.ok(newTask.workerSessionId);
  assert.notEqual(newTask.workerSessionId, task.workerSessionId);
  assert.equal(ctx.tasks.all().length, 2);
  const lastPrompt = ctx.fake.state.prompts.at(-1);
  assert.equal(lastPrompt.sessionId, newTask.workerSessionId);
  assert.equal(lastPrompt.content[0].text, '这次只改 README 的第一节');
  // 旧任务被取消（执行会话 cancel 被调用）
  assert.equal(ctx.fake.state.cancels.includes(task.workerSessionId), true);
});

test('0.3.0 P3：hide/unhide 只影响默认视图，数据保留', async () => {
  const ctx = setup();
  const task = await createOne(ctx);
  const hidden = ctx.tasks.setHidden(task.id, true);
  assert.equal(hidden.ok, true);
  assert.equal(ctx.tasks.get(task.id).hidden, true);
  assert.equal(ctx.tasks.snapshot({ kind: 'global' })[0].hidden, true);
  assert.equal(ctx.tasks.all().length, 1);
  ctx.tasks.setHidden(task.id, false);
  assert.equal(ctx.tasks.snapshot({ kind: 'global' })[0].hidden, false);
});

test('0.3.0 W3：取消后迟到 turn/start 不把任务改回 running', async () => {
  const ctx = setup();
  const task = await createOne(ctx);
  ctx.fake.ensureAgent('leader1');
  await ctx.tasks.cancelTask(task.id);
  assert.equal(ctx.tasks.get(task.id).status, 'cancelled');
  await ctx.tasks.handleSessionEvent({ sessionId: task.workerSessionId, event: { type: 'turn/start' } });
  assert.equal(ctx.tasks.get(task.id).status, 'cancelled');
});

test('0.3.0 P2：待处理类型优先按事件名判定，payload 缺少 questions/toolName 也能区分', async () => {
  const ctx = setup();
  const task = await createOne(ctx);
  let release;
  const pending = ctx.tasks.handlePendingRequest(
    { sessionId: task.workerSessionId, requestId: 'req-by-event' },
    () => new Promise((resolve) => {
      release = () => resolve('ok');
    }),
    'user-questions/request',
  );
  await flush();
  const publicTask = ctx.tasks.toPublic(ctx.tasks.get(task.id));
  assert.equal(publicTask.pendingRequestType, 'user_question');
  assert.equal(publicTask.pendingRequests, 1);

  // 同样的 payload 由 approval 事件触发时应识别为审批
  release();
  await pending;
  let release2;
  const pending2 = ctx.tasks.handlePendingRequest(
    { sessionId: task.workerSessionId, requestId: 'req-by-approval' },
    () => new Promise((resolve) => {
      release2 = () => resolve('approved');
    }),
    'approval/request',
  );
  await flush();
  assert.equal(ctx.tasks.toPublic(ctx.tasks.get(task.id)).pendingRequestType, 'approval');
  release2();
  await pending2;
  assert.equal(ctx.tasks.get(task.id).status, 'running');
});
