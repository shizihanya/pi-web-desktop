/**
 * 「任务」右侧抽屉渲染层（3 Tab 生命周期模型：待开始 | 进行中 | 已完成）。
 *
 * - 全部 DOM 内容使用 createElement / textContent 构造，绝不把不可信文本拼入 innerHTML；
 * - 由共享纯模型 buildTaskPanelView() 驱动全部计数、排序、折叠与角标；
 * - 已完成卡片整卡点击打开原对话并自动已读；普通完成不展示 Markdown 摘要，
 *   仅需确认/失败才显示 1~2 行提示；多步编排以父卡收纳并支持折叠查看步骤。
 */

import type {
  AssistantScheduleListItem,
  AssistantTaskActionResult,
  AssistantTaskPanelSnapshot,
} from "../../shared/types";
import {
  buildTaskPanelView,
  type DonePanelItem,
  type RunningPanelItem,
  type TaskPanelStepRow,
  type TaskPanelViewModel,
} from "../../shared/task-panel-model";

type TaskTabId = "pending" | "running" | "done";

const toggleButton = document.getElementById("tasks-toggle") as HTMLButtonElement | null;
const runningDot = document.getElementById("tasks-running-dot") as HTMLSpanElement | null;
const badge = document.getElementById("tasks-badge") as HTMLSpanElement | null;
const panel = document.getElementById("task-panel") as HTMLElement | null;
const resizer = document.getElementById("task-resizer") as HTMLDivElement | null;
const headerActionBtn = document.getElementById("task-mark-all-read") as HTMLButtonElement | null;
const closeButton = document.getElementById("task-close") as HTMLButtonElement | null;
const searchWrap = document.getElementById("task-search-wrap") as HTMLDivElement | null;
const searchInput = document.getElementById("task-search") as HTMLInputElement | null;
const feedbackBox = document.getElementById("task-feedback") as HTMLDivElement | null;
const listBox = document.getElementById("task-list") as HTMLDivElement | null;
const tabButtons = [...document.querySelectorAll<HTMLButtonElement>(".task-tab")];
const countPendingEl = document.getElementById("task-count-pending") as HTMLSpanElement | null;
const countRunningEl = document.getElementById("task-count-running") as HTMLSpanElement | null;
const countDoneEl = document.getElementById("task-count-done") as HTMLSpanElement | null;
const attentionDot = document.getElementById("task-attention-dot") as HTMLSpanElement | null;

let currentSnapshot: AssistantTaskPanelSnapshot | null = null;
let activeTab: TaskTabId = "running";
let hasUserSelectedTab = false;
let searchQuery = "";
let dragging = false;
let dragPointerId: number | null = null;
let resizeRaf = 0;
let pendingWidth: number | null = null;
let lastDataSignature = "";
let feedbackTimer: ReturnType<typeof setTimeout> | null = null;
const expandedDoneKeys = new Set<string>();
const pendingDeleteTimers = new Map<string, ReturnType<typeof setTimeout>>();
const busyIds = new Set<string>();

function clearPendingDeletes(): void {
  for (const timer of pendingDeleteTimers.values()) {
    clearTimeout(timer);
  }
  pendingDeleteTimers.clear();
}

function clearPendingDelete(key: string): void {
  const timer = pendingDeleteTimers.get(key);
  if (timer !== undefined) {
    clearTimeout(timer);
    pendingDeleteTimers.delete(key);
  }
}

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

function formatNextTrigger(sched: AssistantScheduleListItem): string {
  if (typeof sched.nextRunAt === "number" && Number.isFinite(sched.nextRunAt)) {
    const d = new Date(sched.nextRunAt);
    const diffMs = sched.nextRunAt - Date.now();
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    const hh = String(d.getHours()).padStart(2, "0");
    const mi = String(d.getMinutes()).padStart(2, "0");
    const timeStr = `${mm}-${dd} ${hh}:${mi}`;
    if (diffMs > 0 && diffMs < 60 * 60 * 1000) {
      const mins = Math.max(1, Math.ceil(diffMs / 60_000));
      return `${mins} 分钟后（${timeStr}）`;
    }
    return timeStr;
  }
  if (sched.kind === "once") return "等待触发";
  return sched.cron || "周期执行";
}

function runningStatusLabel(status: RunningPanelItem["status"]): string {
  switch (status) {
    case "needs_attention":
    case "waiting_input":
      return "待确认";
    case "interrupted":
      return "已中断";
    default:
      return "运行中";
  }
}

function doneStatusLabel(status: DonePanelItem["status"]): string {
  switch (status) {
    case "failed":
      return "失败";
    case "cancelled":
      return "已中止";
    default:
      return "已完成";
  }
}

function stepStatusIcon(status: string): string {
  switch (status) {
    case "done":
      return "✓";
    case "running":
      return "●";
    case "blocked":
      return "!";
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
    }, 3_500);
  }
}

function handleActionResult(res: AssistantTaskActionResult): void {
  if (!res.ok) {
    showFeedback(res.error || "操作失败", "error");
    return;
  }
  if (res.message) {
    showFeedback(res.message, "info");
  }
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

async function runWithBusy(
  key: string,
  fn: () => Promise<AssistantTaskActionResult>,
): Promise<void> {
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

function renderSubsteps(steps: TaskPanelStepRow[]): HTMLElement {
  const list = el("ul", "task-substeps");
  for (const step of steps) {
    const li = el("li", step.workerSessionId ? "task-substep is-clickable" : "task-substep");
    li.dataset.status = step.status;
    li.appendChild(el("span", "task-step-icon", stepStatusIcon(step.status)));
    li.appendChild(el("span", "task-step-title", step.title));
    if (step.workerSessionId) {
      li.title = "打开该步骤执行对话";
      li.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void window.piWebAssistantTasks.openSession({
          sessionId: step.workerSessionId as string,
          splitRight: false,
        });
      });
    }
    list.appendChild(li);
  }
  return list;
}

function renderPendingCard(sched: AssistantScheduleListItem): HTMLElement {
  const card = el("article", "task-card is-pending");

  const head = el("div", "task-card-head");
  const titleWrap = el("div", "task-card-title-wrap");
  titleWrap.appendChild(el("span", "task-card-title", sched.name));
  head.appendChild(titleWrap);
  head.appendChild(el("span", "task-kind-chip", sched.kind === "once" ? "一次性" : "周期"));
  card.appendChild(head);

  const foot = el("div", "task-card-foot");
  const meta = el("div", "task-card-foot-meta");
  meta.appendChild(el("span", "task-schedule-meta", formatNextTrigger(sched)));
  foot.appendChild(meta);

  const actions = el("div", "task-card-foot-actions");
  const runKey = `sched-run:${sched.id}`;
  actions.appendChild(
    makeButton(
      "立即运行",
      "task-btn",
      () => {
        void runWithBusy(runKey, () => window.piWebAssistantTasks.runScheduleNow(sched.id));
      },
      busyIds.has(runKey),
    ),
  );
  const pauseKey = `sched-off:${sched.id}`;
  actions.appendChild(
    makeButton(
      "停用",
      "task-btn is-ghost",
      () => {
        void runWithBusy(pauseKey, () =>
          window.piWebAssistantTasks.setScheduleEnabled(sched.id, false),
        );
      },
      busyIds.has(pauseKey),
    ),
  );
  foot.appendChild(actions);
  card.appendChild(foot);
  return card;
}

function renderRunningCard(item: RunningPanelItem): HTMLElement {
  const card = el("article", `task-card${item.needsAttention ? " is-attention" : ""}`);
  if (item.needsAttention) card.dataset.severity = "warning";

  const head = el("div", "task-card-head");
  const titleWrap = el("div", "task-card-title-wrap");
  titleWrap.appendChild(el("span", "task-card-title", item.title));
  if (item.totalSteps && item.totalSteps > 0) {
    titleWrap.appendChild(
      el("span", "task-kind-chip", `${item.doneSteps ?? 0}/${item.totalSteps} 步`),
    );
  }
  head.appendChild(titleWrap);
  const pill = el("span", "task-status-pill", runningStatusLabel(item.status));
  pill.dataset.status = item.status;
  head.appendChild(pill);
  card.appendChild(head);

  if (item.needsAttention && item.attentionText) {
    card.appendChild(el("p", "task-card-summary", item.attentionText));
  }

  if (item.steps && item.steps.length > 0) {
    card.appendChild(renderSubsteps(item.steps));
  }

  if (item.worktreeBranch) {
    const meta = el("div", "task-card-meta");
    meta.appendChild(el("span", "task-branch-chip", `git: ${item.worktreeBranch}`));
    card.appendChild(meta);
  }

  if (item.kind !== "schedule") {
    const actions = el("div", "task-card-actions");
    if (item.sessionId) {
      actions.appendChild(
        makeButton("打开对话", "task-btn", () => {
          void window.piWebAssistantTasks.openSession({
            sessionId: item.sessionId as string,
            splitRight: false,
            ...(item.jobId ? { jobId: item.jobId } : {}),
            ...(item.taskId ? { taskId: item.taskId } : {}),
          });
        }),
      );
    }
    if (item.workerSessionId && item.workerSessionId !== item.sessionId) {
      actions.appendChild(
        makeButton("分屏看执行", "task-btn", () => {
          void window.piWebAssistantTasks.openSession({
            sessionId: item.workerSessionId as string,
            splitRight: true,
            ...(item.jobId ? { jobId: item.jobId } : {}),
            ...(item.taskId ? { taskId: item.taskId } : {}),
          });
        }),
      );
    }
    const abortKey = `abort:${item.key}`;
    actions.appendChild(
      makeButton(
        "中止",
        "task-btn is-danger",
        () => {
          void runWithBusy(abortKey, () =>
            window.piWebAssistantTasks.abort({
              ...(item.jobId ? { jobId: item.jobId } : {}),
              ...(!item.jobId && item.taskId ? { taskId: item.taskId } : {}),
            }),
          );
        },
        busyIds.has(abortKey),
      ),
    );
    card.appendChild(actions);
  }

  return card;
}

function renderDoneCard(item: DonePanelItem): HTMLElement {
  const clickable = Boolean(item.sessionId);
  const card = el(
    "article",
    `task-card is-done${item.unread ? " is-unread" : ""}${clickable ? " is-clickable" : ""}`,
  );
  card.dataset.severity = item.status === "failed" ? "error" : "info";
  if (clickable) {
    card.title = "点击打开原对话";
    card.addEventListener("click", () => {
      void window.piWebAssistantTasks.openSession({
        sessionId: item.sessionId as string,
        splitRight: false,
        ...(item.jobId ? { jobId: item.jobId } : {}),
        ...(item.taskId ? { taskId: item.taskId } : {}),
        ...(item.itemId ? { itemId: item.itemId } : {}),
      });
    });
  }

  const head = el("div", "task-card-head");
  const titleWrap = el("div", "task-card-title-wrap");
  if (item.unread) {
    titleWrap.appendChild(el("span", "task-unread-dot"));
  }
  titleWrap.appendChild(el("span", "task-card-title", item.title));
  head.appendChild(titleWrap);

  const pill = el("span", "task-status-pill", doneStatusLabel(item.status));
  pill.dataset.status = item.status;
  head.appendChild(pill);
  card.appendChild(head);

  // 仅失败/异常时显示 1~2 行原因，普通完成不显示 Markdown 摘要
  if (item.status === "failed" && item.errorText) {
    card.appendChild(el("p", "task-card-summary", item.errorText));
  }

  const expanded = expandedDoneKeys.has(item.key);
  if (item.steps && item.steps.length > 0 && expanded) {
    card.appendChild(renderSubsteps(item.steps));
  }

  const foot = el("div", "task-card-foot");
  const meta = el("div", "task-card-foot-meta");
  meta.appendChild(el("span", "task-card-time", formatRelativeTime(item.updatedAt)));
  if (item.worktreeBranch) {
    meta.appendChild(el("span", "task-branch-chip", `git: ${item.worktreeBranch}`));
  }
  if (item.steps && item.steps.length > 0) {
    const toggle = makeButton(
      `${item.steps.length} 步 ${expanded ? "▴" : "▾"}`,
      "task-step-toggle",
      () => {
        if (expandedDoneKeys.has(item.key)) expandedDoneKeys.delete(item.key);
        else expandedDoneKeys.add(item.key);
        if (currentSnapshot) renderList(currentSnapshot, buildTaskPanelView(currentSnapshot));
      },
    );
    meta.appendChild(toggle);
  }
  foot.appendChild(meta);

  const actions = el("div", "task-card-foot-actions");
  const delKey = `del:${item.key}`;
  const awaitingConfirm = pendingDeleteTimers.has(item.key);
  const delBtn = makeButton(
    awaitingConfirm ? "确认删除?" : "删除",
    awaitingConfirm ? "task-btn is-danger" : "task-btn is-ghost",
    () => {
      if (!pendingDeleteTimers.has(item.key)) {
        const timer = setTimeout(() => {
          pendingDeleteTimers.delete(item.key);
          if (currentSnapshot && activeTab === "done") {
            renderList(currentSnapshot, buildTaskPanelView(currentSnapshot));
          }
        }, 3_500);
        pendingDeleteTimers.set(item.key, timer);
        if (currentSnapshot && activeTab === "done") {
          renderList(currentSnapshot, buildTaskPanelView(currentSnapshot));
        }
        return;
      }
      clearPendingDelete(item.key);
      void runWithBusy(delKey, () =>
        window.piWebAssistantTasks.deleteDone({
          ...(item.jobId ? { jobId: item.jobId } : {}),
          ...(!item.jobId && item.taskId ? { taskId: item.taskId } : {}),
          ...(item.itemId ? { itemId: item.itemId } : {}),
          deleteSessions: true,
        }),
      );
    },
    busyIds.has(delKey),
  );
  if (awaitingConfirm) {
    delBtn.title = "再次点击将删除任务记录并同步删除关联原对话";
  }
  actions.appendChild(delBtn);
  foot.appendChild(actions);
  card.appendChild(foot);
  return card;
}

function updateCounts(view: TaskPanelViewModel): void {
  if (countPendingEl) countPendingEl.textContent = String(view.pendingCount);
  if (countRunningEl) countRunningEl.textContent = String(view.runningCount);
  if (countDoneEl) countDoneEl.textContent = String(view.doneCount);
  if (attentionDot) attentionDot.hidden = view.attentionCount === 0;
}

function syncTabButtons(): void {
  for (const btn of tabButtons) {
    const isCurrent = btn.dataset.tab === activeTab;
    btn.classList.toggle("is-active", isCurrent);
    btn.setAttribute("aria-selected", String(isCurrent));
  }
}

function syncHeaderAction(view: TaskPanelViewModel): void {
  if (!headerActionBtn) return;
  if (activeTab === "done") {
    headerActionBtn.hidden = false;
    headerActionBtn.textContent = "清空";
    headerActionBtn.title = "清空已完成记录（不删除原对话）";
    headerActionBtn.disabled = view.doneCount === 0;
  } else {
    headerActionBtn.hidden = true;
  }
}

function renderList(_snap: AssistantTaskPanelSnapshot, view: TaskPanelViewModel): void {
  if (!listBox) return;
  listBox.replaceChildren();
  updateCounts(view);

  if (searchWrap) searchWrap.hidden = activeTab !== "done";

  if (activeTab === "pending") {
    if (view.pendingSchedules.length === 0) {
      listBox.appendChild(el("div", "task-empty", "暂无待开始的定时任务"));
      return;
    }
    for (const sched of view.pendingSchedules) {
      listBox.appendChild(renderPendingCard(sched));
    }
    return;
  }

  if (activeTab === "running") {
    if (view.runningItems.length === 0) {
      listBox.appendChild(el("div", "task-empty", "当前没有进行中的任务"));
      return;
    }
    for (const item of view.runningItems) {
      listBox.appendChild(renderRunningCard(item));
    }
    return;
  }

  // done tab
  const filtered = view.doneItems.filter((item) =>
    matchesSearch([item.title, item.externalKey, item.errorText]),
  );
  if (filtered.length === 0) {
    listBox.appendChild(
      el("div", "task-empty", searchQuery.trim() ? "没有匹配的已完成任务" : "暂无已完成任务"),
    );
    return;
  }
  for (const item of filtered) {
    listBox.appendChild(renderDoneCard(item));
  }
}

function computeDataSignature(snap: AssistantTaskPanelSnapshot): string {
  const summarize = (
    list: ReadonlyArray<{ id: string; updatedAt: number; status?: string; unread?: boolean; archived?: boolean }>,
  ): string =>
    `${list.length}:${list
      .map((item) => `${item.id}@${item.updatedAt}:${item.status ?? ""}:${item.unread ? 1 : 0}:${item.archived ? 1 : 0}`)
      .join(",")}`;
  const schedSig = (snap.schedules ?? [])
    .map(
      (s) =>
        `${s.id}:${s.name}:${s.kind ?? "cron"}:${s.cron}:${s.enabled ? 1 : 0}:${s.running ? 1 : 0}:${s.nextRunAt ?? 0}:${s.lastRunAt ?? 0}`,
    )
    .join(",");
  return [
    snap.enabled ? 1 : 0,
    snap.open ? 1 : 0,
    snap.runningSchedules,
    snap.hasRunning ? 1 : 0,
    snap.unreadCount,
    snap.unreadSeverity ?? "",
    schedSig,
    summarize(snap.inbox),
    summarize(snap.archivedInbox),
    summarize(snap.activeJobs),
    summarize(snap.activeTasks),
    summarize(snap.finishedJobs),
    summarize(snap.finishedTasks),
  ].join("|");
}

function pickInitialTab(view: TaskPanelViewModel): TaskTabId {
  if (view.attentionCount > 0 || view.runningCount > 0) return "running";
  if (view.doneUnreadCount > 0) return "done";
  if (view.pendingCount > 0) return "pending";
  return "done";
}

function render(snap: AssistantTaskPanelSnapshot): void {
  const wasOpen = currentSnapshot?.open === true;
  const sig = computeDataSignature(snap);
  currentSnapshot = snap;
  const view = buildTaskPanelView(snap);

  if (snap.open && !wasOpen) {
    if (view.attentionCount > 0) {
      activeTab = "running";
    } else if (!hasUserSelectedTab) {
      activeTab = pickInitialTab(view);
    }
    syncTabButtons();
  } else if (!snap.open && wasOpen) {
    clearPendingDeletes();
  }

  if (toggleButton) {
    toggleButton.hidden = !snap.enabled;
    toggleButton.classList.toggle("is-on", snap.open);
    toggleButton.setAttribute("aria-pressed", String(snap.open));
  }
  if (runningDot) {
    runningDot.hidden = !(snap.enabled && view.runningCount > 0);
  }
  if (badge) {
    const showBadge = snap.enabled && view.badgeCount > 0;
    badge.hidden = !showBadge;
    if (showBadge) {
      badge.textContent = view.badgeCount > 99 ? "99+" : String(view.badgeCount);
      badge.dataset.severity = view.badgeSeverity ?? "info";
    }
  }

  if (panel) {
    panel.hidden = !(snap.enabled && snap.open);
    panel.style.width = `${snap.panelWidth}px`;
  }
  syncHeaderAction(view);
  updateCounts(view);

  if (snap.enabled && snap.open) {
    if (sig !== lastDataSignature || !wasOpen) {
      lastDataSignature = sig;
      renderList(snap, view);
    }
  } else {
    lastDataSignature = sig;
  }
}

function setTab(tab: TaskTabId): void {
  clearPendingDeletes();
  activeTab = tab;
  hasUserSelectedTab = true;
  syncTabButtons();
  if (currentSnapshot) {
    const view = buildTaskPanelView(currentSnapshot);
    syncHeaderAction(view);
    renderList(currentSnapshot, view);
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

  headerActionBtn?.addEventListener("click", () => {
    if (activeTab === "done") {
      void runWithBusy("clear-done", () => window.piWebAssistantTasks.clearDone());
    }
  });

  for (const btn of tabButtons) {
    btn.addEventListener("click", () => {
      const target = btn.dataset.tab;
      if (target === "pending" || target === "running" || target === "done") {
        setTab(target);
      }
    });
  }

  searchInput?.addEventListener("input", () => {
    searchQuery = searchInput.value;
    if (currentSnapshot && activeTab === "done") {
      renderList(currentSnapshot, buildTaskPanelView(currentSnapshot));
    }
  });

  window.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && currentSnapshot?.open && !panel.hidden) {
      if (searchInput && document.activeElement === searchInput && searchInput.value.length > 0) {
        ev.preventDefault();
        searchInput.value = "";
        searchQuery = "";
        if (activeTab === "done") {
          renderList(currentSnapshot, buildTaskPanelView(currentSnapshot));
        }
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
