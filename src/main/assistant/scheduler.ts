/**
 * 主进程常驻定时任务调度器 AssistantScheduler（PLAN-06）。
 *
 * 特点：
 *  - 使用纯 JS 依赖 croner（零原生模块），支持周期 5 字段 cron 与一次性 once 触发；
 *  - 单任务互斥锁（Overlap Guard）防重叠触发 + AbortController 超时强杀 + Missed-Fire 串行补跑；
 *  - ask 权限模式下自动追加 [无头运行约束(ask)] 只读保护，防止无头会话卡入 awaitingInput；
 *  - 首轮结束智能分流：
 *      1) 创建了 running Job 或派发了 awaitCallback=true 活跃子任务 → 留存为 [编排·定时] 串行编排会话，开启自动压缩；
 *      2) 纯巡检汇总或仅派发独立自闭环任务 → 立即归档临时会话（[NO_ALERT] 静默 / 独立派单免冗余卡片 / 巡检报告入收件箱）。
 *
 * 注意：本模块不 import electron，可被回归脚本使用 mock PiWebClient 直接验证。
 */

import { randomUUID } from "node:crypto";
import { Cron } from "croner";
import {
  isBusyAgentState,
  type PiWebClient,
  type RunningSnapshotResponse,
} from "./pi-web-client.ts";
import type {
  AssistantInboxStore,
  AssistantScheduleStore,
  AssistantTaskStore,
} from "./stores.ts";
import {
  DEFAULT_SCHEDULE_TIMEOUT_MS,
  SCHEDULE_NO_ALERT_MARKER,
  type AssistantModelOverride,
  type AssistantSchedule,
  type AssistantScheduleKind,
  type AssistantScheduleNotifyMode,
  type AssistantSchedulePreviewInput,
  type AssistantSchedulePreviewResult,
  type AssistantSettings,
} from "./types.ts";
import type { SharedRunningSnapshotLike } from "./worker-monitor.ts";

const DEFAULT_POLL_INTERVAL_MS = 1_500;
const DEFAULT_SHARED_MAX_AGE_MS = 2_000;
const MAX_SUMMARY_CHARS = 2_000;
const MAX_ONCE_DELAY_SECONDS = 365 * 24 * 60 * 60;
const MAX_TIMEOUT_CHUNK_MS = 2_000_000_000;

export const SILENT_HEARTBEAT_PROMPT_SUFFIX = [
  "",
  `[静默巡检约定] 若本次检查一切正常、没有需要用户知晓或处理的异常，请直接回复 ${SCHEDULE_NO_ALERT_MARKER}；仅当发现异常、风险或需汇报事项时，输出简明结论（此时切勿包含 ${SCHEDULE_NO_ALERT_MARKER}）。`,
].join("\n");

export const ASK_HEADLESS_PROMPT_SUFFIX = [
  "",
  "[无头运行约束(ask)] 当前处于每次确认（ask）权限模式，无头定时会话无人值守：仅允许执行只读检查与方案分析并直接输出报告结论（由宿主写入收件箱），不要调用 task_dispatch 等需人工交互审批的写工具。",
].join("\n");

const SILENT_MARKER_NEGATION_RE =
  /(?:不(?:能|应|会|可|返回|输出|属于|符合|适用)?|非|勿|未|不是|并非|(?:do\s+not|don't|not|no|never|without|cannot|can't|avoid)(?:\s+[a-z]+){0,2})\s*[`"'“”‘’]*\[NO_ALERT\]/i;

export function isSilentNoAlertOutput(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (!trimmed.toUpperCase().includes(SCHEDULE_NO_ALERT_MARKER)) return false;
  if (SILENT_MARKER_NEGATION_RE.test(trimmed)) return false;

  const residual = trimmed.replace(/[`"'“”‘’]*\[NO_ALERT\][`"'“”‘’]*/gi, "").trim();
  if (residual.length > 100) return false;
  const nonEmptyLines = residual
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
  return nonEmptyLines.length <= 2;
}

export interface ScheduleNotificationEvent {
  title: string;
  body: string;
  tag: string;
  targetPath: string;
  scheduleId: string;
  sessionId: string | null;
  status: "ok" | "failed" | "timeout";
}

export interface ScheduleRunOutcome {
  ok: boolean;
  scheduleId: string;
  status: "ok" | "failed" | "timeout" | "skipped" | "silent";
  sessionId: string | null;
  retainedOrchestrator?: boolean;
  summary?: string;
  skipped?: boolean;
  error?: string;
}

export interface AssistantSchedulerOptions {
  client: PiWebClient;
  scheduleStore: AssistantScheduleStore;
  taskStore?: AssistantTaskStore;
  inboxStore?: AssistantInboxStore;
  workspaceDir: string;
  getSettings: () => AssistantSettings;
  getSharedRunningSnapshot?: () => SharedRunningSnapshotLike | null;
  getPendingApprovalSummary?: (sessionId: string) => string | null;
  onRetainOrchestrator?: () => void;
  onNotify?: (event: ScheduleNotificationEvent) => void;
  onStateChanged?: () => void;
  onLog?: (message: string) => void;
  pollIntervalMs?: number;
  sharedSnapshotMaxAgeMs?: number;
  now?: () => number;
}

interface ActiveScheduleRun {
  scheduleId: string;
  abortController: AbortController;
  sessionId: string | null;
  timedOut: boolean;
  abortedByDispose: boolean;
  abortSent: boolean;
  timeoutTimer: ReturnType<typeof setTimeout> | null;
}

function formatDateIso(date: Date): string {
  const y = String(date.getFullYear());
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function truncateSummary(text: string): string {
  const cleaned = text.trim();
  if (cleaned.length <= MAX_SUMMARY_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_SUMMARY_CHARS)}…（已截断）`;
}

function waitWithSignal(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolvePromise) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolvePromise(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolvePromise(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function validateCronExpression(
  cron: string,
  fromDate?: Date,
): { valid: true; nextRunAt: number | null } | { valid: false; error: string } {
  const trimmed = cron.trim();
  if (!trimmed) {
    return { valid: false, error: "cron 表达式不能为空" };
  }
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) {
    return { valid: false, error: `cron 必须为标准 5 字段表达式（当前 ${fields.length} 字段）` };
  }
  let probe: Cron | null = null;
  try {
    probe = new Cron(trimmed, { paused: true });
    const next = probe.nextRun(fromDate);
    return { valid: true, nextRunAt: next ? next.getTime() : null };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { valid: false, error: `无效的 cron 表达式：${msg}` };
  } finally {
    probe?.stop();
  }
}

export function computeNextRunAt(cron: string, fromDate?: Date): number | null {
  const res = validateCronExpression(cron, fromDate);
  return res.valid ? res.nextRunAt : null;
}

export function resolveOnceRunAt(
  input: { runAt?: unknown; delaySeconds?: unknown },
  nowMs = Date.now(),
): { valid: true; runAt: number } | { valid: false; error: string } {
  if (input.delaySeconds !== undefined && input.delaySeconds !== null && input.delaySeconds !== "") {
    const sec = Number(input.delaySeconds);
    if (!Number.isFinite(sec) || sec <= 0 || sec > MAX_ONCE_DELAY_SECONDS) {
      return { valid: false, error: "delaySeconds 必须为大于 0 且不超过 1 年的秒数" };
    }
    return { valid: true, runAt: Math.round(nowMs + sec * 1000) };
  }
  if (input.runAt !== undefined && input.runAt !== null && input.runAt !== "") {
    const ts =
      typeof input.runAt === "number"
        ? input.runAt
        : typeof input.runAt === "string"
          ? /^\d+$/.test(input.runAt.trim())
            ? Number(input.runAt.trim())
            : Date.parse(input.runAt.trim())
          : Number.NaN;
    if (!Number.isFinite(ts) || ts <= 0) {
      return { valid: false, error: "无效的 runAt 时间戳或 ISO 日期时间字符串" };
    }
    return { valid: true, runAt: Math.trunc(ts) };
  }
  return { valid: false, error: "一次性定时任务（kind=once）必须提供 delaySeconds 或 runAt" };
}

export function previewScheduleTrigger(
  input: AssistantSchedulePreviewInput,
  nowMs = Date.now(),
): AssistantSchedulePreviewResult {
  const kind: AssistantScheduleKind =
    input.kind === "once" ||
    (input.kind !== "cron" && (input.delaySeconds !== undefined || input.runAt !== undefined))
      ? "once"
      : "cron";
  if (kind === "once") {
    const res = resolveOnceRunAt(input, nowMs);
    if (!res.valid) return { valid: false, nextRunAt: null, error: res.error };
    if (res.runAt <= nowMs) {
      return { valid: false, nextRunAt: null, error: "一次性任务的触发时间必须晚于当前时间" };
    }
    return { valid: true, nextRunAt: res.runAt };
  }
  const res = validateCronExpression(input.cron ?? "", new Date(nowMs));
  return res.valid
    ? { valid: true, nextRunAt: res.nextRunAt }
    : { valid: false, nextRunAt: null, error: res.error };
}

export interface PrepareScheduleUpsertInput {
  id?: string;
  name?: string;
  kind?: AssistantScheduleKind;
  cron?: string;
  runAt?: unknown;
  delaySeconds?: unknown;
  notifyOn?: AssistantScheduleNotifyMode;
  prompt?: string;
  enabled?: boolean;
  timeoutMs?: number;
  missedPolicy?: "skip" | "run-once";
  model?: AssistantModelOverride | null;
}

/** 统一构造并校验 cron / once 定时任务（供 AssistantService 与 ControlServer 共用） */
export function prepareScheduleUpsert(params: {
  input: PrepareScheduleUpsertInput;
  existing?: AssistantSchedule | null;
  nowMs?: number;
}): { ok: true; schedule: AssistantSchedule } | { ok: false; error: string } {
  const { input, existing } = params;
  const nowMs = params.nowMs ?? Date.now();
  const id =
    typeof input.id === "string" && input.id.trim()
      ? input.id.trim()
      : existing?.id || `sched-${randomUUID().slice(0, 8)}`;
  const kind: AssistantScheduleKind =
    input.kind === "once" || input.kind === "cron"
      ? input.kind
      : input.delaySeconds !== undefined || input.runAt !== undefined
        ? "once"
        : typeof input.cron === "string" && input.cron.trim()
          ? "cron"
          : existing?.kind ?? "cron";
  const name =
    typeof input.name === "string" && input.name.trim()
      ? input.name.trim()
      : existing?.name || id;

  const hasPromptInput = typeof input.prompt === "string";
  const prompt = hasPromptInput ? input.prompt!.trim() : existing?.prompt?.trim() ?? "";
  if (!prompt) {
    return { ok: false, error: "请填写任务提示词" };
  }

  const enabled = typeof input.enabled === "boolean" ? input.enabled : existing?.enabled ?? true;
  const notifyOn: AssistantScheduleNotifyMode | undefined =
    input.notifyOn === "alert-only" || input.notifyOn === "always"
      ? input.notifyOn
      : existing?.notifyOn;
  const model = input.model !== undefined ? input.model : existing?.model;
  const timeoutMs =
    typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs)
      ? input.timeoutMs
      : existing?.timeoutMs ?? DEFAULT_SCHEDULE_TIMEOUT_MS;
  const missedPolicy: "skip" | "run-once" =
    input.missedPolicy === "run-once"
      ? "run-once"
      : input.missedPolicy === "skip"
        ? "skip"
        : existing?.missedPolicy ?? (kind === "once" ? "run-once" : "skip");

  if (kind === "once") {
    const hasOnceInput = input.delaySeconds !== undefined || input.runAt !== undefined;
    let runAt: number;
    if (hasOnceInput) {
      const resolved = resolveOnceRunAt(
        { delaySeconds: input.delaySeconds, runAt: input.runAt },
        nowMs,
      );
      if (!resolved.valid) return { ok: false, error: resolved.error };
      if (enabled && resolved.runAt <= nowMs) {
        return { ok: false, error: "一次性任务的触发时间必须晚于当前时间" };
      }
      runAt = resolved.runAt;
    } else if (existing?.kind === "once" && typeof existing.runAt === "number") {
      if (enabled && existing.runAt <= nowMs) {
        return { ok: false, error: "该一次性任务的触发时间已过，请重新设置延时或时间后再启用" };
      }
      runAt = existing.runAt;
    } else {
      return { ok: false, error: "一次性定时任务（kind=once）必须提供 delaySeconds 或 runAt" };
    }

    return {
      ok: true,
      schedule: {
        id,
        name,
        kind: "once",
        cron: "",
        runAt,
        ...(notifyOn ? { notifyOn } : {}),
        prompt,
        enabled,
        timeoutMs,
        missedPolicy,
        ...(model !== undefined ? { model } : {}),
        ...(existing?.lastRunAt !== undefined ? { lastRunAt: existing.lastRunAt } : {}),
        ...(existing?.lastStatus !== undefined ? { lastStatus: existing.lastStatus } : {}),
        ...(enabled ? { nextRunAt: runAt } : {}),
      },
    };
  }

  const cron =
    typeof input.cron === "string" ? input.cron.trim() : existing?.cron?.trim() ?? "";
  if (!cron) {
    return { ok: false, error: "cron 表达式不能为空" };
  }
  const cronCheck = validateCronExpression(cron, new Date(nowMs));
  if (!cronCheck.valid) {
    return { ok: false, error: cronCheck.error };
  }

  return {
    ok: true,
    schedule: {
      id,
      name,
      cron,
      ...(notifyOn ? { notifyOn } : {}),
      prompt,
      enabled,
      timeoutMs,
      missedPolicy,
      ...(model !== undefined ? { model } : {}),
      ...(existing?.lastRunAt !== undefined ? { lastRunAt: existing.lastRunAt } : {}),
      ...(existing?.lastStatus !== undefined ? { lastStatus: existing.lastStatus } : {}),
      ...(enabled && cronCheck.nextRunAt ? { nextRunAt: cronCheck.nextRunAt } : {}),
    },
  };
}

export class AssistantScheduler {
  private readonly options: AssistantSchedulerOptions;
  private readonly pollIntervalMs: number;
  private readonly sharedSnapshotMaxAgeMs: number;
  private readonly now: () => number;

  private readonly jobs = new Map<string, Cron>();
  private readonly onceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly runningRuns = new Map<string, ActiveScheduleRun>();
  private readonly inFlightPromises = new Set<Promise<unknown>>();
  private readonly pendingAbortPromises = new Set<Promise<unknown>>();
  private missedQueue: string[] = [];
  private drainingMissed = false;
  private started = false;
  private disposed = false;

  constructor(options: AssistantSchedulerOptions) {
    this.options = options;
    this.pollIntervalMs = Math.max(10, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.sharedSnapshotMaxAgeMs = Math.max(
      50,
      options.sharedSnapshotMaxAgeMs ?? DEFAULT_SHARED_MAX_AGE_MS,
    );
    this.now = options.now ?? (() => Date.now());
  }

  isStarted(): boolean {
    return this.started;
  }

  activeRunCount(): number {
    return this.runningRuns.size;
  }

  isRunning(scheduleId: string): boolean {
    return this.runningRuns.has(scheduleId);
  }

  start(): void {
    if (this.disposed || this.started) return;
    this.started = true;
    this.syncSchedules({ checkMissed: true });
  }

  private clearScheduledTriggers(): void {
    for (const job of this.jobs.values()) {
      try {
        job.stop();
      } catch {
        // ignore
      }
    }
    this.jobs.clear();
    for (const timer of this.onceTimers.values()) {
      clearTimeout(timer);
    }
    this.onceTimers.clear();
  }

  stop(): void {
    this.started = false;
    this.missedQueue = [];
    this.clearScheduledTriggers();
  }

  private trackAbortSession(sessionId: string): void {
    const p = this.options.client.abortSession(sessionId).catch(() => null);
    this.pendingAbortPromises.add(p);
    void p.finally(() => this.pendingAbortPromises.delete(p));
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    for (const run of this.runningRuns.values()) {
      run.abortedByDispose = true;
      if (run.timeoutTimer !== null) {
        clearTimeout(run.timeoutTimer);
        run.timeoutTimer = null;
      }
      run.abortController.abort();
      if (run.sessionId && !run.abortSent) {
        run.abortSent = true;
        this.trackAbortSession(run.sessionId);
      }
    }
  }

  async shutdown(timeoutMs = 1_500): Promise<void> {
    this.dispose();
    const pending = [...this.pendingAbortPromises, ...this.inFlightPromises];
    if (pending.length === 0) return;
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.max(50, timeoutMs));
        timer.unref?.();
      }),
    ]);
  }

  sync(): void {
    if (!this.started || this.disposed) return;
    this.syncSchedules({ checkMissed: false });
  }

  recheckMissed(): void {
    if (!this.started || this.disposed) return;
    this.syncSchedules({ checkMissed: true });
  }

  private syncSchedules(params: { checkMissed: boolean }): void {
    this.clearScheduledTriggers();

    if (!this.started || this.disposed) return;

    const nowMs = this.now();
    const nowDate = new Date(nowMs);
    const list = this.options.scheduleStore.list();
    let changed = false;

    for (const schedule of list) {
      if (!schedule.enabled) {
        if (schedule.nextRunAt !== undefined) {
          schedule.nextRunAt = undefined;
          changed = true;
        }
        continue;
      }

      if (schedule.kind === "once") {
        const targetAt = schedule.runAt ?? schedule.nextRunAt;
        if (typeof targetAt !== "number" || !Number.isFinite(targetAt) || targetAt <= 0) {
          schedule.enabled = false;
          schedule.nextRunAt = undefined;
          changed = true;
          continue;
        }

        if (targetAt <= nowMs) {
          if (params.checkMissed) {
            if (schedule.missedPolicy === "run-once") {
              schedule.nextRunAt = targetAt;
              if (!this.missedQueue.includes(schedule.id)) {
                this.missedQueue.push(schedule.id);
              }
              changed = true;
              this.options.onLog?.(
                `[assistant] 一次性定时任务 ${schedule.name} (${schedule.id}) 错过触发时间，已加入串行补跑队列`,
              );
            } else {
              schedule.enabled = false;
              schedule.nextRunAt = undefined;
              schedule.lastStatus = "skipped";
              changed = true;
              this.options.onLog?.(
                `[assistant] 一次性定时任务 ${schedule.name} (${schedule.id}) 错过触发时间，按 skip 策略停用`,
              );
            }
          } else {
            if (this.runningRuns.has(schedule.id) || this.missedQueue.includes(schedule.id)) {
              continue;
            }
            const scheduleId = schedule.id;
            const timer = setTimeout(() => {
              this.onceTimers.delete(scheduleId);
              void this.onOnceTick(scheduleId);
            }, 10);
            timer.unref?.();
            this.onceTimers.set(scheduleId, timer);
          }
          continue;
        }

        if (schedule.nextRunAt !== targetAt) {
          schedule.nextRunAt = targetAt;
          changed = true;
        }
        const delay = targetAt - nowMs;
        const scheduleId = schedule.id;
        if (delay > MAX_TIMEOUT_CHUNK_MS) {
          const timer = setTimeout(() => {
            this.onceTimers.delete(scheduleId);
            this.sync();
          }, MAX_TIMEOUT_CHUNK_MS);
          timer.unref?.();
          this.onceTimers.set(scheduleId, timer);
        } else {
          const timer = setTimeout(() => {
            this.onceTimers.delete(scheduleId);
            void this.onOnceTick(scheduleId);
          }, delay);
          timer.unref?.();
          this.onceTimers.set(scheduleId, timer);
        }
        continue;
      }

      const check = validateCronExpression(schedule.cron, nowDate);
      if (!check.valid) {
        this.options.onLog?.(
          `[assistant] 跳过无效定时任务 ${schedule.id} (${schedule.cron})：${check.error}`,
        );
        continue;
      }

      const freshNext = check.nextRunAt ?? undefined;
      const wasMissed =
        params.checkMissed &&
        typeof schedule.nextRunAt === "number" &&
        schedule.nextRunAt <= nowMs;

      if (wasMissed) {
        schedule.nextRunAt = freshNext;
        changed = true;
        if (schedule.missedPolicy === "run-once") {
          if (!this.missedQueue.includes(schedule.id)) {
            this.missedQueue.push(schedule.id);
          }
          this.options.onLog?.(
            `[assistant] 定时任务 ${schedule.name} (${schedule.id}) 错过触发时间，已加入串行补跑队列（最多 1 次）`,
          );
        } else {
          schedule.lastStatus = "skipped";
          this.options.onLog?.(
            `[assistant] 定时任务 ${schedule.name} (${schedule.id}) 错过触发时间，按 skip 策略推进至下次触发`,
          );
        }
      } else if (schedule.nextRunAt !== freshNext) {
        schedule.nextRunAt = freshNext;
        changed = true;
      }

      const scheduleId = schedule.id;
      try {
        const job = new Cron(
          schedule.cron,
          { unref: true, protect: false },
          () => {
            void this.onCronTick(scheduleId);
          },
        );
        this.jobs.set(scheduleId, job);
      } catch (error) {
        this.options.onLog?.(
          `[assistant] 注册定时任务失败 ${scheduleId}：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (changed) {
      this.options.scheduleStore.save(list);
    }

    if (this.missedQueue.length > 0) {
      void this.drainMissedQueue();
    }
  }

  private async drainMissedQueue(): Promise<void> {
    if (this.drainingMissed) return;
    this.drainingMissed = true;
    try {
      while (this.started && !this.disposed && this.missedQueue.length > 0) {
        const scheduleId = this.missedQueue.shift();
        if (!scheduleId) continue;
        const schedule = this.options.scheduleStore.get(scheduleId);
        if (!schedule || !schedule.enabled) continue;
        await this.executeSchedule(schedule, "missed");
      }
    } finally {
      this.drainingMissed = false;
    }
  }

  private async onCronTick(scheduleId: string): Promise<void> {
    if (!this.started || this.disposed) return;
    const schedule = this.options.scheduleStore.get(scheduleId);
    if (!schedule || !schedule.enabled) return;
    await this.executeSchedule(schedule, "cron");
  }

  private async onOnceTick(scheduleId: string): Promise<void> {
    if (!this.started || this.disposed) return;
    const schedule = this.options.scheduleStore.get(scheduleId);
    if (!schedule || !schedule.enabled) return;
    await this.executeSchedule(schedule, "once");
  }

  async runNow(scheduleId: string): Promise<ScheduleRunOutcome> {
    const schedule = this.options.scheduleStore.get(scheduleId);
    if (!schedule) {
      return {
        ok: false,
        scheduleId,
        status: "failed",
        sessionId: null,
        error: `未找到定时任务：${scheduleId}`,
      };
    }
    return this.executeSchedule(schedule, "manual");
  }

  triggerNow(scheduleId: string): {
    ok: boolean;
    skipped?: boolean;
    message?: string;
    error?: string;
  } {
    const schedule = this.options.scheduleStore.get(scheduleId);
    if (!schedule) {
      return { ok: false, error: `未找到定时任务：${scheduleId}` };
    }
    if (this.runningRuns.has(schedule.id)) {
      return {
        ok: false,
        skipped: true,
        error: `定时任务「${schedule.name}」正在执行中，已跳过重叠触发`,
      };
    }
    if (this.options.client.isAuthCircuitOpen()) {
      return {
        ok: false,
        error: "pi-web 鉴权已熔断，暂无法执行定时任务",
      };
    }
    void this.executeSchedule(schedule, "manual");
    return {
      ok: true,
      message: `已在后台触发定时任务「${schedule.name}」(${schedule.id})，完成后将自动归档并写入桌面任务收件箱。`,
    };
  }

  private executeSchedule(
    schedule: AssistantSchedule,
    trigger: "cron" | "once" | "missed" | "manual",
  ): Promise<ScheduleRunOutcome> {
    const task = this.executeScheduleInner(schedule, trigger);
    this.inFlightPromises.add(task);
    void task.finally(() => this.inFlightPromises.delete(task));
    return task;
  }

  private async executeScheduleInner(
    schedule: AssistantSchedule,
    trigger: "cron" | "once" | "missed" | "manual",
  ): Promise<ScheduleRunOutcome> {
    if (this.disposed) {
      return {
        ok: false,
        scheduleId: schedule.id,
        status: "skipped",
        sessionId: null,
        skipped: true,
        error: "调度器已销毁",
      };
    }

    if (this.runningRuns.has(schedule.id)) {
      this.options.onLog?.(
        `[assistant] 跳过重叠触发的定时任务 ${schedule.name} (${schedule.id}, trigger=${trigger})`,
      );
      return {
        ok: false,
        scheduleId: schedule.id,
        status: "skipped",
        sessionId: null,
        skipped: true,
        error: "该定时任务上一次执行尚未结束，已跳过本次重叠触发",
      };
    }

    const startedAt = this.now();
    if (this.options.client.isAuthCircuitOpen()) {
      this.persistScheduleResult(schedule.id, startedAt, "failed", {
        trigger,
        abortedByDispose: false,
      });
      return {
        ok: false,
        scheduleId: schedule.id,
        status: "failed",
        sessionId: null,
        error: "pi-web 鉴权已熔断",
      };
    }

    const abortController = new AbortController();
    const run: ActiveScheduleRun = {
      scheduleId: schedule.id,
      abortController,
      sessionId: null,
      timedOut: false,
      abortedByDispose: false,
      abortSent: false,
      timeoutTimer: null,
    };
    this.runningRuns.set(schedule.id, run);
    this.options.onStateChanged?.();

    const requestAbort = (): void => {
      if (run.sessionId && !run.abortSent) {
        run.abortSent = true;
        void this.options.client.abortSession(run.sessionId);
      }
    };

    run.timeoutTimer = setTimeout(() => {
      run.timedOut = true;
      abortController.abort();
      requestAbort();
    }, Math.max(10, schedule.timeoutMs));
    run.timeoutTimer.unref?.();

    let sessionId: string | null = null;
    let status: "ok" | "failed" | "timeout" = "failed";
    let summary = "";
    let errorMessage: string | undefined;
    let retainedOrchestrator = false;

    try {
      const settings = this.options.getSettings();
      let effectivePrompt = schedule.prompt;
      if (schedule.notifyOn === "alert-only") {
        effectivePrompt = `${effectivePrompt}${SILENT_HEARTBEAT_PROMPT_SUFFIX}`;
      }
      if (settings.permissionMode === "ask") {
        effectivePrompt = `${effectivePrompt}${ASK_HEADLESS_PROMPT_SUFFIX}`;
      }
      const modelOverride = schedule.model !== undefined ? schedule.model : settings.model;

      const createRes = await this.options.client.createAndPromptSession(
        {
          cwd: this.options.workspaceDir,
          message: effectivePrompt,
          ...(modelOverride
            ? { provider: modelOverride.provider, modelId: modelOverride.modelId }
            : {}),
          ...(modelOverride?.thinkingLevel ? { thinkingLevel: modelOverride.thinkingLevel } : {}),
        },
        { signal: abortController.signal },
      );

      if (createRes.data?.sessionId) {
        sessionId = createRes.data.sessionId;
        run.sessionId = sessionId;
      }

      if (run.timedOut) {
        requestAbort();
        status = "timeout";
        errorMessage = `执行超时（超过 ${Math.round(schedule.timeoutMs / 1000)}s），已强制中止`;
      } else if (run.abortedByDispose) {
        requestAbort();
        status = "failed";
        errorMessage = "应用退出，定时任务已中止";
      } else if (!createRes.ok || !sessionId) {
        status = "failed";
        errorMessage = createRes.error ?? "创建定时任务会话失败";
        if (createRes.circuitOpen) {
          this.stop();
        }
      } else {
        await this.options.client.renameSession(sessionId, `[定时] ${schedule.name}`);
        const waitRes = await this.waitForSessionDone(sessionId, startedAt, run);
        status = waitRes.status;
        summary = waitRes.summary ?? "";
        errorMessage = waitRes.error;
      }

      // 首轮正常结束时检查是否需要升级留存为串行编排会话
      if (!run.abortedByDispose && status === "ok" && sessionId && this.options.taskStore) {
        const hasCallbackChildren = this.options.taskStore.hasAwaitingCallbackChildren(sessionId);
        const existingActiveJob = this.options.taskStore.findActiveJobByOrigin(sessionId);
        if (hasCallbackChildren || existingActiveJob) {
          retainedOrchestrator = true;
          if (!existingActiveJob) {
            const now = this.now();
            this.options.taskStore.upsertJob({
              id: `job-${randomUUID().slice(0, 8)}`,
              title: schedule.name,
              brief: schedule.prompt.slice(0, 300),
              source: "schedule",
              originSessionId: sessionId,
              scheduleId: schedule.id,
              status: "running",
              steps: [],
              createdAt: startedAt,
              updatedAt: now,
            });
          } else if (!existingActiveJob.scheduleId) {
            this.options.taskStore.updateJob(existingActiveJob.id, {
              source: "schedule",
              scheduleId: schedule.id,
            });
          }
          await this.options.client
            .sendAgentCommand(sessionId, { type: "set_auto_compaction", enabled: true })
            .catch(() => null);
          await this.options.client
            .renameSession(sessionId, `[编排·定时] ${schedule.name}`)
            .catch(() => null);
          this.options.onRetainOrchestrator?.();
        }
      }
    } catch (error) {
      if (run.timedOut) {
        status = "timeout";
        errorMessage = `执行超时（超过 ${Math.round(schedule.timeoutMs / 1000)}s），已强制中止`;
      } else {
        status = "failed";
        errorMessage = error instanceof Error ? error.message : String(error);
      }
    } finally {
      if (run.timeoutTimer !== null) {
        clearTimeout(run.timeoutTimer);
        run.timeoutTimer = null;
      }
      if (sessionId && !retainedOrchestrator) {
        const archiveRes = await this.options.client
          .setSessionsUiState([sessionId], { archived: true })
          .catch(() => null);
        if (archiveRes && !archiveRes.ok) {
          this.options.onLog?.(
            `[assistant] 归档定时任务临时会话失败 ${sessionId}：${archiveRes.error ?? archiveRes.status}`,
          );
        }
      }
      this.runningRuns.delete(schedule.id);
    }

    const isSilentHeartbeat =
      !retainedOrchestrator &&
      status === "ok" &&
      schedule.notifyOn === "alert-only" &&
      isSilentNoAlertOutput(summary);
    const finalStatus: "ok" | "failed" | "timeout" | "silent" = isSilentHeartbeat
      ? "silent"
      : status;

    this.persistScheduleResult(schedule.id, startedAt, finalStatus, {
      trigger,
      abortedByDispose: run.abortedByDispose,
    });

    if (!run.abortedByDispose) {
      if (retainedOrchestrator) {
        this.options.onLog?.(
          `[assistant] 定时任务「${schedule.name}」已升级留存为串行编排会话 (${sessionId})，交由 WorkerMonitor 接力推进`,
        );
      } else if (finalStatus === "silent") {
        this.options.onLog?.(
          `[assistant] 静默巡检「${schedule.name}」无异常（${SCHEDULE_NO_ALERT_MARKER}），已静默归档临时会话`,
        );
      } else {
        const dispatchedIndependent =
          status === "ok" &&
          Boolean(sessionId) &&
          (this.options.taskStore
            ?.listTasks()
            .some((t) => t.originSessionId === sessionId) ?? false);
        const alreadyFinishedIntoInbox =
          status === "ok" &&
          Boolean(sessionId) &&
          (this.options.taskStore
            ?.listJobs()
            .some((j) => j.originSessionId === sessionId) ?? false);

        if (!dispatchedIndependent && !alreadyFinishedIntoInbox) {
          const displaySummary = truncateSummary(summary || errorMessage || "（无输出摘要）");
          this.options.inboxStore?.upsertByDedupeKey({
            dedupeKey: `schedule:${schedule.id}:${formatDateIso(new Date(startedAt))}`,
            kind: "schedule_report",
            severity: status === "ok" ? "info" : "error",
            title:
              status === "ok"
                ? `定时报告：${schedule.name}`
                : `定时任务${status === "timeout" ? "超时" : "异常"}：${schedule.name}`,
            summary: displaySummary,
            scheduleId: schedule.id,
            ...(sessionId ? { sessionId } : {}),
            now: this.now(),
          });
          this.emitNotification(schedule, status, displaySummary, sessionId);
        }
      }
      this.options.onStateChanged?.();
    }

    return {
      ok: finalStatus === "ok" || finalStatus === "silent",
      scheduleId: schedule.id,
      status: finalStatus,
      sessionId,
      ...(retainedOrchestrator ? { retainedOrchestrator: true } : {}),
      ...(summary ? { summary } : {}),
      ...(errorMessage ? { error: errorMessage } : {}),
    };
  }

  private async waitForSessionDone(
    sessionId: string,
    startedAt: number,
    run: ActiveScheduleRun,
  ): Promise<{ status: "ok" | "failed" | "timeout"; summary?: string; error?: string }> {
    const abortSessionOnce = (): void => {
      if (!run.abortSent) {
        run.abortSent = true;
        void this.options.client.abortSession(sessionId);
      }
    };

    let sawBusy = false;
    const waitStartedAt = this.now();
    const startupGraceMs =
      this.pollIntervalMs >= 100
        ? Math.max(this.pollIntervalMs * 2 + 500, 2_000)
        : Math.max(this.pollIntervalMs * 2, 100);

    while (true) {
      if (run.timedOut) {
        abortSessionOnce();
        return { status: "timeout", error: "执行超时，已强制中止" };
      }
      if (run.abortedByDispose || run.abortController.signal.aborted) {
        abortSessionOnce();
        return {
          status: run.timedOut ? "timeout" : "failed",
          error: run.timedOut ? "执行超时，已强制中止" : "任务已取消",
        };
      }

      const okToContinue = await waitWithSignal(this.pollIntervalMs, run.abortController.signal);
      if (!okToContinue) {
        abortSessionOnce();
        return {
          status: run.timedOut ? "timeout" : "failed",
          error: run.timedOut ? "执行超时，已强制中止" : "任务已取消",
        };
      }

      const snap = await this.readRunningSnapshot(startedAt);
      if (!snap) {
        if (this.options.client.isAuthCircuitOpen()) {
          return { status: "failed", error: "pi-web 鉴权已熔断" };
        }
        continue;
      }

      if (snap.awaitingInputSessionIds.includes(sessionId)) {
        abortSessionOnce();
        return { status: "failed", error: "定时任务请求人工确认（awaitingInput），无头会话已中止" };
      }

      const inRunningList =
        snap.runningSessionIds.includes(sessionId) ||
        snap.subagentsActiveSessionIds.includes(sessionId);
      if (inRunningList) {
        sawBusy = true;
        continue;
      }

      const live = await this.options.client.getAgent(sessionId, { systemPrompt: false });
      if (live.circuitOpen) {
        this.stop();
        return { status: "failed", error: live.error ?? "pi-web 鉴权已熔断" };
      }
      if (live.ok && live.data?.running && isBusyAgentState(live.data.state)) {
        sawBusy = true;
        continue;
      }

      const textRes = await this.options.client.getLastAssistantText(sessionId);
      if (textRes.circuitOpen) {
        this.stop();
        return { status: "failed", error: textRes.error ?? "pi-web 鉴权已熔断" };
      }
      if (!textRes.ok) {
        return { status: "failed", error: textRes.error ?? "读取定时任务输出失败" };
      }
      const trimmed = (textRes.data ?? "").trim();
      if (trimmed.length > 0) {
        return { status: "ok", summary: textRes.data ?? "" };
      }
      const pendingSummary = this.options.getPendingApprovalSummary?.(sessionId);
      if (pendingSummary) {
        return {
          status: "failed",
          error: `定时任务触发权限确认被中止：${pendingSummary}`,
        };
      }
      if (!sawBusy && this.now() - waitStartedAt < startupGraceMs) {
        continue;
      }
      return {
        status: "failed",
        error: "定时任务未产出有效回复（模型可能报错或返回空内容）",
      };
    }
  }

  private async readRunningSnapshot(minSnapshotAt: number): Promise<{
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
      this.now() - shared.at <= this.sharedSnapshotMaxAgeMs
    ) {
      return {
        runningSessionIds: shared.runningSessionIds,
        awaitingInputSessionIds: shared.awaitingInputSessionIds,
        subagentsActiveSessionIds: shared.subagentsActiveSessionIds ?? [],
      };
    }
    const res = await this.options.client.getRunningSnapshot();
    if (!res.ok || !res.data) {
      if (res.circuitOpen) this.stop();
      return null;
    }
    const d: RunningSnapshotResponse = res.data;
    return {
      runningSessionIds: d.runningSessionIds,
      awaitingInputSessionIds: d.awaitingInputSessionIds,
      subagentsActiveSessionIds: d.subagentsActiveSessionIds,
    };
  }

  private persistScheduleResult(
    scheduleId: string,
    lastRunAt: number,
    lastStatus: "ok" | "failed" | "timeout" | "skipped" | "silent",
    context?: { trigger?: "cron" | "once" | "missed" | "manual"; abortedByDispose?: boolean },
  ): void {
    const current = this.options.scheduleStore.get(scheduleId);
    if (!current) return;
    if (current.kind === "once") {
      if (context?.abortedByDispose) {
        if (current.missedPolicy === "run-once" && current.enabled) {
          return;
        }
        this.options.scheduleStore.upsert({
          ...current,
          enabled: false,
          lastStatus: "skipped",
          nextRunAt: undefined,
        });
        return;
      }

      if (
        context?.trigger === "manual" &&
        current.enabled &&
        typeof current.runAt === "number" &&
        current.runAt > this.now()
      ) {
        this.options.scheduleStore.upsert({
          ...current,
          lastRunAt,
          lastStatus,
          nextRunAt: current.runAt,
        });
        return;
      }

      const pendingTimer = this.onceTimers.get(scheduleId);
      if (pendingTimer !== undefined) {
        clearTimeout(pendingTimer);
        this.onceTimers.delete(scheduleId);
      }
      this.options.scheduleStore.upsert({
        ...current,
        enabled: false,
        lastRunAt,
        lastStatus,
        nextRunAt: undefined,
      });
      return;
    }
    const nextRunAt = current.enabled
      ? computeNextRunAt(current.cron, new Date(this.now())) ?? undefined
      : undefined;
    this.options.scheduleStore.upsert({
      ...current,
      lastRunAt,
      lastStatus,
      nextRunAt,
    });
  }

  private emitNotification(
    schedule: AssistantSchedule,
    status: "ok" | "failed" | "timeout",
    summary: string,
    sessionId: string | null,
  ): void {
    const targetPath = sessionId ? `/?session=${encodeURIComponent(sessionId)}` : "/";
    const statusLabel = status === "ok" ? "已完成" : status === "timeout" ? "超时" : "失败";
    this.options.onNotify?.({
      title: `定时任务${statusLabel}：${schedule.name}`,
      body: summary.replace(/\s+/g, " ").slice(0, 140),
      tag: `assistant-schedule:${schedule.id}`,
      targetPath,
      scheduleId: schedule.id,
      sessionId,
      status,
    });
  }
}
