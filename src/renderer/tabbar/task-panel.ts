/**
 * 「任务 & 收件箱」右侧抽屉渲染层（跑在 Electron 窗口自己的渲染进程，不进 pi-web DOM）。
 *
 * - 与独立输入工作区（#draft-panel）通过主进程 RightDockCoordinator 严格互斥；
 * - 全部 DOM 内容使用 createElement / textContent 构造，绝不把不可信文本拼入 innerHTML；
 * - 验收并归档默认保留 Worktree，可选勾选「同时清理干净的 Worktree」；
 * - 已完成视图支持本地实时关键词筛选（标题 / externalKey / 摘要）。
 */

import type {
  AssistantInboxItem,
  AssistantTaskActionResult,
  AssistantTaskJob,
  AssistantTaskPanelSnapshot,
  ManagedWorkerTask,
} from "../../shared/types";
import { selectDonePanelRecords } from "../../shared/task-panel-model";

type TaskTabId = "inbox" | "running" | "done";

const toggleButton = document.getElementById("tasks-toggle") as HTMLButtonElement | null;
const runningDot = document.getElementById("tasks-running-dot") as HTMLSpanElement | null;
const badge = document.getElementById("tasks-badge") as HTMLSpanElement | null;
const panel = document.getElementById("task-panel") as HTMLElement | null;
const resizer = document.getElementById("task-resizer") as HTMLDivElement | null;
const markAllButton = document.getElementById("task-mark-all-read") as HTMLButtonElement | null;
const closeButton = document.getElementById("task-close") as HTMLButtonElement | null;
const searchWrap = document.getElementById("task-search-wrap") as HTMLDivElement | null;
const searchInput = document.getElementById("task-search") as HTMLInputElement | null;
const feedbackBox = document.getElementById("task-feedback") as HTMLDivElement | null;
const listBox = document.getElementById("task-list") as HTMLDivElement | null;
const tabButtons = [...document.querySelectorAll<HTMLButtonElement>(".task-tab")];
const countInboxEl = document.getElementById("task-count-inbox") as HTMLSpanElement | null;
const countRunningEl = document.getElementById("task-count-running") as HTMLSpanElement | null;
const countDoneEl = document.getElementById("task-count-done") as HTMLSpanElement | null;

let currentSnapshot: AssistantTaskPanelSnapshot | null = null;
let activeTab: TaskTabId = "inbox";
let searchQuery = "";
let dragging = false;
let dragPointerId: number | null = null;
let resizeRaf = 0;
let pendingWidth: number | null = null;
let lastDataSignature = "";
let feedbackTimer: ReturnType<typeof setTimeout> | null = null;
const cleanupSelections = new Map<string, boolean>();
const busyIds = new Set<string>();

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatRelativeTime(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay} 天前`;
  return new Date(ts).toLocaleDateString("zh-CN");
}

function jobStatusLabel(status: AssistantTaskJob["status"]): string {
  switch (status) {
    case "running":
      return "进行中";
    case "needs_attention":
      return "待确认";
    case "ready_for_review":
      return "待验收";
    case "completed":
      return "已完成";
    case "failed":
      return "失败";
    case "cancelled":
      return "已中止";
    default:
      return status;
  }
}

function taskStatusLabel(status: ManagedWorkerTask["status"]): string {
  switch (status) {
    case "running":
      return "运行中";
    case "waiting_input":
      return "待确认";
    case "ready_for_review":
      return "待验收";
    case "interrupted":
      return "已中断";
    case "completed":
      return "已完成";
    case "failed":
      return "失败";
    case "cancelled":
      return "已中止";
    default:
      return status;
  }
}

function stepStatusIcon(status: string): string {
  switch (status) {
    case "done":
      return "✓";
    case "running":
      return "●";
    case "failed":
      return "×";
    case "cancelled":
      return "–";
    default:
      return "○";
  }
}

function showFeedback(message: string, kind: "info" | "warning" | "error" = "info"): void {
  if (!feedbackBox) return;
  if (feedbackTimer) {
    clearTimeout(feedbackTimer);
    feedbackTimer = null;
  }
  feedbackBox.textContent = message;
  feedbackBox.dataset.kind = kind;
  feedbackBox.hidden = false;
  if (kind === "info") {
    feedbackTimer = setTimeout(() => {
      feedbackTimer = null;
      if (feedbackBox) feedbackBox.hidden = true;
    }, 4_000);
  }
}

function handleActionResult(res: AssistantTaskActionResult): void {
  if (!res.ok) {
    showFeedback(res.error || "操作失败", "error");
    return;
  }
  if (res.dirtyWorktrees && res.dirtyWorktrees.length > 0) {
    const names = res.dirtyWorktrees.map((w) => w.path).join("、");
    showFeedback(`${res.message || "已验收"}（以下目录存在未提交改动，已安全保留：${names}）`, "warning");
    return;
  }
  if (res.message) {
    showFeedback(res.message, "info");
  }
}

function hasRelatedWorktree(item: AssistantInboxItem, snap: AssistantTaskPanelSnapshot): boolean {
  if (item.worktreePath || item.worktreeBranch) return true;
  const allTasks = [...snap.activeTasks, ...snap.finishedTasks];
  if (item.taskId) {
    const task = allTasks.find((t) => t.id === item.taskId);
    if (task?.worktreePath || task?.worktreeBranch) return true;
  }
  if (item.jobId) {
    return allTasks.some(
      (t) => t.jobId === item.jobId && Boolean(t.worktreePath || t.worktreeBranch),
    );
  }
  return false;
}

function makeButton(
  label: string,
  className: string,
  onClick: () => void,
  disabled = false,
): HTMLButtonElement {
  const btn = el("button", className, label);
  btn.type = "button";
  btn.disabled = disabled;
  btn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    onClick();
  });
  return btn;
}

async function runWithBusy(key: string, fn: () => Promise<AssistantTaskActionResult>): Promise<void> {
  if (busyIds.has(key)) return;
  busyIds.add(key);
  if (currentSnapshot) render(currentSnapshot);
  try {
    const res = await fn();
    handleActionResult(res);
  } catch (error) {
    showFeedback(String(error), "error");
  } finally {
    busyIds.delete(key);
    if (currentSnapshot) render(currentSnapshot);
  }
}

function matchesSearch(parts: Array<string | undefined>): boolean {
  const q = searchQuery.trim().toLowerCase();
  if (!q) return true;
  return parts.some((part) => (part ?? "").toLowerCase().includes(q));
}

function renderInboxCard(item: AssistantInboxItem, snap: AssistantTaskPanelSnapshot): HTMLElement {
  const card = el("article", `task-card${item.unread ? " is-unread" : ""}`);
  card.dataset.severity = item.severity;

  const head = el("div", "task-card-head");
  const titleWrap = el("div", "task-card-title-wrap");
  if (item.externalKey) {
    titleWrap.appendChild(el("span", "task-key-pill", item.externalKey));
  }
  titleWrap.appendChild(el("span", "task-card-title", item.title));
  head.appendChild(titleWrap);
  head.appendChild(el("span", "task-card-time", formatRelativeTime(item.updatedAt)));
  card.appendChild(head);

  if (item.summary) {
    card.appendChild(el("p", "task-card-summary", item.summary));
  }

  if (item.worktreeBranch) {
    const meta = el("div", "task-card-meta");
    meta.appendChild(el("span", "task-branch-chip", `git: ${item.worktreeBranch}`));
    card.appendChild(meta);
  }

  const canAccept = Boolean(item.jobId || item.taskId);
  const showCleanup = canAccept && hasRelatedWorktree(item, snap);
  if (showCleanup) {
    const label = el("label", "task-cleanup-option");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = cleanupSelections.get(item.id) === true;
    checkbox.addEventListener("change", () => {
      cleanupSelections.set(item.id, checkbox.checked);
    });
    label.appendChild(checkbox);
    label.appendChild(el("span", "", "同时清理干净的 Worktree"));
    card.appendChild(label);
  }

  const actions = el("div", "task-card-actions");
  const primarySession = item.sessionId || item.workerSessionId;
  if (primarySession) {
    actions.appendChild(
      makeButton("打开对话", "task-btn", () => {
        void window.piWebAssistantTasks.openSession({ sessionId: primarySession, splitRight: false });
      }),
    );
  }
  if (item.workerSessionId) {
    actions.appendChild(
      makeButton("分屏看执行", "task-btn", () => {
        void window.piWebAssistantTasks.openSession({
          sessionId: item.workerSessionId as string,
          splitRight: true,
        });
      }),
    );
  }
  if (canAccept) {
    const key = `accept:${item.id}`;
    actions.appendChild(
      makeButton(
        "验收并归档",
        "task-btn is-primary",
        () => {
          const cleanupWorktrees = cleanupSelections.get(item.id) === true;
          void runWithBusy(key, async () => {
            const res = await window.piWebAssistantTasks.accept({
              itemId: item.id,
              jobId: item.jobId,
              taskId: item.taskId,
              cleanupWorktrees,
            });
            if (res.ok) cleanupSelections.delete(item.id);
            return res;
          });
        },
        busyIds.has(key),
      ),
    );
  }
  if (item.unread) {
    actions.appendChild(
      makeButton("标为已读", "task-btn is-ghost", () => {
        void runWithBusy(`read:${item.id}`, () => window.piWebAssistantTasks.markRead(item.id));
      }),
    );
  }
  actions.appendChild(
    makeButton("消掉", "task-btn is-ghost", () => {
      void runWithBusy(`dismiss:${item.id}`, () => window.piWebAssistantTasks.dismiss(item.id));
    }),
  );

  card.appendChild(actions);
  return card;
}

function renderActiveJobCard(job: AssistantTaskJob, snap: AssistantTaskPanelSnapshot): HTMLElement {
  const card = el("article", "task-card");
  card.dataset.severity =
    job.status === "needs_attention" ? "warning" : job.status === "ready_for_review" ? "info" : "info";

  const head = el("div", "task-card-head");
  const titleWrap = el("div", "task-card-title-wrap");
  if (job.externalKey) {
    titleWrap.appendChild(el("span", "task-key-pill", job.externalKey));
  }
  titleWrap.appendChild(el("span", "task-card-title", job.title));
  head.appendChild(titleWrap);
  const pill = el("span", "task-status-pill", jobStatusLabel(job.status));
  pill.dataset.status = job.status;
  head.appendChild(pill);
  card.appendChild(head);

  const totalSteps = job.steps.length;
  const doneSteps = job.steps.filter((s) => s.status === "done").length;
  if (totalSteps > 0) {
    card.appendChild(el("div", "task-progress-label", `步骤进度 ${doneSteps}/${totalSteps}`));
    const list = el("ul", "task-steps");
    for (const step of job.steps) {
      const li = el("li", "task-step");
      li.dataset.status = step.status;
      li.appendChild(el("span", "task-step-icon", stepStatusIcon(step.status)));
      li.appendChild(el("span", "task-step-title", step.title));
      list.appendChild(li);
    }
    card.appendChild(list);
  } else if (job.finalSummary || job.brief) {
    card.appendChild(el("p", "task-card-summary", job.finalSummary || job.brief));
  }

  const allTasks = [...snap.activeTasks, ...snap.finishedTasks];
  const childTasks = allTasks.filter((t) => t.jobId === job.id);
  if (childTasks.length > 0) {
    const childBox = el("div", "task-children");
    for (const task of childTasks) {
      const row = el("div", "task-child-row");
      const name = el("span", "task-child-title", task.title);
      row.appendChild(name);
      if (task.worktreeBranch) {
        row.appendChild(el("span", "task-branch-chip", task.worktreeBranch));
      }
      const st = el("span", "task-child-status", taskStatusLabel(task.status));
      st.dataset.status = task.status;
      row.appendChild(st);
      childBox.appendChild(row);
    }
    card.appendChild(childBox);
  }

  const actions = el("div", "task-card-actions");
  if (job.originSessionId) {
    actions.appendChild(
      makeButton("打开对话", "task-btn", () => {
        void window.piWebAssistantTasks.openSession({
          sessionId: job.originSessionId,
          splitRight: false,
        });
      }),
    );
  }
  const latestWorker = childTasks.find((t) => t.status === "running" || t.status === "waiting_input") ?? childTasks[0];
  if (latestWorker?.sessionId) {
    actions.appendChild(
      makeButton("分屏看执行", "task-btn", () => {
        void window.piWebAssistantTasks.openSession({
          sessionId: latestWorker.sessionId,
          splitRight: true,
        });
      }),
    );
  }
  const key = `abort:job:${job.id}`;
  actions.appendChild(
    makeButton(
      "中止",
      "task-btn is-danger",
      () => {
        void runWithBusy(key, () => window.piWebAssistantTasks.abort({ jobId: job.id }));
      },
      busyIds.has(key),
    ),
  );
  card.appendChild(actions);
  return card;
}

function renderActiveTaskCard(task: ManagedWorkerTask): HTMLElement {
  const card = el("article", "task-card");
  card.dataset.severity = task.status === "waiting_input" ? "warning" : "info";

  const head = el("div", "task-card-head");
  const titleWrap = el("div", "task-card-title-wrap");
  if (task.externalKey) {
    titleWrap.appendChild(el("span", "task-key-pill", task.externalKey));
  }
  titleWrap.appendChild(el("span", "task-card-title", task.title));
  head.appendChild(titleWrap);
  const pill = el("span", "task-status-pill", taskStatusLabel(task.status));
  pill.dataset.status = task.status;
  head.appendChild(pill);
  card.appendChild(head);

  if (task.goal || task.lastSummary) {
    card.appendChild(el("p", "task-card-summary", task.lastSummary || task.goal));
  }
  if (task.worktreeBranch) {
    const meta = el("div", "task-card-meta");
    meta.appendChild(el("span", "task-branch-chip", `git: ${task.worktreeBranch}`));
    card.appendChild(meta);
  }

  const actions = el("div", "task-card-actions");
  actions.appendChild(
    makeButton("打开对话", "task-btn", () => {
      void window.piWebAssistantTasks.openSession({ sessionId: task.sessionId, splitRight: false });
    }),
  );
  actions.appendChild(
    makeButton("分屏看执行", "task-btn", () => {
      void window.piWebAssistantTasks.openSession({ sessionId: task.sessionId, splitRight: true });
    }),
  );
  const key = `abort:task:${task.id}`;
  actions.appendChild(
    makeButton(
      "中止",
      "task-btn is-danger",
      () => {
        void runWithBusy(key, () => window.piWebAssistantTasks.abort({ taskId: task.id }));
      },
      busyIds.has(key),
    ),
  );
  card.appendChild(actions);
  return card;
}

function renderArchivedInboxCard(item: AssistantInboxItem): HTMLElement {
  const card = el("article", "task-card is-done");
  card.dataset.severity = item.severity;

  const head = el("div", "task-card-head");
  const titleWrap = el("div", "task-card-title-wrap");
  if (item.externalKey) {
    titleWrap.appendChild(el("span", "task-key-pill", item.externalKey));
  }
  titleWrap.appendChild(el("span", "task-card-title", item.title));
  head.appendChild(titleWrap);
  head.appendChild(el("span", "task-card-time", formatRelativeTime(item.updatedAt)));
  card.appendChild(head);

  if (item.summary) {
    card.appendChild(el("p", "task-card-summary", item.summary));
  }

  const actions = el("div", "task-card-actions");
  const targetSession = item.sessionId || item.workerSessionId;
  if (targetSession) {
    actions.appendChild(
      makeButton("查看原对话", "task-btn", () => {
        void window.piWebAssistantTasks.openSession({ sessionId: targetSession, splitRight: false });
      }),
    );
  }
  actions.appendChild(
    makeButton("移回待处理", "task-btn is-ghost", () => {
      void runWithBusy(`restore:${item.id}`, () => window.piWebAssistantTasks.restore(item.id));
    }),
  );
  card.appendChild(actions);
  return card;
}

function renderDoneRecordCard(opts: {
  title: string;
  externalKey?: string;
  statusLabel: string;
  status: string;
  summary?: string;
  branch?: string;
  updatedAt: number;
  sessionId?: string;
}): HTMLElement {
  const card = el("article", "task-card is-done");
  const head = el("div", "task-card-head");
  const titleWrap = el("div", "task-card-title-wrap");
  if (opts.externalKey) {
    titleWrap.appendChild(el("span", "task-key-pill", opts.externalKey));
  }
  titleWrap.appendChild(el("span", "task-card-title", opts.title));
  head.appendChild(titleWrap);
  const pill = el("span", "task-status-pill", opts.statusLabel);
  pill.dataset.status = opts.status;
  head.appendChild(pill);
  card.appendChild(head);

  if (opts.summary) {
    card.appendChild(el("p", "task-card-summary", opts.summary));
  }
  const meta = el("div", "task-card-meta");
  if (opts.branch) {
    meta.appendChild(el("span", "task-branch-chip", `git: ${opts.branch}`));
  }
  meta.appendChild(el("span", "task-card-time", formatRelativeTime(opts.updatedAt)));
  card.appendChild(meta);

  if (opts.sessionId) {
    const actions = el("div", "task-card-actions");
    actions.appendChild(
      makeButton("查看原对话", "task-btn", () => {
        void window.piWebAssistantTasks.openSession({
          sessionId: opts.sessionId as string,
          splitRight: false,
        });
      }),
    );
    card.appendChild(actions);
  }
  return card;
}

function renderList(snap: AssistantTaskPanelSnapshot): void {
  if (!listBox) return;
  listBox.replaceChildren();

  const standaloneActiveTasks = snap.activeTasks.filter((t) => !t.jobId);
  const doneRecords = selectDonePanelRecords(snap);

  if (countInboxEl) countInboxEl.textContent = String(snap.inbox.length);
  if (countRunningEl) {
    countRunningEl.textContent = String(snap.activeJobs.length + standaloneActiveTasks.length);
  }
  if (countDoneEl) {
    countDoneEl.textContent = String(doneRecords.doneCount);
  }

  if (searchWrap) searchWrap.hidden = activeTab !== "done";

  if (activeTab === "inbox") {
    if (snap.inbox.length === 0) {
      listBox.appendChild(el("div", "task-empty", "收件箱暂无待处理事项"));
      return;
    }
    for (const item of snap.inbox) {
      listBox.appendChild(renderInboxCard(item, snap));
    }
    return;
  }

  if (activeTab === "running") {
    if (snap.activeJobs.length === 0 && standaloneActiveTasks.length === 0) {
      const hint =
        snap.runningSchedules > 0
          ? `当前有 ${snap.runningSchedules} 个定时巡检正在后台运行`
          : "当前没有进行中的托管任务";
      listBox.appendChild(el("div", "task-empty", hint));
      return;
    }
    for (const job of snap.activeJobs) {
      listBox.appendChild(renderActiveJobCard(job, snap));
    }
    for (const task of standaloneActiveTasks) {
      listBox.appendChild(renderActiveTaskCard(task));
    }
    return;
  }

  // done tab
  const filteredInbox = doneRecords.archivedInbox.filter((i) =>
    matchesSearch([i.title, i.externalKey, i.summary]),
  );
  const filteredJobs = doneRecords.finishedJobs.filter((j) =>
    matchesSearch([j.title, j.externalKey, j.finalSummary, j.brief]),
  );
  const filteredTasks = doneRecords.standaloneFinishedTasks.filter((t) =>
    matchesSearch([t.title, t.externalKey, t.lastSummary, t.goal]),
  );

  if (filteredInbox.length === 0 && filteredJobs.length === 0 && filteredTasks.length === 0) {
    listBox.appendChild(
      el("div", "task-empty", searchQuery.trim() ? "没有匹配的已完成记录" : "暂无已完成记录"),
    );
    return;
  }

  const hasBothSections =
    filteredInbox.length > 0 && (filteredJobs.length > 0 || filteredTasks.length > 0);
  if (filteredInbox.length > 0) {
    if (hasBothSections) {
      listBox.appendChild(el("div", "task-section-label", "已归档收件箱"));
    }
    for (const item of filteredInbox) {
      listBox.appendChild(renderArchivedInboxCard(item));
    }
  }
  if (filteredJobs.length > 0 || filteredTasks.length > 0) {
    if (hasBothSections) {
      listBox.appendChild(el("div", "task-section-label", "历史任务"));
    }
    for (const job of filteredJobs) {
      listBox.appendChild(
        renderDoneRecordCard({
          title: job.title,
          externalKey: job.externalKey,
          statusLabel: jobStatusLabel(job.status),
          status: job.status,
          summary: job.finalSummary || job.brief,
          updatedAt: job.updatedAt,
          sessionId: job.originSessionId,
        }),
      );
    }
    for (const task of filteredTasks) {
      listBox.appendChild(
        renderDoneRecordCard({
          title: task.title,
          externalKey: task.externalKey,
          statusLabel: taskStatusLabel(task.status),
          status: task.status,
          summary: task.lastSummary || task.goal,
          branch: task.worktreeBranch,
          updatedAt: task.updatedAt,
          sessionId: task.sessionId,
        }),
      );
    }
  }
}

function computeDataSignature(snap: AssistantTaskPanelSnapshot): string {
  const summarize = (
    list: ReadonlyArray<{ id: string; updatedAt: number; status?: string; unread?: boolean; archived?: boolean }>,
  ): string =>
    `${list.length}:${list
      .map((item) => `${item.id}@${item.updatedAt}:${item.status ?? ""}:${item.unread ? 1 : 0}:${item.archived ? 1 : 0}`)
      .join(",")}`;
  return [
    snap.enabled ? 1 : 0,
    snap.open ? 1 : 0,
    snap.runningSchedules,
    snap.hasRunning ? 1 : 0,
    snap.unreadCount,
    snap.unreadSeverity ?? "",
    summarize(snap.inbox),
    summarize(snap.archivedInbox),
    summarize(snap.activeJobs),
    summarize(snap.activeTasks),
    summarize(snap.finishedJobs),
    summarize(snap.finishedTasks),
  ].join("|");
}

function syncHeaderAction(snap: AssistantTaskPanelSnapshot): void {
  if (!markAllButton) return;
  if (activeTab === "done") {
    markAllButton.textContent = "清空已完成";
    markAllButton.title = "清空已完成的历史任务与已归档记录（不删除原对话）";
    markAllButton.disabled = selectDonePanelRecords(snap).doneCount === 0;
  } else {
    markAllButton.textContent = "全部已读";
    markAllButton.title = "将当前待处理条目全部标为已读";
    markAllButton.disabled = snap.unreadCount === 0;
  }
}

function render(snap: AssistantTaskPanelSnapshot): void {
  const wasOpen = currentSnapshot?.open === true;
  const sig = computeDataSignature(snap);
  currentSnapshot = snap;

  if (toggleButton) {
    toggleButton.hidden = !snap.enabled;
    toggleButton.classList.toggle("is-on", snap.open);
    toggleButton.setAttribute("aria-pressed", String(snap.open));
  }
  if (runningDot) {
    runningDot.hidden = !(snap.enabled && snap.hasRunning);
  }
  if (badge) {
    const showBadge = snap.enabled && snap.unreadCount > 0;
    badge.hidden = !showBadge;
    if (showBadge) {
      badge.textContent = snap.unreadCount > 99 ? "99+" : String(snap.unreadCount);
      badge.dataset.severity = snap.unreadSeverity ?? "info";
    }
  }

  if (panel) {
    panel.hidden = !(snap.enabled && snap.open);
    panel.style.width = `${snap.panelWidth}px`;
  }
  syncHeaderAction(snap);

  if (snap.enabled && snap.open) {
    if (sig !== lastDataSignature || !wasOpen) {
      lastDataSignature = sig;
      renderList(snap);
    }
  } else {
    lastDataSignature = sig;
    // 抽屉收起时仍更新计数器，确保下次展开即最新
    if (countInboxEl) countInboxEl.textContent = String(snap.inbox.length);
    const standaloneActive = snap.activeTasks.filter((t) => !t.jobId).length;
    if (countRunningEl) countRunningEl.textContent = String(snap.activeJobs.length + standaloneActive);
    if (countDoneEl) {
      countDoneEl.textContent = String(selectDonePanelRecords(snap).doneCount);
    }
  }
}

function setTab(tab: TaskTabId): void {
  activeTab = tab;
  for (const btn of tabButtons) {
    const isCurrent = btn.dataset.tab === tab;
    btn.classList.toggle("is-active", isCurrent);
    btn.setAttribute("aria-selected", String(isCurrent));
  }
  if (currentSnapshot) {
    syncHeaderAction(currentSnapshot);
    renderList(currentSnapshot);
  }
  if (tab === "done" && currentSnapshot?.open) {
    void window.piWebAssistantTasks.get();
  }
}

/* ------------------------------ 事件绑定 ------------------------------ */

if (toggleButton && panel && window.piWebAssistantTasks) {
  toggleButton.addEventListener("click", () => {
    void window.piWebAssistantTasks.toggle();
  });

  closeButton?.addEventListener("click", () => {
    void window.piWebAssistantTasks.close();
  });

  markAllButton?.addEventListener("click", () => {
    if (activeTab === "done") {
      void runWithBusy("clear-done", () => window.piWebAssistantTasks.clearDone());
    } else {
      void runWithBusy("mark-all-read", () => window.piWebAssistantTasks.markAllRead());
    }
  });

  for (const btn of tabButtons) {
    btn.addEventListener("click", () => {
      const target = btn.dataset.tab;
      if (target === "inbox" || target === "running" || target === "done") {
        setTab(target);
      }
    });
  }

  searchInput?.addEventListener("input", () => {
    searchQuery = searchInput.value;
    if (currentSnapshot && activeTab === "done") renderList(currentSnapshot);
  });

  window.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && currentSnapshot?.open && !panel.hidden) {
      if (searchInput && document.activeElement === searchInput && searchInput.value.length > 0) {
        ev.preventDefault();
        searchInput.value = "";
        searchQuery = "";
        if (activeTab === "done") renderList(currentSnapshot);
        return;
      }
      ev.preventDefault();
      void window.piWebAssistantTasks.close();
    }
  });

  const flushPendingWidth = (): void => {
    if (resizeRaf) {
      cancelAnimationFrame(resizeRaf);
      resizeRaf = 0;
    }
    if (pendingWidth !== null) {
      const next = pendingWidth;
      pendingWidth = null;
      void window.piWebAssistantTasks.setWidth(next);
    }
  };

  const cancelDrag = (pointerId?: number): void => {
    if (!dragging) return;
    if (pointerId !== undefined && pointerId !== dragPointerId) return;
    const capturedId = dragPointerId;
    dragging = false;
    dragPointerId = null;
    flushPendingWidth();
    resizer?.classList.remove("is-dragging");
    if (capturedId !== null) {
      try {
        resizer?.releasePointerCapture(capturedId);
      } catch {
        // pointer 已释放
      }
    }
  };

  resizer?.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0) return;
    dragging = true;
    dragPointerId = ev.pointerId;
    resizer.classList.add("is-dragging");
    resizer.setPointerCapture(ev.pointerId);
    ev.preventDefault();
  });

  resizer?.addEventListener("pointermove", (ev) => {
    if (!dragging || ev.pointerId !== dragPointerId) return;
    const minW = currentSnapshot?.minPanelWidth ?? 300;
    const maxW = currentSnapshot?.maxPanelWidth ?? 560;
    const raw = Math.round(window.innerWidth - ev.clientX);
    const clamped = Math.min(maxW, Math.max(minW, raw));
    panel.style.width = `${clamped}px`;
    pendingWidth = clamped;
    if (!resizeRaf) {
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = 0;
        if (pendingWidth === null) return;
        const next = pendingWidth;
        pendingWidth = null;
        void window.piWebAssistantTasks.setWidth(next);
      });
    }
  });

  const endDrag = (ev: PointerEvent): void => cancelDrag(ev.pointerId);
  resizer?.addEventListener("pointerup", endDrag);
  resizer?.addEventListener("pointercancel", endDrag);
  resizer?.addEventListener("lostpointercapture", endDrag);
  window.addEventListener("blur", () => cancelDrag());

  window.piWebAssistantTasks.onChange(render);
  void window.piWebAssistantTasks.get().then((snap) => {
    if (snap) render(snap);
  });
}
