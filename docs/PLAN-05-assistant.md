# PLAN-05：全局助手 Assistant（可开关的个人协调 Bot）

> 目标：在零修改 `@agegr/pi-web` 上游源码、依赖和 `.next` 构建产物的前提下，为 `pi-web-desktop` 增加可开关的全局助手 **Assistant（中文：助手）**——拥有持续自动压缩的主对话、原生旁聊、分层可控的本地记忆、任务拆解与普通 `pi-web` Worker 会话双向接力调度、主进程常驻定时任务以及分级系统通知；同时完全不替代日常手动开启的 `pi-web` 开发会话。
> 约束：严格遵循 `AGENTS.md`——上游零侵入、桌面独立实现、版本化 JSON 原子持久化、支持环境变量独立关闭（`PI_WEB_DESKTOP_DISABLE_ASSISTANT=1`）和运行时 `compat.ts` 自动降级。
> 上游实证基线：本机 `@agegr/pi-web` **v0.25.0** / `@earendil-works/pi-coding-agent` **v1.11.0** / `@earendil-works/pi-mcp` **v1.11.0**。

配套：[上游兼容性清单](development/pi-web-compatibility.md) · [PLAN-01 独立输入工作区](PLAN-01-independent-input-workspace.md) · [PLAN-03 顶部栏重设计](PLAN-03-topbar-tabs-delivery.md) · [PLAN-04 左侧对话分组筛选](PLAN-04-sidebar-folder-scope.md)

---

## 一、核心定位与已确认产品决策

Assistant 是定位类似 Bot 的**可选个人协调层**，不是开发入口，也不替代用户日常手动开启的 `pi-web` 会话。关闭 Assistant 时，普通多页签、分屏、Sidebar Scope、后台任务与系统通知 **100% 照常运行**。

| # | 决策项 | 已确认结论 |
| --- | --- | --- |
| 1 | 交互入口形态 | **方案 A**：开启后在顶部页签栏最左侧挂载专属固定页签（`kind: "assistant"`，锁定下标 `0`、禁止关闭、可参与现有 Split Tree 分屏，例如左助手右 Worker 对照）；关闭后立即隐藏并停用调度与控制服务，且无损还原普通页签分屏布局。 |
| 2 | 实例架构 | **单 `pi-web` 实例 + 受信任专属目录**（`<dataDir>/assistant-workspace/.pi/`）：零额外 Next.js 服务进程，节省 150~300MB RAM，原生复用主服务模型与登录态。 |
| 3 | 模型配置 | 直接复用 `pi-web` 已接入模型与 OAuth 状态；支持在「设置 → 助手」中选择「跟随默认」或「指定模型 + Thinking Level」（对齐 `pi-web` subagent 配置体验），修改后运行时热同步到存活主对话。 |
| 4 | 合规与隔离边界 | 按个人本地电脑/个人项目场景设计，**不**做双进程物理隔离与脱敏审批拦截；专注**逻辑隔离**（助手提示词/扩展/记忆仅在 `assistant-workspace` 生效，绝不污染手动开发项目；扩展自身 `.pi/**` 全模式禁止模型直接改写）。 |
| 5 | 确认交互与权限 | **零额外审批 UI / 看板窗口**，全部在助手对话内自然确认。设置页提供三档权限：**`auto`（全自动）** / **`smart`（智能询问，默认，保留全量内置工具与全局 Skills 灵活性，由提示词引导模型按风险询问并委派重活）** / **`ask`（派发、定时、工作区外写文件及 `bash`/`powershell` 前强制跨用户轮次两阶段确认）**。 |
| 6 | 命名与称呼 | 内部模块统一命名为 `assistant`；默认显示名英文 **`Assistant`** / 中文 **`助手`**；设置页支持自定义称呼（Display Name），强制锁定固定页签标题（不被网页 `document.title` 覆盖）并同步提示词身份。 |
| 7 | 会话形态 | **1 个持续存在、自动压缩的主对话（Main Session）**（`auto-compaction` + 压缩前后无死锁记忆沉淀）；独立话题可直接用 **`pi-web` 原生旁聊（Side Chat）** 或助手目录内新建普通对话。 |
| 8 | Worker 管理与接力 | 助手派发的 Worker 就是**普通 `pi-web` 界面可见会话**（非用完即走的临时子代理）；按三级目录规则分组防混乱；支持人工随时介入（基于会话条目指纹识别 `human_takeover` 自动让权）；支持用户在助手对话里用 **`#` 会话引用** 把手动对话移交助手接管（`worker_adopt`）。 |
| 9 | 定时任务 | 调度引擎由常驻托盘的 **`pi-web-desktop` 主进程托管**（避免被 `pi-web` 10 分钟空闲回收杀停）；后台无头创建临时会话执行并自动归档，精炼摘要推送至 **助手 Main Session** + 弹系统通知 + 写 `daily/` 日志。 |
| 10 | 持久化与生态 | 遵守 `AGENTS.md`，V1 沿用**版本化 JSON 原子写** + 上游 `/api/sessions/search`，**不引入 SQLite**。不全局安装 `@haha1903/pi-mem` 或 `billion-context-pi`，吸收 `pi-mem` / `pi-sleep-agent` 精华内置到项目级扩展，并留开关支持未来按需 `--local` 替换。 |
| 11 | 通知策略 | 「设置 → 常规」新增桌面系统通知总开关；「设置 → 助手」新增 Worker 通知分级策略（默认仅异常 / `awaitingInput` / 轮次上限 / 人工接管时打扰，抑制中间续推轮次弹窗，常规阶段由助手汇总通知 1 次）。 |

> **与 `AGENTS.md`「独立输入」条款的职责红线**：用户在助手固定页签（含桌面右侧独立输入工作区面板）中的一切交互式输入，仍 **100% 复用 `pi-web` 原生 Composer 输入框及发送流程**；本方案新增的主进程 `PiWebClient` 直连 `/api/agent/*` **严格限定于后台无头编排**（目录初始化 `ensure_session`、Worker 派发与自动续推、回调摘要投递、定时任务临时会话），绝不替代前端用户交互发送。

---

## 二、总体架构与物理/逻辑边界

```text
Electron Desktop (pi-web-desktop 主进程)
│
├── 既有桌面宿主能力（增量扩展，零推倒重构）
│   ├── ServerManager（唯一 pi-web v0.25.0 实例，支持托管自启或复用外部实例）
│   ├── TabManager / tab-model / tab-persistence（1 页签 = 1 WebContentsView + Split Tree）
│   │   ├── [固定最左 index=0] Assistant Tab（kind="assistant"，禁关、锁称呼、可参与分屏）
│   │   └── [普通区] 用户日常手动开发页签 / 按需打开的 Worker 页签（开关助手不乱分屏下标）
│   ├── SidebarScopeManager / sidebar-scope-bridge.ts
│   │   ├── 助手页签：locked=true 锁定 folder=assistant-workspace，放行 # 引用且保护未读集合
│   │   └── 普通页签：all 模式下支持 excludedRoots 反向隐藏助手目录与通用任务组
│   ├── NotificationHost / NotificationLifecycle / notification-patch.ts
│   │   └── 哨兵 ID 静音防回落原生通知 + payload.tag 提取 sessionId 去重 + 主对话中间轮次抑制
│   └── SettingsService / AppTray / before-quit（托盘常驻、设置页「助手」分区、统一退出确认）
│
├── 新增：Assistant 子系统（src/main/assistant/）
│   ├── AssistantService（启停、三步信任初始化、模板同步、Main Session 绑定与热重载）
│   ├── PiWebClient（主进程无头 HTTP 客户端：Cookie + pi:<password> Basic Auth + 401/429 熔断）
│   ├── ControlServer（127.0.0.1 随机端口 + Bearer Token，承接扩展工具与跨轮次权限核销）
│   ├── WorkerMonitor（共享 /api/agent/running 快照、微批回调唤醒、human_takeover、Boot Reconcile）
│   ├── Scheduler（croner 打入主进程 bundle + 单任务互斥锁 + 超时强杀 + Missed-Fire 保护）
│   └── StateStore / TaskStore / ScheduleStore（版本化 JSON + .tmp + renameSync）
│
├── <dataDir>/assistant-control.json        # 运行时动态发现文件（端口 + Token，置于工作区外，退出清理）
│
├── <dataDir>/assistant-workspace/          # 受信任的助手专属目录（仅助手主对话/旁聊/定时会话 cwd 落于此）
│   ├── .pi/                                # 全模式禁止模型直接 write/edit，仅主进程维护
│   │   ├── settings.json                   # 助手专属模型 / thinking / 扩展开关配置
│   │   ├── APPEND_SYSTEM.md                # 动态生成（< 1KB，追加模式，不覆盖 SYSTEM.md）
│   │   └── extensions/
│   │       └── assistant-core.ts           # 自动同步的项目级 Pi Extension（按请求读取 assistant-control.json）
│   └── memory/
│       ├── MEMORY.md                       # L1 长期偏好与稳定事实（context 瞬态注入，控字节预算）
│       ├── SCRATCHPAD.md                   # L1 当前活跃待办清单（context 瞬态注入，控字节预算）
│       ├── daily/YYYY-MM-DD.md             # L2 每日日志、压缩摘要与定时任务归档
│       └── notes/*.md                      # L2 专项笔记（按需搜索读取）
│
└── <dataDir>/assistant-tasks/              # 非特定代码仓的 Worker 落位目录
    ├── general/                            # 通用任务组（rename-project → "助手任务 · 通用"）
    └── <YYYYMMDD-task-slug>/               # 大型/多 Worker 独立任务组（完工可一键归档）
```

### 为什么采用「单实例 + 专属受信任目录」而非双实例？

1. **模型与凭据零同步**：`auth.json`、`models.json` 与 OAuth 自动续期由唯一 `pi-web` 实例维护，不存在双进程写锁竞争或 token 失效。
2. **天然目录级逻辑隔离**：`@earendil-works/pi-coding-agent` 仅在会话 `cwd` 为 `<assistant-workspace>`（且项目受信任）时加载 `.pi/APPEND_SYSTEM.md` 与 `.pi/extensions/assistant-core.ts`；普通代码项目完全零加载、零额外 Token 开销，同时助手仍可直接复用用户全局安装的 Skills（如 Jira Skill）。
3. **侧栏双向隔离 + `#` 引用无损放行**：
   - **助手固定页签**：锁定 `sidebarScope = { mode: "folder", folderKey: assistantWorkspace, folderRoot: assistantWorkspace, locked: true }`，侧栏只展示助手的主对话与旁聊，并禁用页签内侧栏筛选切换按钮防止误解锁；同时在 `sidebar-scope-bridge.ts` 中放行 `#` 会话引用选择器的全量列表请求且不破坏全局未读保护集合（详见 §3.2 与 §5.3）。
   - **普通开发页签**：在 `all` 模式下通过 `excludedRoots` 默认隐藏 `assistant-workspace` 与 `assistant-tasks/general`（设置项可切换），已归档的大任务组由 `pi-web` 原生归档视图自然收起，日常侧栏保持清爽。
4. **内存与启动速度**：0 额外 `pi-web` 服务进程（省下 150~300MB RAM），开关助手瞬时生效。

---

## 三、上游 `@agegr/pi-web` v0.25.0 只读实证契约

所有上游调用统一收口在 `src/main/assistant/pi-web-client.ts`，并在 `scripts/check-contracts.mjs` 中新增只读契约扫描。

### 3.1 无头会话与执行接口

| 能力 | 真实 API 路由 | 实证行为与工程注意点 |
| --- | --- | --- |
| 创建会话 / 注册白名单目录 | `POST /api/agent/new` | 传入 `{ cwd, type: "ensure_session" \| "prompt", message?, provider?, modelId?, toolNames?, thinkingLevel? }`，无需打开前端 `WebContentsView` 即可后台建会话并返回 `sessionId`；同时服务端自动将 `cwd` 加入进程级 `allowedRoots` 白名单。 |
| 读取内存存活态与配置 | `GET /api/agent/[id]` | 支持 `?systemPrompt=0` 节省传输。**重要实证**：顶层 `running: true` 仅代表 `session.isAlive()`（会话仍在 10 分钟内存租约内，空闲未回收时也为 `true`），回收后返回 `{ running: false }`（无 `state`）；真实忙闲见 `state.isStreaming / isPromptRunning / isBashRunning / isCompacting`；且 `state.messageCount` 在 v0.25.0 中恒为硬编码 `0`，**绝不可用于消息计数或运行态跳变判断**。 |
| 控制、原子续推与热重载 | `POST /api/agent/[id]` | 支持 `prompt`、`steer`、`follow_up`、`abort`、`get_state`、`get_last_assistant_text`、`set_model`、`set_thinking_level`、`set_auto_compaction`、`set_session_name`、`reload`、`fork`、`compact` 等命令；会话被空闲回收后服务端自动从磁盘 JSONL 重建重挂。**后台投递统一用 `{ type: "prompt", message, streamingBehavior: "followUp" }`**，由服务端 `runPrompt()` 原子判断（空闲直接开新轮次，流式/压缩中自动转 `followUp` 排队并保留 `#session:` 展开与 `parkDuringCompaction`），避免客户端分流 `follow_up` 引发刚结束会话消息卡死队列的 TOCTOU 竞态。 |
| 续租与单会话运行态 | `POST /api/agent/[id]/lease` | 续期 `PI_WEB_IDLE_TIMEOUT_MS` 空闲计时器，返回 `{ success, running, awaitingInput, subagentsActive }`。 |
| SSE 事件流（按需） | `GET /api/agent/[id]/events` | 按单 `sessionId` 订阅（支持 `?outputDeltas=1`），含 `agent_end`、`turn_end`；无标准 SSE `id:` 与 `runId` 幂等键；前端页面在会话空闲后会主动关闭 `EventSource` 并在检测到运行后重连。 |
| 全局运行快照（唯一状态源） | `GET /api/agent/running` | 返回 `{ sessionListVersion, runningSessionIds, awaitingInputSessionIds, completionNotificationSuppressedSessionIds, subagentsActiveSessionIds, sessionUiStateRevision, serverNow }`。`WorkerMonitor` 统一以此接口判定 `running → idle` 与 `awaitingInput`。 |

> **空闲回收注意**：服务端默认 `PI_WEB_IDLE_TIMEOUT_MS = 600000`（10 分钟）。任务运行中或存在活跃子代理时服务端自动续期，不会误杀任务；空闲销毁后通过 `POST /api/agent/[id]` 可无损按 `sessionId` 重挂。

### 3.2 会话、分组、旁聊、信任与工作区接口

| 能力 | 真实 API 路由 | 实证行为与差异 |
| --- | --- | --- |
| 会话列表 | `GET /api/sessions` | 支持 `?summary=1` / `?force=1`。**重要实证差异**（`app/page-*.js` 共 4 处调用）：左侧栏拉列表始终带 `{ cache: "no-store" }`（或带 `?summary=1` / `?force=1`）；输入框 **`#` 会话引用选择器**（页面生命周期首次打开时拉取并缓存 `e8`）及空列表会话跳转兜底是不带 `cache: "no-store"` 的纯 `fetch("/api/sessions")`。 |
| 单会话消息树与元数据 | `GET/PATCH/DELETE /api/sessions/[id]` | `GET` 支持 `?tail=20&tree=summary&deferThinking=1&deferMedia=1` 读取尾部条目树与 `leafId`（供 `human_takeover` 指纹对账）；`PATCH` `{ name }` 改标题；`DELETE` 删除。 |
| 跨会话检索 | `GET /api/sessions/search?q=...` | 原生服务端多词/引号检索，按修改时间倒序，跳过孤立 side chat，上限 30 条，10s 超时。 |
| 置顶 / 归档 / 分组重命名 | `GET/POST /api/sessions/ui-state` | 原生支持 `action: "set"`（`pinned` / `archived` 布尔值）、`restore`、`pin-project`、`move-project`、`rename-project`；持久化于 `<agentDir>/pi-web-session-state.json`。 |
| 原生旁聊 / Fork | `POST /api/sessions/[id]/fork` | 传 `{ side: true, name? }` 创建原生旁聊（`relation.kind === "side"`），实证保留完整工具与扩展能力（非纯聊天阉割版），自动按首消息命名。 |
| Worktree 管理与回收 | `GET/POST/DELETE /api/worktrees` | 原生创建/列出/删除 Git worktree；`DELETE` 自带分支占用与脏工作区 `409` 保护，供代码仓并发 Worker 创建及归档时安全清理干净 worktree。 |
| 模型列表 | `GET /api/models?cwd=...&scope=all` | 返回主 `pi-web` 已接入的全部模型、默认模型及支持的 thinking level，供「设置 → 助手」复用。 |
| 项目信任（强依赖时序） | `GET/POST /api/project-trust` | **重要实证**：① `cwd` 必须先在 `allowedRoots` 中，否则返 `403 cwd-denied`；② `.pi/` 下必须已有需信任资源（如 `settings.json` / `APPEND_SYSTEM.md` / `extensions/`），否则 `POST` 返 `409 trust-not-required`；③ `cwd` 下若有正在流式运行的会话，`POST` 返 `409 session-busy`；④ `POST` 成功后服务端自动对 `cwd` 下所有空闲内存会话执行 `reload` 使扩展与 `APPEND_SYSTEM.md` 立即生效。 |
| `#` 会话引用展开 | `#session:<UUID>`（消息内 Markdown 链接） | 前端插入 `[标题](#session:<UUID>)`，服务端 `runPrompt()` 自动展开为 `<session-reference id="<UUID>" ...>` 并附带裁剪后的近期上下文。 |

#### `AssistantService` 确定性三步初始化时序（防 `403 cwd-denied` 与空载扩展）

1. **先写磁盘资源**：创建 `<dataDir>/assistant-workspace/`、`memory/`，写入 `.pi/settings.json`、`.pi/APPEND_SYSTEM.md` 及 `.pi/extensions/assistant-core.ts`（确保 `requiresTrust === true`），并启动 `ControlServer` 写入 `<dataDir>/assistant-control.json`。
2. **注册白名单并确保空闲主会话**：若无 `mainSessionId`（或校验不存在），调用 `POST /api/agent/new` `{ cwd: assistantWorkspace, type: "ensure_session" }`（已存在但首次启动未进 `allowedRoots` 时同样通过 `POST /api/agent/[mainSessionId]` `{ type: "get_state" }` 挂载），使 `assistantWorkspace` 注册进服务端 `allowedRoots` 且会话保持 `idle`。
3. **完成信任授权与自动重载**：调用 `GET /api/project-trust?cwd=<assistantWorkspace>`；若 `requiresTrust && !trusted`，在确认会话 `idle` 时调用 `POST /api/project-trust` `{ cwd: assistantWorkspace }`（首次开启助手时在设置页展示清晰说明，授权成功后上游自动 `reload` 空闲主会话，无需重建 `mainSessionId`），随后开启 `set_auto_compaction`。

### 3.3 主进程直连鉴权与 `401/429` 熔断规则

- **CSRF 放行**：`pi-web` 的 `middleware.js` 仅在请求头包含 `Origin` 或 `Sec-Fetch-Site` 时执行同源校验；Electron 主进程直连 `http://127.0.0.1:<port>/api/...` 无浏览器头且为回环 Host，天然放行。
- **双通道鉴权（兼容 `reuseRunningServer: true` 外部实例）**：
  1. **优先复用分区 Cookie**：`PiWebClient` 优先从 `session.fromPartition("persist:piweb").cookies` 读取 `pi_web_session` Cookie 附带在请求头（即使复用了用户在终端自启且带独立密码的外部 `pi-web` 实例，只要网页端已登录即可无缝鉴权）；
  2. **回退 Basic Auth（强制用户名 `pi`）**：若无有效 Cookie 且本地配置了远程访问密码，从 `src/main/secret-store.ts`（`REMOTE_ACCESS_KEY`）读取密码，严格按上游 `middleware.js` 契约编码 **`Authorization: Basic base64("pi:" + password)`**（用户名必须为 `"pi"`）。
- **防 `429` 锁死熔断**：上游 `middleware.js` 对 Basic Auth 失败设有指数退避限流（`429 Too many failed attempts`，会封禁 `127.0.0.1` 连带锁死所有 `WebContentsView` 页签）。`PiWebClient` 一旦收到 `401` 或 `429`，**立即熔断停止后台轮询**，将 `compat` 的 `assistant` 状态置为 `degraded` 并在设置页提示鉴权异常，待密码更新或重新登录后再恢复。

---

## 四、项目级内置 Pi Extension、提示词、记忆与权限体系

### 4.1 为什么用「项目级内置 Pi Extension」替代外部 MCP Server？

`@earendil-works/pi-coding-agent` v1.11.0（`dist/core/extensions/types.d.ts` 与 `virtual-modules.js`）原生提供了完整钩子与虚拟模块注入：
- **零 `node_modules` 依赖加载**：扩展加载器 `jiti` 通过 `VIRTUAL_MODULES` 原生注入 `typebox`、`@earendil-works/pi-coding-agent` 与 `@earendil-works/pi-ai`，`<dataDir>/assistant-workspace/` 无需安装任何 npm 包即可直接运行 TypeScript 扩展。
- **生命周期钩子与注册能力**：原生支持 `before_agent_start`、`context`、`session_before_compact`、`session_compact`、`tool_call`、`registerTool` 等。

将助手能力打包为自动同步到 `<assistant-workspace>/.pi/extensions/assistant-core.ts` 的轻量扩展，连接主进程 `ControlServer`，相比外部 MCP Server 有四项核心优势：
1. **原生生命周期能力**：可挂载 `context` 瞬态注入精简记忆、挂载 `session_before_compact` / `session_compact` 在压缩前后沉淀记忆、挂载 `tool_call` 对自定义工具与内置工具统一实施权限护栏（MCP 均无法做到）。
2. **零额外常驻进程**：不拉起独立 MCP 子进程，更省内存、少一层故障点。
3. **仅助手目录生效**：项目级扩展只随 `assistant-workspace` 加载，手动开发项目零感知、零开销。
4. **开放兼容社区插件**：设置页提供「启用内置记忆」开关；若用户未来想在 `assistant-workspace` 下用 `pi install --local` 替换社区记忆插件，关闭内置开关即可无缝切换。

> **`ControlServer` 动态发现与安全边界**：
> - 为同时兼容 `reuseRunningServer: true`（外部已运行 `pi-web` 进程无法继承桌面端环境变量）与运行时热开关助手（重新分配端口与 Token），**不使用 `process.env` 传参**；`ControlServer` 仅监听 `127.0.0.1` 随机端口，每次启动生成随机 `crypto.randomBytes(24)` Bearer Token，原子写入 **`<dataDir>/assistant-control.json`**（`{ port, token, pid, updatedAt }`，**置于 `assistant-workspace` 工作区目录之外**，避免被工作区文件搜索暴露给模型；停用或退出时清理）。
> - `assistant-core.ts` 每次请求 `ControlServer` 时按需读取该文件，天然支持端口/Token 热切换；检测到 `ControlServer` 不可达（如助手已关闭）时返回清晰提示，绝不阻塞原生对话。该 Token 的安全定位是防止本机浏览器网页针对 `127.0.0.1` 发起跨站请求（CSRF / DNS Rebinding）。

### 4.2 提示词策略：追加（`APPEND_SYSTEM.md`）+ 运行时热同步

- 覆盖 `SYSTEM.md` 会丢掉 `pi-coding-agent` 针对工具调用、文件操作、Skill 触发、错误处理的原生调优，且上游升级后易失配。
- 使用 `<assistant-workspace>/.pi/APPEND_SYSTEM.md`（由 `AssistantService` 根据设置动态生成，严格控制在 **< 1KB**），仅包含 4 块规则：
  1. **身份与分工**：当前自定义称呼、个人全能协调 Bot 定位（轻咨询、总结、顺手查文件/跑轻量脚本/调全局 Skill 可直接处理；涉及代码仓正式开发、长耗时或并行任务优先拆解委派给 Worker）。
  2. **当前权限模式**：实时同步 `auto` / `smart` / `ask` 行为准则。
  3. **Worker 分组与汇报纪律**：按三级目录落位，派发后异步跟进、不伪造未执行结论。
  4. **记忆使用纪律**：何时读/写各层记忆，避免把临时过程垃圾写入长期记忆。
- **设置变更热生效**：用户在设置页修改自定义称呼、权限模式或指定模型后，`AssistantService` 重写 `.pi/APPEND_SYSTEM.md` 与 `.pi/settings.json`，并对存活中的空闲 `mainSessionId` 立即调用 `POST /api/agent/[id]` `{ type: "reload" }` 及 `set_model` / `set_thinking_level`（若主对话正忙则挂起至本轮 `idle` 后立即执行），无需等 10 分钟租约过期。

### 4.3 分层记忆体系（瞬态注入防膨胀 + 无死锁压缩沉淀）

- **不全局安装 `@haha1903/pi-mem`**：其长期未更新、路径写死 `~/.pi/agent/memory/`、每轮硬塞全量日志浪费 Token，且无压缩钩子联动。
- **V1 暂不需要 `billion-context-pi`**：大上下文重活已卸载到 Worker 与 Temporary Session，主对话靠原生 `auto-compaction` + 压缩记忆沉淀即可保持轻盈。

内置记忆目录位于 `<dataDir>/assistant-workspace/memory/`（随桌面数据目录走，兼容 portable 便携版）：

| 层级 | 文件 / 来源 | 注入策略 | 职责 |
| --- | --- | --- | --- |
| **L1 常驻精简层** | `MEMORY.md` + 未完成 `SCRATCHPAD.md` | 经 **`context` 钩子对内存消息副本瞬态注入**（**不**走 `before_agent_start` 返回 `message`，防止每轮向 JSONL 永久重复写入 2KB 记录；内容未变时保持注入文本恒定以保住 Provider Prompt Cache），**硬预算上限 ≤ 2048 UTF-8 字节**（超限时按整行边界截断防中文乱码，并提示按需调 `memory_read`） | 长期偏好、常用仓库别名、约定规则、当前活跃任务清单 |
| **L2 按需检索层** | `daily/YYYY-MM-DD.md`、`notes/*.md` | **不常驻注入**，仅通过 `memory_read` / `memory_search` 按需读取 | 每日进展、压缩归档、定时汇报归档、项目背景与专题笔记 |
| **L3 实时会话层** | `worker_search` / `worker_read` | 直接透传上游 `GET /api/sessions/search` 与 `/api/sessions/[id]` | 历史真实对话内容，不重复拷贝存储 |

- **无死锁压缩记忆沉淀（`session_before_compact` + `session_compact` 双保险）**：
  - **严禁重入死锁**：`session_before_compact` 执行期间 `mainSessionId` 处于 `isCompacting = true` 锁内，**绝不向 `mainSessionId` 自身发送 `prompt`**。
  - **压缩前快速抽取（`session_before_compact`）**：扩展将待压缩区间（`event.preparation` 新增对话文本）发往 `ControlServer`，由主进程拉起带短超时（≤ 15s，联动 `event.signal`，超时或报错一律 **Fail-Open 放行压缩**）的独立轻量无头抽取，将未落盘的关键决定与待办增量追加到 `SCRATCHPAD.md` / `daily/YYYY-MM-DD.md`。
  - **压缩后零成本归档（`session_compact`）**：直接复用上游原生压缩已产出的 `event.compactionEntry.summary` 与当前活跃托管任务列表，零额外 LLM 调用写入 `memory/daily/YYYY-MM-DD.md`，彻底避免长期主对话“越压越失忆”。
- **睡眠蒸馏（吸收 `pi-sleep-agent`）**：作为 Phase 3 可选定时任务模板（`memory-sleep-review`），后台临时会话重读近期 `daily/` 日志，去重、消解矛盾后生成 **`MEMORY.md` 更新提案**投递到助手主对话，经用户确认后再合并写入。

### 4.4 工具集清单与 `ask / smart / auto` 权限实现

| 工具名 | 作用 | 权限级别 |
| --- | --- | --- |
| `memory_read` / `memory_search` | 读取与关键词检索 `memory/` 下文件 | 只读（全模式放行） |
| `memory_write` / `scratchpad` | 维护 `MEMORY.md`、`SCRATCHPAD.md`、`daily/`、`notes/` | 低风险记忆写（全模式限定在 `memory/` 内放行） |
| `worker_list` / `worker_search` / `worker_read` | 查询普通 `pi-web` 会话列表、检索、读取摘要 | 只读（全模式放行） |
| `worker_create` | 按三级目录（可选 worktree）后台创建 Worker 并发送首轮提示 | **受控副作用写** |
| `worker_send` | 向托管 Worker 发送下一轮提示（`prompt` / `steer` / `followUp`）或 `abort` | **受控副作用写** |
| `worker_adopt` | 收编用户 `#` 引用的手动会话为托管 Worker | **受控副作用写** |
| `worker_open_tab` | 在桌面端打开/聚焦指定 Worker 页签（可选右侧分屏对照） | UI 导航（全模式放行） |
| `worker_archive_group` | 将已完工任务组下会话批量归档，并可选清理干净的关联 Git worktree | **受控副作用写** |
| `schedule_list` | 查看定时任务列表与下次触发时间 | 只读（全模式放行） |
| `schedule_upsert` / `schedule_delete` / `schedule_run_now` | 创建、修改、删除或立即试跑定时任务 | **受控副作用写** |

#### 内置工具保留原则与三档权限护栏（软引导 + `tool_call` 跨轮次硬护栏）

1. **`.pi/**` 自保护铁律（全模式硬拦截）**：`assistant-core.ts` 在 `tool_call` 钩子中**对所有模式**禁止模型直接 `write` / `edit` `<assistant-workspace>/.pi/**`（该目录仅由主进程 `AssistantService` 维护），防止提示词注入篡改权限扩展自身或覆盖系统规则。
2. **`auto`（全自动）与 `smart`（智能询问，默认）——保留全量内置工具灵活性**：
   - **绝不用 `setActiveTools` 隐藏 `bash` / `powershell` / `read` / `write` / `edit` 等内置工具**，100% 保留个人全能 Bot 顺手跑脚本、查本地文件、使用原生旁聊以及调用全局 CLI Skills（如 Jira Skill）的灵活性。
   - `auto` 模式下全部工具直接放行；`smart` 模式下通过 `APPEND_SYSTEM.md` 引导模型评估影响面——顺手查询、记忆整理、小规模无风险动作直接执行；涉及代码仓正式开发/长耗时任务优先委派 Worker，涉及新建多个 Worker、修改关键仓库或需求有歧义时先在对话中确认。
3. **`ask`（派发与写操作前强制两阶段确认）——统一「参数指纹 + 跨用户轮次」核销**：
   - **拦截范围**：全部自定义受控副作用工具（`worker_create` / `worker_send` / `worker_adopt` / `worker_archive_group` / `schedule_upsert` / `schedule_delete` / `schedule_run_now`）+ **`<assistant-workspace>/memory/**` 以外的内置 `write` / `edit`** + **一切内置 `bash` / `powershell`**。
   - **为什么不用参数内嵌 `approvalToken`**：上游内置工具（`bash` / `write` / `edit`）参数 Schema 固定，无法传入额外 `approvalToken` 字段；且若同轮返回 token，模型会在同一 Agent Run 的下一步直接“自问自批”绕过用户。
   - **跨用户轮次核销流程**：
     1. 扩展维护当前会话的真实用户轮次序号 `userTurnSeq`（仅在 `before_agent_start` 且 `messageType === "user"`、同时非 `WorkerMonitor` / `Scheduler` 后台回调消息时递增并同步给 `ControlServer`）；
     2. 在第 `N` 轮首次调用受控工具时，`ControlServer` 登记待确认项 `{ sessionId, toolName, canonicalArgsHash, issuedUserTurnSeq: N, expiresAt: now + 5min }`，`tool_call` 返回 `{ block: true, terminate: true, reason: "..." }` 立即收束本轮工具链，要求助手在对话中列出拟执行的动作/命令摘要请用户确认；**同一轮次（`userTurnSeq === N`）内的任何重试一律拒绝**；
     3. 用户在第 `N + 1` 轮对话回复同意后，模型以原参数再次调用该工具，`ControlServer` 校验 `currentUserTurnSeq > issuedUserTurnSeq`、`canonicalArgsHash` 一致且未超 5 分钟 TTL，一次性核销并放行执行（若用户口头要求修改了参数，因 `canonicalArgsHash` 变化会自然触发新参数的确认，符合 `ask` 严格预期）。

---

## 五、Worker 调度、分组管理与人机双向接力

### 5.1 三级目录落位与 Worktree 清理规则（防侧栏与磁盘混乱）

利用 `pi-web v0.25.0` 实证的 `projectRoot` 自动分组规则（Git 仓及其 worktree 自动归入主仓库组）与 `POST /api/sessions/ui-state`（`rename-project`）：

| 任务类型 | `cwd` 落位 | 侧栏分组显示 | 命名与清理 |
| --- | --- | --- | --- |
| **明确归属某代码仓的任务** | 该仓库路径；并发修改通过 `POST /api/worktrees` 建独立 worktree | 自动归在该代码仓分组下（带分支/worktree 标记） | 标题带前缀如 `[助手] 修复登录超时`；完工汇报分支路径，归档/取消时可调 `DELETE /api/worktrees` 清理干净 worktree（脏工作区遇 `409` 自动保留并提醒用户合并处理） |
| **小型/一次性通用任务** | `<dataDir>/assistant-tasks/general` | `rename-project` → `助手任务 · 通用` | 独立收拢，不散落在用户根目录 |
| **大型/多 Worker 协同任务** | `<dataDir>/assistant-tasks/<YYYYMMDD-任务名>` | `rename-project` → 中文任务名（如 `任务：重构支付模块`） | 多 Worker 聚于同一组；完工后助手可调 `worker_archive_group` 一键批量归档 |
| **定时任务临时会话** | `<assistant-workspace>` | 默认归入助手目录并**执行完毕后自动归档** | 不刷屏任何日常侧栏 |

### 5.2 异步事件驱动闭环

1. **非阻塞派发**：助手调 `worker_create`（底层 `POST /api/agent/new`）发出首轮提示后立即返回 `taskId` 与 `sessionId`（同时记录该首轮提示指纹），不阻塞主对话，用户可立刻继续聊其他事或开旁聊。
2. **后台盯梢**：`WorkerMonitor` 轮询 `GET /api/agent/running`（对齐 `TabStatusManager` 节奏，避免重复请求风暴），追踪活跃托管任务。
3. **微批合并与原子回调唤醒**：当托管 Worker 从 `running → idle`（或进入 `awaitingInput`）时，`WorkerMonitor` 设 **1.5s 微批防抖窗口**（合并几乎同时完成的多个并行 Worker 事件为 1 条回调消息），拉取 `get_last_assistant_text`（截断控预算），通过 `POST /api/agent/[mainSessionId]` **`{ type: "prompt", message, streamingBehavior: "followUp" }`** 投递给助手 Main Session（注：每次回调唤醒会触发一轮主对话 LLM 评估推理；若主对话正忙则由服务端原子转入 `followUp` 队列，不打断当前对话；若助手页签当前处于打开且空闲状态，投递完成后同步确保前端会话视图刷新）。
4. **评估与续推**：助手判断任务是否完成：
   - 未完成且未触发安全阀（默认单任务连续自动续推上限 **`maxAutoTurns = 5`**）且未被人工接管 → 调 `worker_send` 往**同一个 Worker 会话**发下一轮提示；
   - 已完成 / 出错 / `awaitingInput` / 到达轮次上限 → 停止自动续推，在助手主对话汇报摘要并按分级策略弹通知等待用户拍板。

### 5.3 人机双向接力与 `#` 会话引用移交

- **助手 → 人（人工随时干预不打架，基于条目指纹识别 `human_takeover`）**：
  - 用户随时可点开 Worker 对话使用原生 `Steer` / `Follow-up` / `Stop` 插话或继续聊。
  - 鉴于上游 `GET /api/agent/[id]` 的 `messageCount` 恒为 `0` 且 `?tail` 与 `auto-compaction` 会改变消息条数，`WorkerMonitor` 在每次派发/续推/收编时通过 `GET /api/sessions/[id]?tail=20&tree=summary&deferThinking=1&deferMedia=1` 记录基线 **`lastKnownLeafId` 与助手已注入的用户消息指纹集合（`assistantPromptHashes`）**。
  - 回合结算或续推前复核尾部条目：一旦发现在基线之后出现了**不属于助手注入的新 `user` 消息条目**，立即将该任务切换为 **`human_takeover`（用户接管中）**——停止自动续推，在助手主对话轻提示已让权；用户之后可在主对话说“继续跟进那个任务”重新刷新基线恢复托管。
- **人 → 助手（`#` 会话引用一键移交）**：
  - 用户在助手主对话输入 `#` 选中自己手动开启的会话，发送如 `这个我不想盯了，你接着跟进把单测跑通 #登录重构`。
  - `pi-web` 服务端自动把 `[登录重构](#session:<UUID>)` 展开为 `<session-reference id="<UUID>" ...>`（自带 `sessionId`、路径和裁剪上下文）。
  - 助手读取 `<session-reference>` 中的 `id`，调用 `worker_adopt(sessionId, goal)` 把该手动会话纳入 `TaskStore` 与 `WorkerMonitor`（立即快照当前 `leafId` 与已有用户消息指纹作为基线，绝不把收编前的历史误判为 `human_takeover`），随后无缝通过 `worker_send` 继续推进。
- **关键兼容细节（`sidebar-scope-bridge.ts` 三项加固）**：
  1. **助手页签侧栏锁定（`locked: true`）**：禁用助手固定页签内 `.pi-desktop-scope-btn` 的下拉菜单与右键快速切换，防止用户误触解锁侧栏。
  2. **放行 `#` 选择器且保护 `hiddenSessionIds` 不被清零**：在助手固定页签中，对带 `cache: "no-store"` 或 `?summary=1` / `?force=1` 的侧栏请求执行 `folder = assistant-workspace` 过滤并更新 `hiddenSessionIds`；对 `#` 选择器（及空列表路由兜底）发出的无 `no-store` 纯 `fetch("/api/sessions")` **返回克隆的全量会话 JSON（不附加 `epoch` 版本偏移），且绝不调用 `updateHiddenSessions(data.sessions, null)`**，防止冲掉未读保护层导致跨项目未读红点被清空。（注：上游 `#` 选择器在单次页面加载周期内首次打开后缓存 `e8`，此后新建的外部会话若未出现，刷新页签或粘贴会话链接/用 `worker_search` 均可兜底完成移交。）
  3. **普通页签 `excludedRoots` 反向黑名单**：当 `hideAssistantInNormalTabs = true` 时，普通页签在 `mode === "all"` 下启用 `excludedRoots: [assistantWorkspace, assistantTasksGeneral]`，同步过滤 `/api/sessions`、`/api/sessions/search`、`/api/sessions/ui-state` 及文件夹下拉列表，并保持 `unreadGuard` 与 `epoch` 偏移激活。

---

## 六、定时任务（Scheduler）与系统通知分级

### 6.1 主进程常驻 Scheduler

- **为什么不能用 `pi-routines` / `pi-cron` 插件**：`pi-web` 会在会话空闲 10 分钟后销毁内存 Session，挂在 Session 插件里的定时器会随之停止；定时引擎必须由托盘常驻的 `pi-web-desktop` 主进程托管。
- **调度依赖与打包**：引入纯 JS 轻量库 `croner`（零原生模块编译、兼容 Windows portable 绿色版与时区处理），并在 `electron.vite.config.ts` 中将其直接 bundle 进 `out/main/index.js`，既支持 `node --experimental-strip-types` 回归脚本直跑，又保持安装包 `app.asar` 零 `node_modules` 的精简结构。
- **执行与保护**：
  1. **单任务互斥锁（Overlap Guard）**：同一 `scheduleId` 上一次未结束时跳过新触发，防止休眠唤醒或模型卡死引发并发堆积。
  2. **超时强杀**：每条定时任务绑定独立 `AbortController` 与 `timeoutMs`（默认 10 分钟），超时自动调 `POST /api/agent/[id]` `{ type: "abort" }`。
  3. **载体与结果落点**：后台无头在 `assistant-workspace` 创建 Temporary Session 执行 → 完成后自动调 `POST /api/sessions/ui-state`（`archived: true`）归档该临时会话 → 将精炼结果（附完整记录链接 `/?session=<id>`）通过 `{ type: "prompt", message, streamingBehavior: "followUp" }` 推送至 **助手 Main Session** + 追加一份到 `memory/daily/YYYY-MM-DD.md` + 按通知开关弹 Windows 通知。
  4. **关闭助手行为**：暂停全部定时触发与 `ControlServer`，清理 `assistant-control.json`，保留规则、历史与记忆，不中断正在跑的普通 Worker。

### 6.2 分级系统通知与静音防回落机制

在现有 `src/main/tabs/notification-host.ts`、`notification-lifecycle.ts` 与 **`notification-patch.ts`** 上协同扩展：

| 事件来源 | 默认通知行为 | 说明 |
| --- | --- | --- |
| 桌面「启用桌面系统通知」总开关 = 关 | **全部静音** | 不弹任何 Windows Toast（亦不回落 Chromium 原生通知）；页签内蓝点/橙点状态提示保持正常 |
| 用户手动开启的普通 `pi-web` 会话 | **正常通知** | 维持现有行为，点击直达对应页签 |
| 托管 Worker：中间轮次完成 | **静默** | 助手自动续推，不连环弹窗骚扰 |
| 托管 Worker：报错 / `awaitingInput` / 到达轮次上限 / `human_takeover` | **必须通知（高优）** | 需人工介入，点击直接打开/聚焦该 Worker 页签 |
| 助手主对话：中间自动续推编排轮次 | **静默** | 由 `WorkerMonitor` 回调触发且本轮继续调用了 `worker_create`/`worker_send`（仍有活跃托管 Worker）时抑制助手页签自身完成通知 |
| 助手主对话：大任务汇总完成 / 定时任务出结果 / 需人工确认 | **必须通知（汇总）** | 多 Worker 收敛完成后合并为 1 条高价值通知，点击直达助手固定页签 |

- **哨兵 ID 防回落原生弹窗（关键兼容点）**：现有 `notification-patch.ts` 在 `activeBridge.create()` 返回 `null` 时会判定为桥故障并回落 `new OriginalNotification()`（导致静音失效并生成 `Electron.lnk`）。因此主进程在主动静音或分级抑制时，**必须返回非空哨兵字符串 `"suppressed:<uuid>"`**；`notification-patch.ts` 识别 `"suppressed:"` 前缀后直接静默返回虚拟实例，绝不回落 Chromium 原生通知。
- **精准提取 `sessionId` 去重**：优先从上游通知 `payload.tag`（实证格式如 `pi-session-complete:<sessionId>`）解析目标 `sessionId`，再回退 `findTabPathBySender`（避免页签当前停留在会话 A 而漏判后台触发通知的会话 B）；对未在任何页签打开的后台高优 Worker 事件由主进程补发 Toast，已打开页签按 `sessionId` 稳定去重。
- **Worker 通知设置项**（3 选 1 下拉）：`alerts-only`（推荐默认，仅异常/需确认/上限/接管） / `all-turns`（每个 Worker 完成都通知） / `silent`（完全静默，仅助手主对话汇总通知）。

---

## 七、数据模型、持久化、设置项与异常恢复

### 7.1 持久化与运行时文件清单（版本化 JSON + `.tmp` + `renameSync`）

| 文件路径（位于 `dataDir()`） | 版本 | 内容 |
| --- | --- | --- |
| `settings.json` | 沿用现有 | 新增 `notificationsEnabled` 与 `assistant` 配置对象（旧文件缺失时合并默认值） |
| `tabs.json` | 沿用 v2 | `PersistedTab` 新增可选 `kind?: "assistant"`；关闭助手加载时自动剔除助手项并对 `activeIndex` / `split` / `layout.root` 执行下标重映射后 `normalizeLayout`，确保分屏归属零错位 |
| `assistant-state.json` | v1 | 助手 `mainSessionId`、已初始化与受信任标记、上次助手页签分屏位置快照、版本迁移字段 |
| `assistant-tasks.json` | v1 | 受托管 Worker 任务列表（含 `taskId`、`sessionId`、目录分组、`worktreePath`、`autoTurns`、状态机、`leafId`/消息指纹接管基线） |
| `assistant-schedules.json` | v1 | 定时任务定义列表（cron、prompt、模型覆盖、超时、Missed-Fire 策略、运行时游标 `lastRunAt`/`nextRunAt`/`lastStatus`） |
| `assistant-control.json` | 运行时临时 | `ControlServer` `{ port, token, pid, updatedAt }`，仅助手启用期间存在，停用或退出时删除 |

### 7.2 核心 TypeScript 类型

```ts
export type AssistantPermissionMode = "auto" | "smart" | "ask";
export type WorkerNotifyMode = "alerts-only" | "all-turns" | "silent";
export type TabKind = "assistant" | "normal";

export interface AssistantModelOverride {
  provider: string;
  modelId: string;
  thinkingLevel?: string;
}

export interface AssistantSettings {
  enabled: boolean;
  /** 自定义称呼，默认中文「助手」/ 英文「Assistant」，锁定为固定页签标题 */
  displayName: string;
  /** null 表示跟随 pi-web 当前默认模型 */
  model: AssistantModelOverride | null;
  permissionMode: AssistantPermissionMode;
  workerNotifyMode: WorkerNotifyMode;
  /** 单任务连续自动续推安全阀上限，默认 5 */
  maxAutoTurns: number;
  /** 是否在普通开发页签的 all 模式下隐藏助手目录与通用任务目录 */
  hideAssistantInNormalTabs: boolean;
  /** 是否启用内置分层记忆模块（关闭后方便用 --local 插件替换） */
  builtinMemoryEnabled: boolean;
}

export type ManagedWorkerStatus =
  | "running"
  | "waiting_input"
  | "review_pending"
  | "human_takeover"
  | "interrupted"
  | "completed"
  | "failed"
  | "cancelled";

export interface ManagedWorkerTask {
  id: string;
  title: string;
  goal: string;
  sessionId: string;
  cwd: string;
  groupKind: "repo" | "general" | "task-group";
  groupRoot: string;
  groupLabel?: string;
  worktreePath?: string;
  status: ManagedWorkerStatus;
  autoTurns: number;
  maxAutoTurns: number;
  /** 防 human_takeover 误判基线：最近一次核对的会话树 leafId + 助手注入提示词指纹集合 */
  lastKnownLeafId: string | null;
  assistantPromptHashes: string[];
  lastSummary?: string;
  lastNotifiedState?: string;
  adoptedFromManual: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface PendingToolApproval {
  id: string;
  sessionId: string;
  toolName: string;
  canonicalArgsHash: string;
  issuedUserTurnSeq: number;
  expiresAt: number;
}

export interface AssistantSchedule {
  id: string;
  name: string;
  /** 标准 5 字段 cron 表达式 */
  cron: string;
  prompt: string;
  enabled: boolean;
  timeoutMs: number;
  /** 关机期间错过触发时的处理：跳过等下一轮 / 合并补跑最多 1 次 */
  missedPolicy: "skip" | "run-once";
  /** 可选：内置模板标记，如 memory-sleep-review */
  template?: "custom" | "memory-sleep-review";
  model?: AssistantModelOverride | null;
  lastRunAt?: number;
  nextRunAt?: number;
  lastStatus?: "ok" | "failed" | "timeout" | "skipped";
}

export interface AssistantState {
  version: 1;
  mainSessionId: string | null;
  workspaceTrusted: boolean;
  bootReconciledAt?: number;
}
```

### 7.3 退出、重启恢复与 16GB RAM 内存控制

- **日常后台运行**：沿用现有 `closeBehavior: "tray"`，点窗口 `×` 进托盘保活，定时任务与 Worker 监护持续运行。
- **统一彻底退出保护**：在主进程统一退出入口（覆盖托盘「退出」、`closeBehavior: "quit"` 时点主窗口 `×`、以及启动页/菜单 `IPC.quit` / `before-quit`）检测是否存在 `running` / `waiting_input` 的托管 Worker 或正在执行的定时任务，若存在则弹窗二次确认，并根据 `serverState.managed` 区分准确文案：
  - `managed === true`：`仍有 N 个任务正在运行，退出将中断本应用托管的 pi-web 服务与任务，确定退出吗？`
  - `managed === false`（复用外部服务）：`仍有 N 个受托管任务正在跟进，退出将停止助手后台盯梢与定时任务（外部 pi-web 会话本身继续运行），确定退出吗？`
- **重启对账（`Boot Reconcile`）**：
  - 对话历史（JSONL）、记忆（Markdown）、任务与定时规则（原子 JSON）**100% 保留**。
  - 重启后 `WorkerMonitor` 结合 `GET /api/agent/running` 与 `GET /api/sessions/[id]` 逐个核对落盘的 `running` 任务：
    - 仍在外部复用实例运行中 → 无缝恢复盯梢；
    - 实际已跑完 → 正常采集摘要并汇报；
    - 确认中途被打断 → 标记为 **`interrupted`**（**绝不自动盲目重跑有副作用的命令**），在助手 Main Session 发一条汇总提醒附会话链接，交由用户决定继续或放弃。
- **Missed-Fire 防暴发**：重启后比较每条定时任务的 `nextRunAt` 与当前时间——`skip` 策略直接重算下次时间；`run-once` 策略不管错过多少次，**最多合并补跑 1 次**，严禁并发拉起风暴。
- **16GB RAM 内存控制**：
  - 单实例省 150~300MB RAM；
  - 后台 Worker 与定时任务临时会话**零新增 `WebContentsView`**，闲置 10 分钟由 `pi-web` 服务端自动 `shutdown()` 回收；
  - 助手 Main Session 只沉淀精炼结果 + `context` 瞬态注入（不膨胀 JSONL）+ 原生 `auto-compaction`，控制前端 DOM 体量；
  - `TaskStore` / `NotificationLifecycle` 设置历史保留上限（已完成任务保留最近 200 条），避免长期常驻内存上涨。

---

## 八、分阶段实施路线与文件级改造清单

### Phase 1：设置底座 + 专属固定页签 + 主对话与旁聊（MVP）
- `src/main/settings.ts` & `src/main/settings-service.ts`：新增 `notificationsEnabled` 与 `assistant` 设置字段及默认合并。
- `src/renderer/settings/{index.html,settings.ts,style.css}`：常规区加通知总开关；新增「助手」设置分区（启用开关、自定义称呼、模型默认/指定复用 `GET /api/models?scope=all`、权限模式、Worker 通知策略、自动轮次上限、内置记忆开关、普通页签隐藏开关）。
- `src/main/assistant/pi-web-client.ts` & `src/main/assistant/assistant-service.ts`（新增）：实现双通道鉴权（`persist:piweb` Cookie + `pi:<password>` Basic Auth + `401/429` 熔断），按确定性三步时序初始化 `<dataDir>/assistant-workspace/`（落盘 `.pi/*` → `ensure_session` 入白名单 → `GET/POST /api/project-trust` 自动重载），维护唯一 `mainSessionId`（开启 `set_auto_compaction`）及设置变更 `reload` 热同步。
- `src/main/tabs/{tab-model.ts,tab-persistence.ts,tab-manager.ts}` & `src/renderer/tabbar/{tabbar.ts,style.css}`：支持 `kind: "assistant"` 最左侧专属固定页签（锁定下标 `0`、普通固定页签不可挤占、隐藏关闭按钮并拦截右键强关、锁定 `displayName` 不被 `page-title-updated` 覆盖、支持参与 Split Tree 分屏）；关闭助手开关时隐藏页签并无损重映射 `tabs.json` 分屏下标。
- `src/main/tabs/{sidebar-scope-model.ts,sidebar-scope-bridge.ts,sidebar-scope-manager.ts}`：助手页签锁定 `assistant-workspace`（`locked: true` 禁用筛选按钮切换）并无损放行 `#` 选择器（不清空 `hiddenSessionIds`）；普通页签 `all` 模式按 `excludedRoots` 隐藏助手与通用任务目录。
- **阶段交付即可用**：拥有独立固定页签、自定义称呼、复用模型的永久自动压缩主对话 + 原生旁聊 + `#` 选择器可见全量会话。

### Phase 2：ControlServer + 内置 Extension + 记忆 + Worker 双向接力 + 分级通知
- `src/main/assistant/control-server.ts`（新增）：`127.0.0.1` 随机端口 + Bearer Token + `<dataDir>/assistant-control.json` 动态发现，承接扩展工具调用与 `ask` 模式 `(sessionId, toolName, canonicalArgsHash, issuedUserTurnSeq)` 跨用户轮次确认核销。
- `src/main/assistant/extension-template.ts`（新增）：生成并同步 `<assistant-workspace>/.pi/extensions/assistant-core.ts`（`context` 钩子 ≤ 2048 字节 UTF-8 瞬态注入、`session_before_compact` + `session_compact` 无死锁记忆沉淀、`tool_call` 全模式保护 `.pi/**` + `ask` 模式拦截自定义写工具/工作区外 `write`/`edit`/全部 `bash`/`powershell`、`smart`/`auto` 保留全量内置工具、注册全部 `memory_*`/`worker_*`/`schedule_*` 工具）。
- `src/main/assistant/stores.ts` & `src/main/assistant/worker-monitor.ts`（新增）：`assistant-state/tasks.json` 原子持久化；共享 `/api/agent/running` 监控、1.5s 微批合并回调、`{ type: "prompt", streamingBehavior: "followUp" }` 原子续推、`maxAutoTurns` 安全阀、基于 `leafId`/提示词指纹的 `human_takeover` 让权识别、`worker_adopt` 收编与 Git worktree 安全回收。
- `src/main/tabs/{notification-patch.ts,notification-host.ts,notification-lifecycle.ts}`：接入通知总开关静音与 `"suppressed:<uuid>"` 哨兵防回落、优先从 `payload.tag` 解析 `sessionId` 去重、抑制主对话中间编排轮次通知、后台无头高优 Worker 补发 Toast。

### Phase 3：主进程常驻 Scheduler + 睡眠蒸馏 + 退出/重启安全恢复
- `package.json` & `electron.vite.config.ts`：引入纯 JS 轻量依赖 `croner` 并打入主进程 bundle（保持 `app.asar` 零 `node_modules`）。
- `src/main/assistant/scheduler.ts`（新增）：`assistant-schedules.json` 持久化、单任务互斥锁、`AbortController` 超时强杀、Missed-Fire 保护、后台无头 Temporary Session 执行 → 自动归档 → 精炼结果投递 Main Session + `daily/` + 系统通知。
- 内置可选定时模板：`memory-sleep-review`（吸收 `pi-sleep-agent`，汇总近期日志生成 `MEMORY.md` 合并提案投递主对话待用户确认）。
- `src/main/index.ts`：统一退出入口（托盘退出 / `closeBehavior: "quit"` 关窗 / `IPC.quit`）检测活跃托管任务并按 `managed` 状态弹窗二次确认；启动时触发 `WorkerMonitor.reconcileOnBoot()` 处理 `interrupted` 任务。

### Phase 4：内核补齐、桌面体验增强与外部通道（分级按需推进，详见 §十一）
- **Phase 4A（必做 / 内功补齐，已落地）**：一次性延时任务（`once`）与无事静默巡检（`[NO_ALERT]`）及设置页频率预设/实时触发预览、`memory_search` 多词相关性检索与压缩前轻量无头抽取接线、一次性 `ephemeral` Worker 自动归档与 `worker_complete` 结项工具、`smart` 高危命令硬升级与 `ask` 纯只读探测命令免批放行。
- **Phase 4B（推荐选做 / 桌面增强）**：跨代码仓活跃 Worker 轻量状态入口、主/后台角色化分层模型路由、全局唤醒热键与快捷投喂。
- **Phase 4C（远期可选 / 外部接入）**：本地入站 Webhook 事件触发器、手机 IM（飞书/企微/Telegram）双向桥接、多仓早晚报与工单巡检配方模板。

### 文件级改造总表

| 类型 | 文件 | 职责 |
| --- | --- | --- |
| 新增 | `src/main/assistant/types.ts` | Assistant 配置、状态、任务、跨轮次审批、定时任务类型与纯校验 |
| 新增 | `src/main/assistant/stores.ts` | `assistant-state/tasks/schedules.json` 版本化原子持久化与历史裁剪 |
| 新增 | `src/main/assistant/pi-web-client.ts` | 无头 HTTP 客户端（Cookie + `pi:<password>` Basic Auth + `401/429` 熔断） |
| 新增 | `src/main/assistant/control-server.ts` | 本地回环控制接口 + `assistant-control.json` + `ask` 跨用户轮次参数指纹核销 |
| 新增 | `src/main/assistant/extension-template.ts` | 生成/同步 `.pi/extensions/assistant-core.ts` 与 `APPEND_SYSTEM.md` |
| 新增 | `src/main/assistant/assistant-service.ts` | 助手生命周期总编排、三步信任初始化、Main Session 维护与热重载 |
| 新增 | `src/main/assistant/worker-monitor.ts` | Worker 状态盯梢、微批回调、`human_takeover` 指纹对账、`Boot Reconcile` |
| 新增 | `src/main/assistant/scheduler.ts` | `croner` 调度、互斥锁、超时强杀、Missed-Fire 保护、睡眠蒸馏模板 |
| 修改 | `src/shared/types.ts` | 新增 `AssistantSettings`、`TabKind`、扩展 `SidebarScope`、通知与设置 IPC 类型 |
| 修改 | `src/main/settings.ts` & `src/main/settings-service.ts` | 新增配置项合并、模型列表透传、运行时开关与配置热生效 |
| 修改 | `src/main/tabs/{tab-model.ts,tab-persistence.ts,tab-manager.ts}` & `src/renderer/tabbar/*` | `kind: "assistant"` 最左专属页签（禁关、防挤、锁称呼、分屏及 `tabs.json` 下标重映射） |
| 修改 | `src/main/tabs/{sidebar-scope-model.ts,sidebar-scope-bridge.ts,sidebar-scope-manager.ts}` | 助手页签 `locked` 锁目录 + 放行 `#` 选择器且保护 `hiddenSessionIds`；普通页签 `excludedRoots` |
| 修改 | `src/main/tabs/{notification-patch.ts,notification-host.ts,notification-lifecycle.ts}` | `"suppressed:<id>"` 哨兵静音、`payload.tag` 解析 `sessionId` 去重、主对话中间轮次抑制、后台补发 |
| 修改 | `src/main/tabs/compat.ts` & `scripts/check-contracts.mjs` | 新增 `assistant` 兼容性评估与新增上游 API / `VIRTUAL_MODULES` 契约只读扫描 |
| 修改 | `src/main/index.ts`、`src/renderer/settings/*`、`electron.vite.config.ts` | 接入启停/统一退出二次确认/设置页「助手」分区/`croner` 主进程打包配置 |

---

## 九、降级策略与回归验证矩阵

### 9.1 独立开关与自动降级

- **总应急开关**：环境变量 `PI_WEB_DESKTOP_DISABLE_ASSISTANT=1` 可完全禁用助手模块（不创建目录、不启 `ControlServer` 与 `Scheduler`、不挂载固定页签，加载 `tabs.json` 时自动过滤助手项并重映射普通页签分屏布局，普通 `pi-web` 零影响）。
- **`compat.ts` 新增 `assistant` 评估维度**：
  - 上游关键路由（`/api/agent/new`、`/api/agent/[id]`、`/api/sessions/ui-state`、`/api/project-trust`）缺失、返回结构异常，或 `PiWebClient` 遇到 `401/429` 鉴权失败 → 立即熔断停轮询，自动将 `assistant` 标为 `degraded` 或 `disabled`，安全停用后台调度与定时工具，不影响主对话网页原生聊天与普通开发页签。
  - `assistant-workspace` 未被信任导致扩展未加载 → 在设置页与日志清晰提示，一键重试三步授权，绝不静默假装工具可用。

### 9.2 自动化回归检查（不依赖 GUI）

| 检查脚本（接入 `npm run check`） | 覆盖场景 |
| --- | --- |
| `check:assistant-model` | 设置默认值/旧配置兼容、`.pi/**` 全模式写拦截、`smart`/`auto` 内置工具保留、`ask` 模式 `(toolName, canonicalArgsHash, issuedUserTurnSeq)` 防同轮自批/防篡改/过期校验、L1 记忆 2048 UTF-8 字节整行截断、三级目录路径归属 |
| `check:assistant-store` | `assistant-state/tasks/schedules.json` 原子写、坏 JSON 容错、历史条目上限裁剪、`assistant-control.json` 生命周期清理 |
| `check:tab-model`（扩展） | `kind: "assistant"` 锁定下标 `0`、普通 `pinned` 页签不可左移越过 `1`、`canCloseTab` 强制拒绝关闭助手页签、关闭助手加载 `tabs.json` 时 `activeIndex` 与 Split Tree 下标无损重映射 |
| `check:worker-monitor` | 1.5s 微批回调合并、`{ type: "prompt", streamingBehavior: "followUp" }` 续推、连续自动轮次上限截断、基于 `leafId`/提示词指纹的 `human_takeover` 识别（含 `worker_adopt` 与压缩后不误判）、`Boot Reconcile` 区分外部运行中/已完成/`interrupted`、`401/429` 立即熔断 |
| `check:scheduler` | 单任务互斥锁防重叠、超时 `AbortController` 触发、Missed-Fire（`skip` / `run-once` 防并发补跑风暴）、临时会话执行后自动归档 |
| `check:notification-lifecycle` & `check:notification`（扩展） | 总开关静音与中间续推轮次抑制返回 `"suppressed:<id>"` 时 `notification-patch.ts` 绝不回落 `OriginalNotification`；`pi-session-complete:<sessionId>` tag 解析去重与后台无头补发 |
| `check:sidebar-scope-bridge`（扩展） | 助手页签 `locked: true` 锁定 `assistant-workspace`、纯 `fetch("/api/sessions")`（`#` 选择器）全量放行且不清空 `hiddenSessionIds` 未读保护；普通页签 `all` 模式 `excludedRoots` 反向隐藏助手目录 |
| `check:contracts`（扩展） | 只读扫描新增依赖路由（`/api/agent/new`、`/api/agent/[id]`、`/api/agent/[id]/lease`、`/api/worktrees`、`/api/project-trust`、`/api/sessions/[id]/fork`）、`pi-coding-agent` `VIRTUAL_MODULES` 及零侵入硬约束 |

### 9.3 人工 GUI 回归清单

1. 关闭助手开关（或设 `PI_WEB_DESKTOP_DISABLE_ASSISTANT=1`）时，此前带分屏的普通多页签布局 100% 原位恢复，通知与 `server.log` 完全零助手开销与副作用。
2. 首次开启助手开关（含便携版跨盘数据目录），三步初始化顺利完成无 `403`，最左侧出现无关闭按钮的专属固定页签（锁定显示自定义称呼，切旁聊不被覆盖）；可拖入分屏（左助手右 Worker）；设置页修改称呼/权限/指定模型后无需等 10 分钟即时生效。
3. 在助手页签内主对话自动压缩正常且可创建原生旁聊（Side Chat）；左侧栏锁定只看助手会话（筛选按钮为只读锁定态），输入框敲 `#` 可选中普通项目的手动对话完成 `worker_adopt` 交接，且普通项目原有的未读红点不丢失；普通页签在 `all` 模式下默认不显示助手与通用任务组。
4. 分别验证 `auto` / `smart` / `ask` 三档权限：`smart`/`auto` 下顺手跑脚本与全局 Skill 正常可用，对 `.pi/` 的直接写操作被拦截；`ask` 模式下派发 Worker、改定时任务、写工作区外文件及执行 `bash`/`powershell` 均在当前轮停下询问，绝不同轮自批，用户下一轮回复同意后正常放行；人工在 Worker 插话后立即触发 `human_takeover` 停推不抢输入框。
5. 验证通知总开关与分级通知：总开关关闭时零系统弹窗（无 Chromium 原生回落弹窗）；总开关开启时，托管 Worker 中间轮次与助手主对话中间自动续推轮次均保持静默，异常/`awaitingInput` 弹窗直达 Worker 页签，大任务完工仅助手汇总弹 1 条通知。
6. 模拟定时任务触发：临时会话执行并自动归档，主对话收到精炼摘要与链接，`daily/` 写入成功，且不打断当前正在流式回复的对话。
7. 有活跃任务时通过托盘「退出」或 `closeBehavior: "quit"` 关窗均弹出对应模式的二次确认；彻底退出重启后，对话与记忆完整保留，中断任务标为 `interrupted` 提醒主对话且未盲目重跑。

---

## 十、实施与真机迭代演进记录（Phase 1–3 已落地）

在按本方案完成 Phase 1–3 落地与真机联调后，针对实际交互体验做了以下无损微调（均遵守上游零侵入边界）：

1. **无幽灵会话初始化与首消息绑定**：`ensureReady()` 使用 `POST /api/cwd/validate` 将 `assistant-workspace` 加入 `allowedRoots`，不再预先调用 `ensure_session` 制造未落盘内存会话（避免前端首屏加载未落盘 ID 报「该会话已不存在」并回退引导卡片）；首次开启直接进入 `/?cwd=<assistant-workspace>` 就绪输入框，首条消息落盘切换至 `/?session=<id>` 后自动绑定为唯一 `mainSessionId`（严格排除 `transient`、`side` 旁聊与跨目录会话）。
2. **助手页签侧栏可见任务组与主目录锁顶**：助手固定页签的锁定 `SidebarScope` 增加运行时 `extraRoots: [<dataDir>/assistant-tasks]`，使 `general` 与大任务组下的托管 Worker 在助手侧栏直接可见（消除两边隐藏的盲区）；同时在只读过滤 `/api/sessions/ui-state` 时将 `assistant-workspace` 固定在 `projectOrder[0]`，并隐藏锁定期无意义的底部「打开其他项目…」（`footer-open`）入口。
3. **SSE 无气泡回调投递**：内置扩展 `assistant-core.ts` 通过 `ControlServer` 的 `GET /events` SSE 通道接收后台更新，优先调用 `pi.sendMessage({ customType: "assistant-monitor-callback", display: false }, { triggerTurn: true, deliverAs: "followUp" })` 唤醒主对话（界面不再出现伪装成用户发出的回调气泡），SSE 未就绪时自动回退 `promptSession(..., "followUp")` 且保持中间编排轮次通知抑制一致。
4. **辅助会话角色感知（`[Session Role]`）**：在 `/hooks/context-memory` 中仅对 `assistant-workspace` 内 `sessionId !== mainSessionId` 的辅助/旁聊会话瞬态注入角色说明（仍受 2KB UTF-8 预算约束，主对话零改动保住 Prompt Cache），使其能调用扩展工具但不会误认自己为主对话。
5. **完整同源会话链接（`sessionUrl`）与展开提示词指纹归一化**：后台回调与工具返回统一输出完整同源 URL（`http://127.0.0.1:<port>/?session=<id>`），经桌面端 `setWindowOpenHandler` 在新页签打开并自动绑定对应任务组 `SidebarScope`，避开上游 Markdown 将裸 `/...` 误判为本地文件打开右侧预览报错；`hashPromptText` 对 `#session:` 与 `/skill:` 展开前后文本做统一归一化，防止误触发 `human_takeover`。
6. **设置页轻量定时任务管理区与优雅退出收尾**：「设置 → 助手」底部提供定时任务列表、新建/编辑（含 `memory-sleep-review` 睡眠蒸馏模板防重复拼接）、启停、删除与立即运行（运行中自动轮询刷新状态）；退出确认仅针对后台活跃 Worker 与运行中定时任务（不拦截主对话自身交互思考），并在退出时通过 `AssistantService.shutdown()` 限时等待在途定时任务完成 `abortSession` 与自动归档请求。

---

## 十一、后续功能优化与扩展路线图（Phase 4 分级规划）

在对标社区主流个人常驻 Bot（OpenClaw、Claude Cowork、Raycast Agents、Block Goose）并复盘前三阶段实测反馈后，后续优化严格按**必要性与投入产出比**分为三档推进，并明确划定不做边界。

### 11.1 第一档：必做 / 核心内功补齐（Phase 4A —— 已落地）

| 编号 | 优化项 | 解决的真实痛点 | 核心改造范围 |
| --- | --- | --- | --- |
| **4A-1** | **一次性延时提醒（`once`）与无事静默巡检（`[NO_ALERT]`）** | ① 目前仅支持 5 字段周期 Cron（≥1 分钟），缺少“20 分钟后提醒我/检查构建”的原生一次性定时器；<br>② 周期巡检无异常时也会每轮唤醒主对话并弹系统 Toast 造成打扰；<br>③ 设置页手写 Cron 门槛高。 | `scheduler.ts`、`stores.ts`、`control-server.ts`、`settings/*`：支持 `kind: "cron" \| "once"`（`runAt` / `delaySeconds`，触发后自动停用/清理）与 `notifyOn: "always" \| "alert-only"`（识别 `[NO_ALERT]` 仅静默归档）；设置页增加常用频率预设与下次触发时间实时预览。 |
| **4A-2** | **记忆检索增强、压缩抽取接线与一次性 Worker 自动归档** | ① `memory_search` 仅做单字符串 `.includes`，带空格多词检索极易 0 命中；<br>② `preCompactExtractor` 尚未在主进程注入轻量抽取实现，实际只走了正则关键词兜底；<br>③ 一次性通用调研 Worker 完工后长期堆积在 `assistant-tasks/general`。 | `control-server.ts`、`index.ts`、`worker-monitor.ts`：`memory_search` 升级为多词分词相关性打分 + 近期日期加权（纯内存零新数据库）；接入 ≤15s 超时 Fail-Open 的轻量无头压缩前抽取；新增一次性任务汇总后自动归档能力（`ephemeral` / `worker_complete`）。 |
| **4A-3** | **细粒度命令护栏（高危硬熔断 + 只读免批）** | `smart` 模式对 Shell 命令全靠提示词自觉，而 `ask` 模式连 `git status` 等纯只读命令也逐条拦截确认，日常开启成本高。 | `types.ts`（`evaluateToolCallGuard`）：`smart` 模式下命中高危破坏性命令特征（如 `git push --force`、`git reset --hard`、递归强制删除等）自动升级为 `ask` 跨轮次确认；`ask` 模式下允许基础只读探测命令免批放行。 |

### 11.2 第二档：推荐选做 / 桌面宿主体验增强（Phase 4B —— 视日常高频痛感按需挑做）

| 编号 | 优化项 | 价值说明 | 核心改造范围 |
| --- | --- | --- | --- |
| **4B-1** | **跨代码仓活跃 Worker 轻量状态入口** | `groupKind: "repo"` 的代码仓 Worker 归属各仓库组，不在助手页签侧栏展示；在顶部栏/助手页签旁或托盘菜单增加轻量活跃任务胶囊/列表，突出显示 `waiting_input` 橙点并支持一键右侧分屏跳转或中止。 | `tabbar/*`、`tray.ts`、`worker-monitor.ts`（复用已有状态，不建独立重型看板窗口） |
| **4B-2** | **角色化分层模型路由（Tiered Model Routing）** | 主对话保留强推理旗舰模型做拆解与汇总；设置页支持可选配置「后台轻量模型」，默认供定时巡检、压缩前抽取及通用轻调研 Worker 使用，显著降低 Token 成本与响应延迟。 | `settings/*`、`assistant-service.ts`、`scheduler.ts`、`worker-monitor.ts` |
| **4B-3** | **全局唤醒热键与剪贴板/截图速投** | 发挥 Electron 托盘常驻优势，注册可选全局快捷键（如 `Alt+Space`）一键唤起窗口、切至最左助手固定页签并聚焦原生输入框，支持快速投喂剪贴板文本或截图。 | `index.ts`（`globalShortcut`）、`settings/*`、`tab-manager.ts` |

### 11.3 第三档：远期可选 / 外部通道与事件驱动（Phase 4C —— 有跨端或自动化诉求时开启）

- **4C-1 本地入站 Webhook 事件触发器**：提供可选的带独立 Token 鉴权回环/局域网 Webhook 端点，支持本地 Git Hooks、CI 脚本或监控告警主动 `POST` 事件唤醒助手（从纯时间轮询升级为事件驱动）。
- **4C-2 移动端轻量 IM 桥接（Channels）**：可选对接飞书 / 企业微信 / Telegram / Bark，将高优阻塞事件（Worker `waiting_input`、巡检异常）推送至手机，并支持手机简短回复完成确认或派发任务。
- **4C-3 开箱即用协调配方模板**：内置「多仓库今日 Git 提交 + 待办早晚报」「联动全局 Jira/GitHub Skill 工单巡检拆解」等一键创建模板。

### 11.4 明确不做项（Out of Scope —— 坚守 `AGENTS.md` 边界）

- **不引入新的数据库或重型存储引擎**：不引入 SQLite、本地向量数据库或常驻 Embedding 子进程，坚持版本化 JSON 原子写与 Markdown 文件记忆。
- **不做重型可视化编排 UI**：不做节点连线工作流画布（DAG Workflow Builder）或独立的多 Agent 群聊看板窗口，坚持「助手对话即控制面 + 普通 `pi-web` 会话即执行面」。
- **不侵入上游也不替代原生开发**：所有增强保持在桌面宿主与 `assistant-workspace` 专属目录内实现，随时可一键关闭降级。
