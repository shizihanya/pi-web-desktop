/**
 * PLAN-06 M3 回归检查：
 * - RightDockCoordinator：draft <-> tasks 严格互斥无 0 宽覆盖泄漏、resize 钳制、
 *   < 1000px 分屏自动收起 vs >= 1000px 保留；
 * - DraftWorkspace + RightDockCoordinator 联调（收起保留草稿、互斥无闪烁）；
 * - TaskPanelController：禁用时强制关闭、100ms 合并节流广播、
 *   InboxStore dedupe/resolve/markRead/markAllRead/dismiss/restore、
 *   accept 默认保留 Worktree vs 勾选清理干净与 409 dirty 保留、
 *   abort 级联取消与消解告警、openSession 窄窗自动收起。
 *
 * 运行：node --experimental-strip-types --no-warnings scripts/check-assistant-inbox.mjs
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  RightDockCoordinator,
  SPLIT_AUTO_COLLAPSE_WINDOW_WIDTH,
  TASKS_PANEL_DEFAULT_WIDTH,
  TASKS_PANEL_MAX_WIDTH,
  TASKS_PANEL_MIN_WIDTH,
  clampTasksPanelWidth,
} from "../src/main/tabs/right-dock.ts";
import { DraftWorkspace } from "../src/main/tabs/draft-workspace.ts";
import { TaskPanelController } from "../src/main/assistant/task-panel-controller.ts";
import {
  AssistantInboxStore,
  AssistantStateStore,
  AssistantTaskStore,
} from "../src/main/assistant/stores.ts";
import { WorkerMonitor } from "../src/main/assistant/worker-monitor.ts";
import { AssistantService } from "../src/main/assistant/assistant-service.ts";
import {
  DEFAULT_ASSISTANT_SETTINGS,
  WORKBENCH_DISPLAY_NAME,
  assistantWorkspaceDir,
} from "../src/main/assistant/types.ts";
import {
  buildTaskPanelView,
  selectDonePanelRecords,
} from "../src/shared/task-panel-model.ts";

let passed = 0;
function check(name, cond, detail = "") {
  assert.ok(cond, `${name}${detail ? ` -> ${detail}` : ""}`);
  passed += 1;
  console.log(`✓ ${name}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tempRoot = mkdtempSync(join(tmpdir(), "pi-web-desktop-inbox-"));

try {
  /* ---- 1. RightDockCoordinator 互斥、钳制与窄窗分屏自动收起 ---- */
  let winW = 1440;
  const reservedLog = [];
  const closedEvents = [];
  const dock = new RightDockCoordinator({
    getWindowWidth: () => winW,
    setReservedRightWidth: (px) => reservedLog.push(px),
    onSlotClosed: (slot) => closedEvents.push(slot),
  });

  check("初始状态无活跃槽位且预留宽为 0", dock.active() === null && dock.reservedWidth() === 0);
  check(
    "clampTasksPanelWidth 按 [300, min(560, 60% winW)] 钳制",
    clampTasksPanelWidth(100, 1440) === TASKS_PANEL_MIN_WIDTH &&
      clampTasksPanelWidth(900, 1440) === TASKS_PANEL_MAX_WIDTH &&
      clampTasksPanelWidth(500, 700) === Math.floor(700 * 0.6) &&
      clampTasksPanelWidth(420, 1440) === 420,
  );

  dock.open("draft");
  check("打开 draft 槽位后预留默认宽", dock.active() === "draft" && dock.isOpen("draft") && reservedLog.at(-1) === 380);
  dock.setWidth("draft", 440);

  reservedLog.length = 0;
  dock.open("tasks");
  check(
    "draft → tasks 互斥切换不产生 0 宽覆盖",
    dock.active() === "tasks" &&
      dock.isOpen("tasks") &&
      !dock.isOpen("draft") &&
      closedEvents.at(-1) === "draft" &&
      !reservedLog.includes(0) &&
      reservedLog.at(-1) === TASKS_PANEL_DEFAULT_WIDTH,
    JSON.stringify({ reservedLog, closedEvents }),
  );

  dock.setWidth("tasks", 520);
  check("tasks 调宽生效", dock.width("tasks") === 520 && reservedLog.at(-1) === 520);

  winW = 700;
  dock.onWindowResize(winW);
  check(
    "窗口缩小后 tasks 宽度重新钳制至 60% 窗宽",
    dock.width("tasks") === Math.floor(700 * 0.6) && reservedLog.at(-1) === Math.floor(700 * 0.6),
  );

  winW = 1000;
  dock.onWindowResize(winW);
  const keptAt1000 = dock.collapseTasksIfNarrowForSplit(1000);
  check(
    `窗口宽 >= ${SPLIT_AUTO_COLLAPSE_WINDOW_WIDTH}px 分屏不收起 tasks`,
    keptAt1000 === false && dock.isOpen("tasks"),
  );

  winW = 999;
  const collapsedAt999 = dock.collapseTasksIfNarrowForSplit(999);
  check(
    `窗口宽 < ${SPLIT_AUTO_COLLAPSE_WINDOW_WIDTH}px 分屏自动收起 tasks 并归还宽度`,
    collapsedAt999 === true && !dock.isOpen("tasks") && dock.active() === null && reservedLog.at(-1) === 0,
  );

  /* ---- 2. DraftWorkspace + RightDockCoordinator 联调（草稿保留、无 0 宽泄漏） ---- */
  const draftDataDir = join(tempRoot, "draft-data");
  let draftWinW = 1440;
  const draftReservedLog = [];
  let draftWs = null;
  const sharedDock = new RightDockCoordinator({
    getWindowWidth: () => draftWinW,
    setReservedRightWidth: (px) => draftReservedLog.push(px),
    onSlotClosed: (slot) => {
      if (slot === "draft") draftWs?.closeFromDock();
    },
  });
  draftWs = new DraftWorkspace({
    enabled: true,
    dataDir: draftDataDir,
    rightDock: sharedDock,
    tabs: {
      activeTabId: () => "t1",
      tabContext: () => ({ tabId: "t1", title: "Tab 1", path: "/?session=s1", sessionKey: "session:s1" }),
      allContexts: () => [{ tabId: "t1", title: "Tab 1", path: "/?session=s1", sessionKey: "session:s1" }],
      contents: () => null,
      setReservedRightWidth: () => {
        throw new Error("使用 rightDock 时 DraftWorkspace 不应直接写 setReservedRightWidth");
      },
      windowWidth: () => draftWinW,
    },
    onChange: () => {},
    onCompat: () => {},
  });

  draftWs.open();
  draftWs.setWidth(600);
  draftWinW = 750;
  sharedDock.onWindowResize(750);
  draftWs.onWindowResize(750);
  check(
    "Fix 2：窗口缩窄时 DraftWorkspace.onWindowResize 同步收缩 panelWidth（600 → 450）",
    draftWs.snapshot().panelWidth === 450,
    JSON.stringify({ panelWidth: draftWs.snapshot().panelWidth, dockWidth: sharedDock.width("draft") }),
  );
  draftWs.setText("未发送的重要草稿");
  draftReservedLog.length = 0;
  sharedDock.open("tasks");
  check(
    "切换到 tasks 时 DraftWorkspace 自动收起但草稿完整保留，且未产生 0 宽泄漏",
    draftWs.snapshot().open === false &&
      draftWs.snapshot().text === "未发送的重要草稿" &&
      !draftReservedLog.includes(0) &&
      sharedDock.reservedWidth() === TASKS_PANEL_DEFAULT_WIDTH,
    JSON.stringify({ open: draftWs.snapshot().open, text: draftWs.snapshot().text, draftReservedLog }),
  );
  draftWs.dispose();

  /* ---- 3. TaskPanelController + InboxStore + WorkerMonitor 完整闭环 ---- */
  const dataDir = join(tempRoot, "panel-data");
  const stateStore = new AssistantStateStore(dataDir);
  const taskStore = new AssistantTaskStore(dataDir);
  const inboxStore = new AssistantInboxStore(dataDir);

  let enabled = true;
  const stateListeners = new Set();
  const emitState = () => {
    for (const cb of stateListeners) cb();
  };

  const deletedWorktrees = [];
  const abortedSessions = [];
  const archivedSessions = [];
  const dirtyPaths = new Set([join(tempRoot, "wt-dirty")]);
  let existingSessionIds = [
    "sess-keep",
    "sess-clean",
    "sess-dirty",
    "sess-orch-cd",
    "sess-ab-1",
    "sess-orch-ab",
  ];

  const deletedSessions = [];
  const fakeClient = {
    isAuthCircuitOpen: () => false,
    async listSessions() {
      return {
        ok: true,
        status: 200,
        data: { sessions: existingSessionIds.map((id) => ({ id })) },
      };
    },
    async deleteSession(sessionId) {
      deletedSessions.push(sessionId);
      return { ok: true, status: 200, data: { ok: true } };
    },
    async listWorktrees() {
      return { ok: true, status: 200, data: { isGitRepo: true, worktrees: [] } };
    },
    async deleteWorktree(projectRoot, wtPath) {
      if (dirtyPaths.has(wtPath)) {
        return { ok: false, status: 409, error: "worktree has uncommitted changes" };
      }
      deletedWorktrees.push({ projectRoot, wtPath });
      return { ok: true, status: 200, data: { removed: true } };
    },
    async abortSession(sessionId) {
      abortedSessions.push(sessionId);
      return { ok: true, status: 200, data: { aborted: true } };
    },
    async setSessionsUiState(ids, patch) {
      if (patch.archived) archivedSessions.push(...ids);
      return { ok: true, status: 200, data: {} };
    },
    async getRunning() {
      return { ok: true, status: 200, data: { runningSessionIds: [] } };
    },
  };

  const monitor = new WorkerMonitor({
    client: fakeClient,
    taskStore,
    inboxStore,
    stateStore,
    dataDir,
    getSettings: () => ({ ...DEFAULT_ASSISTANT_SETTINGS, enabled }),
    onStateChanged: emitState,
    deliverHiddenCallback: async () => false,
  });

  const panelReserved = [];
  let panelWinW = 1440;
  const panelDock = new RightDockCoordinator({
    getWindowWidth: () => panelWinW,
    setReservedRightWidth: (px) => panelReserved.push(px),
  });

  const snapshots = [];
  const openedSessions = [];
  let mockSchedules = [
    { id: "sch-later", name: "晚间汇总", kind: "cron", cron: "0 20 * * *", prompt: "p", enabled: true, running: false, timeoutMs: 60000, missedPolicy: "skip", nextRunAt: Date.now() + 7200_000 },
    { id: "sch-soon", name: "午间巡检", kind: "once", cron: "", prompt: "p", enabled: true, running: false, timeoutMs: 60000, missedPolicy: "run-once", nextRunAt: Date.now() + 60_000 },
  ];
  const ranSchedules = [];
  const controller = new TaskPanelController({
    service: {
      taskStore,
      inboxStore,
      workerMonitor: monitor,
      scheduler: { activeRunCount: () => mockSchedules.filter((s) => s.running).length },
      listSchedules: () => mockSchedules,
      runScheduleNow: (id) => {
        ranSchedules.push(id);
        return { ok: true, message: `已触发 ${id}` };
      },
      upsertSchedule: (input) => {
        mockSchedules = mockSchedules.map((s) =>
          s.id === input.id ? { ...s, enabled: input.enabled ?? s.enabled } : s,
        );
        return { ok: true, message: "ok" };
      },
      isEffectivelyEnabled: () => enabled,
      onTaskStateChanged: (cb) => {
        stateListeners.add(cb);
        return () => stateListeners.delete(cb);
      },
    },
    rightDock: panelDock,
    getWindowWidth: () => panelWinW,
    onOpenSession: (input) => {
      openedSessions.push(input);
      return true;
    },
    onChange: (snap) => snapshots.push(snap),
    throttleMs: 100,
  });

  // 100ms 节流合并
  snapshots.length = 0;
  for (let i = 0; i < 6; i += 1) emitState();
  check("节流期间不会同步连发 6 次快照", snapshots.length === 0);
  await sleep(160);
  check("100ms 后仅合并广播 1 次快照", snapshots.length === 1, `count=${snapshots.length}`);

  // Inbox dedupe / markRead / markAllRead / dismiss / restore
  const itemA = inboxStore.upsertByDedupeKey({
    dedupeKey: "task:t-a:done",
    kind: "task_completed",
    severity: "info",
    title: "任务 A 完成",
    summary: "首次摘要",
    taskId: "t-a",
  });
  const itemA2 = inboxStore.upsertByDedupeKey({
    dedupeKey: "task:t-a:done",
    kind: "task_completed",
    severity: "warning",
    title: "任务 A 告警",
    summary: "更新摘要",
    taskId: "t-a",
  });
  check("InboxStore dedupe 原地复用 ID 并提升严重度", itemA.id === itemA2.id && itemA2.severity === "warning");

  inboxStore.upsertByDedupeKey({
    dedupeKey: "task:t-b:err",
    kind: "task_attention",
    severity: "error",
    title: "任务 B 失败",
    summary: "构建出错",
    taskId: "t-b",
  });
  emitState();
  await sleep(160);
  let snap = controller.snapshot();
  check("unreadCount 与最高严重度准确", snap.unreadCount === 2 && snap.unreadSeverity === "error");

  // Fix 3：TaskPanelController.setWidth 复用缓存零磁盘读取
  let taskLoadCalls = 0;
  let inboxListCalls = 0;
  const origTaskLoad = taskStore.load.bind(taskStore);
  const origInboxList = inboxStore.list.bind(inboxStore);
  taskStore.load = () => {
    taskLoadCalls += 1;
    return origTaskLoad();
  };
  inboxStore.list = () => {
    inboxListCalls += 1;
    return origInboxList();
  };
  controller.setWidth(410);
  controller.setWidth(430);
  controller.setWidth(450);
  controller.setWidth(450);
  taskStore.load = origTaskLoad;
  inboxStore.list = origInboxList;
  check(
    "Fix 3：TaskPanelController.setWidth 连续调宽零重复读取 taskStore/inboxStore",
    taskLoadCalls === 0 && inboxListCalls === 0 && controller.snapshot().panelWidth === 450,
    JSON.stringify({ taskLoadCalls, inboxListCalls, width: controller.snapshot().panelWidth }),
  );

  controller.markRead(itemA.id);
  check("markRead 仅消除单条未读", controller.snapshot().unreadCount === 1);
  controller.markAllRead();
  check("markAllRead 全部已读", controller.snapshot().unreadCount === 0 && controller.snapshot().unreadSeverity === null);

  controller.dismiss(itemA.id);
  check(
    "dismiss 移入 archivedInbox",
    controller.snapshot().inbox.every((i) => i.id !== itemA.id) &&
      controller.snapshot().archivedInbox.some((i) => i.id === itemA.id),
  );
  controller.restore(itemA.id);
  check(
    "restore 移回待处理",
    controller.snapshot().inbox.some((i) => i.id === itemA.id),
  );

  // accept：默认保留 Worktree
  const cleanWtPath = join(tempRoot, "wt-clean");
  const dirtyWtPath = join(tempRoot, "wt-dirty");
  const now = Date.now();
  taskStore.upsertTask({
    id: "task-keep",
    title: "保留工作树任务",
    goal: "测试默认保留",
    cwd: cleanWtPath,
    projectRoot: tempRoot,
    isGitRepo: true,
    worktreePath: cleanWtPath,
    worktreeBranch: "worktree/keep-1234",
    sessionId: "sess-keep",
    awaitCallback: false,
    ephemeral: false,
    sendCount: 0,
    status: "ready_for_review",
    createdAt: now,
    updatedAt: now,
  });
  const keepItem = inboxStore.upsertByDedupeKey({
    dedupeKey: "task:task-keep:done",
    kind: "task_completed",
    severity: "info",
    title: "保留 WT",
    summary: "ok",
    taskId: "task-keep",
    workerSessionId: "sess-keep",
    worktreePath: cleanWtPath,
    worktreeBranch: "worktree/keep-1234",
  });
  const acceptKeep = await controller.accept({ itemId: keepItem.id });
  check(
    "accept 默认不删 Worktree 且归档任务/卡片/会话",
    acceptKeep.ok &&
      deletedWorktrees.length === 0 &&
      taskStore.getTask("task-keep")?.status === "completed" &&
      archivedSessions.includes("sess-keep") &&
      inboxStore.get(keepItem.id)?.archived === true,
    JSON.stringify(acceptKeep),
  );

  // accept：勾选 cleanupWorktrees 清理干净目录、保留 409 dirty 目录
  taskStore.upsertJob({
    id: "job-clean-dirty",
    source: "user",
    originSessionId: "sess-orch-cd",
    title: "混合 Worktree 验收",
    status: "ready_for_review",
    steps: [],
    createdAt: now,
    updatedAt: now,
  });
  taskStore.upsertTask({
    id: "task-clean",
    jobId: "job-clean-dirty",
    title: "干净分支",
    goal: "cleanup",
    cwd: cleanWtPath,
    projectRoot: tempRoot,
    isGitRepo: true,
    worktreePath: cleanWtPath,
    worktreeBranch: "worktree/clean-1111",
    sessionId: "sess-clean",
    awaitCallback: true,
    ephemeral: false,
    sendCount: 0,
    status: "ready_for_review",
    createdAt: now,
    updatedAt: now,
  });
  taskStore.upsertTask({
    id: "task-dirty",
    jobId: "job-clean-dirty",
    title: "脏分支",
    goal: "keep dirty",
    cwd: dirtyWtPath,
    projectRoot: tempRoot,
    isGitRepo: true,
    worktreePath: dirtyWtPath,
    worktreeBranch: "worktree/dirty-2222",
    sessionId: "sess-dirty",
    awaitCallback: true,
    ephemeral: false,
    sendCount: 0,
    status: "ready_for_review",
    createdAt: now,
    updatedAt: now,
  });
  const acceptCleanup = await controller.accept({ jobId: "job-clean-dirty", cleanupWorktrees: true });
  check(
    "accept cleanupWorktrees 清理干净 Worktree 并安全保留 409 dirty Worktree",
    acceptCleanup.ok &&
      acceptCleanup.cleanedWorktrees?.includes(cleanWtPath) &&
      acceptCleanup.dirtyWorktrees?.some((d) => d.path === dirtyWtPath) &&
      taskStore.getJob("job-clean-dirty")?.status === "completed",
    JSON.stringify(acceptCleanup),
  );

  // abort：级联中止活跃 Job + 子 Task 并消解阻塞告警
  taskStore.upsertJob({
    id: "job-abort",
    source: "user",
    originSessionId: "sess-orch-ab",
    title: "待中止任务单",
    status: "needs_attention",
    steps: [],
    createdAt: now,
    updatedAt: now,
  });
  taskStore.upsertTask({
    id: "task-ab-1",
    jobId: "job-abort",
    title: "子任务 1",
    goal: "abort me",
    cwd: tempRoot,
    projectRoot: tempRoot,
    isGitRepo: false,
    sessionId: "sess-ab-1",
    awaitCallback: true,
    ephemeral: false,
    sendCount: 0,
    status: "waiting_input",
    createdAt: now,
    updatedAt: now,
  });
  const alertItem = inboxStore.upsertByDedupeKey({
    dedupeKey: "task:task-ab-1:alert",
    kind: "task_attention",
    severity: "warning",
    title: "需要确认",
    summary: "waiting",
    jobId: "job-abort",
    taskId: "task-ab-1",
  });
  const abortRes = await controller.abort({ jobId: "job-abort" });
  check(
    "abort 级联取消 Job/Task、调 abortSession 并自动消解告警卡片",
    abortRes.ok &&
      abortedSessions.includes("sess-ab-1") &&
      taskStore.getJob("job-abort")?.status === "cancelled" &&
      taskStore.getTask("task-ab-1")?.status === "cancelled" &&
      inboxStore.get(alertItem.id)?.archived === true,
    JSON.stringify(abortRes),
  );

  // openSession 在窄窗 (< 1000px) 分屏时自动收起抽屉
  controller.open();
  panelWinW = 920;
  controller.openSession({ sessionId: "sess-keep", splitRight: true });
  check(
    "窄窗点击「分屏看执行」自动收起 tasks 抽屉并传递 splitRight=true",
    !panelDock.isOpen("tasks") &&
      openedSessions.at(-1)?.sessionId === "sess-keep" &&
      openedSessions.at(-1)?.splitRight === true,
  );

  // 禁用助手时强制关闭
  panelWinW = 1440;
  controller.open();
  check("启用态下可重新打开 tasks 抽屉", controller.snapshot().open === true);
  enabled = false;
  controller.syncEnabled();
  check(
    "禁用助手后强制收起 tasks 抽屉并归还布局宽度",
    controller.snapshot().enabled === false &&
      controller.snapshot().open === false &&
      !panelDock.isOpen("tasks") &&
      panelReserved.at(-1) === 0,
  );

  /* ---- 4. selectDonePanelRecords 去重、兼容旧告警残留与计数口径 ---- */
  const makeTask = (id, status, jobId) => ({
    id,
    title: `任务 ${id}`,
    goal: "goal",
    sessionId: `sess-${id}`,
    cwd: tempRoot,
    projectRoot: tempRoot,
    isGitRepo: false,
    ...(jobId ? { jobId } : {}),
    awaitCallback: false,
    sendCount: 0,
    status,
    adoptedFromManual: false,
    createdAt: now,
    updatedAt: now,
  });
  const makeJob = (id, status) => ({
    id,
    title: `任务单 ${id}`,
    brief: "",
    source: "manual",
    originSessionId: `orch-${id}`,
    status,
    steps: [],
    createdAt: now,
    updatedAt: now,
  });
  const makeArchivedInbox = (id, overrides = {}) => ({
    id,
    dedupeKey: `k-${id}`,
    kind: "task_completed",
    severity: "info",
    title: `卡片 ${id}`,
    summary: "summary",
    unread: false,
    archived: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  });

  // 用例 1：图 1 场景（2 个已验收独立任务 + 2 条已归档验收卡 + 1 条旧数据残留的 warning 告警）
  const case1 = selectDonePanelRecords({
    archivedInbox: [
      makeArchivedInbox("c1-r1", { taskId: "c1-t1" }),
      makeArchivedInbox("c1-r2", { taskId: "c1-t2" }),
      makeArchivedInbox("c1-alert-stale", {
        kind: "task_attention",
        severity: "warning",
        taskId: "c1-t1",
      }),
    ],
    activeJobs: [],
    activeTasks: [],
    finishedJobs: [],
    finishedTasks: [makeTask("c1-t1", "completed"), makeTask("c1-t2", "completed")],
  });
  check(
    "selectDonePanelRecords 用例 1：图 1 场景去重合并后 doneCount === 2",
    case1.doneCount === 2 &&
      case1.archivedInbox.length === 0 &&
      case1.standaloneFinishedTasks.length === 2,
    JSON.stringify(case1),
  );

  // 用例 2：未验收（ready_for_review）但被手动 dismiss 的卡片 → 保留并可 restore
  const reviewDismissItem = inboxStore.upsertByDedupeKey({
    dedupeKey: "task:c2-t1:review",
    kind: "task_completed",
    severity: "info",
    title: "待验收但已消掉",
    summary: "ok",
    taskId: "c2-t1",
  });
  controller.dismiss(reviewDismissItem.id);
  const case2 = selectDonePanelRecords({
    archivedInbox: inboxStore.listArchived().filter((i) => i.id === reviewDismissItem.id),
    activeJobs: [],
    activeTasks: [makeTask("c2-t1", "ready_for_review")],
    finishedJobs: [],
    finishedTasks: [],
  });
  const restoreOk = controller.restore(reviewDismissItem.id).ok;
  check(
    "selectDonePanelRecords 用例 2：未验收但手动 dismiss 的卡片保留且可 restore",
    case2.archivedInbox.some((i) => i.id === reviewDismissItem.id) &&
      case2.doneCount === 1 &&
      restoreOk &&
      inboxStore.listActive().some((i) => i.id === reviewDismissItem.id),
    JSON.stringify({ case2, restoreOk }),
  );

  // 用例 3：纯定时巡检报告 schedule_report → 保留
  const case3 = selectDonePanelRecords({
    archivedInbox: [
      makeArchivedInbox("c3-sched", {
        kind: "schedule_report",
        severity: "info",
        scheduleId: "sched-daily",
      }),
    ],
    activeJobs: [],
    activeTasks: [],
    finishedJobs: [],
    finishedTasks: [],
  });
  check(
    "selectDonePanelRecords 用例 3：纯定时巡检报告归档卡片保留",
    case3.archivedInbox.length === 1 && case3.doneCount === 1,
    JSON.stringify(case3),
  );

  // 用例 4：多步 Job（completed）及其子 Task（completed）与关联归档卡片 → 合并为 1 条任务单
  const case4 = selectDonePanelRecords({
    archivedInbox: [
      makeArchivedInbox("c4-job-rev", { jobId: "c4-job", taskId: "c4-child" }),
      makeArchivedInbox("c4-child-rev", { taskId: "c4-child" }),
      makeArchivedInbox("c4-job-warn", {
        kind: "task_attention",
        severity: "warning",
        jobId: "c4-job",
      }),
    ],
    activeJobs: [],
    activeTasks: [],
    finishedJobs: [makeJob("c4-job", "completed")],
    finishedTasks: [makeTask("c4-child", "completed", "c4-job")],
  });
  check(
    "selectDonePanelRecords 用例 4：多步 Job 与子 Task 及关联卡片合并为 1 条",
    case4.doneCount === 1 &&
      case4.archivedInbox.length === 0 &&
      case4.finishedJobs.length === 1 &&
      case4.standaloneFinishedTasks.length === 0,
    JSON.stringify(case4),
  );

  // 用例 5：failed / cancelled 终态任务及其归档 error / warning 告警 → 去重只显示历史任务 1 条
  const case5Failed = selectDonePanelRecords({
    archivedInbox: [
      makeArchivedInbox("c5-err", {
        kind: "task_attention",
        severity: "error",
        taskId: "c5-t-fail",
      }),
      makeArchivedInbox("c5-warn", {
        kind: "task_attention",
        severity: "warning",
        taskId: "c5-t-fail",
      }),
    ],
    activeJobs: [],
    activeTasks: [],
    finishedJobs: [],
    finishedTasks: [makeTask("c5-t-fail", "failed")],
  });
  const case5Cancelled = selectDonePanelRecords({
    archivedInbox: [
      makeArchivedInbox("c5-cancel-err", {
        kind: "task_attention",
        severity: "error",
        taskId: "c5-t-cancel",
      }),
      makeArchivedInbox("c5-cancel-warn", {
        kind: "task_attention",
        severity: "warning",
        taskId: "c5-t-cancel",
      }),
    ],
    activeJobs: [],
    activeTasks: [],
    finishedJobs: [],
    finishedTasks: [makeTask("c5-t-cancel", "cancelled")],
  });
  check(
    "selectDonePanelRecords 用例 5：failed / cancelled 任务及其归档 error/warning 告警去重",
    case5Failed.doneCount === 1 &&
      case5Failed.archivedInbox.length === 0 &&
      case5Cancelled.doneCount === 1 &&
      case5Cancelled.archivedInbox.length === 0,
    JSON.stringify({ case5Failed, case5Cancelled }),
  );

  // 用例 6：仍在 waiting_input 时被手动 dismiss 的 warning 告警保留，恢复 running 后自动过滤
  const case6Alert = makeArchivedInbox("c6-warn", {
    kind: "task_attention",
    severity: "warning",
    taskId: "c6-t1",
  });
  const case6Waiting = selectDonePanelRecords({
    archivedInbox: [case6Alert],
    activeJobs: [],
    activeTasks: [makeTask("c6-t1", "waiting_input")],
    finishedJobs: [],
    finishedTasks: [],
  });
  const case6Running = selectDonePanelRecords({
    archivedInbox: [case6Alert],
    activeJobs: [],
    activeTasks: [makeTask("c6-t1", "running")],
    finishedJobs: [],
    finishedTasks: [],
  });
  check(
    "selectDonePanelRecords 用例 6：waiting_input 手动 dismiss 的 warning 告警保留，恢复 running 后过滤",
    case6Waiting.archivedInbox.length === 1 &&
      case6Waiting.doneCount === 1 &&
      case6Running.archivedInbox.length === 0 &&
      case6Running.doneCount === 0,
    JSON.stringify({ case6Waiting, case6Running }),
  );

  /* ---- 5. open() 自动触发已删会话历史清理 & clearDone() 清空已完成 & 工作台 Scope 命名 ---- */
  enabled = true;
  controller.syncEnabled();
  taskStore.upsertTask(makeTask("prune-t-gone", "completed"));
  inboxStore.upsertByDedupeKey({
    dedupeKey: "task:prune-t-gone:review",
    kind: "task_completed",
    severity: "info",
    title: "已删对话任务",
    summary: "s",
    taskId: "prune-t-gone",
    sessionId: "sess-prune-t-gone",
  });
  inboxStore.setArchived(inboxStore.findByDedupeKey("task:prune-t-gone:review").id, true);
  // open() 触发非阻塞 pruneDeletedHistorySessions()
  controller.open();
  await sleep(80);
  check(
    "controller.open() 自动触发已删会话历史清理",
    !taskStore.getTask("prune-t-gone") &&
      !inboxStore.findByDedupeKey("task:prune-t-gone:review"),
  );

  // clearDone() 仅清空已完成，不动活跃任务与活跃 waiting_input 告警
  taskStore.upsertTask(makeTask("clear-active-1", "running"));
  const activeWaitAlert = inboxStore.upsertByDedupeKey({
    dedupeKey: "task:clear-active-1:alert",
    kind: "task_attention",
    severity: "warning",
    title: "等待确认",
    summary: "wait",
    taskId: "clear-active-1",
  });
  const clearRes = controller.clearDone();
  check(
    "controller.clearDone() 清空已完成并保留活跃任务与活跃等待确认告警",
    clearRes.ok &&
      buildTaskPanelView(clearRes.snapshot).doneCount === 0 &&
      Boolean(taskStore.getTask("clear-active-1")) &&
      Boolean(inboxStore.get(activeWaitAlert.id)),
    JSON.stringify({ clearRes, activeWaitAlert }),
  );

  /* ---- 6. buildTaskPanelView 3 Tab 模型、自动已读、deleteDone 与定时控制 ---- */
  const viewSnap = buildTaskPanelView({
    schedules: [
      { id: "s2", name: "晚间", cron: "0 20 * * *", prompt: "p", enabled: true, running: false, timeoutMs: 1000, missedPolicy: "skip", nextRunAt: 200 },
      { id: "s1", name: "午间", kind: "once", cron: "", prompt: "p", enabled: true, running: false, timeoutMs: 1000, missedPolicy: "run-once", nextRunAt: 100 },
      { id: "s-off", name: "已停用", cron: "0 9 * * *", prompt: "p", enabled: false, running: false, timeoutMs: 1000, missedPolicy: "skip" },
      { id: "s-run", name: "运行中定时", cron: "0 9 * * *", prompt: "p", enabled: true, running: true, timeoutMs: 1000, missedPolicy: "skip", lastRunAt: 50 },
    ],
    runningSchedules: 1,
    activeJobs: [
      { id: "j-run", title: "进行中编排", brief: "", source: "manual", originSessionId: "o-run", status: "running", steps: [{ id: "st1", title: "第一步", status: "done" }, { id: "st2", title: "第二步", status: "running" }], createdAt: 1, updatedAt: 10 },
      { id: "j-att", title: "卡住编排", brief: "", source: "manual", originSessionId: "o-att", status: "needs_attention", steps: [], createdAt: 1, updatedAt: 5 },
      { id: "j-rev", title: "待验收多步", brief: "", source: "manual", originSessionId: "o-rev", status: "ready_for_review", steps: [{ id: "rs1", title: "子步1", status: "done", workerTaskId: "t-child-rev" }], createdAt: 1, updatedAt: 30 },
    ],
    activeTasks: [
      { ...makeTask("t-wait", "waiting_input"), updatedAt: 2 },
      { ...makeTask("t-rev-solo", "ready_for_review"), lastSummary: "# 大段 Markdown", updatedAt: 25 },
      { ...makeTask("t-child-rev", "completed", "j-rev"), updatedAt: 29 },
    ],
    finishedJobs: [],
    finishedTasks: [
      { ...makeTask("t-fail", "failed"), lastSummary: "连接超时", updatedAt: 20 },
    ],
    inbox: [
      { id: "i-wait", dedupeKey: "k-w", kind: "task_attention", severity: "warning", title: "需确认", summary: "请审批 rm -rf", taskId: "t-wait", unread: true, archived: false, createdAt: 1, updatedAt: 2 },
      { id: "i-rep", dedupeKey: "k-r", kind: "schedule_report", severity: "info", title: "定时报告：早报", summary: "# 早报详情", sessionId: "s-rep", unread: true, archived: false, createdAt: 1, updatedAt: 40 },
    ],
    archivedInbox: [],
  });
  check(
    "buildTaskPanelView 准确构建 3 Tab：待开始升序、进行中需确认置顶、已完成去重极简无普通摘要",
    viewSnap.pendingSchedules.map((s) => s.id).join(",") === "s1,s2" &&
      viewSnap.attentionCount === 2 &&
      viewSnap.runningItems[0].needsAttention &&
      viewSnap.runningItems[1].needsAttention &&
      viewSnap.runningItems.some((i) => i.kind === "schedule" && i.scheduleId === "s-run") &&
      !viewSnap.runningItems.some((i) => i.key === "job:j-rev" || i.key === "task:t-rev-solo") &&
      viewSnap.doneItems.map((i) => i.key).join(",") === "inbox:i-rep,job:j-rev,task:t-rev-solo,task:t-fail" &&
      viewSnap.doneItems[0].title === "早报" &&
      viewSnap.doneItems[0].errorText === undefined &&
      viewSnap.doneItems[1].steps?.length === 1 &&
      viewSnap.doneItems[2].errorText === undefined &&
      viewSnap.doneItems[3].errorText === "连接超时" &&
      viewSnap.badgeCount === 3 &&
      viewSnap.badgeSeverity === "warning",
    JSON.stringify({
      pending: viewSnap.pendingSchedules.map((s) => s.id),
      running: viewSnap.runningItems.map((i) => ({ key: i.key, att: i.needsAttention })),
      done: viewSnap.doneItems.map((i) => ({ key: i.key, title: i.title, err: i.errorText, steps: i.steps?.length })),
      badge: { count: viewSnap.badgeCount, sev: viewSnap.badgeSeverity },
    }),
  );

  // openSession 自动消解完成/报告未读，不消解 waiting_input 告警
  const repAutoItem = inboxStore.upsertByDedupeKey({
    dedupeKey: "sched:auto:1",
    kind: "schedule_report",
    severity: "info",
    title: "定时报告：自动已读",
    summary: "ok",
    sessionId: "sess-auto-read",
  });
  controller.openSession({ sessionId: "sess-auto-read", itemId: repAutoItem.id });
  controller.openSession({ sessionId: "sess-clear-active-1", taskId: "clear-active-1" });
  check(
    "openSession 打开报告自动已读，但不提前消解 waiting_input 告警未读",
    inboxStore.get(repAutoItem.id)?.unread === false &&
      inboxStore.get(activeWaitAlert.id)?.unread === true,
  );

  // deleteDone + runScheduleNow + setScheduleEnabled
  deletedSessions.length = 0;
  const delDoneRes = await controller.deleteDone({ itemId: repAutoItem.id, deleteSessions: true });
  const runSchedRes = controller.runScheduleNow("sch-soon");
  const pauseSchedRes = controller.setScheduleEnabled("sch-soon", false);
  check(
    "controller.deleteDone / runScheduleNow / setScheduleEnabled 正常生效",
    delDoneRes.ok &&
      deletedSessions.includes("sess-auto-read") &&
      !inboxStore.get(repAutoItem.id) &&
      runSchedRes.ok &&
      ranSchedules.includes("sch-soon") &&
      pauseSchedRes.ok &&
      !pauseSchedRes.snapshot.schedules.find((s) => s.id === "sch-soon")?.enabled,
    JSON.stringify({ delDoneRes, runSchedRes, pauseSchedRes }),
  );

  // AssistantService.sidebarScopeForSession：工作台目录下的执行任务统一命名为「工作台」
  const scopeDataDir = join(tempRoot, "scope-svc");
  const wsDir = assistantWorkspaceDir(scopeDataDir);
  const scopeService = new AssistantService({
    dataDir: scopeDataDir,
    client: fakeClient,
    getSettings: () => ({ ...DEFAULT_ASSISTANT_SETTINGS, enabled: true }),
    startControlServer: false,
    startScheduler: false,
  });
  scopeService.taskStore.upsertTask({
    id: "ws-worker-1",
    title: "调研任务",
    goal: "g",
    sessionId: "sess-ws-worker-1",
    cwd: wsDir,
    projectRoot: wsDir,
    isGitRepo: false,
    awaitCallback: false,
    sendCount: 0,
    status: "completed",
    adoptedFromManual: false,
    createdAt: now,
    updatedAt: now,
  });
  const wsScope = scopeService.sidebarScopeForSession("sess-ws-worker-1");
  check(
    "AssistantService.sidebarScopeForSession 对工作台目录执行任务返回 folderName=工作台",
    wsScope?.mode === "folder" && wsScope.folderName === WORKBENCH_DISPLAY_NAME,
    JSON.stringify(wsScope),
  );
  scopeService.dispose();

  controller.dispose();
  console.log(`PLAN-06 M3 RightDock、TaskPanelController 与收件箱回归检查通过（${passed} 项）`);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
