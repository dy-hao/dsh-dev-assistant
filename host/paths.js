import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 数据目录：<DSH_HOME>/devassistant/（DSH_HOME 缺失时取 ~/.dsh）。
 * 所有文件路径都在这里集中生成，避免其它模块拼路径时越界。
 */
export function resolvePaths(env = process.env, home = os.homedir()) {
  const configured = typeof env?.DSH_HOME === 'string' ? env.DSH_HOME.trim() : '';
  const root = configured ? path.resolve(configured) : path.join(home, '.dsh');
  const base = path.join(root, 'devassistant');
  const homeDir = path.join(base, 'home');
  return {
    root,
    base,
    home: homeDir,
    userFile: path.join(homeDir, 'USER.md'),
    memoryFile: path.join(homeDir, 'MEMORY.md'),
    leadersFile: path.join(base, 'leaders.json'),
    tasksFile: path.join(base, 'tasks.json'),
    settingsFile: path.join(base, 'settings.json'),
  };
}

export function ensureDataDirs(paths) {
  fs.mkdirSync(paths.home, { recursive: true });
  return paths;
}

/** 判断某个路径是否就是全局小助的 home 目录。 */
export function isSamePath(a, b) {
  if (!a || !b) return false;
  try {
    return path.resolve(a) === path.resolve(b);
  } catch {
    return false;
  }
}
