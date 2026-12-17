/* global window, document, fetch, navigator */
/**
 * dsh-dev-assistant Client 2.5（单文件，无构建步骤）。
 *
 * 结构：
 *  - 左侧栏 sidebar.panellist：「小助」入口（order 25）。
 *  - 中间：插件自绘的主面板「头部 + 原生对话 + 任务板」。对话区通过
 *    `conversation.content` Component Factory 渲染 leader 会话的原生聊天
 *    （消息流、输入框、markdown、工具、审批、附件、@、/、模型选择全部来自 DSH），
 *    外面保留小助自己的头部、范围切换和右侧任务板。
 *  - 右侧栏：注册「小助的工作台 / 项目详情」标签页（sidebarRightTabs +
 *    sidebar.right.pane.tab）；工牌卡、最近任务、工作产物；点任务胶囊 → 在右栏
 *    打开该任务的会话标签。
 *  - 设置页：settings.section「小助」。
 *  - Alt+Space 小窗（shell.overlay）。
 *
 * 0.2.5 新增：
 *  - 面板头部加「全局助理 / 项目助理」范围标签（与 scope 胶囊区分开）；
 *  - 设置里新增「显示全局入口 / 显示项目入口」开关（默认都开），隐藏时侧栏条目/
 *    项目文件夹点击都不再进入对应小助；入口可从「设置 →小助」重新打开
 *    （Ctrl+Shift+Alt+G 直达），全部隐藏时面板给出可找回提示条；
 *  - 插件列表/市场条目桥：把 dsh-dev-assistant 条目图标统一为机器人图标、把纯包名
 *    显示替换为「小助」（可在设置里关掉）；
 *  - Host 路由新增 /api/devassistant/plugin-meta 与 /api/devassistant/icon。
 *
 * 主题：优先使用 DSH 主题 token（--dsw-alias-* / --dsw-elevation-* 等），
 * 天然跟随 DSH 明暗主题；token 缺失时用 data-devassistant-theme 回退色。不 import 任何
 * Harness Client 包，只使用 ModuleLoader/require 与普通 DOM。
 */
(function bootstrapDevAssistant() {
  const loader = typeof window !== 'undefined' ? window.__ModuleLoader__ : null;
  if (!loader || typeof loader.load !== 'function') {
    if (typeof console !== 'undefined') console.warn('[devassistant] ModuleLoader 不可用，小助客户端未加载');
    return;
  }

  loader.load({
    id: 'dsh-dev-assistant',
    factory(require) {
      const React = require('react');
      const h = React.createElement;
      const { Fragment, useCallback, useEffect, useMemo, useRef, useState } = React;

      const API = '/api/devassistant';
      const SCOPE_GLOBAL = { kind: 'global' };
      const VIEW_ID = 'devassistant';
      const TAB_KIND = 'devassistant-workbench';
      const TAB_ID = 'devassistant:workbench';
      const CHAT_VIEW_ID = 'devassistant-chat';
      const CHAT_KIND = 'devassistant-chat';
      /** 0.2.9：主面板被 HMR / 重新加载带走时，用它把用户带回小助。 */
      const PANEL_PIN_KEY = 'dsh-dev-assistant.panel-pin';

      const lang = (() => {
        try {
          const value = String(navigator?.language ?? 'zh').toLowerCase();
          return value.startsWith('zh') ? 'zh' : 'en';
        } catch {
          return 'zh';
        }
      })();
      const tri = (zhText, enText) => (lang === 'zh' ? zhText : enText);

      /* ------------------------------ 数据层 ------------------------------ */

      async function api(path, body) {
        const response = await fetch(`${API}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify(body ?? {}),
        });
        let data = null;
        try {
          data = await response.json();
        } catch {
          data = null;
        }
        if (!response.ok || (data && data.error)) {
          const message = data?.error?.message ?? `HTTP ${response.status}`;
          throw new Error(message);
        }
        return data ?? {};
      }

      function createStore(initial) {
        let state = initial;
        const listeners = new Set();
        return {
          get: () => state,
          set(patch) {
            state = typeof patch === 'function' ? patch(state) : { ...state, ...patch };
            for (const listener of listeners) {
              try {
                listener();
              } catch {
                /* ignore */
              }
            }
          },
          subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        };
      }

      function useStore(store) {
        const [, force] = useState(0);
        useEffect(() => store.subscribe(() => force((value) => value + 1)), [store]);
        return store.get();
      }

      const store = createStore({
        scope: SCOPE_GLOBAL,
        snapshot: null,
        error: '',
        busy: false,
        /** 右栏工作台当前打开的任务会话：{ id, sessionId, title } | null */
        activeTask: null,
        /**
         * 0.2.9：小助主面板内右侧会话视图（不切走主面板）：
         * { sessionId, title, status, kind: 'worker'|'leader', taskId } | null
         */
        sideSession: null,
        /** 右栏是否已请求展开 */
        rightbarOpen: false,
        /** 小窗：{ open, draft, busy, error } */
        mini: { open: false, draft: '', busy: false, error: '' },
        /** 0.2.5：全局 / 项目两套入口是否开启（隐藏开关）。null = 还没读到设置，按「全开」处理。 */
        ranges: { globalEnabled: true, projectEnabled: true },
      });

      const badgeStore = createStore({ unread: 0, running: 0, needsInput: 0, workspaces: [], globalWorkspaceId: null, leaders: { global: null, projects: [] } });

      let ctxRef = null;

      function sameScope(a, b) {
        if (!a || !b) return false;
        if (a.kind !== b.kind) return false;
        return a.kind === 'global' ? true : a.workspaceId === b.workspaceId;
      }

      /* ------------------------------ 范围显示开关（0.2.5） ------------------------------ */

      function rangesOf(settings) {
        return {
          globalEnabled: settings?.globalScopeEnabled !== false,
          projectEnabled: settings?.projectScopeEnabled !== false,
          pluginListIcon: settings?.pluginListIcon !== false,
        };
      }

      function rangesFromStore() {
        const snap = store.get().snapshot;
        if (snap?.settings) return rangesOf(snap.settings);
        return store.get().ranges;
      }

      function applyRanges(ranges) {
        store.set({ ranges });
        applyEntryVisibility();
        // 插件列表图标开关：关掉时立刻还原宿主图标，打开时重新上机器人图标。
        markPluginListDom();
        // 0.2.5：全局入口被隐藏时，不能让面板停留在全局范围 —— 切到项目范围（若开着）。
        if (ranges.globalEnabled === false && store.get().scope?.kind === 'global' && ranges.projectEnabled === true) {
          const workspaces = badgeStore.get().workspaces ?? store.get().snapshot?.workspaces ?? [];
          const globalId = badgeStore.get().globalWorkspaceId ?? store.get().snapshot?.globalWorkspaceId;
          const project = workspaces.find((item) => item.id && item.id !== globalId);
          if (project) setScope({ kind: 'project', workspaceId: project.id, title: project.title });
        }
        // 反过来：项目入口隐藏、却停在某个项目里 → 回到全局（若开着）。
        if (ranges.projectEnabled === false && store.get().scope?.kind === 'project' && ranges.globalEnabled === true) {
          setScope(SCOPE_GLOBAL);
        }
      }

      /**
       * 侧栏「小助」入口只在全局入口开启时显示；隐藏时用 html[data-devassistant-global-hidden]
       * 让宿主侧栏那一条不占位置。页面顶部不再出现第二个入口 —— 重新开启走「设置 →小助」。
       */
      function leaderSessionIds() {
        const leaders = badgeStore.get().leaders ?? {};
        const ids = [];
        if (leaders.global) ids.push(String(leaders.global));
        for (const id of Array.isArray(leaders.projects) ? leaders.projects : []) {
          if (id) ids.push(String(id));
        }
        return ids;
      }

      /** DSH 会话搜索（Ctrl+K）里的结果行没有 data-row-key；按 leader 会话标题识别并隐藏。 */
      function leaderSearchTitles() {
        const titles = new Set();
        try {
          const sessions = getService('sessions')?.list?.getSnapshot?.()?.byId ?? {};
          for (const id of leaderSessionIds()) {
            const title = String(sessions[id]?.title ?? '').trim();
            if (title) titles.add(title);
          }
        } catch {
          /* ignore */
        }
        if (!titles.size) {
          const fallback = String(assistantName()).trim();
          if (fallback) titles.add(fallback);
        }
        return titles;
      }

      /**
       * 0.2.10（严格版）：DSH 会话搜索是工作区列表之外唯一会再次列出 leader 会话的
       * 内置 UI。搜索行没有会话 id 属性，这里按 leader 会话标题做最佳努力隐藏（仅
       * CSS 标记，不影响会话/历史）。搜索结果 DOM 改版时可能失效，见 README 限制。
       */
      function markLeaderSearchRows() {
        if (typeof document === 'undefined') return;
        try {
          const titles = leaderSearchTitles();
          const hasLeaders = leaderSessionIds().length > 0;
          const rows = Array.from(document.querySelectorAll('[class*="searchResultRow"]'));
          if (!rows.length) return;
          if (!titles.size || !hasLeaders) {
            for (const row of rows) row.removeAttribute('data-devassistant-leader-search');
            return;
          }
          for (const row of rows) {
            const titleNode = row.querySelector?.('[class*="searchResultTitle"]');
            const title = String(titleNode?.textContent ?? '').trim();
            if (title && titles.has(title)) row.setAttribute('data-devassistant-leader-search', '1');
            else row.removeAttribute('data-devassistant-leader-search');
          }
        } catch {
          /* ignore */
        }
      }

      /**
       * 0.2.10：全局 home 工作区（插件创建的「小助」工作区）默认隐藏。
       * 它是全局 leader 的 home 工作区，侧栏已经有「小助」入口，再显示一个同名
       * 文件夹就会形成第二个入口；只加标记 + CSS 隐藏，工作区与会话数据全部保留。
       */
      function markGlobalWorkspaceRow() {
        if (typeof document === 'undefined') return;
        try {
          const globalId = badgeStore.get().globalWorkspaceId ?? store.get().snapshot?.globalWorkspaceId;
          if (!globalId) return;
          const escape = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(String(globalId)) : String(globalId).replace(/["\\]/g, '\\$&');
          for (const row of Array.from(document.querySelectorAll(`[data-row-key="workspace:${escape}"]`))) {
            row.setAttribute('data-devassistant-global-workspace', '1');
          }
        } catch {
          /* ignore */
        }
      }

      /**
       * 0.2.10（严格版）：全局 / 项目的 leader（小助）会话行默认全部隐藏，只留
       * 两个可见入口：全局 = 侧栏「小助」；项目 = 项目文件夹行。普通会话/执行会话
       * 不受影响。标记只用于 CSS 隐藏，不重定向、不提供额外入口；数据和会话保留。
       */
      function markLeaderSessionRows() {
        if (typeof document === 'undefined') return;
        try {
          const leaders = badgeStore.get().leaders ?? {};
          const globalId = leaders.global ? String(leaders.global) : '';
          const projectIds = new Set((Array.isArray(leaders.projects) ? leaders.projects : []).map(String));
          if (!globalId && !projectIds.size) return;
          for (const row of Array.from(document.querySelectorAll('[data-row-key^="session:"]'))) {
            const id = String(row.getAttribute('data-row-key') ?? '').slice('session:'.length);
            if (globalId && id === globalId) {
              row.setAttribute('data-devassistant-leader-session', 'global');
              // 0.2.10 起不需要项目映射；清掉旧版本可能留下的属性。
              row.removeAttribute('data-devassistant-leader-workspace');
            } else if (projectIds.has(id)) {
              row.setAttribute('data-devassistant-leader-session', 'project');
              row.removeAttribute('data-devassistant-leader-workspace');
            } else {
              row.removeAttribute('data-devassistant-leader-session');
              row.removeAttribute('data-devassistant-leader-workspace');
            }
          }
        } catch {
          /* ignore */
        }
      }

      function applyEntryVisibility() {
        if (typeof document === 'undefined') return;
        try {
          const root = document.documentElement;
          const ranges = rangesFromStore();
          const hidden = ranges.globalEnabled === false;
          if (hidden) root.setAttribute('data-devassistant-global-hidden', '1');
          else root.removeAttribute('data-devassistant-global-hidden');
          if (ranges.projectEnabled === false) root.setAttribute('data-devassistant-project-hidden', '1');
          else root.removeAttribute('data-devassistant-project-hidden');
          // 0.2.10：这两个“同名入口”默认始终隐藏；范围开关仍控制侧栏入口/项目文件夹点击。
          markGlobalWorkspaceRow();
          markLeaderSessionRows();
          markLeaderSearchRows();
          // 插件列表条目图标：默认同款机器人；关掉开关时恢复宿主默认图标
          if (ranges.pluginListIcon === false) root.setAttribute('data-devassistant-plugin-icon', 'off');
          else root.removeAttribute('data-devassistant-plugin-icon');
        } catch {
          /* ignore */
        }
      }

      /** 全部隐藏时面板顶部的找回提示条（不再提供第二个入口）。 */
      function rangesAllHidden() {
        const ranges = rangesFromStore();
        return ranges.globalEnabled === false && ranges.projectEnabled === false;
      }

      /** 当前范围被隐藏（例如仅留项目、却停在全局）时的返回提示。 */
      function scopeHiddenInRanges(scope) {
        const ranges = rangesFromStore();
        if (!scope) return false;
        if (scope.kind === 'project') return ranges.projectEnabled === false;
        return ranges.globalEnabled === false;
      }

      /**
       * 0.2.5：页面刚加载、还没开过小助面板时 snapshot 为空，但设置开关（隐藏入口、
       * 插件列表图标）也要立刻生效。启动时拉一次 /settings 只用于 seed 这些开关。
       */
      let settingsSeeded = false;
      function seedRangesFromSettings() {
        if (settingsSeeded) return;
        settingsSeeded = true;
        api('/settings', {})
          .then((data) => {
            if (!data?.settings) return;
            store.set({ ranges: rangesOf(data.settings) });
            applyEntryVisibility();
            markPluginListDom();
          })
          .catch(() => {
            settingsSeeded = false;
          });
      }

      /**
       * 打开 DSH 的「设置」面板。宿主没有公开 openSettings 服务时，触发 DSH 自己注册的
       * `settings.open` 快捷键（桌面：Ctrl+, ；Web：Ctrl+Alt+, ；macOS 桌面：Cmd+, ）——
       * `dsh-client-shortcuts` 监听 window keydown 且不检查 isTrusted，合成事件即可。
       */
      function openSettingsByShortcut() {
        if (typeof document === 'undefined' || typeof KeyboardEvent !== 'function') return false;
        try {
          const target = document.body ?? document.activeElement;
          if (!target || typeof target.dispatchEvent !== 'function') return false;
          const attempts = [{ ctrlKey: true }, { ctrlKey: true, altKey: true }, { metaKey: true }];
          let sent = false;
          for (const mods of attempts) {
            try {
              const event = new KeyboardEvent('keydown', {
                key: ',',
                code: 'Comma',
                keyCode: 188,
                which: 188,
                bubbles: true,
                cancelable: true,
                composed: true,
                ...mods,
              });
              target.dispatchEvent(event);
              sent = true;
            } catch {
              /* ignore */
            }
          }
          return sent;
        } catch {
          return false;
        }
      }

      function openSettingsSection() {
        try {
          const layout = getService('layout');
          if (layout && typeof layout.openSettings === 'function') {
            layout.openSettings('devassistant');
            return true;
          }
        } catch {
          /* ignore */
        }
        try {
          const settingsService = getService('settings');
          if (settingsService && typeof settingsService.open === 'function') {
            settingsService.open('devassistant');
            return true;
          }
        } catch {
          /* ignore */
        }
        try {
          const uiSettings = getService('uiSettings');
          if (uiSettings && typeof uiSettings.open === 'function') {
            uiSettings.open('devassistant');
            return true;
          }
        } catch {
          /* ignore */
        }
        // 最后兜底：用 DSH 自己的设置快捷键打开设置面板。
        try {
          if (openSettingsByShortcut()) return true;
        } catch {
          /* ignore */
        }
        return false;
      }

      /** 0.2.5：点「去设置」打开 DSH 设置里的小助节；宿主没暴露能力时退回页面内的提示。 */
      function goToDevAssistantSettings() {
        const opened = openSettingsSection();
        if (!opened) {
          try {
            window.location.hash = '#settings/devassistant';
          } catch {
            /* ignore */
          }
        }
        return opened;
      }

      function setScope(scope) {
        // 0.2.8：把项目标题也带进 scope，面板首帧就能显示正确的范围标题，
        // 不必等 snapshot 回来后才从「全局」改成项目名（避免头部先错后对）。
        const next =
          scope?.kind === 'project' && scope.workspaceId
            ? {
                kind: 'project',
                workspaceId: scope.workspaceId,
                ...(typeof scope.title === 'string' && scope.title ? { title: scope.title } : {}),
              }
            : SCOPE_GLOBAL;
        if (sameScope(store.get().scope, next)) {
          if (next.kind === 'project' && next.title && store.get().scope?.title !== next.title) {
            store.set({ scope: { ...store.get().scope, title: next.title } });
            if (panelIsActive()) writePanelPin();
          }
          return;
        }
        // 0.2.9：切范围时同时收起右侧会话视图，避免把上一个范围的任务会话留在右边。
        store.set({ scope: next, snapshot: null, error: '', activeTask: null, sideSession: null });
        if (panelIsActive()) writePanelPin();
        void panelData.load();
      }

      const panelData = {
        seq: 0,
        timer: 0,
        refs: 0,
        onVisible: null,
        lastLoadedAt: 0,
        async load() {
          const token = ++this.seq;
          const scope = store.get().scope;
          try {
            const snapshot = await api('/snapshot', { scope });
            if (token !== this.seq || !sameScope(store.get().scope, scope)) return;
            this.lastLoadedAt = Date.now();
            const workspaces = Array.isArray(snapshot.workspaces) ? snapshot.workspaces : badgeStore.get().workspaces;
            badgeStore.set({
              workspaces,
              globalWorkspaceId: snapshot.globalWorkspaceId ?? badgeStore.get().globalWorkspaceId,
              leaders: snapshot.leaders ?? badgeStore.get().leaders,
              running: snapshot.counts?.running ?? 0,
              needsInput: snapshot.counts?.needsInput ?? 0,
            });
            store.set({ snapshot, error: '' });
            if (snapshot.settings) applyRanges(rangesOf(snapshot.settings));
            else applyEntryVisibility();
          } catch (error) {
            if (token !== this.seq) return;
            store.set({ error: String(error?.message ?? error) });
          }
        },
        start() {
          this.refs += 1;
          if (this.timer) return;
          void this.load();
          this.timer = setInterval(() => {
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
            void this.load();
          }, 2500);
          this.onVisible = () => {
            if (document.visibilityState === 'visible') void this.load();
          };
          document.addEventListener('visibilitychange', this.onVisible);
        },
        stop() {
          this.refs = Math.max(0, this.refs - 1);
          if (this.refs > 0) return;
          if (this.timer) clearInterval(this.timer);
          this.timer = 0;
          if (this.onVisible) document.removeEventListener('visibilitychange', this.onVisible);
          this.onVisible = null;
        },
      };

      const badgeData = {
        timer: 0,
        refs: 0,
        onVisible: null,
        async refresh() {
          try {
            const badge = await api('/badge', {});
            badgeStore.set({
              unread: Number(badge.unread) || 0,
              running: Number(badge.running) || 0,
              needsInput: Number(badge.needsInput) || 0,
              workspaces: Array.isArray(badge.workspaces) ? badge.workspaces : badgeStore.get().workspaces,
              globalWorkspaceId: badge.globalWorkspaceId ?? badgeStore.get().globalWorkspaceId,
              leaders: badge.leaders ?? badgeStore.get().leaders,
            });
            // 工作区行（尤其全局 home 工作区）会随宿主重绘，重新标记隐藏状态
            applyEntryVisibility();
          } catch {
            /* 图标轮询失败保持上次值 */
          }
        },
        start() {
          this.refs += 1;
          if (this.timer) return;
          void this.refresh();
          this.timer = setInterval(() => {
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
            void this.refresh();
          }, 5000);
          this.onVisible = () => {
            if (document.visibilityState === 'visible') void this.refresh();
          };
          document.addEventListener('visibilitychange', this.onVisible);
        },
        stop() {
          this.refs = Math.max(0, this.refs - 1);
          if (this.refs > 0) return;
          if (this.timer) clearInterval(this.timer);
          this.timer = 0;
          if (this.onVisible) document.removeEventListener('visibilitychange', this.onVisible);
          this.onVisible = null;
        },
      };

      /* ------------------------------ 宿主能力适配 ------------------------------ */

      function getService(name) {
        try {
          const ctx = ctxRef;
          if (!ctx) return null;
          if (typeof ctx.get === 'function') {
            try {
              const value = ctx.get(name);
              if (value) return value;
            } catch {
              /* continue */
            }
          }
          return ctx[name] ?? null;
        } catch {
          return null;
        }
      }

      /* ------------------------------ 主面板驻留（0.2.9） ------------------------------ */

      /**
       * 0.2.9：DSH 在小助的 `main` 槽位被卸载（Client HMR 重新加载插件）时，
       * 会把 activePanelId 复位成 null（dsh-client-ui-layout 的 retainMainPanels），
       * 主区就会露出最后一次被选中的普通会话（常常是正在运行的执行会话）。
       * 这里用 sessionStorage 记下「用户正停在小助」，重新加载后把面板恢复回来。
       *
       * 只在「用户主动切走」时清除：判断依据是 main 槽里的 devassistant 条目是否还在。
       * 槽位被卸载导致的被动丢失保留标记，等新实例注册好槽位后恢复。
       */
      function mainPanelRegistered() {
        try {
          const entries = ctxRef?.slots?.entries?.('main');
          if (!Array.isArray(entries)) return true;
          return entries.some((entry) => entry?.options?.key === VIEW_ID);
        } catch {
          return true;
        }
      }

      function panelIsActive() {
        try {
          return getService('layout')?.panelInfo?.getSnapshot?.()?.activePanelId === VIEW_ID;
        } catch {
          return false;
        }
      }

      function readPanelPin() {
        try {
          if (typeof sessionStorage === 'undefined') return null;
          const raw = sessionStorage.getItem(PANEL_PIN_KEY);
          if (!raw) return null;
          const parsed = JSON.parse(raw);
          if (!parsed || parsed.panel !== VIEW_ID) return null;
          return parsed;
        } catch {
          return null;
        }
      }

      function writePanelPin() {
        try {
          if (typeof sessionStorage === 'undefined') return;
          if (!panelIsActive()) return;
          const payload = JSON.stringify({ panel: VIEW_ID, scope: store.get().scope });
          if (sessionStorage.getItem(PANEL_PIN_KEY) !== payload) sessionStorage.setItem(PANEL_PIN_KEY, payload);
        } catch {
          /* ignore */
        }
      }

      function clearPanelPin() {
        try {
          if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(PANEL_PIN_KEY);
        } catch {
          /* ignore */
        }
      }

      function restorePinnedPanel() {
        const pin = readPanelPin();
        if (!pin) return false;
        const layout = getService('layout');
        if (!layout || typeof layout.selectPanel !== 'function') return false;
        if (!mainPanelRegistered()) return false;
        let current = null;
        try {
          current = layout.panelInfo?.getSnapshot?.()?.activePanelId ?? null;
        } catch {
          current = null;
        }
        // 用户当前明确停在另一个面板（例如加载期间点开了设置）：尊重它，不抢回来。
        if (current !== null && current !== VIEW_ID) {
          clearPanelPin();
          return false;
        }
        try {
          if (pin.scope && !sameScope(store.get().scope, pin.scope)) setScope(pin.scope);
          if (!panelIsActive()) layout.selectPanel(VIEW_ID);
          writePanelPin();
          return true;
        } catch (error) {
          console.warn('[devassistant] 恢复小助面板失败', error);
          return false;
        }
      }

      function installPanelPinSync() {
        const info = getService('layout')?.panelInfo;
        if (!info || typeof info.subscribe !== 'function') return () => {};
        let last;
        try {
          last = info.getSnapshot?.()?.activePanelId;
        } catch {
          last = undefined;
        }
        if (last === VIEW_ID) writePanelPin();
        let off;
        try {
          off = info.subscribe(() => {
            let active;
            try {
              active = info.getSnapshot?.()?.activePanelId;
            } catch {
              return;
            }
            if (active === VIEW_ID) writePanelPin();
            else if (last === VIEW_ID && active !== VIEW_ID && mainPanelRegistered()) {
              // 用户自己切到了别的面板/会话：不再强行拉回小助。
              clearPanelPin();
            }
            last = active;
          });
        } catch {
          return () => {};
        }
        return () => {
          try {
            off?.();
          } catch {
            /* ignore */
          }
        };
      }

      function openSessionInMain(sessionId) {
        if (!sessionId) return false;
        try {
          const workspace = getService('uiWorkspace');
          if (workspace && typeof workspace.openSession === 'function') {
            workspace.openSession(sessionId);
            // 主面板此刻可能还是插件的「对话与任务板」；切回默认会话面板，
            // 这样点任务卡就能直接看到执行会话（工具过程、审批、提问都在这里）。
            try {
              getService('layout')?.selectPanel?.(null);
            } catch {
              /* ignore */
            }
            return true;
          }
        } catch (error) {
          console.warn('[devassistant] 打开会话失败', error);
        }
        console.warn('[devassistant] 无法打开会话：缺少 uiWorkspace.openSession 能力');
        return false;
      }

      /** 0.2.9：在小助主面板右侧展示某个会话；不切主面板、不切 uiWorkspace 当前会话。 */
      function openSessionInSide(sessionId, meta = {}) {
        if (!sessionId) return false;
        const id = String(sessionId);
        store.set({
          sideSession: {
            sessionId: id,
            title: String(meta.title || id),
            status: String(meta.status || ''),
            kind: meta.kind === 'leader' ? 'leader' : 'worker',
            taskId: meta.taskId ? String(meta.taskId) : null,
          },
        });
        return true;
      }

      /** 用户明确点击任务卡 / 会话框 / 胶囊时的统一入口：主面板活跃 → 右侧；原生会话里 → 右栏工作台。 */
      function openTaskSession(task) {
        if (!task?.workerSessionId) return false;
        const meta = {
          title: task.title || task.workerSessionId,
          status: task.status || '',
          taskId: task.id || null,
          kind: 'worker',
        };
        if (panelIsActive()) return openSessionInSide(task.workerSessionId, meta);
        openTaskInRightbar(task);
        return true;
      }

      function openLeaderSessionInSide() {
        const leader = store.get().snapshot?.leader;
        if (!leader?.sessionId) return false;
        return openSessionInSide(leader.sessionId, {
          title: assistantName(),
          status: leader.running ? 'running' : '',
          kind: 'leader',
        });
      }

      function closeSideSession() {
        store.set({ sideSession: null });
      }

      /** 在右侧栏打开我们的「小助的工作台」标签（或聚焦已有标签）。 */
      function openRightbarTab() {
        try {
          const rightbar = getService('sidebarRight');
          const layout = getService('layout');
          if (rightbar && typeof rightbar.openTab === 'function') {
            try {
              rightbar.openTab(TAB_KIND, {});
              try {
                layout?.openRightbar?.(true, false);
              } catch {
                /* ignore */
              }
              return true;
            } catch (error) {
              console.warn('[devassistant] 打开右栏标签失败', error);
            }
          }
          if (layout && typeof layout.openRightbar === 'function') {
            layout.openRightbar(true, false);
            return true;
          }
        } catch (error) {
          console.warn('[devassistant] 打开右栏失败', error);
        }
        return false;
      }

      function focusSession() {
        try {
          const layout = getService('layout');
          if (layout && typeof layout.selectPanel === 'function') {
            layout.selectPanel('conversation');
            return true;
          }
        } catch {
          /* ignore */
        }
        return false;
      }

      /**
       * 进入某个范围（全局/项目）的小助面板。
       * 主面板由插件自己绘制（对话 + 任务板），不跳到 leader 的原生会话页；
       * leader 本身仍是 DSH 会话，执行会话也仍是普通 DSH 会话。
       */
      async function enterScope(scope) {
        if (scope) setScope(scope);
        void panelData.load();
        const layout = getService('layout');
        if (layout && typeof layout.selectPanel === 'function') {
          try {
            layout.selectPanel('devassistant');
          } catch (error) {
            console.warn('[devassistant] 打开小助面板失败', error);
          }
        }
      }

      function setMini(patch) {
        store.set((state) => ({ mini: { ...state.mini, ...patch } }));
      }

      function openMini() {
        setMini({ open: true, error: '' });
      }

      function closeMini() {
        setMini({ open: false });
      }

      async function sendMessage(text, scope) {
        const trimmed = String(text ?? '').trim();
        if (!trimmed) return false;
        try {
          await api('/send', { scope: scope ?? store.get().scope, text: trimmed });
          try {
            runtimeTasks.touchRefresh();
          } catch {
            /* ignore */
          }
          return true;
        } catch (error) {
          throw error;
        }
      }
      const runtimeTasks = { touchRefresh: () => { void panelData.load(); } };

      /** 右栏当前任务 = 右栏自己渲染另一个会话的内容，而不是切中间主会话。 */
      function openTaskInRightbar(task) {
        if (!task?.workerSessionId) return;
        store.set({
          activeTask: {
            id: task.id,
            sessionId: task.workerSessionId,
            title: task.title || task.workerSessionId,
          },
        });
        openRightbarTab();
      }

      function closeTaskInRightbar() {
        store.set({ activeTask: null });
      }

      /* ------------------------------ 文档级事件 ------------------------------ */

      let captureDisposer = null;

      function interceptEnabled() {
        const settings = store.get().snapshot?.settings;
        return settings ? settings.interceptWorkspaceClicks !== false : true;
      }

      function onDocumentClick(event) {
        try {
          const target = event.target;
          if (!target || typeof target.closest !== 'function') return;

          // 侧边栏入口（图标或整行）
          const entryButton = target.closest('button');
          if (target.closest('[data-devassistant-entry]') || (entryButton && entryButton.querySelector('[data-devassistant-entry]'))) {
            // 全局入口被隐藏时侧栏那一行已不可见；即便有残留节点也不进入全局范围。
            if (rangesFromStore().globalEnabled === false) return;
            // 由我们直接打开全局 leader 会话；吃掉宿主的面板切换，避免先闪一下主面板再跳回会话。
            event.preventDefault?.();
            event.stopPropagation?.();
            void enterScope(SCOPE_GLOBAL);
            return;
          }

          // 原生 leader 会话里的任务胶囊：直接打开对应执行会话
          const capsule = target.closest('[data-devassistant-capsule]');
          if (capsule) {
            const taskId = capsule.getAttribute('data-devassistant-capsule');
            const snap = store.get().snapshot;
            const task = (snap?.tasks ?? []).find((item) => item.id === taskId);
            if (task) {
              // 0.2.9：胶囊不再跳走主面板；在小助面板里打开右侧会话，在原生
              // leader 会话里打开右栏工作台的任务会话。
              openTaskSession(task);
              return;
            }
          }

          if (!interceptEnabled()) return;

          // 0.2.10（严格版）：leader 会话行默认被 CSS 隐藏，这里**不再**把它重定向成
          //小助入口 —— 除了侧栏插件入口和项目文件夹行，不保留第二条/第三条进入
          //小助的路径。若未来宿主 DOM/CSS 变化让 leader 行露出来，它只会走 DSH
          // 自己的会话点击逻辑（这时应视为我们的隐藏规则需要修复，而不是新入口）。
          // 项目文件夹行
          const row = target.closest('[data-row-key^="workspace:"]');
          if (!row) return;
          const interactive = target.closest('button, [role="button"], a, input, textarea, select, [data-devassistant-ignore]');
          if (interactive && interactive !== row && row.contains(interactive)) return;

          const key = String(row.getAttribute('data-row-key') ?? '').slice('workspace:'.length);
          const marked = row.querySelector('[data-workspace-id]');
          const markedId = marked ? String(marked.getAttribute('data-workspace-id') ?? '') : '';
          const data = badgeStore.get();
          const workspaces = [...(data.workspaces ?? []), ...(store.get().snapshot?.workspaces ?? [])];
          const workspace = workspaces.find((item) => item.id === key || (markedId && item.id === markedId));
          if (!workspace) return;
          // 不阻止宿主展开/收起文件夹：会话列表仍然可用，我们只额外打开该项目的 leader。
          const globalId = data.globalWorkspaceId ?? store.get().snapshot?.globalWorkspaceId;
          const ranges = rangesFromStore();
          if (globalId && workspace.id === globalId) {
            // 全局入口被隐藏时，点全局工作区文件夹不再跳小助（保留原生展开/收起）
            if (ranges.globalEnabled === false) return;
            void enterScope(SCOPE_GLOBAL);
          } else {
            // 0.2.5：项目专用入口被隐藏时，点项目文件夹保持纯原生展开/收起
            if (ranges.projectEnabled === false) return;
            void enterScope({ kind: 'project', workspaceId: workspace.id, title: workspace.title });
          }
        } catch (error) {
          console.warn('[devassistant] 文件夹点击增强失效', error);
        }
      }

      function onDocumentKeydown(event) {
        try {
          const space = event.code === 'Space' || event.key === ' ';
          const altSpace = event.altKey && space;
          // Windows 的窗口系统菜单会截获 Alt+Space；再提供一个不会与系统冲突的组合键。
          const ctrlAltSpace = event.ctrlKey && event.altKey && space;
          if (altSpace || ctrlAltSpace) {
            if (event.metaKey || event.shiftKey) return;
            const active = document.activeElement;
            if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable)) return;
            event.preventDefault();
            event.stopPropagation();
            if (store.get().mini.open) closeMini();
            else openMini();
            return;
          }
          // 0.2.5：全局入口被隐藏后，用 Ctrl+Shift+Alt+G 回到「设置 →小助」重新开启。
          // Windows 下 Alt/Shift 有输入法切换风险，但仍然可用；也可以从 DSH 设置里点开小助 section。
          const reopen = event.ctrlKey && event.shiftKey && event.altKey && (event.key === 'g' || event.key === 'G');
          if (reopen) {
            event.preventDefault();
            event.stopPropagation();
            openSettingsSection();
          }
        } catch {
          /* ignore */
        }
      }

      function installDocumentCapture() {
        if (typeof document === 'undefined') return () => {};
        document.addEventListener('click', onDocumentClick, true);
        document.addEventListener('keydown', onDocumentKeydown, true);
        return () => {
          document.removeEventListener('click', onDocumentClick, true);
          document.removeEventListener('keydown', onDocumentKeydown, true);
        };
      }

      /* ------------------------------ 样式 ------------------------------ */

      const STYLE_TEXT = `
/* DSH 的 --dsw-* token 声明在 body 上（ui-theme 的样式表 + ui-layout 给 body 写内联变量），
   所以 --devassistant-* 必须在 body 这一层解析 var()；写在 :root 会拿不到 body 上的 token 而只落到回退色。 */
body {
  --devassistant-radius: 16px;
  /* 机器人标记是项目自绘图形，两种主题都用同一块深色底，不随主题翻转 */
  --devassistant-mark-bg: #1e293b;

  /* token 缺失时的回退色（浅色）。正常情况下所有颜色都走下方的 --dsw-* token。 */
  --devassistant-fb-bg: #ffffff;
  --devassistant-fb-card: #ffffff;
  --devassistant-fb-card-2: #f5f6f7;
  --devassistant-fb-border: rgba(15,17,21,.06);
  --devassistant-fb-border-strong: rgba(15,17,21,.12);
  --devassistant-fb-label: #0f1115;
  --devassistant-fb-label-2: #61666b;
  --devassistant-fb-label-3: #81858c;
  --devassistant-fb-accent: #4176e6;
  --devassistant-fb-success: #22c55e;
  --devassistant-fb-warn: #b45309;
  --devassistant-fb-error: #ec1313;
  --devassistant-fb-hover: rgba(38,49,72,.06);
  --devassistant-fb-primary-bg: #0f1115;
  --devassistant-fb-primary-fg: #ffffff;
  --devassistant-fb-primary-hover: #43454a;
  --devassistant-fb-mask: rgba(0,0,0,.24);
  --devassistant-fb-switch-thumb: #ffffff;
  --devassistant-fb-success-bg: #e6faed;
  --devassistant-fb-warn-bg: #fef5e7;
  --devassistant-fb-business-bg: #e4edfd;
  --devassistant-fb-sidebar-bg: #f9fafb;

  --devassistant-bg: var(--dsw-alias-bg-base, var(--devassistant-fb-bg));
  --devassistant-card: var(--dsw-alias-bg-layer-1, var(--devassistant-fb-card));
  --devassistant-card-2: var(--dsw-alias-bg-layer-2, var(--devassistant-fb-card-2));
  --devassistant-border: var(--dsw-alias-border-l1, var(--devassistant-fb-border));
  --devassistant-border-strong: var(--dsw-alias-border-l2, var(--devassistant-fb-border-strong));
  --devassistant-label: var(--dsw-alias-label-primary, var(--devassistant-fb-label));
  --devassistant-label-2: var(--dsw-alias-label-secondary, var(--devassistant-fb-label-2));
  --devassistant-label-3: var(--dsw-alias-label-tertiary, var(--devassistant-fb-label-3));
  --devassistant-accent: var(--dsw-alias-state-business-primary, var(--devassistant-fb-accent));
  --devassistant-brand: var(--devassistant-accent);
  --devassistant-success: var(--dsw-alias-state-success-primary, var(--devassistant-fb-success));
  --devassistant-warn: var(--dsw-alias-state-warn-label, var(--devassistant-fb-warn));
  --devassistant-error: var(--dsw-alias-state-error-primary, var(--devassistant-fb-error));
  --devassistant-hover: var(--dsw-alias-interactive-bg-hover, var(--devassistant-fb-hover));
  --devassistant-primary-bg: var(--dsw-alias-button-primary-fill, var(--devassistant-fb-primary-bg));
  --devassistant-primary-hover: var(--dsw-alias-button-primary-hover, var(--devassistant-fb-primary-hover));
  --devassistant-primary-fg: var(--dsw-alias-label-primary-foreground, var(--devassistant-fb-primary-fg));
  --devassistant-mask: var(--dsw-alias-bg-mask-1, var(--devassistant-fb-mask));
  --devassistant-switch-thumb: var(--dsw-alias-switch-thumb, var(--devassistant-fb-switch-thumb));
  --devassistant-success-bg: var(--dsw-alias-state-success-tertiary, var(--devassistant-fb-success-bg));
  --devassistant-warn-bg: var(--dsw-alias-state-warn-tertiary, var(--devassistant-fb-warn-bg));
  --devassistant-error-bg: color-mix(in srgb, var(--devassistant-error) 14%, transparent);
  --devassistant-business-bg: var(--dsw-alias-state-business-tertiary, var(--devassistant-fb-business-bg));
  --devassistant-sidebar-bg: var(--dsw-specific-sidebar-fill, var(--devassistant-fb-sidebar-bg));
  --devassistant-input-bg: var(--dsw-specific-input-major, var(--devassistant-card));
  --devassistant-shadow: var(--dsw-elevation-panel, 0 2px 8px rgba(0,0,0,.12));
  --devassistant-shadow-prominent: var(--dsw-elevation-prominent, 0 24px 60px rgba(0,0,0,.28));
}

/* 只有 DSH token 不可用时才会用到这些回退色；由 installThemeWatcher() 实时更新，
   body[data-ds-dark-theme] 让回退色本身也能在脚本未就绪时直接跟随 DSH。 */
html[data-devassistant-theme="dark"] body,
body[data-ds-dark-theme] {
  --devassistant-fb-bg: #151517;
  --devassistant-fb-card: #232324;
  --devassistant-fb-card-2: #2c2c2e;
  --devassistant-fb-border: rgba(255,255,255,.06);
  --devassistant-fb-border-strong: rgba(255,255,255,.12);
  --devassistant-fb-label: #f1f3f5;
  --devassistant-fb-label-2: #cfd3d6;
  --devassistant-fb-label-3: #adb2b8;
  --devassistant-fb-accent: #7aaaff;
  --devassistant-fb-success: #22c55e;
  --devassistant-fb-warn: #dd8629;
  --devassistant-fb-error: #f25a5a;
  --devassistant-fb-hover: rgba(255,255,255,.08);
  --devassistant-fb-primary-bg: #f1f3f5;
  --devassistant-fb-primary-fg: #0f1115;
  --devassistant-fb-primary-hover: #ebeef2;
  --devassistant-fb-mask: rgba(0,0,0,.5);
  --devassistant-fb-switch-thumb: #adb2b8;
  --devassistant-fb-success-bg: #233c2c;
  --devassistant-fb-warn-bg: #27241f;
  --devassistant-fb-business-bg: #34415b;
  --devassistant-fb-sidebar-bg: #1b1b1c;
}

.devassistant-root { color: var(--devassistant-label); }

/* 0.2.5：全局入口隐藏（设置 →小助 → 显示全局入口 = 关）。侧栏那一条藏起来，
   入口仍可在「设置 →小助」里重新打开（Ctrl+Shift+Alt+G 直达该设置节）。 */
html[data-devassistant-global-hidden] [data-slot="sidebar.panellist"] button:has([data-devassistant-entry]),
html[data-devassistant-global-hidden] button:has([data-devassistant-entry]) { display: none !important; }
/* 0.2.10：全局 home 工作区行、全局/项目的小助 leader 会话行默认始终隐藏。
   每个项目只留项目文件夹作为入口；全局只留侧栏「小助」入口。仅 CSS，不删数据。
   会话搜索里按标题识别出的 leader 结果行也隐藏（见 markLeaderSearchRows）。 */
[data-devassistant-global-workspace] { display: none !important; }
[data-devassistant-leader-session] { display: none !important; }
[data-devassistant-leader-search] { display: none !important; }

.devassistant-entry-icon { position: relative; display:inline-flex; align-items:center; justify-content:center; }
.devassistant-entry-icon.is-active { color: var(--devassistant-accent); }
.devassistant-dot { position:absolute; top:-2px; right:-3px; width:7px; height:7px; border-radius:50%; background: var(--devassistant-error); box-shadow:0 0 0 2px var(--devassistant-sidebar-bg); }

/* 浮动工牌 (中间会话顶部) */
.devassistant-badge-seat { position: sticky; top: 0; z-index: 6; display:flex; justify-content:center; pointer-events:none; padding: 8px 12px 4px; }
.devassistant-badge {
  pointer-events:auto; display:flex; align-items:center; gap:10px;
  padding:6px 14px 6px 8px; border-radius:999px;
  background: color-mix(in srgb, var(--devassistant-card) 88%, transparent);
  border:1px solid var(--devassistant-border);
  box-shadow: var(--devassistant-shadow);
  backdrop-filter: blur(8px);
  cursor:pointer; user-select:none;
  max-width: 320px;
}
.devassistant-badge:hover { border-color: var(--devassistant-border-strong); }
.devassistant-badge-bot { width:28px; height:28px; border-radius:8px; background: var(--devassistant-mark-bg); display:flex; align-items:center; justify-content:center; flex:none; }
.devassistant-badge-text { display:flex; flex-direction:column; min-width:0; line-height:1.15; }
.devassistant-badge-name { font-size:12.5px; font-weight:600; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:220px; }
.devassistant-badge-sub { font-size:10.5px; color: var(--devassistant-label-2); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:220px; display:flex; align-items:center; gap:4px; }
.devassistant-online { width:6px; height:6px; border-radius:50%; background: var(--devassistant-success); display:inline-block; flex:none; }

/* 对话里的任务胶囊 */
.devassistant-capsules { display:flex; flex-direction:column; align-items:flex-start; gap:6px; margin: 2px 0 6px 8px; }
.devassistant-capsule {
  display:inline-flex; align-items:center; gap:6px; padding:5px 10px 5px 8px;
  border-radius:999px; border:1px solid var(--devassistant-border); background: var(--devassistant-card-2);
  font-size:12px; color: var(--devassistant-label); cursor:pointer; max-width: 320px;
  box-shadow: var(--dsw-elevation-soft, 0 1px 1px rgba(0,0,0,.03));
  transition: border-color .12s ease, background .12s ease;
}
.devassistant-capsule:hover { border-color: var(--devassistant-border-strong); background: var(--devassistant-hover); }
.devassistant-capsule-title { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:240px; }
.devassistant-spinner { width:10px; height:10px; border-radius:50%; border:1.5px solid color-mix(in srgb, currentColor 25%, transparent); border-top-color: var(--devassistant-label-2); animation: devassistant-spin .9s linear infinite; flex:none; }
@keyframes devassistant-spin { to { transform: rotate(360deg); } }
.devassistant-capsule-dot { width:7px; height:7px; border-radius:50%; flex:none; background: var(--devassistant-label-2); }
.devassistant-capsule-dot.is-running { background: var(--devassistant-accent); }
.devassistant-capsule-dot.is-done { background: var(--devassistant-success); }
.devassistant-capsule-dot.is-failed { background: var(--devassistant-error); }
.devassistant-capsule-dot.is-needs { background: var(--devassistant-warn); }

/* 右栏工作台（背景/文字/边框全部来自 DSH token，随主题实时切换） */
.devassistant-wb { display:flex; flex-direction:column; height:100%; min-height:0; overflow-y:auto; padding: 14px 16px 20px; gap:16px; box-sizing:border-box; font-size:13px; background: var(--devassistant-bg); color: var(--devassistant-label); }
.devassistant-wb-head { display:flex; align-items:center; justify-content:space-between; gap:8px; }
.devassistant-wb-tab { display:inline-flex; align-items:center; gap:6px; font-size:12px; padding:4px 10px; border-radius:8px; border:1px solid var(--devassistant-border); background: var(--devassistant-card); color: var(--devassistant-label); }
.devassistant-wb-tab.is-active { border-color: var(--devassistant-border-strong); font-weight:600; }
.devassistant-idcard { border-radius: 18px; padding: 18px 16px 14px; background: linear-gradient(180deg, color-mix(in srgb, var(--devassistant-brand) 6%, var(--devassistant-card)), var(--devassistant-card) 60%); border:1px solid var(--devassistant-border); display:flex; flex-direction:column; align-items:center; gap:8px; position:relative; }
.devassistant-idcard-hang { position:absolute; top:-10px; left:50%; width:2px; height:14px; background: var(--devassistant-border-strong); }
.devassistant-idcard-avatar { width:56px; height:56px; border-radius:14px; background: var(--devassistant-mark-bg); display:flex; align-items:center; justify-content:center; box-shadow: var(--devassistant-shadow); }
.devassistant-idcard-name { display:flex; align-items:center; gap:6px; font-size:16px; font-weight:700; }
.devassistant-idcard-sub { font-size:11px; color: var(--devassistant-label-2); }
.devassistant-idcard-im { font-size:11px; color: var(--devassistant-label-2); margin-top:2px; text-align:center; line-height:1.6; }
.devassistant-section-title { font-size:12px; font-weight:600; color: var(--devassistant-label); margin-top: 2px; letter-spacing:.2px; }
.devassistant-tasklist { display:flex; flex-direction:column; gap:2px; }
.devassistant-taskrow { display:flex; align-items:center; gap:8px; padding:8px 8px; border-radius:10px; cursor:pointer; border:none; background:transparent; color:inherit; text-align:left; width:100%; font:inherit; font-size:13px; }
.devassistant-taskrow:hover { background: var(--devassistant-hover); }
.devassistant-taskrow-title { flex:1; min-width:0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.devassistant-taskrow-state { flex:none; display:flex; align-items:center; gap:4px; font-size:11px; color: var(--devassistant-label-2); }
.devassistant-dot { width:8px; height:8px; border-radius:50%; flex:none; }
.devassistant-dot.is-idle { background: color-mix(in srgb, var(--devassistant-label-2) 45%, transparent); }
.devassistant-section-card { border:1px solid var(--devassistant-border); border-radius:14px; padding:14px; background: var(--devassistant-card); }
.devassistant-empty { padding: 22px 12px; text-align:center; color: var(--devassistant-label-2); font-size:12.5px; line-height:1.7; display:flex; flex-direction:column; align-items:center; gap:8px; }
.devassistant-empty-icon { width:20px; height:20px; opacity:.5; }
.devassistant-product { display:flex; align-items:center; gap:8px; padding:6px 4px; font-size:12.5px; color: var(--devassistant-label); word-break:break-all; }
.devassistant-product-icon { color: var(--devassistant-brand); flex:none; display:inline-flex; }
.devassistant-project-line { display:flex; align-items:center; gap:8px; font-size:13px; font-weight:600; }
.devassistant-project-path { font-size:11px; color: var(--devassistant-label-2); word-break:break-all; margin: 2px 0 6px 26px; }
.devassistant-openbar { flex:none; margin: 8px 14px 10px; padding: 10px 14px; border-radius: 12px; background: var(--devassistant-primary-bg); color: var(--devassistant-primary-fg); border:none; cursor:pointer; font-size:13px; display:flex; align-items:center; justify-content:center; gap:6px; width: calc(100% - 28px); }
.devassistant-openbar:hover { background: var(--devassistant-primary-hover); }
.devassistant-tasktab { display:flex; flex-direction:column; min-height:0; flex:1; }
.devassistant-tasktab-back { border:none; background:transparent; color:var(--devassistant-label-2); cursor:pointer; font-size:12px; padding:6px 10px; text-align:left; display:flex; align-items:center; gap:4px; }
.devassistant-tasktab-scroll { overflow-y:auto; padding: 8px 14px 16px; display:flex; flex-direction:column; gap:10px; flex:0 1 auto; max-height:42%; min-height:0; }
.devassistant-tasktab-chat { flex:1 1 auto; min-height:160px; min-width:0; display:flex; flex-direction:column; border-top:1px solid var(--devassistant-border); }
.devassistant-tasktab-title { font-size:13px; font-weight:600; padding: 2px 0; }
.devassistant-tasktab-summary { font-size:12.5px; line-height:1.6; white-space:pre-wrap; word-break:break-word; }
.devassistant-tasktab-meta { font-size:11px; color: var(--devassistant-label-2); }
.devassistant-card-actions { display:flex; gap:6px; flex-wrap:wrap; margin-top: 4px; }
.devassistant-btn { font:inherit; font-size:12px; line-height:1.2; padding:5px 10px; border-radius:8px; cursor:pointer; border:1px solid var(--devassistant-border-strong); background:transparent; color:var(--devassistant-label); }
.devassistant-btn:hover { background: var(--devassistant-hover); }
.devassistant-btn:disabled { opacity:.5; cursor:default; }
.devassistant-btn-primary { background: var(--devassistant-primary-bg); border-color: transparent; color: var(--devassistant-primary-fg); }
.devassistant-btn-primary:hover { background: var(--devassistant-primary-hover); }

/* 设置 */
.devassistant-settings { display:flex; flex-direction:column; gap:16px; padding:14px 16px; max-width:560px; border-radius:12px; background: var(--devassistant-bg); color: var(--devassistant-label); }
.devassistant-field { display:flex; flex-direction:column; gap:6px; }
.devassistant-field-group { gap:10px; padding:12px 12px; border:1px solid var(--devassistant-border); border-radius:12px; background: var(--devassistant-card); }
.devassistant-label { font-size:13px; font-weight:600; }
.devassistant-desc { font-size:12px; opacity:.62; line-height:1.5; }
.devassistant-select { font:inherit; font-size:13px; padding:7px 9px; border-radius:8px; border:1px solid var(--devassistant-border-strong); background: var(--devassistant-card); color:inherit; }
.devassistant-input { font:inherit; font-size:13px; padding:7px 9px; border-radius:8px; border:1px solid var(--devassistant-border-strong); background: var(--devassistant-card); color:inherit; }
.devassistant-switch { display:flex; align-items:center; gap:10px; cursor:pointer; border:none; background:transparent; padding:0; color:inherit; font:inherit; }
.devassistant-switch-track { width:34px; height:20px; border-radius:999px; background: color-mix(in srgb, currentColor 22%, transparent); position:relative; flex:none; transition: background .15s ease; }
.devassistant-switch-thumb { position:absolute; top:3px; left:3px; width:14px; height:14px; border-radius:50%; background: var(--devassistant-switch-thumb); transition: transform .15s ease; box-shadow:0 1px 2px color-mix(in srgb, var(--devassistant-label) 25%, transparent); }
.devassistant-switch-on .devassistant-switch-track { background: var(--devassistant-accent); }
.devassistant-switch-on .devassistant-switch-thumb { transform: translateX(14px); }
.devassistant-settings-actions { display:flex; align-items:center; gap:10px; }
.devassistant-feedback { font-size:12px; opacity:.7; }
.devassistant-error-text { color: var(--devassistant-error); }

/* 小窗 (Alt+Space) */
.devassistant-mini-backdrop { position: fixed; inset: 0; z-index: 2147483000; background: var(--devassistant-mask); display:flex; align-items:flex-start; justify-content:center; padding-top: 14vh; }
.devassistant-mini { width: min(640px, calc(100vw - 32px)); max-height: 70vh; display:flex; flex-direction:column; border-radius: 18px; background: var(--devassistant-card); color: var(--devassistant-label); border:1px solid var(--devassistant-border-strong); box-shadow: var(--devassistant-shadow-prominent); overflow:hidden; }
.devassistant-mini-head { display:flex; align-items:center; gap:8px; padding: 10px 14px; border-bottom:1px solid var(--devassistant-border); }
.devassistant-mini-title { font-size:13px; font-weight:600; flex:1; }
.devassistant-mini-close { border:none; background:transparent; cursor:pointer; color: var(--devassistant-label-2); font-size:16px; padding: 2px 6px; border-radius:6px; }
.devassistant-mini-scroll { overflow-y:auto; padding: 12px 14px; display:flex; flex-direction:column; gap:8px; min-height: 120px; max-height: 44vh; }
.devassistant-mini-msg { max-width: 88%; font-size:13px; line-height:1.55; white-space:pre-wrap; word-break:break-word; padding:8px 11px; border-radius:12px; }
.devassistant-mini-user { align-self:flex-end; background: color-mix(in srgb, var(--devassistant-brand) 14%, transparent); }
.devassistant-mini-assistant { align-self:flex-start; background: color-mix(in srgb, var(--devassistant-brand) 5%, var(--devassistant-card)); }
.devassistant-mini-composer { display:flex; gap:8px; padding: 10px 12px; border-top:1px solid var(--devassistant-border); align-items:flex-end; }
.devassistant-mini-input { flex:1; resize:none; min-height:40px; max-height:120px; font:inherit; font-size:13px; line-height:1.5; padding:9px 11px; border-radius:10px; border:1px solid var(--devassistant-border-strong); background: var(--devassistant-input-bg); color:inherit; outline:none; box-sizing:border-box; }
/* 插件自绘的“对话与任务板”主面板 */
.devassistant-panel { display:flex; flex-direction:column; min-height:0; height:100%; width:100%; box-sizing:border-box; background: var(--devassistant-bg); color: var(--devassistant-label); }
.devassistant-header { display:flex; align-items:center; gap:10px; padding:10px 14px; border-bottom:1px solid var(--devassistant-border); flex:none; }
.devassistant-title { font-size:15px; font-weight:600; letter-spacing:.2px; }
/* 0.2.5：范围标签（全局助理 / 项目助理），与「全局 / 项目名」的 scope 胶囊区分开 */
.devassistant-range {
  display:inline-flex; align-items:center; gap:4px;
  font-size:11.5px; font-weight:600; line-height:1;
  padding:4px 8px; border-radius:999px; white-space:nowrap;
  border:1px solid var(--devassistant-border-strong);
  color: var(--devassistant-label);
  background: var(--devassistant-card);
}
.devassistant-range.is-global { background: var(--devassistant-business-bg); border-color: color-mix(in srgb, var(--devassistant-accent) 30%, transparent); }
.devassistant-range.is-project { background: var(--devassistant-card-2); }
.devassistant-scope { font-size:12px; padding:2px 8px; border-radius:999px; background: color-mix(in srgb, currentColor 9%, transparent); color: var(--devassistant-label-2); max-width:180px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.devassistant-banner-info { border-color: color-mix(in srgb, var(--devassistant-accent) 40%, transparent); background: color-mix(in srgb, var(--devassistant-accent) 8%, transparent); color: var(--devassistant-label); }
.devassistant-btn-inline { margin-left: 6px; padding: 2px 8px; font-size: 12px; }
.devassistant-spacer { flex:1; }
.devassistant-body { display:flex; min-height:0; flex:1; }
.devassistant-chat { flex:1 1 auto; min-width:0; min-height:0; display:flex; flex-direction:column; }
/* 原生对话（conversation.content 的 embedded occurrence）铺满左侧聊天区 */
.devassistant-chat-native { flex:1 1 auto; min-width:0; min-height:0; display:flex; flex-direction:column; background: var(--devassistant-bg); }
.devassistant-chat-native > [data-slot="devassistant.chat"],
.devassistant-chat-native > [data-slot="devassistant.side"],
.devassistant-chat-native > [data-slot="devassistant.workbench.chat"] { flex:1 1 auto; min-width:0; min-height:0; display:flex; flex-direction:column; }
.devassistant-chat-native [data-conversation-content] { color: var(--devassistant-label); }
.devassistant-chat-unavailable { padding:16px; font-size:12.5px; line-height:1.6; color: var(--devassistant-label-2); }
.devassistant-messages { flex:1 1 auto; overflow-y:auto; padding:16px; display:flex; flex-direction:column; gap:10px; }
.devassistant-msg { max-width:min(680px, 88%); font-size:13.5px; line-height:1.55; white-space:pre-wrap; word-break:break-word; padding:8px 11px; border-radius:10px; }
.devassistant-msg-user { align-self:flex-end; background: color-mix(in srgb, var(--devassistant-brand) 14%, transparent); }
.devassistant-msg-assistant { align-self:flex-start; background: color-mix(in srgb, currentColor 6%, transparent); }
.devassistant-msg-meta { font-size:11px; opacity:.55; margin-bottom:2px; }
.devassistant-msg a { color: var(--devassistant-accent); }
.devassistant-chat-empty { padding:26px 16px; font-size:13px; line-height:1.7; color: var(--devassistant-label-2); }
.devassistant-example { display:block; width:100%; text-align:left; margin-top:8px; font:inherit; font-size:12.5px; padding:7px 10px; border-radius:8px; cursor:pointer; border:1px dashed var(--devassistant-border-strong); background:transparent; color:inherit; }
.devassistant-example:hover { background: var(--devassistant-hover); }
.devassistant-typing { font-size:12px; opacity:.65; padding:0 16px 8px; }
.devassistant-banner { margin:10px 14px 0; font-size:12.5px; line-height:1.5; padding:8px 10px; border-radius:8px; border:1px solid color-mix(in srgb, var(--devassistant-error) 45%, transparent); background: color-mix(in srgb, var(--devassistant-error) 10%, transparent); }
.devassistant-composer { flex:none; border-top:1px solid var(--devassistant-border); padding:10px 14px 12px; display:flex; flex-direction:column; gap:6px; }
.devassistant-composer-row { display:flex; gap:8px; align-items:flex-end; }
.devassistant-input { flex:1; resize:none; min-height:44px; max-height:180px; font:inherit; font-size:13.5px; line-height:1.5; padding:10px 12px; border-radius:10px; border:1px solid var(--devassistant-border-strong); background: var(--devassistant-input-bg); color:inherit; outline:none; box-sizing:border-box; }
.devassistant-input:focus { border-color: var(--devassistant-accent); }
.devassistant-hint { font-size:11.5px; opacity:.6; min-height:14px; }
.devassistant-hint-error { color: var(--devassistant-error); opacity:1; }
.devassistant-tasks { flex:0 0 320px; min-width:0; min-height:0; border-left:1px solid var(--devassistant-border); display:flex; flex-direction:column; }
.devassistant-tasks-head { padding:10px 12px; font-size:12px; font-weight:600; letter-spacing:.4px; color:var(--devassistant-label-2); border-bottom:1px solid var(--devassistant-border); }
.devassistant-task-scroll { overflow-y:auto; padding:10px; display:flex; flex-direction:column; gap:8px; min-height:0; }
/* 0.2.9：主面板右侧会话视图（主对话 / 任务板旁；不切走主面板） */
.devassistant-body.has-side .devassistant-tasks { flex: 0 1 250px; min-width: 190px; }
.devassistant-body.has-side .devassistant-chat { min-width: 260px; }
.devassistant-side { flex: 0 1 520px; min-width: 330px; max-width: 620px; min-height:0; display:flex; flex-direction:column; border-left:1px solid var(--devassistant-border); background: var(--devassistant-bg); }
.devassistant-side-head { flex:none; display:flex; align-items:center; gap:8px; padding:9px 10px; border-bottom:1px solid var(--devassistant-border); min-width:0; }
.devassistant-side-kicker { flex:none; font-size:10.5px; font-weight:600; letter-spacing:.3px; color: var(--devassistant-label-2); text-transform:uppercase; }
.devassistant-side-title { flex:1 1 auto; min-width:0; font-size:12.5px; font-weight:600; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.devassistant-side-close { flex:none; border:none; background:transparent; color: var(--devassistant-label-2); cursor:pointer; font-size:14px; line-height:1; padding:4px 6px; border-radius:6px; }
.devassistant-side-close:hover { background: var(--devassistant-hover); color: var(--devassistant-label); }
.devassistant-side-body { flex:1 1 auto; min-height:0; min-width:0; display:flex; flex-direction:column; }
.devassistant-group { font-size:11px; color:var(--devassistant-label-2); margin:6px 2px 2px; letter-spacing:.3px; }
.devassistant-card { border:1px solid var(--devassistant-border-strong); border-radius:12px; padding:9px 10px; display:flex; flex-direction:column; gap:6px; background: var(--devassistant-card); cursor:pointer; }
.devassistant-card:hover { border-color: var(--devassistant-accent); }
.devassistant-understanding { display:flex; flex-direction:column; gap:3px; padding:7px 9px; border-radius:10px; background: var(--devassistant-card-2); border:1px solid var(--devassistant-border); border-left:3px solid var(--devassistant-accent); }
.devassistant-understanding-label { font-size:10.5px; font-weight:600; letter-spacing:.2px; color: var(--devassistant-label-2); }
.devassistant-understanding-text { font-size:12px; line-height:1.55; color: var(--devassistant-label); white-space:pre-wrap; word-break:break-word; }
.devassistant-sessionbox { display:flex; align-items:center; gap:8px; width:100%; box-sizing:border-box; padding:8px 9px; border-radius:10px; border:1px solid var(--devassistant-border-strong); background: var(--devassistant-card); color: var(--devassistant-label); font:inherit; text-align:left; cursor:pointer; }
.devassistant-sessionbox:hover { border-color: var(--devassistant-accent); background: var(--devassistant-hover); }
.devassistant-sessionbox:disabled { opacity:.55; cursor:default; }
.devassistant-sessionbox-icon { flex:none; width:26px; height:26px; border-radius:8px; background: var(--devassistant-business-bg); display:flex; align-items:center; justify-content:center; font-size:13px; }
.devassistant-sessionbox-body { flex:1; min-width:0; display:flex; flex-direction:column; gap:1px; }
.devassistant-sessionbox-title { font-size:12.5px; font-weight:600; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.devassistant-sessionbox-meta { font-size:10.5px; color: var(--devassistant-label-2); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.devassistant-sessionbox-open { flex:none; color: var(--devassistant-label-2); font-size:13px; }
.devassistant-card-top { display:flex; align-items:flex-start; gap:8px; }
.devassistant-card-title { font-size:13px; font-weight:600; line-height:1.35; flex:1; word-break:break-word; }
.devassistant-chip { flex:none; font-size:10.5px; padding:2px 7px; border-radius:999px; border:1px solid transparent; white-space:nowrap; }
.devassistant-chip-running { color: var(--devassistant-label); background: var(--devassistant-business-bg); border-color: color-mix(in srgb, var(--devassistant-accent) 30%, transparent); }
.devassistant-chip-needs_input { color: var(--devassistant-label); background: var(--devassistant-warn-bg); border-color: color-mix(in srgb, var(--devassistant-warn) 35%, transparent); }
.devassistant-chip-done { color: var(--devassistant-label); background: var(--devassistant-success-bg); border-color: color-mix(in srgb, var(--devassistant-success) 30%, transparent); }
.devassistant-chip-failed { color: var(--devassistant-label); background: var(--devassistant-error-bg); border-color: color-mix(in srgb, var(--devassistant-error) 35%, transparent); }
.devassistant-chip-cancelled { color: var(--devassistant-label-2); opacity:.85; background: color-mix(in srgb, currentColor 8%, transparent); border-color: var(--devassistant-border); }
.devassistant-card-meta { font-size:11px; color:var(--devassistant-label-2); }
.devassistant-card-summary { font-size:12px; line-height:1.5; opacity:.85; display:-webkit-box; -webkit-line-clamp:4; -webkit-box-orient:vertical; overflow:hidden; }
.devassistant-files { font-size:11px; opacity:.7; display:flex; flex-direction:column; gap:2px; }
.devassistant-file { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; word-break:break-all; }
.devassistant-error { color: var(--devassistant-error); }
@media (max-width: 900px) {
  .devassistant-body { flex-direction:column; }
  .devassistant-tasks { flex:0 0 auto; max-height:38%; border-left:none; border-top:1px solid var(--devassistant-border); }
  .devassistant-messages { padding:12px; }
  /* 窄窗口：右侧会话仍留在主对话的右边；任务板让位给会话，关闭右侧后恢复。 */
  .devassistant-body.has-side { flex-direction:row; }
  .devassistant-body.has-side .devassistant-tasks { display:none; }
  .devassistant-body.has-side .devassistant-chat { min-width:0; }
  .devassistant-side { flex:1 1 auto; min-width:0; max-width:none; }
  .devassistant-body.has-side .devassistant-tasks + .devassistant-side { border-left:1px solid var(--devassistant-border); }
}
@media (max-width: 480px) {
  .devassistant-header { flex-wrap:wrap; gap:6px; }
  .devassistant-tasks { max-height:42%; }
}

/* 会话头部插槽里的工牌：不打乱原生标题栏的排布 */
[data-slot="conversation.session.header.utilities"] .devassistant-badge-seat { position: static; padding: 0; z-index: auto; }
[data-slot="conversation.session.header.utilities"] .devassistant-badge { padding: 3px 10px 3px 5px; gap: 7px; }
[data-slot="conversation.session.header.utilities"] .devassistant-badge-name { font-size: 12px; }
[data-slot="conversation.session.header.utilities"] .devassistant-badge-sub { max-width: 160px; font-size: 10px; }
.devassistant-landing { height: 100%; width: 100%; display: flex; align-items: center; justify-content: center; gap: 10px; font-size: 13px; color: var(--devassistant-label-2); }
@media (prefers-reduced-motion: reduce) { .devassistant-spinner { animation:none; } .devassistant-switch-thumb, .devassistant-switch-track, .devassistant-capsule { transition:none; } }
`;

      function injectStyles() {
        if (typeof document === 'undefined') return;
        // A plugin reload keeps the old <style> node alive; always refresh its text
        // so CSS edits take effect without needing a full window reload.
        let style = document.getElementById('devassistant-style');
        if (!style) {
          style = document.createElement('style');
          style.id = 'devassistant-style';
          document.head.appendChild(style);
        }
        style.textContent = STYLE_TEXT;
      }

      /* ------------------------------ 主题同步 ------------------------------ */

      /**
       * DSH 的主题由 ui-theme / ui-layout 落在 DOM 上：
       *  - body[data-ds-dark-theme] 存在 = 深色（当前实际生效的标记）
       *  - html[data-ds-theme-source] = light/dark/system（偏好来源）
       *  - html.style.colorScheme = light/dark（解析后的配色方案）
       *  - 未设置时退回 prefers-color-scheme
       * 颜色本身走 DSH 的 --dsw-* token 自动透传；这里只维护 html[data-devassistant-theme]
       * 给 token 缺失时的回退色，以及需要知道明暗的少量图标/描边。
       */
      function detectDsTheme() {
        if (typeof document === 'undefined') return 'light';
        try {
          if (document.body?.hasAttribute?.('data-ds-dark-theme')) return 'dark';
          const root = document.documentElement;
          const source = root?.getAttribute?.('data-ds-theme-source');
          if (source === 'dark') return 'dark';
          if (source === 'light') return 'light';
          const scheme = String(root?.style?.colorScheme ?? '').toLowerCase();
          if (scheme.includes('dark')) return 'dark';
          if (scheme.includes('light')) return 'light';
          if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
            if (window.matchMedia('(prefers-color-scheme: dark)').matches) return 'dark';
          }
        } catch {
          /* ignore and fall back to light */
        }
        return 'light';
      }

      function applyThemeAttribute() {
        if (typeof document === 'undefined') return;
        const theme = detectDsTheme();
        const root = document.documentElement;
        if (root && typeof root.setAttribute === 'function' && root.getAttribute?.('data-devassistant-theme') !== theme) {
          root.setAttribute('data-devassistant-theme', theme);
        }
      }

      /** 主题变化时实时更新回退色；token 驱动的部分由 CSS 自己即时生效。 */
      function installThemeWatcher() {
        if (typeof document === 'undefined') return () => {};
        applyThemeAttribute();
        let observer = null;
        let media = null;
        const onChange = () => applyThemeAttribute();
        try {
          if (typeof MutationObserver === 'function') {
            observer = new MutationObserver(onChange);
            if (document.documentElement) {
              observer.observe(document.documentElement, {
                attributes: true,
                attributeFilter: ['data-ds-theme-source', 'style', 'class', 'data-devassistant-theme'],
              });
            }
            if (document.body) {
              observer.observe(document.body, {
                attributes: true,
                attributeFilter: ['data-ds-dark-theme', 'class', 'style'],
              });
            }
          }
        } catch {
          observer = null;
        }
        try {
          if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
            media = window.matchMedia('(prefers-color-scheme: dark)');
            media.addEventListener?.('change', onChange);
          }
        } catch {
          media = null;
        }
        return () => {
          try {
            observer?.disconnect();
          } catch {
            /* ignore */
          }
          try {
            media?.removeEventListener?.('change', onChange);
          } catch {
            /* ignore */
          }
        };
      }

      /* ------------------------------ 图标与小组件 ------------------------------ */

      const BOT_COLORS = { body: '#1e293b', screen: '#60a5fa', eye: '#f8fafc', shade: '#0f172a' };

      /** 原创像素小机器人（工牌/入口/小窗共用）。 */
      function BotGlyph({ size = 28 }) {
        return h(
          'svg',
          { viewBox: '0 0 32 32', width: size, height: size, 'aria-hidden': 'true', style: { display: 'block' } },
          h('rect', { x: 4, y: 6, width: 24, height: 20, rx: 5, fill: BOT_COLORS.body }),
          h('rect', { x: 7, y: 10, width: 18, height: 9, rx: 2, fill: BOT_COLORS.screen }),
          h('rect', { x: 10, y: 12.5, width: 3, height: 4, rx: 0.6, fill: BOT_COLORS.eye }),
          h('rect', { x: 19, y: 12.5, width: 3, height: 4, rx: 0.6, fill: BOT_COLORS.eye }),
          h('rect', { x: 11, y: 21.5, width: 10, height: 2, rx: 1, fill: BOT_COLORS.shade }),
          h('rect', { x: 14, y: 2.5, width: 4, height: 3.5, rx: 1.4, fill: BOT_COLORS.body }),
          h('circle', { cx: 16, cy: 2.2, r: 1.3, fill: BOT_COLORS.screen }),
        );
      }

      const ICON_PATHS = [
        ['path', { d: 'M4.6 6.1c0-1.05.85-1.9 1.9-1.9h11c1.05 0 1.9.85 1.9 1.9v8.2c0 1.05-.85 1.9-1.9 1.9h-5.85L7.4 19.4v-3.2H6.5c-1.05 0-1.9-.85-1.9-1.9V6.1Z', stroke: 'currentColor', strokeWidth: 1.5, strokeLinejoin: 'round', fill: 'none' }],
        ['path', { d: 'M12 5.4l.95 2.35L15.3 8.7l-2.35.95L12 12l-.95-2.35L8.7 8.7l2.35-.95L12 5.4Z', fill: 'currentColor' }],
        ['circle', { cx: 8.4, cy: 13.4, r: 1, fill: 'currentColor' }],
        ['circle', { cx: 12, cy: 13.4, r: 1, fill: 'currentColor' }],
        ['circle', { cx: 15.6, cy: 13.4, r: 1, fill: 'currentColor' }],
      ];

      function Icon({ size = 20 }) {
        return h(
          'svg',
          { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', 'aria-hidden': 'true' },
          ICON_PATHS.map(([tag, props], index) => h(tag, { key: index, ...props })),
        );
      }

      function DevAssistantEntryIcon(props) {
        const badge = useStore(badgeStore);
        useEffect(() => {
          badgeData.start();
          return () => badgeData.stop();
        }, []);
        const size = props?.size ?? 20;
        return h(
          'span',
          {
            className: `devassistant-entry-icon${props?.active ? ' is-active' : ''}`,
            'data-devassistant-entry': '1',
            title: assistantName(),
          },
          h(Icon, { size }),
          badge.unread > 0 ? h('span', { className: 'devassistant-dot' }) : null,
        );
      }

      function assistantName() {
        return store.get().snapshot?.settings?.leaderName || '小助';
      }

      function formatTime(value) {
        if (!value) return '';
        try {
          const date = new Date(value);
          const now = new Date();
          return date.toDateString() === now.toDateString() ? date.toLocaleTimeString() : date.toLocaleDateString();
        } catch {
          return '';
        }
      }

      /* ------------------------------ 任务状态 ------------------------------ */

      const STATUS_LABEL = {
        running: tri('运行中', 'Running'),
        needs_input: tri('等你处理', 'Needs you'),
        done: tri('已完成', 'Done'),
        failed: tri('失败', 'Failed'),
        cancelled: tri('已停止', 'Stopped'),
      };

      function statusClass(status) {
        if (status === 'running') return 'is-running';
        if (status === 'needs_input') return 'is-needs';
        if (status === 'done') return 'is-done';
        if (status === 'failed') return 'is-failed';
        return 'is-idle';
      }

      /* ------------------------------ 浮动工牌 ------------------------------ */

      function BadgeSeat({ sessionId }) {
        const snap = useStore(store);
        const snapshot = snap.snapshot;
        useEffect(() => {
          if (!store.get().snapshot) void panelData.load();
          panelData.start();
          return () => panelData.stop();
        }, []);
        // 工牌只在小助自己的 leader 会话里出现，普通会话不受影响。
        if (!sessionId || !snapshot || snapshot.leader?.sessionId !== sessionId) return null;
        const leader = snapshot.leader ?? {};
        const scope = snapshot.scope ?? store.get().scope;
        const isProject = scope?.kind === 'project';
        const project = snapshot.project;
        const name = assistantName();
        const sub = isProject
          ? `${tri('项目专属', 'Project')} · ${project?.title || scope?.title || ''}`
          : tri('跟进你的所有任务', 'Follows all your tasks');
        const online = leader.sessionId && !leader.error;

        const click = () => {
          const active = store.get().activeTask;
          if (active) {
            closeTaskInRightbar();
            return;
          }
          openRightbarTab();
        };

        return h(
          'div',
          { className: 'devassistant-badge-seat', 'data-devassistant-badge-seat': '1' },
          h(
            'div',
            {
              className: 'devassistant-badge devassistant-root',
              'data-devassistant-badge': '1',
              role: 'button',
              tabIndex: 0,
              title: isProject ? tri('项目详情', 'Project details') : tri('小助的工作台', 'Workbench'),
              onClick: click,
              onKeyDown: (event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  click();
                }
              },
            },
            h('span', { className: 'devassistant-badge-bot' }, h(BotGlyph, { size: 20 })),
            h(
              'span',
              { className: 'devassistant-badge-text' },
              h('span', { className: 'devassistant-badge-name' }, name),
              h(
                'span',
                { className: 'devassistant-badge-sub' },
                h('span', { className: `devassistant-online${online ? '' : ' is-off'}` }),
                sub,
              ),
            ),
          ),
        );
      }

      /* ------------------------------ 对话里的任务胶囊 ------------------------------ */

      const CAPSULE_SELECTOR = '[data-devassistant-capsule]';
      let capsuleObserver = null;
      let capsuleUnsubscribe = null;
      let capsuleRaf = 0;
      let capsuleRenderKey = '';

      /**
       * 把任务胶囊排在对话流末尾（最新一条消息之后）。
       * 宿主的 turn 序号与会话事件 seq 不是同一套编号，所以不去逐条对齐「派活消息」，
       * 而是稳定地贴在最新的消息下面；任务状态变化时原地更新。
       */
      function layoutCapsules(host, tasks) {
        if (!host || typeof document === 'undefined') return;
        const scoped = document.querySelector(
          `[data-conversation-content][data-conversation-session="${CSS.escape(host.sessionId || '')}"]`,
        );
        if (!scoped) {
          capsuleRenderKey = '';
          return;
        }
        const existing = Array.from(scoped.querySelectorAll('[data-devassistant-capsules]'));
        if (!tasks.length) {
          for (const node of existing) node.remove();
          capsuleRenderKey = '';
          return;
        }
        const rows = Array.from(scoped.querySelectorAll('[data-chat-turn]'));
        const anchor = rows[rows.length - 1] ?? null;
        const signature = tasks.map((task) => `${task.id}:${task.status}:${task.title}`).join('|');
        const key = `${host.sessionId}|${rows.length}|${anchor ? 'row' : 'none'}|${signature}|${existing.length}`;
        if (key === capsuleRenderKey) return;
        capsuleRenderKey = key;

        // 清掉本会话里旧的胶囊盒（只保留即将复用的那一个）
        for (const node of Array.from(document.querySelectorAll('[data-devassistant-capsules]'))) {
          if (!scoped.contains(node)) node.remove();
        }
        if (!anchor) {
          for (const node of existing) node.remove();
          return;
        }
        let box = anchor.nextElementSibling;
        if (!box || !box.classList.contains('devassistant-capsules')) {
          box = document.createElement('div');
          box.className = 'devassistant-capsules devassistant-root';
          box.setAttribute('data-devassistant-capsules', '1');
          anchor.insertAdjacentElement('afterend', box);
        }
        for (const node of existing) if (node !== box) node.remove();
        box.innerHTML = '';
        for (const task of tasks) box.appendChild(makeCapsule(task));
      }

      function makeCapsule(task) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'devassistant-capsule';
        button.setAttribute('data-devassistant-capsule', task.id);
        const title = document.createElement('span');
        title.className = 'devassistant-capsule-title';
        title.textContent = task.title || task.id;
        button.appendChild(title);
        const state = document.createElement('span');
        state.className = `devassistant-capsule-dot ${statusClass(task.status)}`;
        button.appendChild(state);
        if (task.status === 'running') {
          const spinner = document.createElement('span');
          spinner.className = 'devassistant-spinner';
          button.appendChild(spinner);
        }
        button.title = STATUS_LABEL[task.status] || task.status;
        return button;
      }

      function startCapsules(sessionId) {
        stopCapsules();
        if (typeof document === 'undefined') return;
        const render = () => {
          const snap = store.get();
          const snapshot = snap.snapshot;
          if (!snapshot || snapshot.leader?.sessionId !== sessionId) return;
          const tasks = (snapshot.tasks ?? []).filter((task) => task.leaderSessionId === sessionId);
          layoutCapsules({ sessionId }, tasks);
        };
        render();
        capsuleObserver = new MutationObserver(() => {
          cancelAnimationFrame(capsuleRaf);
          capsuleRaf = requestAnimationFrame(render);
        });
        capsuleObserver.observe(document.body, { childList: true, subtree: true });
        capsuleUnsubscribe = store.subscribe(render);
        return render;
      }

      function stopCapsules() {
        if (capsuleObserver) capsuleObserver.disconnect();
        capsuleObserver = null;
        if (capsuleUnsubscribe) capsuleUnsubscribe();
        capsuleUnsubscribe = null;
        if (capsuleRaf) cancelAnimationFrame(capsuleRaf);
        capsuleRaf = 0;
        capsuleRenderKey = '';
        for (const node of Array.from(document.querySelectorAll('[data-devassistant-capsules]'))) node.remove();
      }

      /** 会话头部插槽：只对当前范围的 leader 会话渲染工牌 + 任务胶囊。 */
      function DevAssistantSessionExtras({ sessionId }) {
        const snap = useStore(store);
        const leaderId = snap.snapshot?.leader?.sessionId ?? null;
        const active = Boolean(sessionId) && leaderId === sessionId;
        useEffect(() => {
          if (!active) {
            stopCapsules();
            return undefined;
          }
          startCapsules(sessionId);
          return () => stopCapsules();
        }, [sessionId, active]);
        if (!active) return null;
        return h(BadgeSeat, { sessionId });
      }

      /* ------------------------------ 右栏工作台 ------------------------------ */

      /** 会话 id 的短显示，避免把完整 id 塞进卡片。 */
      function shortSessionId(sessionId) {
        const value = String(sessionId ?? '');
        if (!value) return '';
        return value.length > 12 ? `…${value.slice(-8)}` : value;
      }

      /**
       * 任务「理解」文本的来源优先级：
       * 1) Host 保存的 task.understanding（leader 在 task_create 里给的精简理解）；
       * 2) leader 对话里提到这条任务标题的那一句话（老任务没有字段时的兜底）；
       * 3) 任务标题。
       * 都来自真实数据，不在这里编造用户没说过的话。
       */
      function taskUnderstanding(task, conversation) {
        const explicit = String(task?.understanding ?? '').replace(/\s+/g, ' ').trim();
        if (explicit) return explicit;
        const title = String(task?.title ?? '').trim();
        const messages = Array.isArray(conversation) ? conversation : [];
        for (let index = messages.length - 1; index >= 0; index -= 1) {
          const message = messages[index];
          if (message?.role !== 'assistant' || !message.text) continue;
          const segments = String(message.text).split(/\r?\n|(?<=[。！？!?；;])/u);
          const hit = segments
            .map((part) => part.replace(/^[\s>*#\-–—•\d.、)）]+/u, '').trim())
            .find((part) => part && title && part.includes(title));
          if (hit) return hit.length > 260 ? `${hit.slice(0, 259)}…` : hit;
        }
        return title;
      }

      function TaskUnderstanding({ task, conversation }) {
        const text = taskUnderstanding(task, conversation);
        if (!text) return null;
        return h(
          'div',
          { className: 'devassistant-understanding', 'data-devassistant-understanding': task.id },
          h('span', { className: 'devassistant-understanding-label' }, tri('理解', 'Understanding')),
          h('span', { className: 'devassistant-understanding-text' }, text),
        );
      }

      /** 执行会话的「会话框」卡片；点击与任务卡一样直接打开 worker 会话。 */
      function TaskSessionBox({ task }) {
        const sessionId = String(task?.workerSessionId ?? '');
        const disabled = !sessionId;
        const meta = [
          tri('执行会话', 'Execution session'),
          STATUS_LABEL[task?.status] || task?.status || '',
          shortSessionId(sessionId),
        ]
          .filter(Boolean)
          .join(' · ');
        return h(
          'button',
          {
            type: 'button',
            className: `devassistant-sessionbox${disabled ? ' is-disabled' : ''}`,
            'data-devassistant-sessionbox': task?.id,
            disabled,
            title: disabled ? tri('执行会话尚未创建', 'Execution session was not created') : tri('打开执行会话', 'Open execution session'),
            onClick: (event) => {
              if (disabled) return;
              event?.stopPropagation?.();
              openTaskSession(task);
            },
          },
          h('span', { className: 'devassistant-sessionbox-icon', 'aria-hidden': 'true' }, '💬'),
          h(
            'span',
            { className: 'devassistant-sessionbox-body' },
            h('span', { className: 'devassistant-sessionbox-title' }, task?.title || sessionId || tri('执行会话', 'Execution session')),
            h('span', { className: 'devassistant-sessionbox-meta' }, meta),
          ),
          h('span', { className: 'devassistant-sessionbox-open', 'aria-hidden': 'true' }, '→'),
        );
      }

      function TaskRow({ task }) {
        return h(
          'button',
          {
            type: 'button',
            className: 'devassistant-taskrow',
            'data-devassistant-taskrow': task.id,
            onClick: () => openTaskSession(task),
            title: `${task.title} · ${STATUS_LABEL[task.status] || task.status}`,
          },
          h('span', { className: `devassistant-capsule-dot ${statusClass(task.status)}` }),
          h('span', { className: 'devassistant-taskrow-title' }, task.title),
          h(
            'span',
            { className: 'devassistant-taskrow-state' },
            task.status === 'running' ? h('span', { className: 'devassistant-spinner' }) : null,
            task.status === 'done' ? h('span', null, '✓') : null,
            task.status === 'failed' ? h('span', { className: 'devassistant-error-text' }, '!') : null,
          ),
        );
      }

      /**
       * 0.2.9：右栏工作台里的任务会话原生聊天。复用主面板同一套
       * sessions.retain + SessionProvider + conversation.content Factory；
       * 右栏标签本身是 session-scoped（当前是 leader 原生会话），所以这里再
       * 用 SessionProvider 绑定到执行会话（与 ui-subagent 的侧栏聊天同一模式）。
       */
      function RightbarTaskChat({ task, SessionProvider, renderSlot }) {
        const sessionId = String(task?.workerSessionId ?? '');
        const retained = useRetainedSession(sessionId || null, 'devassistant-rightbar');
        const nativeRenderable = Boolean(SessionProvider && typeof renderSlot === 'function');
        const openInMain = h(
          'button',
          { type: 'button', className: 'devassistant-btn devassistant-btn-inline', onClick: () => openSessionInMain(sessionId) },
          tri('在主会话区打开', 'Open in the main conversation'),
        );
        if (!sessionId) {
          return h(
            'div',
            { className: 'devassistant-chat-unavailable', 'data-devassistant-rightbar-chat-empty': '1' },
            tri('执行会话尚未创建。', 'The execution session was not created.'),
          );
        }
        if (!nativeRenderable || retained.unavailable) {
          return h(
            'div',
            { className: 'devassistant-chat-unavailable', 'data-devassistant-rightbar-chat-fallback': '1' },
            tri(
              '当前 DSH 版本缺少原生对话组件，无法在这里显示执行会话。',
              'This DSH build does not expose the native conversation component; the execution session cannot be shown here.',
            ),
            ' ',
            openInMain,
          );
        }
        if (retained.error) {
          return h(
            'div',
            { className: 'devassistant-chat-unavailable devassistant-error-text', 'data-devassistant-rightbar-chat-error': '1' },
            `${tri('执行会话加载失败', 'Failed to open the execution session')}: ${retained.error}`,
            ' ',
            openInMain,
          );
        }
        if (!retained.reference) {
          return h(
            'div',
            { className: 'devassistant-chat-unavailable', 'data-devassistant-rightbar-chat-loading': '1' },
            h('span', { className: 'devassistant-spinner' }),
            ` ${tri('正在打开执行会话…', 'Opening the execution session…')}`,
          );
        }
        return h(
          'div',
          { className: 'devassistant-chat-native', 'data-devassistant-rightbar-chat': '1', key: `devassistant-rightbar-native-${sessionId}` },
          h(SessionProvider, { session: retained.reference }, renderSlot('devassistant.workbench.chat', {})),
        );
      }

      /**
       * 右栏标签被折叠、或主面板不是会话（如小助面板活跃）时，右侧栏只是
       * 隐藏挂着；这时不要挂第二个同一会话的可编辑 root，也不要白 retain。
       * `useTabInfo().tab.visible` 来自 DSH 右栏；主区已打开同一会话时也跳过。
       */
      function RightbarTaskChatGate({ task, SessionProvider, renderSlot, useTabInfo, onScreenSessionId }) {
        const info = typeof useTabInfo === 'function' ? useTabInfo() : null;
        if (info && info.tab && info.tab.visible === false) {
          return h(
            'div',
            { className: 'devassistant-chat-unavailable', 'data-devassistant-rightbar-chat-hidden': '1' },
            tri('会话在右侧栏展开时显示。', 'The session is shown when the right sidebar is expanded.'),
          );
        }
        if (onScreenSessionId && task?.workerSessionId === onScreenSessionId) {
          return h(
            'div',
            { className: 'devassistant-chat-unavailable', 'data-devassistant-rightbar-chat-duplicate': '1' },
            tri('这个执行会话正在主会话区打开。', 'This execution session is already open in the main conversation.'),
          );
        }
        return h(RightbarTaskChat, { task, SessionProvider, renderSlot });
      }

      function TaskTab({ task, conversation, SessionProvider, renderSlot, useTabInfo, onScreenSessionId }) {
        if (!task) return null;
        const busy = task.status === 'running' || task.status === 'needs_input';
        return h(
          'div',
          { className: 'devassistant-tasktab devassistant-root', 'data-devassistant-tasktab': '1' },
          h(
            'button',
            { type: 'button', className: 'devassistant-tasktab-back', onClick: () => closeTaskInRightbar() },
            `← ${tri('返回', 'Back')}`,
          ),
          h(
            'div',
            { className: 'devassistant-tasktab-scroll' },
            h('div', { className: 'devassistant-tasktab-title' }, task.title),
            h('div', { className: 'devassistant-tasktab-meta' }, `${STATUS_LABEL[task.status] || task.status}${task.projectTitle ? ` · ${task.projectTitle}` : ''}`),
            h(TaskUnderstanding, { task, conversation }),
            h(TaskSessionBox, { task }),
            task.lastSummary ? h('div', { className: 'devassistant-tasktab-summary' }, task.lastSummary) : null,
            task.error ? h('div', { className: 'devassistant-tasktab-summary devassistant-error-text' }, task.error) : null,
            task.deliverables?.length
              ? h(
                  'div',
                  { className: 'devassistant-tasktab-summary' },
                  h('div', { className: 'devassistant-tasktab-meta' }, tri('产物', 'Deliverables')),
                  task.deliverables.map((item) => h('div', { key: item.path, className: 'devassistant-product' }, item.path)),
                )
              : null,
            h(
              'div',
              { className: 'devassistant-card-actions' },
              h(
                'button',
                { type: 'button', className: 'devassistant-btn devassistant-btn-primary', onClick: () => openTaskSession(task) },
                tri('打开会话', 'Open session'),
              ),
              busy
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'devassistant-btn',
                      onClick: () => {
                        void api('/task', { taskId: task.id, action: 'cancel' }).then(() => panelData.load());
                      },
                    },
                    tri('取消', 'Cancel'),
                  )
                : null,
            ),
          ),
          h(
            'div',
            { className: 'devassistant-tasktab-chat', 'data-devassistant-taskchat': '1' },
            h(RightbarTaskChatGate, { task, SessionProvider, renderSlot, useTabInfo, onScreenSessionId }),
          ),
        );
      }

      function Workbench(props) {
        const snap = useStore(store);
        const snapshot = snap.snapshot;
        useEffect(() => {
          panelData.start();
          return () => panelData.stop();
        }, []);
        const scope = snapshot?.scope ?? snap.scope;
        const isProject = scope?.kind === 'project';
        const name = assistantName();
        const tasks = snapshot?.tasks ?? [];
        const recent = [...tasks].sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt));
        const products = [];
        for (const task of recent) {
          for (const item of task.deliverables ?? []) products.push({ ...item, task });
        }
        const selectedTask = snap.activeTask
          ? tasks.find((task) => task.id === snap.activeTask?.id || task.workerSessionId === snap.activeTask?.sessionId) ??
            (snap.activeTask.sessionId
              ? {
                  id: snap.activeTask.id || snap.activeTask.sessionId,
                  title: snap.activeTask.title || snap.activeTask.sessionId,
                  workerSessionId: snap.activeTask.sessionId,
                  status: '',
                  leaderSessionId: '',
                }
              : null)
          : null;
        const activeTask = selectedTask;

        if (activeTask) {
          return h(
            'div',
            { className: 'devassistant-wb devassistant-root', 'data-devassistant-workbench': '1' },
            h(TaskTab, {
              task: activeTask,
              conversation: snapshot?.conversation,
              SessionProvider: props?.SessionProvider,
              renderSlot: props?.renderSlot,
              useTabInfo: props?.useTabInfo,
              onScreenSessionId: typeof props?.sessionId === 'string' ? props.sessionId : undefined,
            }),
          );
        }

        const head = h(
          'div',
          { className: 'devassistant-wb-head' },
          h(
            'span',
            { className: 'devassistant-wb-tab is-active' },
            h('span', null, isProject ? tri('项目详情', 'Project details') : tri('小助的工作台', 'Workbench')),
            isProject && scope?.title ? h('span', null, ` · ${scope.title}`) : null,
          ),
        );

        if (isProject) {
          const project = snapshot?.project;
          return h(
            'div',
            { className: 'devassistant-wb devassistant-root', 'data-devassistant-workbench': '1' },
            head,
            h(
              'div',
              { className: 'devassistant-section-card' },
              h(
                'div',
                { className: 'devassistant-project-line' },
                h('span', { 'aria-hidden': 'true' }, '📁'),
                h('span', null, project?.title || scope?.title || ''),
              ),
              h('div', { className: 'devassistant-project-path' }, project?.path || ''),
            ),
            h('div', { className: 'devassistant-section-title' }, tri('项目任务', 'Project tasks')),
            tasks.length
              ? h('div', { className: 'devassistant-tasklist' }, recent.map((task) => h(TaskRow, { key: task.id, task })))
              : h(
                  'div',
                  { className: 'devassistant-empty' },
                  h('div', { className: 'devassistant-empty-icon' }, '💬'),
                  h('div', null, tri('暂无任务', 'No tasks yet')),
                  h('div', null, tri('助理派发的任务将在此处显示', 'Tasks dispatched by the assistant will appear here')),
                ),
            h('div', { className: 'devassistant-section-title' }, tri('项目产物', 'Project deliverables')),
            products.length
              ? h(
                  'div',
                  { className: 'devassistant-section-card' },
                  products.map((item) => h('div', { key: `${item.task.id}:${item.path}`, className: 'devassistant-product' }, item.path)),
                )
              : h(
                  'div',
                  { className: 'devassistant-empty' },
                  h('div', { className: 'devassistant-empty-icon' }, '📦'),
                  h('div', null, tri('暂无产物', 'No deliverables yet')),
                  h('div', null, tri('任务中生成的文件将在此显示', 'Files generated by tasks will appear here')),
                ),
          );
        }

        return h(
          'div',
          { className: 'devassistant-wb devassistant-root', 'data-devassistant-workbench': '1' },
          head,
          h(
            'div',
            { className: 'devassistant-idcard' },
            h('div', { className: 'devassistant-idcard-hang' }),
            h('div', { className: 'devassistant-idcard-avatar' }, h(BotGlyph, { size: 40 })),
            h('div', { className: 'devassistant-idcard-name' }, h('span', null, name), h('span', { className: 'devassistant-online' })),
            h('div', { className: 'devassistant-idcard-sub' }, tri('Dev Assistant Bot', 'Dev Assistant Bot')),
            h('div', { className: 'devassistant-idcard-im' }, tri('绑定 IM，让你更方便地找到我', 'Connect IM to reach me anywhere')),
          ),
          h('div', { className: 'devassistant-section-title' }, tri('最近任务', 'Recent tasks')),
          recent.length
            ? h('div', { className: 'devassistant-tasklist' }, recent.slice(0, 12).map((task) => h(TaskRow, { key: task.id, task })))
            : h(
                'div',
                { className: 'devassistant-empty' },
                h('div', { className: 'devassistant-empty-icon' }, '💬'),
                h('div', null, tri('暂无任务', 'No tasks yet')),
                h('div', null, tri('助理派发的任务将在此处显示', 'Tasks dispatched by the assistant will appear here')),
              ),
          h('div', { className: 'devassistant-section-title' }, tri('工作产物', 'Deliverables')),
          products.length
            ? h(
                'div',
                { className: 'devassistant-tasklist' },
                products.slice(0, 12).map((item) => h('div', { key: `${item.task.id}:${item.path}`, className: 'devassistant-product' }, item.path)),
              )
            : h(
                'div',
                { className: 'devassistant-empty' },
                h('div', { className: 'devassistant-empty-icon' }, '📦'),
                h('div', null, tri('暂无产物', 'No deliverables yet')),
                h('div', null, tri('任务中生成的文件将在此显示', 'Files generated by tasks will appear here')),
              ),
        );
      }

      function WorkbenchTab() {
        return h(Workbench, null);
      }

      /* ------------------------------ 小窗 (Alt+Space) ------------------------------ */

      function MiniWindow() {
        const snap = useStore(store);
        const draft = snap.mini.draft;
        const snapshot = snap.snapshot;
        const conversation = snapshot?.conversation ?? [];
        const scrollRef = useRef(null);
        const inputRef = useRef(null);
        useEffect(() => {
          if (!snap.mini.open) return undefined;
          panelData.start();
          const node = inputRef.current;
          if (node) node.focus();
          void panelData.load();
          return () => panelData.stop();
        }, [snap.mini.open]);
        useEffect(() => {
          const node = scrollRef.current;
          if (node) node.scrollTop = node.scrollHeight;
        }, [conversation.length, snap.mini.open]);
        if (!snap.mini.open) return null;
        const send = async () => {
          const text = draft.trim();
          if (!text || snap.mini.busy) return;
          setMini({ busy: true, error: '', draft: '', open: true });
          try {
            await sendMessage(text, snap.scope);
          } catch (error) {
            setMini({ error: String(error?.message ?? error) });
          } finally {
            setMini({ busy: false });
          }
        };
        const onKeyDown = (event) => {
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            void send();
          }
          if (event.key === 'Escape') {
            event.preventDefault();
            closeMini();
          }
        };
        return h(
          'div',
          {
            className: 'devassistant-mini-backdrop',
            onMouseDown: (event) => {
              if (event.target === event.currentTarget) closeMini();
            },
          },
          h(
            'div',
            { className: 'devassistant-mini devassistant-root', role: 'dialog', 'aria-label': assistantName() },
            h(
              'div',
              { className: 'devassistant-mini-head' },
              h('span', { className: 'devassistant-badge-bot' }, h(BotGlyph, { size: 18 })),
              h('span', { className: 'devassistant-mini-title' }, assistantName()),
              h('button', { type: 'button', className: 'devassistant-mini-close', onClick: closeMini, 'aria-label': 'Close' }, '✕'),
            ),
            h(
              'div',
              { className: 'devassistant-mini-scroll', ref: scrollRef },
              conversation.length
                ? conversation.slice(-8).map((message, index) =>
                    h(
                      'div',
                      {
                        key: `${message.seq}-${index}`,
                        className: `devassistant-mini-msg ${message.role === 'user' ? 'devassistant-mini-user' : 'devassistant-mini-assistant'}`,
                      },
                      message.text,
                    ),
                  )
                : h('div', { className: 'devassistant-empty' }, tri('说一句白话，我来理解、拆解并开跑。', 'Describe what you want in plain words.')),
            ),
            snap.mini.error ? h('div', { className: 'devassistant-hint devassistant-error-text' }, snap.mini.error) : null,
            h(
              'div',
              { className: 'devassistant-mini-composer' },
              h('textarea', {
                ref: inputRef,
                className: 'devassistant-mini-input',
                value: draft,
                rows: 1,
                placeholder: tri('想做些什么，直接跟我说…', 'What do you want to do?'),
                onChange: (event) => setMini({ draft: event.target.value }),
                onKeyDown,
              }),
              h(
                'button',
                {
                  type: 'button',
                  className: 'devassistant-btn devassistant-btn-primary',
                  disabled: snap.mini.busy || !draft.trim(),
                  onClick: () => void send(),
                },
                snap.mini.busy ? '…' : tri('发送', 'Send'),
              ),
            ),
          ),
        );
      }

      /* ------------------------------ 原生对话（嵌入主面板） ------------------------------ */

      /**
       * 0.2.9：按 sessionId 持有 `sessions.retain` 引用，供主对话、右侧会话和右栏
       * 工作台复用。重试/失败语义与 0.2.8 的主对话一致：缺 sessions 约 6 秒后
       * 标记 unavailable，连续报错约 3.2 秒后给出 error。
       */
      function useRetainedSession(sessionId, source) {
        const [state, setState] = useState({
          forId: null,
          reference: null,
          error: '',
          unavailable: false,
        });

        useEffect(() => {
          const id = sessionId ?? null;
          if (!id) {
            setState({ forId: null, reference: null, error: '', unavailable: false });
            return undefined;
          }
          let cancelled = false;
          let reference = null;
          let timer = 0;
          let missingAttempts = 0;
          let errorAttempts = 0;
          const release = () => {
            try {
              reference?.release?.();
            } catch {
              /* ignore */
            }
            reference = null;
          };
          setState({ forId: id, reference: null, error: '', unavailable: false });
          const attach = () => {
            if (cancelled) return;
            const sessions = getService('sessions');
            if (!sessions || typeof sessions.retain !== 'function') {
              missingAttempts += 1;
              if (missingAttempts <= 24) timer = setTimeout(attach, 250);
              else if (!cancelled) {
                setState((current) => (current.forId === id ? { ...current, unavailable: true } : current));
              }
              return;
            }
            try {
              const next = sessions.retain(id, { source });
              reference = next;
              if (cancelled) {
                release();
                return;
              }
              setState({ forId: id, reference: next, error: '', unavailable: false });
            } catch (error) {
              errorAttempts += 1;
              if (errorAttempts <= 8) {
                timer = setTimeout(attach, 400);
                return;
              }
              if (!cancelled) {
                setState({ forId: id, reference: null, error: String(error?.message ?? error), unavailable: false });
              }
            }
          };
          attach();
          return () => {
            cancelled = true;
            if (timer) clearTimeout(timer);
            release();
          };
        }, [sessionId, source]);

        if (state.forId !== (sessionId ?? null)) {
          return { reference: null, error: '', unavailable: false };
        }
        return state;
      }

      /**
       * 嵌入式 occurrence 的视图选择：固定用 DSH 的 chat 视图（不显示 Trajectory 页签）。
       * 复用 ui-subagent 侧栏聊天已验证的同一套 `conversation.content` Factory 用法。
       *
       * Attribution: this helper and the phase selection in NativeLeaderChatContent
       * below are adapted from @deepseek-ai/dsh-client-ui-subagent 0.2.1-rc.2
       * (MIT, Copyright (c) 2026 DeepSeek). See THIRD_PARTY_NOTICES.md.
       */
      function FixedChatConversationView({ renderSlot }) {
        return h(Fragment, null, renderSlot('conversation.session', { view: 'chat' }));
      }

      /**
       * 渲染当前 Session 的原生对话正文（消息流 + 输入框，含 markdown、工具调用、推理、
       * 附件、@ 提及、/ 命令、模型选择、生成中停止、审批/提问、复制/重试等全部能力）。
       * 它只负责 content factory；外面由主面板保留小助自己的头部和任务板。
       */
      function NativeLeaderChat(props) {
        const ready =
          typeof props?.renderFactorySlot === 'function' &&
          typeof props?.useSession === 'function' &&
          typeof props?.useConversation === 'function' &&
          typeof props?.useSessions === 'function';
        if (!ready) {
          return h(
            'div',
            { className: 'devassistant-chat-unavailable' },
            tri('当前 DSH 版本缺少原生对话组件，已退回文本对话。', 'This DSH build does not expose the native conversation component; showing the text fallback.'),
          );
        }
        return h(NativeLeaderChatContent, props);
      }

      function NativeLeaderChatContent({ sessionId, useSession, useConversation, useSessions, renderFactorySlot }) {
        const session = useSession((value) => value);
        const conversation = useConversation((value) => value);
        const summaryBlank = useSessions((state) => (sessionId === undefined ? undefined : state.byId?.[sessionId]?.blank));
        if (!session) {
          return h('div', { className: 'devassistant-chat-unavailable' }, tri('正在打开小助对话…', 'Opening the Dev Assistant conversation…'));
        }
        const activeTargets = conversation?.activeTargets?.size ?? 0;
        const shellPhase =
          activeTargets > 0 || (!session.blank && !session.awaitingFirstTurn) || session.running
            ? 'active'
            : session.promptAttempted
              ? 'engaging'
              : 'blank';
        const parentAvailabilityPending =
          session.subagent?.address?.mode === 'continuable' && session.subagent.parentAvailable === undefined;
        const settling = (shellPhase === 'blank' && session.openState === 'loading' && summaryBlank !== true) || parentAvailabilityPending;
        const hero = shellPhase === 'blank' && (session.openState === 'open' || summaryBlank === true);
        return renderFactorySlot(
          'conversation.content',
          {
            variant: 'embedded',
            phase: settling ? 'settling' : hero ? 'hero' : 'active',
            hero,
          },
          { slots: { views: FixedChatConversationView } },
        );
      }

      /* ------------------------------ 插件自绘：对话与任务板 ------------------------------ */

      const LINK_PATTERN_PANEL = /(https?:\/\/[^\s)]+)/g;

      function renderMessageText(text) {
        return String(text ?? '')
          .split(LINK_PATTERN_PANEL)
          .map((part, index) =>
            index % 2 === 1
              ? h('a', { key: index, href: part, target: '_blank', rel: 'noreferrer' }, part)
              : part,
          );
      }

      function PanelStatusChip({ status }) {
        return h('span', { className: `devassistant-chip devassistant-chip-${status}` }, STATUS_LABEL[status] || status);
      }

      function PanelMessage({ message }) {
        const isUser = message.role === 'user';
        return h(
          'div',
          { className: `devassistant-msg ${isUser ? 'devassistant-msg-user' : 'devassistant-msg-assistant'}` },
          h('div', { className: 'devassistant-msg-meta' }, isUser ? tri('你', 'You') : assistantName()),
          h('div', null, renderMessageText(message.text)),
        );
      }

      function PanelTaskCard({ task, conversation, onCancel }) {
        const busy = task.status === 'running' || task.status === 'needs_input';
        return h(
          'div',
          {
            className: 'devassistant-card',
            'data-devassistant-taskcard': task.id,
            title: tri('打开执行会话', 'Open the execution session'),
            onClick: (event) => {
              if (event?.target?.closest?.('button, a')) return;
              openTaskSession(task);
            },
          },
          h(
            'div',
            { className: 'devassistant-card-top' },
            h('div', { className: 'devassistant-card-title' }, task.title),
            h(PanelStatusChip, { status: task.status }),
          ),
          h(TaskUnderstanding, { task, conversation }),
          h(TaskSessionBox, { task }),
          h(
            'div',
            { className: 'devassistant-card-meta' },
            [task.projectTitle, formatTime(task.updatedAt || task.createdAt)].filter(Boolean).join(' · '),
          ),
          task.lastSummary ? h('div', { className: 'devassistant-card-summary' }, task.lastSummary) : null,
          task.error ? h('div', { className: 'devassistant-card-summary devassistant-error' }, task.error) : null,
          task.deliverables?.length
            ? h(
                'div',
                { className: 'devassistant-files' },
                h('span', null, tri('产物', 'Deliverables')),
                task.deliverables.slice(0, 5).map((item) =>
                  h('span', { key: item.path, className: 'devassistant-file', title: item.description || item.path }, item.path),
                ),
              )
            : null,
          h(
            'div',
            { className: 'devassistant-card-actions' },
            h(
              'button',
              { type: 'button', className: 'devassistant-btn', onClick: () => openTaskSession(task) },
              tri('打开会话', 'Open session'),
            ),
            busy
              ? h(
                  'button',
                  { type: 'button', className: 'devassistant-btn', onClick: () => onCancel(task.id) },
                  tri('取消', 'Cancel'),
                )
              : null,
          ),
        );
      }

      function PanelTaskBoard({ snapshot, onCancel, loading = false }) {
        // 0.2.8：首次进入面板时 snapshot 还没回来，不能先显示「暂无任务」再跳到
        // 真实任务列表；用中性加载态占住任务板，避免任务板闪烁。
        if (loading) {
          return h(
            'div',
            { className: 'devassistant-chat-empty', 'data-devassistant-tasks-loading': '1' },
            h('span', { className: 'devassistant-spinner' }),
            ` ${tri('正在加载任务…', 'Loading tasks…')}`,
          );
        }
        const tasks = snapshot?.tasks ?? [];
        if (!tasks.length) {
          return h('div', { className: 'devassistant-chat-empty' }, tri('暂无任务。派活后会在这里出现任务卡。', 'No tasks yet. Cards appear here after dispatch.'));
        }
        const order = ['needs_input', 'running', 'done', 'failed', 'cancelled'];
        const sorted = [...tasks].sort((a, b) => {
          const rank = order.indexOf(a.status) - order.indexOf(b.status);
          if (rank !== 0) return rank;
          return (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt);
        });
        const isGlobal = (snapshot?.scope?.kind ?? 'global') === 'global';
        const groups = [];
        if (isGlobal) {
          for (const task of sorted) {
            const key = task.workspaceId || '';
            let group = groups.find((item) => item.key === key);
            if (!group) {
              group = { key, title: task.projectTitle || key, tasks: [] };
              groups.push(group);
            }
            group.tasks.push(task);
          }
        } else {
          groups.push({ key: 'project', title: '', tasks: sorted });
        }
        return groups.map((group) =>
          h(
            'div',
            { key: group.key || 'group' },
            isGlobal && group.title ? h('div', { className: 'devassistant-group' }, group.title) : null,
            group.tasks.map((task) => h(PanelTaskCard, { key: task.id, task, conversation: snapshot?.conversation, onCancel })),
          ),
        );
      }

      /**
       * 主面板「小助」：头部 + 原生对话 + 右侧任务板。
       *
       * 对话区优先嵌入 leader 会话的 DSH 原生聊天（conversation.content Factory），
       * 从而直接获得 markdown、代码块复制、工具调用、推理、附件、@ 提及、/ 命令、
       * 模型选择、生成中停止、审批/提问等全部原生能力。主面板保留自己的头部、范围
       * 切换和任务板；任务卡仍直接打开对应执行会话。
       *
       * 如果当前 DSH 版本缺少 sessions 服务或 Factory 所需的标准 props，则退回旧的
       * 文本投影 + 自绘输入框（仍可收发，但功能不完整），不影响任务板与任务卡。
       * 0.2.8：只有确认原生对话不可用（缺标准 props / retain 服务重试耗尽 /
       * retain 连续报错）时才显示旧版回退；首次挂载到原生就绪之间显示中性加载
       * 占位，不先渲染旧版文本对话/输入框。任务板在 snapshot 未到时也显示加载态。
       */
      function DevAssistantPanel(props) {
        const state = useStore(store);
        const [draft, setDraft] = useState('');
        const [echo, setEcho] = useState([]);
        const [sending, setSending] = useState(false);
        const [sendError, setSendError] = useState('');
        const messagesRef = useRef(null);
        const name = assistantName();
        const snapshot = state.snapshot;
        const leader = snapshot?.leader ?? {};
        const tasks = snapshot?.tasks ?? [];
        // 主对话与右侧会话各自 retain；只 retain，不改变全局 mainView/侧栏选中，也不切换 panel。
        const leaderRetain = useRetainedSession(leader.sessionId, 'devassistant');
        const sideId = state.sideSession?.sessionId ?? null;
        const sideRetain = useRetainedSession(sideId, 'devassistant-side');
        const chatRef = leaderRetain.reference;
        const chatError = leaderRetain.error;
        const nativeUnavailable = leaderRetain.unavailable;

        useEffect(() => {
          injectStyles();
          panelData.start();
          return () => panelData.stop();
        }, []);

        // 切范围时清掉上一个范围里乐观插入的用户消息
        useEffect(() => {
          setEcho([]);
          setSendError('');
        }, [state.scope?.kind, state.scope?.workspaceId]);

        const conversation = useMemo(() => {
          const base = snapshot?.conversation ?? [];
          const pending = echo.filter(
            (item) => !base.some((message) => message.role === 'user' && message.text.trim() === item.text.trim()),
          );
          return [...base, ...pending];
        }, [snapshot, echo]);

        useEffect(() => {
          const node = messagesRef.current;
          if (node) node.scrollTop = node.scrollHeight;
        }, [conversation.length, leader.running]);

        const send = useCallback(async () => {
          const text = draft.trim();
          if (!text || sending) return;
          const scope = store.get().scope;
          setDraft('');
          setSendError('');
          setSending(true);
          setEcho((current) => [...current, { role: 'user', text }]);
          try {
            await api('/send', { scope, text });
            await panelData.load();
          } catch (error) {
            setSendError(`${tri('发送失败', 'Send failed')}: ${String(error?.message ?? error)}`);
          } finally {
            setSending(false);
          }
        }, [draft, sending]);

        const cancel = useCallback(async (taskId) => {
          try {
            await api('/task', { taskId, action: 'cancel' });
            await panelData.load();
          } catch (error) {
            setSendError(String(error?.message ?? error));
          }
        }, []);

        const isGlobalScope = (snapshot?.scope?.kind ?? state.scope?.kind) !== 'project';
        // 0.2.8：项目标题先用 state.scope 里带着的 title（点文件夹时已知），
        // snapshot 回来后再用权威值；避免首帧把项目标成「全局」再跳回项目名。
        const scopeTitle = isGlobalScope
          ? tri('全局', 'Global')
          : snapshot?.scope?.title || snapshot?.project?.title || state.scope?.title || state.scope?.workspaceId || '';
        const currentScope = snapshot?.scope ?? state.scope;
        const rangeHiddenNotice = scopeHiddenInRanges(currentScope);
        const rangeLabel = isGlobalScope ? tri('全局助理', 'Global assistant') : tri('项目助理', 'Project assistant');
        const rangeHint = isGlobalScope
          ? tri('所有项目都能派活；记忆跨项目共享。', 'Dispatch to any project; shared cross-project memory.')
          : tri('只在这个项目里派活；只读本项目的文件与历史会话。', "Dispatch inside this project only; reads this project's files and sessions.");
        const unavailable = snapshot && snapshot.capabilities && snapshot.capabilities.sessions === false;
        const examples = [
          tri('给这个项目加一个导出 CSV 的功能', 'Add CSV export to this project'),
          tri('看看最近的历史会话，总结登录模块的改动', 'Search recent sessions and summarize the auth module changes'),
          tri('把 README 里过时的命令更新一下', 'Update the outdated commands in the README'),
        ];
        const onKeyDown = (event) => {
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            void send();
          }
        };

        const nativeRenderable = Boolean(props?.SessionProvider && typeof props?.renderSlot === 'function');
        const chatReady = Boolean(chatRef) && (chatRef.sessionId == null || chatRef.sessionId === leader.sessionId);
        // 0.2.8：只有确认原生对话不可用（宿主缺 SessionProvider/renderSlot、retain
        // 服务重试耗尽、或 retain 连续报错）时才允许显示旧版简化对话。首次进入时
        // snapshot 未到 / leaderSessionId 为空 / retain 还在重试，都属于正常加载
        // 窗口，必须显示与最终布局一致的中性占位，不能先闪旧版输入框。
        const nativeUnavailableConfirmed = !nativeRenderable || nativeUnavailable || Boolean(chatError);
        const nativeActive =
          nativeRenderable && !nativeUnavailable && !chatError && Boolean(leader.sessionId) && chatReady;
        const nativeFallback = nativeUnavailableConfirmed && Boolean(leader.sessionId);
        const nativeLoading = !nativeActive && !nativeFallback;
        const nativeFallbackNotice = !nativeRenderable
          ? tri('当前 DSH 版本缺少原生对话组件，已使用简化输入框。', 'This DSH build does not expose the native conversation component; using the simplified composer.')
          : nativeUnavailable
            ? tri('原生对话不可用，已使用简化输入框。', 'Native chat unavailable; using the simplified composer.')
            : '';

        // 0.2.9：右侧会话（执行会话 / leader 原对话）。主对话与右侧同一会话时，
        // 同一会话只挂载一个可编辑的原生输入 root（左侧显示占位，关闭右侧后恢复）。
        const side = state.sideSession;
        const sideTask = side?.taskId ? tasks.find((task) => task.id === side.taskId) : null;
        const sideTitle = sideTask?.title || side?.title || shortSessionId(sideId) || '';
        const sideKind = side?.kind || 'worker';
        const sideStatusKey = sideKind === 'leader' ? (leader.running ? 'running' : '') : sideTask?.status || side?.status || '';
        const sideStatusLabel =
          sideKind === 'leader'
            ? leader.running
              ? STATUS_LABEL.running
              : tri('空闲', 'Idle')
            : sideStatusKey
              ? STATUS_LABEL[sideStatusKey] || sideStatusKey
              : '';
        const sideChipClass =
          sideStatusKey && STATUS_LABEL[sideStatusKey] ? `devassistant-chip devassistant-chip-${sideStatusKey}` : 'devassistant-chip';
        const sideShowsLeader = Boolean(sideId) && sideId === leader.sessionId;

        const nativeChatBody = nativeActive
          ? h(
              'div',
              { className: 'devassistant-chat-native', 'data-devassistant-native-chat': '1', key: `devassistant-native-${leader.sessionId}` },
              h(props.SessionProvider, { session: chatRef }, props.renderSlot('devassistant.chat', {})),
            )
          : nativeFallback
            ? [
                h(
                  'div',
                  { className: 'devassistant-messages', ref: messagesRef, key: 'messages' },
                  conversation.length
                    ? conversation.map((message, index) => h(PanelMessage, { key: `${message.seq}-${index}`, message }))
                    : h(
                        'div',
                        { className: 'devassistant-chat-empty' },
                        h('div', null, tri('说一句白话，我来理解、查项目和历史、拆解并开跑。', 'Describe what you want in plain words; I will understand it, check the project and history, and get it running.')),
                        examples.map((example) =>
                          h(
                            'button',
                            { key: example, type: 'button', className: 'devassistant-example', onClick: () => setDraft(example) },
                            example,
                          ),
                        ),
                      ),
                ),
                leader.running
                  ? h('div', { className: 'devassistant-typing', key: 'typing' }, tri('小助正在理解 / 调度…', 'Dev Assistant is thinking / dispatching…'))
                  : null,
                h(
                  'div',
                  { className: 'devassistant-composer', key: 'composer' },
                  h(
                    'div',
                    { className: 'devassistant-composer-row' },
                    h('textarea', {
                      className: 'devassistant-input',
                      value: draft,
                      placeholder: tri('想做些什么，直接跟我说…', 'What do you want to do?'),
                      rows: 1,
                      onChange: (event) => setDraft(event.target.value),
                      onKeyDown,
                    }),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'devassistant-btn devassistant-btn-primary',
                        disabled: sending || !draft.trim(),
                        onClick: () => void send(),
                      },
                      sending ? '…' : tri('发送', 'Send'),
                    ),
                  ),
                  h(
                    'div',
                    { className: `devassistant-hint ${sendError ? 'devassistant-hint-error' : ''}` },
                    sendError ||
                      (leader.error ? leader.error.message : '') ||
                      nativeFallbackNotice,
                  ),
                ),
              ]
            : nativeLoading
              ? h(
                  'div',
                  { className: 'devassistant-chat-unavailable', 'data-devassistant-native-loading': '1' },
                  h('span', { className: 'devassistant-spinner' }),
                  ` ${tri('正在打开原生对话…', 'Opening the native conversation…')}`,
                )
              : null;

        const chatBody = sideShowsLeader
          ? h(
              'div',
              { className: 'devassistant-chat-unavailable', 'data-devassistant-leader-in-side': '1' },
              tri(
                '小助原对话已在右侧打开；关闭右侧会话即可回到这里。',
                'The Dev Assistant conversation is open on the right; close the side session to return here.',
              ),
            )
          : nativeChatBody;

        let sideBody = null;
        if (sideId) {
          if (!nativeRenderable || sideRetain.unavailable) {
            sideBody = h(
              'div',
              { className: 'devassistant-chat-unavailable', 'data-devassistant-side-fallback': '1' },
              tri(
                '当前 DSH 版本缺少原生对话组件，无法在右侧显示这个会话。',
                'This DSH build does not expose the native conversation component; the session cannot be shown on the right.',
              ),
              ' ',
              h(
                'button',
                { type: 'button', className: 'devassistant-btn devassistant-btn-inline', onClick: () => openSessionInMain(sideId) },
                tri('在主会话区打开', 'Open in the main conversation'),
              ),
            );
          } else if (sideRetain.error) {
            sideBody = h(
              'div',
              { className: 'devassistant-chat-unavailable devassistant-error-text', 'data-devassistant-side-error': '1' },
              `${tri('右侧会话加载失败', 'Failed to open the side session')}: ${sideRetain.error}`,
              ' ',
              h(
                'button',
                { type: 'button', className: 'devassistant-btn devassistant-btn-inline', onClick: () => openSessionInMain(sideId) },
                tri('在主会话区打开', 'Open in the main conversation'),
              ),
            );
          } else if (
            sideRetain.reference &&
            (sideRetain.reference.sessionId == null || sideRetain.reference.sessionId === sideId)
          ) {
            sideBody = h(
              'div',
              { className: 'devassistant-chat-native', 'data-devassistant-side-native': '1', key: `devassistant-side-native-${sideId}` },
              h(props.SessionProvider, { session: sideRetain.reference }, props.renderSlot('devassistant.side', {})),
            );
          } else {
            sideBody = h(
              'div',
              { className: 'devassistant-chat-unavailable', 'data-devassistant-side-loading': '1' },
              h('span', { className: 'devassistant-spinner' }),
              ` ${tri('正在打开会话…', 'Opening the session…')}`,
            );
          }
        }
        const sidePane = sideId
          ? h(
              'div',
              { className: 'devassistant-side devassistant-root', 'data-devassistant-side': '1' },
              h(
                'div',
                { className: 'devassistant-side-head' },
                h('span', { className: 'devassistant-side-kicker' }, tri('会话', 'Session')),
                h('span', { className: 'devassistant-side-title', title: sideTitle }, sideTitle),
                sideStatusLabel ? h('span', { className: sideChipClass }, sideStatusLabel) : null,
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'devassistant-side-close',
                    title: tri('关闭右侧会话', 'Close side session'),
                    'aria-label': tri('关闭右侧会话', 'Close side session'),
                    onClick: () => closeSideSession(),
                  },
                  '✕',
                ),
              ),
              h('div', { className: 'devassistant-side-body' }, sideBody),
            )
          : null;

        return h(
          'div',
          { className: 'devassistant-panel devassistant-root', 'data-devassistant-panel': '1' },
          h(
            'div',
            { className: 'devassistant-header' },
            h('span', { className: 'devassistant-title' }, name),
            h('span', { className: `devassistant-range ${isGlobalScope ? 'is-global' : 'is-project'}`, 'data-devassistant-range': isGlobalScope ? 'global' : 'project', title: rangeHint },
              isGlobalScope ? '🌐 ' : '📁 ',
              rangeLabel,
            ),
            h('span', { className: 'devassistant-scope', title: scopeTitle }, isGlobalScope ? tri('全局', 'Global') : scopeTitle),
            snapshot?.counts
              ? h(
                  'span',
                  { className: 'devassistant-card-meta' },
                  `${tri('运行中', 'Running')} ${snapshot.counts.running ?? 0} · ${tri('等你处理', 'Needs you')} ${snapshot.counts.needsInput ?? 0}`,
                )
              : null,
            h('span', { className: 'devassistant-spacer' }),
            leader.sessionId
              ? h(
                  'button',
                  { type: 'button', className: 'devassistant-btn', onClick: () => openLeaderSessionInSide() },
                  tri('打开原对话', 'Open leader session'),
                )
              : null,
            h(
              'button',
              {
                type: 'button',
                className: 'devassistant-btn',
                title: tri('显示/隐藏范围入口、插件列表图标等设置', 'Show/hide range entries and plugin list icon settings'),
                onClick: () => goToDevAssistantSettings(),
              },
              tri('设置', 'Settings'),
            ),
          ),
          rangeHiddenNotice
            ? h(
                'div',
                { className: 'devassistant-banner devassistant-banner-info', 'data-devassistant-range-hidden': '1' },
                tri('这个范围入口已被隐藏。', 'This range entry is hidden.'),
                ' ',
                h('button', { type: 'button', className: 'devassistant-btn devassistant-btn-inline', onClick: () => goToDevAssistantSettings() }, tri('去设置里重新打开', 'Re-enable in settings')),
              )
            : null,
          rangesAllHidden()
            ? h(
                'div',
                { className: 'devassistant-banner devassistant-banner-info', 'data-devassistant-all-hidden': '1' },
                tri('全局和项目入口都已隐藏。', 'Both global and project entries are hidden.'),
                ' ',
                h('button', { type: 'button', className: 'devassistant-btn devassistant-btn-inline', onClick: () => goToDevAssistantSettings() }, tri('去设置', 'Open settings')),
              )
            : null,
          state.error ? h('div', { className: 'devassistant-banner' }, state.error) : null,
          !state.error && leader.error ? h('div', { className: 'devassistant-banner' }, leader.error.message) : null,
          chatError
            ? h(
                'div',
                { className: 'devassistant-banner' },
                `${tri('原生对话加载失败，已退回简化输入框', 'Native chat failed to load; using the simplified composer')}: ${chatError}`,
              )
            : null,
          unavailable ? h('div', { className: 'devassistant-banner' }, tri('当前 DSH 版本缺少必要的会话服务，小助暂不可用。', 'This DSH build is missing required session services; Dev Assistant is unavailable.')) : null,
          h(
            'div',
            { className: `devassistant-body${sideId ? ' has-side' : ''}` },
            h('div', { className: 'devassistant-chat' }, chatBody),
            h(
              'div',
              { className: 'devassistant-tasks' },
              h('div', { className: 'devassistant-tasks-head' }, `${tri('任务', 'Tasks')} · ${snapshot ? tasks.length : '…'}`),
              h('div', { className: 'devassistant-task-scroll' }, h(PanelTaskBoard, { snapshot, loading: !snapshot, onCancel: cancel })),
            ),
            sidePane,
          ),
        );
      }

      /* ------------------------------ 设置页 ------------------------------ */

      function SettingsSwitch({ checked, onChange, label, hint }) {
        return h(
          'div',
          { className: 'devassistant-field' },
          h(
            'button',
            { type: 'button', className: `devassistant-switch ${checked ? 'devassistant-switch-on' : ''}`, onClick: () => onChange(!checked) },
            h('span', { className: 'devassistant-switch-track' }, h('span', { className: 'devassistant-switch-thumb' })),
            h('span', { className: 'devassistant-label' }, label),
          ),
          hint ? h('span', { className: 'devassistant-desc' }, hint) : null,
        );
      }

      function DevAssistantSettings() {
        const [state, setState] = useState({ loading: true, settings: null, presets: [], saving: false, feedback: '', error: '' });

        useEffect(() => {
          let alive = true;
          api('/settings', {})
            .then((data) => {
              if (!alive) return;
              setState({ loading: false, settings: data.settings ?? {}, presets: data.presets ?? [], saving: false, feedback: '', error: '' });
            })
            .catch((error) => {
              if (!alive) return;
              setState((current) => ({ ...current, loading: false, error: String(error?.message ?? error) }));
            });
          return () => {
            alive = false;
          };
        }, []);

        const update = (patch) => setState((current) => ({ ...current, settings: { ...(current.settings ?? {}), ...patch }, feedback: '' }));

        const save = async () => {
          setState((current) => ({ ...current, saving: true, feedback: '', error: '' }));
          try {
            const data = await api('/settings', { patch: state.settings ?? {} });
            setState((current) => ({
              ...current,
              saving: false,
              settings: data.settings ?? current.settings,
              presets: data.presets ?? current.presets,
              feedback: tri('已保存', 'Saved'),
            }));
            // 0.2.5：立即应用范围开关（侧栏入口显隐、面板范围提示、插件列表图标）
            if (data.settings) applyRanges(rangesOf(data.settings));
            void panelData.load();
          } catch (error) {
            setState((current) => ({ ...current, saving: false, error: `${tri('保存失败', 'Save failed')}: ${String(error?.message ?? error)}` }));
          }
        };

        if (state.loading) return h('div', { className: 'devassistant-settings devassistant-root' }, tri('加载中…', 'Loading…'));
        const settings = state.settings ?? {};
        const globalOn = settings.globalScopeEnabled !== false;
        const projectOn = settings.projectScopeEnabled !== false;
        return h(
          'div',
          { className: 'devassistant-settings devassistant-root' },
          h(
            'div',
            { className: 'devassistant-field' },
            h('span', { className: 'devassistant-label' }, tri('助理名称', 'Assistant name')),
            h('input', {
              className: 'devassistant-input',
              value: settings.leaderName ?? '',
              maxLength: 40,
              placeholder: '小助',
              onChange: (event) => update({ leaderName: event.target.value }),
            }),
            h('span', { className: 'devassistant-desc' }, tri('显示在左侧栏、工牌和右栏工作台。改动会在下一次刷新快照后生效。', 'Shown in the sidebar, badge, and workbench. Takes effect on the next snapshot refresh.')),
          ),
          // 0.2.5：两个范围入口的显示开关。默认都开（与 0.2.4 一致）；可以关掉其中一个或全部。
          h(
            'div',
            { className: 'devassistant-field devassistant-field-group' },
            h('span', { className: 'devassistant-label' }, tri('助理入口显示', 'Assistant entry visibility')),
            h(SettingsSwitch, {
              checked: globalOn,
              onChange: (value) => update({ globalScopeEnabled: value }),
              label: tri('显示「全局助理」入口', 'Show the "Global assistant" entry'),
              hint: tri(
                '左侧栏「小助」入口，打开后是全局助理：可以给任意项目派活，记忆跨项目共享。关掉后侧栏入口、工作区里的「小助」文件夹和全局小助会话都不显示（数据保留，重新打开即恢复）。',
                'The "Dev Assistant" item in the sidebar opens the global assistant: dispatch to any project, with shared cross-project memory. When off, the sidebar item, the "Dev Assistant" workspace folder and the global Dev Assistant session are hidden (data is kept; re-enable to restore).',
              ),
            }),
            h(SettingsSwitch, {
              checked: projectOn,
              onChange: (value) => update({ projectScopeEnabled: value }),
              label: tri('显示「项目助理」入口', 'Show the "Project assistant" entry'),
              hint: tri(
                '点左侧项目文件夹时进入该项目的项目助理：只在本项目里派活、只读本项目。关掉后点文件夹就是普通的展开/收起，已有项目小助会话也不在侧栏显示（会话和数据保留，重新打开即恢复）。',
                "Clicking a project folder opens that project's assistant (works inside this project only). When off, folders expand/collapse as usual, and existing project Dev Assistant sessions are hidden from the sidebar (sessions and data are kept; re-enable to restore).",
              ),
            }),
            h(
              'span',
              { className: `devassistant-desc${!globalOn && !projectOn ? ' devassistant-error-text' : ''}` },
              !globalOn && !projectOn
                ? tri('⚠ 两个入口都已隐藏。随时可以回到这里重新打开（按 Ctrl+Shift+Alt+G 也会跳到这里）。', '⚠ Both entries are hidden. You can always re-enable them here (Ctrl+Shift+Alt+G jumps here).')
                : globalOn && projectOn
                  ? tri('当前：全局和项目两种入口都显示（默认）。', 'Current: both global and project entries are shown (default).')
                  : globalOn
                    ? tri('当前：只显示全局助理；项目文件夹点击恢复普通展开/收起，项目小助会话在侧栏隐藏（数据保留）。', 'Current: only the global assistant is shown; project folders expand/collapse normally and project Dev Assistant sessions are hidden from the sidebar (data kept).')
                    : tri('当前：只显示项目助理；侧栏不再有全局入口，全局小助会话在侧栏隐藏（数据保留）。', 'Current: only the project assistant is shown; the sidebar has no global entry and the global Dev Assistant session is hidden from the sidebar (data kept).'),
            ),
          ),
          h(SettingsSwitch, {
            checked: settings.pluginListIcon !== false,
            onChange: (value) => update({ pluginListIcon: value }),
            label: tri('插件列表里显示同款机器人图标', 'Use the robot icon in the plugin list'),
            hint: tri(
              '「插件」列表/市场里的 dsh-dev-assistant 条目用与界面一致的机器人图标。名字来自安装包（小助）；如果你的「助理名称」改过，托盘/设置里会保留你的叫法。',
              'The dsh-dev-assistant row in the Plugins list/market uses the same robot glyph as the UI. The name comes from the package (Dev Assistant); a custom assistant name is kept in the panel.'
            ),
          }),
          h(
            'div',
            { className: 'devassistant-field' },
            h('span', { className: 'devassistant-label' }, tri('执行会话权限预设', 'Worker permission preset')),
            h(
              'select',
              {
                className: 'devassistant-select',
                value: settings.workerPermissionPreset ?? '',
                onChange: (event) => update({ workerPermissionPreset: event.target.value }),
              },
              h('option', { value: '' }, tri('跟随小助当前权限（默认）', "Follow Dev Assistant's current permission (default)")),
              (state.presets ?? []).map((preset) => h('option', { key: preset.value, value: preset.value }, preset.label)),
            ),
            h('span', { className: 'devassistant-desc' }, tri('默认跟随小助会话在 DSH 里的当前权限；显式选择预设则覆盖。只影响小助创建的执行会话。', "By default follows Dev Assistant's current session permission in DSH; choosing a preset overrides it. Only applies to sessions created by Dev Assistant.")),
          ),
          h(SettingsSwitch, {
            checked: settings.notifyLeaderOnTaskEnd !== false,
            onChange: (value) => update({ notifyLeaderOnTaskEnd: value }),
            label: tri('任务结束后让小助汇总', 'Let Dev Assistant summarize finished tasks'),
            hint: tri('任务完成或失败时唤醒小助，让它看结果并向你汇总。', 'Wake Dev Assistant when a task finishes or fails so it can review and report.'),
          }),
          h(SettingsSwitch, {
            checked: settings.interceptWorkspaceClicks !== false,
            onChange: (value) => update({ interceptWorkspaceClicks: value }),
            label: tri('点项目文件夹进入小助', 'Open Dev Assistant when clicking a project folder'),
            hint: tri('点左侧项目文件夹时进入该项目的小助；原生会话列表保留。', "Clicking a project folder opens that project's Dev Assistant; the native session list stays available."),
          }),
          h(
            'div',
            { className: 'devassistant-settings-actions' },
            h(
              'button',
              { type: 'button', className: 'devassistant-btn devassistant-btn-primary', disabled: state.saving, onClick: () => void save() },
              state.saving ? '…' : tri('保存', 'Save'),
            ),
            state.feedback ? h('span', { className: 'devassistant-feedback' }, state.feedback) : null,
            state.error ? h('span', { className: 'devassistant-feedback devassistant-error-text' }, state.error) : null,
          ),
        );
      }

      /* ------------------------------ 主面板落地页 ------------------------------ */

      /**
       * 左侧栏点「小助」时，主面板会短暂挂载这里；它立刻切回会话面板并打开
       * 当前范围的 leader 会话。正常情况下点击事件已被我们接管，不会走到这里。
       */
      function DevAssistantLanding() {
        useEffect(() => {
          void enterScope(store.get().scope);
        }, []);
        return h('div', { className: 'devassistant-landing devassistant-root' }, h('span', { className: 'devassistant-spinner' }), tri('正在打开小助…', 'Opening Dev Assistant…'));
      }

      /* ------------------------------ 注册 ------------------------------ */

      function registerSlot(owner, register) {
        try {
          return ctxRef.slots.inject(owner, register);
        } catch (error) {
          console.warn(`[devassistant] slot 注入失败：${owner}`, error);
          return null;
        }
      }

      function WorkbenchTabTitle() {
        const snap = useStore(store);
        const isProject = (snap.snapshot?.scope ?? snap.scope)?.kind === 'project';
        return h('span', null, isProject ? tri('项目详情', 'Project details') : tri('小助工作台', 'Dev Assistant workbench'));
      }

      /**
       * 插件列表 / 市场条目桥（0.2.5）。
       *
       * 宿主「插件」列表和 dshmarket 读的是包级元数据：name/描述来自 package.json，
       * 图标来自 exports["./icon"] = icon.svg（会被宿主主题色单色着色）。小助界面里
       * 的名字来自设置项 leaderName（可改），图标是「深色底 + 浅蓝屏」机器人 —— 所以
       * 列表里看起来「不太一样」。
       *
       * 这里不动宿主代码，也不改包名：只在**插件列表/市场的 DOM** 里把该条目认出来，
       * 把图标统一成机器人图标（data-URI，来自 /api/devassistant/icon 换来的机器人 SVG），
       * 并在 title 文案里补上「小助 · 你的助理名称」。开关：插件列表图标 = 关 时不处理。
       */
      const PLUGIN_LIST_ICON_URI = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="32" height="32">' +
          '<rect x="4" y="6" width="24" height="20" rx="5" fill="#1e293b"/>' +
          '<rect x="7" y="10" width="18" height="9" rx="2" fill="#60a5fa"/>' +
          '<rect x="10" y="12.5" width="3" height="4" rx="0.6" fill="#f8fafc"/>' +
          '<rect x="19" y="12.5" width="3" height="4" rx="0.6" fill="#f8fafc"/>' +
          '<rect x="11" y="21.5" width="10" height="2" rx="1" fill="#0f172a"/>' +
          '<rect x="14" y="2.5" width="4" height="3.5" rx="1.4" fill="#1e293b"/>' +
          '<circle cx="16" cy="2.2" r="1.3" fill="#60a5fa"/>' +
          '</svg>',
      )}`;
      // 插件列表里条目名要能被人认出来：DSH 插件卡片标题来自 locale/*.json 的 meta.title
      // （我们写的是「小助」），图标来自包 manifest 的 icon / exports["./icon"] = icon.svg
      // （一张线框「对话+星火」），而小助面板/工牌里用的是机器人 BotGlyph —— 所以列表
      // 看起来「不太一样」。这里按宿主稳定的 DOM 标记精确定位 dsh-dev-assistant 的卡片与详情页。
      const PLUGIN_PACKAGE_NAME = 'dsh-dev-assistant';
      const PLUGIN_ROW_SELECTOR = `[data-plugin-package="${PLUGIN_PACKAGE_NAME}"]`;
      const PLUGIN_DETAIL_SELECTOR = `[data-plugin-detail="${PLUGIN_PACKAGE_NAME}"]`;
      let pluginListObserver = null;
      let pluginListTimer = 0;

      function pluginListBridgeActive() {
        return rangesFromStore().pluginListIcon !== false;
      }

      /** 插件的卡片行 / 详情页根节点（宿主用 data-plugin-package / data-plugin-detail 标出，不靠 class 猜）。 */
      function pluginListNodes() {
        if (typeof document === 'undefined') return [];
        const rows = Array.from(document.querySelectorAll(`${PLUGIN_ROW_SELECTOR}, ${PLUGIN_DETAIL_SELECTOR}`));
        return rows;
      }

      /** 把图标换成机器人图：原地改 manifest 图标的 <img src>，保留宿主尺寸与布局；记下原图以便关开关时还原。 */
      function paintPluginIcon(node) {
        const img = node.querySelector('img');
        if (!img) return;
        if (img.getAttribute('data-devassistant-plugin-icon') === '1') {
          // React 重绘可能把 src 改回宿主图标而节点与标记仍在：补回机器人图
          if (img.getAttribute('src') !== PLUGIN_LIST_ICON_URI) {
            try {
              img.setAttribute('src', PLUGIN_LIST_ICON_URI);
            } catch {
              /* ignore */
            }
          }
          return;
        }
        const original = img.getAttribute('src') ?? '';
        if (!original) return;
        try {
          img.setAttribute('data-devassistant-original-src', original);
          img.setAttribute('src', PLUGIN_LIST_ICON_URI);
          img.setAttribute('alt', PLUGIN_LIST_NAME);
          img.setAttribute('data-devassistant-plugin-icon', '1');
        } catch {
          /* ignore */
        }
      }

      /** 关掉「插件列表机器人图标」开关时，把改过的 src 还原成宿主自己的图标。 */
      function restorePluginIcons() {
        if (typeof document === 'undefined') return;
        for (const img of Array.from(document.querySelectorAll('img[data-devassistant-plugin-icon="1"]'))) {
          const original = img.getAttribute('data-devassistant-original-src');
          if (original) img.setAttribute('src', original);
          img.removeAttribute('data-devassistant-original-src');
          img.removeAttribute('data-devassistant-plugin-icon');
        }
      }

      function markPluginListDom() {
        try {
          if (typeof document === 'undefined') return;
          if (!pluginListBridgeActive()) {
            restorePluginIcons();
            return;
          }
          for (const node of pluginListNodes()) {
            node.setAttribute('data-devassistant-plugin-row', '1');
            paintPluginIcon(node);
            // 名称：卡片标题来自 meta.title（已经是「小助」）；万一宿主退回包名
            // （例如 locale 解析失败），把只读的包名标题换成界面名。详情页的 `<code data-plugin-name>`
            // 是技术标识，不替换。
            for (const title of Array.from(node.querySelectorAll('button[class*="cardTitle"], h3[class*="detailTitle"], [class*="cardTitle"]'))) {
              if (String(title.textContent ?? '').trim() === PLUGIN_PACKAGE_NAME) title.textContent = PLUGIN_LIST_NAME;
            }
          }
        } catch {
          /* ignore */
        }
      }

      function startPluginListBridge() {
        if (typeof document === 'undefined' || pluginListObserver) return;
        markPluginListDom();
        try {
          pluginListObserver = new MutationObserver(() => {
            if (pluginListTimer) return;
            pluginListTimer = setTimeout(() => {
              pluginListTimer = 0;
              markPluginListDom();
              // 搜索浮层可能刚渲染/更新；跟随同一个 250ms 观察周期隐藏 leader 结果。
              markLeaderSearchRows();
            }, 250);
          });
          pluginListObserver.observe(document.body, { childList: true, subtree: true });
        } catch {
          pluginListObserver = null;
        }
      }

      function stopPluginListBridge() {
        try {
          pluginListObserver?.disconnect?.();
        } catch {
          /* ignore */
        }
        pluginListObserver = null;
        if (pluginListTimer) clearTimeout(pluginListTimer);
        pluginListTimer = 0;
      }

      function apply(ctx) {
        ctxRef = ctx;
        injectStyles();
        applyEntryVisibility();
        seedRangesFromSettings();
        // 0.2.10：启动时先拉一次 badge，尽早拿到 leaders/globalWorkspaceId，
        // 让 leader 会话行与 home 工作区行在首屏就隐藏（之后由现有轮询继续刷新）。
        void badgeData.refresh();
        if (typeof ctx.effect === 'function') ctx.effect(() => installDocumentCapture());
        else installDocumentCapture();
        if (typeof ctx.effect === 'function') ctx.effect(() => installThemeWatcher());
        else installThemeWatcher();
        if (typeof ctx.effect === 'function') ctx.effect(() => { startPluginListBridge(); return () => stopPluginListBridge(); });
        else { startPluginListBridge(); }

        // 左侧栏入口（order 25）
        registerSlot('sidebar.panellist', () =>
          ctx.slots.register(
            { name: 'sidebar.panellist', id: 'devassistant', order: 25, label: () => assistantName() },
            DevAssistantEntryIcon,
          ),
        );
        // 主面板：头部 + 原生对话 + 任务板。声明 session 子槽，供 SessionProvider
        // 把 leader 会话绑定到嵌入的 conversation.content 上。
        registerSlot('main', () =>
          ctx.slots.register(
            {
              name: 'main',
              key: 'devassistant',
              children: {
                'devassistant.chat': { kind: 'single', scope: 'session' },
                // 0.2.9：主面板右侧会话视图；与主对话共用同一套原生聊天组件。
                'devassistant.side': { kind: 'single', scope: 'session' },
              },
            },
            DevAssistantPanel,
          ),
        );
        // 子槽内容：渲染 leader / 右侧会话的原生对话正文（消息流 + 输入框）。
        registerSlot('devassistant.chat', () =>
          ctx.slots.register({ name: 'devassistant.chat' }, NativeLeaderChat),
        );
        registerSlot('devassistant.side', () =>
          ctx.slots.register({ name: 'devassistant.side' }, NativeLeaderChat),
        );
        // 设置页
        registerSlot('settings.section', () =>
          ctx.slots.register(
            { name: 'settings.section', id: 'devassistant', order: 25, label: () => assistantName() },
            DevAssistantSettings,
          ),
        );
        // 会话头部：只有 leader 会话显示工牌 + 胶囊
        registerSlot('conversation.session.header.utilities', () =>
          ctx.slots.register(
            { name: 'conversation.session.header.utilities', id: 'devassistant:session', order: 900 },
            DevAssistantSessionExtras,
          ),
        );

        // 右栏类型 + 标签体
        try {
          const tabs = getService('sidebarRightTabs');
          if (tabs && typeof tabs.register === 'function') {
            tabs.register({
              id: TAB_ID,
              kind: TAB_KIND,
              priority: 'builtin',
              title: () =>
                store.get().snapshot?.scope?.kind === 'project'
                  ? tri('项目详情', 'Project details')
                  : tri('小助工作台', 'Dev Assistant workbench'),
            });
          } else {
            console.warn('[devassistant] 缺少 sidebarRightTabs，右栏工作台不可用');
          }
        } catch (error) {
          console.warn('[devassistant] 注册右栏标签类型失败', error);
        }
        registerSlot('sidebar.right.pane.tab', () =>
          ctx.slots.register(
            {
              name: 'sidebar.right.pane.tab',
              key: TAB_ID,
              // 0.2.9：右栏任务详情内嵌执行会话原生聊天（与 ui-subagent 侧栏聊天同一模式）。
              children: { 'devassistant.workbench.chat': { kind: 'single', scope: 'session' } },
            },
            Workbench,
          ),
        );
        registerSlot('sidebar.right.pane.tab.title', () =>
          ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: TAB_ID }, WorkbenchTabTitle),
        );
        registerSlot('devassistant.workbench.chat', () =>
          ctx.slots.register({ name: 'devassistant.workbench.chat' }, NativeLeaderChat),
        );

        // 0.2.9：主面板驻留。用户停在小助时，若 Client HMR / 重新加载把
        // main 槽卸载（DSH 会把 activePanelId 复位成 null，露出最后一次选中的
        // 普通会话），注册好槽位后立刻把主面板恢复为小助；用户主动切换走则
        // 清掉标记，不干扰正常浏览其他会话。
        if (typeof ctx.effect === 'function') ctx.effect(() => installPanelPinSync());
        else installPanelPinSync();
        const restoreDevAssistantPanel = () => {
          restorePinnedPanel();
        };
        if (typeof ctx.effect === 'function') {
          ctx.effect(() => {
            let disposeSlots;
            try {
              if (typeof ctx.slots.subscribe === 'function') disposeSlots = ctx.slots.subscribe('main', restoreDevAssistantPanel);
            } catch {
              /* ignore */
            }
            restoreDevAssistantPanel();
            const timers = [setTimeout(restoreDevAssistantPanel, 60), setTimeout(restoreDevAssistantPanel, 300), setTimeout(restoreDevAssistantPanel, 1000)];
            return () => {
              try {
                disposeSlots?.();
              } catch {
                /* ignore */
              }
              for (const timer of timers) clearTimeout(timer);
            };
          });
        } else {
          restoreDevAssistantPanel();
        }

        // Alt+Space 小窗
        registerSlot('shell.overlay', () =>
          ctx.slots.register({ name: 'shell.overlay', id: 'devassistant:mini', order: 100 }, MiniWindow),
        );

        if (typeof window !== 'undefined') {
          window.__devassistant = {
            store,
            badgeStore,
            panelData,
            setScope,
            enterScope,
            // 0.2.9：openSession 在小助里改为在右侧打开（不切走主面板）；
            // openSessionInMain 仍保留给「当前 DSH 版本没有原生对话」时的显式兜底。
            openSession: (sessionId, meta) => openSessionInSide(sessionId, meta ?? { title: sessionId }),
            openTask: openTaskSession,
            openLeader: openLeaderSessionInSide,
            closeSide: closeSideSession,
            openSessionInMain,
            openRightbar: openRightbarTab,
            panelPin: () => ({ ...readPanelPin(), active: panelIsActive() }),
            refresh: () => panelData.load(),
            openMini,
            closeMini,
            theme: () => detectDsTheme(),
            applyTheme: () => applyThemeAttribute(),
            // 0.2.5：范围显示开关与入口显隐（可被自动化/真机冒烟脚本调用）
            ranges: () => rangesFromStore(),
            applyRanges,
            applyEntryVisibility,
            openSettings: openSettingsSection,
            markPluginList: markPluginListDom,
          };
        }
      }

      return {
        name: 'dsh-dev-assistant',
        inject: ['slots', 'layout', 'uiWorkspace'],
        apply,
      };
    },
  });
})();
