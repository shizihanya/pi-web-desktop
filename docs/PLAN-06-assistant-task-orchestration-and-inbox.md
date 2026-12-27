# PLAN-06：全局助手三层任务编排、共享任务台账与桌面任务收件箱（Task & Inbox）

> 目标：在零修改 `@agegr/pi-web` 上游源码、依赖和 `.next` 构建产物的前提下，将 `pi-web-desktop` 现有全局助手（[PLAN-05](PLAN-05-assistant.md)）从「单主对话中心化收件箱」升级为**三层角色分离的任务编排引擎 + 共享任务台账 + 桌面端统一「任务 & 收件箱」抽屉 UI**。
> 约束：严格遵循 `AGENTS.md`——上游零侵入、Electron 桌面层独立实现、版本化 JSON 原子写（**不引入 SQLite 或新数据库**）、支持关闭助手时完全隐藏/降级、平滑兼容旧版 `assistant-tasks.json`（`v1 → v2`）与 `settings.json`。
> 状态：**方案已审阅定稿（Ready for Implementation）**。基于 `PLAN-05` Phase 1–4A 已落地代码设计，实施时严格按 §七「**2 大阶段 · 4 个可独立回归里程碑（M1 → M2 → 检查点 → M3 → M4）**」推进。

配套：[PLAN-05 全局助手](PLAN-05-assistant.md) · [PLAN-01 独立输入工作区](PLAN-01-independent-input-workspace.md) · [PLAN-03 顶部栏重设计](PLAN-03-topbar-tabs-delivery.md) · [上游兼容性清单](development/pi-web-compatibility.md)

---

## 一、背景、真实工作场景与现有痛点

### 1.1 核心工作场景（7 项需求全景）

| # | 场景 | 期望体验 | 行业参考范式 |
| --- | --- | --- | --- |
| 1 | **Jira Story 拉取与执行**（定时或主动对话） | 拉取指定 Story 下我的任务，拆解分析并派发 Worker（支持单任务/串行多步复用主目录，或多子任务并行隔离） | Codex Desktop App / Vibe Kanban / OpenHands |
| 2 | **Jira Bug 排查与修复**（与 Story 并行） | 定时或主动拉取反馈 Bug，分析后独立派发 Worker 修复；若同仓已有 Story 在跑则自动 Worktree 隔离，**互不交叉、不踩工作区** | 按需 Git Worktree 并发隔离编排 |
| 3 | **IM 聊天记录巡检与遗漏反馈** | 定时或主动查看 IM 记录，分析是否有遗漏的沟通需求/承诺事项；无异常静默，有遗漏再提醒 | OpenClaw Cron + `[NO_ALERT]` 静默巡检 |
| 4 | **每日代码提交与功能总结** | 定时或主动汇总当日提交记录、完成的任务与改动功能，形成精炼日报并沉淀记忆 | OpenClaw Daily Briefing |
| 5 | **自由沟通与记录想法** | 随时在主对话聊想法、记新点子、做跨项目问答，**不受后台 Worker 多轮调试过程刷屏干扰** | OpenClaw `main` 会话定位 |
| 6 | **分层记忆赋能全流程** | 记住工作项目映射、规范约定、历史任务与踩坑，跨定时/主对话/Worker 复用且不破坏长对话缓存 | `MEMORY.md` + `daily/` + 睡眠蒸馏 |
| 7 | **任务完工汇报与验收** | 清晰看到有哪些任务在跑、做到第几步、完工结果与改动分支，支持看完即消、一键打开或验收归档 | Codex App Inbox / Cursor Automations |

### 1.2 当前 Phase 1–4A 实现的 5 个架构痛点

1. **主对话身兼两职，必然串台**：[worker-monitor.ts](../src/main/assistant/worker-monitor.ts) 当前使用单份 `pendingCallbacks` / `batchTimer` / `callbackTurnActive`，并将所有 Worker 回调硬编码投递给唯一 `mainSessionId`；独立旁聊（Side Chat）派发的 Worker 也会回流主对话，主对话并行开两个独立任务时更会在时间线与 1.5s 微批消息内交叉混排，破坏 Prompt Cache 并提前触发压缩。
2. **定时会话派发 Worker 存在“生完就死”断层**：[scheduler.ts](../src/main/assistant/scheduler.ts) 在临时会话本轮结束后 `finally` 无条件归档 `sessionId`；若定时任务拉完 Jira Story 并派出了 Worker 1，它刚派完自己就归档了，后续 Worker 1 回调直接落入毫无分析上下文的主对话，串行下一步断链。
3. **定时轮询缺少幂等去重，容易重复派单**：`ManagedWorkerTask` 缺少外部任务键（如 `externalKey: "jira:PROJ-123"`），周期扫描未关单的 Jira Story/Bug 时，容易重复创建第二个任务线或 Worker 去干同一件事。
4. **同代码仓真并发时缺少自动 Worktree 保护**：`worktreeBranch` 仅是 `worker_create` 的可选参数；Story 尚未结项时若又并发跑同仓 Bug 修复、模型漏传 `worktreeBranch`，两个 Worker 会在同一目录互相覆盖文件、切分支、跑测试。
5. **串行步骤与任务进度只靠模型上下文记**：压缩或桌面重启后容易遗忘后续待派发步骤；同时缺少统一的桌面 UI 直观查看全局任务列表、步骤进度与待验收项（若再开一个专用“汇报聊天会话”又会退化成线性刷屏记录）。

---

## 二、已确认产品与架构决策（全部锁定）

| # | 决策项 | 已确认定稿结论 |
| --- | --- | --- |
| 1 | **三层角色分离** | **1 层主对话（Main Session）**：自由聊天、记点子、跨项目问答/汇总与下达高阶指令。<br>**2 层专属任务对话 / 独立旁聊（Coordinator）**：1 条任务线 = 1 个独立上下文（自动开启 `set_auto_compaction: true`，冠以 `[任务]` 前缀），负责拆解、维护步骤清单、串行/并行编排与多轮矫正闭环；结项 `task_finish` 时**默认自动归档自身（`archiveCoordinator: true`）**保持侧栏清爽。<br>**3 层执行 Worker（普通 `pi-web` 会话）**：业务代码仓一线编码与测试，随时支持 `human_takeover` 人工接管。 |
| 2 | **默认汇报策略（`inbox-only`）** | 任务完工、异常与定时任务结果**默认只进桌面「任务 & 收件箱」UI + 桌面系统通知 + `memory/daily/YYYY-MM-DD.md` + 尾部动态任务台账感知，不往主对话发消息**；同时提供设置项 `reportToMainMode: "inbox-only" \| "alerts-only" \| "summary"`（默认 `"inbox-only"`）。 |
| 3 | **统一「任务 & 收件箱」抽屉 + `Ctrl+Shift+J`** | Inbox **不是聊天会话**，而是与「任务进度 UI」合一的右侧停靠抽屉面板：通过主进程 `RightDockCoordinator` 与「独立输入工作区」互斥共享右侧宽度槽位（不遮挡 `WebContentsView`，消除关闭覆盖隐患），跟随 `pi-web` 主题 CSS 变量，遵循 **Inbox Zero（看完即消）**；支持跨视图快捷键 **`Ctrl+Shift+J`** 与视图菜单入口。 |
| 4 | **谁发起、谁收口 + 2 层兜底监护** | 独立旁聊派发的 Worker 全程留在原旁聊闭环，**0 侵入主对话**；2 层协调会话派发的 Worker 只回调该协调会话；定时会话一旦派生出活跃子 Worker **自动留存升级为 2 层协调会话**；同时 `WorkerMonitor` 对活跃 2 层 Job 做兜底活性对账，防止漏调 `task_finish` 造成僵尸 Running 任务。 |
| 5 | **按需同仓并发 Worktree + 验收默认保留** | **不默认建 Worktree**：代码仓当前无其他活跃托管任务时，直接在主仓库目录执行（零额外分支开销）；**仅当跨任务线同仓并发或同任务线多 Worker 并行时**自动创建独立 Git Worktree（`assistant/<slug>-<4hex>`）；同任务线内前序 Worker 停在 `review_pending` 时不盲建空 Worktree，而是引导续推或先 `worker_complete` 结项以复用主目录。收件箱「验收并归档」**默认保留 Worktree**，仅在用户显式勾选「同时清理干净的 Worktree」时才清理。 |
| 6 | **全局单号去重 + 定时权限协同** | `externalKey` 统一跨「未结项 `jobs[]` + 未终态 `tasks[]` + 内存 `inFlightExternalKeys`」幂等去重；定时拉单遵循权限模式——`smart`/`auto` 直接派发并硬约束**默认禁自动 `git push` / 禁自动关单**，`ask` 模式下无头定时巡检只产出拆解提案入收件箱，不调受控写工具避免无头中止。 |
| 7 | **L1 首尾分层注入保缓存** | `messages[0]` 仅保留低频静态 `[Session Role]` + `MEMORY.md` + `SCRATCHPAD.md`；动态 `[Assistant Active Tasks]`（≤ 512B）拆为独立瞬态消息注入在**最新用户消息之前（对话尾部）**，防止后台任务状态变更击穿所有长对话的历史前缀 Prompt Cache。 |

---

## 三、总体架构与核心规则

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│                  Electron Desktop (pi-web-desktop 宿主层)                     │
│                                                                              │
│  [顶部栏按钮: 任务 #tasks-toggle (角标/运行点) | Ctrl+Shift+J]                 │
│           ⇅                                                                  │
│  [右侧停靠抽屉: 任务 & 收件箱面板 #task-panel]                                 │
│     • 待处理 (Inbox)：完工待验收 / 异常告警 / 定时巡检与日报 / 记忆提案       │
│     • 进行中 (Running)：任务线(单号 + 步骤 2/3) + 挂载 Worker/Worktree 状态    │
│     • 已完成 (Done)：折叠历史与关键词过滤                                     │
│     • RightDockCoordinator 互斥调度「独立输入」与「任务面板」右侧宽度槽位      │
└──────────────────────────────┬───────────────────────────────────────────────┘
                               │ IPC (ASSISTANT_INBOX_IPC / sandbox preload)
┌──────────────────────────────▼───────────────────────────────────────────────┐
│              主进程编排与状态层 (src/main/assistant/)                          │
│                                                                              │
│  ControlServer ── 剥离 _callerSessionId ──┬─→ TaskStore (assistant-tasks v2) │
│    • context-memory 返回静态前缀 + 尾部台账 │     • jobs[] (任务线 + 步骤清单)  │
│                                           │     • tasks[] (Worker + 去重键)  │
│  WorkerMonitor ── 按 originSessionId 分桶  ├─→ InboxStore (assistant-inbox v1)│
│    • Map<sessionId, callbackQueue/timer>  │     • dedupeKey 原地更新 / 消解   │
│    • Map<sessionId, notifyTurnState>      └─→ 同步预占锁 inFlightRepo/Key    │
│    • 2 层 Coordinator Job 活性兜底监护                                        │
│                                                                              │
│  Scheduler (croner 常驻)                                                     │
│    • 派生了活跃 Worker → 不归档，自动升级为 2 层 Coordinator Job (+自动压缩)   │
│    • 无子 Worker (IM 巡检/日报/蒸馏) → 归档 + 写 daily/ + 入 Inbox + 系统通知  │
└───────┬───────────────────────────────┬───────────────────────────────┬──────┘
        │ 尾部台账感知（默认零灌水）       │ SSE /events?sessionId=<id>    │
        ▼                               ▼                               │
[1 层：主对话 Main Session]     [2 层：专属任务对话 / 旁聊]              │
  • 自由聊天 / 记点子            • Story-123 协调会话（串行/并行步骤）    │
  • 跨项目问答 / 汇总            • Bug-456 协调会话（多轮调试闭环）       │
  • 遇复杂/代码任务 →             • 定时任务升级留存的批量协调会话         │
    coordinator_spawn 下沉        • 用户手开的独立旁聊（谁发起谁收口）     │
                                        │ worker_create / worker_send   │
                                        ▼                               │
                                [3 层：Worker 会话 (普通 pi-web 会话)] ◄─┘
                                  • 单任务直跑主目录；同仓真并发自动 Git Worktree
                                  • 随时人工接管（human_takeover 自动让权）
```

### 5 条核心路由、隔离与生命周期规则

1. **Origin-Session 分桶路由规则**：
   - `worker_create` / `worker_adopt` 自动记录调用方 `originSessionId`；
   - 所有 `turn_completed`、`waiting_input`、`human_takeover`、`max_turns_reached`、`failed` 回调、1.5s 微批定时器与通知抑制状态均按 `originSessionId` 独立分桶，不同任务线/不同旁聊绝不合并或串台；
   - 仅当 `originSessionId` 缺失（兼容 `v1` 旧数据）或投递时源会话返回 `404`（已被用户删除）时，才降级回退到 `mainSessionId`（404 降级时同步写入 `InboxStore` 提示）。
2. **复杂任务下沉 2 层与自动归档规则**：
   - `APPEND_SYSTEM.md` 引导主对话遇到代码改动、Jira Story/Bug、多步/并行执行任务时，优先调用 `coordinator_spawn` 创建独立 2 层协调会话接手（自动开启 `set_auto_compaction: true`，命名 `[任务] ...`）；
   - 用户主动在独立旁聊里直接派发单任务 Worker 时，由该旁聊直接充当协调者闭环；
   - 2 层协调会话调用 `task_finish` 结项且名下已无活跃子 Worker 时，默认自动归档该 2 层协调会话（`archiveCoordinator: true`），保持侧栏清爽，随时可从收件箱卡片或已归档列表一键打开回溯。
3. **定时任务“升级留存 vs 立即归档”分流规则**：
   - 定时会话首轮跑完后，检查 `taskStore.listActiveByOriginSession(scheduleSessionId)` 及 `taskStore.findActiveJobByCoordinator(scheduleSessionId)`；
   - **有活跃子 Worker / 活跃 Job**（如定时拉取 Jira Story/Bug 并已派单）：**跳过归档**，自动登记/绑定为 `AssistantTaskJob`（`source: "schedule"`, `coordinatorSessionId: scheduleSessionId`），开启 `set_auto_compaction: true` 并重命名为 `[任务·定时] <schedule.name>`，留存承接后续所有子 Worker 回调与串行推进，直至 `task_finish`；
   - **无活跃子 Worker**（如 IM 遗漏巡检、每日总结、睡眠记忆蒸馏、`ask` 模式下的拆解提案）：照旧归档临时会话 → 写 `memory/daily/YYYY-MM-DD.md` → 若非 `[NO_ALERT]` 则写入 `InboxStore` 卡片（携带 `sessionId`）+ 弹系统通知（仅当 `reportToMainMode` 允许时才同步推送主对话）。
4. **按需同代码仓并发 Worktree 保护矩阵**（先经 `POST /api/cwd/validate` 取真实 `projectRoot` 并经 `resolveRealOrLexicalPath` 归一化为 `groupRoot`，配合内存同步 `inFlightRepoCreations` 预占锁消除同一轮并行 Tool Call 的 TOCTOU 竞态）：

   | `groupKind === "repo"` 时的同仓占用状态 | `worker_create` 行为 |
   | --- | --- |
   | 显式传入了 `worktreeBranch` | 按指定分支名调用 `POST /api/worktrees`（`cwd = projectRoot`）创建隔离工作区 |
   | 同 `projectRoot` 下无任何未终态托管 Worker，且无 `inFlight` 创建中任务 | **不建 Worktree**，直接在主仓库目录执行（日常单任务零开销） |
   | 仅**同一 `jobId`** 下存在已跑完停在 `review_pending` 的同仓 Worker（无 `running`/`waiting_input`/`inFlight`，也无其他 Job 占用） | **不盲建空 Worktree**，返回明确工具提示：引导协调者对原 Worker `worker_send` 续推，或先 `worker_complete` 结项原 Worker 后再在主目录派下一步（确需从基线分支独立并行可显式传 `worktreeBranch`），防止新 Worktree 从旧 `HEAD` 检出丢掉上一步未提交改动 |
   | 存在**跨任务线（不同 `jobId`）**的未终态同仓 Worker，或**同任务线**已有 `running` / `waiting_input` / `inFlight` 的并行同仓 Worker | **强制自动创建独立 Git Worktree**：分支名 `assistant/<slug>-<4hex>`（优先用 `externalKey` 生成 ASCII slug；遇 `409 branch_in_use` 自动换随机后缀重试 1 次）；若仍失败则**显式报错拒绝派发**，绝不静默退回主目录互踩 |

5. **2 层协调会话活性兜底监护规则**：
   - 只要存在 `status === "running"` 的 `AssistantTaskJob`，`WorkerMonitor` 即保持轮询；
   - 当某 `running` Job 名下已无 `running | waiting_input` 子 Worker、且对应 `coordinatorSessionId` 无待投递/正在投递的微批回调并持续空闲超过宽限期（如 `≥ 3s`）时：
     - 若协调会话处于 `awaitingInput` 或在 `ToolApprovalRegistry` 中有未决审批 → 自动标 `job.status = "needs_attention"`，写入 `InboxStore`（`task_attention`）并弹通知；
     - 若协调会话已完全空闲却漏调 `task_finish` → 自动提取其末尾回复文本将 Job 收敛为 `ready_for_review`，写入 `InboxStore`（`task_completed`）并弹通知，彻底杜绝僵尸 Running 任务与 `externalKey` 永久锁死。

---

## 四、数据模型与版本化 JSON 持久化（向下兼容）

全部沿用项目统一的 `writeJsonAtomic`（`.tmp + renameSync` + Windows 短暂锁文件容错），**不引入 SQLite 或新持久化框架**。

### 4.1 `assistant-tasks.json`（`v1 → v2` 平滑迁移）

- **兼容策略**：读取旧 `version: 1` 文件时自动补齐 `jobs: []`；旧 `ManagedWorkerTask` 缺少 `originSessionId` 时运行时按 `mainSessionId` 兜底；写盘统一落 `version: 2`。
- **裁剪上限**：终态 `jobs`（`completed` / `failed` / `cancelled`）与终态 `tasks`（`completed` / `failed` / `cancelled`）分别最多保留最近 **200 条**，未终态活跃项全部保留（注：`ready_for_review` 与 `needs_attention` 在用户验收/消掉前属于待验收活跃态，不参与历史裁剪，但**不阻塞**新单号，若同 `externalKey` 已进入 `ready_for_review` 是否放行由 `isActiveBlockingJobStatus` 明确界定：`running` / `needs_attention` / `ready_for_review` 均视作未结项防重复拉单，验收 `completed` 或 `cancelled`/`failed` 后释放单号）。

```ts
export type TaskJobSource = "chat" | "sidechat" | "schedule";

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
  /** 外部唯一去重键（大小写与首尾空白归一化比较），例如 "jira:PROJ-123"；口头模糊任务可留空 */
  externalKey?: string;
  source: TaskJobSource;
  /** 发起方会话（主对话 / 独立旁聊 / 定时任务） */
  originSessionId?: string;
  /** 实际承接回调、多轮矫正与串行推进的 2 层协调会话 ID */
  coordinatorSessionId?: string;
  /** 来源定时任务 ID（source === "schedule" 时） */
  scheduleId?: string;
  status: TaskJobStatus;
  steps: AssistantTaskStep[];
  finalSummary?: string;
  deliverables?: string[];
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
}

/** ManagedWorkerTask 在现有字段基础上增量扩展 */
export interface ManagedWorkerTaskPatchV2 {
  /** 派发/收编该 Worker 的来源会话 ID（回调目标） */
  originSessionId?: string;
  /** 所属 2 层任务线 ID */
  jobId?: string;
  /** 外部任务单号去重键，如 "jira:BUG-456" */
  externalKey?: string;
  /** 自动或显式创建的 Git Worktree 分支名（UI 展示依据） */
  worktreeBranch?: string;
}
```

### 4.2 `assistant-inbox.json`（`v1` 新增，与 `assistant-tasks.json` 同级）

- **去重机制**：同一 `dedupeKey`（例如 `job:<jobId>:review`、`job:<jobId>:attention`、`worker:<taskId>:alert`、`schedule:<scheduleId>:<date>`、`memory-proposal:<scheduleId>`）原地更新 `summary` / `severity` / `updatedAt` 并重新置 `unread: true, archived: false`，防止反复告警刷屏。
- **过期告警自动消解**：当处于 `waiting_input` / `human_takeover` / `max_turns_reached` / `interrupted` 的 Worker 恢复为 `running` 或结项为 `completed` / `cancelled` 时，自动将对应的 `worker:<taskId>:alert` 收件箱条目置为 `archived: true, unread: false`（若关联 Job 无其他阻塞项则同步恢复 `job.status = "running"`），避免用户事后看到过期阻塞卡片。
- **保留上限**：已归档条目保留最近 **200 条**，未归档条目全部保留。

```ts
export type AssistantInboxKind =
  | "task_completed"
  | "task_attention"
  | "worker_alert"
  | "schedule_report"
  | "memory_proposal";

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
  /** 关联通用会话 ID（如未升级为 Job 的已归档定时巡检/日报/睡眠蒸馏会话） */
  sessionId?: string;
  coordinatorSessionId?: string;
  workerSessionId?: string;
  branchOrWorktree?: string;
  unread: boolean;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
}
```

### 4.3 `settings.json`（`AssistantSettings` 增量字段）

```ts
export type AssistantReportToMainMode = "inbox-only" | "alerts-only" | "summary";

export interface AssistantSettingsV2Patch {
  /**
   * 后台任务/定时结果是否额外推送到主对话：
   * - "inbox-only"（默认）：仅写入任务 & 收件箱 UI + 系统通知 + daily/ + 尾部台账感知，零打扰主对话
   * - "alerts-only"：仅严重阻塞/异常额外提示主对话
   * - "summary"：任务结项与定时结果也向主对话发精简终稿
   */
  reportToMainMode?: AssistantReportToMainMode;
}
```

- 旧配置缺少 `reportToMainMode` 时在 `normalizeAssistantSettings()` 中自动回落默认值 `"inbox-only"`。

---

## 五、阶段 1 详细设计：核心编排引擎、路由与工具升级

### 5.1 扩展与控制面来源会话透传 + 双层瞬态上下文注入

- **`src/main/assistant/extension-template.ts`**：
  1. **来源会话透传**：`registerControlTool` 的 `execute(_toolCallId, params, _signal, _onUpdate, ctx)`（已只读核对 `@earendil-works/pi-coding-agent` `ToolDefinition.execute` 五参签名完全一致）提取 `const callerId = getSessionId(ctx); const effectiveId = callerId !== "default" ? callerId : sseSessionId || "default";`，在发往 `/tools/<name>` 的 JSON 请求体中附带 `_callerSessionId: effectiveId`。
  2. **首尾双槽位瞬态上下文（保住 Prompt Cache）**：
     - `context` 钩子请求 `/hooks/context-memory` 获取 `{ prefixText, tailTasksText }`，先过滤掉历史中已有的 `MEMORY_CUSTOM_TYPE ("assistant-l1-memory")` 与 `ACTIVE_TASKS_CUSTOM_TYPE ("assistant-active-tasks")`；
     - `prefixText`（静态：`[Session Role]` + `MEMORY.md` + `SCRATCHPAD.md`，`timestamp: 0`，`display: false`）仍插在 **`messages[0]`**；
     - `tailTasksText`（动态：`[Assistant Active Tasks]`，≤ 512 UTF-8 字节，`timestamp: 0`，`display: false`）插在**最后一条 `role === "user"` 消息之前**（若尚无 user 消息则放尾部），既让当前轮模型实时掌握全局任务进度与单号，又不改动任何历史前缀字节。
- **`src/main/assistant/control-server.ts`**：
  - 在 `/tools/*` 入口读取并剥离 `body._callerSessionId` 作为 `callerSessionId`；同时在 `canonicalizeArgs` 中剔除 `_callerSessionId` 作为双重保险，确保绝不影响 `ask` 模式参数指纹校验。

### 5.2 `WorkerMonitor` 分桶路由、按需 Worktree 与 2 层兜底监护

- **队列与防抖分桶**：
  - 单份 `pendingCallbacks` / `batchTimer` / `flushing` 重构为：
    - `pendingCallbacksBySession = new Map<string, WorkerCallbackEvent[]>()`
    - `batchTimersBySession = new Map<string, ReturnType<typeof setTimeout>>()`
    - `flushingSessions = new Set<string>()`
  - 同一目标会话内的并发子 Worker 维持 1.5s 微批合并；不同会话间物理隔离。
- **通知抑制状态分桶（保留 `shouldSuppressSessionNotification(sessionId)` 契约签名）**：
  - `turnStateBySession = new Map<string, { callbackActive: boolean; orchestrated: boolean }>()`；
  - `onSessionUserTurnStarted(sessionId, prompt)`（兼容保留 `onMainUserTurnStarted` 委托调用）按各自 `sessionId` 记录回调唤醒轮次；
  - `shouldSuppressSessionNotification(sessionId)` 分级判定：
    1. **2 层协调会话**（`taskStore.isCoordinatorSession(sessionId)`）：全程返回 `true` 抑制每轮网页原生完成通知（统一由 `task_finish` 或 `worker_alert` 发精准通知，杜绝后台多轮编排狂弹 Toast）；
    2. **主对话或用户手开的独立旁聊**：当处于 `callbackActive && orchestrated && hasActiveRunningWorkersForOrigin(sessionId)` 时返回 `true` 抑制中间编排轮次，否则返回 `false`；注意 `hasActiveRunningWorkersForOrigin` **严格按 `originSessionId` 过滤**，绝不因会话 B 在跑 Worker 而误吞会话 A 的通知；
    3. **3 层托管 Worker**：维持现有 `workerNotifyMode`（`silent` / `all-turns` / `alerts-only`）；
    4. **普通手动开发会话**：恒返回 `false`。
- **回调投递与页签刷新保护**：
  - `resolveCallbackTarget(task)`：优先 `task.originSessionId` → 缺失或 `404` 回退 `mainSessionId`；
  - 优先经扩展每会话 SSE `/events?sessionId=<targetId>` 无气泡唤醒，未连接时先 `get_state` 唤醒再回退 `promptSession(targetId, message, "followUp")`；
  - **仅当 `targetId === mainSessionId`** 时才调用 `onRefreshMainTab(mainSessionId)`，防止后台协调会话回调误把助手固定页签强切走。
- **同步预占锁与按需并发 Worktree**：
  - 维护 `inFlightExternalKeys = new Set<string>()` 与 `inFlightRepoCreations = new Map<string, number>()`（在首个 `await` 前完成去重校验或仓库目录预占，`finally` 释放）；
  - `groupKind === "repo"` 时先调用 `validateCwd(resolvedDir.cwd)` 获取真实 `projectRoot`，并用 `resolveRealOrLexicalPath(projectRoot)` 作为规范化 `groupRoot` 与 `/api/worktrees` 的 `cwd`（兼容传入仓库子目录场景）；
  - 严格按 §三规则 4 的四分支矩阵决定「直跑主目录 / 提示串行续推或先结项 / 自动建 `assistant/<slug>-<4hex>` Worktree（409 重试 1 次）」。
- **同步维护 `TaskStore.jobs`、收件箱告警与 2 层活性兜底**：
  - Worker 进入阻塞/失败态时同步更新关联 Job 为 `needs_attention` 并 upsert `InboxStore` `worker_alert`；恢复运行或结项时自动归档对应旧 `worker_alert`；
  - `pollOnce()` 末尾执行 `pollActiveJobsOnce()` 落实 §三规则 5 的 2 层协调会话活性兜底监护；
  - `reconcileOnBoot()` 同时对账未终态 Worker 与 `running` 态 Job，结果统一写入 `InboxStore`，默认 `inbox-only` 下不再向 `mainSessionId` 注入重启汇总消息。

### 5.3 `Scheduler` 定时任务升级留存、权限协同与收件箱分流

1. **`ask` 模式无头安全提示词后缀**：
   - 当 `settings.permissionMode === "ask"` 时，向非睡眠蒸馏定时任务自动附加 `[无头权限模式(ask)约束]`：仅执行只读查询与问题分析，输出结构化任务拆解提案写入收件箱，不直接调用 `worker_create` / `coordinator_spawn` 等受控写工具（避免触发 `awaitingInput` / 审批拦截导致无头会话失败）。
2. **执行完毕分流检测**：
   - 在 `finally` 归档 `sessionId` 前，查询 `taskStore.listActiveByOriginSession(sessionId)` 与 `taskStore.findActiveJobByCoordinator(sessionId)`：
     - **存在活跃子 Worker 或活跃 Job**：
       - **跳过归档**该 `sessionId`；
       - 若尚无关联 Job，则自动创建 `AssistantTaskJob`（`source: "schedule"`, `originSessionId: sessionId`, `coordinatorSessionId: sessionId`, `scheduleId: schedule.id`）；
       - 调用 `sendAgentCommand(sessionId, { type: "set_auto_compaction", enabled: true })` 并重命名为 `[任务·定时] ${schedule.name}`；
       - 更新定时任务记录 `lastStatus: "ok"`，由该留存会话继续承接子 Worker 回调直至 `task_finish`。
     - **不存在活跃子 Worker**：
       - 维持原有行为，立即归档临时会话 `setSessionsUiState([sessionId], { archived: true })`；
       - 非 `[NO_ALERT]` 时执行：`appendDailyLog(...)` + `inboxStore.upsert({ ..., sessionId })`（睡眠蒸馏标 `memory_proposal`，其余标 `schedule_report`）+ `emitNotification(...)`；
       - **仅当** `reportToMainMode === "summary"` 或（`reportToMainMode === "alerts-only" && status !== "ok"`）时，才调用 `deliverSummaryToMainSession(...)`。

### 5.4 新增与增强工具清单及主会话/退出边界加固

| 工具名 | 动作与关键参数 | 权限级别 | 核心约束 |
| --- | --- | --- | --- |
| `coordinator_spawn`（新增） | 在 `assistant-workspace` 创建独立 2 层协调会话并登记 `AssistantTaskJob`：`title`, `brief`, `externalKey?`, `steps?`, `prompt`, `provider?`, `modelId?`, `thinkingLevel?` | **受控写**（加入 `CONTROLLED_CUSTOM_TOOLS`） | `externalKey` 全局未结项幂等防重；新会话自动开启 `set_auto_compaction: true` 并重命名 `[任务] ...`；记录 `originSessionId = callerSessionId` 与 `coordinatorSessionId = newSessionId` |
| `task_plan`（新增） | 创建或更新任务线步骤清单：`jobId?`, `title?`, `brief?`, `externalKey?`, `steps: [{ id?, title, status, workerTaskId?, note? }]` | 低风险台账写（限定 `TaskStore` 内放行） | 未传 `jobId` 时自动匹配当前 `callerSessionId` 绑定的活跃 Job；防压缩或重启丢失串行步骤 |
| `task_finish`（新增） | 2 层任务线结项：`jobId?`, `status: "ready_for_review" \| "completed" \| "failed"`, `summary`, `deliverables?`, `archiveCoordinator?` | 低风险结项写（默认 `archiveCoordinator: true`） | ① 更新 Job 状态与摘要；② 写入 `InboxStore`（`task_completed` / `task_attention`）；③ 写 `memory/daily/YYYY-MM-DD.md`；④ 弹 1 次通知；⑤ 按 `reportToMainMode` 决定是否推主对话；⑥ 当 `archiveCoordinator !== false` 且名下无活跃子 Worker 时自动归档该 2 层协调会话 |
| `task_list`（新增） | 查询任务线台账：`includeFinished?`, `externalKey?` | 只读（全模式放行） | 返回 Job、外部单号、步骤进度（如 `2/3`）、协调会话与挂载的子 Worker / Worktree 摘要 |
| `worker_create`（增强） | 新增 `jobId?`, `externalKey?` | **受控写**（既有） | ① 记录 `originSessionId = callerSessionId`；② `externalKey` 全局去重（`jobs` + `tasks` + `inFlight`）；③ 未传 `jobId` 且调用方已绑 Job 时自动挂入；④ 落实 §三规则 4 的**按需同仓并发 Worktree 矩阵** |
| `worker_adopt`（增强） | 新增可选 `jobId?` | **受控写**（既有） | 补记 `originSessionId = callerSessionId` 与可选 `jobId?`，回调回到执行收编的会话 |
| `worker_list`（增强） | 支持 `jobId?` 过滤，输出带 `externalKey`、`worktreeBranch`、`originSessionId` | 只读（既有） | 与 `task_list` 口径一致 |

- **配套生命周期加固（`AssistantService`）**：
  1. **主会话防误绑**：`validateMainSessionCandidate(summary, sessionId)` 显式拒绝 `taskStore.isCoordinatorSession(sessionId)` 与 `scheduler.isActiveSession(sessionId)`，防止 `mainSessionId === null` 时用户在侧栏点开定时/协调会话将其误绑为主对话。
  2. **退出二次确认防漏计**：`activeTaskSummary()` 除统计活跃 Worker 与运行中定时任务外，纳入「名下暂无活跃子 Worker 但自身仍处于 `running` 态的 2 层 `AssistantTaskJob`」（覆盖串行步骤切换间隙），同步更新 `buildQuitConfirmPrompt` 明细文案。
  3. **会话侧栏 Scope 全覆盖**：`sidebarScopeForSession(sessionId)` 覆盖托管 Worker（返回 `task.groupRoot`）、2 层协调会话与收件箱条目关联的归档定时会话（返回 `assistant-workspace`），确保从收件箱点开任何卡片均不落入普通页签 `excludedRoots` 过滤盲区。

### 5.5 提示词与尾部台账格式规范

- **尾部瞬态台账 `[Assistant Active Tasks]`（上限 `512` UTF-8 字节，按整行截断）**：
  - 仅在存在未结项 Job、未挂 Job 的孤儿活跃 Worker 或当日近期已完成 Job（最多 8 条）时生成，不含 `autoTurns` 等高频抖动数字：
    ```text
    [Assistant Active Tasks]
    - [running] jira:PROJ-123 登录重构 (2/3)
    - [running] jira:BUG-456 空指针修复 (1/1) wt=assistant/jira-bug-456-a1b2
    - [ready_for_review] jira:PROJ-120 导出优化 (待验收)
    ```
- **前缀 L1 记忆 `[Assistant Memory]` + `[Assistant Scratchpad]`（上限保持 `L1_MEMORY_MAX_BYTES = 2048` UTF-8 字节）**：保持在 `messages[0]` 不变。
- **更新 `[Session Role]` 与 `APPEND_SYSTEM.md`（严格 `< 1024` UTF-8 字节）**：
  - `[Session Role]` 区分「2 层专属任务协调会话（绑定了 Job，完成后调 `task_finish` 结项归档）」与「用户手开的独立旁聊（派发的 Worker 回调直接回本旁聊闭环）」；
  - `APPEND_SYSTEM.md` 明确：主对话遇开发/Jira/多步任务优先 `coordinator_spawn` 下沉；派单带 `externalKey` 防重；串行同仓任务复用 `worker_send` 或先 `worker_complete` 后再派下一步；默认禁自动 `git push` 与自动关单。

---

## 六、阶段 2 详细设计：桌面端「任务 & 收件箱」右侧抽屉 UI

### 6.1 `RightDockCoordinator` 右侧停靠槽互斥协调（零遮挡、零宽度泄漏）

- 抽屉 DOM 挂载在 Electron 渲染层 [src/renderer/tabbar/index.html](../src/renderer/tabbar/index.html)（与 `#draft-panel` 同级，绝不注入 `pi-web` DOM）。
- **独立槽位协调器 `RightDockCoordinator`**（新增纯逻辑模块 `src/main/tabs/right-dock.ts`，可无 Electron 独立单测）：
  - 维护 `draft` 与 `tasks` 两个独立槽位的 `{ open, width }` 状态；`DraftWorkspace` 不再直接调用 `tabs.setReservedRightWidth(px)`，而是调用 `rightDock.setSlot("draft", open, width)`，任务面板调用 `rightDock.setSlot("tasks", open, width)`；
  - **互斥切换**：展开 `tasks` 时自动调用 `draftWorkspace.close()`（草稿完整保留），此时 `rightDock` 输出 `tasks` 的宽度给 `tabs.setReservedRightWidth(px)`，彻底消除 `draftWorkspace.close()` 把刚展开的任务面板宽度覆盖回 `0` 的隐患；反之展开 `draft` 时自动收起 `tasks`；
  - **窗口缩放与窄窗分屏保护**：
    - 面板拖拽调宽范围：最小 `300px`、最大 `560px`、默认 `380px`，且不超过窗口宽度的 `60%`；主窗口 `resize` / `maximize` / `unmaximize` 时自动重新钳制并同步 `WebContentsView` bounds；
    - 当窗口宽度 `< 1000px` 且用户在抽屉内点击「分屏看 Worker」（`splitRight: true`）时，自动收起抽屉释放横向空间，避免右侧分屏窗格被过度挤压；
  - 关闭助手开关或设置 `PI_WEB_DESKTOP_DISABLE_ASSISTANT=1` 时，自动隐藏顶部栏入口、收起 `tasks` 槽位并归还右侧宽度。

### 6.2 顶部栏入口、分级角标与跨视图快捷键 `Ctrl+Shift+J`

- **顶部栏按钮**：在 `src/renderer/tabbar/index.html` 的 `.tool-actions` 中（`#split-button` 与 `#draft-toggle` 旁）新增紧凑按钮 `#tasks-toggle`（助手未启用时 `hidden`）：
  - 存在运行中 Job / Worker / 定时任务 → 显示轻量运行状态点；
  - 存在未读收件箱项（`unread && !archived`）→ 显示数字角标（含 `warning` / `error` 时橙红色高亮，仅 `info` 时主题强调色）。
- **跨视图快捷键 `Ctrl+Shift+J`**：
  - 在 [src/main/tabs/tab-manager.ts](../src/main/tabs/tab-manager.ts) 的 `attachShortcuts` 中统一拦截 `Ctrl+Shift+J`（覆盖所有 `pi-web` `WebContentsView` 与外层 `tabbar` 焦点态），并在 [src/main/menu.ts](../src/main/menu.ts) 视图菜单增加「任务 & 收件箱 (`Ctrl+Shift+J`)」菜单项（助手未启用时静默忽略或置灰）。

### 6.3 抽屉内三栏视图与卡片交互闭环

顶部 Tab 切换（带计数）：`待处理` / `进行中` / `已完成`，右上角提供「全部已读」与收起按钮 `×`（`Esc` 可收起）。视觉样式 100% 复用 `--bg`、`--bg-panel`、`--border`、`--text`、`--accent`、`--warn`、`--err` 等已同步的 `pi-web` 主题 CSS 变量。

| 分栏 | 展示内容 | 快捷操作与闭环行为 |
| --- | --- | --- |
| **`待处理（Inbox）`** | ① 任务完工待验收（`task_completed`）<br>② 任务/Worker 等确认、失败、达轮次上限、人工接管（`task_attention` / `worker_alert`）<br>③ 定时任务结果（IM 遗漏提醒 / 每日总结，`schedule_report`）<br>④ 睡眠记忆更新提案（`memory_proposal`）<br>*卡片显示：严重度色标、单号标签、标题、2~3 行摘要、分支/Worktree 名、相对时间* | • **打开对话**：聚焦或新开对应 2 层协调会话 / 归档定时会话页签<br>• **分屏看 Worker**：调用 `openWorkerTab(workerSessionId, { splitRight: true })`（窗口 `< 1000px` 自动收起抽屉）<br>• **验收并归档**（`acceptJob`）：标记 Job `completed` + 归档卡片与相关会话；**默认保留 Worktree**，卡片内提供显式可勾选复选框 **「同时清理干净的 Worktree」**（勾选后脏工作区仍安全保留并提示）<br>• **已读 / 消掉**：`markRead` / `dismissItem`（Inbox Zero）<br>• **转到主对话确认**（`memory_proposal` 专属）：切回主对话并将提案摘要与 `#session:<id>` 预填进输入框草稿，由用户回车通过原生发送流程确认 |
| **`进行中（Running）`** | 活跃 `AssistantTaskJob` 卡片 + 未挂 Job 的独立活跃 Worker 卡片：<br>• 单号标签（如 `PROJ-123`）+ 标题 + 状态徽章<br>• 步骤清单与进度条/计数（如 `2/3`）<br>• 挂载 Worker 列表（运行态 / 仓库名 / Worktree 分支 / 轮次 `autoTurns/maxAutoTurns`） | • **打开任务对话**<br>• **分屏看 Worker**<br>• **中止任务**（`abortJob` / `abortWorker`：中止下属运行中会话，标记 `cancelled` 并消解关联阻塞告警） |
| **`已完成（Done）`** | 已结项 Job 与已归档收件箱历史（默认精简折叠，支持按单号/标题本地关键词实时过滤） | • **回溯原会话**<br>• **恢复到待处理**（可选轻量能力） |

> **助手固定页签跳回主对话修复**：加固 `TabManager.activateOrOpenPath(targetPath)`——当目标会话为 `mainSessionId` 且助手固定页签当前正停留在某个旁聊或其他会话 URL 时，除了 `activate(assistantTab.id)` 外，自动将其导航回 `/?session=<mainSessionId>`。

### 6.4 IPC 与 Sandbox Preload 契约

- **`src/shared/types.ts`**：新增
  - `ASSISTANT_INBOX_IPC`（`getSnapshot`, `toggle`, `open`, `close`, `setWidth`, `markRead`, `markAllRead`, `dismissItem`, `restoreItem`, `acceptJob`, `abortJob`, `openSession`, `confirmProposalInMain`, `changedEvent`）；
  - `AssistantTaskPanelSnapshot`（`enabled`, `open`, `panelWidth`, `minPanelWidth`, `maxPanelWidth`, `unreadCount`, `hasWarning`, `runningCount`, `inbox`, `runningJobs`, `orphanWorkers`, `doneJobs`, `archivedInbox`）；
  - `AssistantTaskPanelApi`。
- **`src/preload/tabbar.ts`**：严格遵守 `sandbox: true` 约束——**内联通道字符串常量 `TASK_CH`、仅使用 `import type`**（绝不 `require` 共享 chunk），暴露 `window.piWebAssistantTasks`。
- **节流快照广播**：`TaskStore` / `InboxStore` / `RightDockCoordinator` 状态变化经 80~120ms 合并节流后向窗口推送 `ASSISTANT_INBOX_IPC.changedEvent`，避免后台轮询造成高频无意义重绘。

---

## 七、分阶段实施流程与文件级改造总表

实施采用 **2 大阶段、4 个小步可回归里程碑（M1 → M2 → 检查点 → M3 → M4）**。每个里程碑完成后必须跑通对应自动化门禁测试，保持仓库随时可编译、可运行。

### 7.1 四里程碑推进与门禁路线

1. **阶段 1A · 里程碑 M1（数据存储 v2 + Origin-Session 分桶路由底座）**
   - 完成 `types.ts` / `shared/types.ts` / `settings.ts` 新类型与 `reportToMainMode` 默认兼容；
   - 完成 `stores.ts` 的 `AssistantTaskStore` `v1 → v2` 迁移与 `AssistantInboxStore` `v1`（含 `dedupeKey` upsert、裁剪与过期告警自动消解）；
   - 完成 `extension-template.ts` `_callerSessionId` 透传与首尾双槽位瞬态上下文钩子，`WorkerMonitor` 按 `originSessionId` 分桶队列/防抖/通知抑制，修正旁聊 `[Session Role]`。
   - **M1 门禁**：`npm run typecheck`、`npm run check:assistant-model`、`npm run check:assistant-store`、`npm run check:worker-monitor`。
2. **阶段 1B · 里程碑 M2（三层编排工具 + 定时升级留存 + 按需并发 Worktree + 2 层兜底监护）**
   - 完成 `WorkerMonitor` 的 `inFlight` 预占锁、按需同仓并发 Worktree 四分支矩阵、2 层 Job 活性兜底监护与 `reconcileOnBoot` 升级；
   - 完成 `ControlServer` & `extension-template.ts` 的 4 个新工具（`coordinator_spawn`、`task_plan`、`task_finish`、`task_list`）、`worker_*` 增强、尾部动态任务台账生成与新版 `APPEND_SYSTEM.md`（< 1024B）；
   - 完成 `Scheduler` 派生 Worker 自动升级留存、`ask` 模式无头提示词保护与 `reportToMainMode` 分流；完成 `AssistantService` 主会话防误绑、退出活跃 Job 计数、`sidebarScopeForSession` 扩展与设置页 `reportToMainMode` 下拉项。
   - **M2 门禁（★阶段 1 汇报检查点）**：扩展 `check:scheduler` / `check:contracts`，全量通过 `npm run typecheck`、`npm run check`、`npm run build`。**建议在此暂停汇报验证结果，确认无误后再进入阶段 2。**
3. **阶段 2A · 里程碑 M3（`RightDockCoordinator` + 面板业务动作闭环 + Sandbox IPC + `Ctrl+Shift+J`）**
   - 完成 `src/main/tabs/right-dock.ts` 互斥停靠槽协调器并与 `DraftWorkspace` 接线（含窗口 `resize` 重钳制与 `< 1000px` 分屏自动收抽屉）；
   - 完成 `ASSISTANT_INBOX_IPC`、`preload/tabbar.ts` 内联暴露、`acceptJob`（默认保留 Worktree、显式传参才清理干净 Worktree）、`abortJob`、`openSession`（含助手页签旁聊态跳回主对话修复）、`confirmProposalInMain`（预填原生输入框草稿）；
   - 完成 `TabManager.attachShortcuts` 与 `menu.ts` 的 `Ctrl+Shift+J` 跨视图快捷键。
   - **M3 门禁**：新增并跑通 `npm run check:assistant-inbox`，回归 `check:draft-workspace`、`check:contracts`、`npm run typecheck`。
4. **阶段 2B · 里程碑 M4（顶部栏角标 + 「任务 & 收件箱」三栏抽屉 UI + 文档契约同步 + 全量验收）**
   - 完成 `tabbar/index.html`、`style.css`、`tabbar.ts` 与新增 `task-panel.ts`（`#tasks-toggle` 角标/运行点、三栏卡片、验收清理复选框、关键词搜索、拖拽调宽、`Esc` 收起、禁用隐藏）；
   - 同步更新 `scripts/check-topbar-ui.mjs`、`scripts/check-contracts.mjs`、`package.json`（接入 `check:assistant-inbox`）与 `docs/development/pi-web-compatibility.md`。
   - **M4 最终门禁**：全量通过 `npm run typecheck`、`npm run build`、`npm run check`（本机装有 `pi-web` 时含 `npm run smoke`），输出 7 场景人工 GUI 验收指引。

### 7.2 文件级改造总表

#### 阶段 1（M1 + M2）

| 类型 | 文件 | 职责 |
| --- | --- | --- |
| 修改 | `src/shared/types.ts` | 新增 `AssistantReportToMainMode`、`AssistantTaskJob`、`AssistantTaskStep`、`AssistantInboxItem` 等序列化类型及 `AssistantSettings.reportToMainMode` |
| 修改 | `src/main/assistant/types.ts` | 扩展 `ManagedWorkerTask` V2 字段、新增 Job/Inbox 类型与规范化函数、将 `coordinator_spawn` 加入 `CONTROLLED_CUSTOM_TOOLS`、`canonicalizeArgs` 剥离 `_callerSessionId`、新增尾部活跃任务台账构造器（≤512B）、更新 `buildAppendSystemPrompt` 与 `buildQuitConfirmPrompt` |
| 修改 | `src/main/assistant/stores.ts` | `AssistantTaskStore` 升级 `v1 → v2`（`jobs[]` + `tasks[]` 读写、迁移、200 条裁剪、`isCoordinatorSession`、`listActiveByOriginSession`、`findActiveByExternalKey`、`listActiveByRepoRoot`）；新增 `AssistantInboxStore`（`assistant-inbox.json` 原子写、`dedupeKey` upsert、过期阻塞告警归档消解、200 条裁剪） |
| 修改 | `src/main/assistant/extension-template.ts` | `execute` 五参提取 `ctx` 透传 `_callerSessionId`；`context` 钩子支持 `messages[0]` 静态 L1 + 尾部动态活跃任务双瞬态消息；注册 `coordinator_spawn`、`task_plan`、`task_finish`、`task_list`；扩展 `worker_create` / `worker_adopt` / `worker_list` schema |
| 修改 | `src/main/assistant/worker-monitor.ts` | 按 `originSessionId` 分桶重构回调队列/防抖/通知抑制（保持 `shouldSuppressSessionNotification` 签名）；`inFlight` 预占锁与按需同仓并发 Worktree 四分支矩阵；2 层 Job 活性兜底监护；同步更新 `TaskStore.jobs` 与 `InboxStore`；升级 `reconcileOnBoot` |
| 修改 | `src/main/assistant/scheduler.ts` | `ask` 模式附加无头只读提案约束；派生了活跃 Worker 的定时会话跳过归档并升级为 2 层 Coordinator Job（开启自动压缩）；无子 Worker 结果统一入 `InboxStore`（带 `sessionId`）+ `daily/` + 通知，按 `reportToMainMode` 决定是否推主对话 |
| 修改 | `src/main/assistant/control-server.ts` | 剥离 `_callerSessionId`；实现 4 个新工具与增强 `worker_*`；`/hooks/context-memory` 返回 `{ prefixText, tailTasksText }` 并区分 2 层协调会话与旁聊的 `[Session Role]` |
| 修改 | `src/main/assistant/assistant-service.ts` | 接入 `AssistantInboxStore`；`validateMainSessionCandidate` 排除协调/定时会话；`activeTaskSummary` 纳入运行中 2 层 Job；`sidebarScopeForSession` 覆盖协调会话与收件箱会话；暴露桌面任务面板动作接口 |
| 修改 | `src/main/settings.ts` & `src/renderer/settings/{index.html,settings.ts}` | `reportToMainMode` 默认值合并与助手设置区下拉配置（「仅收件箱（推荐）」/「仅异常提醒主对话」/「汇总终稿推主对话」） |

#### 阶段 2（M3 + M4）

| 类型 | 文件 | 职责 |
| --- | --- | --- |
| 新增 | `src/main/tabs/right-dock.ts` | `RightDockCoordinator` 纯逻辑协调器：管理 `draft` 与 `tasks` 独立宽度槽位、互斥开合、窗口 `resize` 宽度钳制与窄窗分屏自动收抽屉 |
| 修改 | `src/shared/types.ts` | 新增 `ASSISTANT_INBOX_IPC`、`AssistantTaskPanelSnapshot`、`AssistantTaskPanelApi` |
| 修改 | `src/preload/tabbar.ts` | `sandbox: true` 安全内联 `TASK_CH` 暴露 `window.piWebAssistantTasks` |
| 修改 | `src/renderer/global.d.ts` | 声明 `window.piWebAssistantTasks` 类型 |
| 修改 | `src/main/tabs/tab-manager.ts` | `activateOrOpenPath` 修复助手页签在旁聊态下跳回 `mainSessionId`；`attachShortcuts` 跨视图拦截 `Ctrl+Shift+J`（通过回调触发任务抽屉切换） |
| 修改 | `src/main/ipc.ts`、`src/main/index.ts` & `src/main/menu.ts` | 注册 `ASSISTANT_INBOX_IPC`；用 `RightDockCoordinator` 串联 `DraftWorkspace` 与任务抽屉；实现 `acceptJob`（默认保留 Worktree）、`abortJob`、`openSession`、`confirmProposalInMain`；视图菜单新增 `Ctrl+Shift+J` 入口 |
| 新增 | `src/renderer/tabbar/task-panel.ts` | 任务 & 收件箱抽屉渲染、三栏切换、验收可选清理 Worktree 复选框、关键词筛选、拖拽调宽、`Esc` 收起与顶部栏角标同步 |
| 修改 | `src/renderer/tabbar/{index.html,tabbar.ts,style.css}` | 顶部栏新增 `#tasks-toggle` 按钮与运行点/角标；挂载 `#task-panel` 抽屉 DOM 与 `--pi-*` 主题跟随样式 |
| 修改 | `scripts/check-*.mjs`、`package.json` & `docs/development/pi-web-compatibility.md` | 新增 `scripts/check-assistant-inbox.mjs` 并接入 `npm run check`；扩展既有检查脚本、`check-contracts.mjs` 内部针脚与兼容性文档 |

---

## 八、验证与回归测试矩阵

### 8.1 自动化回归检查（全部接入 `npm run check`）

| 脚本 | 覆盖重点 |
| --- | --- |
| `check:assistant-model`（扩展） | `reportToMainMode` 旧配置兼容；静态 L1 ≤2048B 与尾部动态任务台账 ≤512B 分离（历史前缀字节不变）；`APPEND_SYSTEM.md` <1024B；`_callerSessionId` 不污染 `ask` 参数指纹；`coordinator_spawn` 受 `ask` 模式审批保护 |
| `check:assistant-store`（扩展） | `assistant-tasks.json` `v1 → v2` 无损迁移、200 条终态裁剪；`AssistantInboxStore` 原子写、`dedupeKey` 原地去重更新、Worker 恢复/结项时旧 `worker_alert` 自动归档消解 |
| `check:worker-monitor`（扩展） | **Origin-Session 分桶路由**（旁聊 A / 旁聊 B / 2 层会话 / 主对话并发互不串台、独立微批与通知抑制、404 回退主对话、非主对话不触发 `onRefreshMainTab`）；`externalKey` 跨 `jobs`+`tasks`+`inFlight` 去重；**按需 Worktree 四分支矩阵**（单任务直跑主目录 0 Worktree、同 Job `review_pending` 引导续推/先结项、跨 Job 或并行 `inFlight` 自动建 Worktree、409 重试、失败显式报错）；**2 层 Job 漏调 `task_finish` 空闲兜底收敛** |
| `check:scheduler`（扩展） | 定时会话派出活跃 Worker → **跳过归档**并升级登记为 Coordinator Job + 开启自动压缩；无子 Worker → 正常归档 + 入 `InboxStore`（含 `sessionId`）；`inbox-only` 模式下 0 次调用主对话投递；`ask` 模式注入无头只读提案约束 |
| `check:assistant-inbox`（新增） | `RightDockCoordinator` 互斥逻辑（`DraftWorkspace` ⇄ `TaskPanel` 来回切换与 `close()` 零宽度覆盖泄漏、窗口 `resize` 钳制、`< 1000px` 分屏自动收抽屉）；`acceptJob` **默认保留 Worktree** 且仅在 `cleanupWorktrees: true` 时清理干净 Worktree（脏工作区保留）；`abortJob`、`markRead`/`markAllRead`/`dismissItem`、`confirmProposalInMain` 与主会话防误绑校验 |
| `check:topbar-ui` & `check:contracts`（扩展） | 助手禁用时 `#tasks-toggle` 隐藏；`preload/tabbar.ts` 无共享 chunk 依赖且 `TASK_CH` 与 `ASSISTANT_INBOX_IPC` 通道名逐一对齐；`shouldSuppressSessionNotification` 等核心契约针脚完整 |
| 全量校验 | `npm run typecheck`、`npm run build`、`npm run check`（本机装有 `pi-web` 时加跑 `npm run smoke`） |

### 8.2 人工 GUI 端到端验收清单（覆盖全部 7 个场景）

1. **旁聊独立闭环**：在助手固定页签内新建旁聊并派发单任务 Worker，确认单任务直接在主目录运行（未建多余 Worktree），多轮完成回调均留在旁聊内部，主对话完全无消息插入。
2. **单任务串行 vs Story + Bug 同仓并发隔离**：
   - 单个 Story 串行多步推进时全程复用主仓库目录、0 Worktree；
   - Story 运行/待审期间同时在主对话或定时任务拉起同仓 Bug 修复，确认第 2 条任务线自动创建独立 Git Worktree，两线并行互不覆盖文件且主对话零过程刷屏。
3. **定时任务升级留存与单号去重**：定时任务首次扫描到 `jira:PROJ-123` 派出 Worker 后，确认该定时会话未归档并升级为协调会话；第二次定时扫描到同单号直接跳过不重复派单。
4. **IM 巡检 / 每日总结 / 自由聊天与缓存友好的台账感知**：IM 巡检无遗漏静默归档，有遗漏入收件箱 + 弹通知；每日总结落盘 `daily/` + 收件箱卡片；主对话自由聊想法不被打断，问“今天任务进展如何”能凭尾部动态台账准确回答。
5. **任务 & 收件箱抽屉 UI 与快捷键**：`Ctrl+Shift+J` 在焦点位于 `pi-web` 页面内或顶部栏时均可开关抽屉；打开面板不遮挡对话，与独立输入面板互斥切换无宽度跳变；点「验收并归档」默认保留 Worktree、勾选「同时清理干净的 Worktree」才清理；「转到主对话确认」准确跳回主对话并预填草稿；关闭助手后入口与抽屉完全隐藏。
6. **重启恢复、退出保护与降级**：存在活跃 Worker 或运行中 2 层协调任务时点退出能触发二次确认；重启后对账正确入收件箱且不向主对话灌水；设 `PI_WEB_DESKTOP_DISABLE_ASSISTANT=1` 时普通多页签与分屏 100% 正常。

---

## 九、审阅决议存档（全部已确认）

| # | 议题 | 最终确认决议 |
| --- | --- | --- |
| 1 | 是否默认创建 Git Worktree？ | **否**。平时单一大任务为主，同仓无其他活跃托管任务时直接在主仓库目录执行；仅在跨任务线同仓并发或同任务线并行多 Worker 时自动创建独立 Worktree；同任务线内前序 Worker 停在 `review_pending` 时提示续推或先 `worker_complete` 结项以继续复用主目录。 |
| 2 | 验收归档时如何处理 Worktree？ | **默认保留 Worktree**（防止误删已 commit 尚未 merge 的分支）；抽屉 UI 提供显式勾选项「同时清理干净的 Worktree」，脏工作区始终安全保留并提示。 |
| 3 | 2 层任务协调会话结项后是否自动归档？ | **是**，默认 `archiveCoordinator: true`（名下已无活跃子 Worker 时自动归档），保持侧栏清爽，通过收件箱卡片和已归档视图随时可打开回溯。 |
| 4 | 自动 Worktree 分支命名规范？ | `assistant/<slug>-<4位随机hex>`（优先用 `externalKey` 生成 ASCII slug；遇 `409 branch_in_use` 自动换随机后缀重试 1 次）。 |
| 5 | 定时拉单与权限模式如何配合？ | 跟随权限模式：`smart` / `auto` 下直接派发并硬约束默认禁止自动 `git push` 与自动关单；`ask` 模式下无头定时巡检仅产出拆解提案入收件箱，不调受控写工具。 |
| 6 | 抽屉快捷键与推进流程？ | 增加跨视图窗口快捷键 `Ctrl+Shift+J` 及视图菜单项；实施时按 §七.1 **M1 → M2（阶段 1 检查点）→ M3 → M4** 分步推进与门禁回归。 |
