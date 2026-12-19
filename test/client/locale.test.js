import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.join(import.meta.dirname, '..', '..');
const readLocale = (name) => JSON.parse(fs.readFileSync(path.join(root, 'locale', name), 'utf8'));

function flatten(value, prefix = '', out = {}) {
  for (const [key, item] of Object.entries(value ?? {})) {
    const next = prefix ? `${prefix}.${key}` : key;
    if (item && typeof item === 'object') flatten(item, next, out);
    else out[next] = item;
  }
  return out;
}

test('0.3.0 locale：中英文键集合同步且无空文案', () => {
  const en = flatten(readLocale('en.json'));
  const zh = flatten(readLocale('zh.json'));
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  for (const [key, value] of Object.entries({ ...en, ...zh })) {
    assert.equal(typeof value, 'string', `${key} 应为字符串`);
    assert.ok(value.trim(), `${key} 不应为空`);
  }
  // 这两个是 DSH 插件列表/市场读取的包级元数据，必须保持可用
  assert.equal(readLocale('zh.json').meta.title, '小助');
  assert.equal(readLocale('en.json').meta.title, 'Dev Assistant');
  assert.ok(readLocale('zh.json').meta.description);
  assert.ok(readLocale('en.json').meta.description);
});
