import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLeaderPrompt } from '../../host/prompt.js';

function promptFor(questionToolAvailable) {
  return buildLeaderPrompt({
    role: 'project',
    project: { id: 'ws_1', title: 'Demo', path: '/tmp/demo' },
    homeFiles: { projectFile: '/tmp/demo/.devassistant/MEMORY.md', home: '/tmp/home' },
    settings: { language: '中文' },
    questionToolAvailable,
  });
}

test('0.2.6 提示词：有提问工具时要求给出 2–4 个选项并等回答', () => {
  const text = promptFor(true);
  const tools = text.slice(text.indexOf('## 可用工具'));
  assert.match(text, /信息不足、有歧义或猜错代价高时/);
  assert.match(text, /用 ask_user_question 向用户提问/);
  assert.match(text, /每个问题给 2–4 个具体选项/);
  assert.match(text, /把推荐选项放在第一个/);
  assert.match(text, /（推荐）/);
  assert.match(text, /一次最多问 2–3 个关键问题/);
  assert.match(text, /提问后等用户回答/);
  assert.match(text, /拿到回答前不要派活/);
  assert.match(text, /能用合理假设解决的就别打扰用户/);
  assert.match(tools, /ask_user_question：信息不足或有歧义时向用户提问并给出选项/);
  assert.match(text, /提问的标题、问题和选项也跟随用户语言/);
});

test('0.2.6 提示词：没有提问工具时如实退回文字提问，不列出该工具', () => {
  const text = promptFor(false);
  const tools = text.slice(text.indexOf('## 可用工具'));
  assert.match(text, /当前部署没有提供向用户提问的工具/);
  assert.match(text, /用对话文字向用户提问/);
  assert.match(text, /每个问题给 2–4 个可能的选项并标出推荐项/);
  assert.match(text, /等用户回答再继续/);
  assert.equal(text.includes('ask_user_question'), false);
  assert.match(tools, /当前部署没有提供向用户提问的工具/);
});
