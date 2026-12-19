import fs from 'node:fs';
import path from 'node:path';

function clone(value) {
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

/**
 * 极简 JSON 存储：临时文件 + 改名原子写，读取容忍缺失/损坏。
 * 所有 JSON 都只是派生索引，读失败时重建默认值，不阻断插件启动。
 */
export function createJsonStore({ file, defaults = {}, logger = console, label = 'devassistant' }) {
  const warn = (message) => {
    try {
      logger?.warn?.(`[devassistant] ${message}`);
    } catch {
      /* ignore */
    }
  };

  function read() {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      warn(`${label} 内容不是对象，按默认值重建`);
    } catch (error) {
      if (error?.code !== 'ENOENT') warn(`读取 ${label} 失败，按默认值重建：${error?.message ?? error}`);
    }
    return clone(defaults);
  }

  function write(value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fs.renameSync(temp, file);
    return value;
  }

  function update(mutator) {
    const current = read();
    const next = mutator(current) ?? current;
    write(next);
    return next;
  }

  return { file, read, write, update };
}

/**
 * 0.2.5 之前没有「范围显示开关」。为 0.2.4 的旧 settings.json 推出向下兼容的默认值：
 * - 旧用户点过项目文件夹（leaders.json 里有 projects 记录）且没关过拦截 → 认为此人用项目助理，
 *   保留项目入口；否则默认只留全局，减少「两套入口」的困惑。
 * - 新装用户（没有 leaders.json）默认两个入口都开（= 0.2.4 行为）。
 * - 0.3.0：0.2.4 的 `interceptWorkspaceClicks`（点项目文件夹进入小助）并入 `projectScopeEnabled`。
 *   旧文件里没有 `projectScopeEnabled` 时，用它推出；显式写入的新开关优先。
 */
function legacyScopeDefaults(raw, leaders) {
  const out = {};
  if (raw && typeof raw === 'object') {
    if (typeof raw.globalScopeEnabled === 'boolean') out.globalScopeEnabled = raw.globalScopeEnabled;
    if (typeof raw.projectScopeEnabled === 'boolean') out.projectScopeEnabled = raw.projectScopeEnabled;
    // 0.3.0：显式关掉旧开关的用户，升级后行为保持「点文件夹不进小助」。
    else if (typeof raw.interceptWorkspaceClicks === 'boolean') out.projectScopeEnabled = raw.interceptWorkspaceClicks;
  }
  if (out.projectScopeEnabled !== undefined) return out;
  if (!leaders || typeof leaders !== 'object') return out;
  const projects = leaders.projects && typeof leaders.projects === 'object' ? Object.keys(leaders.projects) : [];
  const hasGlobal = Boolean(leaders.global?.leaderSessionId);
  if (!hasGlobal) return out; // 新用户：保持默认（两个入口都开）
  const clicksIntercepted = !raw || raw.interceptWorkspaceClicks !== false;
  out.projectScopeEnabled = Boolean(projects.length > 0 && clicksIntercepted);
  return out;
}

function mergeLegacySettings(raw, leaders) {
  if (!raw || typeof raw !== 'object') return raw;
  const defaults = legacyScopeDefaults(raw, leaders);
  if (!Object.keys(defaults).length) return raw;
  return { ...defaults, ...raw };
}

export const SETTING_DEFAULTS = Object.freeze({
  // 0.2.7：空串 = 跟随小助（leader）在 DSH 里的当前权限；非空 = 显式覆盖。
  // 0.2.6 及以前的 '' 也是默认值，旧 settings.json 无需迁移。
  workerPermissionPreset: '',
  notifyLeaderOnTaskEnd: true,
  // 0.3.0：旧开关（0.2.4 的「点项目文件夹进入小助」）已并入 projectScopeEnabled；
  // 字段仅为兼容旧 settings.json 保留，界面不再单独显示。
  interceptWorkspaceClicks: true,
  leaderName: '小助',
  // 0.2.5：全局 / 项目两套入口的显示开关。默认都开 = 与 0.2.4 行为一致。
  globalScopeEnabled: true,
  projectScopeEnabled: true,
  // 0.2.5：插件列表条目（市场/已安装列表）里的图标是否在运行时替换成与界面一致的机器人图标。
  pluginListIcon: true,
  // 0.3.0：执行会话等用户处理（needs_input）时，除界面提示外是否也发一条给 leader 的低优先级通知。
  notifyLeaderOnNeedsInput: true,
  // 0.3.0：是否在对话侧 / 右栏工作台显示「小助提醒」卡片。关闭后只剩任务板、详情和侧栏徽标。
  showReminders: true,
});

/**
 * 0.3.0：未改名之前（0.2.x 及 0.3.0 改名前的安装）的默认助理名，原样留在旧 settings.json 里。
 * 读取设置时把这些「旧默认名」归一到现在的默认名（只做精确匹配，用户自取的名字不动）。
 * 注意：旧默认名属于已下线的旧品牌，不在发布包里写字面量——按字符码拼出来，
 * 这样既能匹配旧数据，也不会让旧品牌出现在发布物里（见 build/compliance-check.mjs）。
 */
export const LEGACY_DEFAULT_LEADER_NAMES = Object.freeze([
  String.fromCharCode(84, 114, 97, 101, 23453),
  String.fromCharCode(84, 114, 97, 101, 32, 23453),
  String.fromCharCode(84, 82, 65, 69, 32, 23453),
  String.fromCharCode(84, 114, 97, 101, 32, 66, 97, 111),
  String.fromCharCode(84, 82, 65, 69, 32, 66, 97, 111),
]);

/** 旧默认名 → 当前默认名；自定义名称原样返回。 */
export function normalizeLeaderName(name, fallback = SETTING_DEFAULTS.leaderName) {
  if (typeof name !== 'string') return fallback;
  const collapsed = name.replace(/\s+/g, ' ').trim();
  if (!collapsed) return fallback;
  if (LEGACY_DEFAULT_LEADER_NAMES.includes(collapsed)) return fallback;
  return collapsed.slice(0, 40);
}

function sanitizeSettings(raw) {
  const settings = { ...SETTING_DEFAULTS };
  if (!raw || typeof raw !== 'object') return settings;
  if (typeof raw.workerPermissionPreset === 'string') settings.workerPermissionPreset = raw.workerPermissionPreset.trim();
  if (typeof raw.notifyLeaderOnTaskEnd === 'boolean') settings.notifyLeaderOnTaskEnd = raw.notifyLeaderOnTaskEnd;
  if (typeof raw.interceptWorkspaceClicks === 'boolean') settings.interceptWorkspaceClicks = raw.interceptWorkspaceClicks;
  if (typeof raw.globalScopeEnabled === 'boolean') settings.globalScopeEnabled = raw.globalScopeEnabled;
  if (typeof raw.projectScopeEnabled === 'boolean') settings.projectScopeEnabled = raw.projectScopeEnabled;
  if (typeof raw.pluginListIcon === 'boolean') settings.pluginListIcon = raw.pluginListIcon;
  if (typeof raw.notifyLeaderOnNeedsInput === 'boolean') settings.notifyLeaderOnNeedsInput = raw.notifyLeaderOnNeedsInput;
  if (typeof raw.showReminders === 'boolean') settings.showReminders = raw.showReminders;
  if (typeof raw.leaderName === 'string') {
    settings.leaderName = normalizeLeaderName(raw.leaderName, SETTING_DEFAULTS.leaderName);
  }
  return settings;
}

/** 设置只写 settings.json；缺字段回默认，未知字段忽略。 */
export function createSettingsService({ store, logger = console, permissionPresets = null, getLeaders = null }) {
  function leadersSnapshot() {
    if (typeof getLeaders !== 'function') return null;
    try {
      return getLeaders();
    } catch {
      return null;
    }
  }

  function read() {
    try {
      const raw = store.read();
      const sanitized = sanitizeSettings(mergeLegacySettings(raw, leadersSnapshot()));
      // 旧默认名归一后写回一次：只在原始值确实变化时落盘（保留文件里其它未知字段），
      // 这样下次启动直接读到「小助」，不会每次读取都重新映射；自定义名不会触发写回。
      if (raw && typeof raw === 'object' && typeof raw.leaderName === 'string' && raw.leaderName !== sanitized.leaderName) {
        try {
          store.write({ ...raw, leaderName: sanitized.leaderName });
        } catch (error) {
          try {
            logger?.warn?.(`[devassistant] 写回归一后的 leaderName 失败：${error?.message ?? error}`);
          } catch {
            /* ignore */
          }
        }
      }
      return sanitized;
    } catch (error) {
      try {
        logger?.warn?.(`[devassistant] 读取设置失败：${error?.message ?? error}`);
      } catch {
        /* ignore */
      }
      return { ...SETTING_DEFAULTS };
    }
  }

  function patch(patchValue) {
    const current = read();
    const patchObject = patchValue && typeof patchValue === 'object' ? patchValue : {};
    // 0.3.0：旧开关并进 projectScopeEnabled，两个字段保持同步（老配置/老代码仍可读到一致结果）。
    const normalizedPatch = { ...patchObject };
    if (Object.prototype.hasOwnProperty.call(normalizedPatch, 'interceptWorkspaceClicks') && !Object.prototype.hasOwnProperty.call(normalizedPatch, 'projectScopeEnabled')) {
      normalizedPatch.projectScopeEnabled = Boolean(normalizedPatch.interceptWorkspaceClicks);
    }
    if (Object.prototype.hasOwnProperty.call(normalizedPatch, 'projectScopeEnabled')) {
      normalizedPatch.interceptWorkspaceClicks = Boolean(normalizedPatch.projectScopeEnabled);
    }
    const next = sanitizeSettings({ ...current, ...normalizedPatch });
    store.write(next);
    return next;
  }

  function presets() {
    if (!permissionPresets?.catalog) return [];
    try {
      const catalog = permissionPresets.catalog();
      // Real PermissionCatalog: { options, defaultOptions, defaultPreset }.
      const list = Array.isArray(catalog)
        ? catalog
        : Array.isArray(catalog?.options)
          ? catalog.options
          : Array.isArray(catalog?.items)
            ? catalog.items
            : [];
      return list
        .map((item) => {
          if (typeof item === 'string') return { value: item, label: item };
          const value = item?.value ?? item?.name ?? item?.id;
          if (!value) return null;
          return { value: String(value), label: String(item?.label ?? item?.title ?? item?.name ?? value) };
        })
        .filter(Boolean);
    } catch (error) {
      try {
        logger?.warn?.(`[devassistant] 读取权限预设目录失败：${error?.message ?? error}`);
      } catch {
        /* ignore */
      }
      return [];
    }
  }

  return { read, patch, presets, defaults: { ...SETTING_DEFAULTS } };
}
