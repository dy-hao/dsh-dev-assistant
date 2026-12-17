import test from 'node:test';
import assert from 'node:assert/strict';
import {
  errorTextOf,
  eventText,
  eventsOf,
  extractDeliverables,
  extractLastAssistantText,
  extractLastTurnEnd,
  hashPrompt,
  normalizeTurnReason,
  projectConversation,
  requestIdOf,
  sessionIdOf,
  textOf,
  truncate,
  truncateTitle,
  turnEndStatus,
} from '../../host/extract.js';

test('textOf 支持字符串、内容块与嵌套内容', () => {
  assert.equal(textOf('hi'), 'hi');
  assert.equal(textOf([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), 'a\nb');
  assert.equal(textOf({ content: 'nested' }), 'nested');
  assert.equal(textOf(null), '');
  assert.equal(textOf({ image: 'x' }), '');
});

test('textOf 忽略 reasoning / tool-call 内容块，只保留用户可见 text', () => {
  const content = [
    { type: 'reasoning', text: '内部思考：先看项目' },
    { type: 'text', text: '给用户的答复' },
    { type: 'tool-call', id: 'c1', name: 'read', arguments: '{"path":"a"}' },
  ];
  assert.equal(textOf(content), '给用户的答复');
  assert.equal(textOf([{ type: 'reasoning', text: '只有思考' }]), '');
  assert.equal(textOf([{ type: 'tool-call', id: 'c1' }]), '');
});

test('projectConversation 不把 assistant reasoning 投影进对话', () => {
  const events = [
    { seq: 1, type: 'user/message', content: '帮我看看', source: { kind: 'user' } },
    {
      seq: 2,
      type: 'assistant/message',
      content: [
        { type: 'reasoning', text: 'Let me try task_create first.' },
        { type: 'text', text: '已经派活了。' },
      ],
    },
  ];
  assert.deepEqual(projectConversation(events, 10), [
    { role: 'user', text: '帮我看看', seq: 1, at: 0 },
    { role: 'assistant', text: '已经派活了。', seq: 2, at: 0 },
  ]);
});

test('sessionIdOf / requestIdOf 兼容多种事件形状', () => {
  assert.equal(sessionIdOf({ sessionId: 's1' }), 's1');
  assert.equal(sessionIdOf({ session: { id: 's2' } }), 's2');
  assert.equal(sessionIdOf({ session: { sessionId: 's3' } }), 's3');
  assert.equal(sessionIdOf({ session: 's4' }), 's4');
  assert.equal(sessionIdOf(null), '');
  assert.equal(requestIdOf({ requestId: 'r1' }), 'r1');
  assert.equal(requestIdOf({ id: 'r2' }), 'r2');
  assert.equal(requestIdOf({ request: { id: 'r3' } }), 'r3');
});

test('turnEndStatus 映射 completed/aborted/其他原因', () => {
  assert.equal(turnEndStatus('completed'), 'done');
  assert.equal(turnEndStatus('aborted(user)'), 'cancelled');
  assert.equal(turnEndStatus('aborted'), 'cancelled');
  assert.equal(turnEndStatus('error'), 'failed');
  assert.equal(turnEndStatus('max-tokens'), 'failed');
  assert.equal(turnEndStatus('blocked'), 'failed');
  assert.equal(turnEndStatus('forked'), 'failed');
  assert.equal(turnEndStatus(undefined), 'done');
  assert.equal(normalizeTurnReason({ kind: 'ABORTED' }), 'aborted');
});

test('eventText 兼容 data/message/payload 包裹', () => {
  assert.equal(eventText({ type: 'x', text: 't' }), 't');
  assert.equal(eventText({ type: 'x', data: { message: { content: [{ type: 'text', text: 'd' }] } } }), 'd');
  assert.equal(eventText({ payload: { content: 'p' } }), 'p');
  assert.equal(eventText({ type: 'x' }), '');
});

test('eventsOf 兼容 events/messages/log 与数组', () => {
  assert.deepEqual(eventsOf([{ type: 'a' }]), [{ type: 'a' }]);
  assert.equal(eventsOf({ events: [{ type: 'a' }] }).length, 1);
  const fromMessages = eventsOf({ messages: [{ role: 'assistant', content: 'yo' }] });
  assert.equal(fromMessages[0].type, 'assistant/message');
  assert.equal(fromMessages[0].content, 'yo');
  assert.equal(eventsOf({ log: [{ type: 'b' }] })[0].type, 'b');
  assert.deepEqual(eventsOf(null), []);
});

test('textOf 按 kind 忽略 DSH 真实形状的 reasoning / tool-call 块', () => {
  const content = [
    { kind: 'reasoning', text: '内部思考：先看项目' },
    { kind: 'text', text: '给用户的答复' },
    { kind: 'tool-call', id: 'c1', name: 'read' },
    { kind: 'tool-result', text: '工具输出' },
  ];
  assert.equal(textOf(content), '给用户的答复');
  const events = [{ type: 'assistant/message', content }];
  assert.equal(extractLastAssistantText(events), '给用户的答复');
  assert.deepEqual(projectConversation(events, 10), [{ role: 'assistant', text: '给用户的答复', seq: 0, at: 0 }]);
});

test('extractLastAssistantText 取最后一条助手文本', () => {
  const events = [
    { type: 'assistant/message', content: 'first' },
    { type: 'user/message', content: 'noise' },
    { type: 'assistant/message', content: [{ type: 'text', text: 'second' }] },
  ];
  assert.equal(extractLastAssistantText(events), 'second');
  assert.equal(extractLastAssistantText([]), '');
});

test('extractLastTurnEnd 取最后一个 turn/end 的原因', () => {
  const events = [
    { type: 'turn/end', reason: 'completed' },
    { type: 'turn/start' },
    { type: 'turn/end', data: { reason: 'error' } },
  ];
  assert.equal(extractLastTurnEnd(events), 'error');
  assert.equal(extractLastTurnEnd([{ type: 'turn/start' }]), null);
});

test('extractDeliverables 归一化并去重', () => {
  const events = [
    {
      type: 'deliverables/presented',
      deliverables: [
        { path: '/tmp/a.csv', description: '导出文件' },
        { absolutePath: '/tmp/b.csv' },
        { path: '/tmp/a.csv' },
        '/tmp/c.csv',
        { nope: true },
      ],
    },
    { type: 'deliverables/presented', data: { presented: [{ file: '/tmp/d.csv', title: 'D' }] } },
  ];
  const items = extractDeliverables(events);
  assert.deepEqual(
    items.map((item) => item.path),
    ['/tmp/a.csv', '/tmp/b.csv', '/tmp/c.csv', '/tmp/d.csv'],
  );
  assert.equal(items[0].description, '导出文件');
  assert.equal(items[3].description, 'D');
  assert.equal(extractDeliverables(events, 2).length, 2);
});

test('projectConversation 只保留用户来源与助手文本', () => {
  const events = [
    { seq: 1, type: 'user/message', content: '我的问题', source: { kind: 'user' } },
    { seq: 2, type: 'user/message', content: '任务通知', source: { kind: 'devassistant-task' } },
    { seq: 3, type: 'assistant/message', content: '回答' },
    { seq: 4, type: 'tool/call', text: '工具调用' },
  ];
  const projected = projectConversation(events, 10);
  assert.deepEqual(projected.map((item) => item.role), ['user', 'assistant']);
  assert.deepEqual(projected.map((item) => item.text), ['我的问题', '回答']);
  assert.equal(projectConversation(events, 1).length, 1);
  assert.equal(projectConversation(events, 1)[0].text, '回答');
});

test('truncate / truncateTitle / hashPrompt', () => {
  assert.equal(truncate('abcdef', 10), 'abcdef');
  assert.equal(truncate('abcdef', 4), 'abc…');
  assert.equal(truncateTitle('  a   b  '), 'a b');
  assert.equal(hashPrompt('x').length, 16);
  assert.equal(hashPrompt('x'), hashPrompt('x'));
  assert.notEqual(hashPrompt('x'), hashPrompt('y'));
});

test('errorTextOf 提取错误信息', () => {
  assert.equal(errorTextOf({ error: { message: 'boom' } }), 'boom');
  assert.equal(errorTextOf({ data: { error: { message: 'nested' } } }), 'nested');
  assert.equal(errorTextOf({}), '');
});
