/**
 * WorkerMonitor（PLAN-06）：双层编排执行监控、按需同仓并发 Git Worktree、
 * Fire-and-Track 直推收件箱 vs 串行回调按 originSessionId 分桶路由、
 * 2 层活跃 Job 3s 空闲兜底与重启对账。
 *
 * 注意：本模块不 import electron，可被回归脚本使用 mock PiWebClient 直接验证。
 */

import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  isBusyAgentState,
  type PiWebClient,
  type RunningSnapshotResponse,
} from "./pi-web-client.ts";
import type {
  AssistantInboxStore,
  AssistantStateStore,
  AssistantTaskStore,
} from "./stores.ts";
import {
  ASSISTANT_CALLBACK_MARKER,
  MAX_TASK_SENDS,
  isTerminalJobStatus,
  isTerminalWorkerStatus,
  normalizeDirKey,
  normalizeExternalKey,
  resolveRealOrLexicalPath,
  type AssistantModelOverride,
  type AssistantSettings,
  type AssistantTaskJob,
  type AssistantTaskStep,
  type ManagedWorkerStatus,
  type ManagedWorkerTask,
  type TaskJobSource,
  type TaskJobStatus,
  type TaskStepStatus,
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
  taskId?: string;
  jobId?: string;
  reason:
    | "waiting_input"
    | "ready_for_review"
    | "turn_completed"
    | "failed"
    | "interrupted";
}

export interface WorkerCallbackEvent {
  taskId: string;
  jobId?: string;
  stepId?: string;
  externalKey?: string;
  title: string;
  sessionId: string;
  originSessionId: string;
  kind: "turn_completed" | "waiting_input" | "failed";
  sendCount: number;
  worktreeBranch?: string;
  summary?: string;
  note?: string;
}

export interface PlanTaskJobParams {
  jobId?: string;
  title: string;
  brief?: string;
  externalKey?: string;
  steps: Array<{
    id?: string;
    title: string;
    status?: TaskStepStatus;
    workerTaskId?: string;
    note?: string;
  }>;
  callerSessionId?: string;
  source?: TaskJobSource;
  scheduleId?: string;
}

export interface DispatchWorkerTaskParams {
  cwd: string;
  title: string;
  goal?: string;
  prompt: string;
  jobId?: string;
  stepId?: string;
  externalKey?: string;
  worktreeBranch?: string;
  awaitCallback?: boolean;
  ephemeral?: boolean;
  model?: AssistantModelOverride | null;
  callerSessionId?: string;
}

export interface SendWorkerTaskParams {
  taskId: string;
  mode?: "prompt" | "steer" | "followUp" | "abort";
  message?: string;
  callerSessionId?: string;
}

export interface AdoptWorkerTaskParams {
  sessionId: string;
  title?: string;
  goal?: string;
  jobId?: string;
  externalKey?: string;
  awaitCallback?: boolean;
  callerSessionId?: string;
}

export interface FinishJobOrTaskParams {
  jobId?: string;
  taskId?: string;
  status?: "ready_for_review" | "completed" | "failed" | "cancelled";
  summary: string;
  archiveOrchestrator?: boolean;
  callerSessionId?: string;
}

export interface AcceptJobOrTaskParams {
  itemId?: string;
  jobId?: string;
  taskId?: string;
  cleanupWorktrees?: boolean;
}

export interface AcceptJobOrTaskResult {
  ok: boolean;
  completedJobId?: string;
  completedTaskIds: string[];
  archivedSessionIds: string[];
  cleanedWorktrees: string[];
  dirtyWorktrees: Array<{ path: string; error: string }>;
  message?: string;
  error?: string;
}

export interface AbortJobOrTaskParams {
  jobId?: string;
  taskId?: string;
}

export interface AbortJobOrTaskResult {
  ok: boolean;
  cancelledJobId?: string;
  cancelledTaskIds: string[];
  abortedSessionIds: string[];
  message?: string;
  error?: string;
}

export interface BootReconcileResult {
  checked: number;
  stillRunning: string[];
  completed: string[];
  interrupted: string[];
  waitingInput: string[];
  reconciledJobs: string[];
}

export interface WorkerMonitorOptions {
  client: PiWebClient;
  taskStore: AssistantTaskStore;
  inboxStore: AssistantInboxStore;
  stateStore?: AssistantStateStore;
  dataDir: string;
  getSettings: () => AssistantSettings;
  getSharedRunningSnapshot?: () => SharedRunningSnapshotLike | null;
  hasPendingApproval?: (sessionId: string) => boolean;
  onNotifyHighPriority?: (event: WorkerAlertNotification) => void;
  onStateChanged?: () => void;
  onLog?: (message: string) => void;
  /** 通过扩展 SSE + pi.sendMessage({ display: false }, { triggerTurn: true }) 投递无气泡回调 */
  deliverHiddenCallback?: (sessionId: string, message: string) => Promise<boolean> | boolean;
  pollIntervalMs?: number;
  microBatchMs?: number;
  sharedSnapshotMaxAgeMs?: number;
  jobIdleGraceMs?: number;
}

const DEFAULT_POLL_INTERVAL_MS = 1_500;
const DEFAULT_MICRO_BATCH_MS = 1_500;
const DEFAULT_SHARED_MAX_AGE_MS = 2_000;
const DEFAULT_JOB_IDLE_GRACE_MS = 3_000;
const MAX_SUMMARY_CHARS = 1_500;
const MAX_CALLBACK_RETRIES = 3;

function truncateSummary(text: string): string {
  const cleaned = text.trim();
  if (cleaned.length <= MAX_SUMMARY_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_SUMMARY_CHARS)}…（已截断）`;
}

function buildAutoWorktreeBranch(externalKey: string | undefined, title: string): string {
  const seed = (externalKey && externalKey.trim() ? externalKey : title) || "task";
  const slug =
    seed
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 28) || "task";
  const suffix = randomBytes(2).toString("hex");
  return `worktree/${slug}-${suffix}`;
}

function formatCallbackMessage(
  events: WorkerCallbackEvent[],
  formatSessionUrl: (sessionId: string) => string,
): string {
  const lines: string[] = [
    `${ASSISTANT_CALLBACK_MARKER} 收到 ${events.length} 条托管执行会话状态更新：`,
  ];
  for (const ev of events) {
    const labelMap: Record<WorkerCallbackEvent["kind"], string> = {
      turn_completed: "本轮已完成",
      waiting_input: "等待人工确认（awaitingInput）",
      failed: "执行失败",
    };
    const meta = [
      `taskId=${ev.taskId}`,
      ...(ev.jobId ? [`jobId=${ev.jobId}`] : []),
      ...(ev.stepId ? [`stepId=${ev.stepId}`] : []),
      ...(ev.externalKey ? [`externalKey=${ev.externalKey}`] : []),
      `sessionId=${ev.sessionId}`,
      ...(ev.worktreeBranch ? [`branch=${ev.worktreeBranch}`] : []),
      `sends=${ev.sendCount}/${MAX_TASK_SENDS}`,
    ].join(", ");
    lines.push(`- [${labelMap[ev.kind]}] ${ev.title} (${meta})`);
    if (ev.note) lines.push(`  说明：${ev.note}`);
    if (ev.summary) lines.push(`  摘要：${ev.summary.replace(/\n+/g, "\n  ")}`);
    lines.push(`  链接：${formatSessionUrl(ev.sessionId)}`);
  }
  lines.push(
    "请核对执行结果：若还有后续串行阶段请通过 task_dispatch / task_send 推进并更新 task_plan；若全部阶段已完成，请调用 task_finish 提交最终摘要结项（展示给用户时保留完整 http 链接）。",
  );
  return lines.join("\n");
}

interface OrchestratorTurnState {
  callbackActive: boolean;
  orchestrated: boolean;
}

export class WorkerMonitor {
  private readonly options: WorkerMonitorOptions;
  private readonly pollIntervalMs: number;
  private readonly microBatchMs: number;
  private readonly sharedSnapshotMaxAgeMs: number;
  private readonly jobIdleGraceMs: number;

  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private readonly pendingCallbacksBySession = new Map<string, WorkerCallbackEvent[]>();
  private readonly batchTimersBySession = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly retryCountsBySession = new Map<string, number>();
  private readonly flushingSessions = new Set<string>();
  private readonly reviewedDuringFlush = new Set<string>();
  private readonly turnStateBySession = new Map<string, OrchestratorTurnState>();
  private readonly jobIdleSince = new Map<string, number>();

  /** 同步并发预占锁：首个 await 前登记，finally 释放 */
  private readonly inFlightExternalKeys = new Set<string>();
  private readonly inFlightRepoCreations = new Map<string, number>();

  private polling = false;
  private disposed = false;
  private pruningHistoryPromise: Promise<{
    removedJobs: number;
    removedTasks: number;
    removedInbox: number;
  }> | null = null;

  constructor(options: WorkerMonitorOptions) {
    this.options = options;
    this.pollIntervalMs = Math.max(20, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.microBatchMs = Math.max(10, options.microBatchMs ?? DEFAULT_MICRO_BATCH_MS);
    this.sharedSnapshotMaxAgeMs = Math.max(
      50,
      options.sharedSnapshotMaxAgeMs ?? DEFAULT_SHARED_MAX_AGE_MS,
    );
    this.jobIdleGraceMs = Math.max(30, options.jobIdleGraceMs ?? DEFAULT_JOB_IDLE_GRACE_MS);
  }

  start(): void {
    if (this.disposed || this.pollTimer !== null) return;
    if (this.options.client.isAuthCircuitOpen()) return;
    this.pollTimer = setInterval(() => {
      void this.pollOnce();
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
    for (const [sid, list] of this.pendingCallbacksBySession.entries()) {
      if (list.length > 0) this.scheduleBatchFlush(sid, this.microBatchMs);
    }
  }

  stop(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    for (const timer of this.batchTimersBySession.values()) {
      clearTimeout(timer);
    }
    this.batchTimersBySession.clear();
    this.retryCountsBySession.clear();
    this.jobIdleSince.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    this.pendingCallbacksBySession.clear();
    this.turnStateBySession.clear();
    this.inFlightExternalKeys.clear();
    this.inFlightRepoCreations.clear();
  }

  isPolling(): boolean {
    return this.pollTimer !== null;
  }

  pendingCallbackCount(originSessionId?: string): number {
    if (originSessionId) {
      return this.pendingCallbacksBySession.get(originSessionId)?.length ?? 0;
    }
    let total = 0;
    for (const list of this.pendingCallbacksBySession.values()) {
      total += list.length;
    }
    return total;
  }

  activeTaskCount(): number {
    return this.options.taskStore
      .listTasks()
      .filter((t) => t.status === "running" || t.status === "waiting_input").length;
  }

  activeRunningJobCount(): number {
    return this.options.taskStore.listJobs().filter((j) => j.status === "running").length;
  }

  /**
   * 退出确认用去重计数：仅统计 status === "running" 且名下当前没有任何活跃子 Worker
   * （running / waiting_input）的编排任务单，避免父 Job 与正在跑的子 Worker 重复相加。
   */
  activeStandaloneRunningJobCount(): number {
    const data = this.options.taskStore.load();
    const jobsWithBusyChild = new Set<string>();
    for (const task of data.tasks) {
      if (task.jobId && (task.status === "running" || task.status === "waiting_input")) {
        jobsWithBusyChild.add(task.jobId);
      }
    }
    return data.jobs.filter((j) => j.status === "running" && !jobsWithBusyChild.has(j.id)).length;
  }

  /** 若模型已在本轮主动读取了某待检视任务，移除其尚未 flush 的回调避免重复唤醒 */
  markTaskReviewed(taskId: string): void {
    if (!taskId) return;
    if (this.flushingSessions.size > 0) {
      this.reviewedDuringFlush.add(taskId);
    }
    for (const [sid, list] of this.pendingCallbacksBySession.entries()) {
      const next = list.filter((ev) => ev.taskId !== taskId);
      if (next.length === 0) {
        this.pendingCallbacksBySession.delete(sid);
        const timer = this.batchTimersBySession.get(sid);
        if (timer) {
          clearTimeout(timer);
          this.batchTimersBySession.delete(sid);
        }
      } else if (next.length !== list.length) {
        this.pendingCallbacksBySession.set(sid, next);
      }
    }
  }

  /** 跟踪任意编排会话轮次开始：真实用户输入清除回调抑制，回调消息激活中间编排跟踪 */
  onSessionTurnStarted(sessionId: string, prompt?: string): void {
    const sid = sessionId.trim();
    if (!sid) return;
    const text = typeof prompt === "string" ? prompt.trimStart() : "";
    if (text.startsWith(ASSISTANT_CALLBACK_MARKER)) {
      this.turnStateBySession.set(sid, { callbackActive: true, orchestrated: false });
      return;
    }
    this.turnStateBySession.set(sid, { callbackActive: false, orchestrated: false });
  }

  private noteOrchestrationCall(originSessionId?: string): void {
    const sid = originSessionId?.trim();
    if (!sid) return;
    const cur = this.turnStateBySession.get(sid);
    if (cur?.callbackActive) {
      cur.orchestrated = true;
    }
  }

  /**
   * 分级通知抑制策略（PLAN-06 4.5.4）：
   *  - 绑定了未终态 Job 的后台编排会话：全程抑制网页原生每轮完成通知（统一由 task_finish 或阻塞告警通知）；
   *  - 未绑 Job 的普通编排会话：仅当 callbackActive && orchestrated && 名下仍有活跃运行中 Task 时抑制；
   *  - 托管执行会话（Worker）：silent 全抑制；all-turns 全放行；alerts-only 抑制普通完成轮次，仅异常/阻塞或收件箱汇总通知。
   */
  shouldSuppressSessionNotification(sessionId: string | null): boolean {
    if (!sessionId) return false;

    if (this.options.taskStore.isOrchestratorSession(sessionId)) {
      const turnState = this.turnStateBySession.get(sessionId);
      if (turnState) {
        this.turnStateBySession.set(sessionId, { callbackActive: false, orchestrated: false });
      }
      return true;
    }

    const turnState = this.turnStateBySession.get(sessionId);
    if (turnState) {
      const hasRunning =
        this.options.taskStore.listActiveByOriginSession(sessionId, { onlyRunning: true }).length >
        0;
      const shouldSuppress = turnState.callbackActive && turnState.orchestrated && hasRunning;
      this.turnStateBySession.set(sessionId, { callbackActive: false, orchestrated: false });
      if (shouldSuppress) return true;
    }

    const task = this.options.taskStore.findBySessionId(sessionId);
    if (!task) return false;

    const mode = this.options.getSettings().workerNotifyMode;
    if (mode === "silent") return true;
    if (mode === "all-turns") return false;
    return !(
      task.status === "waiting_input" ||
      task.status === "failed" ||
      task.status === "interrupted"
    );
  }

  private checkExternalKeyConflict(
    rawExternalKey: string | undefined,
    allowedJobId?: string,
  ): {
    conflict: boolean;
    normKey: string;
    job?: AssistantTaskJob;
    task?: ManagedWorkerTask;
  } {
    const normKey = normalizeExternalKey(rawExternalKey);
    if (!normKey) return { conflict: false, normKey: "" };

    const activeHit = this.options.taskStore.findActiveByExternalKey(normKey);
    if (activeHit) {
      const sameJobOnly =
        Boolean(allowedJobId) &&
        (!activeHit.job || activeHit.job.id === allowedJobId) &&
        (!activeHit.task || activeHit.task.jobId === allowedJobId);
      if (!sameJobOnly) {
        return {
          conflict: true,
          normKey,
          ...(activeHit.job ? { job: activeHit.job } : {}),
          ...(activeHit.task ? { task: activeHit.task } : {}),
        };
      }
    }

    if (this.inFlightExternalKeys.has(normKey)) {
      const heldByAllowedJob =
        Boolean(allowedJobId) &&
        normalizeExternalKey(this.options.taskStore.getJob(allowedJobId!)?.externalKey) === normKey;
      if (!heldByAllowedJob) {
        return { conflict: true, normKey };
      }
    }

    return { conflict: false, normKey };
  }

  private async detectIsGitRepo(projectRoot: string, cwd: string): Promise<boolean> {
    const wtRes = await this.options.client.listWorktrees(projectRoot);
    if (!wtRes.ok) {
      return false;
    }
    const data = wtRes.data;
    if (Array.isArray(data)) return true;
    if (data && typeof data === "object") {
      const rec = data as Record<string, unknown>;
      if (rec.isGitRepo === false) return false;
      if (rec.isGitRepo === true || Array.isArray(rec.worktrees)) return true;
    }
    return existsSync(join(projectRoot, ".git")) || existsSync(join(cwd, ".git"));
  }

  /* --------------------- 1. 任务单规划 (task_plan) --------------------- */

  planJob(params: PlanTaskJobParams): {
    ok: boolean;
    job?: AssistantTaskJob;
    duplicate?: boolean;
    existingJob?: AssistantTaskJob;
    existingTask?: ManagedWorkerTask;
    error?: string;
  } {
    const title = params.title.trim();
    if (!title) {
      return { ok: false, error: "title 不能为空" };
    }
    const originSessionId = params.callerSessionId?.trim() || "default";
    const explicitJobId = params.jobId?.trim();
    const existing = explicitJobId
      ? this.options.taskStore.getJob(explicitJobId)
      : this.options.taskStore.findActiveJobByOrigin(originSessionId);

    if (explicitJobId && !existing) {
      return { ok: false, error: `找不到任务单：${explicitJobId}` };
    }

    const extCheck = this.checkExternalKeyConflict(params.externalKey, existing?.id);
    if (extCheck.conflict) {
      return {
        ok: false,
        duplicate: true,
        ...(extCheck.job ? { existingJob: extCheck.job } : {}),
        ...(extCheck.task ? { existingTask: extCheck.task } : {}),
        error: `外部幂等键 "${params.externalKey?.trim()}" 已存在未结项任务（${
          extCheck.job ? `jobId=${extCheck.job.id} [${extCheck.job.status}]` : ""
        }${extCheck.job && extCheck.task ? ", " : ""}${
          extCheck.task ? `taskId=${extCheck.task.id} [${extCheck.task.status}]` : ""
        }），已拒绝重复创建。`,
      };
    }

    const steps: AssistantTaskStep[] = [];
    for (let i = 0; i < (params.steps ?? []).length; i += 1) {
      const raw = params.steps[i];
      const stepTitle = raw?.title?.trim() ?? "";
      if (!stepTitle) continue;
      const status: TaskStepStatus =
        raw.status === "running" || raw.status === "done" || raw.status === "blocked"
          ? raw.status
          : "pending";
      steps.push({
        id: raw.id?.trim() || existing?.steps[i]?.id || `step-${i + 1}`,
        title: stepTitle,
        status,
        ...(raw.workerTaskId?.trim() ? { workerTaskId: raw.workerTaskId.trim() } : {}),
        ...(raw.note?.trim() ? { note: raw.note.trim() } : {}),
      });
    }

    const now = Date.now();
    const cleanExt = params.externalKey?.trim();
    const job: AssistantTaskJob = {
      id: existing?.id ?? `job-${randomUUID().slice(0, 8)}`,
      title,
      brief: params.brief?.trim() ?? existing?.brief ?? "",
      ...((cleanExt || existing?.externalKey)
        ? { externalKey: cleanExt || existing?.externalKey }
        : {}),
      source: existing?.source ?? params.source ?? "manual",
      originSessionId: existing?.originSessionId ?? originSessionId,
      ...((params.scheduleId || existing?.scheduleId)
        ? { scheduleId: params.scheduleId ?? existing?.scheduleId }
        : {}),
      status:
        existing && !isTerminalJobStatus(existing.status)
          ? existing.status
          : "running",
      steps,
      ...(existing?.finalSummary ? { finalSummary: existing.finalSummary } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: Math.max(now, (existing?.updatedAt ?? 0) + 1),
    };

    const saved = this.options.taskStore.upsertJob(job);
    this.jobIdleSince.delete(saved.id);
    this.start();
    this.options.onStateChanged?.();
    return { ok: true, job: saved };
  }

  /* --------------------- 2. 派发执行会话 (task_dispatch) --------------------- */

  async dispatchTask(params: DispatchWorkerTaskParams): Promise<{
    ok: boolean;
    task?: ManagedWorkerTask;
    duplicate?: boolean;
    repoBusy?: boolean;
    existingJob?: AssistantTaskJob;
    existingTask?: ManagedWorkerTask;
    error?: string;
  }> {
    const rawCwd = params.cwd.trim();
    const titleInput = params.title.trim();
    const prompt = params.prompt.trim();
    if (!rawCwd || !titleInput || !prompt) {
      return { ok: false, error: "cwd、title 与 prompt 不能为空" };
    }

    const originSessionId =
      params.callerSessionId?.trim() && params.callerSessionId.trim() !== "default"
        ? params.callerSessionId.trim()
        : undefined;

    let boundJob: AssistantTaskJob | null = null;
    if (params.jobId?.trim()) {
      boundJob = this.options.taskStore.getJob(params.jobId.trim());
      if (!boundJob) {
        return { ok: false, error: `找不到任务单：${params.jobId.trim()}` };
      }
    } else if (originSessionId) {
      boundJob = this.options.taskStore.findActiveJobByOrigin(originSessionId);
    }

    // 首个 await 前同步预占 externalKey，防并发竞态重复派单
    const extCheck = this.checkExternalKeyConflict(params.externalKey, boundJob?.id);
    if (extCheck.conflict) {
      return {
        ok: false,
        duplicate: true,
        ...(extCheck.job ? { existingJob: extCheck.job } : {}),
        ...(extCheck.task ? { existingTask: extCheck.task } : {}),
        error: `外部幂等键 "${params.externalKey?.trim()}" 已在执行或待验收中（${
          extCheck.task
            ? `taskId=${extCheck.task.id} [${extCheck.task.status}]`
            : extCheck.job
              ? `jobId=${extCheck.job.id} [${extCheck.job.status}]`
              : "并发创建中"
        }），已拒绝重复派发。`,
      };
    }
    const reservedExtKey = extCheck.normKey;
    if (reservedExtKey) {
      this.inFlightExternalKeys.add(reservedExtKey);
    }

    let lockedNormRoot: string | null = null;

    try {
      const baseVal = await this.options.client.validateCwd(rawCwd);
      if (!baseVal.ok || !baseVal.data) {
        return { ok: false, error: baseVal.error ?? `校验目标目录失败：${rawCwd}` };
      }
      const validatedCwd = baseVal.data.cwd || rawCwd;
      const projectRoot = baseVal.data.projectRoot || validatedCwd;
      const isGitRepo = await this.detectIsGitRepo(projectRoot, validatedCwd);

      // 二次校验 externalKey（若 boundJob 外其他请求刚刚落盘）
      const normRoot = normalizeDirKey(resolveRealOrLexicalPath(projectRoot));
      const inFlightInRepo = this.inFlightRepoCreations.get(normRoot) ?? 0;
      const runningInRepo = this.options.taskStore.listActiveByProjectRoot(projectRoot, {
        onlyRunning: true,
      });
      const hasConcurrentActive = runningInRepo.length > 0 || inFlightInRepo > 0;

      // 同步占住同项目并发创建计数器，直至会话落盘到 taskStore 后再在 finally 释放
      this.inFlightRepoCreations.set(normRoot, inFlightInRepo + 1);
      lockedNormRoot = normRoot;

      let effectiveCwd = validatedCwd;
      let worktreePath: string | undefined;
      let worktreeBranch: string | undefined;
      const explicitBranch = params.worktreeBranch?.trim();

      if (explicitBranch) {
        if (!isGitRepo) {
          return {
            ok: false,
            error: `目标目录不是 Git 仓库，无法按分支 "${explicitBranch}" 创建 Git Worktree（${projectRoot}）`,
          };
        }
        const wtRes = await this.options.client.createWorktree(projectRoot, explicitBranch);
        if (!wtRes.ok || !wtRes.data?.path) {
          return {
            ok: false,
            error: wtRes.error ?? `创建 Git Worktree 失败：${explicitBranch}`,
          };
        }
        worktreePath = wtRes.data.path;
        worktreeBranch = wtRes.data.branch || explicitBranch;
        effectiveCwd = worktreePath;
        const wtVal = await this.options.client.validateCwd(effectiveCwd);
        if (!wtVal.ok) {
          return { ok: false, error: wtVal.error ?? `校验 Worktree 目录失败：${effectiveCwd}` };
        }
      } else if (hasConcurrentActive) {
        if (!isGitRepo) {
          return {
            ok: false,
            repoBusy: true,
            error: `非 Git 目录 "${projectRoot}" 当前已有运行中任务占用，无法自动创建并发隔离 Worktree；请等待前序任务完成或使用独立目录。`,
          };
        }
        let candidateBranch = buildAutoWorktreeBranch(params.externalKey, titleInput);
        let wtRes = await this.options.client.createWorktree(projectRoot, candidateBranch);
        if (!wtRes.ok && wtRes.status === 409) {
          candidateBranch = buildAutoWorktreeBranch(params.externalKey, titleInput);
          wtRes = await this.options.client.createWorktree(projectRoot, candidateBranch);
        }
        if (!wtRes.ok || !wtRes.data?.path) {
          const detail = wtRes.error ? `：${wtRes.error}` : "";
          return {
            ok: false,
            error: `同仓库并发自动创建 Git Worktree 失败（${projectRoot}）${detail}，已拒绝派发以防并发互踩`,
          };
        }
        worktreePath = wtRes.data.path;
        worktreeBranch = wtRes.data.branch || candidateBranch;
        effectiveCwd = worktreePath;
        const wtVal = await this.options.client.validateCwd(effectiveCwd);
        if (!wtVal.ok) {
          return { ok: false, error: wtVal.error ?? `校验 Worktree 目录失败：${effectiveCwd}` };
        }
      }

      const createRes = await this.options.client.createAndPromptSession({
        cwd: effectiveCwd,
        message: prompt,
        ...(params.model
          ? { provider: params.model.provider, modelId: params.model.modelId }
          : {}),
        ...(params.model?.thinkingLevel ? { thinkingLevel: params.model.thinkingLevel } : {}),
      });
      if (!createRes.ok || !createRes.data?.sessionId) {
        return { ok: false, error: createRes.error ?? "创建目标执行会话失败" };
      }

      const sessionId = createRes.data.sessionId;
      const cleanExt = params.externalKey?.trim() || boundJob?.externalKey;
      const displayTitle = titleInput.startsWith("[任务")
        ? titleInput
        : cleanExt
          ? `[任务·${cleanExt}] ${titleInput}`
          : `[任务] ${titleInput}`;
      await this.options.client.renameSession(sessionId, displayTitle);

      const now = Date.now();
      const task: ManagedWorkerTask = {
        id: `task-${randomUUID().slice(0, 8)}`,
        title: titleInput,
        goal: params.goal?.trim() || titleInput,
        sessionId,
        cwd: effectiveCwd,
        projectRoot,
        isGitRepo,
        ...(worktreePath ? { worktreePath } : {}),
        ...(worktreeBranch ? { worktreeBranch } : {}),
        ...(boundJob ? { jobId: boundJob.id } : {}),
        ...(params.stepId?.trim() ? { stepId: params.stepId.trim() } : {}),
        ...(cleanExt ? { externalKey: cleanExt } : {}),
        ...(originSessionId ? { originSessionId } : {}),
        awaitCallback: params.awaitCallback === true,
        ...(params.ephemeral === true ? { ephemeral: true } : {}),
        sendCount: 0,
        status: "running",
        adoptedFromManual: false,
        createdAt: now,
        updatedAt: now,
      };

      const savedTask = this.options.taskStore.upsertTask(task);

      if (boundJob) {
        const latestJob = this.options.taskStore.getJob(boundJob.id);
        if (latestJob) {
          const nextSteps = latestJob.steps.map((step) =>
            params.stepId && step.id === params.stepId.trim()
              ? { ...step, status: "running" as const, workerTaskId: savedTask.id }
              : step,
          );
          this.options.taskStore.updateJob(latestJob.id, {
            status: "running",
            steps: nextSteps,
          });
          this.jobIdleSince.delete(latestJob.id);
        }
      }

      this.noteOrchestrationCall(originSessionId);
      this.start();
      this.options.onStateChanged?.();
      this.options.onLog?.(
        `[assistant] 已派发执行任务 ${savedTask.id} (${sessionId}) cwd=${effectiveCwd}${
          worktreeBranch ? ` wt=${worktreeBranch}` : ""
        } awaitCallback=${savedTask.awaitCallback}`,
      );
      return { ok: true, task: savedTask };
    } finally {
      if (reservedExtKey) {
        this.inFlightExternalKeys.delete(reservedExtKey);
      }
      if (lockedNormRoot !== null) {
        const cur = this.inFlightRepoCreations.get(lockedNormRoot) ?? 0;
        if (cur <= 1) this.inFlightRepoCreations.delete(lockedNormRoot);
        else this.inFlightRepoCreations.set(lockedNormRoot, cur - 1);
      }
    }
  }

  /* --------------------- 3. 续推或中止执行会话 (task_send) --------------------- */

  async sendToTask(params: SendWorkerTaskParams): Promise<{
    ok: boolean;
    task?: ManagedWorkerTask;
    maxSendsReached?: boolean;
    error?: string;
  }> {
    const task = this.options.taskStore.getTask(params.taskId.trim());
    if (!task) {
      return { ok: false, error: `找不到执行任务：${params.taskId}` };
    }

    const mode = params.mode ?? "prompt";
    if (mode === "abort") {
      const abortRes = await this.options.client.abortSession(task.sessionId);
      if (!abortRes.ok && abortRes.status !== 404) {
        return { ok: false, task, error: abortRes.error ?? "中止执行会话失败" };
      }
      const updated =
        this.options.taskStore.updateTask(task.id, { status: "cancelled" }) ?? task;
      this.markTaskReviewed(task.id);
      this.resolveTaskAndMaybeJobAlerts(updated);
      this.options.onStateChanged?.();
      return { ok: true, task: updated };
    }

    const message = params.message?.trim() ?? "";
    if (!message) {
      return { ok: false, task, error: "message 不能为空" };
    }

    if (task.sendCount >= MAX_TASK_SENDS) {
      return {
        ok: false,
        task,
        maxSendsReached: true,
        error: `该执行会话已达到续推硬保护上限（${task.sendCount}/${MAX_TASK_SENDS}），请结项或打开页签由人工处理`,
      };
    }

    const streamingBehavior = mode === "steer" ? "steer" : "followUp";
    const res = await this.options.client.promptSession(
      task.sessionId,
      message,
      streamingBehavior,
    );
    if (!res.ok) {
      return { ok: false, task, error: res.error ?? "向执行会话发送消息失败" };
    }

    const updated =
      this.options.taskStore.updateTask(task.id, {
        status: "running",
        sendCount: task.sendCount + 1,
      }) ?? task;

    if (updated.jobId) {
      const job = this.options.taskStore.getJob(updated.jobId);
      if (job && !isTerminalJobStatus(job.status)) {
        const steps = job.steps.map((s) =>
          updated.stepId && s.id === updated.stepId ? { ...s, status: "running" as const } : s,
        );
        this.options.taskStore.updateJob(job.id, { status: "running", steps });
        this.jobIdleSince.delete(job.id);
      }
    }

    this.resolveTaskAndMaybeJobAlerts(updated);
    this.noteOrchestrationCall(params.callerSessionId || updated.originSessionId);
    this.start();
    this.options.onStateChanged?.();
    return { ok: true, task: updated };
  }

  /* --------------------- 4. 收编既有会话 (task_adopt) --------------------- */

  async adoptTask(params: AdoptWorkerTaskParams): Promise<{
    ok: boolean;
    task?: ManagedWorkerTask;
    duplicate?: boolean;
    error?: string;
  }> {
    const sessionId = params.sessionId.trim();
    if (!sessionId) return { ok: false, error: "sessionId 不能为空" };

    const existingBySession = this.options.taskStore.findBySessionId(sessionId);
    if (existingBySession && !isTerminalWorkerStatus(existingBySession.status)) {
      return { ok: true, task: existingBySession };
    }

    const originSessionId =
      params.callerSessionId?.trim() && params.callerSessionId.trim() !== "default"
        ? params.callerSessionId.trim()
        : undefined;
    const boundJob = params.jobId?.trim()
      ? this.options.taskStore.getJob(params.jobId.trim())
      : originSessionId
        ? this.options.taskStore.findActiveJobByOrigin(originSessionId)
        : null;
    if (params.jobId?.trim() && !boundJob) {
      return { ok: false, error: `找不到任务单：${params.jobId.trim()}` };
    }

    const extCheck = this.checkExternalKeyConflict(params.externalKey, boundJob?.id);
    if (extCheck.conflict) {
      return {
        ok: false,
        duplicate: true,
        error: `外部幂等键 "${params.externalKey?.trim()}" 已存在活跃任务，无法重复收编`,
      };
    }

    if (extCheck.normKey) {
      this.inFlightExternalKeys.add(extCheck.normKey);
    }

    try {
      const detailRes = await this.options.client.getSessionDetail(sessionId, {
        tail: 20,
        tree: "summary",
        deferThinking: true,
        deferMedia: true,
      });
      if (!detailRes.ok || !detailRes.data) {
        return { ok: false, error: detailRes.error ?? `找不到会话 ${sessionId}` };
      }

      const info = detailRes.data.info ?? {};
      const cwd =
        typeof info.cwd === "string" && info.cwd.trim() ? info.cwd.trim() : this.options.dataDir;
      const projectRoot =
        typeof info.projectRoot === "string" && info.projectRoot.trim()
          ? info.projectRoot.trim()
          : cwd;
      const rawName = typeof info.name === "string" && info.name.trim() ? info.name.trim() : "";
      const title = params.title?.trim() || rawName || `接管会话 ${sessionId.slice(0, 8)}`;
      const isGitRepo = await this.detectIsGitRepo(projectRoot, cwd);

      let initialStatus: ManagedWorkerStatus = "ready_for_review";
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

      const lastAssistant = [...detailRes.data.messages]
        .reverse()
        .find((m) => m.role === "assistant" && m.text.trim());
      const now = Date.now();
      const cleanExt = params.externalKey?.trim() || boundJob?.externalKey;
      const task: ManagedWorkerTask = {
        id: `task-${randomUUID().slice(0, 8)}`,
        title,
        goal: params.goal?.trim() || title,
        sessionId,
        cwd,
        projectRoot,
        isGitRepo,
        ...(boundJob ? { jobId: boundJob.id } : {}),
        ...(cleanExt ? { externalKey: cleanExt } : {}),
        ...(originSessionId ? { originSessionId } : {}),
        awaitCallback: params.awaitCallback === true,
        sendCount: 0,
        status: initialStatus,
        ...(lastAssistant ? { lastSummary: truncateSummary(lastAssistant.text) } : {}),
        adoptedFromManual: true,
        createdAt: now,
        updatedAt: now,
      };

      const saved = this.options.taskStore.upsertTask(task);
      if (initialStatus === "waiting_input") {
        this.upsertTaskAttentionInbox(saved, "收编会话当前正在等待确认或输入。");
        this.start();
      } else if (initialStatus === "running") {
        this.start();
      } else if (!saved.awaitCallback) {
        this.upsertTaskReviewInbox(saved, saved.lastSummary || "收编会话已处于空闲待验收状态。");
      }

      this.noteOrchestrationCall(originSessionId);
      this.options.onStateChanged?.();
      this.options.onLog?.(`[assistant] 已收编会话 ${sessionId} 为托管任务 ${saved.id}`);
      return { ok: true, task: saved };
    } finally {
      if (extCheck.normKey) {
        this.inFlightExternalKeys.delete(extCheck.normKey);
      }
    }
  }

  /* --------------------- 5. 编排结项入箱 (task_finish) --------------------- */

  async finishJobOrTask(params: FinishJobOrTaskParams): Promise<{
    ok: boolean;
    job?: AssistantTaskJob;
    task?: ManagedWorkerTask;
    archivedOrchestrator?: boolean;
    error?: string;
  }> {
    const summaryText = truncateSummary(params.summary?.trim() || "任务已完成。");
    const status = params.status ?? "ready_for_review";
    const callerSessionId =
      params.callerSessionId?.trim() && params.callerSessionId.trim() !== "default"
        ? params.callerSessionId.trim()
        : undefined;

    let targetJob: AssistantTaskJob | null = null;
    let targetTask: ManagedWorkerTask | null = null;

    if (params.jobId?.trim()) {
      targetJob = this.options.taskStore.getJob(params.jobId.trim());
      if (!targetJob) return { ok: false, error: `找不到任务单：${params.jobId.trim()}` };
    } else if (params.taskId?.trim()) {
      targetTask = this.options.taskStore.getTask(params.taskId.trim());
      if (!targetTask) return { ok: false, error: `找不到执行任务：${params.taskId.trim()}` };
    } else if (callerSessionId) {
      targetJob = this.options.taskStore.findActiveJobByOrigin(callerSessionId, {
        includeReadyForReview: true,
      });
      if (!targetJob) {
        // 纯巡检/单会话编排直接调 task_finish：自动补建一条关联 Job 以便入收件箱与追踪
        const firstLine =
          summaryText.split("\n")[0].replace(/^[#*\-\s]+/, "").trim().slice(0, 48) ||
          "编排任务结果";
        const now = Date.now();
        targetJob = this.options.taskStore.upsertJob({
          id: `job-${randomUUID().slice(0, 8)}`,
          title: firstLine,
          brief: "",
          source: "manual",
          originSessionId: callerSessionId,
          status,
          steps: [],
          finalSummary: summaryText,
          createdAt: now,
          updatedAt: now,
          ...(isTerminalJobStatus(status) ? { completedAt: now } : {}),
        });
      }
    } else {
      return { ok: false, error: "必须提供 jobId、taskId 或有效的编排会话上下文" };
    }

    const now = Date.now();
    let archivedOrchestrator = false;

    if (targetJob) {
      const childTasks = this.options.taskStore.listTasksByJob(targetJob.id);
      const nextSteps = isTerminalJobStatus(status) || status === "ready_for_review"
        ? targetJob.steps.map((s) =>
            s.status === "running" || s.status === "pending"
              ? { ...s, status: status === "failed" || status === "cancelled" ? ("blocked" as const) : ("done" as const) }
              : s,
          )
        : targetJob.steps;

      const updatedJob =
        this.options.taskStore.updateJob(targetJob.id, {
          status: status as TaskJobStatus,
          steps: nextSteps,
          finalSummary: summaryText,
          ...(isTerminalJobStatus(status) ? { completedAt: now } : {}),
        }) ?? targetJob;
      this.jobIdleSince.delete(updatedJob.id);

      if (status === "completed") {
        for (const t of childTasks) {
          if (t.status === "ready_for_review") {
            this.options.taskStore.updateTask(t.id, { status: "completed" });
          }
        }
      }

      if (status === "cancelled") {
        this.options.inboxStore.archiveRelated({
          jobId: updatedJob.id,
          taskIds: childTasks.map((t) => t.id),
        });
      } else {
        this.options.inboxStore.resolveTaskAlerts({
          jobId: updatedJob.id,
          resolveJobAttention: status !== "failed",
        });
        const latestWorker = [...childTasks].sort((a, b) => b.updatedAt - a.updatedAt)[0];
        this.options.inboxStore.upsertByDedupeKey({
          dedupeKey:
            status === "failed" ? `job:${updatedJob.id}:attention` : `job:${updatedJob.id}:review`,
          kind: status === "failed" ? "task_attention" : "task_completed",
          severity: status === "failed" ? "error" : "info",
          title: updatedJob.title,
          summary: summaryText,
          externalKey: updatedJob.externalKey,
          jobId: updatedJob.id,
          ...(latestWorker ? { taskId: latestWorker.id } : {}),
          ...(updatedJob.scheduleId ? { scheduleId: updatedJob.scheduleId } : {}),
          sessionId: updatedJob.originSessionId,
          ...(latestWorker ? { workerSessionId: latestWorker.sessionId } : {}),
          ...(latestWorker ? { projectRoot: latestWorker.projectRoot } : {}),
          ...(latestWorker?.worktreePath ? { worktreePath: latestWorker.worktreePath } : {}),
          ...(latestWorker?.worktreeBranch ? { worktreeBranch: latestWorker.worktreeBranch } : {}),
        });
        this.emitInboxNotification({
          title:
            status === "failed"
              ? `任务执行异常：${updatedJob.title}`
              : `任务待验收：${updatedJob.title}`,
          body: summaryText.replace(/\s+/g, " ").slice(0, 140),
          tag: `assistant-job:${updatedJob.id}`,
          targetPath: `/?session=${encodeURIComponent(
            latestWorker?.sessionId || updatedJob.originSessionId,
          )}`,
          sessionId: latestWorker?.sessionId || updatedJob.originSessionId,
          jobId: updatedJob.id,
          ...(latestWorker ? { taskId: latestWorker.id } : {}),
          reason: status === "failed" ? "failed" : "ready_for_review",
        });
      }

      const hasRunningChildren = childTasks.some(
        (t) => t.status === "running" || t.status === "waiting_input",
      );
      const orchSid = updatedJob.originSessionId;
      if (
        params.archiveOrchestrator !== false &&
        !hasRunningChildren &&
        orchSid &&
        orchSid !== "default"
      ) {
        const uiRes = await this.options.client
          .setSessionsUiState([orchSid], { archived: true })
          .catch(() => null);
        archivedOrchestrator = Boolean(uiRes?.ok);
      }

      if (status === "ready_for_review" || status === "completed") {
        const childSidsToArchive = childTasks
          .filter(
            (t) =>
              t.status !== "running" &&
              t.status !== "waiting_input" &&
              t.sessionId &&
              t.sessionId !== "default" &&
              t.sessionId !== orchSid,
          )
          .map((t) => t.sessionId);
        if (childSidsToArchive.length > 0) {
          await this.options.client
            .setSessionsUiState(childSidsToArchive, { archived: true })
            .catch(() => null);
        }
      }

      this.options.onStateChanged?.();
      return { ok: true, job: updatedJob, archivedOrchestrator };
    }

    if (targetTask) {
      const updatedTask =
        this.options.taskStore.updateTask(targetTask.id, {
          status,
          lastSummary: summaryText,
        }) ?? targetTask;
      this.markTaskReviewed(updatedTask.id);
      this.resolveTaskAndMaybeJobAlerts(updatedTask);

      if (status === "cancelled") {
        this.options.inboxStore.archiveRelated({ taskId: updatedTask.id });
      } else if (status === "failed") {
        this.upsertTaskAttentionInbox(updatedTask, summaryText, "error");
        this.emitInboxNotification({
          title: `任务执行失败：${updatedTask.title}`,
          body: summaryText.replace(/\s+/g, " ").slice(0, 140),
          tag: `assistant-task:${updatedTask.id}`,
          targetPath: `/?session=${encodeURIComponent(updatedTask.sessionId)}`,
          sessionId: updatedTask.sessionId,
          taskId: updatedTask.id,
          reason: "failed",
        });
      } else {
        this.upsertTaskReviewInbox(updatedTask, summaryText);
        this.emitInboxNotification({
          title: `任务待验收：${updatedTask.title}`,
          body: summaryText.replace(/\s+/g, " ").slice(0, 140),
          tag: `assistant-task:${updatedTask.id}`,
          targetPath: `/?session=${encodeURIComponent(updatedTask.sessionId)}`,
          sessionId: updatedTask.sessionId,
          taskId: updatedTask.id,
          reason: "ready_for_review",
        });
      }

      const orchSid = callerSessionId || updatedTask.originSessionId;
      if (
        params.archiveOrchestrator !== false &&
        orchSid &&
        orchSid !== "default" &&
        orchSid !== updatedTask.sessionId &&
        this.options.taskStore.listActiveByOriginSession(orchSid, { onlyRunning: true }).length ===
          0
      ) {
        const uiRes = await this.options.client
          .setSessionsUiState([orchSid], { archived: true })
          .catch(() => null);
        archivedOrchestrator = Boolean(uiRes?.ok);
      }

      this.options.onStateChanged?.();
      return { ok: true, task: updatedTask, archivedOrchestrator };
    }

    return { ok: false, error: "未找到可结项的任务" };
  }

  /* --------------------- 6. 收件箱验收并归档 (acceptJobOrTask) --------------------- */

  async acceptJobOrTask(params: AcceptJobOrTaskParams): Promise<AcceptJobOrTaskResult> {
    const inboxItem = params.itemId?.trim()
      ? this.options.inboxStore.get(params.itemId.trim())
      : null;
    const jobId = params.jobId?.trim() || inboxItem?.jobId || "";
    const taskId = params.taskId?.trim() || inboxItem?.taskId || "";

    const job = jobId ? this.options.taskStore.getJob(jobId) : null;
    const targetTasks: ManagedWorkerTask[] = [];
    if (job) {
      targetTasks.push(...this.options.taskStore.listTasksByJob(job.id));
    }
    if (taskId) {
      const single = this.options.taskStore.getTask(taskId);
      if (single && !targetTasks.some((t) => t.id === single.id)) {
        targetTasks.push(single);
      }
    }

    if (!job && targetTasks.length === 0 && !inboxItem) {
      return {
        ok: false,
        completedTaskIds: [],
        archivedSessionIds: [],
        cleanedWorktrees: [],
        dirtyWorktrees: [],
        error: "未找到待验收的任务或收件箱卡片",
      };
    }

    const now = Date.now();
    const sessionIdsToArchive = new Set<string>();
    const addArchiveSession = (sid?: string): void => {
      const clean = sid?.trim();
      if (clean && clean !== "default") sessionIdsToArchive.add(clean);
    };

    if (job) {
      this.options.taskStore.updateJob(job.id, {
        status: "completed",
        steps: job.steps.map((s) =>
          s.status === "running" || s.status === "pending" ? { ...s, status: "done" as const } : s,
        ),
        completedAt: now,
      });
      this.jobIdleSince.delete(job.id);
      addArchiveSession(job.originSessionId);
    }

    const completedTaskIds: string[] = [];
    for (const task of targetTasks) {
      if (task.status === "running" || task.status === "waiting_input") {
        await this.options.client.abortSession(task.sessionId).catch(() => null);
      }
      this.options.taskStore.updateTask(task.id, { status: "completed" });
      this.markTaskReviewed(task.id);
      completedTaskIds.push(task.id);
      addArchiveSession(task.sessionId);
      addArchiveSession(task.originSessionId);
    }

    if (inboxItem) {
      addArchiveSession(inboxItem.sessionId);
      addArchiveSession(inboxItem.workerSessionId);
    }

    const archivedSessionIds = [...sessionIdsToArchive];
    if (archivedSessionIds.length > 0) {
      await this.options.client
        .setSessionsUiState(archivedSessionIds, { archived: true })
        .catch((error: unknown) => {
          this.options.onLog?.(`[assistant] 验收归档会话失败：${String(error)}`);
        });
    }

    this.options.inboxStore.archiveRelated({
      itemId: inboxItem?.id,
      jobId: job?.id,
      taskId: taskId || undefined,
      taskIds: completedTaskIds,
    });

    const cleanedWorktrees: string[] = [];
    const dirtyWorktrees: Array<{ path: string; error: string }> = [];
    if (params.cleanupWorktrees === true) {
      const wtCandidates: Array<{ projectRoot: string; worktreePath: string }> = [];
      for (const t of targetTasks) {
        if (t.worktreePath) {
          wtCandidates.push({ projectRoot: t.projectRoot, worktreePath: t.worktreePath });
        }
      }
      if (inboxItem?.worktreePath && inboxItem.projectRoot) {
        wtCandidates.push({
          projectRoot: inboxItem.projectRoot,
          worktreePath: inboxItem.worktreePath,
        });
      }

      const seen = new Set<string>();
      for (const cand of wtCandidates) {
        const key = normalizeDirKey(cand.worktreePath);
        if (seen.has(key)) continue;
        seen.add(key);

        const delRes = await this.options.client.deleteWorktree(
          cand.projectRoot,
          cand.worktreePath,
          false,
        );
        if (delRes.ok) {
          cleanedWorktrees.push(cand.worktreePath);
        } else if (delRes.status === 409 || delRes.data?.dirty) {
          dirtyWorktrees.push({
            path: cand.worktreePath,
            error: delRes.error ?? "工作区存在未提交改动，已安全保留",
          });
        } else {
          this.options.onLog?.(
            `[assistant] 清理 Worktree 失败 ${cand.worktreePath}：${delRes.error ?? delRes.status}`,
          );
        }
      }
    }

    this.options.onStateChanged?.();
    const dirtyHint =
      dirtyWorktrees.length > 0
        ? `（${dirtyWorktrees.length} 个 Worktree 含未提交改动已安全保留）`
        : cleanedWorktrees.length > 0
          ? `（已清理 ${cleanedWorktrees.length} 个干净 Worktree）`
          : "";
    return {
      ok: true,
      ...(job ? { completedJobId: job.id } : {}),
      completedTaskIds,
      archivedSessionIds,
      cleanedWorktrees,
      dirtyWorktrees,
      message: `已验收并归档${dirtyHint}`,
    };
  }

  /* --------------------- 7. 面板级联中止 (abortJobOrTask) --------------------- */

  async abortJobOrTask(params: AbortJobOrTaskParams): Promise<AbortJobOrTaskResult> {
    const jobId = params.jobId?.trim() || "";
    const taskId = params.taskId?.trim() || "";

    if (jobId) {
      const job = this.options.taskStore.getJob(jobId);
      if (!job) {
        return {
          ok: false,
          cancelledTaskIds: [],
          abortedSessionIds: [],
          error: `找不到任务单：${jobId}`,
        };
      }
      const abortedSessionIds: string[] = [];
      const cancelledTaskIds: string[] = [];
      const childTasks = this.options.taskStore.listTasksByJob(job.id);

      for (const task of childTasks) {
        if (!isTerminalWorkerStatus(task.status)) {
          if (task.status === "running" || task.status === "waiting_input") {
            const res = await this.options.client.abortSession(task.sessionId).catch(() => null);
            if (res?.ok) abortedSessionIds.push(task.sessionId);
          }
          this.options.taskStore.updateTask(task.id, { status: "cancelled" });
          this.markTaskReviewed(task.id);
          cancelledTaskIds.push(task.id);
        }
      }

      if (job.originSessionId && job.originSessionId !== "default") {
        const res = await this.options.client.abortSession(job.originSessionId).catch(() => null);
        if (res?.ok) abortedSessionIds.push(job.originSessionId);
        this.clearSessionCallbacks(job.originSessionId);
      }

      this.options.taskStore.updateJob(job.id, {
        status: "cancelled",
        steps: job.steps.map((s) =>
          s.status === "running" || s.status === "pending" ? { ...s, status: "blocked" as const } : s,
        ),
        completedAt: Date.now(),
      });
      this.jobIdleSince.delete(job.id);
      this.options.inboxStore.archiveRelated({
        jobId: job.id,
        taskIds: childTasks.map((t) => t.id),
      });
      this.options.onStateChanged?.();
      return {
        ok: true,
        cancelledJobId: job.id,
        cancelledTaskIds,
        abortedSessionIds,
        message: `已中止任务单「${job.title}」`,
      };
    }

    if (taskId) {
      const res = await this.sendToTask({ taskId, mode: "abort" });
      if (!res.ok || !res.task) {
        return {
          ok: false,
          cancelledTaskIds: [],
          abortedSessionIds: [],
          error: res.error ?? "中止任务失败",
        };
      }
      this.options.inboxStore.archiveRelated({ taskId: res.task.id });
      this.options.onStateChanged?.();
      return {
        ok: true,
        cancelledTaskIds: [res.task.id],
        abortedSessionIds: [res.task.sessionId],
        message: `已中止任务「${res.task.title}」`,
      };
    }

    return {
      ok: false,
      cancelledTaskIds: [],
      abortedSessionIds: [],
      error: "必须提供 jobId 或 taskId",
    };
  }

  /* --------------------- 8. 轮询收敛与 2 层 Job 活性兜底 --------------------- */

  private isStaleTaskSnapshot(
    latest: ManagedWorkerTask | null,
    snapshot: ManagedWorkerTask,
  ): boolean {
    if (!latest || isTerminalWorkerStatus(latest.status)) return true;
    return latest.updatedAt !== snapshot.updatedAt || latest.sendCount !== snapshot.sendCount;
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

  private upsertTaskAttentionInbox(
    task: ManagedWorkerTask,
    summary: string,
    severity: "warning" | "error" = "warning",
  ): void {
    this.options.inboxStore.upsertByDedupeKey({
      dedupeKey: `task:${task.id}:alert`,
      kind: "task_attention",
      severity,
      title: severity === "error" ? `任务异常：${task.title}` : `等待确认：${task.title}`,
      summary,
      externalKey: task.externalKey,
      jobId: task.jobId,
      taskId: task.id,
      sessionId: task.originSessionId || task.sessionId,
      workerSessionId: task.sessionId,
      projectRoot: task.projectRoot,
      worktreePath: task.worktreePath,
      worktreeBranch: task.worktreeBranch,
    });
  }

  private upsertTaskReviewInbox(task: ManagedWorkerTask, summary: string): void {
    if (task.jobId) {
      const job = this.options.taskStore.getJob(task.jobId);
      if (job) {
        const siblings = this.options.taskStore.listTasksByJob(job.id);
        const allTasksReady =
          siblings.length > 0 &&
          siblings.every((t) => t.status === "ready_for_review" || t.status === "completed");
        const hasUnfinishedSteps = job.steps.some(
          (s) => s.status === "pending" || s.status === "running" || s.status === "blocked",
        );
        if (allTasksReady && !hasUnfinishedSteps) {
          const updatedJob =
            this.options.taskStore.updateJob(job.id, {
              status: "ready_for_review",
              finalSummary: summary,
            }) ?? job;
          this.jobIdleSince.delete(updatedJob.id);
          this.options.inboxStore.upsertByDedupeKey({
            dedupeKey: `job:${updatedJob.id}:review`,
            kind: "task_completed",
            severity: "info",
            title: updatedJob.title,
            summary,
            externalKey: updatedJob.externalKey,
            jobId: updatedJob.id,
            taskId: task.id,
            scheduleId: updatedJob.scheduleId,
            sessionId: updatedJob.originSessionId || task.sessionId,
            workerSessionId: task.sessionId,
            projectRoot: task.projectRoot,
            worktreePath: task.worktreePath,
            worktreeBranch: task.worktreeBranch,
          });
          return;
        }
      }
    }

    this.options.inboxStore.upsertByDedupeKey({
      dedupeKey: `task:${task.id}:review`,
      kind: "task_completed",
      severity: "info",
      title: task.title,
      summary,
      externalKey: task.externalKey,
      jobId: task.jobId,
      taskId: task.id,
      sessionId: task.sessionId,
      workerSessionId: task.sessionId,
      projectRoot: task.projectRoot,
      worktreePath: task.worktreePath,
      worktreeBranch: task.worktreeBranch,
    });
  }

  private resolveTaskAndMaybeJobAlerts(task: ManagedWorkerTask): void {
    let resolveJobAttention = false;
    if (task.jobId) {
      const siblings = this.options.taskStore.listTasksByJob(task.jobId);
      const anyBlocked = siblings.some(
        (t) =>
          t.id !== task.id &&
          (t.status === "waiting_input" || t.status === "interrupted" || t.status === "failed"),
      );
      if (!anyBlocked) {
        resolveJobAttention = true;
        const job = this.options.taskStore.getJob(task.jobId);
        if (job && job.status === "needs_attention") {
          const hasActiveChild = siblings.some(
            (t) => t.status === "running" || (t.id === task.id && task.status === "running"),
          );
          if (hasActiveChild) {
            this.options.taskStore.updateJob(job.id, { status: "running" });
          }
        }
      }
    }
    this.options.inboxStore.resolveTaskAlerts(task.id, {
      jobId: task.jobId,
      resolveJobAttention,
    });
  }

  async pollOnce(): Promise<void> {
    if (this.disposed || this.polling) return;
    if (this.options.client.isAuthCircuitOpen()) {
      this.stop();
      return;
    }

    const trackedTasks = this.options.taskStore
      .listTasks()
      .filter((t) => t.status === "running" || t.status === "waiting_input");
    const runningJobs = this.options.taskStore
      .listJobs()
      .filter((j) => j.status === "running");

    if (trackedTasks.length === 0 && runningJobs.length === 0) return;

    this.polling = true;
    let stateChanged = false;
    try {
      const latestUpdateAt = Math.max(
        0,
        ...trackedTasks.map((t) => t.updatedAt),
        ...runningJobs.map((j) => j.updatedAt),
      );
      const snap = await this.readRunningSnapshot(latestUpdateAt);
      if (!snap) return;

      const runningSet = new Set([...snap.runningSessionIds, ...snap.subagentsActiveSessionIds]);
      const awaitingSet = new Set(snap.awaitingInputSessionIds);

      /* ---- A. 推进执行会话状态机 ---- */
      for (const task of trackedTasks) {
        const isRunning = runningSet.has(task.sessionId);
        const isAwaiting = awaitingSet.has(task.sessionId);

        if (isAwaiting) {
          if (task.status !== "waiting_input") {
            const updated =
              this.options.taskStore.updateTask(task.id, { status: "waiting_input" }) ?? task;
            if (updated.jobId) {
              const job = this.options.taskStore.getJob(updated.jobId);
              if (job && !isTerminalJobStatus(job.status)) {
                const steps = job.steps.map((s) =>
                  updated.stepId && s.id === updated.stepId
                    ? { ...s, status: "blocked" as const }
                    : s,
                );
                this.options.taskStore.updateJob(job.id, {
                  status: "needs_attention",
                  steps,
                });
                this.jobIdleSince.delete(job.id);
              }
            }
            this.upsertTaskAttentionInbox(updated, "执行会话正在等待你的输入或审批确认。");
            this.emitAlert({
              title: `任务等待确认：${updated.title}`,
              body: "执行会话正在等待输入或审批确认，点击查看。",
              tag: `pi-session-complete:${updated.sessionId}`,
              targetPath: `/?session=${encodeURIComponent(updated.sessionId)}`,
              sessionId: updated.sessionId,
              taskId: updated.id,
              ...(updated.jobId ? { jobId: updated.jobId } : {}),
              reason: "waiting_input",
            });
            if (updated.awaitCallback && updated.originSessionId) {
              this.enqueueCallback({
                taskId: updated.id,
                jobId: updated.jobId,
                stepId: updated.stepId,
                externalKey: updated.externalKey,
                title: updated.title,
                sessionId: updated.sessionId,
                originSessionId: updated.originSessionId,
                kind: "waiting_input",
                sendCount: updated.sendCount,
                worktreeBranch: updated.worktreeBranch,
              });
            }
            stateChanged = true;
          }
          continue;
        }

        if (isRunning) {
          if (task.status === "waiting_input") {
            const updated =
              this.options.taskStore.updateTask(task.id, { status: "running" }) ?? task;
            if (updated.jobId && updated.stepId) {
              const job = this.options.taskStore.getJob(updated.jobId);
              if (job) {
                this.options.taskStore.updateJob(job.id, {
                  steps: job.steps.map((s) =>
                    s.id === updated.stepId ? { ...s, status: "running" as const } : s,
                  ),
                });
              }
            }
            this.resolveTaskAndMaybeJobAlerts(updated);
            stateChanged = true;
          }
          continue;
        }

        // running/waiting_input → idle：向 /api/agent/[id] 二次确认真实忙闲
        const liveAgent = await this.options.client.getAgent(task.sessionId, {
          systemPrompt: false,
        });
        if (liveAgent.circuitOpen) {
          this.stop();
          return;
        }
        if (liveAgent.ok && liveAgent.data?.running && isBusyAgentState(liveAgent.data.state)) {
          continue;
        }

        const textRes = await this.options.client.getLastAssistantText(task.sessionId);
        if (textRes.circuitOpen) {
          this.stop();
          return;
        }
        const latestAfterText = this.options.taskStore.getTask(task.id);
        if (this.isStaleTaskSnapshot(latestAfterText, task)) {
          continue;
        }
        let summary =
          textRes.ok && textRes.data && textRes.data.trim()
            ? truncateSummary(textRes.data)
            : undefined;
        let failureReason: string | null = null;

        // 条件 A：会话已不存在（404）
        if (liveAgent.status === 404 || textRes.status === 404) {
          failureReason = "执行会话已不存在（404），可能已被删除或清理。";
        } else if (!summary) {
          // 条件 B：getLastAssistantText 为空/失败时，再查会话详情区分零回复异常失败与仅文本接口缺失
          const detailRes = await this.options.client.getSessionDetail(task.sessionId, {
            tail: 10,
            tree: "summary",
            deferThinking: true,
            deferMedia: true,
          });
          if (detailRes.circuitOpen) {
            this.stop();
            return;
          }
          const latestAfterDetail = this.options.taskStore.getTask(task.id);
          if (this.isStaleTaskSnapshot(latestAfterDetail, task)) {
            continue;
          }
          if (!detailRes.ok || !detailRes.data) {
            failureReason =
              detailRes.status === 404
                ? "执行会话已不存在（404），可能已被删除或清理。"
                : `无法获取执行会话详情（${detailRes.error ?? detailRes.status}），任务可能异常中断。`;
          } else {
            const lastAssistant = [...detailRes.data.messages]
              .reverse()
              .find((m) => m.role === "assistant" && m.text.trim());
            if (lastAssistant) {
              summary = truncateSummary(lastAssistant.text);
            } else {
              failureReason = "执行会话已停止但未产出任何模型回复，可能因模型或鉴权错误异常失败。";
            }
          }
        }

        if (failureReason) {
          const updated =
            this.options.taskStore.updateTask(task.id, {
              status: "failed",
              lastSummary: failureReason,
            }) ?? task;
          if (updated.jobId) {
            const job = this.options.taskStore.getJob(updated.jobId);
            if (job && !isTerminalJobStatus(job.status)) {
              const steps = job.steps.map((s) =>
                updated.stepId && s.id === updated.stepId
                  ? { ...s, status: "blocked" as const }
                  : s,
              );
              this.options.taskStore.updateJob(job.id, {
                status: "needs_attention",
                steps,
              });
              this.jobIdleSince.delete(job.id);
            }
          }
          this.options.inboxStore.upsertByDedupeKey({
            dedupeKey: `task:${updated.id}:alert`,
            kind: "task_attention",
            severity: "error",
            title: `任务执行异常：${updated.title}`,
            summary: failureReason,
            externalKey: updated.externalKey,
            jobId: updated.jobId,
            taskId: updated.id,
            sessionId: updated.originSessionId || updated.sessionId,
            workerSessionId: updated.sessionId,
            projectRoot: updated.projectRoot,
            worktreePath: updated.worktreePath,
            worktreeBranch: updated.worktreeBranch,
          });
          this.emitAlert({
            title: `任务执行异常：${updated.title}`,
            body: failureReason.slice(0, 140),
            tag: `pi-session-complete:${updated.sessionId}`,
            targetPath: `/?session=${encodeURIComponent(updated.sessionId)}`,
            sessionId: updated.sessionId,
            taskId: updated.id,
            ...(updated.jobId ? { jobId: updated.jobId } : {}),
            reason: "failed",
          });
          if (
            updated.awaitCallback &&
            updated.originSessionId &&
            updated.originSessionId !== updated.sessionId
          ) {
            this.enqueueCallback({
              taskId: updated.id,
              jobId: updated.jobId,
              stepId: updated.stepId,
              externalKey: updated.externalKey,
              title: updated.title,
              sessionId: updated.sessionId,
              originSessionId: updated.originSessionId,
              kind: "failed",
              sendCount: updated.sendCount,
              worktreeBranch: updated.worktreeBranch,
              summary: failureReason,
            });
          }
          stateChanged = true;
          continue;
        }

        // 分支 1：一次性轻任务 ephemeral
        if (task.ephemeral) {
          const archRes = await this.options.client
            .setSessionsUiState([task.sessionId], { archived: true })
            .catch(() => null);
          if (archRes && !archRes.ok) {
            this.options.onLog?.(
              `[assistant] 自动归档一次性任务会话失败 ${task.sessionId}：${archRes.error ?? archRes.status}`,
            );
          }
          const latestAfterArchive = this.options.taskStore.getTask(task.id);
          if (this.isStaleTaskSnapshot(latestAfterArchive, task)) {
            continue;
          }
          const updated =
            this.options.taskStore.updateTask(task.id, {
              status: "completed",
              ...(summary !== undefined ? { lastSummary: summary } : {}),
            }) ?? task;
          this.markTaskStepDone(updated);
          this.resolveTaskAndMaybeJobAlerts(updated);

          if (updated.awaitCallback && updated.originSessionId) {
            this.enqueueCallback({
              taskId: updated.id,
              jobId: updated.jobId,
              stepId: updated.stepId,
              externalKey: updated.externalKey,
              title: updated.title,
              sessionId: updated.sessionId,
              originSessionId: updated.originSessionId,
              kind: "turn_completed",
              sendCount: updated.sendCount,
              worktreeBranch: updated.worktreeBranch,
              summary,
              note: "一次性轻任务（ephemeral）已完成并自动归档会话",
            });
          } else if (this.options.getSettings().workerNotifyMode === "all-turns") {
            this.emitAlert({
              title: `一次性任务已完成：${updated.title}`,
              body: summary ? summary.slice(0, 120) : "任务已完成并自动归档。",
              tag: `pi-session-complete:${updated.sessionId}`,
              targetPath: `/?session=${encodeURIComponent(updated.sessionId)}`,
              sessionId: updated.sessionId,
              taskId: updated.id,
              reason: "turn_completed",
            });
          }
          stateChanged = true;
          continue;
        }

        const updated =
          this.options.taskStore.updateTask(task.id, {
            status: "ready_for_review",
            ...(summary !== undefined ? { lastSummary: summary } : {}),
          }) ?? task;
        this.markTaskStepDone(updated);
        this.resolveTaskAndMaybeJobAlerts(updated);

        // 分支 2：Fire-and-Track（awaitCallback === false 或无 originSessionId）→ 归档会话 + 直推收件箱 + 1 次通知
        if (!updated.awaitCallback || !updated.originSessionId) {
          if (updated.sessionId && updated.sessionId !== "default") {
            await this.options.client
              .setSessionsUiState([updated.sessionId], { archived: true })
              .catch(() => null);
          }
          const displaySummary = summary || "执行已完成，请验收。";
          this.upsertTaskReviewInbox(updated, displaySummary);
          this.emitInboxNotification({
            title: `任务待验收：${updated.title}`,
            body: displaySummary.replace(/\s+/g, " ").slice(0, 140),
            tag: `pi-session-complete:${updated.sessionId}`,
            targetPath: `/?session=${encodeURIComponent(updated.sessionId)}`,
            sessionId: updated.sessionId,
            taskId: updated.id,
            ...(updated.jobId ? { jobId: updated.jobId } : {}),
            reason: "ready_for_review",
          });
          stateChanged = true;
          continue;
        }

        // 分支 3：串行接力（awaitCallback === true）→ 入队对应 originSessionId 微批回调
        this.enqueueCallback({
          taskId: updated.id,
          jobId: updated.jobId,
          stepId: updated.stepId,
          externalKey: updated.externalKey,
          title: updated.title,
          sessionId: updated.sessionId,
          originSessionId: updated.originSessionId,
          kind: "turn_completed",
          sendCount: updated.sendCount,
          worktreeBranch: updated.worktreeBranch,
          summary,
        });
        if (this.options.getSettings().workerNotifyMode === "all-turns") {
          this.emitAlert({
            title: `阶段完成：${updated.title}`,
            body: summary ? summary.slice(0, 120) : "本轮执行结束。",
            tag: `pi-session-complete:${updated.sessionId}`,
            targetPath: `/?session=${encodeURIComponent(updated.sessionId)}`,
            sessionId: updated.sessionId,
            taskId: updated.id,
            ...(updated.jobId ? { jobId: updated.jobId } : {}),
            reason: "turn_completed",
          });
        }
        stateChanged = true;
      }

      /* ---- B. 2 层活跃 Job 活性兜底（防漏调 task_finish 僵死） ---- */
      const freshRunningJobs = this.options.taskStore
        .listJobs()
        .filter((j) => j.status === "running");
      for (const job of freshRunningJobs) {
        const origin = job.originSessionId;
        const childTasks = this.options.taskStore.listTasksByJob(job.id);
        const hasBusyChild = childTasks.some(
          (t) => t.status === "running" || t.status === "waiting_input",
        );
        const hasPendingOrFlushingCb =
          (this.pendingCallbacksBySession.get(origin)?.length ?? 0) > 0 ||
          this.flushingSessions.has(origin);

        if (hasBusyChild || hasPendingOrFlushingCb || !origin || origin === "default") {
          this.jobIdleSince.delete(job.id);
          continue;
        }
        if (runningSet.has(origin)) {
          this.jobIdleSince.delete(job.id);
          continue;
        }

        const liveOrigin = await this.options.client.getAgent(origin, { systemPrompt: false });
        if (liveOrigin.circuitOpen) {
          this.stop();
          return;
        }
        if (
          liveOrigin.ok &&
          liveOrigin.data?.running &&
          isBusyAgentState(liveOrigin.data.state)
        ) {
          this.jobIdleSince.delete(job.id);
          continue;
        }

        const now = Date.now();
        const idleSince = this.jobIdleSince.get(job.id);
        if (idleSince === undefined) {
          this.jobIdleSince.set(job.id, now);
          continue;
        }
        if (now - idleSince < this.jobIdleGraceMs) {
          continue;
        }
        this.jobIdleSince.delete(job.id);

        // 宽限期满后再次确认未被并发更新
        const latestJob = this.options.taskStore.getJob(job.id);
        if (!latestJob || latestJob.status !== "running") continue;
        const latestChildren = this.options.taskStore.listTasksByJob(job.id);
        if (
          latestChildren.some((t) => t.status === "running" || t.status === "waiting_input") ||
          (this.pendingCallbacksBySession.get(origin)?.length ?? 0) > 0 ||
          this.flushingSessions.has(origin)
        ) {
          continue;
        }

        const waitingApproval =
          awaitingSet.has(origin) || this.options.hasPendingApproval?.(origin) === true;
        if (waitingApproval) {
          this.options.taskStore.updateJob(latestJob.id, { status: "needs_attention" });
          this.options.inboxStore.upsertByDedupeKey({
            dedupeKey: `job:${latestJob.id}:attention`,
            kind: "task_attention",
            severity: "warning",
            title: `编排等待确认：${latestJob.title}`,
            summary: "编排会话正在等待你的输入或工具审批确认。",
            externalKey: latestJob.externalKey,
            jobId: latestJob.id,
            scheduleId: latestJob.scheduleId,
            sessionId: origin,
          });
          this.emitAlert({
            title: `编排等待确认：${latestJob.title}`,
            body: "编排会话正在等待输入或权限确认，点击查看。",
            tag: `assistant-job:${latestJob.id}`,
            targetPath: `/?session=${encodeURIComponent(origin)}`,
            sessionId: origin,
            jobId: latestJob.id,
            reason: "waiting_input",
          });
          stateChanged = true;
          continue;
        }

        // 已彻底空闲（模型漏调 task_finish 直接输出总结）→ 自动收敛为 ready_for_review 并归档编排会话
        const textRes = await this.options.client.getLastAssistantText(origin);
        const latestWorker = [...latestChildren].sort((a, b) => b.updatedAt - a.updatedAt)[0];
        const fallbackSummary = truncateSummary(
          (textRes.ok && textRes.data?.trim()) ||
            latestWorker?.lastSummary ||
            "编排会话已完成执行，请验收。",
        );

        this.options.taskStore.updateJob(latestJob.id, {
          status: "ready_for_review",
          steps: latestJob.steps.map((s) =>
            s.status === "running" || s.status === "pending" ? { ...s, status: "done" as const } : s,
          ),
          finalSummary: fallbackSummary,
        });
        this.options.inboxStore.upsertByDedupeKey({
          dedupeKey: `job:${latestJob.id}:review`,
          kind: "task_completed",
          severity: "info",
          title: latestJob.title,
          summary: fallbackSummary,
          externalKey: latestJob.externalKey,
          jobId: latestJob.id,
          ...(latestWorker ? { taskId: latestWorker.id } : {}),
          ...(latestJob.scheduleId ? { scheduleId: latestJob.scheduleId } : {}),
          sessionId: origin,
          ...(latestWorker ? { workerSessionId: latestWorker.sessionId } : {}),
          ...(latestWorker ? { projectRoot: latestWorker.projectRoot } : {}),
          ...(latestWorker?.worktreePath ? { worktreePath: latestWorker.worktreePath } : {}),
          ...(latestWorker?.worktreeBranch ? { worktreeBranch: latestWorker.worktreeBranch } : {}),
        });
        await this.options.client
          .setSessionsUiState([origin], { archived: true })
          .catch(() => null);
        this.emitInboxNotification({
          title: `任务待验收：${latestJob.title}`,
          body: fallbackSummary.replace(/\s+/g, " ").slice(0, 140),
          tag: `assistant-job:${latestJob.id}`,
          targetPath: `/?session=${encodeURIComponent(latestWorker?.sessionId || origin)}`,
          sessionId: latestWorker?.sessionId || origin,
          jobId: latestJob.id,
          ...(latestWorker ? { taskId: latestWorker.id } : {}),
          reason: "ready_for_review",
        });
        stateChanged = true;
      }
    } catch (error) {
      this.options.onLog?.(
        `[assistant] WorkerMonitor 轮询异常：${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.polling = false;
      if (stateChanged) {
        this.options.onStateChanged?.();
      }
    }
  }

  private markTaskStepDone(task: ManagedWorkerTask): void {
    if (!task.jobId || !task.stepId) return;
    const job = this.options.taskStore.getJob(task.jobId);
    if (!job) return;
    const changed = job.steps.some((s) => s.id === task.stepId && s.status !== "done");
    if (!changed) return;
    this.options.taskStore.updateJob(job.id, {
      steps: job.steps.map((s) =>
        s.id === task.stepId ? { ...s, status: "done" as const, workerTaskId: task.id } : s,
      ),
    });
  }

  private emitAlert(event: WorkerAlertNotification): void {
    const mode = this.options.getSettings().workerNotifyMode;
    if (mode === "silent") return;
    if (mode === "alerts-only" && event.reason === "turn_completed") return;
    this.options.onNotifyHighPriority?.(event);
  }

  /** 收件箱完结汇总或异常告警通知（silent 模式下静音，alerts-only 与 all-turns 均弹 1 次） */
  private emitInboxNotification(event: WorkerAlertNotification): void {
    const mode = this.options.getSettings().workerNotifyMode;
    if (mode === "silent") return;
    this.options.onNotifyHighPriority?.(event);
  }

  /* --------------------- 9. 按 originSessionId 分桶微批回调 --------------------- */

  private clearJobIdleByOrigin(originSessionId: string): void {
    for (const job of this.options.taskStore.listJobs()) {
      if (job.originSessionId === originSessionId) {
        this.jobIdleSince.delete(job.id);
      }
    }
  }

  private clearSessionCallbacks(originSessionId: string): void {
    const timer = this.batchTimersBySession.get(originSessionId);
    if (timer) {
      clearTimeout(timer);
      this.batchTimersBySession.delete(originSessionId);
    }
    this.pendingCallbacksBySession.delete(originSessionId);
    this.retryCountsBySession.delete(originSessionId);
  }

  private scheduleBatchFlush(originSessionId: string, delayMs = this.microBatchMs): void {
    if (this.disposed || this.batchTimersBySession.has(originSessionId)) return;
    const queue = this.pendingCallbacksBySession.get(originSessionId);
    if (!queue || queue.length === 0) return;

    const timer = setTimeout(() => {
      this.batchTimersBySession.delete(originSessionId);
      void this.flushSessionCallbacks(originSessionId);
    }, delayMs);
    timer.unref?.();
    this.batchTimersBySession.set(originSessionId, timer);
  }

  enqueueCallback(event: WorkerCallbackEvent): void {
    const origin = event.originSessionId.trim();
    if (!origin) return;
    let queue = this.pendingCallbacksBySession.get(origin);
    if (!queue) {
      queue = [];
      this.pendingCallbacksBySession.set(origin, queue);
    }
    queue.push(event);
    this.scheduleBatchFlush(origin, this.microBatchMs);
  }

  async flushPendingCallbacks(originSessionId?: string): Promise<boolean> {
    if (this.disposed) return false;
    if (originSessionId) {
      return this.flushSessionCallbacks(originSessionId);
    }
    const sessions = [...this.pendingCallbacksBySession.keys()];
    let anyFlushed = false;
    for (const sid of sessions) {
      const ok = await this.flushSessionCallbacks(sid);
      if (ok) anyFlushed = true;
    }
    return anyFlushed;
  }

  private degradeOrphanedCallbacksToInbox(batch: WorkerCallbackEvent[]): void {
    for (const ev of batch) {
      if (this.reviewedDuringFlush.has(ev.taskId)) continue;
      const task = this.options.taskStore.getTask(ev.taskId);
      if (!task) continue;
      const summary = ev.summary || task.lastSummary || "原编排会话已删除，执行结果直接转入收件箱验收。";
      if (ev.kind === "waiting_input" || ev.kind === "failed") {
        this.upsertTaskAttentionInbox(task, summary, ev.kind === "failed" ? "error" : "warning");
      } else {
        this.upsertTaskReviewInbox(task, summary);
      }
      this.emitInboxNotification({
        title:
          ev.kind === "waiting_input"
            ? `任务等待确认：${task.title}`
            : `任务待验收：${task.title}`,
        body: summary.replace(/\s+/g, " ").slice(0, 140),
        tag: `pi-session-complete:${task.sessionId}`,
        targetPath: `/?session=${encodeURIComponent(task.sessionId)}`,
        sessionId: task.sessionId,
        taskId: task.id,
        ...(task.jobId ? { jobId: task.jobId } : {}),
        reason: ev.kind === "waiting_input" ? "waiting_input" : "ready_for_review",
      });
    }
    this.options.onStateChanged?.();
  }

  private async flushSessionCallbacks(originSessionId: string): Promise<boolean> {
    const queue = this.pendingCallbacksBySession.get(originSessionId);
    if (
      this.disposed ||
      this.flushingSessions.has(originSessionId) ||
      !queue ||
      queue.length === 0
    ) {
      return false;
    }

    this.flushingSessions.add(originSessionId);
    let retryDelayMs: number | null = null;
    const batch = queue.splice(0);
    if (queue.length === 0) {
      this.pendingCallbacksBySession.delete(originSessionId);
    }

    try {
      const message = formatCallbackMessage(batch, (id) => this.options.client.sessionUrl(id));
      this.turnStateBySession.set(originSessionId, {
        callbackActive: true,
        orchestrated: false,
      });

      let deliveredHidden = false;
      if (this.options.deliverHiddenCallback) {
        try {
          deliveredHidden = Boolean(
            await this.options.deliverHiddenCallback(originSessionId, message),
          );
        } catch (error) {
          this.options.onLog?.(
            `[assistant] 无气泡回调投递异常 (${originSessionId})，回退 promptSession：${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          deliveredHidden = false;
        }
      }
      if (deliveredHidden) {
        this.retryCountsBySession.delete(originSessionId);
        this.clearJobIdleByOrigin(originSessionId);
        return true;
      }

      const res = await this.options.client.promptSession(originSessionId, message, "followUp");
      if (!res.ok) {
        this.turnStateBySession.set(originSessionId, {
          callbackActive: false,
          orchestrated: false,
        });
        this.options.onLog?.(
          `[assistant] 回调投递编排会话失败 (${originSessionId})：${res.error ?? res.status}`,
        );
        if (res.circuitOpen) {
          this.stop();
          return false;
        }
        if (res.status === 404) {
          // 原编排会话已被删除 → 降级将结果直接转入收件箱并弹通知，绝不丢结果
          this.retryCountsBySession.delete(originSessionId);
          this.degradeOrphanedCallbacksToInbox(batch);
          return false;
        }

        const remaining = batch.filter((ev) => !this.reviewedDuringFlush.has(ev.taskId));
        const retries = this.retryCountsBySession.get(originSessionId) ?? 0;
        if (remaining.length > 0 && retries < MAX_CALLBACK_RETRIES) {
          const nextRetries = retries + 1;
          this.retryCountsBySession.set(originSessionId, nextRetries);
          const currentQueue = this.pendingCallbacksBySession.get(originSessionId) ?? [];
          this.pendingCallbacksBySession.set(originSessionId, [...remaining, ...currentQueue]);
          retryDelayMs = this.microBatchMs * nextRetries;
        } else {
          this.retryCountsBySession.delete(originSessionId);
          if (remaining.length > 0) {
            this.degradeOrphanedCallbacksToInbox(remaining);
          }
        }
        return false;
      }

      this.retryCountsBySession.delete(originSessionId);
      this.clearJobIdleByOrigin(originSessionId);
      return true;
    } finally {
      for (const ev of batch) {
        this.reviewedDuringFlush.delete(ev.taskId);
      }
      this.flushingSessions.delete(originSessionId);
      const pending = this.pendingCallbacksBySession.get(originSessionId);
      if (
        !this.disposed &&
        pending &&
        pending.length > 0 &&
        !this.options.client.isAuthCircuitOpen()
      ) {
        this.scheduleBatchFlush(originSessionId, retryDelayMs ?? this.microBatchMs);
      }
    }
  }

  /* --------------------- 10. 启动对账 (reconcileOnBoot) --------------------- */

  async reconcileOnBoot(): Promise<BootReconcileResult> {
    const result: BootReconcileResult = {
      checked: 0,
      stillRunning: [],
      completed: [],
      interrupted: [],
      waitingInput: [],
      reconciledJobs: [],
    };

    const candidateTasks = this.options.taskStore
      .listTasks()
      .filter((t) => t.status === "running" || t.status === "waiting_input");
    const candidateJobs = this.options.taskStore
      .listJobs()
      .filter((j) => j.status === "running");
    const candidateJobIds = new Set(candidateJobs.map((j) => j.id));

    result.checked = candidateTasks.length + candidateJobs.length;
    if (result.checked === 0) {
      this.options.stateStore?.patch({ bootReconciledAt: Date.now() });
      return result;
    }

    const snap = await this.readRunningSnapshot();
    if (!snap) return result;

    const runningSet = new Set([...snap.runningSessionIds, ...snap.subagentsActiveSessionIds]);
    const awaitingSet = new Set(snap.awaitingInputSessionIds);

    for (const task of candidateTasks) {
      if (runningSet.has(task.sessionId)) {
        result.stillRunning.push(task.id);
        this.options.taskStore.updateTask(task.id, { status: "running" });
        continue;
      }
      if (awaitingSet.has(task.sessionId)) {
        result.waitingInput.push(task.id);
        const updated =
          this.options.taskStore.updateTask(task.id, { status: "waiting_input" }) ?? task;
        this.upsertTaskAttentionInbox(updated, "重启对账：执行会话仍在等待你的确认或输入。");
        continue;
      }

      const detailRes = await this.options.client.getSessionDetail(task.sessionId, {
        tail: 10,
        tree: "summary",
        deferThinking: true,
        deferMedia: true,
      });
      const lastMsg =
        detailRes.ok && detailRes.data?.messages.length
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
          const updated =
            this.options.taskStore.updateTask(task.id, {
              status: "completed",
              lastSummary: summary,
            }) ?? task;
          this.markTaskStepDone(updated);
        } else {
          const updated =
            this.options.taskStore.updateTask(task.id, {
              status: "ready_for_review",
              lastSummary: summary,
            }) ?? task;
          this.markTaskStepDone(updated);
          let deferToParentJob = false;
          if (updated.jobId) {
            const parentJob = this.options.taskStore.getJob(updated.jobId);
            if (parentJob) {
              const parentHasUnfinishedSteps = parentJob.steps.some(
                (s) => s.status === "pending" || s.status === "running" || s.status === "blocked",
              );
              const hasUnfinishedSibling = this.options.taskStore
                .listTasksByJob(parentJob.id)
                .some(
                  (t) =>
                    t.id !== updated.id &&
                    !isTerminalWorkerStatus(t.status) &&
                    t.status !== "ready_for_review",
                );
              deferToParentJob =
                candidateJobIds.has(parentJob.id) ||
                parentHasUnfinishedSteps ||
                hasUnfinishedSibling ||
                updated.awaitCallback === true;
            }
          }
          if (!deferToParentJob) {
            this.upsertTaskReviewInbox(updated, summary);
          }
        }
        result.completed.push(task.id);
      } else {
        const updated =
          this.options.taskStore.updateTask(task.id, { status: "interrupted" }) ?? task;
        this.upsertTaskAttentionInbox(
          updated,
          "桌面端重启或退出期间执行中断，未自动重跑；请检查现场后决定续推或取消。",
        );
        result.interrupted.push(task.id);
      }
    }

    for (const job of candidateJobs) {
      const freshJob = this.options.taskStore.getJob(job.id);
      if (!freshJob || freshJob.status !== "running") {
        result.reconciledJobs.push(job.id);
        continue;
      }
      if (runningSet.has(freshJob.originSessionId)) {
        continue;
      }
      const children = this.options.taskStore.listTasksByJob(freshJob.id);
      if (children.some((t) => t.status === "running")) {
        continue;
      }
      const hasUnfinishedSteps = freshJob.steps.some(
        (s) => s.status === "pending" || s.status === "running" || s.status === "blocked",
      );
      const hasBlockedOrFailedChild = children.some(
        (t) => t.status === "waiting_input" || t.status === "interrupted" || t.status === "failed",
      );
      const hasUnconsolidatedCallback =
        !freshJob.finalSummary &&
        children.some((t) => t.awaitCallback) &&
        (hasUnfinishedSteps || children.length === 0);
      if (
        awaitingSet.has(freshJob.originSessionId) ||
        hasBlockedOrFailedChild ||
        hasUnfinishedSteps ||
        hasUnconsolidatedCallback
      ) {
        this.options.taskStore.updateJob(freshJob.id, { status: "needs_attention" });
        this.options.inboxStore.upsertByDedupeKey({
          dedupeKey: `job:${freshJob.id}:attention`,
          kind: "task_attention",
          severity: "warning",
          title: `任务需关注：${freshJob.title}`,
          summary: "重启对账：该编排任务单尚有未执行或中断的步骤，请打开编排会话确认续推。",
          externalKey: freshJob.externalKey,
          jobId: freshJob.id,
          scheduleId: freshJob.scheduleId,
          sessionId: freshJob.originSessionId,
        });
        result.reconciledJobs.push(freshJob.id);
      } else {
        const latestWorker = [...children].sort((a, b) => b.updatedAt - a.updatedAt)[0];
        const summary =
          freshJob.finalSummary ||
          latestWorker?.lastSummary ||
          "重启对账：下属任务已在重启前执行结束，请验收。";
        this.options.taskStore.updateJob(freshJob.id, {
          status: "ready_for_review",
          finalSummary: summary,
        });
        this.options.inboxStore.upsertByDedupeKey({
          dedupeKey: `job:${freshJob.id}:review`,
          kind: "task_completed",
          severity: "info",
          title: freshJob.title,
          summary,
          externalKey: freshJob.externalKey,
          jobId: freshJob.id,
          ...(latestWorker ? { taskId: latestWorker.id } : {}),
          ...(freshJob.scheduleId ? { scheduleId: freshJob.scheduleId } : {}),
          sessionId: freshJob.originSessionId,
          ...(latestWorker ? { workerSessionId: latestWorker.sessionId } : {}),
          ...(latestWorker ? { projectRoot: latestWorker.projectRoot } : {}),
          ...(latestWorker?.worktreePath ? { worktreePath: latestWorker.worktreePath } : {}),
          ...(latestWorker?.worktreeBranch ? { worktreeBranch: latestWorker.worktreeBranch } : {}),
        });
        result.reconciledJobs.push(freshJob.id);
      }
    }

    this.options.stateStore?.patch({ bootReconciledAt: Date.now() });
    this.options.onStateChanged?.();

    if (
      result.stillRunning.length > 0 ||
      result.waitingInput.length > 0 ||
      this.activeRunningJobCount() > 0
    ) {
      this.start();
    }
    return result;
  }

  /* --------------------- 11. 同步清理已删除会话历史 & 清空已完成 --------------------- */

  async pruneDeletedHistorySessions(): Promise<{
    removedJobs: number;
    removedTasks: number;
    removedInbox: number;
  }> {
    if (this.pruningHistoryPromise) return this.pruningHistoryPromise;
    const run = this.pruneDeletedHistorySessionsInner().finally(() => {
      this.pruningHistoryPromise = null;
    });
    this.pruningHistoryPromise = run;
    return run;
  }

  private async pruneDeletedHistorySessionsInner(): Promise<{
    removedJobs: number;
    removedTasks: number;
    removedInbox: number;
  }> {
    const empty = { removedJobs: 0, removedTasks: 0, removedInbox: 0 };
    if (
      this.disposed ||
      (typeof this.options.client.isAuthCircuitOpen === "function" &&
        this.options.client.isAuthCircuitOpen()) ||
      typeof this.options.client.listSessions !== "function"
    ) {
      return empty;
    }

    const isDoneJobStatus = (status: TaskJobStatus): boolean =>
      status === "ready_for_review" || isTerminalJobStatus(status);
    const isDoneWorkerStatus = (status: ManagedWorkerStatus): boolean =>
      status === "ready_for_review" || isTerminalWorkerStatus(status);
    const isDoneInboxItem = (item: {
      archived: boolean;
      kind: string;
    }): boolean =>
      item.archived || item.kind === "task_completed" || item.kind === "schedule_report";

    const preTasks = this.options.taskStore.load();
    const preInbox = this.options.inboxStore.load();
    const hasHistory =
      preTasks.jobs.some((j) => isDoneJobStatus(j.status)) ||
      preTasks.tasks.some((t) => isDoneWorkerStatus(t.status)) ||
      preInbox.some((i) => isDoneInboxItem(i));
    if (!hasHistory) return empty;

    const res = await this.options.client.listSessions({ summary: true });
    if (
      !res.ok ||
      !res.data ||
      typeof res.data !== "object" ||
      Array.isArray(res.data) ||
      !Array.isArray((res.data as { sessions?: unknown }).sessions)
    ) {
      return empty;
    }

    const existingIds = new Set<string>();
    for (const row of (res.data as { sessions: unknown[] }).sessions) {
      if (!row || typeof row !== "object" || Array.isArray(row)) continue;
      const id = (row as { id?: unknown }).id;
      if (typeof id === "string" && id.trim()) {
        existingIds.add(id.trim());
      }
    }

    const isValidSid = (sid: string | undefined): sid is string =>
      typeof sid === "string" && Boolean(sid.trim()) && sid.trim() !== "default";

    const freshData = this.options.taskStore.load();
    const freshInbox = this.options.inboxStore.load();

    const activeJobIds = new Set(
      freshData.jobs.filter((j) => !isDoneJobStatus(j.status)).map((j) => j.id),
    );
    const activeTaskIds = new Set(
      freshData.tasks.filter((t) => !isDoneWorkerStatus(t.status)).map((t) => t.id),
    );

    const tasksByJob = new Map<string, ManagedWorkerTask[]>();
    for (const task of freshData.tasks) {
      if (!task.jobId) continue;
      const bucket = tasksByJob.get(task.jobId) ?? [];
      bucket.push(task);
      tasksByJob.set(task.jobId, bucket);
    }

    const removedJobIds = new Set<string>();
    const keptJobs: AssistantTaskJob[] = [];
    for (const job of freshData.jobs) {
      if (!isDoneJobStatus(job.status)) {
        keptJobs.push(job);
        continue;
      }
      const relatedSids = new Set<string>();
      if (isValidSid(job.originSessionId)) relatedSids.add(job.originSessionId.trim());
      for (const child of tasksByJob.get(job.id) ?? []) {
        if (isValidSid(child.sessionId)) relatedSids.add(child.sessionId.trim());
      }
      if (relatedSids.size > 0 && [...relatedSids].every((sid) => !existingIds.has(sid))) {
        removedJobIds.add(job.id);
      } else {
        keptJobs.push(job);
      }
    }

    const removedTaskIds = new Set<string>();
    const keptTasks: ManagedWorkerTask[] = [];
    for (const task of freshData.tasks) {
      if (!isDoneWorkerStatus(task.status)) {
        keptTasks.push(task);
        continue;
      }
      if (task.jobId && removedJobIds.has(task.jobId)) {
        removedTaskIds.add(task.id);
        continue;
      }
      if (
        !(task.jobId && activeJobIds.has(task.jobId)) &&
        isValidSid(task.sessionId) &&
        !existingIds.has(task.sessionId.trim())
      ) {
        removedTaskIds.add(task.id);
        continue;
      }
      keptTasks.push(task);
    }

    if (removedJobIds.size > 0 || removedTaskIds.size > 0) {
      this.options.taskStore.save({ jobs: keptJobs, tasks: keptTasks });
    }

    const keptInbox: typeof freshInbox = [];
    let removedInbox = 0;
    for (const item of freshInbox) {
      if (!isDoneInboxItem(item)) {
        keptInbox.push(item);
        continue;
      }
      if (
        (item.jobId && removedJobIds.has(item.jobId)) ||
        (item.taskId && removedTaskIds.has(item.taskId))
      ) {
        removedInbox += 1;
        continue;
      }
      if (
        !(item.jobId && activeJobIds.has(item.jobId)) &&
        !(item.taskId && activeTaskIds.has(item.taskId))
      ) {
        const relatedSids = new Set<string>();
        if (isValidSid(item.sessionId)) relatedSids.add(item.sessionId.trim());
        if (isValidSid(item.workerSessionId)) relatedSids.add(item.workerSessionId.trim());
        if (relatedSids.size > 0 && [...relatedSids].every((sid) => !existingIds.has(sid))) {
          removedInbox += 1;
          continue;
        }
      }
      keptInbox.push(item);
    }

    if (removedInbox > 0) {
      this.options.inboxStore.save(keptInbox);
    }

    const removedJobs = removedJobIds.size;
    const removedTasks = removedTaskIds.size;
    if (removedJobs > 0 || removedTasks > 0 || removedInbox > 0) {
      this.options.onStateChanged?.();
      this.options.onLog?.(
        `[assistant] 已自动清理已删除会话对应的历史记录：jobs=${removedJobs} tasks=${removedTasks} inbox=${removedInbox}`,
      );
    }
    return { removedJobs, removedTasks, removedInbox };
  }

  clearFinishedHistory(): {
    removedJobs: number;
    removedTasks: number;
    removedInbox: number;
  } {
    const isDoneJobStatus = (status: TaskJobStatus): boolean =>
      status === "ready_for_review" || isTerminalJobStatus(status);
    const isDoneWorkerStatus = (status: ManagedWorkerStatus): boolean =>
      status === "ready_for_review" || isTerminalWorkerStatus(status);
    const isDoneInboxItem = (item: {
      archived: boolean;
      kind: string;
    }): boolean =>
      item.archived || item.kind === "task_completed" || item.kind === "schedule_report";

    const data = this.options.taskStore.load();
    const inbox = this.options.inboxStore.load();

    const activeJobIds = new Set(
      data.jobs.filter((j) => !isDoneJobStatus(j.status)).map((j) => j.id),
    );
    const keptJobs = data.jobs.filter((j) => !isDoneJobStatus(j.status));
    const keptTasks = data.tasks.filter(
      (t) => !isDoneWorkerStatus(t.status) || Boolean(t.jobId && activeJobIds.has(t.jobId)),
    );
    const keptTaskIds = new Set(keptTasks.map((t) => t.id));
    const keptInbox = inbox.filter((i) => {
      if (isDoneInboxItem(i)) return false;
      if (i.jobId && !activeJobIds.has(i.jobId)) return false;
      if (i.taskId && !keptTaskIds.has(i.taskId)) return false;
      return true;
    });

    const removedJobs = data.jobs.length - keptJobs.length;
    const removedTasks = data.tasks.length - keptTasks.length;
    const removedInbox = inbox.length - keptInbox.length;

    if (removedJobs > 0 || removedTasks > 0) {
      this.options.taskStore.save({ jobs: keptJobs, tasks: keptTasks });
    }
    if (removedInbox > 0) {
      this.options.inboxStore.save(keptInbox);
    }
    if (removedJobs > 0 || removedTasks > 0 || removedInbox > 0) {
      this.options.onStateChanged?.();
    }
    return { removedJobs, removedTasks, removedInbox };
  }

  async deleteDoneRecord(params: {
    jobId?: string;
    taskId?: string;
    itemId?: string;
    deleteSessions?: boolean;
  }): Promise<{
    ok: boolean;
    deletedSessionIds: string[];
    failedSessionIds: string[];
    message?: string;
    error?: string;
  }> {
    const isDoneJobStatus = (status: TaskJobStatus): boolean =>
      status === "ready_for_review" || isTerminalJobStatus(status);
    const isDoneWorkerStatus = (status: ManagedWorkerStatus): boolean =>
      status === "ready_for_review" || isTerminalWorkerStatus(status);
    const isValidSid = (sid: string | undefined): sid is string =>
      typeof sid === "string" && Boolean(sid.trim()) && sid.trim() !== "default";

    const data = this.options.taskStore.load();
    const inbox = this.options.inboxStore.load();

    const targetJobId = params.jobId?.trim() || "";
    const targetTaskId = params.taskId?.trim() || "";
    const targetItemId = params.itemId?.trim() || "";

    const targetJob = targetJobId ? data.jobs.find((j) => j.id === targetJobId) ?? null : null;
    const targetTask = targetTaskId ? data.tasks.find((t) => t.id === targetTaskId) ?? null : null;
    const targetItem = targetItemId ? inbox.find((i) => i.id === targetItemId) ?? null : null;

    if (!targetJob && !targetTask && !targetItem) {
      return {
        ok: false,
        deletedSessionIds: [],
        failedSessionIds: [],
        error: "未找到要删除的已完成记录",
      };
    }

    if (targetJob && !isDoneJobStatus(targetJob.status)) {
      return {
        ok: false,
        deletedSessionIds: [],
        failedSessionIds: [],
        error: "该任务仍在进行中，请先中止后再删除",
      };
    }
    if (!targetJob && targetTask && !isDoneWorkerStatus(targetTask.status)) {
      return {
        ok: false,
        deletedSessionIds: [],
        failedSessionIds: [],
        error: "该任务仍在进行中，请先中止后再删除",
      };
    }

    const removedJobIds = new Set<string>();
    const removedTaskIds = new Set<string>();
    const candidateSids = new Set<string>();

    if (targetJob) {
      removedJobIds.add(targetJob.id);
      if (isValidSid(targetJob.originSessionId)) candidateSids.add(targetJob.originSessionId.trim());
      for (const child of data.tasks) {
        if (child.jobId === targetJob.id) {
          removedTaskIds.add(child.id);
          if (isValidSid(child.sessionId)) candidateSids.add(child.sessionId.trim());
        }
      }
    } else if (targetTask) {
      removedTaskIds.add(targetTask.id);
      if (isValidSid(targetTask.sessionId)) candidateSids.add(targetTask.sessionId.trim());
    }

    const keptJobs = data.jobs.filter((j) => !removedJobIds.has(j.id));
    const keptTasks = data.tasks.filter((t) => !removedTaskIds.has(t.id));

    const keptInbox: typeof inbox = [];
    for (const item of inbox) {
      const matched =
        (targetItemId && item.id === targetItemId) ||
        (item.jobId ? removedJobIds.has(item.jobId) : false) ||
        (item.taskId ? removedTaskIds.has(item.taskId) : false);
      if (matched) {
        if (isValidSid(item.sessionId)) candidateSids.add(item.sessionId.trim());
        if (isValidSid(item.workerSessionId)) candidateSids.add(item.workerSessionId.trim());
        continue;
      }
      keptInbox.push(item);
    }

    if (removedJobIds.size > 0 || removedTaskIds.size > 0) {
      this.options.taskStore.save({ jobs: keptJobs, tasks: keptTasks });
    }
    if (keptInbox.length !== inbox.length) {
      this.options.inboxStore.save(keptInbox);
    }

    // 保护仍被其他未删除记录引用的会话 ID
    const referencedSids = new Set<string>();
    for (const j of keptJobs) {
      if (isValidSid(j.originSessionId)) referencedSids.add(j.originSessionId.trim());
    }
    for (const t of keptTasks) {
      if (isValidSid(t.sessionId)) referencedSids.add(t.sessionId.trim());
    }
    for (const i of keptInbox) {
      if (isValidSid(i.sessionId)) referencedSids.add(i.sessionId.trim());
      if (isValidSid(i.workerSessionId)) referencedSids.add(i.workerSessionId.trim());
    }

    const deletedSessionIds: string[] = [];
    const failedSessionIds: string[] = [];
    if (params.deleteSessions !== false && typeof this.options.client.deleteSession === "function") {
      for (const sid of candidateSids) {
        if (referencedSids.has(sid)) continue;
        try {
          const delRes = await this.options.client.deleteSession(sid);
          if (delRes.ok || delRes.status === 404) {
            deletedSessionIds.push(sid);
          } else {
            failedSessionIds.push(sid);
            this.options.onLog?.(
              `[assistant] 同步删除会话失败 ${sid}：${delRes.error ?? delRes.status}`,
            );
          }
        } catch (error) {
          failedSessionIds.push(sid);
          this.options.onLog?.(
            `[assistant] 同步删除会话异常 ${sid}：${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }

    this.options.onStateChanged?.();
    return {
      ok: true,
      deletedSessionIds,
      failedSessionIds,
      message:
        failedSessionIds.length > 0
          ? "已删除任务记录（部分原对话未能同步删除，可稍后在左侧手动删除）"
          : "已删除任务及关联对话",
    };
  }
}
