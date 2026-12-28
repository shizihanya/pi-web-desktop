/**
 * WorkerMonitor（PLAN-05 Phase 2）：受托管 Worker 生命周期、异步监控、
 * 1.5s 微批回调唤醒、human_takeover 条目指纹识别、worker_adopt 收编与 Boot Reconcile。
 *
 * 注意：本模块不 import electron，可被回归脚本使用 mock PiWebClient 直接验证。
 */

import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import {
  isBusyAgentState,
  type PiWebClient,
  type RunningSnapshotResponse,
} from "./pi-web-client.ts";
import type { AssistantStateStore, AssistantTaskStore } from "./stores.ts";
import {
  ASSISTANT_CALLBACK_MARKER,
  assistantTasksGeneralDir,
  assistantTasksRootDir,
  hashPromptText,
  isPathInsideDir,
  isTerminalWorkerStatus,
  resolveWorkerDirectory,
  type AssistantModelOverride,
  type AssistantSettings,
  type ManagedWorkerStatus,
  type ManagedWorkerTask,
  type WorkerGroupKind,
} from "./types.ts";

export interface SharedRunningSnapshotLike {
  runningSessionIds: string[];
  awaitingInputSessionIds: string[];
  subagentsActiveSessionIds?: string[];
  at: number;
  ready: boolean;
  ok: boolean;
}

export interface WorkerAlertNotification {
  title: string;
  body: string;
  tag: string;
  targetPath: string;
  sessionId: string;
  taskId: string;
  reason: "waiting_input" | "human_takeover" | "max_turns_reached" | "turn_completed" | "failed";
}

export interface WorkerCallbackEvent {
  taskId: string;
  title: string;
  sessionId: string;
  kind: "turn_completed" | "waiting_input" | "human_takeover" | "max_turns_reached" | "failed";
  autoTurns: number;
  maxAutoTurns: number;
  summary?: string;
  note?: string;
}

export interface CreateWorkerParams {
  title: string;
  goal: string;
  prompt: string;
  groupKind: WorkerGroupKind;
  repoPath?: string;
  worktreeBranch?: string;
  groupSlug?: string;
  groupLabel?: string;
  model?: AssistantModelOverride | null;
  maxAutoTurns?: number;
  ephemeral?: boolean;
}

export interface CompleteWorkerParams {
  taskId: string;
  archive?: boolean;
  summary?: string;
}

export interface SendWorkerParams {
  taskId: string;
  message?: string;
  mode?: "prompt" | "steer" | "followUp" | "abort";
  resumeFromTakeover?: boolean;
}

export interface AdoptWorkerParams {
  sessionId: string;
  goal: string;
  title?: string;
  maxAutoTurns?: number;
}

export interface ArchiveWorkerGroupParams {
  groupRoot?: string;
  taskIds?: string[];
  cleanupWorktrees?: boolean;
}

export interface ArchiveWorkerGroupResult {
  ok: boolean;
  archivedTaskIds: string[];
  archivedSessionIds: string[];
  cleanedWorktrees: string[];
  dirtyWorktrees: Array<{ path: string; error: string }>;
  error?: string;
}

export interface BootReconcileResult {
  checked: number;
  stillRunning: string[];
  completed: string[];
  interrupted: string[];
  waitingInput: string[];
}

export interface WorkerMonitorOptions {
  client: PiWebClient;
  taskStore: AssistantTaskStore;
  stateStore?: AssistantStateStore;
  dataDir: string;
  getSettings: () => AssistantSettings;
  getMainSessionId: () => string | null;
  getSharedRunningSnapshot?: () => SharedRunningSnapshotLike | null;
  isSessionOpenInAnyTab?: (sessionId: string) => boolean;
  onNotifyHighPriority?: (event: WorkerAlertNotification) => void;
  onRefreshMainTab?: (mainSessionId: string) => void;
  onLog?: (message: string) => void;
  /** 可选：优先通过扩展 SSE + pi.sendMessage({ display: false }, { triggerTurn: true }) 投递无气泡回调 */
  deliverHiddenCallback?: (sessionId: string, message: string) => Promise<boolean> | boolean;
  pollIntervalMs?: number;
  microBatchMs?: number;
  sharedSnapshotMaxAgeMs?: number;
}

const DEFAULT_POLL_INTERVAL_MS = 1_500;
const DEFAULT_MICRO_BATCH_MS = 1_500;
const DEFAULT_SHARED_MAX_AGE_MS = 2_000;
const MAX_SUMMARY_CHARS = 1_500;
const MAX_PROMPT_HASHES = 50;
const MAX_CALLBACK_RETRIES = 3;

function truncateSummary(text: string): string {
  const cleaned = text.trim();
  if (cleaned.length <= MAX_SUMMARY_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_SUMMARY_CHARS)}…（已截断）`;
}

function normalizeDirKey(p: string): string {
  return process.platform === "win32"
    ? p.replace(/[\\/]+$/, "").toLowerCase()
    : p.replace(/\/+$/, "");
}

function appendPromptHash(hashes: string[], prompt: string): string[] {
  const hash = hashPromptText(prompt);
  const next = hashes.filter((h) => h !== hash);
  next.push(hash);
  return next.slice(-MAX_PROMPT_HASHES);
}

function formatCallbackMessage(
  events: WorkerCallbackEvent[],
  formatSessionUrl: (sessionId: string) => string,
): string {
  const lines: string[] = [
    `${ASSISTANT_CALLBACK_MARKER} 收到 ${events.length} 条托管 Worker 状态更新：`,
  ];
  for (const ev of events) {
    const labelMap: Record<WorkerCallbackEvent["kind"], string> = {
      turn_completed: "本轮已完成",
      waiting_input: "等待人工确认（awaitingInput）",
      human_takeover: "检测到人工介入（已停止自动续推）",
      max_turns_reached: "已达连续自动续推上限（待用户拍板）",
      failed: "执行失败",
    };
    lines.push(
      `- [${labelMap[ev.kind]}] ${ev.title} (taskId=${ev.taskId}, sessionId=${ev.sessionId}, autoTurns=${ev.autoTurns}/${ev.maxAutoTurns})`,
    );
    if (ev.note) lines.push(`  说明：${ev.note}`);
    if (ev.summary) lines.push(`  摘要：${ev.summary.replace(/\n+/g, "\n  ")}`);
    lines.push(`  链接：${formatSessionUrl(ev.sessionId)}`);
  }
  lines.push(
    "请评估是否继续通过 worker_send 推进，或向用户汇总并等待决定（已结项的托管任务可调用 worker_complete 归档；展示给用户时请保留完整 http 链接）。",
  );
  return lines.join("\n");
}

function isHighPriorityStatus(task: ManagedWorkerTask): boolean {
  if (
    task.status === "waiting_input" ||
    task.status === "failed" ||
    task.status === "human_takeover" ||
    task.status === "interrupted"
  ) {
    return true;
  }
  if (task.status === "review_pending" && task.autoTurns >= task.maxAutoTurns) {
    return true;
  }
  return false;
}

export class WorkerMonitor {
  private readonly options: WorkerMonitorOptions;
  private readonly pollIntervalMs: number;
  private readonly microBatchMs: number;
  private readonly sharedSnapshotMaxAgeMs: number;

  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private batchTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingCallbacks: WorkerCallbackEvent[] = [];
  private readonly reviewedDuringFlush = new Set<string>();
  private callbackRetryCount = 0;
  private polling = false;
  private flushing = false;
  private disposed = false;

  /** 用于识别助手主对话中「由回调唤醒且继续派发/续推了 Worker」的中间编排轮次 */
  private callbackTurnActive = false;
  private orchestratedInCallbackTurn = false;

  constructor(options: WorkerMonitorOptions) {
    this.options = options;
    this.pollIntervalMs = Math.max(20, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.microBatchMs = Math.max(10, options.microBatchMs ?? DEFAULT_MICRO_BATCH_MS);
    this.sharedSnapshotMaxAgeMs = Math.max(
      50,
      options.sharedSnapshotMaxAgeMs ?? DEFAULT_SHARED_MAX_AGE_MS,
    );
  }

  start(): void {
    if (this.disposed || this.pollTimer !== null) return;
    if (this.options.client.isAuthCircuitOpen()) return;
    this.pollTimer = setInterval(() => {
      void this.pollOnce();
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
    this.scheduleBatchFlush(this.microBatchMs);
  }

  stop(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.batchTimer !== null) {
      clearTimeout(this.batchTimer);
      this.batchTimer = null;
    }
    this.callbackRetryCount = 0;
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    this.pendingCallbacks = [];
    this.callbackRetryCount = 0;
  }

  isPolling(): boolean {
    return this.pollTimer !== null;
  }

  pendingCallbackCount(): number {
    return this.pendingCallbacks.length;
  }

  /** 若模型已在本轮主动读取了某已结束任务，移除其尚未 flush 的回调，避免重复汇报 */
  markTaskReviewed(taskId: string): void {
    if (!taskId) return;
    if (this.flushing) {
      this.reviewedDuringFlush.add(taskId);
    }
    this.pendingCallbacks = this.pendingCallbacks.filter((ev) => ev.taskId !== taskId);
  }

  activeTaskCount(): number {
    return this.options.taskStore
      .list()
      .filter((t) => t.status === "running" || t.status === "waiting_input").length;
  }

  /** 真实用户开始新轮次时重置中间编排抑制标记；回调消息轮次开始时保持/开启回调轮次标记 */
  onMainUserTurnStarted(sessionId: string, prompt?: string): void {
    const mainSessionId = this.options.getMainSessionId();
    if (!mainSessionId || sessionId !== mainSessionId) return;
    const text = typeof prompt === "string" ? prompt.trimStart() : "";
    if (text.startsWith(ASSISTANT_CALLBACK_MARKER)) {
      this.callbackTurnActive = true;
      this.orchestratedInCallbackTurn = false;
      return;
    }
    this.callbackTurnActive = false;
    this.orchestratedInCallbackTurn = false;
  }

  /** 当主对话在回调唤醒轮次内继续调用 worker_create / worker_send 时记录 */
  private noteOrchestrationCall(): void {
    if (this.callbackTurnActive) {
      this.orchestratedInCallbackTurn = true;
    }
  }

  /**
   * 通知分级抑制策略：
   *  - 助手主对话：回调唤醒且本轮继续编排了活跃 Worker → 静默；其余（最终汇总/用户对话/需拍板）→ 通知；
   *  - 托管 Worker：依 workerNotifyMode（silent / all-turns / alerts-only）；
   *  - 普通手动会话：不抑制（false）。
   */
  shouldSuppressSessionNotification(sessionId: string | null): boolean {
    if (!sessionId) return false;
    const mainSessionId = this.options.getMainSessionId();
    if (mainSessionId && sessionId === mainSessionId) {
      if (
        this.callbackTurnActive &&
        this.orchestratedInCallbackTurn &&
        this.hasActiveRunningWorkers()
      ) {
        this.callbackTurnActive = false;
        this.orchestratedInCallbackTurn = false;
        return true;
      }
      this.callbackTurnActive = false;
      this.orchestratedInCallbackTurn = false;
      return false;
    }

    const task = this.options.taskStore.findBySessionId(sessionId);
    if (!task) return false;

    const mode = this.options.getSettings().workerNotifyMode;
    if (mode === "silent") return true;
    if (mode === "all-turns") return false;
    // alerts-only：仅高优状态通知，中间轮次静默
    return !isHighPriorityStatus(task);
  }

  private hasActiveRunningWorkers(): boolean {
    return this.options.taskStore
      .list()
      .some((t) => t.status === "running");
  }

  async createWorker(params: CreateWorkerParams): Promise<{
    ok: boolean;
    task?: ManagedWorkerTask;
    error?: string;
  }> {
    const titleInput = params.title.trim();
    const goal = params.goal.trim();
    const prompt = params.prompt.trim();
    if (!titleInput || !prompt) {
      return { ok: false, error: "title 与 prompt 不能为空" };
    }

    let resolvedDir: ReturnType<typeof resolveWorkerDirectory>;
    try {
      resolvedDir = resolveWorkerDirectory({
        dataDir: this.options.dataDir,
        groupKind: params.groupKind,
        repoPath: params.repoPath,
        groupSlug: params.groupSlug,
        groupLabel: params.groupLabel,
        title: titleInput,
      });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }

    if (resolvedDir.groupKind === "general" || resolvedDir.groupKind === "task-group") {
      mkdirSync(resolvedDir.cwd, { recursive: true });
    }

    let worktreePath: string | undefined;
    let effectiveCwd = resolvedDir.cwd;

    const baseVal = await this.options.client.validateCwd(resolvedDir.cwd);
    if (!baseVal.ok || !baseVal.data) {
      return { ok: false, error: baseVal.error ?? `校验目录失败：${resolvedDir.cwd}` };
    }

    if (
      (resolvedDir.groupKind === "general" || resolvedDir.groupKind === "task-group") &&
      resolvedDir.groupLabel &&
      baseVal.data.projectKey
    ) {
      await this.options.client.renameProject(baseVal.data.projectKey, resolvedDir.groupLabel);
    }

    if (resolvedDir.groupKind === "repo" && params.worktreeBranch?.trim()) {
      const wtRes = await this.options.client.createWorktree(
        resolvedDir.cwd,
        params.worktreeBranch.trim(),
      );
      if (!wtRes.ok || !wtRes.data?.path) {
        return {
          ok: false,
          error: wtRes.error ?? `创建 Git worktree 失败：${params.worktreeBranch}`,
        };
      }
      worktreePath = wtRes.data.path;
      effectiveCwd = worktreePath;
      const wtVal = await this.options.client.validateCwd(effectiveCwd);
      if (!wtVal.ok) {
        return { ok: false, error: wtVal.error ?? `校验 worktree 目录失败：${effectiveCwd}` };
      }
    }

    const createRes = await this.options.client.createAndPromptSession({
      cwd: effectiveCwd,
      message: prompt,
      ...(params.model ? { provider: params.model.provider, modelId: params.model.modelId } : {}),
      ...(params.model?.thinkingLevel ? { thinkingLevel: params.model.thinkingLevel } : {}),
    });
    if (!createRes.ok || !createRes.data?.sessionId) {
      return { ok: false, error: createRes.error ?? "创建 Worker 会话失败" };
    }

    const sessionId = createRes.data.sessionId;
    const displayTitle =
      resolvedDir.groupKind === "repo" && !titleInput.startsWith("[助手]")
        ? `[助手] ${titleInput}`
        : titleInput;
    await this.options.client.renameSession(sessionId, displayTitle);

    // 读取基线 leafId 及服务端展开写盘后的首轮 user 指纹（best-effort）
    let lastKnownLeafId: string | null = null;
    let initialPromptHashes = [hashPromptText(prompt)];
    const detail = await this.options.client.getSessionDetail(sessionId, {
      tail: 20,
      tree: "summary",
      deferThinking: true,
      deferMedia: true,
    });
    if (detail.ok && detail.data) {
      if (detail.data.leafId) {
        lastKnownLeafId = detail.data.leafId;
      }
      for (const msg of detail.data.messages) {
        if (msg.role === "user" && msg.text.trim()) {
          initialPromptHashes = appendPromptHash(initialPromptHashes, msg.text);
        }
      }
    }

    const now = Date.now();
    const maxAutoTurns =
      typeof params.maxAutoTurns === "number" && Number.isFinite(params.maxAutoTurns)
        ? Math.max(1, Math.min(20, Math.trunc(params.maxAutoTurns)))
        : this.options.getSettings().maxAutoTurns;

    const task: ManagedWorkerTask = {
      id: `task-${randomUUID().slice(0, 8)}`,
      title: displayTitle,
      goal: goal || titleInput,
      sessionId,
      cwd: effectiveCwd,
      groupKind: resolvedDir.groupKind,
      groupRoot: resolvedDir.groupRoot,
      ...(resolvedDir.groupLabel ? { groupLabel: resolvedDir.groupLabel } : {}),
      ...(worktreePath ? { worktreePath } : {}),
      status: "running",
      autoTurns: 0,
      maxAutoTurns,
      lastKnownLeafId,
      assistantPromptHashes: initialPromptHashes,
      ...(params.ephemeral === true ? { ephemeral: true } : {}),
      adoptedFromManual: false,
      createdAt: now,
      updatedAt: now,
    };

    this.options.taskStore.upsert(task);
    this.noteOrchestrationCall();
    this.start();
    this.options.onLog?.(
      `[assistant] 已派发 Worker ${task.id} (${sessionId}) group=${task.groupKind}`,
    );
    return { ok: true, task };
  }

  async sendToWorker(params: SendWorkerParams): Promise<{
    ok: boolean;
    task?: ManagedWorkerTask;
    takeover?: boolean;
    maxTurnsReached?: boolean;
    error?: string;
  }> {
    const task = this.options.taskStore.get(params.taskId);
    if (!task) {
      return { ok: false, error: `找不到托管任务：${params.taskId}` };
    }

    const mode = params.mode ?? "prompt";
    if (mode === "abort") {
      const abortRes = await this.options.client.abortSession(task.sessionId);
      if (!abortRes.ok) {
        return { ok: false, task, error: abortRes.error ?? "中止 Worker 失败" };
      }
      const updated =
        this.options.taskStore.update(task.id, { status: "cancelled" }) ?? task;
      return { ok: true, task: updated };
    }

    const message = params.message?.trim() ?? "";
    if (!message) {
      return { ok: false, task, error: "message 不能为空" };
    }

    if (params.resumeFromTakeover) {
      const baseline = await this.snapshotSessionBaseline(task.sessionId, task.assistantPromptHashes);
      task.lastKnownLeafId = baseline.leafId;
      task.assistantPromptHashes = baseline.promptHashes;
      task.autoTurns = 0;
    } else {
      if (task.status === "human_takeover") {
        return {
          ok: false,
          task,
          takeover: true,
          error: "该 Worker 当前处于人工接管状态（human_takeover），请确认后传 resumeFromTakeover=true 再恢复托管",
        };
      }
      const takeoverDetected = await this.detectHumanTakeover(task);
      if (takeoverDetected) {
        const updated =
          this.options.taskStore.update(task.id, {
            status: "human_takeover",
            lastNotifiedState: "human_takeover",
          }) ?? task;
        this.emitAlert({
          title: `助手任务已由人工接管：${updated.title}`,
          body: "检测到你在 Worker 会话中直接插话，助手已停止自动续推。",
          tag: `pi-session-complete:${updated.sessionId}`,
          targetPath: `/?session=${encodeURIComponent(updated.sessionId)}`,
          sessionId: updated.sessionId,
          taskId: updated.id,
          reason: "human_takeover",
        });
        return {
          ok: false,
          task: updated,
          takeover: true,
          error: "检测到用户在 Worker 会话中直接输入，已自动切换为 human_takeover 并停止续推",
        };
      }
      if (task.autoTurns >= task.maxAutoTurns) {
        const updated =
          this.options.taskStore.update(task.id, {
            status: "review_pending",
            lastNotifiedState: "max_turns_reached",
          }) ?? task;
        this.emitAlert({
          title: `助手任务已达续推上限：${updated.title}`,
          body: `已连续自动续推 ${updated.autoTurns}/${updated.maxAutoTurns} 轮，等待你决定下一步。`,
          tag: `pi-session-complete:${updated.sessionId}`,
          targetPath: `/?session=${encodeURIComponent(updated.sessionId)}`,
          sessionId: updated.sessionId,
          taskId: updated.id,
          reason: "max_turns_reached",
        });
        return {
          ok: false,
          task: updated,
          maxTurnsReached: true,
          error: `已达到连续自动续推上限（${updated.autoTurns}/${updated.maxAutoTurns}）`,
        };
      }
    }

    let nextHashes = appendPromptHash(task.assistantPromptHashes, message);
    const streamingBehavior = mode === "steer" ? "steer" : "followUp";
    const res = await this.options.client.promptSession(
      task.sessionId,
      message,
      streamingBehavior,
    );
    if (!res.ok) {
      return { ok: false, task, error: res.error ?? "向 Worker 发送消息失败" };
    }

    // 若消息含 #session: 引用或 / 命令，上游可能展开后写盘：best-effort 补录展开后的落盘指纹
    if (message.includes("#session:") || message.trimStart().startsWith("/")) {
      const postDetail = await this.options.client.getSessionDetail(task.sessionId, {
        tail: 5,
        tree: "summary",
        deferThinking: true,
        deferMedia: true,
      });
      if (postDetail.ok && postDetail.data) {
        for (const msg of postDetail.data.messages) {
          if (msg.role === "user" && msg.text.trim()) {
            nextHashes = appendPromptHash(nextHashes, msg.text);
          }
        }
      }
    }

    const updated =
      this.options.taskStore.update(task.id, {
        status: "running",
        autoTurns: task.autoTurns + 1,
        lastKnownLeafId: task.lastKnownLeafId,
        assistantPromptHashes: nextHashes,
        lastNotifiedState: undefined,
      }) ?? task;
    this.noteOrchestrationCall();
    this.start();
    return { ok: true, task: updated };
  }

  async completeWorker(params: CompleteWorkerParams): Promise<{
    ok: boolean;
    task?: ManagedWorkerTask;
    archived?: boolean;
    aborted?: boolean;
    error?: string;
  }> {
    const taskId = params.taskId.trim();
    if (!taskId) return { ok: false, error: "taskId 不能为空" };
    const task = this.options.taskStore.get(taskId);
    if (!task) return { ok: false, error: `找不到托管任务：${taskId}` };

    let aborted = false;
    if (task.status === "running" || task.status === "waiting_input") {
      const abortRes = await this.options.client.abortSession(task.sessionId).catch(() => null);
      aborted = Boolean(abortRes?.ok);
    }

    const shouldArchive = params.archive !== false;
    let archived = false;
    if (shouldArchive) {
      const uiRes = await this.options.client.setSessionsUiState([task.sessionId], {
        archived: true,
      });
      if (!uiRes.ok) {
        return { ok: false, task, error: uiRes.error ?? "归档 Worker 会话失败" };
      }
      archived = true;
    }

    const cleanSummary = params.summary?.trim();
    const updated =
      this.options.taskStore.update(task.id, {
        status: "completed",
        ...(cleanSummary ? { lastSummary: truncateSummary(cleanSummary) } : {}),
      }) ?? task;
    this.markTaskReviewed(task.id);
    return { ok: true, task: updated, archived, ...(aborted ? { aborted: true } : {}) };
  }

  async adoptWorker(params: AdoptWorkerParams): Promise<{
    ok: boolean;
    task?: ManagedWorkerTask;
    error?: string;
  }> {
    const sessionId = params.sessionId.trim();
    if (!sessionId) return { ok: false, error: "sessionId 不能为空" };

    const existing = this.options.taskStore.findBySessionId(sessionId);
    if (existing) {
      return { ok: true, task: existing };
    }

    const detailRes = await this.options.client.getSessionDetail(sessionId, {
      tail: 50,
      tree: "summary",
      deferThinking: true,
      deferMedia: true,
    });
    if (!detailRes.ok || !detailRes.data) {
      return { ok: false, error: detailRes.error ?? `找不到会话 ${sessionId}` };
    }

    const detail = detailRes.data;
    const info = detail.info ?? {};
    const cwd =
      typeof info.cwd === "string" && info.cwd.trim() ? info.cwd.trim() : this.options.dataDir;
    const groupRoot =
      typeof info.projectRoot === "string" && info.projectRoot.trim()
        ? info.projectRoot.trim()
        : cwd;
    const rawName = typeof info.name === "string" && info.name.trim() ? info.name.trim() : "";
    const title = params.title?.trim() || rawName || `接管会话 ${sessionId.slice(0, 8)}`;

    // 收编前已存在的所有 user 消息一律纳入基线指纹，防止历史消息误判为 human_takeover
    let baselineHashes: string[] = [];
    for (const msg of detail.messages) {
      if (msg.role === "user" && msg.text.trim()) {
        baselineHashes = appendPromptHash(baselineHashes, msg.text);
      }
    }

    let initialStatus: ManagedWorkerStatus = "review_pending";
    const runningRes = await this.options.client.getRunningSnapshot();
    if (runningRes.ok && runningRes.data) {
      if (runningRes.data.awaitingInputSessionIds.includes(sessionId)) {
        initialStatus = "waiting_input";
      } else if (
        runningRes.data.runningSessionIds.includes(sessionId) ||
        runningRes.data.subagentsActiveSessionIds.includes(sessionId)
      ) {
        initialStatus = "running";
      }
    }

    const now = Date.now();
    const maxAutoTurns =
      typeof params.maxAutoTurns === "number" && Number.isFinite(params.maxAutoTurns)
        ? Math.max(1, Math.min(20, Math.trunc(params.maxAutoTurns)))
        : this.options.getSettings().maxAutoTurns;

    const inferredGroupKind: WorkerGroupKind = isPathInsideDir(
      cwd,
      assistantTasksGeneralDir(this.options.dataDir),
      { followSymlinks: "none" },
    )
      ? "general"
      : isPathInsideDir(cwd, assistantTasksRootDir(this.options.dataDir), { followSymlinks: "none" })
        ? "task-group"
        : "repo";

    const task: ManagedWorkerTask = {
      id: `task-${randomUUID().slice(0, 8)}`,
      title,
      goal: params.goal.trim() || title,
      sessionId,
      cwd,
      groupKind: inferredGroupKind,
      groupRoot,
      status: initialStatus,
      autoTurns: 0,
      maxAutoTurns,
      lastKnownLeafId: detail.leafId,
      assistantPromptHashes: baselineHashes,
      adoptedFromManual: true,
      createdAt: now,
      updatedAt: now,
    };

    this.options.taskStore.upsert(task);
    if (initialStatus === "running" || initialStatus === "waiting_input") {
      this.start();
    }
    this.options.onLog?.(`[assistant] 已收编手动会话 ${sessionId} 为托管任务 ${task.id}`);
    return { ok: true, task };
  }

  async archiveWorkerGroup(
    params: ArchiveWorkerGroupParams,
  ): Promise<ArchiveWorkerGroupResult> {
    let targets: ManagedWorkerTask[] = [];
    if (Array.isArray(params.taskIds) && params.taskIds.length > 0) {
      const idSet = new Set(params.taskIds);
      targets = this.options.taskStore.list().filter((t) => idSet.has(t.id));
    } else if (params.groupRoot?.trim()) {
      targets = this.options.taskStore.listByGroupRoot(params.groupRoot.trim());
    } else {
      return {
        ok: false,
        archivedTaskIds: [],
        archivedSessionIds: [],
        cleanedWorktrees: [],
        dirtyWorktrees: [],
        error: "必须提供 groupRoot 或 taskIds",
      };
    }

    if (targets.length === 0) {
      return {
        ok: true,
        archivedTaskIds: [],
        archivedSessionIds: [],
        cleanedWorktrees: [],
        dirtyWorktrees: [],
      };
    }

    const sessionIds = targets.map((t) => t.sessionId);
    const uiRes = await this.options.client.setSessionsUiState(sessionIds, { archived: true });
    if (!uiRes.ok) {
      return {
        ok: false,
        archivedTaskIds: [],
        archivedSessionIds: [],
        cleanedWorktrees: [],
        dirtyWorktrees: [],
        error: uiRes.error ?? "归档会话失败",
      };
    }

    const archivedTaskIds: string[] = [];
    for (const task of targets) {
      archivedTaskIds.push(task.id);
      if (!isTerminalWorkerStatus(task.status)) {
        this.options.taskStore.update(task.id, { status: "completed" });
      }
    }

    const cleanedWorktrees: string[] = [];
    const dirtyWorktrees: Array<{ path: string; error: string }> = [];
    if (params.cleanupWorktrees) {
      const seen = new Set<string>();
      for (const task of targets) {
        if (!task.worktreePath) continue;
        const key = normalizeDirKey(task.worktreePath);
        if (seen.has(key)) continue;
        seen.add(key);

        const delRes = await this.options.client.deleteWorktree(
          task.groupRoot,
          task.worktreePath,
          false,
        );
        if (delRes.ok) {
          cleanedWorktrees.push(task.worktreePath);
        } else if (delRes.status === 409 || delRes.data?.dirty) {
          dirtyWorktrees.push({
            path: task.worktreePath,
            error: delRes.error ?? "工作区存在未提交改动，已安全保留",
          });
        } else {
          this.options.onLog?.(
            `[assistant] 清理 worktree 失败 ${task.worktreePath}：${delRes.error ?? delRes.status}`,
          );
        }
      }
    }

    return {
      ok: true,
      archivedTaskIds,
      archivedSessionIds: sessionIds,
      cleanedWorktrees,
      dirtyWorktrees,
    };
  }

  private isStaleTaskSnapshot(
    latest: ManagedWorkerTask | null,
    snapshot: ManagedWorkerTask,
  ): boolean {
    if (!latest || isTerminalWorkerStatus(latest.status)) return true;
    return latest.updatedAt !== snapshot.updatedAt || latest.autoTurns !== snapshot.autoTurns;
  }

  /**
   * 基于 leafId + assistantPromptHashes 识别人工接管：
   *  - 若 leafId 未变 → 无新消息 → false；
   *  - 若 lastKnownLeafId 仍在尾部条目内，仅检查其后的 user 条目；
   *  - 若因 auto-compaction 或超过 20 条而不在尾部，检查尾部全部 user 条目；
   *  - 只要出现不在 assistantPromptHashes 中的 user 条目 → true。
   */
  async detectHumanTakeover(task: ManagedWorkerTask): Promise<boolean> {
    const res = await this.options.client.getSessionDetail(task.sessionId, {
      tail: 20,
      tree: "summary",
      deferThinking: true,
      deferMedia: true,
    });
    if (!res.ok || !res.data) return false;

    const detail = res.data;
    if (detail.leafId && task.lastKnownLeafId && detail.leafId === task.lastKnownLeafId) {
      return false;
    }

    let messagesToCheck = detail.messages;
    if (task.lastKnownLeafId) {
      const markerIdx = detail.messages.findIndex((m) => m.id === task.lastKnownLeafId);
      if (markerIdx >= 0) {
        messagesToCheck = detail.messages.slice(markerIdx + 1);
      }
    }

    const known = new Set(task.assistantPromptHashes);
    for (const msg of messagesToCheck) {
      if (msg.role !== "user") continue;
      const trimmed = msg.text.trim();
      if (!trimmed) continue;
      const hash = hashPromptText(trimmed);
      if (!known.has(hash)) {
        return true;
      }
    }

    if (detail.leafId && detail.leafId !== task.lastKnownLeafId) {
      const latest = this.options.taskStore.get(task.id);
      if (!this.isStaleTaskSnapshot(latest, task)) {
        const updated = this.options.taskStore.update(task.id, { lastKnownLeafId: detail.leafId });
        if (updated) {
          task.lastKnownLeafId = updated.lastKnownLeafId;
          task.updatedAt = updated.updatedAt;
        }
      }
    }
    return false;
  }

  private async snapshotSessionBaseline(
    sessionId: string,
    existingHashes: string[],
  ): Promise<{ leafId: string | null; promptHashes: string[] }> {
    let hashes = [...existingHashes];
    const res = await this.options.client.getSessionDetail(sessionId, {
      tail: 50,
      tree: "summary",
      deferThinking: true,
      deferMedia: true,
    });
    if (!res.ok || !res.data) {
      return { leafId: null, promptHashes: hashes };
    }
    for (const msg of res.data.messages) {
      if (msg.role === "user" && msg.text.trim()) {
        hashes = appendPromptHash(hashes, msg.text);
      }
    }
    return { leafId: res.data.leafId, promptHashes: hashes };
  }

  private async readRunningSnapshot(minSnapshotAt = 0): Promise<{
    runningSessionIds: string[];
    awaitingInputSessionIds: string[];
    subagentsActiveSessionIds: string[];
  } | null> {
    const shared = this.options.getSharedRunningSnapshot?.();
    if (
      shared &&
      shared.ready &&
      shared.ok &&
      shared.at >= minSnapshotAt &&
      Date.now() - shared.at <= this.sharedSnapshotMaxAgeMs
    ) {
      return {
        runningSessionIds: shared.runningSessionIds,
        awaitingInputSessionIds: shared.awaitingInputSessionIds,
        subagentsActiveSessionIds: shared.subagentsActiveSessionIds ?? [],
      };
    }
    const res = await this.options.client.getRunningSnapshot();
    if (!res.ok || !res.data) {
      if (res.circuitOpen) {
        this.stop();
      }
      return null;
    }
    const d: RunningSnapshotResponse = res.data;
    return {
      runningSessionIds: d.runningSessionIds,
      awaitingInputSessionIds: d.awaitingInputSessionIds,
      subagentsActiveSessionIds: d.subagentsActiveSessionIds,
    };
  }

  async pollOnce(): Promise<void> {
    if (this.disposed || this.polling) return;
    if (this.options.client.isAuthCircuitOpen()) {
      this.stop();
      return;
    }

    const tracked = this.options.taskStore
      .list()
      .filter((t) => t.status === "running" || t.status === "waiting_input");
    if (tracked.length === 0) return;

    this.polling = true;
    try {
      const latestTaskUpdateAt = Math.max(0, ...tracked.map((t) => t.updatedAt));
      const snap = await this.readRunningSnapshot(latestTaskUpdateAt);
      if (!snap) return;

      const runningSet = new Set([...snap.runningSessionIds, ...snap.subagentsActiveSessionIds]);
      const awaitingSet = new Set(snap.awaitingInputSessionIds);

      for (const task of tracked) {
        const isRunning = runningSet.has(task.sessionId);
        const isAwaiting = awaitingSet.has(task.sessionId);

        if (isAwaiting) {
          if (task.status !== "waiting_input") {
            const updated =
              this.options.taskStore.update(task.id, {
                status: "waiting_input",
                lastNotifiedState: "waiting_input",
              }) ?? task;
            this.enqueueCallback({
              taskId: updated.id,
              title: updated.title,
              sessionId: updated.sessionId,
              kind: "waiting_input",
              autoTurns: updated.autoTurns,
              maxAutoTurns: updated.maxAutoTurns,
            });
            this.emitAlert({
              title: `助手任务等待确认：${updated.title}`,
              body: "Worker 会话正在等待输入或审批确认，点击查看。",
              tag: `pi-session-complete:${updated.sessionId}`,
              targetPath: `/?session=${encodeURIComponent(updated.sessionId)}`,
              sessionId: updated.sessionId,
              taskId: updated.id,
              reason: "waiting_input",
            });
          }
          continue;
        }

        if (isRunning) {
          if (task.status === "waiting_input") {
            this.options.taskStore.update(task.id, { status: "running" });
          }
          continue;
        }

        // running/waiting_input → idle：先向 /api/agent/[id] 二次确认真实忙闲，避免启动延迟/工具间隙误判
        const liveAgent = await this.options.client.getAgent(task.sessionId, {
          systemPrompt: false,
        });
        if (liveAgent.circuitOpen) {
          this.stop();
          return;
        }
        if (
          liveAgent.ok &&
          liveAgent.data?.running &&
          isBusyAgentState(liveAgent.data.state)
        ) {
          continue;
        }

        const takeover = await this.detectHumanTakeover(task);
        const latestBeforeWrite = this.options.taskStore.get(task.id);
        if (this.isStaleTaskSnapshot(latestBeforeWrite, task)) {
          continue;
        }
        if (takeover) {
          const updated =
            this.options.taskStore.update(task.id, {
              status: "human_takeover",
              lastNotifiedState: "human_takeover",
            }) ?? task;
          this.enqueueCallback({
            taskId: updated.id,
            title: updated.title,
            sessionId: updated.sessionId,
            kind: "human_takeover",
            autoTurns: updated.autoTurns,
            maxAutoTurns: updated.maxAutoTurns,
          });
          this.emitAlert({
            title: `助手任务已由人工接管：${updated.title}`,
            body: "检测到你在 Worker 会话中直接插话，已停止自动续推。",
            tag: `pi-session-complete:${updated.sessionId}`,
            targetPath: `/?session=${encodeURIComponent(updated.sessionId)}`,
            sessionId: updated.sessionId,
            taskId: updated.id,
            reason: "human_takeover",
          });
          continue;
        }

        const textRes = await this.options.client.getLastAssistantText(task.sessionId);
        if (textRes.circuitOpen) {
          this.stop();
          return;
        }
        const latestAfterText = this.options.taskStore.get(task.id);
        if (this.isStaleTaskSnapshot(latestAfterText, task)) {
          continue;
        }
        const summary = textRes.ok && textRes.data ? truncateSummary(textRes.data) : undefined;

        if (task.ephemeral) {
          const archRes = await this.options.client
            .setSessionsUiState([task.sessionId], { archived: true })
            .catch(() => null);
          if (archRes && !archRes.ok) {
            this.options.onLog?.(
              `[assistant] 自动归档一次性 Worker 会话失败 ${task.sessionId}：${archRes.error ?? archRes.status}`,
            );
          }
          const latestAfterArchive = this.options.taskStore.get(task.id);
          if (this.isStaleTaskSnapshot(latestAfterArchive, task)) {
            continue;
          }
          const updated =
            this.options.taskStore.update(task.id, {
              status: "completed",
              ...(summary !== undefined ? { lastSummary: summary } : {}),
              lastKnownLeafId: task.lastKnownLeafId,
            }) ?? task;
          this.enqueueCallback({
            taskId: updated.id,
            title: updated.title,
            sessionId: updated.sessionId,
            kind: "turn_completed",
            autoTurns: updated.autoTurns,
            maxAutoTurns: updated.maxAutoTurns,
            summary,
            note: "一次性任务（ephemeral）已完成并自动归档会话",
          });
          if (this.options.getSettings().workerNotifyMode === "all-turns") {
            this.emitAlert({
              title: `一次性 Worker 已完成：${updated.title}`,
              body: summary ? summary.slice(0, 120) : "任务已完成并自动归档。",
              tag: `pi-session-complete:${updated.sessionId}`,
              targetPath: `/?session=${encodeURIComponent(updated.sessionId)}`,
              sessionId: updated.sessionId,
              taskId: updated.id,
              reason: "turn_completed",
            });
          }
          continue;
        }

        const hitLimit = task.autoTurns >= task.maxAutoTurns;

        const updated =
          this.options.taskStore.update(task.id, {
            status: "review_pending",
            ...(summary !== undefined ? { lastSummary: summary } : {}),
            ...(hitLimit ? { lastNotifiedState: "max_turns_reached" } : {}),
            lastKnownLeafId: task.lastKnownLeafId,
          }) ?? task;

        this.enqueueCallback({
          taskId: updated.id,
          title: updated.title,
          sessionId: updated.sessionId,
          kind: hitLimit ? "max_turns_reached" : "turn_completed",
          autoTurns: updated.autoTurns,
          maxAutoTurns: updated.maxAutoTurns,
          summary,
        });

        // 干净回合结束时不抢先弹 max_turns_reached 通知：
        // 任务可能已顺利完成，等助手汇总后统一通知 1 次；
        // 只有助手尝试超过上限继续 worker_send 时才弹高优告警。
        const notifyMode = this.options.getSettings().workerNotifyMode;
        if (notifyMode === "all-turns") {
          this.emitAlert({
            title: `Worker 本轮完成：${updated.title}`,
            body: summary ? summary.slice(0, 120) : "本轮执行结束。",
            tag: `pi-session-complete:${updated.sessionId}`,
            targetPath: `/?session=${encodeURIComponent(updated.sessionId)}`,
            sessionId: updated.sessionId,
            taskId: updated.id,
            reason: "turn_completed",
          });
        }
      }
    } catch (error) {
      this.options.onLog?.(
        `[assistant] WorkerMonitor 轮询异常：${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.polling = false;
    }
  }

  private emitAlert(event: WorkerAlertNotification): void {
    const mode = this.options.getSettings().workerNotifyMode;
    if (mode === "silent") return;
    if (mode === "alerts-only" && event.reason === "turn_completed") return;
    this.options.onNotifyHighPriority?.(event);
  }

  private scheduleBatchFlush(delayMs = this.microBatchMs): void {
    if (this.batchTimer !== null || this.disposed || this.pendingCallbacks.length === 0) return;
    this.batchTimer = setTimeout(() => {
      this.batchTimer = null;
      void this.flushPendingCallbacks();
    }, delayMs);
    this.batchTimer.unref?.();
  }

  private enqueueCallback(event: WorkerCallbackEvent): void {
    this.pendingCallbacks.push(event);
    this.scheduleBatchFlush(this.microBatchMs);
  }

  async flushPendingCallbacks(): Promise<boolean> {
    if (this.disposed || this.flushing || this.pendingCallbacks.length === 0) return false;
    const mainSessionId = this.options.getMainSessionId();
    if (!mainSessionId) {
      this.pendingCallbacks = [];
      this.callbackRetryCount = 0;
      return false;
    }

    this.flushing = true;
    this.reviewedDuringFlush.clear();
    let retryDelayMs: number | null = null;
    const batch = this.pendingCallbacks.splice(0);
    try {
      const message = formatCallbackMessage(batch, (id) => this.options.client.sessionUrl(id));
      this.callbackTurnActive = true;
      this.orchestratedInCallbackTurn = false;
      let deliveredHidden = false;
      if (this.options.deliverHiddenCallback) {
        try {
          deliveredHidden = Boolean(
            await this.options.deliverHiddenCallback(mainSessionId, message),
          );
        } catch (error) {
          this.options.onLog?.(
            `[assistant] 无气泡回调投递异常，回退 promptSession：${error instanceof Error ? error.message : String(error)}`,
          );
          deliveredHidden = false;
        }
      }
      if (deliveredHidden) {
        this.callbackRetryCount = 0;
        this.options.onRefreshMainTab?.(mainSessionId);
        return true;
      }
      const res = await this.options.client.promptSession(mainSessionId, message, "followUp");
      if (!res.ok) {
        this.callbackTurnActive = false;
        this.options.onLog?.(
          `[assistant] 回调投递主会话失败：${res.error ?? res.status}`,
        );
        if (res.circuitOpen) {
          this.stop();
          return false;
        }
        const remaining = batch.filter((ev) => !this.reviewedDuringFlush.has(ev.taskId));
        if (res.status !== 404 && remaining.length > 0 && this.callbackRetryCount < MAX_CALLBACK_RETRIES) {
          this.callbackRetryCount += 1;
          this.pendingCallbacks.unshift(...remaining);
          retryDelayMs = this.microBatchMs * this.callbackRetryCount;
        } else {
          this.callbackRetryCount = 0;
        }
        return false;
      }
      this.callbackRetryCount = 0;
      this.options.onRefreshMainTab?.(mainSessionId);
      return true;
    } finally {
      this.reviewedDuringFlush.clear();
      this.flushing = false;
      if (
        !this.disposed &&
        this.pendingCallbacks.length > 0 &&
        !this.options.client.isAuthCircuitOpen()
      ) {
        this.scheduleBatchFlush(retryDelayMs ?? this.microBatchMs);
      }
    }
  }

  /**
   * 重启对账：绝不盲目自动重跑有副作用的命令。
   *  - 外部复用实例仍在运行 → 保持 running 继续盯梢；
   *  - 停下且末尾为非空 assistant 消息 → review_pending；
   *  - 否则标记为 interrupted，并在主对话汇总提醒一次。
   */
  async reconcileOnBoot(): Promise<BootReconcileResult> {
    const result: BootReconcileResult = {
      checked: 0,
      stillRunning: [],
      completed: [],
      interrupted: [],
      waitingInput: [],
    };
    const candidates = this.options.taskStore
      .list()
      .filter((t) => t.status === "running" || t.status === "waiting_input");
    result.checked = candidates.length;

    if (candidates.length === 0) {
      this.options.stateStore?.patch({ bootReconciledAt: Date.now() });
      return result;
    }

    const snap = await this.readRunningSnapshot();
    if (!snap) return result;

    const runningSet = new Set([...snap.runningSessionIds, ...snap.subagentsActiveSessionIds]);
    const awaitingSet = new Set(snap.awaitingInputSessionIds);
    const notices: string[] = [];

    for (const task of candidates) {
      if (runningSet.has(task.sessionId)) {
        result.stillRunning.push(task.id);
        this.options.taskStore.update(task.id, { status: "running" });
        continue;
      }
      if (awaitingSet.has(task.sessionId)) {
        result.waitingInput.push(task.id);
        this.options.taskStore.update(task.id, { status: "waiting_input" });
        continue;
      }

      const detailRes = await this.options.client.getSessionDetail(task.sessionId, {
        tail: 10,
        tree: "summary",
        deferThinking: true,
        deferMedia: true,
      });
      const lastMsg = detailRes.ok && detailRes.data?.messages.length
        ? detailRes.data.messages[detailRes.data.messages.length - 1]
        : null;
      const textRes = await this.options.client.getLastAssistantText(task.sessionId);
      const lastText = textRes.ok && textRes.data ? textRes.data.trim() : "";

      if (lastMsg && lastMsg.role === "assistant" && (lastMsg.text.trim() || lastText)) {
        const summary = truncateSummary(lastText || lastMsg.text);
        if (task.ephemeral) {
          await this.options.client
            .setSessionsUiState([task.sessionId], { archived: true })
            .catch(() => null);
        }
        this.options.taskStore.update(task.id, {
          status: task.ephemeral ? "completed" : "review_pending",
          lastSummary: summary,
          ...(detailRes.data?.leafId ? { lastKnownLeafId: detailRes.data.leafId } : {}),
        });
        result.completed.push(task.id);
        notices.push(
          `- [重启前已完成${task.ephemeral ? "并自动归档" : ""}] ${task.title} (taskId=${task.id})：${summary.slice(0, 160)} — ${this.options.client.sessionUrl(task.sessionId)}`,
        );
      } else {
        this.options.taskStore.update(task.id, {
          status: "interrupted",
          lastNotifiedState: "interrupted",
          ...(detailRes.data?.leafId ? { lastKnownLeafId: detailRes.data.leafId } : {}),
        });
        result.interrupted.push(task.id);
        notices.push(
          `- [中断未完成] ${task.title} (taskId=${task.id})：重启期间中断，未自动重跑 — ${this.options.client.sessionUrl(task.sessionId)}`,
        );
      }
    }

    this.options.stateStore?.patch({ bootReconciledAt: Date.now() });

    const mainSessionId = this.options.getMainSessionId();
    if (notices.length > 0 && mainSessionId) {
      const msg = [
        `${ASSISTANT_CALLBACK_MARKER} 桌面重启后任务对账结果：`,
        ...notices,
        "请向用户说明上述任务状态，勿在未经确认前自动重跑中断任务。",
      ].join("\n");
      const deliveredHidden = this.options.deliverHiddenCallback
        ? await this.options.deliverHiddenCallback(mainSessionId, msg)
        : false;
      if (!deliveredHidden) {
        await this.options.client.promptSession(mainSessionId, msg, "followUp");
      }
      this.options.onRefreshMainTab?.(mainSessionId);
    }

    if (result.stillRunning.length > 0 || result.waitingInput.length > 0) {
      this.start();
    }
    return result;
  }
}
