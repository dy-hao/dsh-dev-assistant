/**
 * 插件展示元数据（0.2.5）。
 *
 * 背景：DSH 「插件」页面卡片的标题/描述来自包内 `locale/*.json` 的 `meta`
 * （`readPluginMeta` → locale 词典，缺省回退 package.json），图标来自
 * `package.json` 的 `icon` 或 `exports["./icon"]`（单色 `icon.svg`）；而小助
 * 面板/工牌里是「深色底 + 浅蓝屏」的机器人 BotGlyph。列表里的线框图标与界面
 * 的机器人图标因此看起来不一样。Client 会在插件卡片/详情页上把该图标换成机器
 * 人图标；本模块的 `PLUGIN_LIST_ICON_SVG` 是同一张机器人图的原文，供
 * `GET /api/devassistant/icon` 返回，便于核对与外部使用。
 */
export const PLUGIN_NAME = '小助';

/** 与 client.js 的 BotGlyph 同形同色的机器人图标（32x32）。 */
export const PLUGIN_LIST_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="32" height="32">' +
  '<rect x="4" y="6" width="24" height="20" rx="5" fill="#1e293b"/>' +
  '<rect x="7" y="10" width="18" height="9" rx="2" fill="#60a5fa"/>' +
  '<rect x="10" y="12.5" width="3" height="4" rx="0.6" fill="#f8fafc"/>' +
  '<rect x="19" y="12.5" width="3" height="4" rx="0.6" fill="#f8fafc"/>' +
  '<rect x="11" y="21.5" width="10" height="2" rx="1" fill="#0f172a"/>' +
  '<rect x="14" y="2.5" width="4" height="3.5" rx="1.4" fill="#1e293b"/>' +
  '<circle cx="16" cy="2.2" r="1.3" fill="#60a5fa"/>' +
  '</svg>';
