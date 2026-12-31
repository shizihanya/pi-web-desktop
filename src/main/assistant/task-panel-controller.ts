/**
 * 「任务 & 收件箱」右侧抽屉控制器（纯逻辑模块，零 Electron 依赖）。
 *
 * 职责：
 * - 汇总 TaskStore / InboxStore / Scheduler / RightDock 状态生成 AssistantTaskPanelSnapshot；
 * - 对后台状态变更做 100ms 合并节流广播，避免批量回调或轮询引发高频 IPC 重绘；
 * - 转发 markRead / markAllRead / dismiss / restore / accept / abort / openSession 业务操作；
 * - 与 DraftWorkspace 通过 RightDockCoordinator 严格互斥。
 */

import type {
  AssistantScheduleListItem,
  AssistantScheduleUpsertInput,
  AssistantInboxItem,
  AssistantInboxSeverity,
  AssistantTaskAbortInput,
  AssistantTaskAcceptInput,
  AssistantTaskActionResult,
  AssistantTaskDeleteInput,
  AssistantTaskJob,
  AssistantTaskOpenSessionInput,
  AssistantTaskPanelSnapshot,
  ManagedWorkerTask,
} from "../../shared/types.ts";
import { TASKS_PANEL_MIN_WIDTH, type RightDockCoordinator } from "../tabs/right-dock.ts";
import type { AssistantInboxStore, AssistantTaskStore } from "./stores.ts";
import { isTerminalJobStatus, isTerminalWorkerStatus } from "./types.ts";
import type { AbortJobOrTaskResult, AcceptJobOrTaskResult } from "./worker-monitor.ts";

export interface TaskPanelService {
  readonly taskStore: Pick<AssistantTaskStore, "listJobs" | "listTasks"> & {
    load?: () => { jobs: AssistantTaskJob[]; tasks: ManagedWorkerTask[] };
  };
  readonly inboxStore: Pick<
    AssistantInboxStore,
    "listActive" | "listArchived" | "markRead" | "markAllRead" | "setArchived"
  > & {
    list?: () => AssistantInboxItem[];
  };
  readonly workerMonitor: {
    acceptJobOrTask(input: AssistantTaskAcceptInput): Promise<AcceptJobOrTaskResult>;
    abortJobOrTask(input: AssistantTaskAbortInput): Promise<AbortJobOrTaskResult>;
    pruneDeletedHistorySessions?(): Promise<{
      removedJobs: number;
      removedTasks: number;
      removedInbox: number;
    }>;
    clearFinishedHistory?(): {
      removedJobs: number;
      removedTasks: number;
      removedInbox: number;
    };
    deleteDoneRecord?(input: AssistantTaskDeleteInput): Promise<{
      ok: boolean;
      deletedSessionIds: string[];
      failedSessionIds: string[];
      message?: string;
      error?: string;
    }>;
  };
  readonly scheduler: {
    activeRunCount(): number;
  };
  listSchedules?(): AssistantScheduleListItem[];
  runScheduleNow?(id: string): { ok: boolean; message?: string; error?: string };
  upsertSchedule?(input: AssistantScheduleUpsertInput): {
    ok: boolean;
    message?: string;
    error?: string;
  };
  isEffectivelyEnabled(): boolean;
  onTaskStateChanged(cb: () => void): () => void;
}

export interface TaskPanelControllerOptions {
  service: TaskPanelService;
  rightDock: RightDockCoordinator;
  getWindowWidth: () => number;
  onOpenSession: (input: AssistantTaskOpenSessionInput) => boolean | void;
  onChange: (snapshot: AssistantTaskPanelSnapshot) => void;
  throttleMs?: number;
}

interface CachedTaskPanelData {
  inbox: AssistantInboxItem[];
  archivedInbox: AssistantInboxItem[];
  activeJobs: AssistantTaskJob[];
  activeTasks: ManagedWorkerTask[];
  finishedJobs: AssistantTaskJob[];
  finishedTasks: ManagedWorkerTask[];
  schedules: AssistantScheduleListItem[];
  runningSchedules: number;
  hasRunning: boolean;
  unreadCount: number;
  unreadSeverity: AssistantInboxSeverity | null;
}

function highestSeverity(severities: AssistantInboxSeverity[]): AssistantInboxSeverity | null {
  if (severities.includes("error")) return "error";
  if (severities.includes("warning")) return "warning";
  if (severities.includes("info")) return "info";
  return null;
}

export class TaskPanelController {
  private readonly options: TaskPanelControllerOptions;
  private readonly throttleMs: number;
  private readonly unsubscribeService: () => void;
  private cachedData: CachedTaskPanelData | null = null;
  private broadcastTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPruneAt = 0;
  private disposed = false;

  constructor(options: TaskPanelControllerOptions) {
    this.options = options;
    this.throttleMs = Math.max(0, options.throttleMs ?? 100);
    this.unsubscribeService = options.service.onTaskStateChanged(() => {
      this.invalidateCache();
      this.scheduleBroadcast();
    });
  }

  private invalidateCache(): void {
    this.cachedData = null;
  }

  private readData(enabled: boolean): CachedTaskPanelData {
    let inbox: AssistantInboxItem[];
    let archivedInbox: AssistantInboxItem[];
    if (typeof this.options.service.inboxStore.list === "function") {
      const all = this.options.service.inboxStore.list();
      inbox = [];
      archivedInbox = [];
      for (const item of all) {
        if (item.archived) archivedInbox.push(item);
        else inbox.push(item);
      }
      inbox.sort((a, b) => b.updatedAt - a.updatedAt);
      archivedInbox.sort((a, b) => b.updatedAt - a.updatedAt);
    } else {
      inbox = this.options.service.inboxStore
        .listActive()
        .sort((a, b) => b.updatedAt - a.updatedAt);
      archivedInbox = this.options.service.inboxStore
        .listArchived()
        .sort((a, b) => b.updatedAt - a.updatedAt);
    }

    let jobs: AssistantTaskJob[];
    let tasks: ManagedWorkerTask[];
    if (typeof this.options.service.taskStore.load === "function") {
      const loaded = this.options.service.taskStore.load();
      jobs = loaded.jobs;
      tasks = loaded.tasks;
    } else {
      jobs = this.options.service.taskStore.listJobs();
      tasks = this.options.service.taskStore.listTasks();
    }

    const activeJobs = jobs
      .filter((job) => !isTerminalJobStatus(job.status))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const finishedJobs = jobs
      .filter((job) => isTerminalJobStatus(job.status))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const activeTasks = tasks
      .filter((task) => !isTerminalWorkerStatus(task.status))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const finishedTasks = tasks
      .filter((task) => isTerminalWorkerStatus(task.status))
      .sort((a, b) => b.updatedAt - a.updatedAt);

    const schedules =
      enabled && typeof this.options.service.listSchedules === "function"
        ? this.options.service.listSchedules()
        : [];
    const runningSchedules = enabled ? this.options.service.scheduler.activeRunCount() : 0;
    const hasRunning =
      runningSchedules > 0 ||
      schedules.some((s) => s.running) ||
      activeJobs.some((job) => job.status === "running") ||
      activeTasks.some((task) => task.status === "running" || task.status === "waiting_input");

    const unreadItems = inbox.filter((item) => item.unread);
    const data: CachedTaskPanelData = {
      inbox,
      archivedInbox,
      activeJobs,
      activeTasks,
      finishedJobs,
      finishedTasks,
      schedules,
      runningSchedules,
      hasRunning,
      unreadCount: unreadItems.length,
      unreadSeverity: highestSeverity(unreadItems.map((item) => item.severity)),
    };
    this.cachedData = data;
    return data;
  }

  snapshot(): AssistantTaskPanelSnapshot {
    const enabled = this.options.service.isEffectivelyEnabled();
    const data = this.cachedData ?? this.readData(enabled);
    return {
      enabled,
      open: enabled && this.options.rightDock.isOpen("tasks"),
      panelWidth: this.options.rightDock.width("tasks"),
      minPanelWidth: TASKS_PANEL_MIN_WIDTH,
      maxPanelWidth: this.options.rightDock.maxWidth("tasks", this.options.getWindowWidth()),
      ...data,
    };
  }

  open(): void {
    if (!this.options.service.isEffectivelyEnabled()) {
      this.options.rightDock.close("tasks");
      this.broadcastNow();
      return;
    }
    this.options.rightDock.open("tasks");
    this.broadcastNow();
    this.triggerPruneDeletedHistory();
  }

  triggerPruneDeletedHistory(force = false): void {
    if (this.disposed || !this.options.service.isEffectivelyEnabled()) return;
    const pruneFn = this.options.service.workerMonitor.pruneDeletedHistorySessions;
    if (typeof pruneFn !== "function") return;
    const now = Date.now();
    if (!force && now - this.lastPruneAt < 2_000) return;
    const snap = this.snapshot();
    const hasDoneCandidate =
      snap.finishedJobs.length > 0 ||
      snap.finishedTasks.length > 0 ||
      snap.archivedInbox.length > 0 ||
      snap.activeJobs.some((j) => j.status === "ready_for_review") ||
      snap.activeTasks.some((t) => t.status === "ready_for_review") ||
      snap.inbox.some((i) => i.kind === "task_completed" || i.kind === "schedule_report");
    if (!hasDoneCandidate) {
      return;
    }
    this.lastPruneAt = now;
    void pruneFn.call(this.options.service.workerMonitor).catch(() => undefined);
  }

  close(): void {
    this.options.rightDock.close("tasks");
    this.broadcastNow();
  }

  toggle(): void {
    if (!this.options.service.isEffectivelyEnabled()) {
      if (this.options.rightDock.isOpen("tasks")) {
        this.options.rightDock.close("tasks");
      }
      this.broadcastNow();
      return;
    }
    if (this.options.rightDock.isOpen("tasks")) {
      this.close();
    } else {
      this.open();
    }
  }

  setWidth(px: number): void {
    const prevWidth = this.options.rightDock.width("tasks");
    const nextWidth = this.options.rightDock.setWidth("tasks", px, this.options.getWindowWidth());
    if (nextWidth === prevWidth && this.cachedData !== null) return;
    this.broadcastNow();
  }

  /** 当设置关闭助手或环境变量禁用时强制收起抽屉并归还布局宽度 */
  syncEnabled(): void {
    if (!this.options.service.isEffectivelyEnabled() && this.options.rightDock.isOpen("tasks")) {
      this.options.rightDock.close("tasks");
    }
    this.invalidateCache();
    this.broadcastNow();
  }

  markRead(itemId: string): AssistantTaskActionResult {
    const id = String(itemId ?? "").trim();
    if (!id) return { ok: false, error: "缺少收件箱条目 ID" };
    const updated = this.options.service.inboxStore.markRead(id, false);
    if (!updated) return { ok: false, error: `找不到收件箱条目：${id}` };
    this.invalidateCache();
    const snapshot = this.broadcastNow();
    return { ok: true, message: "已标为已读", snapshot };
  }

  markAllRead(): AssistantTaskActionResult {
    const count = this.options.service.inboxStore.markAllRead();
    this.invalidateCache();
    const snapshot = this.broadcastNow();
    return { ok: true, message: count > 0 ? `已将 ${count} 条标为已读` : "没有未读条目", snapshot };
  }

  dismiss(itemId: string): AssistantTaskActionResult {
    const id = String(itemId ?? "").trim();
    if (!id) return { ok: false, error: "缺少收件箱条目 ID" };
    const updated = this.options.service.inboxStore.setArchived(id, true);
    if (!updated) return { ok: false, error: `找不到收件箱条目：${id}` };
    this.invalidateCache();
    const snapshot = this.broadcastNow();
    return { ok: true, message: "已移至已完成", snapshot };
  }

  restore(itemId: string): AssistantTaskActionResult {
    const id = String(itemId ?? "").trim();
    if (!id) return { ok: false, error: "缺少收件箱条目 ID" };
    const updated = this.options.service.inboxStore.setArchived(id, false);
    if (!updated) return { ok: false, error: `找不到收件箱条目：${id}` };
    this.invalidateCache();
    const snapshot = this.broadcastNow();
    return { ok: true, message: "已移回待处理", snapshot };
  }

  async accept(input: AssistantTaskAcceptInput): Promise<AssistantTaskActionResult> {
    const res = await this.options.service.workerMonitor.acceptJobOrTask({
      itemId: input?.itemId,
      jobId: input?.jobId,
      taskId: input?.taskId,
      cleanupWorktrees: input?.cleanupWorktrees === true,
    });
    this.invalidateCache();
    const snapshot = this.broadcastNow();
    return {
      ok: res.ok,
      message: res.message,
      error: res.error,
      cleanedWorktrees: res.cleanedWorktrees,
      dirtyWorktrees: res.dirtyWorktrees,
      snapshot,
    };
  }

  async abort(input: AssistantTaskAbortInput): Promise<AssistantTaskActionResult> {
    const res = await this.options.service.workerMonitor.abortJobOrTask({
      jobId: input?.jobId,
      taskId: input?.taskId,
    });
    this.invalidateCache();
    const snapshot = this.broadcastNow();
    return {
      ok: res.ok,
      message: res.message,
      error: res.error,
      snapshot,
    };
  }

  clearDone(): AssistantTaskActionResult {
    const clearFn = this.options.service.workerMonitor.clearFinishedHistory;
    if (typeof clearFn !== "function") {
      return { ok: false, error: "当前版本不支持清空已完成记录" };
    }
    const removed = clearFn.call(this.options.service.workerMonitor);
    this.invalidateCache();
    const snapshot = this.broadcastNow();
    const total = removed.removedJobs + removed.removedTasks + removed.removedInbox;
    return {
      ok: true,
      message: total > 0 ? "已清空已完成记录" : "没有可清空的已完成记录",
      snapshot,
    };
  }

  async deleteDone(input: AssistantTaskDeleteInput): Promise<AssistantTaskActionResult> {
    const deleteFn = this.options.service.workerMonitor.deleteDoneRecord;
    if (typeof deleteFn !== "function") {
      return { ok: false, error: "当前版本不支持删除单条任务记录" };
    }
    const res = await deleteFn.call(this.options.service.workerMonitor, {
      jobId: input?.jobId,
      taskId: input?.taskId,
      itemId: input?.itemId,
      deleteSessions: input?.deleteSessions !== false,
    });
    this.invalidateCache();
    const snapshot = this.broadcastNow();
    return {
      ok: res.ok,
      message: res.message,
      error: res.error,
      snapshot,
    };
  }

  runScheduleNow(scheduleId: string): AssistantTaskActionResult {
    const id = String(scheduleId ?? "").trim();
    if (!id) return { ok: false, error: "缺少定时任务 ID" };
    const runFn = this.options.service.runScheduleNow;
    if (typeof runFn !== "function") {
      return { ok: false, error: "当前版本不支持立即运行定时任务" };
    }
    const res = runFn.call(this.options.service, id);
    this.invalidateCache();
    const snapshot = this.broadcastNow();
    return {
      ok: res.ok,
      message: res.message,
      error: res.error,
      snapshot,
    };
  }

  setScheduleEnabled(scheduleId: string, enabled: boolean): AssistantTaskActionResult {
    const id = String(scheduleId ?? "").trim();
    if (!id) return { ok: false, error: "缺少定时任务 ID" };
    const upsertFn = this.options.service.upsertSchedule;
    const listFn = this.options.service.listSchedules;
    if (typeof upsertFn !== "function" || typeof listFn !== "function") {
      return { ok: false, error: "当前版本不支持切换定时任务状态" };
    }
    const existing = listFn.call(this.options.service).find((s) => s.id === id);
    if (!existing) {
      return { ok: false, error: `未找到定时任务：${id}` };
    }
    const res = upsertFn.call(this.options.service, {
      id: existing.id,
      name: existing.name,
      enabled: Boolean(enabled),
    });
    this.invalidateCache();
    const snapshot = this.broadcastNow();
    return {
      ok: res.ok,
      message: res.ok ? (enabled ? "已启用定时任务" : "已停用定时任务") : res.error,
      error: res.error,
      snapshot,
    };
  }

  openSession(input: AssistantTaskOpenSessionInput): AssistantTaskActionResult {
    const sessionId = String(input?.sessionId ?? "").trim();
    if (!sessionId) return { ok: false, error: "缺少会话 ID" };
    const splitRight = input?.splitRight === true;
    if (splitRight) {
      this.options.rightDock.collapseTasksIfNarrowForSplit(this.options.getWindowWidth());
    }
    const opened = this.options.onOpenSession({ sessionId, splitRight });
    if (opened !== false) {
      // 点击打开对话后自动将关联的完成/报告/错误条目消掉未读（不影响活跃 waiting_input 告警）
      const activeInbox = this.options.service.inboxStore.listActive();
      const targetItemId = input?.itemId?.trim() || "";
      const targetJobId = input?.jobId?.trim() || "";
      const targetTaskId = input?.taskId?.trim() || "";
      let clearedAny = false;
      for (const item of activeInbox) {
        if (!item.unread) continue;
        if (item.kind === "task_attention" && item.severity !== "error") continue;
        const matched =
          (targetItemId && item.id === targetItemId) ||
          (targetJobId && item.jobId === targetJobId) ||
          (targetTaskId && item.taskId === targetTaskId) ||
          item.sessionId === sessionId ||
          item.workerSessionId === sessionId;
        if (matched) {
          this.options.service.inboxStore.markRead(item.id, false);
          clearedAny = true;
        }
      }
      if (clearedAny) {
        this.invalidateCache();
      }
    }
    const snapshot = this.broadcastNow();
    if (opened === false) {
      return { ok: false, error: "当前窗口尚未就绪，无法打开会话", snapshot };
    }
    return { ok: true, snapshot };
  }

  scheduleBroadcast(): void {
    if (this.disposed) return;
    if (this.throttleMs === 0) {
      this.broadcastNow();
      return;
    }
    if (this.broadcastTimer) return;
    this.broadcastTimer = setTimeout(() => {
      this.broadcastTimer = null;
      this.broadcastNow();
    }, this.throttleMs);
    this.broadcastTimer.unref?.();
  }

  broadcastNow(): AssistantTaskPanelSnapshot {
    if (this.broadcastTimer) {
      clearTimeout(this.broadcastTimer);
      this.broadcastTimer = null;
    }
    const snapshot = this.snapshot();
    if (!this.disposed) {
      this.options.onChange(snapshot);
    }
    return snapshot;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.broadcastTimer) {
      clearTimeout(this.broadcastTimer);
      this.broadcastTimer = null;
    }
    this.unsubscribeService();
  }
}
