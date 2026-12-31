/**
 * 「任务」右侧抽屉视图模型（纯逻辑，零 Electron / Node 依赖）。
 *
 * - buildTaskPanelView()：将底层 Job / Task / Inbox / Schedule 统一收敛为
 *   横向 3 Tab 生命周期视图（待开始 | 进行中 | 已完成），严格 1 任务 = 1 卡；
 * - selectDonePanelRecords()：保留向后兼容导出。
 */

import type {
  AssistantInboxItem,
  AssistantInboxSeverity,
  AssistantScheduleListItem,
  AssistantTaskJob,
  AssistantTaskPanelSnapshot,
  ManagedWorkerTask,
} from "./types.ts";

export type DonePanelSource = Pick<
  AssistantTaskPanelSnapshot,
  "archivedInbox" | "activeJobs" | "activeTasks" | "finishedJobs" | "finishedTasks"
>;

export interface DonePanelRecords {
  archivedInbox: AssistantInboxItem[];
  finishedJobs: AssistantTaskJob[];
  standaloneFinishedTasks: ManagedWorkerTask[];
  doneCount: number;
}

export function selectDonePanelRecords(snap: DonePanelSource): DonePanelRecords {
  const finishedJobIds = new Set(snap.finishedJobs.map((job) => job.id));
  const finishedTaskIds = new Set(snap.finishedTasks.map((task) => task.id));
  const standaloneFinishedTasks = snap.finishedTasks.filter((task) => !task.jobId);
  const activeJobById = new Map(snap.activeJobs.map((job) => [job.id, job]));
  const activeTaskById = new Map(snap.activeTasks.map((task) => [task.id, task]));

  const archivedInbox = snap.archivedInbox.filter((item) => {
    if (
      (item.jobId && finishedJobIds.has(item.jobId)) ||
      (item.taskId && finishedTaskIds.has(item.taskId))
    ) {
      return false;
    }
    if (item.kind === "task_attention" && item.severity === "warning") {
      if (item.taskId) {
        const activeTask = activeTaskById.get(item.taskId);
        return Boolean(
          activeTask &&
            (activeTask.status === "waiting_input" || activeTask.status === "interrupted"),
        );
      }
      if (item.jobId) {
        const activeJob = activeJobById.get(item.jobId);
        return Boolean(activeJob && activeJob.status === "needs_attention");
      }
      return false;
    }
    return true;
  });

  return {
    archivedInbox,
    finishedJobs: snap.finishedJobs,
    standaloneFinishedTasks,
    doneCount: archivedInbox.length + snap.finishedJobs.length + standaloneFinishedTasks.length,
  };
}

/* --------------------- 3 Tab 任务生命周期视图模型 --------------------- */

export type TaskPanelViewSource = Pick<
  AssistantTaskPanelSnapshot,
  | "inbox"
  | "archivedInbox"
  | "activeJobs"
  | "activeTasks"
  | "finishedJobs"
  | "finishedTasks"
  | "schedules"
  | "runningSchedules"
>;

export interface TaskPanelStepRow {
  id: string;
  title: string;
  status: string;
  workerSessionId?: string;
}

export interface RunningPanelItem {
  key: string;
  kind: "job" | "task" | "schedule";
  title: string;
  externalKey?: string;
  status: "needs_attention" | "waiting_input" | "interrupted" | "running";
  needsAttention: boolean;
  attentionText?: string;
  updatedAt: number;
  jobId?: string;
  taskId?: string;
  scheduleId?: string;
  sessionId?: string;
  workerSessionId?: string;
  worktreeBranch?: string;
  steps?: TaskPanelStepRow[];
  doneSteps?: number;
  totalSteps?: number;
}

export interface DonePanelItem {
  key: string;
  kind: "job" | "task" | "report";
  title: string;
  externalKey?: string;
  status: "completed" | "failed" | "cancelled";
  unread: boolean;
  /** 仅 status === "failed" 时提供简短失败原因，正常完成不展示摘要 */
  errorText?: string;
  updatedAt: number;
  sessionId?: string;
  worktreeBranch?: string;
  jobId?: string;
  taskId?: string;
  itemId?: string;
  /** 仅多步编排 Job 包含步骤或子任务时提供，供卡片内折叠展开 */
  steps?: TaskPanelStepRow[];
}

export interface TaskPanelViewModel {
  pendingSchedules: AssistantScheduleListItem[];
  pendingCount: number;
  runningItems: RunningPanelItem[];
  runningCount: number;
  attentionCount: number;
  doneItems: DonePanelItem[];
  doneCount: number;
  doneUnreadCount: number;
  badgeCount: number;
  badgeSeverity: AssistantInboxSeverity | null;
}

function compactSingleLine(text: string | undefined, maxChars = 160): string | undefined {
  if (!text) return undefined;
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars)}…` : cleaned;
}

function stripReportPrefix(title: string): string {
  const stripped = title.replace(/^定时报告[：:]\s*/, "").trim();
  return stripped || title.trim();
}

function isJobDoneStatus(status: AssistantTaskJob["status"]): boolean {
  return (
    status === "ready_for_review" ||
    status === "completed" ||
    status === "failed" ||
    status === "cancelled"
  );
}

function isTaskDoneStatus(status: ManagedWorkerTask["status"]): boolean {
  return (
    status === "ready_for_review" ||
    status === "completed" ||
    status === "failed" ||
    status === "cancelled"
  );
}

function toDoneDisplayStatus(
  status: AssistantTaskJob["status"] | ManagedWorkerTask["status"],
): "completed" | "failed" | "cancelled" {
  if (status === "failed") return "failed";
  if (status === "cancelled") return "cancelled";
  return "completed";
}

export function buildTaskPanelView(snap: TaskPanelViewSource): TaskPanelViewModel {
  const allJobs = [...snap.activeJobs, ...snap.finishedJobs];
  const allTasks = [...snap.activeTasks, ...snap.finishedTasks];
  const allInbox = [...snap.inbox, ...snap.archivedInbox];
  const schedules = snap.schedules ?? [];

  const jobById = new Map(allJobs.map((j) => [j.id, j]));
  const taskById = new Map(allTasks.map((t) => [t.id, t]));
  const tasksByJob = new Map<string, ManagedWorkerTask[]>();
  for (const task of allTasks) {
    if (!task.jobId) continue;
    const list = tasksByJob.get(task.jobId) ?? [];
    list.push(task);
    tasksByJob.set(task.jobId, list);
  }

  const inboxByJob = new Map<string, AssistantInboxItem[]>();
  const inboxByTask = new Map<string, AssistantInboxItem[]>();
  for (const item of allInbox) {
    if (item.jobId) {
      const list = inboxByJob.get(item.jobId) ?? [];
      list.push(item);
      inboxByJob.set(item.jobId, list);
    }
    if (item.taskId) {
      const list = inboxByTask.get(item.taskId) ?? [];
      list.push(item);
      inboxByTask.set(item.taskId, list);
    }
  }

  /* ---- 1. 待开始：已启用且未在运行中的定时任务（按 nextRunAt 升序） ---- */
  const pendingSchedules = schedules
    .filter((s) => s.enabled && !s.running)
    .sort((a, b) => {
      const ta = typeof a.nextRunAt === "number" ? a.nextRunAt : Number.MAX_SAFE_INTEGER;
      const tb = typeof b.nextRunAt === "number" ? b.nextRunAt : Number.MAX_SAFE_INTEGER;
      return ta - tb;
    });

  /* ---- 2. 进行中：需确认置顶 + 运行中 Job / 独立 Task / 无头定时 ---- */
  const runningItems: RunningPanelItem[] = [];
  const runningScheduleIds = new Set<string>();

  const buildJobSteps = (job: AssistantTaskJob): TaskPanelStepRow[] => {
    const children = tasksByJob.get(job.id) ?? [];
    const childById = new Map(children.map((c) => [c.id, c]));
    const rows: TaskPanelStepRow[] = [];
    const matchedChildIds = new Set<string>();

    for (const step of job.steps) {
      const child = step.workerTaskId
        ? childById.get(step.workerTaskId)
        : children.find((c) => c.stepId === step.id);
      if (child) matchedChildIds.add(child.id);
      rows.push({
        id: step.id,
        title: step.title,
        status: child?.status === "waiting_input" ? "blocked" : step.status,
        ...(child?.sessionId ? { workerSessionId: child.sessionId } : {}),
      });
    }
    for (const child of children) {
      if (matchedChildIds.has(child.id)) continue;
      rows.push({
        id: child.id,
        title: child.title,
        status:
          child.status === "waiting_input" || child.status === "interrupted"
            ? "blocked"
            : child.status === "completed" || child.status === "ready_for_review"
              ? "done"
              : child.status === "failed"
                ? "failed"
                : child.status === "cancelled"
                  ? "cancelled"
                  : "running",
        workerSessionId: child.sessionId,
      });
    }
    return rows;
  };

  for (const job of allJobs) {
    if (isJobDoneStatus(job.status)) continue;
    if (job.scheduleId) runningScheduleIds.add(job.scheduleId);
    const children = tasksByJob.get(job.id) ?? [];
    const stepRows = buildJobSteps(job);
    const doneSteps = stepRows.filter((s) => s.status === "done").length;
    const needsAttention = job.status === "needs_attention";
    const latestWorker =
      children.find((t) => t.status === "waiting_input" || t.status === "running") ??
      [...children].sort((a, b) => b.updatedAt - a.updatedAt)[0];

    let attentionText: string | undefined;
    if (needsAttention) {
      const alertItem = [
        ...(inboxByJob.get(job.id) ?? []),
        ...children.flatMap((c) => inboxByTask.get(c.id) ?? []),
      ]
        .filter((i) => i.kind === "task_attention" && !i.archived)
        .sort((a, b) => b.updatedAt - a.updatedAt)[0];
      attentionText = compactSingleLine(alertItem?.summary) ?? "等待你的输入或审批确认";
    }

    runningItems.push({
      key: `job:${job.id}`,
      kind: "job",
      title: job.title,
      ...(job.externalKey ? { externalKey: job.externalKey } : {}),
      status: needsAttention ? "needs_attention" : "running",
      needsAttention,
      ...(attentionText ? { attentionText } : {}),
      updatedAt: job.updatedAt,
      jobId: job.id,
      ...(job.scheduleId ? { scheduleId: job.scheduleId } : {}),
      ...(job.originSessionId && job.originSessionId !== "default"
        ? { sessionId: job.originSessionId }
        : {}),
      ...(latestWorker?.sessionId ? { workerSessionId: latestWorker.sessionId } : {}),
      ...(latestWorker?.worktreeBranch ? { worktreeBranch: latestWorker.worktreeBranch } : {}),
      ...(stepRows.length > 0
        ? { steps: stepRows, doneSteps, totalSteps: stepRows.length }
        : {}),
    });
  }

  for (const task of allTasks) {
    if (task.jobId || isTaskDoneStatus(task.status)) continue;
    const needsAttention = task.status === "waiting_input" || task.status === "interrupted";
    let attentionText: string | undefined;
    if (needsAttention) {
      const alertItem = (inboxByTask.get(task.id) ?? [])
        .filter((i) => i.kind === "task_attention" && !i.archived)
        .sort((a, b) => b.updatedAt - a.updatedAt)[0];
      attentionText =
        compactSingleLine(alertItem?.summary) ??
        (task.status === "interrupted"
          ? "执行已中断，请打开对话检查后决定续推或中止"
          : "等待你的输入或审批确认");
    }

    runningItems.push({
      key: `task:${task.id}`,
      kind: "task",
      title: task.title,
      ...(task.externalKey ? { externalKey: task.externalKey } : {}),
      status:
        task.status === "waiting_input"
          ? "waiting_input"
          : task.status === "interrupted"
            ? "interrupted"
            : "running",
      needsAttention,
      ...(attentionText ? { attentionText } : {}),
      updatedAt: task.updatedAt,
      taskId: task.id,
      sessionId: task.sessionId,
      workerSessionId: task.sessionId,
      ...(task.worktreeBranch ? { worktreeBranch: task.worktreeBranch } : {}),
    });
  }

  for (const sched of schedules) {
    if (!sched.running || runningScheduleIds.has(sched.id)) continue;
    runningItems.push({
      key: `schedule:${sched.id}`,
      kind: "schedule",
      title: sched.name,
      status: "running",
      needsAttention: false,
      updatedAt: sched.lastRunAt ?? 0,
      scheduleId: sched.id,
    });
  }

  runningItems.sort((a, b) => {
    if (a.needsAttention !== b.needsAttention) return a.needsAttention ? -1 : 1;
    return b.updatedAt - a.updatedAt;
  });

  const attentionCount = runningItems.filter((item) => item.needsAttention).length;

  /* ---- 3. 已完成：1 任务 = 1 极简卡（含 ready_for_review / 终态 / 独立报告） ---- */
  const doneItems: DonePanelItem[] = [];
  let hasFailedUnread = false;

  for (const job of allJobs) {
    if (!isJobDoneStatus(job.status)) continue;
    const children = tasksByJob.get(job.id) ?? [];
    const relatedInbox = [
      ...(inboxByJob.get(job.id) ?? []),
      ...children.flatMap((c) => inboxByTask.get(c.id) ?? []),
    ];
    const unread = relatedInbox.some((i) => !i.archived && i.unread);
    const displayStatus = toDoneDisplayStatus(job.status);
    if (displayStatus === "failed" && unread) hasFailedUnread = true;
    const latestWorker = [...children].sort((a, b) => b.updatedAt - a.updatedAt)[0];
    const stepRows = buildJobSteps(job);
    const primarySession =
      (job.originSessionId && job.originSessionId !== "default"
        ? job.originSessionId
        : undefined) ?? latestWorker?.sessionId;
    const errorText =
      displayStatus === "failed"
        ? compactSingleLine(
            job.finalSummary ||
              relatedInbox.find((i) => i.severity === "error")?.summary ||
              "任务执行失败",
          )
        : undefined;

    doneItems.push({
      key: `job:${job.id}`,
      kind: "job",
      title: job.title,
      ...(job.externalKey ? { externalKey: job.externalKey } : {}),
      status: displayStatus,
      unread,
      ...(errorText ? { errorText } : {}),
      updatedAt: job.updatedAt,
      ...(primarySession ? { sessionId: primarySession } : {}),
      ...(latestWorker?.worktreeBranch ? { worktreeBranch: latestWorker.worktreeBranch } : {}),
      jobId: job.id,
      ...(stepRows.length > 0 ? { steps: stepRows } : {}),
    });
  }

  for (const task of allTasks) {
    if (task.jobId || !isTaskDoneStatus(task.status)) continue;
    const relatedInbox = inboxByTask.get(task.id) ?? [];
    const unread = relatedInbox.some((i) => !i.archived && i.unread);
    const displayStatus = toDoneDisplayStatus(task.status);
    if (displayStatus === "failed" && unread) hasFailedUnread = true;
    const errorText =
      displayStatus === "failed"
        ? compactSingleLine(
            task.lastSummary ||
              relatedInbox.find((i) => i.severity === "error")?.summary ||
              "任务执行失败",
          )
        : undefined;

    doneItems.push({
      key: `task:${task.id}`,
      kind: "task",
      title: task.title,
      ...(task.externalKey ? { externalKey: task.externalKey } : {}),
      status: displayStatus,
      unread,
      ...(errorText ? { errorText } : {}),
      updatedAt: task.updatedAt,
      sessionId: task.sessionId,
      ...(task.worktreeBranch ? { worktreeBranch: task.worktreeBranch } : {}),
      taskId: task.id,
    });
  }

  for (const item of allInbox) {
    if (item.jobId && jobById.has(item.jobId)) continue;
    if (item.taskId && taskById.has(item.taskId)) continue;
    const includeStandalone =
      item.kind === "schedule_report" ||
      item.kind === "task_completed" ||
      (item.kind === "task_attention" && item.severity === "error");
    if (!includeStandalone) continue;

    const isError = item.severity === "error";
    const unread = !item.archived && item.unread;
    if (isError && unread) hasFailedUnread = true;
    const sessionId = item.sessionId || item.workerSessionId;

    doneItems.push({
      key: `inbox:${item.id}`,
      kind: "report",
      title: item.kind === "schedule_report" ? stripReportPrefix(item.title) : item.title,
      ...(item.externalKey ? { externalKey: item.externalKey } : {}),
      status: isError ? "failed" : "completed",
      unread,
      ...(isError ? { errorText: compactSingleLine(item.summary) ?? "执行异常" } : {}),
      updatedAt: item.updatedAt,
      ...(sessionId ? { sessionId } : {}),
      ...(item.worktreeBranch ? { worktreeBranch: item.worktreeBranch } : {}),
      itemId: item.id,
    });
  }

  doneItems.sort((a, b) => b.updatedAt - a.updatedAt);

  const doneUnreadCount = doneItems.filter((item) => item.unread).length;
  const badgeCount = attentionCount + doneUnreadCount;
  const badgeSeverity: AssistantInboxSeverity | null = hasFailedUnread
    ? "error"
    : attentionCount > 0
      ? "warning"
      : doneUnreadCount > 0
        ? "info"
        : null;

  return {
    pendingSchedules,
    pendingCount: pendingSchedules.length,
    runningItems,
    runningCount: runningItems.length,
    attentionCount,
    doneItems,
    doneCount: doneItems.length,
    doneUnreadCount,
    badgeCount,
    badgeSeverity,
  };
}
