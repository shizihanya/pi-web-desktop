# PLAN-06：通用双层任务编排、结构化任务台账与桌面任务收件箱

> **定位与前置约定**：
> 1. **全新设计基线（不兼容旧版助手数据文件）**：本方案对 `src/main/assistant/` 进行「去管家化」重构，**无需兼容旧版 `assistant-state.json`、`assistant-tasks.json`、`assistant-schedules.json` 及内置 `memory/` 数据格式**，直接按本方案全新纯净 Schema 实现；但宿主层既有的 `tabs.json`、`drafts.json`、`theme.json` 及 `settings.json` 非助手字段必须 **100% 保持向后兼容**。
> 2. **严格遵守 [AGENTS.md](../AGENTS.md)**：上游 `@agegr/pi-web` 零侵入（不改源码、依赖与 `.next` 构建产物）、桌面独立实现、版本化 JSON 原子写（`.tmp + renameSync`，不引入 SQLite 等数据库）、支持设置开关与环境变量 `PI_WEB_DESKTOP_DISABLE_ASSISTANT=1` 一键关闭及 `compat.ts` 安全降级。
> 3. **100% 通用能力抽象**：所有扩展工具、类型字段、提示词、设置文案、面板 UI 与测试脚本均保持**通用工作流语义**，不耦合任何具体业务系统（如特定工单平台、特定聊天软件名称），具体业务接入完全由用户在工作区 `AGENTS.md` 与 `Skills` 中声明。
> 4. **复用上游原生能力，不重造轮子**：本机 `@agegr/pi-web`（v0.25.0）与 `@earendil-works/pi-coding-agent`（v1.11.0）已原生支持 `AGENTS.md` 自动加载、`SKILL.md` 技能体系以及会话内原生子代理引擎（`pendantSubagents` / `agents/*.md`，支持并行探索、`isolation: "worktree"`、`inherit_context: false` 独立盲审与测试验证）。桌面端只负责**第 0 层确定性宿主调度、跨目录/并发会话隔离与统一收件箱验收**。

配套：[上游兼容性清单](development/pi-web-compatibility.md) · [PLAN-01 独立输入工作区](PLAN-01-independent-input-workspace.md) · [PLAN-03 顶部栏重设计](PLAN-03-topbar-tabs-delivery.md) · [PLAN-04 左侧对话分组筛选](PLAN-04-sidebar-folder-scope.md)

---

## 一、背景反思与核心架构收敛

### 1.1 为什么要从「带记忆的常驻管家 / 三层嵌套」收敛为「0 + 2 层通用编排」？

1. **单主会话永生管家（旧 `PLAN-05`）的结构性问题**：
   - 将所有后台 Worker 回调、定时巡检输出、日常问答强行塞入唯一 `mainSessionId`，导致多任务并发时必然串台、击穿长对话 Prompt Cache、频繁触发自动压缩；
   - 为维持“管家记忆”引入了 `MEMORY.md` / `SCRATCHPAD.md` 每轮瞬态拼接、压缩前 15s 无头抽取、压缩后归档、睡眠记忆蒸馏（`memory-sleep-review`）等大量高维护成本机制，却仍不如静态配置文件准确可靠；
   - 为凑侧栏分组在 `%APPDATA%` 下动态创建 `assistant-tasks/general`、`assistant-tasks/<YYYYMMDD-slug>` 等空目录，污染侧栏文件夹列表；
   - 为后台自动连续追问 5 轮（`maxAutoTurns`）编写了脆弱的 SHA-256 提示词指纹折叠与 `leafId` 人工接管（`human_takeover`）状态机。
2. **三层会话嵌套（旧 `PLAN-06` 草案）的冗余传话问题**：
   - 在保留第 1 层管家 `mainSessionId` 的前提下再加第 2 层 `Coordinator` 与第 3 层 `Worker`（算上 `pi-web` 会话内原生 `subagent` 实为 4 层），导致单任务要经历多次会话冷启动与 LLM 传话损耗。
3. **收敛结论——「第 0 层确定性宿主 + 第 1 层编排对话 + 第 2 层执行对话（内含上游原生 subagent）」**：
   - **砍掉唯一 `mainSessionId` 永生管家**，`assistant-workspace` 下的每个对话都是平权、按任务/批次新建、完结自动归档的干净**编排对话**；
   - **砍掉内置动态记忆系统**，用 `<assistant-workspace>/AGENTS.md`（静态目录映射与执行约定）+ `TaskStore`（结构化任务台账）替代；
   - **砍掉 `assistant-tasks/*` 假目录与 `human_takeover` 指纹状态机**，执行对话直接落在真实项目目录（同仓并发自动建原生 Git Worktree），默认 **Fire-and-Track（派完即退场，宿主盯完直推收件箱）**，仅在跨步/跨目录有先后依赖时开启串行回调接力（`awaitCallback: true`）；
   - **审查验收下沉到执行对话收尾阶段**：在目标项目现场通过确定性检查命令 + 上游原生 `subagent`（`inherit_context: false` 盲审）自闭环完成，不再回传摘要给脱离代码现场的编排对话做形式审批。

---

## 二、总体架构与运行分流模型

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│           第 0 层：Electron 确定性宿主层 (0 Token，统一入口与状态总线)          │
│                                                                              │
│  [顶部栏按钮 #tasks-toggle (运行点 / 未读分级角标) | 全局快捷键 Ctrl+Shift+J]    │
│           ⇅                                                                  │
│  [右侧停靠抽屉：任务 & 收件箱面板 #task-panel]                                 │
│     • 待处理 (Inbox)：完工待验收 / 阻塞或异常提醒 / 定时任务报告                 │
│     • 进行中 (Running)：任务单(外部幂等键 + 步骤进度) + 执行会话/Worktree 状态   │
│     • 已完成 (Done)：折叠归档历史与本地关键词过滤                               │
│     • RightDockCoordinator：与「独立输入工作区」互斥共享右侧预留宽度槽位          │
│                                                                              │
│  [主进程服务 src/main/assistant/]                                             │
│     • AssistantScheduler (croner 常驻：cron / once + [NO_ALERT] 静默心跳)     │
│     • AssistantTaskStore (jobs[] + tasks[] + externalKey 幂等去重)            │
│     • AssistantInboxStore (dedupeKey 原地更新 + 阻塞恢复自动消解)               │
│     • WorkerMonitor (共享 /api/agent/running 快照 + 双模式收敛 + 自动 Worktree) │
└───────┬───────────────────────────────────────────────┬──────────────────────┘
        │ 手动新建编排会话 / 定时触发无头会话               │ 监控 running → idle / awaiting
        ▼                                               ▼
┌───────────────────────────────────────┐     ┌────────────────────────────────┐
│ 第 1 层：编排对话 (Orchestrator)        │     │ 第 2 层：执行对话 (Worker)       │
│ • cwd = <dataDir>/assistant-workspace │     │ • cwd = 真实项目目录或 Git WT    │
│ • 读静态 AGENTS.md + 全局/本地 Skills   │     │ • 零编排扩展污染，100% 原生环境  │
│ • 外部目录 write/edit 硬拦截防越界改码   │────►│ • 内部按需调 pi-web 原生 subagent│
│ • 尾部瞬态注入 <=512B [Active Tasks]   │派发 │   (并行探索 / 独立盲审与测试验证) │
│   - 形态 A：纯巡检/汇总 → 直接结项入箱  │     │ • 默认 Fire-and-Track 跑完入箱  │
│   - 形态 B：独立任务 → 派完即退场归档   │◄────│ • 串行依赖 (awaitCallback=true) │
│   - 形态 C：串行/跨仓 → 留存接力推进    │SSE  │   本轮结束无气泡唤醒原编排对话   │
└───────────────────────────────────────┘回调 └────────────────────────────────┘
```

### 2.1 三种弹性任务形态（消灭 1 对 1 传话套娃）

| 任务形态 | 发起与执行路径 | 会话开销与收敛方式 |
| --- | --- | --- |
| **形态 A：单项目明确任务**（用户在项目页签手动开发） | 直接在普通项目页签对话 + `SKILL.md` + `pi-web` 原生 `subagent`（探索/实现/盲审） | **1 个普通会话**（可选中途用 `task_adopt` 转后台盯梢进收件箱） |
| **形态 B：巡检 / 汇总 / 批量独立派单**（手动编排或定时触发） | ① 纯巡检/报告：编排会话直接只读执行完归档，结果入收件箱（`[NO_ALERT]` 则完全静默）；<br>② 独立执行单：编排会话按 `externalKey` 防重，调 `task_dispatch`（默认 `awaitCallback: false`）派发 1~N 个目标项目执行会话后**立即结束并归档自身** | 执行会话各自跑完后，宿主 `WorkerMonitor` **直接转 `ready_for_review` 入收件箱并弹 1 次通知，0 编排回调 Token** |
| **形态 C：多步串行依赖 / 跨目录先后协同** | 编排会话调 `task_plan` 登记步骤清单，调 `task_dispatch(..., awaitCallback: true)` 派发阶段 1 → 收到无气泡 SSE 回调后校验并在同一分支/目录或下一仓库派发阶段 2 → 全部完成后调 `task_finish` | 编排会话全程独立闭环（按 `originSessionId` 分桶隔离），结项入收件箱并自动归档自身 |

### 2.2 物理目录与侧栏防乱机制（全系统仅 2 类真实目录）

1. **物理目录零垃圾**：
   - **编排目录**：`<dataDir>/assistant-workspace`（承载所有编排对话、定时会话与 `ephemeral: true` 的无项目轻量一次性会话）。**不再创建任何 `<dataDir>/assistant-tasks/*` 目录**。
   - **执行目录**：真实目标项目目录（或通过上游 `POST /api/worktrees` 在该项目下创建的 Git Worktree）。
2. **侧栏双向隔离（复用 `PLAN-04 SidebarScope`）**：
   - **最左编排固定页签**（`kind: "assistant"`）：锁定 `sidebarScope = { mode: "folder", folderKey: workspaceDir, folderRoot: workspaceDir, folderName: "工作台", locked: true }`（无 `extraRoots`），侧栏只显示编排对话，且放行 `#` 会话引用选择器的无 `no-store` 全量 `/api/sessions` 请求。
   - **普通开发页签**：当 `hideAssistantInNormalTabs === true` 时，`mode === "all"` 下注入 `excludedRoots: [assistantWorkspaceDir(dataDir)]`，日常写代码时完全隐藏后台编排与定时会话。
   - **Worktree 与子代理自动归组**：上游 `pi-web` 按 Git 主仓库 `projectRoot` 聚合侧栏，同一项目的多个并发 Worktree 自动归在该项目同一分组下（带分支标签）；会话内原生 `subagent` 折叠在父会话内，不产生顶层散乱条目。
3. **命名与自动归档卫生**：
   - 定时会话命名为 `[定时] <schedule.name>`（升级留存串行编排时重命名为 `[编排·定时] <schedule.name>`）；
   - 派发的执行会话自动命名为 `[任务·<externalKey>] <title>`（无 `externalKey` 时为 `[任务] <title>`）；
   - 已完成的定时会话、`ephemeral` 会话、结项后的编排会话自动调 `POST /api/sessions/ui-state`（`archived: true`）归档；待验收执行会话在用户点击收件箱「验收并归档」时一键归档。

---

## 三、全新数据模型与持久化契约

全部采用项目标准版本化 JSON 原子写（`writeJsonAtomic`：写入同目录随机后缀 `.tmp` 后 `renameSync`，含 Windows `EPERM/EACCES/EBUSY` 容错）。损坏或版本不匹配的旧文件直接回落空默认结构，不抛未捕获异常。

### 3.1 设置与运行态（`src/shared/types.ts` & `src/main/assistant/types.ts`）

```ts
export type AssistantPermissionMode = "auto" | "smart" | "ask";
export type WorkerNotifyMode = "alerts-only" | "all-turns" | "silent";

export interface AssistantModelOverride {
  provider: string;
  modelId: string;
  thinkingLevel?: string;
}

export interface AssistantSettings {
  enabled: boolean;
  /** null 表示跟随 pi-web 当前默认模型 */
  model: AssistantModelOverride | null;
  permissionMode: AssistantPermissionMode;
  workerNotifyMode: WorkerNotifyMode;
  /** 普通页签处于 all 模式时是否自动隐藏 assistant-workspace */
  hideAssistantInNormalTabs: boolean;
}

export interface AssistantRuntimeStatus {
  enabled: boolean;
  disabledByEnv: boolean;
  ready: boolean;
  degraded: boolean;
  workspaceTrusted: boolean;
  workspaceDir: string;
  reason: string | null;
}

export interface AssistantState {
  version: 2;
  workspaceTrusted: boolean;
  bootReconciledAt?: number;
}
```

> **设置项精简说明**：相比旧版移除 `mainSessionId`、`builtinMemoryEnabled`、`maxAutoTurns` 以及定时任务的 `template: "memory-sleep-review"`；`normalizeAssistantSettings` 读取本地已有 `settings.json` 时静默忽略已废弃旧字段即可。

### 3.2 任务单与执行台账 `assistant-tasks.json`（`version: 2`）

- **裁剪策略**：终态 `jobs`（`completed | failed | cancelled`）与终态 `tasks`（`completed | failed | cancelled`）各自按 `updatedAt` 倒序最多保留 **200 条**；非终态（含 `running`、`waiting_input`、`needs_attention`、`ready_for_review`、`interrupted`）全部保留。
- **`externalKey` 归一化防重规则**：`normalizeExternalKey(raw)` 执行 `raw.trim().toLowerCase()`；只要在未终态 `jobs`（`running | needs_attention | ready_for_review`）、未终态 `tasks`（`running | waiting_input | ready_for_review | interrupted`）或内存同步预占集 `inFlightExternalKeys` 中已存在相同归一化键，即拒绝重复创建并返回已有任务信息。用户完成验收（`completed`）或取消/失败（`cancelled | failed`）后自动释放该键。

```ts
export type TaskJobSource = "manual" | "schedule";

export type TaskJobStatus =
  | "running"
  | "needs_attention"
  | "ready_for_review"
  | "completed"
  | "failed"
  | "cancelled";

export type TaskStepStatus = "pending" | "running" | "done" | "blocked";

export interface AssistantTaskStep {
  id: string;
  title: string;
  status: TaskStepStatus;
  workerTaskId?: string;
  note?: string;
}

export interface AssistantTaskJob {
  id: string;
  title: string;
  brief: string;
  externalKey?: string;
  source: TaskJobSource;
  /** 发起并负责串联该任务单的编排会话 ID */
  originSessionId: string;
  scheduleId?: string;
  status: TaskJobStatus;
  steps: AssistantTaskStep[];
  finalSummary?: string;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
}

export type ManagedWorkerStatus =
  | "running"
  | "waiting_input"
  | "ready_for_review"
  | "interrupted"
  | "completed"
  | "failed"
  | "cancelled";

export interface ManagedWorkerTask {
  id: string;
  title: string;
  goal: string;
  sessionId: string;
  /** 实际运行目录（主目录或自动创建的 worktreePath） */
  cwd: string;
  /** 经 /api/cwd/validate 解析并归一化的主项目根目录 */
  projectRoot: string;
  /** 目标目录是否为 Git 仓库（决定并发时能否自动创建 Git Worktree） */
  isGitRepo: boolean;
  worktreePath?: string;
  worktreeBranch?: string;
  jobId?: string;
  stepId?: string;
  externalKey?: string;
  originSessionId?: string;
  /**
   * false（默认）：Fire-and-Track，执行完成后宿主直转 ready_for_review（ephemeral 则 completed 并归档）写入收件箱；
   * true：串行/跨目录接力，本轮完成或阻塞时通过 SSE 无气泡回调唤醒 originSessionId。
   */
  awaitCallback: boolean;
  /** 一次性轻任务：首轮正常结束后直接标 completed 并自动归档会话（默认不写待验收卡，仅写绑定结果或按需通知） */
  ephemeral?: boolean;
  /** task_send 累计续推次数（硬保护上限 MAX_TASK_SENDS = 10，防无限循环） */
  sendCount: number;
  status: ManagedWorkerStatus;
  lastSummary?: string;
  adoptedFromManual: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface PersistedTaskStoreV2 {
  version: 2;
  jobs: AssistantTaskJob[];
  tasks: ManagedWorkerTask[];
}
```

### 3.3 收件箱存储 `assistant-inbox.json`（`version: 1`）

- **幂等更新（`dedupeKey`）**：例如 `job:<jobId>:review`、`job:<jobId>:attention`、`task:<taskId>:review`、`task:<taskId>:alert`、`schedule:<scheduleId>:<YYYY-MM-DD>`。相同 `dedupeKey` 原地更新 `title / summary / severity / updatedAt` 并置 `unread: true, archived: false`。
- **过期告警自动消解**：当关联 `taskId` 从 `waiting_input | interrupted` 恢复为 `running` 或进入终态 `completed | cancelled` 时，自动将 `task:<taskId>:alert` 置为 `archived: true, unread: false`（若所属 `jobId` 名下已无阻塞项，同步将 `job:<jobId>:attention` 消解并恢复 `job.status = "running"`）。
- **裁剪上限**：`archived === true` 条目按 `updatedAt` 倒序保留最近 **200 条**；未归档条目全部保留。

```ts
export type AssistantInboxKind =
  | "task_completed"
  | "task_attention"
  | "schedule_report";

export type AssistantInboxSeverity = "info" | "warning" | "error";

export interface AssistantInboxItem {
  id: string;
  dedupeKey: string;
  kind: AssistantInboxKind;
  severity: AssistantInboxSeverity;
  title: string;
  summary: string;
  externalKey?: string;
  jobId?: string;
  taskId?: string;
  scheduleId?: string;
  /** 主关联会话 ID（编排会话 / 归档定时会话 / 独立执行会话） */
  sessionId?: string;
  /** 关联执行会话 ID（存在时卡片展示「分屏看执行」快捷按钮） */
  workerSessionId?: string;
  projectRoot?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  unread: boolean;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
}
```

### 3.4 定时任务 `assistant-schedules.json`（`version: 2`）

```ts
export type AssistantScheduleKind = "cron" | "once";
export type AssistantScheduleNotifyMode = "always" | "alert-only";

export interface AssistantSchedule {
  id: string;
  name: string;
  kind?: AssistantScheduleKind;
  cron: string;
  runAt?: number;
  notifyOn?: AssistantScheduleNotifyMode;
  prompt: string;
  enabled: boolean;
  timeoutMs: number;
  missedPolicy: "skip" | "run-once";
  model?: AssistantModelOverride | null;
  lastRunAt?: number;
  nextRunAt?: number;
  lastStatus?: "ok" | "failed" | "timeout" | "skipped" | "silent";
}
```

---

## 四、编排扩展、工具集与核心状态机设计

### 4.1 专属工作区资源初始化（`AssistantService.syncWorkspaceFiles`）

在 `<dataDir>/assistant-workspace/` 下维护以下文件：
1. **`.pi/settings.json`**：仅写入用户指定的模型与思考强度覆盖（跟随默认时写 `{}`）。
2. **`.pi/APPEND_SYSTEM.md`**（严格控制在 **`< 1024` UTF-8 字节**，保障即使自定义 24 字中文称呼亦不超限）：
   - 明确编排工作台定位：只读分析/巡检汇总直接完成；涉及项目代码修改或耗时执行调用 `task_dispatch` 派发执行对话（独立任务默认 `awaitCallback=false` 派完结束本轮；多步有依赖任务先 `task_plan` 再设 `awaitCallback=true` 串联推进，全部完成后调 `task_finish`）；
   - 明确外部幂等键 `externalKey` 防重、默认禁止自动推送远端仓库等安全边界；
   - 同步当前 `auto / smart / ask` 权限规则与禁止修改 `.pi/` 约束。
3. **`.pi/extensions/assistant-core.ts`**：自动同步的项目级扩展（零 `node_modules`，仅依赖 Node 内置模块与 `typebox` / `@earendil-works/pi-coding-agent` 虚拟模块）。
4. **`AGENTS.md`（首次按需生成，绝不覆盖）**：
   - 当且仅当 `!existsSync(join(workspaceDir, "AGENTS.md"))` 时写入一份简洁通用的 Markdown 模板（包含 `## 本地工作目录映射` 示例表与 `## 通用执行与验收规范` 占位说明），供用户按需维护自己的仓库路径字典与流程偏好。

### 4.2 扩展钩子与权限护栏（`assistant-core.ts` + `ControlServer`）

1. **每会话 SSE 无气泡回调流**：
   - `session_start` 时按 `sessionId` 连接 `GET http://127.0.0.1:<port>/events?sessionId=<id>`；收到 `assistant_callback` 事件时调用 `pi.sendMessage({ customType: "assistant-monitor-callback", content, display: false }, { triggerTurn: true, deliverAs: "followUp" })`，不在聊天界面刷出伪造的用户气泡。
2. **来源会话 ID 透传**：
   - `registerControlTool` 使用五参签名 `execute(_toolCallId, params, _signal, _onUpdate, ctx)` 提取 `callerSessionId`（回退 `sseSessionId`），在发往 `/tools/<name>` 的请求体中注入 `_callerSessionId`；
   - `ControlServer` 在 `/tools/*` 入口读取并剥离 `_callerSessionId`，同时 `canonicalizeArgs()` 显式忽略 `_callerSessionId`，确保 `ask` 模式参数哈希不受影响。
3. **尾部瞬态活跃台账注入（`context` 钩子）**：
   - 请求 `/hooks/context-tasks` 获取 `tailTasksText`（`buildActiveTasksSnapshot`，上限 `512` UTF-8 字节，按整行边界截断；无活跃或当日近期任务时返回空串，无需注入任何消息）；
   - 先过滤历史中已有的 `customType === "assistant-active-tasks"`，再将新快照作为 `{ role: "custom", customType: "assistant-active-tasks", content: tailTasksText, display: false, timestamp: 0 }` 插入到**最后一条 `role === "user"` 消息之前**（若无 `user` 消息则置尾），100% 保住长对话前缀缓存。
4. **全模式硬护栏与 `auto / smart / ask` 权限矩阵（`tool_call` 钩子 + `evaluateToolCallGuard`）**：
   - **全模式硬拒绝（本地扩展 + `ControlServer` 双重兜底）**：
     1. 命令行或 `read / grep / write / edit` 访问 `<dataDir>/assistant-control.json`；
     2. `write / edit`（含软链接穿透）修改 `<assistant-workspace>/.pi/**`；
     3. **`write / edit` 目标路径不在 `<assistant-workspace>` 目录之内**：直接拒绝并返回 `"编排工作台会话禁止直接修改外部目录文件，请调用 task_dispatch 派发目标目录的执行对话处理。"`。
   - **三档权限**：
     - `auto`：除上述 3 条全模式硬拒绝外全部放行；
     - `smart`（默认）：拦截高破坏性 Shell 命令（`classifyShellCommandRisk === "destructive"`）进入跨用户轮次确认，其余放行；
     - `ask`：单条纯只读 Shell 命令（`readonly`）与只读/台账工具放行；受控自定义写工具（`CONTROLLED_CUSTOM_TOOLS`：`task_dispatch`、`task_send`、`task_adopt`、`schedule_upsert`、`schedule_delete`、`schedule_run_now`）、非只读 Shell 命令以及 `<assistant-workspace>` 内的 `write / edit` 均走 `ToolApprovalRegistry` 跨真实用户轮次核销（禁止同轮自批）。

### 4.3 12 个通用扩展工具契约

| 工具名 | 参数 Schema 要点 | 权限归类 | 核心行为 |
| --- | --- | --- | --- |
| `task_plan` | `jobId?`, `title`, `brief?`, `externalKey?`, `steps: [{ id?, title, status, workerTaskId?, note? }]` | 台账写（放行） | 创建或更新当前编排会话关联的 `AssistantTaskJob`（校验 `externalKey` 防重），持久化多步计划 |
| `task_dispatch` | `cwd`, `title`, `goal?`, `prompt`, `jobId?`, `stepId?`, `externalKey?`, `worktreeBranch?`, `awaitCallback?` (默认 `false`), `ephemeral?` (默认 `false`), `provider?`, `modelId?`, `thinkingLevel?` | **受控写** | 校验 `externalKey` 防重 → 解析 `cwd` 与并发 Worktree 策略 → 后台创建会话并发出首轮指令 → 记录 `originSessionId = callerSessionId`（若调用方已有活跃 Job 且未传 `jobId` 则自动绑定） |
| `task_send` | `taskId`, `mode?` (`"prompt" \| "steer" \| "followUp" \| "abort"`), `message?` | **受控写** | `abort` 中止运行并标 `cancelled`（消解告警）；发送消息时校验 `sendCount < 10`，原子调用 `promptSession` 并将状态置回 `running` |
| `task_adopt` | `sessionId`, `title?`, `goal?`, `jobId?`, `externalKey?`, `awaitCallback?` (默认 `false`) | **受控写** | 收编现有 `pi-web` 会话（如 `#session:<UUID>`）纳入 `WorkerMonitor` 盯梢 |
| `task_finish` | `jobId?`, `taskId?`, `status?` (`"ready_for_review" \| "completed" \| "failed" \| "cancelled"`), `summary`, `archiveOrchestrator?` (默认 `true`) | 台账结项（放行） | 更新 Job（或独立 Task）状态与摘要 → 写入/更新 `InboxStore` 卡片并按策略通知 → 当名下无运行中子任务且 `archiveOrchestrator !== false` 时自动归档当前编排会话 |
| `task_list` | `includeFinished?`, `jobId?`, `externalKey?` | 只读 | 返回活跃（及可选历史）Job 步骤进度与 Task 运行态、目录、Worktree 分支摘要 |
| `task_read` | `taskId?`, `sessionId?`, `tail?` (默认 `12`, 上限 `50`) | 只读 | 读取目标会话尾部消息摘要；若目标 Task 处于待检视态同步标记已读回执避免重复回调 |
| `task_open_tab` | `taskId?`, `sessionId?`, `splitRight?` | UI 导航（放行） | 在桌面窗口打开或聚焦目标会话页签，可选右侧分屏对照 |
| `schedule_list` | `{}` | 只读 | 列出全部定时/延时任务与下次触发时间 |
| `schedule_upsert` | `id?`, `name`, `kind?` (`"cron" \| "once"`), `cron?`, `delaySeconds?`, `runAt?`, `notifyOn?` (`"always" \| "alert-only"`), `prompt`, `enabled?`, `timeoutMs?`, `missedPolicy?`, `provider?`, `modelId?`, `thinkingLevel?` | **受控写** | 创建或更新通用周期/延时任务并即时同步 `AssistantScheduler` |
| `schedule_delete` | `id` | **受控写** | 删除指定定时任务 |
| `schedule_run_now` | `id` | **受控写** | 非阻塞立即后台触发一次指定定时任务 |

### 4.4 按需同代码仓并发 Worktree 矩阵（防互踩与防竞态）

在 `WorkerMonitor.dispatchTask` 中维护内存同步锁 `inFlightExternalKeys = new Set<string>()` 与 `inFlightRepoCreations = new Map<string, number>()`（在首个 `await` 前预占或二次校验，`finally` 释放）：

1. 调用 `POST /api/cwd/validate` `{ cwd }` 获取上游校验后的 `cwd` 与 `projectRoot`；再通过 `GET /api/worktrees?cwd=<projectRoot>`（或检查 `.git` 存在性）确认 `isGitRepo`（非 Git 普通目录 `isGitRepo = false`）。
2. 将 `normRoot = normalizeDirKey(resolveRealOrLexicalPath(projectRoot))` 作为同项目并发锁键：

| 目标目录状态 | `task_dispatch` 行为 |
| --- | --- |
| 显式传入了 `worktreeBranch` | 若 `!isGitRepo` 直接报错；否则调用 `POST /api/worktrees`（`cwd = projectRoot, branch = worktreeBranch`）创建隔离目录并校验新 `cwd` |
| 同 `normRoot` 下无任何 `running / waiting_input` 任务，且 `inFlightRepoCreations.get(normRoot) === 0` | **不建 Worktree**，直接在传入的 `cwd` 执行（单任务零分支开销；同一串行任务前序阶段跑完停在 `ready_for_review / completed` 时，后续阶段也可无缝在同一目录/分支接力） |
| 同 `normRoot` 下存在其他 `running / waiting_input` 任务或 `inFlight > 0` 创建中任务 | • 若 `isGitRepo === true`：**自动创建独立 Git Worktree**，分支名 `worktree/<ascii-slug>-<4hex>`（优先由 `externalKey` 或 `title` 提取 ASCII slug，遇 `409` 分支冲突自动换随机后缀重试 1 次；仍失败则**显式返回错误拒绝派发**）；<br>• 若 `isGitRepo === false`：显式返回目录占用错误，引导排队或改用 `ephemeral` 独立目录，绝不静默并发互踩 |

### 4.5 `WorkerMonitor` 双模式收敛、分桶路由与 2 层活性兜底

1. **按 `originSessionId` 分桶**：
   - `pendingCallbacksBySession = new Map<string, WorkerCallbackEvent[]>()`、`batchTimersBySession = new Map<string, ReturnType<typeof setTimeout>>()`、`flushingSessions = new Set<string>()`、`turnStateBySession = new Map<string, { callbackActive: boolean; orchestrated: boolean }>()`；
   - 不同编排会话的 1.5s 微批回调与中间编排通知抑制完全物理隔离。
2. **执行会话状态流转（`pollOnce`）**：
   - **进入 `awaitingInput`**：更新 `task.status = "waiting_input"`（若绑定了 Job 同步置 `job.status = "needs_attention"`），upsert `InboxStore`（`kind: "task_attention", severity: "warning", dedupeKey: "task:<id>:alert"`）并按策略发高优通知；若 `task.awaitCallback === true` 同步向 `originSessionId` 入队 `waiting_input` 回调。
   - **从 `waiting_input` 恢复 `running`**：更新 `task.status = "running"`，自动归档消解 `InboxStore` 中的 `task:<id>:alert`。
   - **从 `running` 转空闲**（经 `GET /api/agent/[id]?systemPrompt=0` 二次确认非 `isBusyAgentState`）：拉取 `getLastAssistantText` 作为 `summary`：
     - **分支 1：`task.ephemeral === true`**：自动归档会话 `setSessionsUiState([sessionId], { archived: true })`，置 `task.status = "completed"`；若 `awaitCallback === true` 则回调 `originSessionId`，否则静默完结（仅 `workerNotifyMode === "all-turns"` 时弹通知）。
     - **分支 2：`task.awaitCallback === false`（默认 Fire-and-Track）**：置 `task.status = "ready_for_review"`（若关联了单步/全自由任务单且该 Job 下所有 Task 均已 `ready_for_review / completed` 且无 `pending` 步骤，同步置 `job.status = "ready_for_review"`），upsert `InboxStore`（`kind: "task_completed", severity: "info"`，携带 `workerSessionId`、`worktreeBranch`）并弹 1 次完成通知，**不发任何回调给 `originSessionId`**。
     - **分支 3：`task.awaitCallback === true`（串行/跨目录接力）**：置 `task.status = "ready_for_review"`，向 `originSessionId` 入队 `turn_completed` 回调（若投递时 `originSessionId` 已 `404` 被删，降级将结果直接写入 `InboxStore` `task_completed` 并弹通知，绝不丢结果）。
3. **2 层活跃 Job 活性兜底（防漏调 `task_finish` 僵死）**：
   - 对 `status === "running"` 的 `AssistantTaskJob`，若其名下已无 `running | waiting_input` 子 Task、对应 `originSessionId` 无待投递/正在投递的回调，且 `originSessionId` 在运行快照与 `getAgent()` 中持续空闲超过宽限期（`≥ 3s`）：
     - 若 `originSessionId` 处于 `awaitingInput` 或在 `ToolApprovalRegistry` 中有未决审批 → 置 `job.status = "needs_attention"`，写 `InboxStore`（`task_attention`）并弹通知；
     - 若已完全空闲（模型忘记调 `task_finish` 直接输出了总结）→ 提取 `originSessionId` 末尾回复文本，自动将 Job 收敛为 `ready_for_review`，写 `InboxStore`（`task_completed`）、归档该编排会话并弹通知。
4. **分级通知抑制（`shouldSuppressSessionNotification(sessionId)`）**：
   - 绑定了活跃 Job 的后台编排会话（`taskStore.isOrchestratorSession(sessionId)`）：全程抑制网页原生每轮完成通知（统一由 `task_finish` 或阻塞告警发通知）；
   - 未绑 Job 的普通编排工作台会话：仅当 `callbackActive && orchestrated && hasActiveRunningTasksForOrigin(sessionId)` 时抑制中间轮次；
   - 托管执行会话（`Worker`）：`silent` 全抑制；`all-turns` 全放行；`alerts-only`（默认）抑制普通回合完成通知，仅高优异常/待确认或最终收件箱汇总由主进程通知。
5. **重启对账（`reconcileOnBoot`）**：
   - 核对上次未终态的 `running / waiting_input` Task 与 `running` Job：外部复用实例仍在跑则恢复盯梢；已正常结束则转 `ready_for_review`（`ephemeral` 则 `completed` 并归档）；中途断电/退出打断则标 `interrupted`（绝不自动盲目重跑），对账变更统一写入 `InboxStore` 卡片。

### 4.6 `AssistantScheduler` 定时任务分流规则

1. **`ask` 权限模式无头保护**：当 `settings.permissionMode === "ask"` 时，向定时任务提示词末尾自动追加 `[无头运行约束(ask)]`：仅允许执行只读检查与方案分析，直接输出报告结论（由宿主写入收件箱），不要调用 `task_dispatch` 等需人工交互审批的写工具，防止无头会话卡入 `awaitingInput` 失败。
2. **首轮结束后的“留存编排 vs 立即归档”**：
   - 检查 `taskStore.hasAwaitingCallbackChildren(sessionId)` 或 `taskStore.findActiveJobByOrigin(sessionId)`：
     - **需要留存接力**（本轮创建了 `running` Job 或派发了 `awaitCallback: true` 的活跃子 Task）：**不归档 `sessionId`**，若尚无 Job 则自动补建 `AssistantTaskJob`（`source: "schedule"`, `originSessionId: sessionId`, `scheduleId: schedule.id`），开启 `set_auto_compaction: true` 并重命名为 `[编排·定时] ${schedule.name}`，交由 `WorkerMonitor` 继续驱动后续回调直至结项归档；
     - **无需留存**（纯巡检汇总，或仅派发了 `awaitCallback: false` 的独立自闭环任务）：立即归档该临时会话 `setSessionsUiState([sessionId], { archived: true })`；
       - 若输出匹配 `[NO_ALERT]`（`notifyOn === "alert-only"`）：记 `lastStatus: "silent"`，不写收件箱、不弹通知；
       - 若本轮仅派发了独立子任务（子任务自己完成后会进收件箱）且 `status === "ok"`：记 `lastStatus: "ok"`，不重复发冗余定时卡片；
       - 其余情况（巡检发现异常、汇总报告或执行失败/超时）：写入 `InboxStore`（`kind: "schedule_report"`, `severity: status === "ok" ? "info" : "error"`, `sessionId`）并弹通知。

---

## 五、桌面端「任务 & 收件箱」右侧抽屉 UI 与 IPC 设计

### 5.1 `RightDockCoordinator` 右侧停靠槽协调器（`src/main/tabs/right-dock.ts`）

- 纯逻辑模块（零 Electron 导入，支持 Node `--experimental-strip-types` 直接单测）。
- 维护 `draft` 与 `tasks` 两个槽位：`{ open: boolean; width: number }`，调宽范围统一钳制在 `[300, min(560, Math.floor(windowWidth * 0.6))]`（`draft` 保持自身既有 `[280, 720]` 钳制逻辑，协调器按当前激活槽位的钳制后宽度输出给 `tabs.setReservedRightWidth(px)`）。
- **严格互斥无覆盖泄漏**：
  - 打开 `tasks` 时，协调器先将活动槽位切至 `tasks`，同步通知 `draft` 收起（草稿完整保留），确保 `draft.close()` 不会把 `reservedRightWidth` 覆盖回 `0`；反之打开 `draft` 时自动收起 `tasks`；
  - 主窗口 `resize / maximize / unmaximize` 时重新按最新窗口宽度钳制并刷新 `WebContentsView` bounds；
  - 当窗口内容宽度 `< 1000px` 且用户在任务面板点击「分屏看执行」（`splitRight: true`）时，自动收起 `tasks` 抽屉释放横向分屏空间；
  - 当工作台关闭或 `PI_WEB_DESKTOP_DISABLE_ASSISTANT=1` 时，强制关闭 `tasks` 槽位、归还宽度并隐藏顶部栏 `#tasks-toggle` 按钮。

### 5.2 顶部栏入口、快捷键与菜单

1. **顶部栏按钮 `#tasks-toggle`**：
   - 置于 [src/renderer/tabbar/index.html](../src/renderer/tabbar/index.html) `.tool-actions` 中（`#split-button` 与 `#draft-toggle` 之间），复用 `.tool-button` 32px 紧凑尺寸与 `no-drag` 规范；工作台未启用时 `hidden = true`；
   - 状态指示：存在运行中 Job / Task / Schedule 时显示轻量运行圆点；存在未读收件箱项（`unread && !archived`）时显示紧凑数字角标（含 `warning / error` 时使用 `--warn` / `--err` 强调色，否则使用 `--accent`）。
2. **跨视图快捷键 `Ctrl+Shift+J`**：
   - 在 [src/main/tabs/tab-manager.ts](../src/main/tabs/tab-manager.ts) `attachShortcuts` 中拦截 `Ctrl+Shift+J`（非 `alt`，`key === "j" && input.shift`），无论焦点在任意 `pi-web` `WebContentsView` 还是顶部栏均可一键开合任务面板（工作台未启用时忽略）；
   - 在 [src/main/menu.ts](../src/main/menu.ts)「视图」菜单新增 `任务 & 收件箱\tCtrl+Shift+J`。

### 5.3 抽屉三栏视图与交互闭环（`src/renderer/tabbar/task-panel.ts`）

抽屉头部高度 `36px`、底色 `--bg-panel`（对齐 `#draft-panel` 与 `pi-web` 顶部工具栏分割线），支持左边缘 7px 拖拽调宽与 `Esc` 收起，全部颜色复用已同步的 `pi-web` 主题 CSS 变量。

| 分栏 Tab | 展示内容 | 卡片操作闭环 |
| --- | --- | --- |
| **`待处理`（Inbox）** | 未归档 `AssistantInboxItem` 列表（严重度色条、`externalKey` 标签、标题、2~3 行摘要、Worktree 分支名、相对时间），头部带「全部已读」 | • **打开对话**：打开/聚焦主关联会话 `sessionId`（自动匹配对应目录 `SidebarScope`）<br>• **分屏看执行**（存在 `workerSessionId` 时）：调用 `openWorkerTab(workerSessionId, { splitRight: true })`<br>• **验收并归档**（`acceptTaskOrJob`）：将关联 Job 及下属 Task 标为 `completed`，归档收件箱卡片与关联会话；**默认保留 Worktree**，卡片内带可选复选框 **「同时清理干净的 Worktree」**（勾选后调用 `DELETE /api/worktrees`，若返回 `409 dirty` 则安全保留并提示用户存在未提交改动）<br>• **标为已读 / 消掉**：`markRead` / `dismissItem` |
| **`进行中`（Running）** | 活跃 `AssistantTaskJob` 卡片（步骤进度如 `2/3` + 步骤列表 + 下属 Task 状态/分支）与未挂 Job 的独立活跃 `ManagedWorkerTask` 卡片 | • **打开对话** / **分屏看执行**<br>• **中止**（`abortJob` / `abortTask`：对运行中会话发 `abort`，标记 `cancelled` 并消解阻塞告警） |
| **`已完成`（Done）** | 近期已结项 Job / 独立 Task 与已归档收件箱条目（支持顶部输入框按标题/幂等键/摘要本地实时过滤） | • **查看原对话**<br>• **移回待处理**（针对已归档收件箱卡片 `restoreItem`） |

### 5.4 Sandbox Preload 与 IPC 通道契约

- **`src/shared/types.ts`**：定义 `ASSISTANT_INBOX_IPC`、`AssistantTaskPanelSnapshot`、`AssistantTaskActionResult`、`AssistantTaskPanelApi`；
- **`src/renderer/global.d.ts`**：挂载 `window.piWebAssistantTasks: AssistantTaskPanelApi`；
- **`src/preload/tabbar.ts`**：严守 `sandbox: true` 约束（**仅 `import type`，内联字符串常量 `TASK_CH`**，绝不运行时引用共享模块），通道名与 `ASSISTANT_INBOX_IPC` 一一对应：
  - `assistant-tasks:get`、`assistant-tasks:open`、`assistant-tasks:close`、`assistant-tasks:toggle`、`assistant-tasks:set-width`
  - `assistant-tasks:mark-read`、`assistant-tasks:mark-all-read`、`assistant-tasks:dismiss`、`assistant-tasks:restore`
  - `assistant-tasks:accept`（参数 `{ itemId?: string; jobId?: string; taskId?: string; cleanupWorktrees?: boolean }`）
  - `assistant-tasks:abort`（参数 `{ jobId?: string; taskId?: string }`）
  - `assistant-tasks:open-session`（参数 `{ sessionId: string; splitRight?: boolean }`）
  - `assistant-tasks:changed`（主进程对 `TaskStore / InboxStore / Scheduler / RightDock` 变更做 `100ms` 合并节流广播）

---

## 六、分阶段实施路线与文件级改造清单（4 个可独立回归里程碑）

实施对话请严格按 **`M1 → M2 → M3 → M4`** 顺序推进，每个里程碑跑通对应门禁测试后再进入下一步。

### 里程碑 M1：全新通用数据模型、护栏纯逻辑与原子存储层

- **修改 `src/shared/types.ts`**：
  - 更新 `AssistantSettings` / `AssistantSettingsPatch` / `AssistantRuntimeStatus` / `AssistantSchedule*`（移除 `mainSessionId`、`builtinMemoryEnabled`、`maxAutoTurns`、`template`）；
  - 新增 `AssistantTaskJob`、`AssistantTaskStep`、`ManagedWorkerTask`、`AssistantInboxItem`、`ASSISTANT_INBOX_IPC`、`AssistantTaskPanelSnapshot`、`AssistantTaskPanelApi`。
- **重写 `src/main/assistant/types.ts`**：
  - 移除 L1 记忆构建、内存文档搜索、提示词指纹折叠、`assistant-tasks/*` 目录函数；
  - 更新 `CONTROLLED_CUSTOM_TOOLS`（`task_dispatch`、`task_send`、`task_adopt`、`schedule_upsert`、`schedule_delete`、`schedule_run_now`）；
  - `canonicalizeArgs` 忽略 `_callerSessionId`；
  - `evaluateToolCallGuard` 新增「拦截 `<assistant-workspace>` 以外的 `write / edit`」全模式硬护栏；
  - 新增 `normalizeExternalKey`、`buildActiveTasksSnapshot`（`≤ 512B`）、`buildDefaultWorkspaceAgentsMd` 及新版通用 `buildAppendSystemPrompt`（`< 1024B`）；
  - 更新 `buildQuitConfirmPrompt`（纳入活跃 `running` Job 统计）。
- **重写 `src/main/assistant/stores.ts`**：
  - `AssistantStateStore`（`version: 2`，仅存 `workspaceTrusted` 与 `bootReconciledAt`）；
  - `AssistantTaskStore`（`version: 2`，同时管理 `jobs[]` 与 `tasks[]`，含 200 条终态裁剪、`findActiveByExternalKey`、`listActiveByProjectRoot`、`listActiveByOriginSession`、`isOrchestratorSession`）；
  - 新增 `AssistantInboxStore`（`assistant-inbox.json` `version: 1`，支持 `upsertByDedupeKey`、`resolveTaskAlerts`、`markRead`、`markAllRead`、`setArchived` 与 200 条归档裁剪）；
  - `AssistantScheduleStore`（`version: 2`，移除 `template` 字段）。
- **M1 门禁**：重写并通过 `scripts/check-assistant-model.mjs`（存储与模型纯逻辑部分）及 `npm run typecheck`。

### 里程碑 M2：双层编排运行时、自动并发 Worktree、页签解绑与设置页瘦身

- **重写 `src/main/assistant/worker-monitor.ts`**：
  - 按 `originSessionId` 分桶管理微批队列、防抖定时器与通知抑制状态；
  - 实现 `dispatchTask`（含 `externalKey` 防重、`inFlight` 预占锁、同 `projectRoot` 并发自动 Git Worktree 矩阵）、`sendToTask`（`sendCount < 10` + `abort`）、`adoptTask`、`planJob`、`finishJobOrTask`、`acceptJobOrTask`（归档 + 可选 `deleteWorktree` 含 `409 dirty` 保护）、`abortJobOrTask`；
  - 实现 `pollOnce`（`awaitCallback: false` 直入 `InboxStore` vs `awaitCallback: true` 无气泡 SSE 回调 + 2 层 `running` Job 3s 空闲兜底）与 `reconcileOnBoot`（结果直写 `InboxStore`）。
- **重写 `src/main/assistant/extension-template.ts` & `src/main/assistant/control-server.ts`**：
  - 注册 12 个通用 `task_*` / `schedule_*` 工具（五参 `execute` 透传 `_callerSessionId`）；
  - `context` 钩子对接 `/hooks/context-tasks` 尾部瞬态注入 `[Active Tasks]`；移除 `session_before_compact`、`session_compact` 及全部 `memory_*` 路由。
- **修改 `src/main/assistant/scheduler.ts` & `src/main/assistant/assistant-service.ts`**：
  - `Scheduler` 移除睡眠蒸馏模板，增加 `ask` 模式只读后缀与首轮结束“留存串行编排 vs 立即归档入 `InboxStore`”分流；
  - `AssistantService` 移除 `mainSessionId` 绑定/热重载与 `preCompactExtractor`，`syncWorkspaceFiles` 按需首次生成不覆盖的 `<assistant-workspace>/AGENTS.md`；更新 `sidebarScopeForSession`（执行会话返回 `projectRoot` 文件夹 Scope，编排/归档定时会话返回 `assistant-workspace` Scope）。
- **修改 `src/main/tabs/tab-manager.ts`、`src/main/index.ts`、`src/main/settings-service.ts`、`src/renderer/settings/index.html`、`src/renderer/settings/settings.ts`**：
  - `AssistantTabConfig` 移除 `mainSessionId` 与 `tasksRootDir`；最左固定页签默认打开 `/?cwd=<assistant-workspace>`（已有会话 URL 自然保持，不再做单主会话强绑与强跳）；
  - 设置页移除「自动续推轮次上限」「启用内置分层记忆」与定时任务「模板（睡眠蒸馏）」控件，更新说明文案为通用任务编排语义。
- **同步现有相关测试**：更新 `scripts/check-assistant-model.mjs`、`scripts/check-assistant-store.mjs`、`scripts/check-worker-monitor.mjs`、`scripts/check-scheduler.mjs`、`scripts/check-tab-model.mjs`、`scripts/check-sidebar-scope-bridge.mjs`。
- **M2 门禁**：通过上述全部 `check:*`、`npm run typecheck`、`npm run build`。

### 里程碑 M3：`RightDockCoordinator` + 任务收件箱面板 IPC 与快捷键

- **新增 `src/main/tabs/right-dock.ts`** + 修改 `src/main/tabs/draft-workspace.ts`：
  - 接入 `RightDockCoordinator` 互斥调度 `draft` 与 `tasks` 右侧宽度槽位、窗口缩放钳制与 `< 1000px` 分屏自动收抽屉，确保既有 `check:draft-workspace` 100% 回归通过。
- **新增 `src/main/assistant/task-panel-controller.ts`**（或集成于 `AssistantService`）+ 修改 `src/main/ipc.ts`、`src/preload/tabbar.ts`、`src/renderer/global.d.ts`、`src/main/menu.ts`、`src/main/tabs/tab-manager.ts`、`src/main/index.ts`：
  - 注册 `ASSISTANT_INBOX_IPC` 全部处理器与 `100ms` 节流快照广播；
  - Preload 内联暴露 `window.piWebAssistantTasks`；
  - 接入 `Ctrl+Shift+J` 全局快捷键与「视图 → 任务 & 收件箱」菜单项。
- **新增 `scripts/check-assistant-inbox.mjs`**（验证 `RightDockCoordinator` 互斥不漏宽、`< 1000px` 分屏自动收起、收件箱去重/消解、`accept` 默认保留 Worktree vs 勾选清理干净 Worktree / 保留脏 Worktree、`abort` 级联中止、节流快照）。
- **M3 门禁**：通过 `node --experimental-strip-types --no-warnings scripts/check-assistant-inbox.mjs`、`npm run check:draft-workspace`、`npm run typecheck`。

### 里程碑 M4：顶部栏角标 + 「任务 & 收件箱」三栏抽屉 UI + 全量契约/文档验收

- **修改 `src/renderer/tabbar/index.html`、`src/renderer/tabbar/style.css`、`src/renderer/tabbar/tabbar.ts` + 新增 `src/renderer/tabbar/task-panel.ts`**：
  - `.tool-actions` 增加 `#tasks-toggle` 按钮（含运行态圆点与未读分级数字角标，工作台未启用时 `hidden`）；
  - 实现 `#task-panel` 右侧抽屉（`待处理 / 进行中 / 已完成` 三栏切换、卡片动作、清理 Worktree 复选框、本地搜索过滤、左边缘拖拽调宽、`Esc` 收起）。
- **同步契约检查、脚本入口与文档**：
  - 更新 `package.json`（新增 `"check:assistant-inbox"` 并串入 `"check"`）；
  - 更新 `scripts/check-topbar-ui.mjs`（校验 `#tasks-toggle` 与 `.task-header` 36px 规范）与 `scripts/check-contracts.mjs`（对齐新版通用 `assistant` 模块符号与 IPC 契约）；
  - 更新 `docs/development/pi-web-compatibility.md` 与 `README.md` 中的工作台/任务编排功能与数据文件说明。
- **M4 最终门禁**：
  - `npm run typecheck`
  - `npm run check`（全量静态与纯逻辑回归 0 失败）
  - `npm run build`
  - `npm run smoke`（本机已安装 `@agegr/pi-web` 时执行契约冒烟）
