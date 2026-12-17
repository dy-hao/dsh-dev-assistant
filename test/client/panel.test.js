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

function createHarness({ initialPanel = 'devassistant', pinned = null, querySelectorAll = null } = {}) {
  const sessionValues = new Map();
  if (pinned) sessionValues.set('dsh-dev-assistant.panel-pin', JSON.stringify(pinned));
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

  const context = vm.createContext({
    window,
    navigator: { language: 'zh-CN' },
    document: doc,
    sessionStorage,
    console,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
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
      if (name === 'sidebarRight') {
        return {
          openTab() {
            rightbarOpenCalls += 1;
          },
        };
      }
      if (name === 'sidebarRightTabs') {
        return {
          register() {
            return () => {};
          },
        };
      }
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
    click,
    styleTags,
    storage: sessionStorage,
    get activePanelId() {
      return activePanelId;
    },
    set activePanelId(value) {
      activePanelId = value;
    },
    get rightbarOpenCalls() {
      return rightbarOpenCalls;
    },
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
