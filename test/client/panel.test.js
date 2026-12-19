/**
 * Client 回归测试（0.2.9/0.2.10）：右侧会话打开路径 + 主面板驻留 +
 * leader 会话行整合（默认隐藏 / 点击进入小助面板）。
 *
 * 用 vm 加载单文件 client.js，配一套最小的 DSH 服务替身（layout / slots /
 * uiWorkspace / sidebarRight / sidebarRightTabs / sessionStorage），不依赖真实
 * DSH 安装目录，因此可以进 npm test。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { test } from 'node:test';

const source = fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'client.js'), 'utf8');
if (/\bconst CSS\s*=/.test(source)) throw new Error('client.js shadows the browser CSS global');

/** 最小 DOM 节点：足够让单击处理器 / leader 行标记逻辑使用 getAttribute/children/parentElement/closest。 */
function makeNode(attributes = {}) {
  const attrs = new Map(Object.entries(attributes).map(([key, value]) => [key, String(value)]));
  const node = {
    attrs,
    children: [],
    parentElement: null,
    textContent: '',
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    setAttribute(name, value) {
      attrs.set(name, String(value));
    },
    removeAttribute(name) {
      attrs.delete(name);
    },
    querySelector() {
      return null;
    },
    contains(other) {
      if (other === node) return true;
      return node.children.some((child) => child?.contains?.(other));
    },
    closest(selector) {
      const text = String(selector);
      if (
        text === 'button' ||
        text.includes('button') ||
        text.includes('[role="button"]') ||
        text.includes('[role="menu"]') ||
        text.includes('data-devassistant-ignore')
      ) {
        return null;
      }
      if (text.includes('data-devassistant-entry')) return attrs.has('data-devassistant-entry') ? node : null;
      if (text.includes('data-devassistant-capsule')) return attrs.has('data-devassistant-capsule') ? node : null;
      if (text.includes('data-row-key') && text.includes('session:')) {
        return attrs.get('data-row-key')?.startsWith('session:') ? node : null;
      }
      if (text.includes('data-row-key') && text.includes('workspace:')) {
        return attrs.get('data-row-key')?.startsWith('workspace:') ? node : null;
      }
      return null;
    },
  };
  return node;
}

function makeSearchRow(title) {
  const row = makeNode({ class: 'qZBEgG_searchResultRow' });
  const titleNode = { textContent: title };
  row.querySelector = (selector) => (String(selector).includes('searchResultTitle') ? titleNode : null);
  return row;
}

function createLocalStorage() {
  const values = new Map();
  return {
    getItem(key) {
      return values.has(key) ? values.get(key) : null;
    },
    setItem(key, value) {
      values.set(key, String(value));
    },
    removeItem(key) {
      values.delete(key);
    },
    clear() {
      values.clear();
    },
    keys() {
      return [...values.keys()];
    },
  };
}

function createHarness({
  initialPanel = 'devassistant',
  pinned = null,
  querySelectorAll = null,
  language = 'zh-CN',
  localStorage: providedLocalStorage = null,
  fetchHandler = null,
  sidebarRight: providedSidebarRight = null,
  remote = null,
  sessions = null,
} = {}) {
  const sessionValues = new Map();
  if (pinned) sessionValues.set('dsh-dev-assistant.panel-pin', JSON.stringify(pinned));
  const localStorage = providedLocalStorage ?? createLocalStorage();
  const sessionStorage = {
    getItem(key) {
      return sessionValues.has(key) ? sessionValues.get(key) : null;
    },
    setItem(key, value) {
      sessionValues.set(key, String(value));
    },
    removeItem(key) {
      sessionValues.delete(key);
    },
  };

  const styleTags = [];
  const rootAttrs = new Map();
  const clickListeners = new Set();
  const doc = {
    head: {
      appendChild(el) {
        styleTags.push(el);
      },
    },
    body: {
      appendChild() {},
      querySelector() {
        return null;
      },
      hasAttribute() {
        return false;
      },
      getAttribute() {
        return null;
      },
      setAttribute() {},
      removeAttribute() {},
    },
    documentElement: {
      dataset: {},
      style: {},
      getAttribute(name) {
        return rootAttrs.get(name) ?? null;
      },
      setAttribute(name, value) {
        rootAttrs.set(name, String(value));
      },
      removeAttribute(name) {
        rootAttrs.delete(name);
      },
    },
    visibilityState: 'visible',
    getElementById() {
      return null;
    },
    createElement(tag) {
      return { tag, style: {}, setAttribute() {}, appendChild() {}, textContent: '' };
    },
    addEventListener(type, listener) {
      if (type === 'click') clickListeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === 'click') clickListeners.delete(listener);
    },
    querySelector() {
      return null;
    },
    querySelectorAll(selector) {
      return typeof querySelectorAll === 'function' ? querySelectorAll(selector) : [];
    },
  };

  const React = {
    Fragment: 'fragment',
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children };
    },
    useState(initial) {
      return [typeof initial === 'function' ? initial() : initial, () => {}];
    },
    useEffect() {},
    useRef(initial) {
      return { current: initial };
    },
    useMemo(fn) {
      return fn();
    },
    useCallback(fn) {
      return fn;
    },
    memo(component) {
      return component;
    },
  };

  let captured;
  const window = {
    __ModuleLoader__: {
      load(config) {
        captured = config;
      },
    },
    addEventListener() {},
    removeEventListener() {},
    matchMedia() {
      return { matches: false, addEventListener() {}, removeEventListener() {} };
    },
    location: { pathname: '/', hash: '', search: '' },
  };

  const fetchCalls = [];
  const context = vm.createContext({
    window,
    navigator: { language },
    document: doc,
    localStorage,
    sessionStorage,
    console,
    fetch: async (url, init) => {
      fetchCalls.push({ url, body: init?.body ? JSON.parse(init.body) : null });
      if (typeof fetchHandler === 'function') {
        const custom = await fetchHandler(url, init?.body ? JSON.parse(init.body) : null);
        if (custom) return custom;
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    CSS: { escape: (value) => String(value) },
    URL,
    Blob,
    React,
  });
  vm.runInContext(source, context, { filename: 'client.js' });
  if (!captured) throw new Error('ModuleLoader.load was not called');
  const plugin = captured.factory((name) => {
    if (name === 'react') return React;
    throw new Error(`unexpected require: ${name}`);
  });

  const registrations = [];
  const slotListeners = new Map();
  const panelListeners = new Set();
  const disposers = [];
  const openedSessions = [];
  const selectedPanels = [];
  let activePanelId = initialPanel;
  let rightbarOpenCalls = 0;
  const openResourceCalls = [];

  const notifySlot = (name) => {
    for (const listener of [...(slotListeners.get(name) ?? [])]) listener();
  };

  const panelInfo = {
    getSnapshot() {
      return { activePanelId };
    },
    subscribe(listener) {
      panelListeners.add(listener);
      return () => panelListeners.delete(listener);
    },
  };
  const selectPanel = (id) => {
    selectedPanels.push(id);
    activePanelId = id;
    for (const listener of [...panelListeners]) listener();
  };

  const layout = {
    selectPanel,
    openRightbar() {
      rightbarOpenCalls += 1;
    },
    openSettings() {},
    panelInfo,
  };
  const slots = {
    inject(owner, callback) {
      const dispose = callback();
      return () => dispose?.();
    },
    register(options, component) {
      const row = { owner: options.name, options, component };
      registrations.push(row);
      notifySlot(options.name);
      return () => {
        const index = registrations.indexOf(row);
        if (index >= 0) registrations.splice(index, 1);
        notifySlot(options.name);
      };
    },
    entries(name) {
      return registrations.filter((row) => row.owner === name).map((row) => ({ options: row.options }));
    },
    subscribe(name, listener) {
      if (!slotListeners.has(name)) slotListeners.set(name, new Set());
      slotListeners.get(name).add(listener);
      return () => slotListeners.get(name)?.delete(listener);
    },
  };

  const sidebarRight = {
    ...(providedSidebarRight ?? {}),
    openTab: providedSidebarRight?.openTab ?? (() => {
      rightbarOpenCalls += 1;
    }),
    openResource: providedSidebarRight?.openResource ?? ((address, options) => {
      openResourceCalls.push({ address, options });
      throw new Error('sidebarRight: no session surface is mounted');
    }),
  };

  const ctx = {
    slots,
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return () => dispose?.();
    },
    get(name) {
      if (name === 'layout') return layout;
      if (name === 'uiWorkspace') {
        return {
          openSession(id) {
            openedSessions.push(id);
          },
        };
      }
      if (name === 'sidebarRight') return sidebarRight;
      if (name === 'sidebarRightTabs') {
        return {
          register() {
            return () => {};
          },
        };
      }
      if (name === 'remote') return remote;
      if (name === 'sessions') return sessions;
      return null;
    },
    layout,
    uiWorkspace: {
      openSession(id) {
        openedSessions.push(id);
      },
    },
  };

  plugin.apply(ctx);
  const debug = window.__devassistant;
  if (!debug) throw new Error('window.__devassistant was not exposed');

  const click = (target) => {
    const event = {
      target,
      prevented: false,
      stopped: false,
      preventDefault() {
        this.prevented = true;
      },
      stopPropagation() {
        this.stopped = true;
      },
    };
    for (const listener of [...clickListeners]) listener(event);
    return event;
  };

  return {
    debug,
    ctx,
    layout,
    slots,
    registrations,
    selectedPanels,
    openedSessions,
    fetchCalls,
    click,
    styleTags,
    storage: sessionStorage,
    localStorage,
    get activePanelId() {
      return activePanelId;
    },
    set activePanelId(value) {
      activePanelId = value;
    },
    get rightbarOpenCalls() {
      return rightbarOpenCalls;
    },
    sidebarRight,
    remote,
    openResourceCalls,
    mainRegistrations() {
      return registrations.filter((row) => row.owner === 'main');
    },
    dispose() {
      for (const dispose of disposers.splice(0)) {
        try {
          dispose?.();
        } catch {
          /* ignore */
        }
      }
    },
  };
}

const PIN_KEY = 'dsh-dev-assistant.panel-pin';

test('opening a task from the active Dev Assistant panel uses the in-panel side view, not the main session/panel', () => {
  const harness = createHarness();
  try {
    assert.equal(harness.debug.store.get().sideSession, null);
    assert.ok(harness.debug.panelPin().active, 'panel should be pinned while active');

    assert.equal(
      harness.debug.openTask({
        id: 'task-1',
        title: '实现 CSV 导出',
        status: 'running',
        workerSessionId: 'sess-worker-1',
      }),
      true,
    );
    const side = harness.debug.store.get().sideSession;
    assert.equal(side.sessionId, 'sess-worker-1');
    assert.equal(side.taskId, 'task-1');
    assert.equal(side.kind, 'worker');
    assert.deepEqual(harness.openedSessions, [], 'must not call uiWorkspace.openSession');
    assert.deepEqual(harness.selectedPanels, [], 'must not switch the main panel');

    // 同一会话再次点击：复用（sessionId 不变），不产生额外的主区切换。
    harness.debug.openTask({
      id: 'task-1',
      title: '实现 CSV 导出（重命名后）',
      status: 'done',
      workerSessionId: 'sess-worker-1',
    });
    assert.equal(harness.debug.store.get().sideSession.sessionId, 'sess-worker-1');
    assert.equal(harness.debug.store.get().sideSession.title, '实现 CSV 导出（重命名后）');
    assert.deepEqual(harness.selectedPanels, []);

    // 头部「打开原对话」：leader 也走右侧，仍不切主面板/主会话。
    harness.debug.store.set({ snapshot: { leader: { sessionId: 'sess-leader', running: true } } });
    assert.equal(harness.debug.openLeader(), true);
    assert.equal(harness.debug.store.get().sideSession.sessionId, 'sess-leader');
    assert.equal(harness.debug.store.get().sideSession.kind, 'leader');
    assert.deepEqual(harness.selectedPanels, []);
    assert.deepEqual(harness.openedSessions, []);
  } finally {
    harness.dispose();
  }
});

test('opening from a native leader session uses the rightbar workbench and never switches the main session', () => {
  const harness = createHarness({ initialPanel: null });
  try {
    harness.debug.openTask({
      id: 'task-2',
      title: '补齐单元测试',
      status: 'running',
      workerSessionId: 'sess-worker-2',
    });
    assert.equal(harness.debug.store.get().sideSession, null);
    assert.equal(harness.debug.store.get().activeTask.id, 'task-2');
    assert.deepEqual(harness.openedSessions, []);
    assert.ok(harness.rightbarOpenCalls > 0, 'should ask the rightbar to open the workbench');
  } finally {
    harness.dispose();
  }
});

test('user navigation away from Dev Assistant clears the pin; normal session switching is not overridden', () => {
  const harness = createHarness();
  try {
    assert.ok(harness.storage.getItem(PIN_KEY), 'active panel should have written a pin');
    harness.layout.selectPanel(null);
    assert.equal(harness.activePanelId, null);
    assert.equal(harness.storage.getItem(PIN_KEY), null, 'manual panel navigation must clear the pin');
  } finally {
    harness.dispose();
  }
});

test('when the Dev Assistant main slot disappears (HMR reload), the pin is kept and the panel is restored after re-registration', () => {
  const harness = createHarness();
  try {
    const before = harness.debug.panelPin();
    assert.ok(before.active);
    const main = harness.mainRegistrations()[0];
    assert.ok(main, 'main registration missing');

    // 模拟 dsh-client-ui-layout 的 retainMainPanels：main 槽卸载后把 activePanelId 复位。
    const index = harness.registrations.indexOf(main);
    harness.registrations.splice(index, 1);
    harness.layout.selectPanel(null);
    assert.equal(harness.activePanelId, null);
    assert.ok(harness.storage.getItem(PIN_KEY), 'involuntary slot loss must keep the pin');

    // HMR 重新注册 main 槽（同一份组件），main 槽订阅应触发恢复。
    harness.slots.register(main.options, main.component);
    assert.equal(harness.activePanelId, 'devassistant');
    assert.ok(harness.selectedPanels.includes('devassistant'));
    assert.deepEqual(harness.openedSessions, []);
  } finally {
    harness.dispose();
  }
});

test('after a client reload with a saved pin, Dev Assistant is restored (and the saved scope is restored) without touching the main session', () => {
  const harness = createHarness({
    initialPanel: null,
    pinned: { panel: 'devassistant', scope: { kind: 'project', workspaceId: 'ws-demo', title: 'Demo 项目' } },
  });
  try {
    assert.equal(harness.activePanelId, 'devassistant');
    assert.ok(harness.selectedPanels.includes('devassistant'));
    assert.equal(harness.debug.store.get().scope.kind, 'project');
    assert.equal(harness.debug.store.get().scope.workspaceId, 'ws-demo');
    assert.deepEqual(harness.openedSessions, []);
    assert.ok(harness.storage.getItem(PIN_KEY), 'restored panel should re-write its pin');
  } finally {
    harness.dispose();
  }
});

test('a different explicit panel at boot is respected and clears the stale pin', () => {
  const harness = createHarness({
    initialPanel: 'settings',
    pinned: { panel: 'devassistant', scope: { kind: 'global' } },
  });
  try {
    assert.equal(harness.activePanelId, 'settings');
    assert.deepEqual(harness.selectedPanels, []);
    assert.equal(harness.storage.getItem(PIN_KEY), null);
  } finally {
    harness.dispose();
  }
});

test('only the sidebar plugin entry and the project folder row open Dev Assistant', () => {
  const harness = createHarness({ initialPanel: null });
  try {
    harness.debug.badgeStore.set({
      globalWorkspaceId: 'ws-home',
      workspaces: [
        { id: 'ws-home', title: '小助', path: 'C:/home' },
        { id: 'ws-demo', title: 'Demo 项目', path: 'C:/work/demo' },
      ],
    });

    // ① 侧栏插件入口 → 全局小助主面板
    const entry = makeNode({ 'data-devassistant-entry': '1' });
    const entryClick = harness.click(entry);
    assert.equal(entryClick.prevented, true, 'plugin entry click must be captured');
    assert.equal(harness.debug.store.get().scope.kind, 'global');
    assert.ok(harness.selectedPanels.includes('devassistant'));
    assert.deepEqual(harness.openedSessions, []);

    // ② 项目文件夹行 → 该项目的小助主面板
    const folder = makeNode({ 'data-row-key': 'workspace:ws-demo' });
    harness.click(folder);
    assert.equal(harness.debug.store.get().scope.kind, 'project');
    assert.equal(harness.debug.store.get().scope.workspaceId, 'ws-demo');
    assert.equal(harness.debug.store.get().scope.title, 'Demo 项目');
    assert.equal(harness.selectedPanels.at(-1), 'devassistant');
    assert.deepEqual(harness.openedSessions, [], 'opening the panel must not switch the DSH main session');
  } finally {
    harness.dispose();
  }
});

test('leader session rows are hidden entries, not redirects: clicking one never enters Dev Assistant', () => {
  const harness = createHarness({ initialPanel: null });
  try {
    harness.debug.badgeStore.set({
      globalWorkspaceId: 'ws-home',
      workspaces: [
        { id: 'ws-home', title: '小助', path: 'C:/home' },
        { id: 'ws-demo', title: 'Demo 项目', path: 'C:/work/demo' },
      ],
      leaders: { global: 'sess-global', projects: ['sess-project'] },
    });
    const before = harness.selectedPanels.length;
    const globalRow = makeNode({
      'data-row-key': 'session:sess-global',
      'data-devassistant-leader-session': 'global',
    });
    const projectRow = makeNode({
      'data-row-key': 'session:sess-project',
      'data-devassistant-leader-session': 'project',
    });
    const workerRow = makeNode({ 'data-row-key': 'session:sess-worker' });
    for (const row of [globalRow, projectRow, workerRow]) {
      const event = harness.click(row);
      assert.equal(event.prevented, false, 'leader/worker session rows must not be turned into Dev Assistant entries');
    }
    assert.equal(harness.selectedPanels.length, before);
    assert.equal(harness.debug.store.get().scope.kind, 'global');
    assert.deepEqual(harness.openedSessions, []);
  } finally {
    harness.dispose();
  }
});

test('0.2.5 switches still hide the plugin entry and stop the project folder from entering Dev Assistant', () => {
  const harness = createHarness({ initialPanel: null });
  try {
    harness.debug.badgeStore.set({
      globalWorkspaceId: 'ws-home',
      workspaces: [
        { id: 'ws-home', title: '小助', path: 'C:/home' },
        { id: 'ws-demo', title: 'Demo 项目', path: 'C:/work/demo' },
      ],
    });
    harness.debug.applyRanges({ globalEnabled: false, projectEnabled: false, pluginListIcon: true });
    const before = harness.selectedPanels.length;
    const entryClick = harness.click(makeNode({ 'data-devassistant-entry': '1' }));
    const folderClick = harness.click(makeNode({ 'data-row-key': 'workspace:ws-demo' }));
    assert.equal(entryClick.prevented, false, 'hidden global entry must not open Dev Assistant');
    assert.equal(folderClick.prevented, false, 'hidden project entry must not open Dev Assistant');
    assert.equal(harness.selectedPanels.length, before);
    assert.equal(harness.debug.store.get().scope.kind, 'global');
    assert.deepEqual(harness.openedSessions, []);
  } finally {
    harness.dispose();
  }
});

test('leader session rows and the global home workspace row are marked hidden', () => {
  const homeRow = makeNode({ 'data-row-key': 'workspace:ws-home' });
  const globalRow = makeNode({ 'data-row-key': 'session:sess-global' });
  const projectRow = makeNode({ 'data-row-key': 'session:sess-project' });
  const workerRow = makeNode({ 'data-row-key': 'session:sess-worker' });

  const harness = createHarness({
    initialPanel: null,
    querySelectorAll(selector) {
      if (selector === '[data-row-key^="session:"]') return [globalRow, projectRow, workerRow];
      if (selector.includes('workspace:ws-home')) return [homeRow];
      return [];
    },
  });
  try {
    harness.debug.badgeStore.set({
      globalWorkspaceId: 'ws-home',
      workspaces: [
        { id: 'ws-home', title: '小助', path: 'C:/home' },
        { id: 'ws-demo', title: 'Demo 项目', path: 'C:/work/demo' },
      ],
      leaders: { global: 'sess-global', projects: ['sess-project'] },
    });
    harness.debug.applyEntryVisibility();

    assert.equal(globalRow.getAttribute('data-devassistant-leader-session'), 'global');
    assert.equal(projectRow.getAttribute('data-devassistant-leader-session'), 'project');
    assert.equal(workerRow.getAttribute('data-devassistant-leader-session'), null, 'worker rows must stay visible');
    assert.equal(homeRow.getAttribute('data-devassistant-global-workspace'), '1');

    const css = harness.styleTags.map((tag) => tag.textContent ?? '').join('\n');
    assert.ok(css.includes('[data-devassistant-leader-session] { display: none !important; }'));
    assert.ok(css.includes('[data-devassistant-global-workspace] { display: none !important; }'));
    assert.ok(css.includes('html[data-devassistant-global-hidden]'), '0.2.5 sidebar entry hide rule must remain');
  } finally {
    harness.dispose();
  }
});

test('leader sessions are also marked hidden in DSH session search results', () => {
  const leaderResult = makeSearchRow('小助');
  const workerResult = makeSearchRow('实现 CSV 导出');
  const harness = createHarness({
    initialPanel: null,
    querySelectorAll(selector) {
      if (selector.includes('searchResultRow')) return [leaderResult, workerResult];
      return [];
    },
  });
  try {
    harness.debug.applyEntryVisibility();
    assert.equal(leaderResult.getAttribute('data-devassistant-leader-search'), null, 'no leaders known yet: do not hide normal sessions');
    harness.debug.badgeStore.set({
      globalWorkspaceId: 'ws-home',
      leaders: { global: 'sess-global', projects: ['sess-project'] },
    });
    harness.debug.applyEntryVisibility();
    assert.equal(leaderResult.getAttribute('data-devassistant-leader-search'), '1');
    assert.equal(workerResult.getAttribute('data-devassistant-leader-search'), null);
    const css = harness.styleTags.map((tag) => tag.textContent ?? '').join('\n');
    assert.ok(css.includes('[data-devassistant-leader-search] { display: none !important; }'));
  } finally {
    harness.dispose();
  }
});

/* ------------------------------ 0.3.0：P6 旧开关合并 ------------------------------ */

test('0.3.0 P6：点项目文件夹进入小助并入 projectScopeEnabled；旧开关为 false 时仍不进入', () => {
  const harness = createHarness({ initialPanel: null });
  try {
    harness.debug.badgeStore.set({
      globalWorkspaceId: 'ws-home',
      workspaces: [
        { id: 'ws-home', title: '小助', path: 'C:/home' },
        { id: 'ws-demo', title: 'Demo 项目', path: 'C:/work/demo' },
      ],
    });
    harness.debug.store.set({
      snapshot: { settings: { globalScopeEnabled: true, projectScopeEnabled: false, interceptWorkspaceClicks: false } },
    });
    const folder = makeNode({ 'data-row-key': 'workspace:ws-demo' });
    const click = harness.click(folder);
    assert.equal(click.prevented, false);
    assert.equal(harness.debug.store.get().scope.kind, 'global');
    assert.deepEqual(harness.openedSessions, []);

    // projectScopeEnabled=true 时点击进入该项目的小助（不阻止宿主展开/收起）
    harness.debug.store.set({
      snapshot: { settings: { globalScopeEnabled: true, projectScopeEnabled: true, interceptWorkspaceClicks: true } },
    });
    harness.selectedPanels.length = 0;
    harness.click(makeNode({ 'data-row-key': 'workspace:ws-demo' }));
    assert.equal(harness.debug.store.get().scope.kind, 'project');
    assert.equal(harness.debug.store.get().scope.workspaceId, 'ws-demo');
    assert.ok(harness.selectedPanels.includes('devassistant'));
  } finally {
    harness.dispose();
  }
});

test('0.3.0 P6：设置页不再单独显示「点项目文件夹进入小助」旧开关，改为「等你处理时通知小助」', () => {
  const harness = createHarness({ initialPanel: 'devassistant' });
  try {
    const row = harness.registrations.find((entry) => entry.owner === 'settings.section');
    assert.ok(row, 'settings section registered');
    // 设置页首次渲染会请求 /settings（替身返回 {}），用同步渲染验证静态结构：
    // loading 态无法直接拿到完整设置页，改为调用组件并检查「加载中」占位存在即可。
    const tree = renderTree(row.component({}));
    assert.ok(tree, 'settings section renders');
    // 源码层确认：旧开关不再被设置页单独编辑；新开关有入口
    assert.ok(!source.includes("interceptWorkspaceClicks: value"), '旧开关不再出现在设置页');
    assert.ok(source.includes("notifyLeaderOnNeedsInput: value"), '新开关出现在设置页');
    assert.ok(source.includes('showReminders: value'), '0.3.0：提醒卡总开关出现在设置页');
  } finally {
    harness.dispose();
  }
});

test('0.3.0 P2：等你处理的任务卡在 lede 之前先显示待处理提示（needs_input）', () => {
  const harness = createHarness({ initialPanel: 'devassistant' });
  try {
    harness.debug.store.set({
      snapshot: {
        scope: { kind: 'global', title: '全局' },
        leader: { sessionId: 'l', running: false },
        counts: { running: 0, needsInput: 1, unread: 1, total: 1 },
        taskCounts: { total: 1, running: 0, needsInput: 1, done: 0, failed: 0, cancelled: 0, inProgress: 0, finished: 0, notStarted: 1 },
        tasks: [
          {
            id: 't9',
            title: '等你回答的任务',
            status: 'needs_input',
            pendingRequests: 2,
            pendingRequestType: 'user_question',
            workerSessionId: 's9',
            leaderSessionId: 'l',
            workspaceId: 'ws-home',
          },
        ],
        settings: {},
        conversation: [],
      },
      sideSession: null,
      activeTask: null,
    });
    const tree = renderTree(componentOf(harness, 'main', 'devassistant')({}));
    const banner = findAll(tree, (n) => n.props && n.props['data-devassistant-needs-banner'])[0];
    assert.ok(banner, 'task card needs-input banner');
    assert.match(textOf(banner), /等待你回答提问/);
    assert.match(textOf(banner), /（2）/);
    const goBtn = findAll(banner, (n) => n.type === 'button')[0];
    goBtn.props.onClick({ stopPropagation() {} });
    assert.equal(harness.debug.store.get().sideSession?.sessionId, 's9');
  } finally {
    harness.dispose();
  }
});

test('0.3.0 P2/P3：右栏工作台的任务页在等你处理时显示提示与纠错/重派入口', () => {
  const harness = createHarness({ initialPanel: null });
  try {
    const Workbench = harness.registrations.find((row) => row.owner === 'sidebar.right.pane.tab')?.component;
    assert.ok(Workbench, 'sidebar.right.pane.tab registered');
    const task = {
      id: 't5',
      title: '右栏任务',
      status: 'needs_input',
      pendingRequests: 1,
      pendingRequestType: 'approval',
      workerSessionId: 's5',
      leaderSessionId: 'l',
      workspaceId: 'ws-home',
    };
    harness.debug.store.set({
      snapshot: {
        scope: { kind: 'global', title: '全局' },
        leader: { sessionId: 'l', running: false },
        tasks: [task],
        counts: { running: 0, needsInput: 1, unread: 1, total: 1 },
        taskCounts: { total: 1, running: 0, needsInput: 1, done: 0, failed: 0, cancelled: 0, inProgress: 0, finished: 0, notStarted: 1 },
        settings: {},
        conversation: [],
      },
      activeTask: { id: 't5', sessionId: 's5', title: '右栏任务' },
    });
    const tree = renderTree(Workbench({}));
    const tab = findAll(tree, (n) => n.props && n.props['data-devassistant-tasktab'])[0];
    assert.ok(tab, 'task tab rendered');
    assert.ok(findAll(tab, (n) => n.props && n.props['data-devassistant-needs-banner'])[0], 'rightbar needs banner');
    const actions = findAll(tab, (n) => n.props && n.props['data-devassistant-task-action']);
    assert.deepEqual(actions.map((a) => a.props['data-devassistant-task-action']).sort(), ['redispatch', 'rework']);
  } finally {
    harness.dispose();
  }
});

/* ------------------------------ 0.3.0：P2 / P3 / P4 客户端渲染 ------------------------------ */

/** 把一个虚拟节点渲染成可遍历的 DOM-like 树（不依赖 React，只做静态渲染）。 */
function renderTree(node) {
  if (node == null || node === false || node === true) return null;
  if (typeof node === 'string' || typeof node === 'number') return { type: '#text', text: String(node), children: [] };
  if (Array.isArray(node)) return { type: '#fragment', props: {}, children: node.map(renderTree).filter(Boolean) };
  if (typeof node.type === 'function') {
    // 函数组件按 props 直接调用；测试里只渲染一层已知组件即可。
    return renderTree(node.type(propsOf(node)));
  }
  return {
    type: node.type,
    props: node.props ?? {},
    children: (node.children ?? []).flat(Infinity).map(renderTree).filter(Boolean),
  };
}

function propsOf(vnode) {
  // React 的 children 在 createElement(type, props, ...children) 里被放到 vnode.children；这里已经由调用方传入
  return { ...(vnode.props ?? {}), children: vnode.children ?? [] };
}

function walk(tree, fn) {
  if (!tree) return;
  fn(tree);
  for (const child of tree.children ?? []) walk(child, fn);
}

function findAll(tree, predicate) {
  const out = [];
  walk(tree, (node) => {
    if (predicate(node)) out.push(node);
  });
  return out;
}

function textOf(tree) {
  let out = '';
  walk(tree, (node) => {
    if (node.type === '#text') out += node.text;
  });
  return out;
}

/** 模拟提醒卡里点按钮时的 React 事件：currentTarget.form.elements.instructions.value。 */
function reminderEvent(value) {
  return {
    currentTarget: { form: { elements: { instructions: { value } } } },
    stopPropagation() {},
  };
}

/** 0.3.0 测试用：按任务列表拼一份最小 snapshot（含状态计数，供任务板和头部计数使用）。 */
function snapshotWithTasks(tasks, settings = {}) {
  const byStatus = (status) => tasks.filter((task) => task.status === status).length;
  return {
    scope: { kind: 'global', title: '全局' },
    leader: { sessionId: 'l', running: false },
    counts: {
      running: byStatus('running'),
      needsInput: byStatus('needs_input'),
      unread: tasks.length,
      total: tasks.length,
    },
    taskCounts: {
      total: tasks.length,
      running: byStatus('running'),
      needsInput: byStatus('needs_input'),
      done: byStatus('done'),
      failed: byStatus('failed'),
      cancelled: byStatus('cancelled'),
      inProgress: byStatus('running'),
      finished: byStatus('done'),
      notStarted: byStatus('needs_input'),
    },
    tasks,
    settings,
    conversation: [],
  };
}

const REMINDER_DISMISS_KEY = 'dsh-dev-assistant.reminders.dismissed';

function componentOf(harness, owner, idOrName) {
  const row = harness.registrations.find(
    (entry) => entry.owner === owner && (entry.options?.name === owner || entry.options?.id === idOrName || entry.options?.key === idOrName),
  );
  if (!row) throw new Error(`component not found: ${owner}/${idOrName}`);
  return row.component;
}

test('0.3.0 P4：任务板按状态分组并显示计数', () => {
  const harness = createHarness({ initialPanel: 'devassistant' });
  try {
    const tasks = [
      { id: 't1', title: '待你处理任务', status: 'needs_input', pendingRequests: 1, workerSessionId: 's1', leaderSessionId: 'l', workspaceId: 'ws-home' },
      { id: 't2', title: '进行中任务', status: 'running', workerSessionId: 's2', leaderSessionId: 'l', workspaceId: 'ws-home' },
      { id: 't3', title: '已完成任务', status: 'done', workerSessionId: 's3', leaderSessionId: 'l', workspaceId: 'ws-home' },
      { id: 't4', title: '失败任务', status: 'failed', workerSessionId: 's4', leaderSessionId: 'l', workspaceId: 'ws-home' },
      { id: 't5', title: '已停止任务', status: 'cancelled', workerSessionId: 's5', leaderSessionId: 'l', workspaceId: 'ws-home' },
    ];
    harness.debug.store.set({
      snapshot: {
        scope: { kind: 'global', title: '全局' },
        leader: { sessionId: 'l', running: false },
        counts: { running: 1, needsInput: 1, unread: 5, total: 5 },
        taskCounts: { total: 5, running: 1, needsInput: 1, done: 1, failed: 1, cancelled: 1, inProgress: 1, finished: 1, notStarted: 1 },
        tasks,
        settings: {},
        conversation: [],
      },
      sideSession: null,
      activeTask: null,
    });
    const Panel = componentOf(harness, 'main', 'devassistant');
    const tree = renderTree(Panel({}));

    // 5 个状态分组标题 + 计数
    const sections = findAll(tree, (n) => n.props && n.props['data-devassistant-board-section']);
    assert.deepEqual(
      sections.map((s) => s.props['data-devassistant-board-section']),
      ['needs_input', 'running', 'done', 'failed', 'cancelled'],
    );
    for (const section of sections) {
      const title = findAll(section, (n) => n.props && n.props.className === 'devassistant-board-section-title')[0];
      assert.ok(title, 'each section has a title');
      const badge = findAll(title, (n) => n.props && n.props.className === 'devassistant-board-count-badge')[0];
      assert.equal(textOf(badge), '1');
    }
    // 计数条：全部 + 5 个分组
    const counts = findAll(tree, (n) => n.props && n.props['data-devassistant-board-count']);
    assert.deepEqual(
      counts.map((c) => `${c.props['data-devassistant-board-count']}:${textOf(c)}`),
      ['all:全部 5', 'needs_input:等你处理 1', 'running:进行中 1', 'done:已完成 1', 'failed:失败 1', 'cancelled:已停止 1'],
    );
    // 空分组不渲染：只有 running 的任务时 done/failed 不出现
    harness.debug.store.set({
      snapshot: {
        scope: { kind: 'global', title: '全局' },
        leader: { sessionId: 'l', running: false },
        counts: { running: 1, needsInput: 0, unread: 1, total: 1 },
        taskCounts: { total: 1, running: 1, needsInput: 0, done: 0, failed: 0, cancelled: 0, inProgress: 1, finished: 0, notStarted: 0 },
        tasks: [{ id: 't2', title: '进行中任务', status: 'running', workerSessionId: 's2', leaderSessionId: 'l', workspaceId: 'ws-home' }],
        settings: {},
        conversation: [],
      },
      sideSession: null,
      activeTask: null,
    });
    const tree2 = renderTree(componentOf(harness, 'main', 'devassistant')({}));
    const sections2 = findAll(tree2, (n) => n.props && n.props['data-devassistant-board-section']);
    assert.deepEqual(sections2.map((s) => s.props['data-devassistant-board-section']), ['running']);
  } finally {
    harness.dispose();
  }
});

test('0.3.0 P2：有任务等你处理时，小助对话侧出现提醒并可打开该任务', () => {
  const harness = createHarness({ initialPanel: 'devassistant' });
  try {
    harness.debug.store.set({
      snapshot: {
        scope: { kind: 'global', title: '全局' },
        leader: { sessionId: 'l', running: false },
        counts: { running: 0, needsInput: 1, unread: 1, total: 1 },
        taskCounts: { total: 1, running: 0, needsInput: 1, done: 0, failed: 0, cancelled: 0, inProgress: 0, finished: 0, notStarted: 1 },
        tasks: [
          {
            id: 't1',
            title: '等审批任务',
            status: 'needs_input',
            pendingRequests: 1,
            pendingRequestType: 'approval',
            workerSessionId: 's1',
            leaderSessionId: 'l',
            workspaceId: 'ws-home',
          },
        ],
        settings: {},
        conversation: [],
      },
      sideSession: null,
      activeTask: null,
    });
    const tree = renderTree(componentOf(harness, 'main', 'devassistant')({}));
    // 小助对话侧主动提醒：位于对话列、等待任务卡展开，并带上直接操作
    const reminders = findAll(tree, (n) => n.props && n.props['data-devassistant-reminders']);
    assert.equal(reminders.length, 1, 'reminder block rendered in the conversation side');
    assert.equal(reminders[0].props['data-devassistant-reminder-waiting'], '1');
    const card = findAll(reminders[0], (n) => n.props && n.props['data-devassistant-reminder'])[0];
    assert.ok(card, 'reminder card for waiting task');
    assert.equal(card.props['data-devassistant-reminder'], 't1');
    assert.equal(card.props['data-devassistant-reminder-status'], 'needs_input');
    assert.match(textOf(card), /等审批任务/);
    assert.match(textOf(card), /等待你审批/);
    const actionNames = findAll(card, (n) => n.props && n.props['data-devassistant-reminder-action'])
      .map((node) => node.props['data-devassistant-reminder-action'])
      .sort();
    assert.deepEqual(actionNames, ['cancel', 'open', 'redispatch', 'rework']);
    const openBtn = findAll(card, (n) => n.props && n.props['data-devassistant-reminder-action'] === 'open')[0];
    openBtn.props.onClick();
    assert.equal(harness.debug.store.get().sideSession?.sessionId, 's1');
    // 任务卡上仍有待处理提示 + 「等待你审批」（只读信息，不提供操作）
    const cards = findAll(tree, (n) => n.props && n.props['data-devassistant-needs-banner']);
    assert.equal(cards.length, 1);
    assert.match(textOf(cards[0]), /等待你审批/);
    // 旧的顶部提示条不再重复；操作集中在对话侧提醒卡
    assert.equal(findAll(tree, (n) => n.props && n.props['data-devassistant-needs-input-banner']).length, 0);
    // 头部计数含进行中/等你处理/已完成
    const header = findAll(tree, (n) => n.props && n.props['data-devassistant-header-counts'])[0];
    assert.match(textOf(header), /等你处理 1/);
    assert.match(textOf(header), /进行中 0/);
    assert.match(textOf(header), /已完成 0/);
  } finally {
    harness.dispose();
  }
});

test('0.3.0 P3：任务板只保留查看信息，操作入口移到小助提醒', () => {
  const harness = createHarness({ initialPanel: 'devassistant' });
  try {
    harness.debug.store.set({
      snapshot: {
        scope: { kind: 'global', title: '全局' },
        leader: { sessionId: 'l', running: false },
        counts: { running: 1, needsInput: 0, unread: 1, total: 1 },
        taskCounts: { total: 1, running: 1, needsInput: 0, done: 0, failed: 0, cancelled: 0, inProgress: 1, finished: 0, notStarted: 0 },
        tasks: [
          {
            id: 't2',
            title: '进行中任务',
            status: 'running',
            understanding: '给项目加 CSV 导出',
            workerSessionId: 's2',
            leaderSessionId: 'l',
            workspaceId: 'ws-home',
            hidden: false,
          },
        ],
        settings: {},
        conversation: [],
      },
      sideSession: null,
      activeTask: null,
    });
    const tree = renderTree(componentOf(harness, 'main', 'devassistant')({}));
    const card = findAll(tree, (n) => n.props && n.props['data-devassistant-taskcard'] === 't2')[0];
    assert.ok(card, 'task card rendered');
    // 任务卡不再有取消/纠错/重新派活这些操作按钮
    assert.equal(findAll(card, (n) => n.props && n.props['data-devassistant-task-action']).length, 0);
    // 只保留查看型信息：状态、理解
    assert.match(textOf(card), /进行中任务/);
    assert.match(textOf(card), /进行中/);
    assert.match(textOf(card), /给项目加 CSV 导出/);
    // 仅剩一个很小的隐藏链接（管理任务板默认视图）
    const minor = findAll(card, (n) => n.props && n.props['data-devassistant-task-minor'])[0];
    assert.equal(minor.props['data-devassistant-task-minor'], 'hide');
    // 小助提醒里提供真正的操作入口
    const reminder = findAll(tree, (n) => n.props && n.props['data-devassistant-reminder'] === 't2')[0];
    assert.ok(reminder, 'reminder card for the running task');
    assert.equal(reminder.props['data-devassistant-reminder-status'], 'running');
    assert.equal(findAll(reminder, (n) => n.type === 'details')[0].props.open, false, 'running task reminder is folded by default');
    assert.match(textOf(reminder), /给项目加 CSV 导出/);
    const actionNames = findAll(reminder, (n) => n.props && n.props['data-devassistant-reminder-action'])
      .map((node) => node.props['data-devassistant-reminder-action'])
      .sort();
    assert.deepEqual(actionNames, ['cancel', 'open', 'redispatch', 'rework']);
  } finally {
    harness.dispose();
  }
});

test('0.3.0 P7：小助提醒按钮点击后调用对应路由（纠错 / 重新派活 / 取消）', async () => {
  const harness = createHarness({ initialPanel: 'devassistant' });
  try {
    harness.debug.store.set({
      snapshot: {
        scope: { kind: 'global', title: '全局' },
        leader: { sessionId: 'l', running: false },
        counts: { running: 0, needsInput: 1, unread: 1, total: 1 },
        taskCounts: { total: 1, running: 0, needsInput: 1, done: 0, failed: 0, cancelled: 0, inProgress: 0, finished: 0, notStarted: 1 },
        tasks: [
          {
            id: 't1',
            title: '等审批任务',
            status: 'needs_input',
            pendingRequests: 1,
            pendingRequestType: 'approval',
            workerSessionId: 's1',
            leaderSessionId: 'l',
            workspaceId: 'ws-home',
          },
        ],
        settings: {},
        conversation: [],
      },
      sideSession: null,
      activeTask: null,
    });
    const tree = renderTree(componentOf(harness, 'main', 'devassistant')({}));
    const reminder = findAll(tree, (n) => n.props && n.props['data-devassistant-reminder'] === 't1')[0];
    assert.ok(reminder, 'reminder card rendered');
    const action = (name) =>
      findAll(reminder, (n) => n.props && n.props['data-devassistant-reminder-action'] === name)[0];
    const taskCalls = () => harness.fetchCalls.filter((call) => call.url === '/api/devassistant/task');

    await action('rework').props.onClick(reminderEvent('不是导出 CSV，是 TSV'));
    assert.deepEqual(taskCalls().at(-1).body, { taskId: 't1', action: 'rework', instructions: '不是导出 CSV，是 TSV' });
    await action('redispatch').props.onClick(reminderEvent('重新来一遍'));
    assert.deepEqual(taskCalls().at(-1).body, { taskId: 't1', action: 'redispatch', instructions: '重新来一遍' });
    await action('cancel').props.onClick();
    assert.deepEqual(taskCalls().at(-1).body, { taskId: 't1', action: 'cancel' });
  } finally {
    harness.dispose();
  }
});

test('0.3.0 P7：提醒按任务状态出现（needs_input / 失败 / 进行中），已完成、已停止、隐藏任务不提醒', () => {
  const harness = createHarness({ initialPanel: 'devassistant' });
  try {
    harness.debug.store.set({
      snapshot: {
        scope: { kind: 'global', title: '全局' },
        leader: { sessionId: 'l', running: false },
        counts: { running: 1, needsInput: 1, unread: 5, total: 5 },
        taskCounts: { total: 5, running: 1, needsInput: 1, done: 1, failed: 1, cancelled: 1, inProgress: 1, finished: 1, notStarted: 1 },
        tasks: [
          { id: 't-failed', title: '失败任务', status: 'failed', workerSessionId: 'sf', leaderSessionId: 'l', workspaceId: 'ws-home' },
          { id: 't-running', title: '进行中任务', status: 'running', workerSessionId: 'sr', leaderSessionId: 'l', workspaceId: 'ws-home' },
          { id: 't-done', title: '已完成任务', status: 'done', workerSessionId: 'sd', leaderSessionId: 'l', workspaceId: 'ws-home' },
          { id: 't-cancelled', title: '已停止任务', status: 'cancelled', workerSessionId: 'sc', leaderSessionId: 'l', workspaceId: 'ws-home' },
          { id: 't-hidden', title: '隐藏的待处理任务', status: 'needs_input', workerSessionId: 'sh', leaderSessionId: 'l', workspaceId: 'ws-home', hidden: true },
        ],
        settings: {},
        conversation: [],
      },
      sideSession: null,
      activeTask: null,
    });
    const tree = renderTree(componentOf(harness, 'main', 'devassistant')({}));
    const reminders = findAll(tree, (n) => n.props && n.props['data-devassistant-reminders'])[0];
    assert.ok(reminders, 'reminder block rendered');
    assert.equal(reminders.props['data-devassistant-reminder-waiting'], '1');
    assert.equal(reminders.props['data-devassistant-reminder-active'], '1');
    const cards = findAll(reminders, (n) => n.props && n.props['data-devassistant-reminder']);
    assert.deepEqual(cards.map((card) => card.props['data-devassistant-reminder']), ['t-failed', 't-running']);
    // 失败任务：可纠错/重新派活/打开会话，但不显示取消（已结束，无法取消）
    const failedActions = findAll(cards[0], (n) => n.props && n.props['data-devassistant-reminder-action'])
      .map((node) => node.props['data-devassistant-reminder-action'])
      .sort();
    assert.deepEqual(failedActions, ['open', 'redispatch', 'rework']);
    // 0.3.0：失败任务也只显示紧凑提示，默认折叠（不再默认展开操作区）
    assert.equal(findAll(cards[0], (n) => n.type === 'details')[0].props.open, false);
    assert.match(textOf(cards[0]), /任务失败，需要你决定下一步/);
    // 进行中任务：可纠错/改派/取消；默认折叠
    const runningActions = findAll(cards[1], (n) => n.props && n.props['data-devassistant-reminder-action'])
      .map((node) => node.props['data-devassistant-reminder-action'])
      .sort();
    assert.deepEqual(runningActions, ['cancel', 'open', 'redispatch', 'rework']);
    assert.equal(findAll(cards[1], (n) => n.type === 'details')[0].props.open, false);
  } finally {
    harness.dispose();
  }
});

test('0.3.0 P7：只有已完成/已停止任务时不出现提醒', () => {
  const harness = createHarness({ initialPanel: 'devassistant' });
  try {
    harness.debug.store.set({
      snapshot: {
        scope: { kind: 'global', title: '全局' },
        leader: { sessionId: 'l', running: false },
        counts: { running: 0, needsInput: 0, unread: 2, total: 2 },
        taskCounts: { total: 2, running: 0, needsInput: 0, done: 1, failed: 0, cancelled: 1, inProgress: 0, finished: 1, notStarted: 0 },
        tasks: [
          { id: 't-done', title: '已完成任务', status: 'done', workerSessionId: 'sd', leaderSessionId: 'l', workspaceId: 'ws-home' },
          { id: 't-cancelled', title: '已停止任务', status: 'cancelled', workerSessionId: 'sc', leaderSessionId: 'l', workspaceId: 'ws-home' },
        ],
        settings: {},
        conversation: [],
      },
      sideSession: null,
      activeTask: null,
    });
    const tree = renderTree(componentOf(harness, 'main', 'devassistant')({}));
    assert.equal(findAll(tree, (n) => n.props && n.props['data-devassistant-reminders']).length, 0);
  } finally {
    harness.dispose();
  }
});

test('0.3.0 P2：侧栏入口在有任务等你处理时显示醒目的数字徽标，与普通未读区分', () => {
  const harness = createHarness({ initialPanel: null });
  try {
    const Entry = harness.registrations.find((row) => row.owner === 'sidebar.panellist')?.component;
    assert.ok(Entry, 'sidebar entry registered');
    // 普通未读（unread=2, needsInput=0）→ 红点不带数字
    harness.debug.badgeStore.set({ unread: 2, running: 0, needsInput: 0 });
    const tree1 = renderTree(Entry({}));
    const dots1 = findAll(tree1, (n) => n.props && n.props['data-devassistant-dot']);
    assert.equal(dots1.length, 1);
    assert.equal(dots1[0].props['data-devassistant-dot'], 'unread');
    // 等你处理（needsInput=3）→ 琥珀色数字徽标
    harness.debug.badgeStore.set({ unread: 5, running: 1, needsInput: 3 });
    const tree2 = renderTree(Entry({}));
    const dots2 = findAll(tree2, (n) => n.props && n.props['data-devassistant-dot']);
    assert.equal(dots2.length, 1);
    assert.equal(dots2[0].props['data-devassistant-dot'], 'needs');
    assert.match(textOf(dots2[0]), /3/);
    assert.match(dots2[0].props.className, /is-needs/);
  } finally {
    harness.dispose();
  }
});

test('0.3.0 P2：右栏工作台最近任务给 needs_input 明确标识并置顶，隐藏任务不进默认列表', () => {
  const harness = createHarness({ initialPanel: null });
  try {
    const Workbench = harness.registrations.find((row) => row.owner === 'sidebar.right.pane.tab')?.component;
    const Title = harness.registrations.find((row) => row.owner === 'sidebar.right.pane.tab.title')?.component;
    assert.ok(Workbench, 'sidebar.right.pane.tab registered');
    assert.ok(Title, 'sidebar.right.pane.tab.title registered');
    harness.debug.store.set({
      snapshot: {
        scope: { kind: 'global', title: '全局' },
        leader: { sessionId: 'l', running: false },
        counts: { running: 0, needsInput: 2, unread: 2, total: 3 },
        taskCounts: { total: 3, running: 0, needsInput: 2, done: 1, failed: 0, cancelled: 0, inProgress: 0, finished: 1, notStarted: 2 },
        tasks: [
          { id: 't-done', title: '已完成任务', status: 'done', workerSessionId: 's-done', leaderSessionId: 'l', workspaceId: 'ws', updatedAt: 300 },
          {
            id: 't-needs',
            title: '等你审批的任务',
            status: 'needs_input',
            pendingRequests: 1,
            pendingRequestType: 'approval',
            workerSessionId: 's-needs',
            leaderSessionId: 'l',
            workspaceId: 'ws',
            updatedAt: 100,
          },
          {
            id: 't-hidden',
            title: '隐藏的待处理任务',
            status: 'needs_input',
            workerSessionId: 's-hidden',
            leaderSessionId: 'l',
            workspaceId: 'ws',
            hidden: true,
            updatedAt: 500,
          },
        ],
        settings: {},
        conversation: [],
      },
      activeTask: null,
    });

    const tree = renderTree(Workbench({}));
    const rows = findAll(tree, (n) => n.props && n.props['data-devassistant-taskrow']);
    assert.deepEqual(rows.map((row) => row.props['data-devassistant-taskrow']), ['t-needs', 't-done']);
    assert.equal(rows[0].props['data-devassistant-taskrow-status'], 'needs_input');
    assert.equal(rows[0].props['data-devassistant-taskrow-needs'], '1');
    assert.match(rows[0].props.className, /is-needs/);
    assert.match(textOf(rows[0]), /等你处理/);
    assert.equal(rows[1].props['data-devassistant-taskrow-needs'], undefined);

    const reminder = findAll(tree, (n) => n.props && n.props['data-devassistant-reminder'] === 't-needs')[0];
    assert.ok(reminder, 'workbench reminder card');
    assert.match(textOf(reminder), /等你审批的任务/);
    assert.equal(reminder.props['data-devassistant-reminder-status'], 'needs_input');
    assert.equal(reminder.props['data-devassistant-reminder'], 't-needs');
    assert.ok(findAll(reminder, (n) => n.props && n.props['data-devassistant-reminder-action'] === 'cancel').length > 0, 'workbench reminder offers direct actions');
    const open = findAll(reminder, (n) => n.props && n.props['data-devassistant-reminder-action'] === 'open')[0];
    open.props.onClick();
    assert.equal(harness.debug.store.get().activeTask?.id, 't-needs');

    rows[1].props.onClick();
    assert.equal(harness.debug.store.get().activeTask?.id, 't-done');

    const titleTree = renderTree(Title({}));
    const titleNeeds = findAll(titleTree, (n) => n.props && n.props['data-devassistant-workbench-title-needs'])[0];
    assert.equal(titleNeeds.props['data-devassistant-workbench-title-needs'], '1');
    assert.match(textOf(titleTree), /待处理/);
  } finally {
    harness.dispose();
  }
});

test('0.3.0 P2：主面板头部计数在有待处理任务时可点击，打开最近一个等待任务', () => {
  const harness = createHarness({ initialPanel: 'devassistant' });
  try {
    harness.debug.store.set({
      snapshot: {
        scope: { kind: 'global', title: '全局' },
        leader: { sessionId: 'l', running: false },
        counts: { running: 0, needsInput: 2, unread: 2, total: 2 },
        taskCounts: { total: 2, running: 0, needsInput: 2, done: 0, failed: 0, cancelled: 0, inProgress: 0, finished: 0, notStarted: 2 },
        tasks: [
          { id: 't-latest', title: '最新等待', status: 'needs_input', pendingRequests: 1, workerSessionId: 's-latest', leaderSessionId: 'l', workspaceId: 'ws-home' },
          { id: 't-older', title: '较早等待', status: 'needs_input', pendingRequests: 1, workerSessionId: 's-older', leaderSessionId: 'l', workspaceId: 'ws-home' },
        ],
        settings: {},
        conversation: [],
      },
      sideSession: null,
      activeTask: null,
    });

    const tree = renderTree(componentOf(harness, 'main', 'devassistant')({}));
    const header = findAll(tree, (n) => n.props && n.props['data-devassistant-header-counts'])[0];
    assert.equal(header.type, 'button');
    assert.equal(header.props['data-devassistant-header-needs-open'], 't-latest');
    assert.match(textOf(header), /等你处理 2/);
    header.props.onClick();
    assert.equal(harness.debug.store.get().sideSession?.sessionId, 's-latest');
  } finally {
    harness.dispose();
  }
});

test('0.3.0 P5：空状态示例按范围匹配（全局不出现「这个项目」）', () => {
  const harness = createHarness({ initialPanel: 'devassistant' });
  try {
    const examplesOf = (tree) => findAll(tree, (n) => n.props && n.props.className === 'devassistant-example').map((n) => textOf(n));
    const base = {
      leader: { sessionId: 'l', running: false },
      counts: { running: 0, needsInput: 0, unread: 0, total: 0 },
      taskCounts: { total: 0, running: 0, needsInput: 0, done: 0, failed: 0, cancelled: 0, inProgress: 0, finished: 0, notStarted: 0 },
      tasks: [],
      settings: {},
      conversation: [],
    };
    harness.debug.store.set({
      snapshot: { ...base, scope: { kind: 'global', title: '全局' } },
      sideSession: null,
      activeTask: null,
    });
    const globalExamples = examplesOf(renderTree(componentOf(harness, 'main', 'devassistant')({})));
    assert.equal(globalExamples.length, 3);
    assert.ok(globalExamples.some((text) => text.includes('任意一个项目')));
    assert.ok(globalExamples.some((text) => text.includes('还没收尾')));
    assert.ok(globalExamples.every((text) => !text.includes('这个项目')));

    harness.debug.store.set({
      snapshot: { ...base, scope: { kind: 'project', title: 'Demo', workspaceId: 'ws-demo' }, project: { title: 'Demo', path: '/tmp/demo' } },
      sideSession: null,
      activeTask: null,
    });
    const projectExamples = examplesOf(renderTree(componentOf(harness, 'main', 'devassistant')({})));
    assert.ok(projectExamples.includes('给这个项目加一个导出 CSV 的功能'));
  } finally {
    harness.dispose();
  }
});

test('0.3.0 P5：英文界面下的空状态示例全英文', () => {
  const harness = createHarness({ initialPanel: 'devassistant', language: 'en-US' });
  try {
    harness.debug.store.set({
      snapshot: {
        scope: { kind: 'global', title: 'Global' },
        leader: { sessionId: 'l', running: false },
        counts: { running: 0, needsInput: 0, unread: 0, total: 0 },
        taskCounts: { total: 0, running: 0, needsInput: 0, done: 0, failed: 0, cancelled: 0, inProgress: 0, finished: 0, notStarted: 0 },
        tasks: [],
        settings: {},
        conversation: [],
      },
      sideSession: null,
      activeTask: null,
    });
    const tree = renderTree(componentOf(harness, 'main', 'devassistant')({}));
    const examples = findAll(tree, (n) => n.props && n.props.className === 'devassistant-example').map((n) => textOf(n));
    assert.equal(examples.length, 3);
    assert.ok(examples.includes('Search recent sessions and summarize the auth module changes'));
    assert.ok(examples.includes('Add CSV export to any project'));
    assert.ok(examples.every((text) => !/[\u4e00-\u9fff]/.test(text)));
  } finally {
    harness.dispose();
  }
});

/* ------------------------------ 0.3.0：小助提醒可忽略 / 可关闭 / 轻量折叠 ------------------------------ */

function reminderTasks() {
  return [
    {
      id: 't-needs',
      title: '等审批任务',
      status: 'needs_input',
      pendingRequests: 1,
      pendingRequestType: 'approval',
      workerSessionId: 's-needs',
      leaderSessionId: 'l',
      workspaceId: 'ws-home',
      updatedAt: 1700000000000,
      createdAt: 1699999999000,
    },
    {
      id: 't-failed',
      title: '失败任务',
      status: 'failed',
      workerSessionId: 's-failed',
      leaderSessionId: 'l',
      workspaceId: 'ws-home',
      updatedAt: 1700000001000,
      createdAt: 1699999998000,
    },
    {
      id: 't-running',
      title: '进行中任务',
      status: 'running',
      workerSessionId: 's-running',
      leaderSessionId: 'l',
      workspaceId: 'ws-home',
      updatedAt: 1700000002000,
      createdAt: 1699999997000,
    },
  ];
}

test('0.3.0 提醒：每条可忽略，忽略状态落盘，刷新不恢复；任务出现新事件后重新提醒', () => {
  const storage = createLocalStorage();
  const tasks = reminderTasks();
  const h1 = createHarness({ initialPanel: 'devassistant', localStorage: storage });
  try {
    h1.debug.store.set({ snapshot: snapshotWithTasks(tasks), sideSession: null, activeTask: null });
    let tree = renderTree(componentOf(h1, 'main', 'devassistant')({}));
    const card = findAll(tree, (n) => n.props && n.props['data-devassistant-reminder'] === 't-needs')[0];
    assert.ok(card, '提醒卡存在');
    const dismiss = findAll(card, (n) => n.props && n.props['data-devassistant-reminder-dismiss'] === 't-needs')[0];
    assert.ok(dismiss, '每条提醒都有 × 关闭按钮');
    dismiss.props.onClick({ stopPropagation() {} });

    const saved = JSON.parse(storage.getItem(REMINDER_DISMISS_KEY));
    assert.equal(typeof saved['t-needs'], 'string', '忽略状态写入 localStorage');
    assert.equal(h1.fetchCalls.filter((call) => call.url.endsWith('/task')).length, 0, '忽略提醒不调用任务操作路由');

    tree = renderTree(componentOf(h1, 'main', 'devassistant')({}));
    assert.equal(findAll(tree, (n) => n.props && n.props['data-devassistant-reminder'] === 't-needs').length, 0);
    assert.ok(findAll(tree, (n) => n.props && n.props['data-devassistant-reminder'] === 't-failed').length, '其他提醒不受影响');
    // 忽略只影响提醒卡：任务仍在任务板、头部计数不变。
    assert.ok(findAll(tree, (n) => n.props && n.props['data-devassistant-taskcard'] === 't-needs').length, '任务仍在任务板');
    const header = findAll(tree, (n) => n.props && n.props['data-devassistant-header-counts'])[0];
    assert.match(textOf(header), /等你处理 1/);
  } finally {
    h1.dispose();
  }

  // 模拟刷新 / 重启：新的 client 实例，仍使用同一份 localStorage —— 被忽略的提醒不回来。
  const h2 = createHarness({ initialPanel: 'devassistant', localStorage: storage });
  try {
    h2.debug.store.set({ snapshot: snapshotWithTasks(tasks), sideSession: null, activeTask: null });
    let tree = renderTree(componentOf(h2, 'main', 'devassistant')({}));
    assert.equal(
      findAll(tree, (n) => n.props && n.props['data-devassistant-reminder'] === 't-needs').length,
      0,
      '刷新后已忽略的提醒不恢复',
    );
    // 同一条任务又来了新事件（新的待处理请求 / updatedAt 变化）→ 重新出现。
    const changed = tasks.map((task) =>
      task.id === 't-needs' ? { ...task, pendingRequests: 2, updatedAt: 1700000099000 } : task,
    );
    h2.debug.store.set({ snapshot: snapshotWithTasks(changed) });
    tree = renderTree(componentOf(h2, 'main', 'devassistant')({}));
    assert.ok(
      findAll(tree, (n) => n.props && n.props['data-devassistant-reminder'] === 't-needs').length,
      '任务状态 / 事件变化后重新提醒',
    );
  } finally {
    h2.dispose();
  }
});

test('0.3.0 提醒：「忽略本批」关闭当前全部提醒，之后有新事件的任务会重新出现', () => {
  const storage = createLocalStorage();
  const tasks = reminderTasks();
  const h = createHarness({ initialPanel: 'devassistant', localStorage: storage });
  try {
    h.debug.store.set({ snapshot: snapshotWithTasks(tasks), sideSession: null, activeTask: null });
    let tree = renderTree(componentOf(h, 'main', 'devassistant')({}));
    const ignoreAll = findAll(tree, (n) => n.props && n.props['data-devassistant-reminders-dismiss-all'])[0];
    assert.ok(ignoreAll, '提醒区有「忽略本批」入口');
    ignoreAll.props.onClick();
    const saved = JSON.parse(storage.getItem(REMINDER_DISMISS_KEY));
    assert.deepEqual(Object.keys(saved).sort(), ['t-failed', 't-needs', 't-running']);

    tree = renderTree(componentOf(h, 'main', 'devassistant')({}));
    assert.equal(findAll(tree, (n) => n.props && n.props['data-devassistant-reminders']).length, 0);
    // 任务板与计数仍完整保留（忽略的只是提醒）。
    assert.equal(findAll(tree, (n) => n.props && n.props['data-devassistant-taskcard']).length, 3);

    // 只有失败任务来了新事件：只重新提醒它。
    const changed = tasks.map((task) => (task.id === 't-failed' ? { ...task, updatedAt: 1700000099000 } : task));
    h.debug.store.set({ snapshot: snapshotWithTasks(changed) });
    tree = renderTree(componentOf(h, 'main', 'devassistant')({}));
    const cards = findAll(tree, (n) => n.props && n.props['data-devassistant-reminder']);
    assert.deepEqual(cards.map((card) => card.props['data-devassistant-reminder']), ['t-failed']);
  } finally {
    h.dispose();
  }
});

test('0.3.0 提醒：settings.showReminders=false 关闭提醒卡，任务板、头部计数与侧栏数字徽标保留', () => {
  const harness = createHarness({ initialPanel: 'devassistant' });
  try {
    const tasks = reminderTasks();
    harness.debug.store.set({
      snapshot: snapshotWithTasks(tasks, { showReminders: false }),
      sideSession: null,
      activeTask: null,
    });
    const tree = renderTree(componentOf(harness, 'main', 'devassistant')({}));
    assert.equal(findAll(tree, (n) => n.props && n.props['data-devassistant-reminders']).length, 0, '主面板不显示提醒卡');
    assert.equal(findAll(tree, (n) => n.props && n.props['data-devassistant-taskcard']).length, 3, '任务板不受影响');
    const header = findAll(tree, (n) => n.props && n.props['data-devassistant-header-counts'])[0];
    assert.match(textOf(header), /等你处理 1/);

    // 侧栏数字徽标仍然准确：关闭提醒卡不等于关闭待处理计数。
    harness.debug.badgeStore.set({ unread: 1, running: 1, needsInput: 1 });
    const Entry = harness.registrations.find((row) => row.owner === 'sidebar.panellist')?.component;
    const entryTree = renderTree(Entry({}));
    const dot = findAll(entryTree, (n) => n.props && n.props['data-devassistant-dot'])[0];
    assert.ok(dot, '侧栏仍有数字徽标');
    assert.equal(dot.props['data-devassistant-dot'], 'needs');
    assert.match(textOf(dot), /1/);

    // 右栏工作台同样不再显示提醒卡。
    const Workbench = harness.registrations.find((row) => row.owner === 'sidebar.right.pane.tab')?.component;
    harness.debug.store.set({ activeTask: null });
    const wb = renderTree(Workbench({}));
    assert.equal(findAll(wb, (n) => n.props && n.props['data-devassistant-reminders']).length, 0, '右栏也不显示提醒卡');
    assert.ok(findAll(wb, (n) => n.props && n.props['data-devassistant-taskrow']).length > 0, '右栏任务列表保留');
  } finally {
    harness.dispose();
  }
});

test('0.3.0 提醒：提醒区「关闭提醒」一键写入 showReminders=false 并立即隐藏', async () => {
  const harness = createHarness({ initialPanel: 'devassistant' });
  try {
    harness.debug.store.set({
      snapshot: snapshotWithTasks(reminderTasks()),
      sideSession: null,
      activeTask: null,
    });
    const tree = renderTree(componentOf(harness, 'main', 'devassistant')({}));
    const turnOff = findAll(tree, (n) => n.props && n.props['data-devassistant-reminders-disable'])[0];
    assert.ok(turnOff, '提醒区有「关闭提醒」入口');
    await turnOff.props.onClick();
    const settingCall = harness.fetchCalls.filter((call) => call.url === '/api/devassistant/settings').at(-1);
    assert.deepEqual(settingCall.body, { patch: { showReminders: false } });
    assert.equal(harness.debug.store.get().snapshot.settings.showReminders, false);
    const tree2 = renderTree(componentOf(harness, 'main', 'devassistant')({}));
    assert.equal(findAll(tree2, (n) => n.props && n.props['data-devassistant-reminders']).length, 0);
  } finally {
    harness.dispose();
  }
});

test('0.3.0 提醒：默认是折叠的一行提示，操作 / 输入框只放在折叠详情里；每条都有 ×', () => {
  const harness = createHarness({ initialPanel: 'devassistant' });
  try {
    harness.debug.store.set({
      snapshot: snapshotWithTasks(reminderTasks()),
      sideSession: null,
      activeTask: null,
    });
    const tree = renderTree(componentOf(harness, 'main', 'devassistant')({}));
    const cards = findAll(tree, (n) => n.props && n.props['data-devassistant-reminder']);
    assert.equal(cards.length, 3);
    for (const card of cards) {
      const fold = findAll(card, (n) => n.type === 'details')[0];
      assert.ok(fold, '提醒卡有折叠区');
      assert.equal(fold.props.open, false, '默认折叠');
      const summary = findAll(card, (n) => n.props && n.props['data-devassistant-reminder-summary'])[0];
      assert.ok(summary, '提醒卡有紧凑摘要行');
      assert.equal(
        findAll(summary, (n) => n.props && (n.props['data-devassistant-reminder-action'] || n.props['data-devassistant-reminder-input'] || n.props['data-devassistant-reminder-form'])).length,
        0,
        '摘要行不包含操作按钮 / 输入框',
      );
      assert.equal(
        findAll(summary, (n) => n.type === 'form' || n.type === 'input' || n.type === 'textarea').length,
        0,
        '摘要行不渲染表单控件',
      );
      assert.equal(
        findAll(card, (n) => n.props && n.props['data-devassistant-reminder-dismiss']).length,
        1,
        '每条提醒都有 ×',
      );
      const body = findAll(card, (n) => n.props && n.props['data-devassistant-reminder-body'])[0];
      assert.ok(body, '折叠详情区存在');
      assert.ok(findAll(body, (n) => n.props && n.props['data-devassistant-reminder-action']).length > 0, '操作按钮只在折叠详情里');
      assert.equal(
        findAll(card, (n) => n.props && n.props['data-devassistant-reminder-action']).length,
        findAll(body, (n) => n.props && n.props['data-devassistant-reminder-action']).length,
        '操作按钮没有漏到折叠区外',
      );
    }
    const summary = findAll(
      cards.find((card) => card.props['data-devassistant-reminder'] === 't-needs'),
      (n) => n.props && n.props['data-devassistant-reminder-summary'],
    )[0];
    assert.match(textOf(summary), /等审批任务/);
    assert.match(textOf(summary), /等待你审批/);
    assert.equal(findAll(summary, (n) => n.props && n.props.className === 'devassistant-reminder-time').length, 1, '提醒行显示时间');
  } finally {
    harness.dispose();
  }
});

/* ------------------------------ 0.3.0：隐藏链路 / 旧宿主提示 / 提醒 UI / 轮询闪烁 ------------------------------ */

test('0.3.0 隐藏链路：任务卡点「隐藏」发送 hide；旧 Host 的「只支持 cancel」报错翻译成重启提示', async () => {
  const harness = createHarness({ initialPanel: 'devassistant' });
  try {
    harness.debug.store.set({
      snapshot: snapshotWithTasks(reminderTasks()),
      sideSession: null,
      activeTask: null,
    });
    const tree = renderTree(componentOf(harness, 'main', 'devassistant')({}));
    const card = findAll(tree, (n) => n.props && n.props['data-devassistant-taskcard'] === 't-running')[0];
    const minor = findAll(card, (n) => n.props && n.props['data-devassistant-task-minor'])[0];
    assert.equal(minor.props['data-devassistant-task-minor'], 'hide');
    await minor.props.onClick({ stopPropagation() {} });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const taskCalls = harness.fetchCalls.filter((call) => call.url === '/api/devassistant/task');
    assert.deepEqual(taskCalls.at(-1).body, { taskId: 't-running', action: 'hide' }, '点击隐藏必须发送 action=hide');
    assert.ok(
      harness.fetchCalls.filter((call) => call.url === '/api/devassistant/snapshot').length > 0,
      '隐藏成功后应重新拉快照，让任务从默认任务板消失',
    );
  } finally {
    harness.dispose();
  }

  // 模拟 DSH 进程里还是旧 Host：它只认 cancel，回的就是上线前那句报错。
  const oldHost = createHarness({
    initialPanel: 'devassistant',
    fetchHandler: (url) =>
      url === '/api/devassistant/task'
        ? {
            ok: false,
            status: 400,
            json: async () => ({ error: { code: 'bad-request', message: 'action 目前只支持 cancel' } }),
          }
        : null,
  });
  try {
    await assert.rejects(
      () => oldHost.debug.runTaskAction('t-running', 'hide'),
      (error) => {
        assert.match(error.message, /旧版小助宿主/, '应说明是旧宿主，而不是让用户以为前端 action 写错');
        assert.match(error.message, /重启 DSH Desktop/, '应给出可操作的重启指引');
        assert.match(error.message, /隐藏/, '应带上当前操作名');
        assert.match(error.message, /只支持 cancel/, '保留宿主原始报错，方便排查');
        return true;
      },
    );
    const taskCall = oldHost.fetchCalls.filter((call) => call.url === '/api/devassistant/task').at(-1);
    assert.deepEqual(taskCall.body, { taskId: 't-running', action: 'hide' });
  } finally {
    oldHost.dispose();
  }

  // 新版 Host 的「不支持的 action」已经自带支持列表，不应被误翻译成旧宿主。
  const newHost = createHarness({
    initialPanel: 'devassistant',
    fetchHandler: (url) =>
      url === '/api/devassistant/task'
        ? {
            ok: false,
            status: 400,
            json: async () => ({
              error: {
                code: 'bad-request',
                message: '不支持的 action：bogus（支持 cancel / rework / redispatch / hide / unhide）',
              },
            }),
          }
        : null,
  });
  try {
    await assert.rejects(
      () => newHost.debug.runTaskAction('t-running', 'bogus'),
      (error) => {
        assert.match(error.message, /支持 cancel \/ rework \/ redispatch \/ hide \/ unhide/);
        assert.doesNotMatch(error.message, /旧版小助宿主/);
        return true;
      },
    );
  } finally {
    newHost.dispose();
  }
});

test('0.3.0 提醒 UI：状态小圆点替代重型图标/警告底色，详情展开状态由卡片自身保持', () => {
  const harness = createHarness({ initialPanel: 'devassistant' });
  try {
    harness.debug.store.set({
      snapshot: snapshotWithTasks(reminderTasks()),
      sideSession: null,
      activeTask: null,
    });
    const tree = renderTree(componentOf(harness, 'main', 'devassistant')({}));
    const cards = findAll(tree, (n) => n.props && n.props['data-devassistant-reminder']);
    assert.equal(cards.length, 3);
    for (const card of cards) {
      const summary = findAll(card, (n) => n.props && n.props['data-devassistant-reminder-summary'])[0];
      const dot = findAll(
        summary,
        (n) => typeof n.props?.className === 'string' && n.props.className.includes('devassistant-reminder-dot'),
      )[0];
      assert.ok(dot, '每条提醒有一个状态小圆点');
      assert.equal(
        findAll(card, (n) => n.props?.className === 'devassistant-reminder-icon').length,
        0,
        '旧的重型 emoji 图标已移除',
      );
      const fold = findAll(card, (n) => n.type === 'details')[0];
      assert.equal(fold.props.open, false, '默认折叠');
      assert.equal(typeof fold.props.onToggle, 'function', '展开 / 收起由卡片状态管理，重渲染不会丢失');
    }
    const awaiting = cards.find((card) => card.props['data-devassistant-reminder'] === 't-needs');
    const awaitingDot = findAll(
      findAll(awaiting, (n) => n.props && n.props['data-devassistant-reminder-summary'])[0],
      (n) => typeof n.props?.className === 'string' && n.props.className.includes('devassistant-reminder-dot'),
    )[0];
    assert.match(awaitingDot.props.className, /is-needs/, '等你处理用琥珀色状态点');

    const css = harness.styleTags.map((tag) => tag.textContent ?? '').join('\n');
    const baseRule = css.match(/\.devassistant-reminders\s*\{[^}]*\}/)?.[0] ?? '';
    assert.ok(baseRule, '提醒区样式存在');
    assert.match(baseRule, /background:\s*transparent/, '改为中性透明底，不再用大块警告底色');
    assert.doesNotMatch(baseRule, /--devassistant-warn-bg/, '提醒区不引用警告底色');
    const cardRule = css.match(/\.devassistant-reminder\s*\{[^}]*\}/)?.[0] ?? '';
    assert.match(cardRule, /border:\s*0/, '卡片去掉重边框');
    assert.ok(css.includes('.devassistant-wb > .devassistant-reminders'), '右栏工作台与主面板共用同一套提醒样式');
  } finally {
    harness.dispose();
  }
});

test('0.3.0 轮询稳定性：快照没变不写 store，变了的任务才换对象（memo 才有效）', async () => {
  const tasks = reminderTasks();
  let payload = snapshotWithTasks(tasks);
  const harness = createHarness({
    initialPanel: 'devassistant',
    fetchHandler: (url) =>
      url === '/api/devassistant/snapshot' ? { ok: true, status: 200, json: async () => payload } : null,
  });
  try {
    harness.debug.store.set({
      snapshot: payload,
      ranges: { globalEnabled: true, projectEnabled: true, pluginListIcon: true },
      sideSession: null,
      activeTask: null,
    });
    let notifications = 0;
    const unsubscribe = harness.debug.store.subscribe(() => {
      notifications += 1;
    });
    await harness.debug.panelData.load();
    assert.equal(notifications, 0, '内容相同的快照不应触发 store 通知 / 整棵树重渲染');
    assert.equal(harness.debug.store.get().snapshot, payload, '相同快照复用原对象');

    const before = harness.debug.store.get().snapshot;
    payload = snapshotWithTasks(
      tasks.map((task) => (task.id === 't-running' ? { ...task, updatedAt: 1700000099000, lastSummary: '新进度' } : task)),
    );
    await harness.debug.panelData.load();
    const after = harness.debug.store.get().snapshot;
    assert.notEqual(after, before, '内容变化时生成新快照');
    assert.equal(
      after.tasks.find((task) => task.id === 't-needs'),
      before.tasks.find((task) => task.id === 't-needs'),
      '没变的等你处理任务复用对象，memo 卡片不重渲染',
    );
    assert.equal(
      after.tasks.find((task) => task.id === 't-failed'),
      before.tasks.find((task) => task.id === 't-failed'),
      '没变的失败任务复用对象',
    );
    assert.notEqual(
      after.tasks.find((task) => task.id === 't-running'),
      before.tasks.find((task) => task.id === 't-running'),
      '进度变化的进行中任务才更新',
    );
    unsubscribe();
  } finally {
    harness.dispose();
  }
});

test('0.3.0 轮询失败：单次抖动保持旧画面不闪提示，连续失败才提示，恢复后清除', async () => {
  const payload = snapshotWithTasks(reminderTasks());
  let fail = false;
  const harness = createHarness({
    initialPanel: 'devassistant',
    fetchHandler: (url) => {
      if (url !== '/api/devassistant/snapshot') return null;
      if (!fail) return { ok: true, status: 200, json: async () => payload };
      return { ok: false, status: 503, json: async () => ({ error: { code: 'unavailable', message: 'host busy' } }) };
    },
  });
  try {
    harness.debug.store.set({ snapshot: payload, sideSession: null, activeTask: null });
    fail = true;
    await harness.debug.panelData.load();
    assert.equal(harness.debug.store.get().error, '', '单次失败不显示提示条（避免闪现）');
    assert.equal(harness.debug.store.get().snapshot, payload, '失败时保留上一次正常快照');

    await harness.debug.panelData.load();
    assert.match(harness.debug.store.get().error, /host busy/, '连续失败才提示');

    fail = false;
    await harness.debug.panelData.load();
    assert.equal(harness.debug.store.get().error, '', '恢复后清除错误');
  } finally {
    harness.dispose();
  }
});

test('0.3.0 面板条件提示条使用稳定 key，提示出现/消失时不会把整个 body 重建', () => {
  const harness = createHarness({ initialPanel: 'devassistant' });
  try {
    harness.debug.store.set({ snapshot: snapshotWithTasks(reminderTasks()), sideSession: null, activeTask: null, error: '' });
    const Panel = componentOf(harness, 'main', 'devassistant');
    const bodyOf = (tree) =>
      findAll(tree, (n) => typeof n.props?.className === 'string' && n.props.className.startsWith('devassistant-body'))[0];
    const first = renderTree(Panel({}));
    assert.equal(bodyOf(first).props.key, 'body', 'body 有稳定 key');
    assert.ok(findAll(first, (n) => n.props?.key === 'header').length > 0, 'header 有稳定 key');

    harness.debug.store.set({ error: '一次临时错误' });
    const second = renderTree(Panel({}));
    assert.ok(findAll(second, (n) => n.props?.key === 'panel-error').length > 0, '错误提示条渲染');
    assert.equal(bodyOf(second).props.key, 'body', '提示条出现后 body 仍是同一个 key，不会连带重建原生对话');
  } finally {
    harness.dispose();
  }
});

/* ------------------------------ 0.3.1：小助面板内文件打开（sidebarRight 无会话面） ------------------------------ */

/**
 * 模拟 session-controller：根 ctx 的 remote 没有 session 身份，必须用
 * sessions.retain 拿到的 reference.binding.ctx 直取 `remote.workspaceFiles`。
 * 真实 Cordis 里 `scopeCtx.get('remote').workspaceFiles` / `scopeCtx.remote.workspaceFiles`
 * 会回落到 service owner ctx；这里同样让它们指向会抛 Context 错误的 rootRemote，
 * 确保测试能抓住“经 remote 代理再取 workspaceFiles”的回归。
 */
function previewSessionFixture({ read, readBytes, readResult, readBytesResult, bare = false } = {}) {
  const calls = { retain: [], release: [], read: [], readBytes: [], root: [], direct: [] };
  const workspaceFiles = {};
  if (typeof read === 'function' || typeof readResult === 'function') {
    workspaceFiles.read = async (...args) => {
      calls.read.push(args);
      if (typeof readResult === 'function') return readResult(...args);
      const value = await read(...args);
      return bare ? value : { ok: true, value };
    };
  }
  if (typeof readBytes === 'function' || typeof readBytesResult === 'function') {
    workspaceFiles.readBytes = async (...args) => {
      calls.readBytes.push(args);
      if (typeof readBytesResult === 'function') return readBytesResult(...args);
      const value = await readBytes(...args);
      return bare ? value : { ok: true, value };
    };
  }
  const rootRemote = {
    workspaceFiles: {
      async read(...args) {
        calls.root.push(['read', ...args]);
        throw new Error('client api: workspaceFiles/read requires a "agent" Context');
      },
      async readBytes(...args) {
        calls.root.push(['readBytes', ...args]);
        throw new Error('client api: workspaceFiles/readBytes requires a "agent" Context');
      },
    },
  };
  const sessions = {
    retain(sessionId, options) {
      calls.retain.push({ sessionId, options });
      return {
        ready: Promise.resolve(),
        binding: {
          ctx: {
            remote: rootRemote,
            get(name) {
              if (name === 'remote.workspaceFiles') {
                calls.direct.push(name);
                return workspaceFiles;
              }
              if (name === 'remote') return rootRemote;
              return null;
            },
          },
        },
        release() {
          calls.release.push(sessionId);
        },
      };
    },
  };
  return { calls, rootRemote, sessions };
}

test('0.3.1 文件预览：小助面板激活且 sidebarRight 无会话面时，打开文件不抛错，改用插件预览并保留路径/行号', async () => {
  const fixture = previewSessionFixture({
    async read(sessionId, path, range) {
      const lines = Array.from({ length: 200 }, (_, index) => `line ${index + 1}`);
      const start = range.offset - 1;
      return {
        offset: range.offset,
        text: lines.slice(start, start + range.limit).join('\n'),
        lines: 200,
        eof: true,
        absolutePath: 'C:/work/demo/src/中文 file.js',
        bytes: 2048,
      };
    },
  });
  const harness = createHarness({
    initialPanel: 'devassistant',
    remote: fixture.rootRemote,
    sessions: fixture.sessions,
  });
  try {
    harness.debug.store.set({
      snapshot: { leader: { sessionId: 'sess-leader', running: false }, tasks: [], settings: {}, conversation: [] },
    });
    const address = 'dsh-resource://file/session/sess-leader/src/%E4%B8%AD%E6%96%87%20file.js';
    assert.doesNotThrow(
      () => harness.sidebarRight.openResource(address, { params: { line: 42 } }),
      '面板内打开文件不能把 sidebarRight 的原始错误抛给 ChatView',
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(fixture.calls.retain.length, 1, '应按 session 持有一次引用');
    assert.equal(fixture.calls.retain[0].sessionId, 'sess-leader');
    assert.equal(fixture.calls.retain[0].options.source, 'devassistant-preview');
    assert.equal(fixture.calls.release.length, 1, '读取完成后必须 release session 引用');
    assert.equal(fixture.calls.release[0], 'sess-leader');
    assert.ok(fixture.calls.direct.includes('remote.workspaceFiles'), '应直取 session 作用域的 remote.workspaceFiles 命名空间服务');
    assert.equal(fixture.calls.read.length, 1, '应通过 session 作用域的 workspaceFiles 读取一次');
    assert.equal(fixture.calls.read[0][0], 'sess-leader');
    assert.equal(fixture.calls.read[0][1], 'src/中文 file.js', '地址里的路径应正确解码');
    assert.equal(fixture.calls.read[0][2].offset, 22, '应按目标行向前取一段，保留行号上下文');
    assert.equal(fixture.calls.read[0][2].limit, 200, '预览页大小应固定，避免把大文件整份读入');
    assert.equal(fixture.calls.root.length, 0, '不得使用没有 session 身份的根 ctx remote');
    assert.equal(harness.openResourceCalls.length, 0, '面板内不应再调用会抛错的 sidebarRight.openResource');

    const preview = harness.debug.store.get().filePreview;
    assert.equal(preview.status, 'ready');
    assert.equal(preview.kind, 'text');
    assert.equal(preview.path, 'src/中文 file.js');
    assert.equal(preview.line, 42);
    assert.equal(preview.offset, 22);
    assert.match(preview.content, /line 42/, '文本正文应来自 remote 结果的 value.text');
    assert.equal(preview.lineCount, 200, '行数应来自 value.lines');
    assert.equal(preview.eof, true, 'eof 应来自 value.eof');
    assert.equal(preview.bytes, 2048, 'bytes 应来自 value.bytes');

    const tree = renderTree(componentOf(harness, 'main', 'devassistant')({}));
    const modal = findAll(tree, (node) => node.props?.['data-devassistant-file-preview'] === '1')[0];
    assert.ok(modal, '插件内文件预览弹层应出现');
    assert.match(textOf(modal), /中文 file\.js/);
    assert.match(textOf(modal), /第 42 行/);
    const target = findAll(modal, (node) => node.props?.['data-file-preview-line'] === '42')[0];
    assert.ok(target, '目标行应渲染出来');
    assert.match(target.props.className, /is-target/);

    const close = findAll(modal, (node) => node.props?.['data-devassistant-file-preview-close'])[0];
    assert.ok(close, '预览应有关闭按钮');
    close.props.onClick();
    assert.equal(harness.debug.store.get().filePreview, null);
  } finally {
    harness.dispose();
  }
});

test('0.3.1 文件预览：remote 返回 {ok:false,error} 时按 code/message 显示可读提示，不把原始错误抛给 ChatView', async () => {
  const fixture = previewSessionFixture({
    readResult: async () => ({
      ok: false,
      error: { code: 'workspace-file/not-found', message: 'ENOENT: no such file or directory' },
    }),
  });
  const harness = createHarness({
    initialPanel: 'devassistant',
    remote: fixture.rootRemote,
    sessions: fixture.sessions,
  });
  try {
    harness.debug.store.set({
      snapshot: { leader: { sessionId: 'sess-leader', running: false }, tasks: [], settings: {}, conversation: [] },
    });
    const address = 'dsh-resource://file/session/sess-leader/src/missing.js';
    assert.doesNotThrow(() => harness.sidebarRight.openResource(address));
    await new Promise((resolve) => setTimeout(resolve, 0));

    const preview = harness.debug.store.get().filePreview;
    assert.equal(preview.status, 'error');
    assert.match(preview.error, /找不到文件/);
    assert.match(preview.error, /src\/missing\.js/);
    assert.doesNotMatch(preview.error, /sidebarRight|no session surface|ENOENT|workspace-file/i);
    assert.match(preview.errorDetail, /workspace-file\/not-found/);
    assert.match(preview.errorDetail, /ENOENT/);
    assert.equal(fixture.calls.release.length, 1, '读取失败也要 release session 引用');
    assert.equal(fixture.calls.root.length, 0, '不得使用没有 session 身份的根 ctx remote');

    const tree = renderTree(componentOf(harness, 'main', 'devassistant')({}));
    const error = findAll(tree, (node) => node.props?.['data-devassistant-file-preview-error'])[0];
    assert.ok(error, '错误应在预览弹层里可读地显示');
    assert.match(textOf(error), /找不到文件/);
  } finally {
    harness.dispose();
  }
});

test('0.3.1 文件预览：缺少 remote.workspaceFiles 时也给出可读降级提示', async () => {
  const fixture = previewSessionFixture();
  const harness = createHarness({
    initialPanel: 'devassistant',
    remote: fixture.rootRemote,
    sessions: fixture.sessions,
  });
  try {
    harness.debug.store.set({
      snapshot: { leader: { sessionId: 'sess-leader', running: false }, tasks: [], settings: {}, conversation: [] },
    });
    assert.doesNotThrow(() =>
      harness.sidebarRight.openResource('dsh-resource://file/session/sess-leader/README.md'),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    const preview = harness.debug.store.get().filePreview;
    assert.equal(preview.status, 'error');
    assert.match(preview.error, /无法打开文件|无法读取文件/);
    assert.doesNotMatch(preview.error, /sidebarRight|no session surface|client api/i);
    assert.equal(fixture.calls.release.length, 1, '缺少 workspaceFiles 也要 release session 引用');
    assert.equal(fixture.calls.root.length, 0, '不得回退到根 ctx remote');
  } finally {
    harness.dispose();
  }
});

test('0.3.1 文件预览：session 作用域 remote 的 Context 错误被映射，错误摘要可复制排查', async () => {
  const fixture = previewSessionFixture({
    readResult: async () => ({
      ok: false,
      error: { code: 'gateway/internal', message: 'client api: workspaceFiles/read requires a "agent" Context' },
    }),
  });
  const harness = createHarness({
    initialPanel: 'devassistant',
    remote: fixture.rootRemote,
    sessions: fixture.sessions,
  });
  try {
    harness.debug.store.set({
      snapshot: { leader: { sessionId: 'sess-leader', running: false }, tasks: [], settings: {}, conversation: [] },
    });
    assert.doesNotThrow(() =>
      harness.sidebarRight.openResource('dsh-resource://file/session/sess-leader/src/app.js'),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    const preview = harness.debug.store.get().filePreview;
    assert.equal(preview.status, 'error');
    assert.match(preview.error, /会话作用域/);
    assert.doesNotMatch(preview.error, /client api|requires a "agent" Context/i);
    assert.match(preview.errorDetail, /client api: workspaceFiles\/read requires a "agent" Context/);
    assert.match(preview.errorDetail, /gateway\/internal/);
    assert.equal(fixture.calls.release.length, 1, 'Context 错误也要 release session 引用');

    const tree = renderTree(componentOf(harness, 'main', 'devassistant')({}));
    const detail = findAll(tree, (node) => node.props?.['data-devassistant-file-preview-detail'])[0];
    assert.ok(detail, '错误摘要应渲染为可复制的 data 属性');
    assert.match(textOf(detail), /client api: workspaceFiles\/read/);
  } finally {
    harness.dispose();
  }
});

test('0.3.1 文件预览：{ok:false,error} 的 code 能映射为可读提示', async () => {
  let nextError = null;
  const fixture = previewSessionFixture({
    readResult: async () => ({ ok: false, error: nextError }),
  });
  const harness = createHarness({
    initialPanel: 'devassistant',
    remote: fixture.rootRemote,
    sessions: fixture.sessions,
  });
  try {
    harness.debug.store.set({
      snapshot: { leader: { sessionId: 'sess-leader', running: false }, tasks: [], settings: {}, conversation: [] },
    });
    const cases = [
      { code: 'workspace-file/too-large', message: 'too large', pattern: /太大/ },
      { code: 'workspace-file/not-text', message: 'contains NUL bytes', pattern: /不是可预览的文本/ },
      { code: 'gateway/bad-request', message: 'bad request', pattern: /DSH 拒绝了/ },
    ];
    for (const item of cases) {
      nextError = { code: item.code, message: item.message };
      assert.doesNotThrow(() =>
        harness.sidebarRight.openResource('dsh-resource://file/session/sess-leader/src/app.js'),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      const preview = harness.debug.store.get().filePreview;
      assert.equal(preview.status, 'error');
      assert.match(preview.error, item.pattern);
      assert.ok(preview.errorDetail.includes(item.code), '错误摘要应保留 remote error code');
    }
    assert.equal(fixture.calls.release.length, cases.length, '每次读取失败都要 release session 引用');
    assert.equal(fixture.calls.root.length, 0, '不得使用根 ctx remote');
  } finally {
    harness.dispose();
  }
});

test('0.3.1 文件预览：兼容 remote mock 直接返回裸值', async () => {
  const fixture = previewSessionFixture({
    bare: true,
    async read() {
      return { offset: 1, text: 'bare value', lines: 1, eof: true, bytes: 10 };
    },
  });
  const harness = createHarness({
    initialPanel: 'devassistant',
    remote: fixture.rootRemote,
    sessions: fixture.sessions,
  });
  try {
    harness.debug.store.set({
      snapshot: { leader: { sessionId: 'sess-leader', running: false }, tasks: [], settings: {}, conversation: [] },
    });
    assert.doesNotThrow(() =>
      harness.sidebarRight.openResource('dsh-resource://file/session/sess-leader/src/bare.js'),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const preview = harness.debug.store.get().filePreview;
    assert.equal(preview.status, 'ready');
    assert.equal(preview.content, 'bare value');
    assert.equal(preview.bytes, 10);
  } finally {
    harness.dispose();
  }
});

test('0.3.1 文件预览：无效图片字节给出可读错误，ArrayBuffer 可正常转换预览', async () => {
  let nextValue = { offset: 0, data: undefined, eof: true, absolutePath: 'C:/work/demo/assets/pic.png', bytes: 0 };
  const fixture = previewSessionFixture({
    readBytesResult: async () => ({ ok: true, value: nextValue }),
  });
  const harness = createHarness({
    initialPanel: 'devassistant',
    remote: fixture.rootRemote,
    sessions: fixture.sessions,
  });
  try {
    harness.debug.store.set({
      snapshot: { leader: { sessionId: 'sess-leader', running: false }, tasks: [], settings: {}, conversation: [] },
    });
    assert.doesNotThrow(() =>
      harness.sidebarRight.openResource('dsh-resource://file/session/sess-leader/assets/pic.png'),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    let preview = harness.debug.store.get().filePreview;
    assert.equal(preview.status, 'error');
    assert.match(preview.error, /无法预览图片|图片数据/);
    assert.match(preview.errorDetail, /image-data-unavailable/);
    let tree = renderTree(componentOf(harness, 'main', 'devassistant')({}));
    assert.equal(findAll(tree, (node) => node.type === 'img').length, 0, '无效字节不应渲染破损 img');

    nextValue = {
      offset: 0,
      data: new Uint8Array([1, 2, 3, 4]).buffer,
      eof: true,
      absolutePath: 'C:/work/demo/assets/pic.png',
      bytes: 4,
    };
    assert.doesNotThrow(() =>
      harness.sidebarRight.openResource('dsh-resource://file/session/sess-leader/assets/pic.png'),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    preview = harness.debug.store.get().filePreview;
    assert.equal(preview.status, 'ready');
    const imageResponse = await fetch(preview.imageUrl);
    assert.deepEqual([...new Uint8Array(await imageResponse.arrayBuffer())], [1, 2, 3, 4]);
    assert.equal(fixture.calls.release.length, 2, '每次读取后都要 release session 引用');
    assert.equal(fixture.calls.root.length, 0, '不得使用根 ctx remote');
  } finally {
    harness.dispose();
  }
});

test('0.3.1 文件预览：图片文件通过 workspaceFiles.readBytes 在插件内预览', async () => {
  const fixture = previewSessionFixture({
    async readBytes() {
      return {
        offset: 0,
        data: new Uint8Array([137, 80, 78, 71]),
        eof: true,
        absolutePath: 'C:/work/demo/assets/pic.png',
        bytes: 4,
      };
    },
  });
  const harness = createHarness({
    initialPanel: 'devassistant',
    remote: fixture.rootRemote,
    sessions: fixture.sessions,
  });
  try {
    harness.debug.store.set({
      snapshot: { leader: { sessionId: 'sess-leader', running: false }, tasks: [], settings: {}, conversation: [] },
    });
    assert.doesNotThrow(() =>
      harness.sidebarRight.openResource('dsh-resource://file/session/sess-leader/assets/pic.png'),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(fixture.calls.readBytes.length, 1, '图片应通过 session 作用域的 readBytes 读取');
    assert.equal(fixture.calls.readBytes[0][1], 'assets/pic.png');
    assert.equal(fixture.calls.retain.length, 1);
    assert.equal(fixture.calls.release.length, 1, '图片读取完成后也要 release session 引用');
    assert.equal(fixture.calls.root.length, 0, '不得使用根 ctx remote');
    const preview = harness.debug.store.get().filePreview;
    assert.equal(preview.status, 'ready');
    assert.equal(preview.kind, 'image');
    assert.match(preview.imageUrl, /^blob:/);
    assert.equal(preview.bytes, 4, 'bytes 应来自 remote 结果的 value.bytes');
    const imageResponse = await fetch(preview.imageUrl);
    assert.equal(imageResponse.ok, true, 'Blob URL 应可读取');
    const imageBytes = new Uint8Array(await imageResponse.arrayBuffer());
    assert.deepEqual([...imageBytes], [137, 80, 78, 71], 'Blob 字节应来自 value.data，而不是空的 undefined');

    const tree = renderTree(componentOf(harness, 'main', 'devassistant')({}));
    const image = findAll(tree, (node) => node.type === 'img')[0];
    assert.ok(image, '图片预览应渲染 img');
    assert.equal(image.props.src, preview.imageUrl);
  } finally {
    harness.dispose();
  }
});

test('0.3.1 文件预览：切到普通会话再切回小助时，普通会话仍走 sidebarRight 原路径，小助面板恢复插件预览', async () => {
  const calls = [];
  const fixture = previewSessionFixture({
    async read() {
      return { offset: 1, text: 'line 1', lines: 1, eof: true, bytes: 6 };
    },
  });
  const harness = createHarness({
    initialPanel: null,
    remote: fixture.rootRemote,
    sessions: fixture.sessions,
    sidebarRight: {
      openResource(address, options) {
        calls.push({ address, options });
      },
    },
  });
  try {
    const address = 'dsh-resource://file/session/sess-leader/src/app.js';
    harness.sidebarRight.openResource(address, { params: { line: 7 } });
    assert.equal(calls.length, 1, '普通会话视图应保留 sidebarRight 原路径');
    assert.equal(harness.debug.store.get().filePreview, null, '普通会话不应打开插件预览');
    assert.equal(fixture.calls.retain.length, 0, '普通会话不应为插件预览 retain session');

    harness.layout.selectPanel('devassistant');
    assert.doesNotThrow(() => harness.sidebarRight.openResource(address, { params: { line: 7 } }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(calls.length, 1, '小助面板激活后不再调用会失败的 sidebarRight 原路径');
    assert.ok(harness.debug.store.get().filePreview, '小助面板激活后改用插件预览');
    assert.equal(harness.debug.store.get().filePreview.line, 7);
    assert.equal(fixture.calls.retain.length, 1);
    assert.equal(fixture.calls.release.length, 1);

    harness.layout.selectPanel(null);
    harness.sidebarRight.openResource(address, { params: { line: 9 } });
    assert.equal(calls.length, 2, '切回普通会话后应恢复 sidebarRight 原路径');
  } finally {
    harness.dispose();
  }
});
