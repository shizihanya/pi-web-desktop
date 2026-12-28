/**
 * 全局助手 Assistant 版本化 JSON 原子存储（PLAN-05 Phase 1）。
 *
 * 沿用项目统一的 .tmp + renameSync 原子写策略，不引入 SQLite 或外部依赖。
 * 本模块不 import electron，可被回归脚本直接调用。
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  DEFAULT_ASSISTANT_STATE,
  DEFAULT_SCHEDULE_TIMEOUT_MS,
  MAX_FINISHED_WORKER_TASKS,
  MAX_SCHEDULE_TIMEOUT_MS,
  MIN_SCHEDULE_TIMEOUT_MS,
  assistantControlFilePath,
  isTerminalWorkerStatus,
  normalizeAssistantModel,
  type AssistantControlInfo,
  type AssistantSchedule,
  type AssistantScheduleKind,
  type AssistantScheduleNotifyMode,
  type AssistantState,
  type ManagedWorkerStatus,
  type ManagedWorkerTask,
  type WorkerGroupKind,
} from "./types.ts";

export function writeTextAtomic(
  filePath: string,
  content: string,
  options?: { mode?: number },
): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
  const writeOpts: { encoding: "utf8"; mode?: number } = { encoding: "utf8" };
  if (options?.mode !== undefined) {
    writeOpts.mode = options.mode;
  }
  writeFileSync(temp, content, writeOpts);
  try {
    renameSync(temp, filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    // Windows 下杀毒软件/索引器短暂锁住目标文件时 renameSync 可能偶发 EPERM/EACCES/EBUSY：
    // 尝试直接覆盖写目标文件并清理临时文件，防止后台轮询抛出未捕获异常。
    try {
      unlinkSync(temp);
    } catch {
      // ignore temp cleanup failure
    }
    if (code === "EPERM" || code === "EACCES" || code === "EBUSY") {
      try {
        writeFileSync(filePath, content, writeOpts);
        return;
      } catch {
        // 目标仍被独占锁住时保留旧文件，避免抛异常中断主进程
        return;
      }
    }
    throw error;
  }
}

export function writeJsonAtomic(
  filePath: string,
  data: unknown,
  options?: { mode?: number },
): void {
  writeTextAtomic(filePath, `${JSON.stringify(data, null, 2)}\n`, options);
}

function normalizeAssistantState(raw: unknown): AssistantState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_ASSISTANT_STATE };
  }
  const obj = raw as Record<string, unknown>;
  const mainSessionId =
    typeof obj.mainSessionId === "string" && obj.mainSessionId.trim()
      ? obj.mainSessionId.trim()
      : null;
  const workspaceTrusted = obj.workspaceTrusted === true;
  const bootReconciledAt =
    typeof obj.bootReconciledAt === "number" && Number.isFinite(obj.bootReconciledAt)
      ? obj.bootReconciledAt
      : undefined;
  return {
    version: 1,
    mainSessionId,
    workspaceTrusted,
    ...(bootReconciledAt !== undefined ? { bootReconciledAt } : {}),
  };
}

export class AssistantStateStore {
  readonly filePath: string;

  constructor(dataDir: string) {
    this.filePath = join(dataDir, "assistant-state.json");
  }

  load(): AssistantState {
    if (!existsSync(this.filePath)) {
      return { ...DEFAULT_ASSISTANT_STATE };
    }
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as unknown;
      return normalizeAssistantState(parsed);
    } catch {
      return { ...DEFAULT_ASSISTANT_STATE };
    }
  }

  save(state: AssistantState): AssistantState {
    const normalized = normalizeAssistantState(state);
    writeJsonAtomic(this.filePath, normalized);
    return normalized;
  }

  patch(partial: Partial<Omit<AssistantState, "version">>): AssistantState {
    const current = this.load();
    return this.save({
      ...current,
      ...partial,
      version: 1,
    });
  }
}

const VALID_WORKER_STATUSES = new Set<ManagedWorkerStatus>([
  "running",
  "waiting_input",
  "review_pending",
  "human_takeover",
  "interrupted",
  "completed",
  "failed",
  "cancelled",
]);

const VALID_GROUP_KINDS = new Set<WorkerGroupKind>(["repo", "general", "task-group"]);

function normalizeWorkerTask(raw: unknown): ManagedWorkerTask | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const sessionId = typeof obj.sessionId === "string" ? obj.sessionId.trim() : "";
  const cwd = typeof obj.cwd === "string" ? obj.cwd.trim() : "";
  if (!id || !sessionId || !cwd) return null;

  const groupKind: WorkerGroupKind = VALID_GROUP_KINDS.has(obj.groupKind as WorkerGroupKind)
    ? (obj.groupKind as WorkerGroupKind)
    : "general";
  const status: ManagedWorkerStatus = VALID_WORKER_STATUSES.has(obj.status as ManagedWorkerStatus)
    ? (obj.status as ManagedWorkerStatus)
    : "review_pending";
  const maxAutoTurns =
    typeof obj.maxAutoTurns === "number" && Number.isFinite(obj.maxAutoTurns)
      ? Math.max(1, Math.min(20, Math.trunc(obj.maxAutoTurns)))
      : 5;
  const autoTurns =
    typeof obj.autoTurns === "number" && Number.isFinite(obj.autoTurns)
      ? Math.max(0, Math.trunc(obj.autoTurns))
      : 0;
  const now = Date.now();
  const createdAt =
    typeof obj.createdAt === "number" && Number.isFinite(obj.createdAt) ? obj.createdAt : now;
  const updatedAt =
    typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt) ? obj.updatedAt : createdAt;

  return {
    id,
    title: typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : id,
    goal: typeof obj.goal === "string" ? obj.goal : "",
    sessionId,
    cwd,
    groupKind,
    groupRoot: typeof obj.groupRoot === "string" && obj.groupRoot.trim() ? obj.groupRoot.trim() : cwd,
    ...(typeof obj.groupLabel === "string" && obj.groupLabel.trim()
      ? { groupLabel: obj.groupLabel.trim() }
      : {}),
    ...(typeof obj.worktreePath === "string" && obj.worktreePath.trim()
      ? { worktreePath: obj.worktreePath.trim() }
      : {}),
    status,
    autoTurns,
    maxAutoTurns,
    lastKnownLeafId:
      typeof obj.lastKnownLeafId === "string" && obj.lastKnownLeafId.trim()
        ? obj.lastKnownLeafId.trim()
        : null,
    assistantPromptHashes: Array.isArray(obj.assistantPromptHashes)
      ? obj.assistantPromptHashes.filter((h): h is string => typeof h === "string" && h.length > 0).slice(-50)
      : [],
    ...(typeof obj.lastSummary === "string" ? { lastSummary: obj.lastSummary } : {}),
    ...(typeof obj.lastNotifiedState === "string" ? { lastNotifiedState: obj.lastNotifiedState } : {}),
    ...(obj.ephemeral === true ? { ephemeral: true } : {}),
    adoptedFromManual: obj.adoptedFromManual === true,
    createdAt,
    updatedAt,
  };
}

export class AssistantTaskStore {
  readonly filePath: string;
  private readonly maxFinishedTasks: number;

  constructor(dataDir: string, options: { maxFinishedTasks?: number } = {}) {
    this.filePath = join(dataDir, "assistant-tasks.json");
    this.maxFinishedTasks = Math.max(1, Math.trunc(options.maxFinishedTasks ?? MAX_FINISHED_WORKER_TASKS));
  }

  load(): ManagedWorkerTask[] {
    if (!existsSync(this.filePath)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
      const rawTasks = (parsed as Record<string, unknown>).tasks;
      if (!Array.isArray(rawTasks)) return [];
      const out: ManagedWorkerTask[] = [];
      for (const item of rawTasks) {
        const normalized = normalizeWorkerTask(item);
        if (normalized) out.push(normalized);
      }
      return out;
    } catch {
      return [];
    }
  }

  save(tasks: ManagedWorkerTask[]): ManagedWorkerTask[] {
    const active: ManagedWorkerTask[] = [];
    const finished: ManagedWorkerTask[] = [];
    for (const raw of tasks) {
      const task = normalizeWorkerTask(raw);
      if (!task) continue;
      if (isTerminalWorkerStatus(task.status)) finished.push(task);
      else active.push(task);
    }
    finished.sort((a, b) => b.updatedAt - a.updatedAt);
    const combined = [...active, ...finished.slice(0, this.maxFinishedTasks)];
    writeJsonAtomic(this.filePath, { version: 1, tasks: combined });
    return combined;
  }

  list(): ManagedWorkerTask[] {
    return this.load();
  }

  get(id: string): ManagedWorkerTask | null {
    return this.load().find((t) => t.id === id) ?? null;
  }

  findBySessionId(sessionId: string): ManagedWorkerTask | null {
    return this.load().find((t) => t.sessionId === sessionId) ?? null;
  }

  listActive(): ManagedWorkerTask[] {
    return this.load().filter((t) => !isTerminalWorkerStatus(t.status));
  }

  listByGroupRoot(groupRoot: string): ManagedWorkerTask[] {
    const norm = (p: string): string =>
      process.platform === "win32" ? p.replace(/[\\/]+$/, "").toLowerCase() : p.replace(/\/+$/, "");
    const target = norm(groupRoot);
    return this.load().filter((t) => norm(t.groupRoot) === target);
  }

  upsert(task: ManagedWorkerTask): ManagedWorkerTask {
    const list = this.load();
    const idx = list.findIndex((item) => item.id === task.id);
    if (idx >= 0) list[idx] = task;
    else list.push(task);
    this.save(list);
    return normalizeWorkerTask(task) ?? task;
  }

  update(
    id: string,
    patch: Partial<Omit<ManagedWorkerTask, "id" | "createdAt">>,
  ): ManagedWorkerTask | null {
    const list = this.load();
    const idx = list.findIndex((item) => item.id === id);
    if (idx < 0) return null;
    const updated: ManagedWorkerTask = {
      ...list[idx],
      ...patch,
      id: list[idx].id,
      createdAt: list[idx].createdAt,
      updatedAt: patch.updatedAt ?? Math.max(Date.now(), list[idx].updatedAt + 1),
    };
    list[idx] = updated;
    this.save(list);
    return normalizeWorkerTask(updated);
  }
}

function normalizeSchedule(raw: unknown): AssistantSchedule | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  const kind: AssistantScheduleKind = obj.kind === "once" ? "once" : "cron";
  const cron = typeof obj.cron === "string" ? obj.cron.trim() : "";
  const runAt =
    typeof obj.runAt === "number" && Number.isFinite(obj.runAt) && obj.runAt > 0
      ? Math.trunc(obj.runAt)
      : undefined;
  const prompt = typeof obj.prompt === "string" ? obj.prompt : "";
  if (!id || !prompt.trim()) return null;
  if (kind === "cron" && !cron) return null;
  if (kind === "once" && runAt === undefined && obj.enabled !== false) return null;

  const rawTimeout = Number(obj.timeoutMs);
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.min(MAX_SCHEDULE_TIMEOUT_MS, Math.max(MIN_SCHEDULE_TIMEOUT_MS, Math.trunc(rawTimeout)))
    : DEFAULT_SCHEDULE_TIMEOUT_MS;
  const missedPolicy: "skip" | "run-once" = obj.missedPolicy === "run-once" ? "run-once" : "skip";
  const notifyOn: AssistantScheduleNotifyMode | undefined =
    obj.notifyOn === "alert-only"
      ? "alert-only"
      : obj.notifyOn === "always"
        ? "always"
        : undefined;
  const template: "custom" | "memory-sleep-review" | undefined =
    obj.template === "memory-sleep-review"
      ? "memory-sleep-review"
      : obj.template === "custom"
        ? "custom"
        : undefined;
  const lastStatus =
    obj.lastStatus === "ok" ||
    obj.lastStatus === "failed" ||
    obj.lastStatus === "timeout" ||
    obj.lastStatus === "skipped" ||
    obj.lastStatus === "silent"
      ? obj.lastStatus
      : undefined;

  return {
    id,
    name: name || id,
    ...(kind === "once" ? { kind: "once" as const } : {}),
    cron: kind === "once" ? "" : cron,
    ...(kind === "once" && runAt !== undefined ? { runAt } : {}),
    ...(notifyOn ? { notifyOn } : {}),
    prompt,
    enabled: obj.enabled !== false,
    timeoutMs,
    missedPolicy,
    ...(template ? { template } : {}),
    ...(obj.model !== undefined ? { model: obj.model === null ? null : normalizeAssistantModel(obj.model) } : {}),
    ...(typeof obj.lastRunAt === "number" && Number.isFinite(obj.lastRunAt)
      ? { lastRunAt: obj.lastRunAt }
      : {}),
    ...(typeof obj.nextRunAt === "number" && Number.isFinite(obj.nextRunAt)
      ? { nextRunAt: obj.nextRunAt }
      : {}),
    ...(lastStatus ? { lastStatus } : {}),
  };
}

export class AssistantScheduleStore {
  readonly filePath: string;

  constructor(dataDir: string) {
    this.filePath = join(dataDir, "assistant-schedules.json");
  }

  load(): AssistantSchedule[] {
    if (!existsSync(this.filePath)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
      const rawSchedules = (parsed as Record<string, unknown>).schedules;
      if (!Array.isArray(rawSchedules)) return [];
      const out: AssistantSchedule[] = [];
      for (const item of rawSchedules) {
        const normalized = normalizeSchedule(item);
        if (normalized) out.push(normalized);
      }
      return out;
    } catch {
      return [];
    }
  }

  save(schedules: AssistantSchedule[]): AssistantSchedule[] {
    const out: AssistantSchedule[] = [];
    for (const raw of schedules) {
      const s = normalizeSchedule(raw);
      if (s) out.push(s);
    }
    writeJsonAtomic(this.filePath, { version: 1, schedules: out });
    return out;
  }

  list(): AssistantSchedule[] {
    return this.load();
  }

  get(id: string): AssistantSchedule | null {
    return this.load().find((s) => s.id === id) ?? null;
  }

  upsert(schedule: AssistantSchedule): AssistantSchedule {
    const list = this.load();
    const idx = list.findIndex((s) => s.id === schedule.id);
    const normalized = normalizeSchedule(schedule) ?? schedule;
    if (idx >= 0) list[idx] = normalized;
    else list.push(normalized);
    this.save(list);
    return normalized;
  }

  delete(id: string): boolean {
    const list = this.load();
    const next = list.filter((s) => s.id !== id);
    if (next.length === list.length) return false;
    this.save(next);
    return true;
  }
}

export function writeAssistantControlFile(dataDir: string, info: AssistantControlInfo): string {
  const filePath = assistantControlFilePath(dataDir);
  writeJsonAtomic(filePath, info, { mode: 0o600 });
  return filePath;
}

export function readAssistantControlFile(dataDir: string): AssistantControlInfo | null {
  const filePath = assistantControlFilePath(dataDir);
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    const port = Number(obj.port);
    const token = typeof obj.token === "string" ? obj.token : "";
    const pid = Number(obj.pid);
    const updatedAt = Number(obj.updatedAt);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    if (!token) return null;
    return {
      port,
      token,
      pid: Number.isFinite(pid) ? pid : 0,
      updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
    };
  } catch {
    return null;
  }
}

export function removeAssistantControlFile(dataDir: string): void {
  const filePath = assistantControlFilePath(dataDir);
  const name = basename(filePath);
  const targets = [filePath, `${filePath}.tmp`];
  try {
    const prefix = `${name}.${process.pid}.`;
    for (const entry of readdirSync(dirname(filePath))) {
      if (entry.startsWith(prefix) && entry.endsWith(".tmp")) {
        targets.push(join(dirname(filePath), entry));
      }
    }
  } catch {
    // 目录不存在或不可读时忽略
  }
  for (const target of targets) {
    try {
      unlinkSync(target);
    } catch {
      // 文件不存在或已被清理
    }
  }
}
