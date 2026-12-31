/**
 * 「任务 & 收件箱」已完成视图去重与计数模型（纯逻辑，零 Electron / Node 依赖）。
 *
 * 供渲染进程（task-panel.ts）与回归脚本（node --experimental-strip-types）共用，
 * 确保展开态列表、收起态角标与计数口径严格一致，同时兼容旧 JSON 持久化数据。
 */

import type {
  AssistantInboxItem,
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
    // 规则 A：已进入「历史任务」的终态 Job / Task，其归档收件箱卡片不再重复展示
    if (
      (item.jobId && finishedJobIds.has(item.jobId)) ||
      (item.taskId && finishedTaskIds.has(item.taskId))
    ) {
      return false;
    }

    // 规则 B：兼容旧数据中残留的过期或孤立瞬态 warning 告警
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

    // 规则 C：纯定时报告、手动消掉的待验收卡片、未终态独立错误记录一律保留
    return true;
  });

  return {
    archivedInbox,
    finishedJobs: snap.finishedJobs,
    standaloneFinishedTasks,
    doneCount: archivedInbox.length + snap.finishedJobs.length + standaloneFinishedTasks.length,
  };
}
