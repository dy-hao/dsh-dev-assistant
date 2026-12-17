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
 * 显式写在 settings.json 里的开关优先（sanitizeSettings 覆盖这里）。
 */
function legacyScopeDefaults(raw, leaders) {
  const out = {};
  if (raw && typeof raw === 'object') {
    if (typeof raw.globalScopeEnabled === 'boolean') out.globalScopeEnabled = raw.globalScopeEnabled;
    if (typeof raw.projectScopeEnabled === 'boolean') out.projectScopeEnabled = raw.projectScopeEnabled;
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
  interceptWorkspaceClicks: true,
  leaderName: '小助',
  // 0.2.5：全局 / 项目两套入口的显示开关。默认都开 = 与 0.2.4 行为一致。
  globalScopeEnabled: true,
  projectScopeEnabled: true,
  // 0.2.5：插件列表条目（市场/已安装列表）里的图标是否在运行时替换成与界面一致的机器人图标。
  pluginListIcon: true,
});

function sanitizeSettings(raw) {
  const settings = { ...SETTING_DEFAULTS };
  if (!raw || typeof raw !== 'object') return settings;
  if (typeof raw.workerPermissionPreset === 'string') settings.workerPermissionPreset = raw.workerPermissionPreset.trim();
  if (typeof raw.notifyLeaderOnTaskEnd === 'boolean') settings.notifyLeaderOnTaskEnd = raw.notifyLeaderOnTaskEnd;
  if (typeof raw.interceptWorkspaceClicks === 'boolean') settings.interceptWorkspaceClicks = raw.interceptWorkspaceClicks;
  if (typeof raw.globalScopeEnabled === 'boolean') settings.globalScopeEnabled = raw.globalScopeEnabled;
  if (typeof raw.projectScopeEnabled === 'boolean') settings.projectScopeEnabled = raw.projectScopeEnabled;
  if (typeof raw.pluginListIcon === 'boolean') settings.pluginListIcon = raw.pluginListIcon;
  if (typeof raw.leaderName === 'string') {
    const name = raw.leaderName.replace(/\s+/g, ' ').trim().slice(0, 40);
    settings.leaderName = name || SETTING_DEFAULTS.leaderName;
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
      return sanitizeSettings(mergeLegacySettings(store.read(), leadersSnapshot()));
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
    const next = sanitizeSettings({ ...current, ...(patchValue && typeof patchValue === 'object' ? patchValue : {}) });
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
