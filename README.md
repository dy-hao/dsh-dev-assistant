# 小助（Dev Assistant）

**DSH（DeepSeek Harness Desktop）个人开发助理插件**：用户说一句白话，小助理解后拆成任务、写出自包含的执行提示词，在对应项目里新建**普通 DSH 会话**执行，并在工作台里展示任务、产物与结果。

- 包名：`dsh-dev-assistant`
- 仓库：[github.com/dy-hao/dsh-dev-assistant](https://github.com/dy-hao/dsh-dev-assistant)
- 界面名：小助（中文）/ Dev Assistant（英文）
- 当前版本：**0.3.0**（2026-12-18）
- 许可证：MIT（见 [LICENSE](./LICENSE)）
- 运行环境：DSH Desktop 2.0.18 / DSH 包 0.2.1-rc.2（已按该版本核对）；Node.js ≥ 20（仅开发与测试用）
- 运行时依赖：无。不安装、不打包任何第三方 npm 包，目录内没有 `node_modules`。

> **0.3.0 说明**：本版本完成了去商标更名、补齐 MIT 许可证与包元数据、代码/素材来源审计，并把旧的内部标识（工具名、路由、数据目录、DOM 属性、全局调试对象、CSS 命名空间等）统一迁移到新标识。旧版数据目录不会自动迁移，详见[升级与数据迁移](#升级与数据迁移)。

## 商标与免责声明

- 本项目是**独立开源项目**，**不是 DeepSeek、DSH 或 TRAE 的官方产品**，与 DeepSeek 及其关联公司、TRAE 的权利人**均无关联、合作、赞助或背书关系**。
- 「TRAE」等名称与商标归其各自权利人所有。本项目与 TRAE 无任何关联、合作或授权关系，不包含其商标标识、图片素材或专有代码；本项目也**不声称**「官方」「正版」或获得任何第三方授权。
- 「小助 / Dev Assistant」是中性项目名称，不代表任何第三方。旧版使用的名称已从 0.3.0 的发布物和用户可见文案中移除。
- 本项目改编的少量 DSH 开源代码（MIT）已按许可证要求署名，见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。

## 功能

- **两个范围**：全局助理管理所有项目、记忆跨项目共享；项目助理只服务当前项目、只读本项目。
- **白话拆任务**：leader（小助）默认只读、负责理解、检索、拆解和派活；真正改代码/跑命令交给普通执行会话。只读是首次安装时的安全默认，用户仍可在小助会话里手动切换权限。
- **原生聊天**：主面板嵌入 DSH 原生对话（markdown、工具调用、审批/提问、附件、`@` 提及、`/` 命令、模型选择、停止生成等由 DSH 提供）。
- **任务工作台**：任务卡、状态、精简「理解」、摘要、产物、会话框、取消；在主面板内可用右侧会话视图查看执行会话。
- **右侧栏工作台**：在 leader 原生会话里显示工牌、任务胶囊和右栏任务详情（内嵌执行会话原生聊天）。
- **记忆**：全局 `USER.md` / `MEMORY.md`、项目 `MEMORY.md`、每日日志。
- **入口可隐藏**：可隐藏侧栏「小助」入口或点项目文件夹进入项目小助；全部隐藏时仍可在设置中恢复（`Ctrl+Shift+Alt+G` 直达设置节）。
- **插件列表图标**：已安装/市场列表里的本插件条目可替换为界面同款机器人图标（可在设置关闭）。
- **快速小窗**：`Alt+Space`（被系统截获时用 `Ctrl+Alt+Space`）打开，Enter 发送、Esc 关闭。

## 安装

要求：DSH Desktop 2.0.18 / DSH 包 0.2.1-rc.2（按该版本核对）。插件是纯 JavaScript，无构建步骤、无运行时依赖。

1. 从插件市场安装 `dsh-dev-assistant`（界面名「小助」）；或解压发布包后，用 DSH `plugin_manager` 的 `install_bundle` 安装到 `desktop` profile，`target` 指向解压目录（**不要手写 profile 文件**）。
2. **从托盘彻底退出 DSH Desktop 再重新打开**。Host 会缓存已导入（以及首次失败）的模块，只刷新页面不会加载新的 Host 代码；Client 模块也缓存在当前页面里。
3. 重启后确认：
   - Host 行 `include:devassistant` 的 `fiberPhase` 为 `active`
   - Client 槽位：`sidebar.panellist` 的 `devassistant`、`main` 的 `devassistant`（含子槽 `devassistant.chat` / `devassistant.side`）、`settings.section` 的 `devassistant`、`conversation.session.header.utilities` 的 `devassistant:session`、`shell.overlay` 的 `devassistant:mini`
   - 右侧栏标签类型 `devassistant-workbench`（id `devassistant:workbench`，含子槽 `devassistant.workbench.chat`）

卸载：调用 `plugin_manager` 的 `remove_bundle`（目标 `dsh-dev-assistant`），重启 Desktop。数据目录 `<DSH_HOME>/devassistant/` 可保留或手动删除。

### 从 0.2.x 升级

0.3.0 同时改了**包名**、**插件 id**、**工具名**、**路由**和**数据目录**，因此：

1. 先移除旧版插件条目（旧包名与旧插件 id 都不是 `dsh-dev-assistant` / `devassistant`），再安装 0.3.0；
2. 参考下一节迁移旧数据目录；不迁移也不会丢数据，旧目录只是不再被新版读取；
3. 重启 DSH Desktop。

## 升级与数据迁移

- **数据目录**：0.3.0 使用 `<DSH_HOME>/devassistant/`（`DSH_HOME` 缺失时是 `~/.dsh/devassistant/`）。旧版使用 `<DSH_HOME>/` 下以旧包短名命名的目录，**新版不会读取、写入或删除它**，也不会自动迁移。
- **迁移数据**：0.3.0 **不会自动迁移**。需要保留旧数据时，请先退出 DSH Desktop，把旧数据目录（旧版在 `<DSH_HOME>/` 下以旧包短名命名的那个目录）完整复制到 `<DSH_HOME>/devassistant/`，不要删除原目录；如果目标目录已存在，先备份再合并。
- **设置键**：`settings.json` 的键名没有改名（`leaderName`、`workerPermissionPreset`、`notifyLeaderOnTaskEnd`、`interceptWorkspaceClicks`、`globalScopeEnabled`、`projectScopeEnabled`、`pluginListIcon`），只是 `leaderName` 的默认值改为「小助」。
- **DSH 会话**：执行会话、leader 会话以及 DSH 自己的会话存储都不受改名影响；`leaders.json` 里的 sessionId 仍然指向原会话。迁移 `leaders.json` 后，旧 leader 会话会继续被新版接管并可正常显示。

## 目录

```text
dsh-dev-assistant/
  package.json              # 包元数据、exports、dsh.bundle.patch、dsh.client
  cordis.patch.yml          # 插入 Host 行 id: devassistant, name: dsh-dev-assistant
  entry.js                  # apply(ctx)、inject（Host 入口）
  index.js                  # 兼容旧入口路径的薄转发
  host/*.js                 # paths / store / leaders / tasks / tools / memory / routes / prompt / extract / meta
  client.js                 # ModuleLoader 单文件 Client（无构建步骤）
  icon.svg                  # 24×24 线框图标
  locale/{zh,en}.json       # 界面文案
  LICENSE                   # MIT
  THIRD_PARTY_NOTICES.md    # 第三方署名与许可证文本
  test/host/*.test.js       # Host node:test，无第三方依赖
  test/client/*.test.js     # Client 回归
```

## 数据目录

`<DSH_HOME>/devassistant/`（`DSH_HOME` 缺失时取 `~/.dsh/devassistant/`）：

- `leaders.json`：`{ global: { leaderSessionId, workspaceId }, projects: { [workspaceId]: { leaderSessionId } } }`
- `tasks.json`：任务索引（`{ version: 1, tasks: [] }`）；每条任务含 `title`、`understanding`、`promptHash`、`workerSessionId`、`status`、`lastSummary`、`deliverables` 等
- `settings.json`：界面设置（见[设置](#设置)）
- `home/USER.md`：用户长期偏好（全局角色）
- `home/MEMORY.md`：跨项目记忆（全局角色）
- `projects/<workspaceId>/MEMORY.md`：项目记忆（项目角色）
- `daily/YYYY-MM-DD.md`：每日日志（两个角色；`task_create` 也会自动追加一行）

所有 JSON 都是插件侧索引：写入用临时文件 + 改名；读取容忍缺失/损坏；启动与面板刷新时用 `sessionController.list` / `inspect` 对账。执行会话的日志始终是事实来源。

## Host 能力

### 路由（`/api/devassistant/`）

| 路径 | 方法 | 请求 | 响应要点 |
| --- | --- | --- | --- |
| `snapshot` | POST | `{ scope: {kind:'global'} \| {kind:'project', workspaceId} }` | `scope`、`enabled{globalEnabled,projectEnabled,enabled}`、`leaders{global,projects[]}`、`leader{sessionId,running,error}`、`project`、`conversation`、`tasks`、`settings`、`presets`、`counts`、`capabilities`、`globalWorkspaceId`、`workspaces` |
| `send` | POST | `{ scope, text }` | `{ ok, leaderSessionId }`，调用 `prompt(mode:'queue')` |
| `settings` | POST | `{ patch? }` | `{ ok, settings, presets, enabled }` |
| `task` | POST | `{ taskId, action:'cancel' }` | `{ ok, taskId }` |
| `badge` | POST | 无 | `{ unread, running, needsInput, total, globalWorkspaceId, leaders{global,projects[]}, workspaces }` |
| `plugin-meta` | GET | `?pluginId=dsh-dev-assistant` | `{ ok, packageName:'dsh-dev-assistant', version, description }`；别的插件 id → 404 |
| `icon` | GET | 无 | 机器人图标 SVG（与界面 BotGlyph 同形），`image/svg+xml` |

错误统一为 `{ ok:false, error:{ code, message } }`；`bad-request` → 400、`workspace-not-found`/`task-not-found` → 404、`unavailable` → 503。

### 调度工具（只装在 leader agent 作用域）

`devassistant_workspace_list`、`devassistant_session_search`、`devassistant_session_read`、`devassistant_task_create`、`devassistant_task_list`、`devassistant_task_followup`、`devassistant_task_cancel`、`devassistant_memory`（两个角色都是 8 个工具）。

- 项目小助传别的 `workspaceId` 会被拒绝；全局小助必须明确 `workspaceId`。
- `devassistant_memory`：全局角色可读写 `user` / `memory` / `daily`；项目角色可读写 `project` / `daily`，默认 `project`；全局角色传 `scope:"project"` 会被拒绝，避免写错项目文件。
- `task_create` 一次 1..8 个任务：`create({workspaceId})` → 先记索引 → `rename` →（权限：设置页显式预设优先；为空时继承 leader 当前权限，读不到则回退 DSH 默认并返回 warnings）→ `prompt([{type:'text',text}], 'queue')` → 逐项返回成功/失败与原因。每项输入 `title`、`prompt` 和 `understanding`（对这条任务的 2–3 句精简理解，显示在任务看板「理解」一行）；`understanding` 缺失时 Host 会从实际 `prompt` 的「目标 / 验收标准」字段提取，绝不整段展示原始提示词。先记索引是为了不漏掉执行会话过快结束的 `turn/end`；每个新任务还会往当日日志追加一行。
- `task_followup` 走 `agents.get(...).followup/steer`，消息带 `source:{kind:'devassistant-task'}`；会话不在线时先 `resolveAgent`。
- `session_search` / `session_read` 遵守项目边界；路径比较按 workspace 的 cwd。
- 工具用 DSH 的 `output { schema, render }` 合同，失败通过抛错表达；只注册在 leader 的 agent 作用域。
- 提示词要求 leader 先读相关记忆与历史会话再派活，结束后按「已完成 / 进行中 / 未开始」三类汇报。

### 权限边界

- 小助会话的**初始**安全策略：优先 `permissionPresets.set(session, 'read-only')`；如果部署没有 `read-only` 预设（DSH 默认预设目录里只有 `workspace-write` 和 `danger-full-access`），直接追加已知事件 `sandbox/mode: read-only`，并用 `approval.setPolicy(agent, 'never')` 固定审批不请求。
- **初始策略只应用一次**：按「leader 会话 × 当前 Host 进程」计，只有首次安装该小助会话时写入。之后面板的 `/snapshot` 轮询、`leaders.ensure`、`announce`、`agent/created` 以及同一会话恢复出的新 agent 都不会再写 `permissionPresets` / `sandbox/mode` / `approval/policy`，也不会重复 dispose 并重装提示词/工具（同一在线 agent 已安装且未失效时直接跳过）。因此用户在小助会话里手动切到「完全权限」「工作区内修改」或任意组合后，权限会保持到 Host 进程结束或插件重载；新的 Host 进程会重新应用一次默认只读 + 审批 `never`。详见[已知限制](#已知限制)。
- 交互式工具用 `agent.ctx` 上的 `tools.guard` 控制（不是 `tools.restrict`：guard 能覆盖由 preset 注册的工具，也不依赖工具名是否在全局层）。只精确放行 DSH 0.2.1-rc.2 实际提供的提问工具 `ask_user_question`；`request_approval` / `confirm_action` 以及 `ask_user` / `user_questions` / `request_user_input` 继续拒绝。审批在首次安装时由 `approval.setPolicy(agent, 'never')` 设为不请求，插件不自动批准后续任何审批；提问走 `userQuestions` 服务，不是审批。
- 执行会话：权限 = 设置里的 `workerPermissionPreset`；**默认为空 = 跟随小助（leader）会话在 DSH 里当前实际生效的权限**（预先设的 `workerPermissionPreset` 非空则覆盖）。继承的是沙箱模式 + 审批策略这两个旋钮：完全权限 → 完全权限、工作区内修改 → 工作区内修改、只读 → 只读。小助是 `custom` 组合（例如 `danger-full-access` + 审批 `never`，与任何已配置预设都不匹配）时，不再按旧的 `permission/preset` 事件名去调用 `permissionPresets.set`，而是把实际的 `sandbox/mode` 和 `approval/policy` 事件写到新会话；`permissionPresets.set` 不存在、预设名已失效或调用失败时也回退到同一事件写入路径。读不到 leader 权限时回退 DSH 默认并把警告放进 `task_create` 结果的 `warnings`，不阻断任务创建。插件不自动批准任何审批。
- 插件不执行模型输出的命令，不访问外部服务，不读写浏览器登录态。

### 真机验证（0.3.0 权限修复）

1. 用修复后的代码替换/重新安装插件，**完全退出并重启 DSH Desktop**。Host 模块有缓存，刷新页面或只重载插件不够；仅更新 Client 也不会加载新的 Host 代码。
2. 打开「小助」leader 会话，把会话权限切到「完全权限」或「工作区内修改」，持续观察至少 10–20 秒（面板约每 2.5 秒轮询 `/snapshot`）。权限应保持不变，不再跳回只读或显示为意外的 `custom`。
3. 在插件设置里把「执行会话权限预设」留空（跟随小助当前权限），从 leader 派发一个任务；打开 worker 会话确认其权限与小助当前实际生效的沙箱/审批一致，并且可以写入。再把设置改为某个显式预设，确认显式预设仍优先。
4. 重启 Desktop 后确认小助默认回到只读 + 审批 `never`（每个 Host 进程首次安装仍应用安全默认）。

### 对话投影与任务摘要

- `textOf` 只取用户可见的 `text` 内容块：跳过 `kind` / `type` 为 `reasoning`、`tool-call` 等非文本块。因此 Host 的对话投影（回退主面板、Alt+Space 小窗）、`lastSummary` 和任务卡摘要不会把 assistant 的内部思考当作正文。
- 原生聊天里的思考过程由 DSH 自己的 `ReasoningRow` 负责折叠，Host 不参与渲染。

### 任务状态机

`running → needs_input → running → done | failed | cancelled`

- `turn/end`：`completed→done`；`aborted`→`cancelled`；其余（`error`、`max-tokens`、`blocked`、`forked`…）→`failed` 并保留原因。
- `approval/request` / `user-questions/request` 只观察计数并原样 `next()`；会话从 `{agent:{id}}` 识别。`needs_input` 不唤醒小助。
- 只有小助发起的那一轮结束（`pendingReport === true`）才唤醒，1.5s 窗口内合并为一条通知；`source.kind='devassistant-task'` 不被接受时退回 `runtime-context` 的 notice；同一结果只报告一次。
- 对账：会话不存在 → `failed`；会话空闲但索引仍 `running` → 读日志收尾（30s 宽限，`snapshot` 每 3s 最多对账一次），避免幽灵运行中。

## Client

主面板是**插件自绘外壳 + 嵌入的 DSH 原生对话 + 任务板**：

- `sidebar.panellist`：id `devassistant`、order 25、label 取助理名称、自绘机器人图标 + 未读红点（5s 轮询 `badge`）。点击由文档捕获接管：设置全局范围并 `layout.selectPanel('devassistant')`。全局入口隐藏时，侧栏这一条用 `html[data-devassistant-global-hidden]` + CSS 隐藏。
- 点左侧项目文件夹：匹配 `[data-row-key^="workspace:"]` 后设置该项目范围并 `layout.selectPanel('devassistant')`；不阻止宿主自己的展开/收起，文件夹里的原生会话列表仍然可用，行内按钮不触发。项目入口隐藏时，只保留宿主原生展开/收起。
- 全局 / 项目的 leader 会话行、全局 home 工作区行默认隐藏（仅 CSS + 数据标记，不删会话/任务）；全界面只保留侧栏「小助」与项目文件夹行两个入口。执行会话与其他普通会话照常显示、可点。
- `main` 的 key `devassistant`：插件自绘外壳——头部（名称/范围/任务计数/「打开原对话」）+ **leader 会话的原生聊天** + 右侧任务板；打开任务/原对话时在任务板右侧再多一列**右侧会话视图**，不切走主面板。
  - 主槽声明 session 作用域的子槽 `devassistant.chat`（leader）与 `devassistant.side`（右侧会话），面板分别用 `sessions.retain(leaderSessionId, { source: 'devassistant' })` / `sessions.retain(sideSessionId, { source: 'devassistant-side' })` 持有会话，并用 `SessionProvider` 绑定给子槽。
  - 子槽内调用 `renderFactorySlot('conversation.content', { variant: 'embedded', ... }, { slots: { views: FixedChatConversationView } })`，直接复用 DSH 原生的消息流与输入框（`renderSlot('conversation.session', { view: 'chat' })`）。这段嵌入桥来自 DSH 的 MIT 开源实现，署名见 `THIRD_PARTY_NOTICES.md`。
  - 聊天区自带 DSH 原生能力：markdown 渲染、代码块与复制、工具调用/推理过程、附件上传、`@` 提及、`/` 命令、模型选择、生成中停止、审批/提问卡片、消息复制/重试/重新生成、流式输出与滚动、排队/插话等（以当前 DSH 版本的原生 Chat 为准）。
  - **思考过程默认收起**：assistant 的 reasoning 由 DSH 原生 Chat 的 `ReasoningRow` 渲染，初始化折叠，点击展开；普通回答由独立的 AssistantMarkdown 渲染，不混入。
  - **任务理解 + 会话框**：任务卡与右栏任务详情显示「理解」块：优先用 Host 保存的 `task.understanding`，缺失时从 leader 对话里提到任务标题的句子兜底，再退回任务标题；不在前端编造。下方是「会话框」卡片，点击在主面板右侧打开该执行会话。`data-devassistant-understanding` / `data-devassistant-sessionbox` 可用于 DOM 核对。
  - **右侧会话视图**：`.devassistant-body.has-side` 时布局为「主对话 | 任务板 | 右侧会话」三列；右侧头部显示会话标题/状态/关闭按钮（`data-devassistant-side`、`data-devassistant-side-native` 等）。重复点同一会话复用 retain，不重新挂载；关闭右侧后回到任务板。
  - 兼容回退：如果当前 DSH 缺少 `sessions` 服务、`conversation.content` Factory 或标准 props，主对话退回 `snapshot.conversation` 文本投影 + 简单输入框（功能不完整，仅供兜底）；右侧会话视图显示不可用说明和显式兜底按钮。
- **右栏工作台**：`sidebarRightTabs` 类型 `devassistant-workbench`（id `devassistant:workbench`）、`sidebar.right.pane.tab` / `.title`；`devassistant:workbench` 声明子槽 `devassistant.workbench.chat`。任务详情保留理解/会话框/摘要/产物/取消，并内嵌执行会话原生聊天；右栏折叠或主区已打开同一会话时不挂第二个 root。
- leader 原生会话：`conversation.session.header.utilities` 里显示工牌与任务胶囊；胶囊点击按面板状态选择右侧会话或右栏工作台。
- 主题同步：自绘界面只通过 DSH 的 `--dsw-*` token 取色，回退色写在 `body`；监听 `body[data-ds-dark-theme]`、`html[data-ds-theme-source]`、`html.style.colorScheme` 与 `prefers-color-scheme`，实时更新 `html[data-devassistant-theme]`。
- 调试面：`window.__devassistant` 暴露 store 与打开会话/面板等入口；`data-devassistant-*` 可用于 DOM 核对。CSS 命名空间为 `.devassistant-*` / `--devassistant-*`。

## 设置

| 设置项 | 键 | 默认 | 说明 |
| --- | --- | --- | --- |
| 助理名称 | `leaderName` | `小助` | 显示在侧栏、工牌和右栏工作台；也会成为 leader 会话/全局工作区的标题 |
| 显示「全局助理」入口 | `globalScopeEnabled` | `true` | 侧栏入口；关闭后全局入口、全局工作区和全局 leader 会话都不显示（数据保留） |
| 显示「项目助理」入口 | `projectScopeEnabled` | `true` | 点项目文件夹是否进入项目小助；关闭后恢复普通展开/收起（数据保留） |
| 插件列表机器人图标 | `pluginListIcon` | `true` | 把插件列表/市场里的本插件条目图标换成界面同款机器人 |
| 执行会话权限预设 | `workerPermissionPreset` | `''` | 空 = 跟随小助当前权限；非空 = 显式覆盖 |
| 任务结束后让小助汇总 | `notifyLeaderOnTaskEnd` | `true` | 任务完成/失败时唤醒小助汇总 |
| 点项目文件夹进入小助 | `interceptWorkspaceClicks` | `true` | 0.2.4 时代的旧开关，仍保留在设置页；与 `projectScopeEnabled` 共同影响文件夹点击 |

## 开发与测试

- 语法检查：`npm run check`（等价于 `package.json` 里的 `node --check` 命令）
- 测试：`npm test`（`node --test test/host/*.test.js test/client/*.test.js`），当前 **119** 个用例全部通过。
- 测试只用 Node 内置模块，无第三方测试依赖；用例覆盖 Host 路由/任务/工具/存储/提示词/安装，以及 Client 的槽注册、右侧会话、面板驻留与隐藏规则。

## 许可证与合规

- 本项目以 **MIT** 许可证发布，版权人为 `dsh-dev-assistant contributors`；全文见 [LICENSE](./LICENSE)。
- 改编自 DSH 开源代码的部分按 MIT 要求署名并附许可证文本，见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
- `icon.svg` 与界面中的机器人图形为本项目原创几何图形；未使用第三方图标库或素材。
- 发布包不含 `test/` 等开发文件；`package.json` 的 `files` 白名单已列出实际分发内容。

## 已知限制

- 右栏是会话作用域的：小助主面板活跃时不能挂载 DSH 原生右栏，因此主面板内使用自己的右侧会话视图。
- 隐藏 leader 会话行与全局工作区行依赖 DSH 侧栏的稳定 DOM 标记（`data-row-key` 等）；宿主改版时可能失效，但不会删除会话或任务。
- 原生对话嵌入依赖 DSH 的 `conversation.content` Factory、`SessionProvider`、`sessions.retain` 与槽位约定；DSH 升级可能要求同步调整。缺少这些能力时退回文本投影。
- 插件列表图标桥依赖宿主 `data-plugin-package` / `data-plugin-detail` 标记，失效时只是不替换图标。
- 小窗是文本投影的快速输入，不是完整原生聊天。
- 小助的初始只读 + 审批 `never` 按「leader 会话 × Host 进程」只应用一次；用户手动切换的权限不会持久化到插件设置，重启 DSH Desktop（或重载插件、换了 Host 进程）后会重新应用一次安全默认，需要在会话里重新切换。面板轮询、`ensure`、`announce` 在同一个 Host 进程内不会再改动用户已选的权限。
