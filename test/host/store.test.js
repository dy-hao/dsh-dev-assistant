import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isSamePath, resolvePaths } from '../../host/paths.js';
import { SETTING_DEFAULTS, createJsonStore, createSettingsService } from '../../host/store.js';
import { createTestLogger, createTestPaths } from './support/fake.js';

test('resolvePaths 遵循 DSH_HOME，缺失时退回 ~/.dsh', () => {
  const custom = resolvePaths({ DSH_HOME: '/tmp/dsh-home' }, '/home/someone');
  const customRoot = path.resolve('/tmp/dsh-home');
  assert.equal(custom.base, path.join(customRoot, 'devassistant'));
  assert.equal(custom.home, path.join(customRoot, 'devassistant', 'home'));
  assert.equal(custom.leadersFile, path.join(customRoot, 'devassistant', 'leaders.json'));

  const fallback = resolvePaths({}, '/home/someone');
  assert.equal(fallback.base, path.join('/home/someone', '.dsh', 'devassistant'));
  assert.equal(isSamePath(fallback.home, path.join('/home/someone', '.dsh', 'devassistant', 'home')), true);
  assert.equal(isSamePath('/a', '/b'), false);
});

test('createJsonStore 原子写、读取容忍缺失与损坏', () => {
  const paths = createTestPaths('devassistant-store-');
  const logger = createTestLogger();
  const file = path.join(paths.base, 'demo.json');
  const store = createJsonStore({ file, defaults: { a: 1, nested: { b: 2 } }, logger, label: 'demo.json' });

  assert.deepEqual(store.read(), { a: 1, nested: { b: 2 } });
  store.write({ a: 2 });
  assert.deepEqual(store.read(), { a: 2 });
  assert.equal(fs.readFileSync(file, 'utf8').includes('"a": 2'), true);

  fs.writeFileSync(file, '{ not json', 'utf8');
  assert.deepEqual(store.read(), { a: 1, nested: { b: 2 } });
  assert.equal(logger.warnings.length > 0, true);

  fs.writeFileSync(file, '[1,2,3]', 'utf8');
  assert.deepEqual(store.read(), { a: 1, nested: { b: 2 } });

  const updated = store.update((current) => ({ ...current, a: current.a + 10 }));
  assert.equal(updated.a, 11);
  assert.deepEqual(store.read(), { a: 11, nested: { b: 2 } });
});

test('settings 服务：默认值、patch 只保留已知字段', () => {
  const paths = createTestPaths('devassistant-settings-');
  const store = createJsonStore({ file: paths.settingsFile, defaults: { ...SETTING_DEFAULTS }, logger: createTestLogger() });
  const service = createSettingsService({ store, logger: createTestLogger() });

  assert.deepEqual(service.read(), { ...SETTING_DEFAULTS });
  const patched = service.patch({ notifyLeaderOnTaskEnd: false, unknown: 'x', workerPermissionPreset: ' read-only ' });
  assert.equal(patched.notifyLeaderOnTaskEnd, false);
  assert.equal(patched.workerPermissionPreset, 'read-only');
  assert.equal('unknown' in patched, false);
  assert.deepEqual(service.read(), patched);

  service.patch({ interceptWorkspaceClicks: 'no' });
  assert.equal(service.read().interceptWorkspaceClicks, true);
});

test('settings 服务：presets 目录容错', () => {
  const paths = createTestPaths('devassistant-presets-');
  const store = createJsonStore({ file: paths.settingsFile, defaults: { ...SETTING_DEFAULTS } });
  const stringService = createSettingsService({
    store,
    logger: createTestLogger(),
    permissionPresets: { catalog: () => ['read-only', { name: 'default', title: '默认' }] },
  });
  assert.deepEqual(stringService.presets(), [
    { value: 'read-only', label: 'read-only' },
    { value: 'default', label: '默认' },
  ]);

  const brokenService = createSettingsService({
    store,
    logger: createTestLogger(),
    permissionPresets: {
      catalog() {
        throw new Error('nope');
      },
    },
  });
  assert.deepEqual(brokenService.presets(), []);
  assert.deepEqual(createSettingsService({ store, logger: createTestLogger() }).presets(), []);
});

test('settings 服务：0.2.5 范围显示开关默认值、持久化与旧设置兼容', () => {
  const paths = createTestPaths('devassistant-range-');
  const store = createJsonStore({ file: paths.settingsFile, defaults: { ...SETTING_DEFAULTS }, logger: createTestLogger() });
  const service = createSettingsService({ store, logger: createTestLogger() });

  // 默认：两个入口都开、插件列表图标开关是开 —— 与 0.2.4 不隐藏时行为一致
  assert.equal(service.read().globalScopeEnabled, true);
  assert.equal(service.read().projectScopeEnabled, true);
  assert.equal(service.read().pluginListIcon, true);

  const patched = service.patch({ projectScopeEnabled: false, globalScopeEnabled: false });
  assert.equal(patched.projectScopeEnabled, false);
  assert.equal(patched.globalScopeEnabled, false);
  // 落盘到 settings.json；类型不对的值在 sanitize 阶段被忽略（保留当前值 / 回退默认）
  const onDisk = JSON.parse(fs.readFileSync(paths.settingsFile, 'utf8'));
  assert.equal(onDisk.projectScopeEnabled, false);
  assert.equal(onDisk.globalScopeEnabled, false);
  const afterInvalid = service.patch({ globalScopeEnabled: 'nope', projectScopeEnabled: 1 });
  assert.equal('globalScopeEnabled' in afterInvalid, true, '字段仍在返回结果里');
  assert.equal(afterInvalid.globalScopeEnabled, true, '非法值被忽略，回退默认 true');
  assert.equal(afterInvalid.projectScopeEnabled, true);

  // 旧 settings.json（0.2.4 没有新字段）→ 有 leaders 记录的老用户保留项目入口
  const legacyPaths = createTestPaths('devassistant-legacy-');
  fs.writeFileSync(
    legacyPaths.settingsFile,
    JSON.stringify({ workerPermissionPreset: '', notifyLeaderOnTaskEnd: true, interceptWorkspaceClicks: true, leaderName: '小助' }),
    'utf8',
  );
  const legacyStore = createJsonStore({ file: legacyPaths.settingsFile, defaults: { ...SETTING_DEFAULTS }, logger: createTestLogger() });
  const legacyService = createSettingsService({
    store: legacyStore,
    logger: createTestLogger(),
    getLeaders: () => ({ global: { leaderSessionId: 'sess-g', workspaceId: 'ws-g' }, projects: { ws_old: { leaderSessionId: 'sess-p' } } }),
  });
  assert.equal(legacyService.read().projectScopeEnabled, true);
  assert.equal(legacyService.read().globalScopeEnabled, true);

  // 没有 leaders 记录的新用户也保持默认全开（隐藏是用户主动选择）
  const freshService = createSettingsService({
    store: legacyStore,
    logger: createTestLogger(),
    getLeaders: () => ({ global: { leaderSessionId: null, workspaceId: null }, projects: {} }),
  });
  assert.equal(freshService.read().projectScopeEnabled, true);
  assert.equal(freshService.read().globalScopeEnabled, true);
});

test('0.3.0 settings：旧默认名归一为「小助」并写回；自定义名保留', () => {
  const paths = createTestPaths('devassistant-legacyname-');
  const legacyNames = [
    String.fromCharCode(84, 114, 97, 101, 23453),
    String.fromCharCode(84, 114, 97, 101, 32, 23453),
    String.fromCharCode(84, 82, 65, 69, 32, 23453),
    String.fromCharCode(84, 114, 97, 101, 32, 66, 97, 111),
    String.fromCharCode(84, 82, 65, 69, 32, 66, 97, 111),
  ];
  for (const legacy of legacyNames) {
    fs.writeFileSync(paths.settingsFile, JSON.stringify({ leaderName: legacy, customKeep: 'x' }), 'utf8');
    const store = createJsonStore({ file: paths.settingsFile, defaults: { ...SETTING_DEFAULTS }, logger: createTestLogger() });
    const service = createSettingsService({ store, logger: createTestLogger() });
    assert.equal(service.read().leaderName, '小助', `旧默认名 ${legacy} 应归一为小助`);
    // 写回 settings.json（保留其它字段）
    const onDisk = JSON.parse(fs.readFileSync(paths.settingsFile, 'utf8'));
    assert.equal(onDisk.leaderName, '小助');
    assert.equal(onDisk.customKeep, 'x');
    // 再次读取仍是「小助」，不会每次重映射
    assert.equal(service.read().leaderName, '小助');
  }

  // 自定义名称不被覆盖，也不触发写回
  fs.writeFileSync(paths.settingsFile, JSON.stringify({ leaderName: '老张的助理' }), 'utf8');
  const customStore = createJsonStore({ file: paths.settingsFile, defaults: { ...SETTING_DEFAULTS }, logger: createTestLogger() });
  const customService = createSettingsService({ store: customStore, logger: createTestLogger() });
  assert.equal(customService.read().leaderName, '老张的助理');
  assert.equal(JSON.parse(fs.readFileSync(paths.settingsFile, 'utf8')).leaderName, '老张的助理');

  // 只是「看起来像」的其它名字（多一个字）也不动
  fs.writeFileSync(paths.settingsFile, JSON.stringify({ leaderName: '小助的助理' }), 'utf8');
  assert.equal(customService.read().leaderName, '小助的助理');
});

test('0.3.0 settings：interceptWorkspaceClicks 并入 projectScopeEnabled（旧开关兼容）', () => {
  const paths = createTestPaths('devassistant-intercept-');
  const legacyStore = createJsonStore({ file: paths.settingsFile, defaults: { ...SETTING_DEFAULTS }, logger: createTestLogger() });
  const legacyService = createSettingsService({
    store: legacyStore,
    logger: createTestLogger(),
    getLeaders: () => ({ global: { leaderSessionId: 'sess-g', workspaceId: 'ws-g' }, projects: { ws_old: { leaderSessionId: 'sess-p' } } }),
  });
  // 旧用户关过「点文件夹进小助」：没有 projectScopeEnabled 字段 → 由旧开关推出为 false
  fs.writeFileSync(paths.settingsFile, JSON.stringify({ interceptWorkspaceClicks: false }), 'utf8');
  assert.equal(legacyService.read().projectScopeEnabled, false);
  assert.equal(legacyService.read().interceptWorkspaceClicks, false);

  // 显式的新开关优先
  fs.writeFileSync(paths.settingsFile, JSON.stringify({ interceptWorkspaceClicks: false, projectScopeEnabled: true }), 'utf8');
  assert.equal(legacyService.read().projectScopeEnabled, true);

  // patch 新开关时旧开关同步；patch 旧开关时新开关同步
  const patchedNew = legacyService.patch({ projectScopeEnabled: false });
  assert.equal(patchedNew.interceptWorkspaceClicks, false);
  const patchedOld = legacyService.patch({ interceptWorkspaceClicks: true });
  assert.equal(patchedOld.projectScopeEnabled, true);
});
