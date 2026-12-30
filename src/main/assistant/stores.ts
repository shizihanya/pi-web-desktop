/**
 * 任务编排与收件箱版本化 JSON 原子存储（PLAN-06）。
 *
 * 沿用项目统一的 .tmp + renameSync 原子写策略（含 Windows EPERM/EACCES/EBUSY 容错），
 * 损坏或版本不匹配的旧文件直接回落空默认结构，不引入 SQLite 或外部依赖。
 * 本模块不 import electron，可被回归脚本直接调用。
 */

import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  DEFAULT_ASSISTANT_STATE,
  DEFAULT_SCHEDULE_TIMEOUT_MS,
  MAX_ARCHIVED_INBOX_ITEMS,
  MAX_FINISHED_TASK_JOBS,
  MAX_FINISHED_WORKER_TASKS,
  MAX_SCHEDULE_TIMEOUT_MS,
  MIN_SCHEDULE_TIMEOUT_MS,
  assistantControlFilePath,
  isTerminalJobStatus,
  isTerminalWorkerStatus,
  normalizeAssistantModel,
  normalizeDirKey,
  normalizeExternalKey,
  resolveRealOrLexicalPath,
  type AssistantControlInfo,
  type AssistantInboxItem,
  type AssistantInboxKind,
  type AssistantInboxSeverity,
  type AssistantSchedule,
  type AssistantScheduleKind,
  type AssistantScheduleNotifyMode,
  type AssistantState,
  type AssistantTaskJob,
  type AssistantTaskStep,
  type ManagedWorkerStatus,
  type ManagedWorkerTask,
  type PersistedTaskStoreV2,
  type TaskJobSource,
  type TaskJobStatus,
  type TaskStepStatus,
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

/* --------------------- 1. AssistantStateStore (v2) --------------------- */

function normalizeAssistantState(raw: unknown, requireVersionMatch = true): AssistantState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_ASSISTANT_STATE };
  }
  const obj = raw as Record<string, unknown>;
  if (requireVersionMatch && obj.version !== 2) {
    return { ...DEFAULT_ASSISTANT_STATE };
  }
  const workspaceTrusted = obj.workspaceTrusted === true;
  const bootReconciledAt =
    typeof obj.bootReconciledAt === "number" && Number.isFinite(obj.bootReconciledAt)
      ? obj.bootReconciledAt
      : undefined;
  return {
    version: 2,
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
      return normalizeAssistantState(parsed, true);
    } catch {
      return { ...DEFAULT_ASSISTANT_STATE };
    }
  }

  save(state: AssistantState): AssistantState {
    const normalized = normalizeAssistantState(state, false);
    writeJsonAtomic(this.filePath, normalized);
    return normalized;
  }

  patch(partial: Partial<Omit<AssistantState, "version">>): AssistantState {
    const current = this.load();
    return this.save({
      ...current,
      ...partial,
      version: 2,
    });
  }
}

/* --------------------- 2. AssistantTaskStore (v2) --------------------- */

const VALID_JOB_SOURCES = new Set<TaskJobSource>(["manual", "schedule"]);
const VALID_JOB_STATUSES = new Set<TaskJobStatus>([
  "running",
  "needs_attention",
  "ready_for_review",
  "completed",
  "failed",
  "cancelled",
]);
const VALID_STEP_STATUSES = new Set<TaskStepStatus>(["pending", "running", "done", "blocked"]);
const VALID_WORKER_STATUSES = new Set<ManagedWorkerStatus>([
  "running",
  "waiting_input",
  "ready_for_review",
  "interrupted",
  "completed",
  "failed",
  "cancelled",
]);

function normalizeTaskStep(raw: unknown, index: number): AssistantTaskStep | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const title = typeof obj.title === "string" ? obj.title.trim() : "";
  if (!title) return null;
  const id =
    typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : `step-${index + 1}`;
  const status: TaskStepStatus = VALID_STEP_STATUSES.has(obj.status as TaskStepStatus)
    ? (obj.status as TaskStepStatus)
    : "pending";
  return {
    id,
    title,
    status,
    ...(typeof obj.workerTaskId === "string" && obj.workerTaskId.trim()
      ? { workerTaskId: obj.workerTaskId.trim() }
      : {}),
    ...(typeof obj.note === "string" && obj.note.trim() ? { note: obj.note.trim() } : {}),
  };
}

function normalizeTaskJob(raw: unknown): AssistantTaskJob | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const originSessionId =
    typeof obj.originSessionId === "string" ? obj.originSessionId.trim() : "";
  if (!id || !originSessionId) return null;

  const source: TaskJobSource = VALID_JOB_SOURCES.has(obj.source as TaskJobSource)
    ? (obj.source as TaskJobSource)
    : "manual";
  const status: TaskJobStatus = VALID_JOB_STATUSES.has(obj.status as TaskJobStatus)
    ? (obj.status as TaskJobStatus)
    : "running";
  const steps: AssistantTaskStep[] = [];
  if (Array.isArray(obj.steps)) {
    for (let i = 0; i < obj.steps.length; i += 1) {
      const step = normalizeTaskStep(obj.steps[i], i);
      if (step) steps.push(step);
    }
  }

  const now = Date.now();
  const createdAt =
    typeof obj.createdAt === "number" && Number.isFinite(obj.createdAt) ? obj.createdAt : now;
  const updatedAt =
    typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt) ? obj.updatedAt : createdAt;
  const completedAt =
    typeof obj.completedAt === "number" && Number.isFinite(obj.completedAt)
      ? obj.completedAt
      : undefined;
  const externalKey =
    typeof obj.externalKey === "string" && obj.externalKey.trim()
      ? obj.externalKey.trim()
      : undefined;

  return {
    id,
    title: typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : id,
    brief: typeof obj.brief === "string" ? obj.brief : "",
    ...(externalKey ? { externalKey } : {}),
    source,
    originSessionId,
    ...(typeof obj.scheduleId === "string" && obj.scheduleId.trim()
      ? { scheduleId: obj.scheduleId.trim() }
      : {}),
    status,
    steps,
    ...(typeof obj.finalSummary === "string" ? { finalSummary: obj.finalSummary } : {}),
    createdAt,
    updatedAt,
    ...(completedAt !== undefined ? { completedAt } : {}),
  };
}

function normalizeWorkerTask(raw: unknown): ManagedWorkerTask | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const sessionId = typeof obj.sessionId === "string" ? obj.sessionId.trim() : "";
  const cwd = typeof obj.cwd === "string" ? obj.cwd.trim() : "";
  if (!id || !sessionId || !cwd) return null;

  const status: ManagedWorkerStatus = VALID_WORKER_STATUSES.has(obj.status as ManagedWorkerStatus)
    ? (obj.status as ManagedWorkerStatus)
    : "ready_for_review";
  const projectRoot =
    typeof obj.projectRoot === "string" && obj.projectRoot.trim()
      ? obj.projectRoot.trim()
      : cwd;
  const sendCount =
    typeof obj.sendCount === "number" && Number.isFinite(obj.sendCount)
      ? Math.max(0, Math.trunc(obj.sendCount))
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
    projectRoot,
    isGitRepo: obj.isGitRepo === true,
    ...(typeof obj.worktreePath === "string" && obj.worktreePath.trim()
      ? { worktreePath: obj.worktreePath.trim() }
      : {}),
    ...(typeof obj.worktreeBranch === "string" && obj.worktreeBranch.trim()
      ? { worktreeBranch: obj.worktreeBranch.trim() }
      : {}),
    ...(typeof obj.jobId === "string" && obj.jobId.trim() ? { jobId: obj.jobId.trim() } : {}),
    ...(typeof obj.stepId === "string" && obj.stepId.trim() ? { stepId: obj.stepId.trim() } : {}),
    ...(typeof obj.externalKey === "string" && obj.externalKey.trim()
      ? { externalKey: obj.externalKey.trim() }
      : {}),
    ...(typeof obj.originSessionId === "string" && obj.originSessionId.trim()
      ? { originSessionId: obj.originSessionId.trim() }
      : {}),
    awaitCallback: obj.awaitCallback === true,
    ...(obj.ephemeral === true ? { ephemeral: true } : {}),
    sendCount,
    status,
    ...(typeof obj.lastSummary === "string" ? { lastSummary: obj.lastSummary } : {}),
    adoptedFromManual: obj.adoptedFromManual === true,
    createdAt,
    updatedAt,
  };
}

export class AssistantTaskStore {
  readonly filePath: string;
  private readonly maxFinishedJobs: number;
  private readonly maxFinishedTasks: number;

  constructor(
    dataDir: string,
    options: { maxFinishedJobs?: number; maxFinishedTasks?: number } = {},
  ) {
    this.filePath = join(dataDir, "assistant-tasks.json");
    this.maxFinishedJobs = Math.max(
      1,
      Math.trunc(options.maxFinishedJobs ?? MAX_FINISHED_TASK_JOBS),
    );
    this.maxFinishedTasks = Math.max(
      1,
      Math.trunc(options.maxFinishedTasks ?? MAX_FINISHED_WORKER_TASKS),
    );
  }

  load(): PersistedTaskStoreV2 {
    if (!existsSync(this.filePath)) {
      return { version: 2, jobs: [], tasks: [] };
    }
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { version: 2, jobs: [], tasks: [] };
      }
      const obj = parsed as Record<string, unknown>;
      if (obj.version !== 2) {
        return { version: 2, jobs: [], tasks: [] };
      }
      const jobs: AssistantTaskJob[] = [];
      if (Array.isArray(obj.jobs)) {
        for (const raw of obj.jobs) {
          const job = normalizeTaskJob(raw);
          if (job) jobs.push(job);
        }
      }
      const tasks: ManagedWorkerTask[] = [];
      if (Array.isArray(obj.tasks)) {
        for (const raw of obj.tasks) {
          const task = normalizeWorkerTask(raw);
          if (task) tasks.push(task);
        }
      }
      return { version: 2, jobs, tasks };
    } catch {
      return { version: 2, jobs: [], tasks: [] };
    }
  }

  save(input: {
    jobs?: readonly AssistantTaskJob[];
    tasks?: readonly ManagedWorkerTask[];
  }): PersistedTaskStoreV2 {
    const current =
      input.jobs === undefined || input.tasks === undefined ? this.load() : null;
    const rawJobs = input.jobs ?? current?.jobs ?? [];
    const rawTasks = input.tasks ?? current?.tasks ?? [];

    const activeJobs: AssistantTaskJob[] = [];
    const finishedJobs: AssistantTaskJob[] = [];
    for (const raw of rawJobs) {
      const job = normalizeTaskJob(raw);
      if (!job) continue;
      if (isTerminalJobStatus(job.status)) finishedJobs.push(job);
      else activeJobs.push(job);
    }
    finishedJobs.sort((a, b) => b.updatedAt - a.updatedAt);

    const activeTasks: ManagedWorkerTask[] = [];
    const finishedTasks: ManagedWorkerTask[] = [];
    for (const raw of rawTasks) {
      const task = normalizeWorkerTask(raw);
      if (!task) continue;
      if (isTerminalWorkerStatus(task.status)) finishedTasks.push(task);
      else activeTasks.push(task);
    }
    finishedTasks.sort((a, b) => b.updatedAt - a.updatedAt);

    const next: PersistedTaskStoreV2 = {
      version: 2,
      jobs: [...activeJobs, ...finishedJobs.slice(0, this.maxFinishedJobs)],
      tasks: [...activeTasks, ...finishedTasks.slice(0, this.maxFinishedTasks)],
    };
    writeJsonAtomic(this.filePath, next);
    return next;
  }

  /* ---- Jobs ---- */

  listJobs(): AssistantTaskJob[] {
    return this.load().jobs;
  }

  listActiveJobs(): AssistantTaskJob[] {
    return this.load().jobs.filter((j) => !isTerminalJobStatus(j.status));
  }

  getJob(id: string): AssistantTaskJob | null {
    return this.load().jobs.find((j) => j.id === id) ?? null;
  }

  /**
   * 查找指定编排会话当前正在推进的任务单（默认仅匹配 running | needs_attention，
   * 避免已转 ready_for_review 的完结单阻止新单或误触定时会话留存）。
   */
  findActiveJobByOrigin(
    originSessionId: string,
    options?: { includeReadyForReview?: boolean },
  ): AssistantTaskJob | null {
    if (!originSessionId) return null;
    const includeReview = options?.includeReadyForReview === true;
    return (
      this.load().jobs.find(
        (j) =>
          j.originSessionId === originSessionId &&
          (j.status === "running" ||
            j.status === "needs_attention" ||
            (includeReview && j.status === "ready_for_review")),
      ) ?? null
    );
  }

  upsertJob(job: AssistantTaskJob): AssistantTaskJob {
    const data = this.load();
    const idx = data.jobs.findIndex((item) => item.id === job.id);
    const normalized = normalizeTaskJob(job) ?? job;
    if (idx >= 0) data.jobs[idx] = normalized;
    else data.jobs.push(normalized);
    this.save(data);
    return normalized;
  }

  updateJob(
    id: string,
    patch: Partial<Omit<AssistantTaskJob, "id" | "createdAt">>,
  ): AssistantTaskJob | null {
    const data = this.load();
    const idx = data.jobs.findIndex((item) => item.id === id);
    if (idx < 0) return null;
    const updated: AssistantTaskJob = {
      ...data.jobs[idx],
      ...patch,
      id: data.jobs[idx].id,
      createdAt: data.jobs[idx].createdAt,
      updatedAt: patch.updatedAt ?? Math.max(Date.now(), data.jobs[idx].updatedAt + 1),
    };
    const normalized = normalizeTaskJob(updated);
    if (!normalized) return null;
    data.jobs[idx] = normalized;
    this.save(data);
    return normalized;
  }

  /* ---- Tasks ---- */

  listTasks(): ManagedWorkerTask[] {
    return this.load().tasks;
  }

  /** 兼容别名 */
  list(): ManagedWorkerTask[] {
    return this.listTasks();
  }

  listActiveTasks(): ManagedWorkerTask[] {
    return this.load().tasks.filter((t) => !isTerminalWorkerStatus(t.status));
  }

  getTask(id: string): ManagedWorkerTask | null {
    return this.load().tasks.find((t) => t.id === id) ?? null;
  }

  /** 兼容别名 */
  get(id: string): ManagedWorkerTask | null {
    return this.getTask(id);
  }

  findBySessionId(sessionId: string): ManagedWorkerTask | null {
    if (!sessionId) return null;
    return this.load().tasks.find((t) => t.sessionId === sessionId) ?? null;
  }

  listTasksByJob(jobId: string): ManagedWorkerTask[] {
    if (!jobId) return [];
    return this.load().tasks.filter((t) => t.jobId === jobId);
  }

  upsertTask(task: ManagedWorkerTask): ManagedWorkerTask {
    const data = this.load();
    const idx = data.tasks.findIndex((item) => item.id === task.id);
    const normalized = normalizeWorkerTask(task) ?? task;
    if (idx >= 0) data.tasks[idx] = normalized;
    else data.tasks.push(normalized);
    this.save(data);
    return normalized;
  }

  updateTask(
    id: string,
    patch: Partial<Omit<ManagedWorkerTask, "id" | "createdAt">>,
  ): ManagedWorkerTask | null {
    const data = this.load();
    const idx = data.tasks.findIndex((item) => item.id === id);
    if (idx < 0) return null;
    const updated: ManagedWorkerTask = {
      ...data.tasks[idx],
      ...patch,
      id: data.tasks[idx].id,
      createdAt: data.tasks[idx].createdAt,
      updatedAt: patch.updatedAt ?? Math.max(Date.now(), data.tasks[idx].updatedAt + 1),
    };
    const normalized = normalizeWorkerTask(updated);
    if (!normalized) return null;
    data.tasks[idx] = normalized;
    this.save(data);
    return normalized;
  }

  /* ---- 跨表查询与幂等键防重 ---- */

  /**
   * 检查归一化 externalKey 是否已被未终态 Job 或未终态 Task 占用。
   * 未终态包含 ready_for_review / interrupted，直至验收（completed）或取消/失败后释放。
   */
  findActiveByExternalKey(
    rawExternalKey: string,
  ): { job?: AssistantTaskJob; task?: ManagedWorkerTask } | null {
    const norm = normalizeExternalKey(rawExternalKey);
    if (!norm) return null;
    const data = this.load();
    const job = data.jobs.find(
      (j) => !isTerminalJobStatus(j.status) && normalizeExternalKey(j.externalKey) === norm,
    );
    const task = data.tasks.find(
      (t) => !isTerminalWorkerStatus(t.status) && normalizeExternalKey(t.externalKey) === norm,
    );
    if (!job && !task) return null;
    return {
      ...(job ? { job } : {}),
      ...(task ? { task } : {}),
    };
  }

  /**
   * 按归一化物理 projectRoot 查找活跃 Task。
   * onlyRunning=true 时仅匹配 running | waiting_input（供同仓并发 Worktree 判定）。
   */
  listActiveByProjectRoot(
    projectRoot: string,
    options?: { onlyRunning?: boolean },
  ): ManagedWorkerTask[] {
    if (!projectRoot) return [];
    const target = normalizeDirKey(resolveRealOrLexicalPath(projectRoot));
    const onlyRunning = options?.onlyRunning === true;
    return this.load().tasks.filter((t) => {
      if (onlyRunning) {
        if (t.status !== "running" && t.status !== "waiting_input") return false;
      } else if (isTerminalWorkerStatus(t.status)) {
        return false;
      }
      return normalizeDirKey(resolveRealOrLexicalPath(t.projectRoot)) === target;
    });
  }

  listActiveByOriginSession(
    originSessionId: string,
    options?: { onlyRunning?: boolean },
  ): ManagedWorkerTask[] {
    if (!originSessionId) return [];
    const onlyRunning = options?.onlyRunning === true;
    return this.load().tasks.filter((t) => {
      if (t.originSessionId !== originSessionId) return false;
      if (onlyRunning) return t.status === "running" || t.status === "waiting_input";
      return !isTerminalWorkerStatus(t.status);
    });
  }

  hasAwaitingCallbackChildren(originSessionId: string): boolean {
    if (!originSessionId) return false;
    return this.load().tasks.some(
      (t) =>
        t.originSessionId === originSessionId &&
        t.awaitCallback &&
        (t.status === "running" || t.status === "waiting_input"),
    );
  }

  /**
   * 判断指定会话是否为绑定了未终态任务单的后台编排会话（用于全程抑制网页原生每轮完成通知）。
   */
  isOrchestratorSession(sessionId: string): boolean {
    if (!sessionId) return false;
    return this.load().jobs.some(
      (j) => j.originSessionId === sessionId && !isTerminalJobStatus(j.status),
    );
  }
}

/* --------------------- 3. AssistantInboxStore (v1) --------------------- */

const VALID_INBOX_KINDS = new Set<AssistantInboxKind>([
  "task_completed",
  "task_attention",
  "schedule_report",
]);
const VALID_INBOX_SEVERITIES = new Set<AssistantInboxSeverity>(["info", "warning", "error"]);

function normalizeInboxItem(raw: unknown): AssistantInboxItem | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const dedupeKey = typeof obj.dedupeKey === "string" ? obj.dedupeKey.trim() : "";
  if (!id || !dedupeKey) return null;

  const kind: AssistantInboxKind = VALID_INBOX_KINDS.has(obj.kind as AssistantInboxKind)
    ? (obj.kind as AssistantInboxKind)
    : "task_completed";
  const severity: AssistantInboxSeverity = VALID_INBOX_SEVERITIES.has(
    obj.severity as AssistantInboxSeverity,
  )
    ? (obj.severity as AssistantInboxSeverity)
    : "info";
  const now = Date.now();
  const createdAt =
    typeof obj.createdAt === "number" && Number.isFinite(obj.createdAt) ? obj.createdAt : now;
  const updatedAt =
    typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt) ? obj.updatedAt : createdAt;

  return {
    id,
    dedupeKey,
    kind,
    severity,
    title: typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : id,
    summary: typeof obj.summary === "string" ? obj.summary : "",
    ...(typeof obj.externalKey === "string" && obj.externalKey.trim()
      ? { externalKey: obj.externalKey.trim() }
      : {}),
    ...(typeof obj.jobId === "string" && obj.jobId.trim() ? { jobId: obj.jobId.trim() } : {}),
    ...(typeof obj.taskId === "string" && obj.taskId.trim() ? { taskId: obj.taskId.trim() } : {}),
    ...(typeof obj.scheduleId === "string" && obj.scheduleId.trim()
      ? { scheduleId: obj.scheduleId.trim() }
      : {}),
    ...(typeof obj.sessionId === "string" && obj.sessionId.trim()
      ? { sessionId: obj.sessionId.trim() }
      : {}),
    ...(typeof obj.workerSessionId === "string" && obj.workerSessionId.trim()
      ? { workerSessionId: obj.workerSessionId.trim() }
      : {}),
    ...(typeof obj.projectRoot === "string" && obj.projectRoot.trim()
      ? { projectRoot: obj.projectRoot.trim() }
      : {}),
    ...(typeof obj.worktreePath === "string" && obj.worktreePath.trim()
      ? { worktreePath: obj.worktreePath.trim() }
      : {}),
    ...(typeof obj.worktreeBranch === "string" && obj.worktreeBranch.trim()
      ? { worktreeBranch: obj.worktreeBranch.trim() }
      : {}),
    unread: obj.unread === true,
    archived: obj.archived === true,
    createdAt,
    updatedAt,
  };
}

export interface UpsertInboxInput {
  id?: string;
  dedupeKey: string;
  kind: AssistantInboxKind;
  severity: AssistantInboxSeverity;
  title: string;
  summary: string;
  externalKey?: string;
  jobId?: string;
  taskId?: string;
  scheduleId?: string;
  sessionId?: string;
  workerSessionId?: string;
  projectRoot?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  now?: number;
}

export class AssistantInboxStore {
  readonly filePath: string;
  private readonly maxArchivedItems: number;

  constructor(dataDir: string, options: { maxArchivedItems?: number } = {}) {
    this.filePath = join(dataDir, "assistant-inbox.json");
    this.maxArchivedItems = Math.max(
      1,
      Math.trunc(options.maxArchivedItems ?? MAX_ARCHIVED_INBOX_ITEMS),
    );
  }

  load(): AssistantInboxItem[] {
    if (!existsSync(this.filePath)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
      const obj = parsed as Record<string, unknown>;
      if (obj.version !== 1 || !Array.isArray(obj.items)) return [];
      const out: AssistantInboxItem[] = [];
      for (const raw of obj.items) {
        const item = normalizeInboxItem(raw);
        if (item) out.push(item);
      }
      return out;
    } catch {
      return [];
    }
  }

  save(items: readonly AssistantInboxItem[]): AssistantInboxItem[] {
    const active: AssistantInboxItem[] = [];
    const archived: AssistantInboxItem[] = [];
    for (const raw of items) {
      const item = normalizeInboxItem(raw);
      if (!item) continue;
      if (item.archived) archived.push(item);
      else active.push(item);
    }
    active.sort((a, b) => b.updatedAt - a.updatedAt);
    archived.sort((a, b) => b.updatedAt - a.updatedAt);
    const combined = [...active, ...archived.slice(0, this.maxArchivedItems)];
    writeJsonAtomic(this.filePath, { version: 1, items: combined });
    return combined;
  }

  list(): AssistantInboxItem[] {
    return this.load().sort((a, b) => b.updatedAt - a.updatedAt);
  }

  listActive(): AssistantInboxItem[] {
    return this.list().filter((item) => !item.archived);
  }

  listArchived(): AssistantInboxItem[] {
    return this.list().filter((item) => item.archived);
  }

  get(id: string): AssistantInboxItem | null {
    return this.load().find((item) => item.id === id) ?? null;
  }

  findByDedupeKey(dedupeKey: string): AssistantInboxItem | null {
    const key = dedupeKey.trim();
    if (!key) return null;
    return this.load().find((item) => item.dedupeKey === key) ?? null;
  }

  /**
   * 按 dedupeKey 原地幂等更新或新建条目，并置 unread: true, archived: false。
   */
  upsertByDedupeKey(input: UpsertInboxInput): AssistantInboxItem {
    const list = this.load();
    const dedupeKey = input.dedupeKey.trim();
    const now = input.now ?? Date.now();
    const idx = list.findIndex((item) => item.dedupeKey === dedupeKey);

    if (idx >= 0) {
      const existing = list[idx];
      const updated: AssistantInboxItem = {
        ...existing,
        kind: input.kind,
        severity: input.severity,
        title: input.title.trim() || existing.title,
        summary: input.summary,
        ...(input.externalKey !== undefined ? { externalKey: input.externalKey || undefined } : {}),
        ...(input.jobId !== undefined ? { jobId: input.jobId || undefined } : {}),
        ...(input.taskId !== undefined ? { taskId: input.taskId || undefined } : {}),
        ...(input.scheduleId !== undefined ? { scheduleId: input.scheduleId || undefined } : {}),
        ...(input.sessionId !== undefined ? { sessionId: input.sessionId || undefined } : {}),
        ...(input.workerSessionId !== undefined
          ? { workerSessionId: input.workerSessionId || undefined }
          : {}),
        ...(input.projectRoot !== undefined
          ? { projectRoot: input.projectRoot || undefined }
          : {}),
        ...(input.worktreePath !== undefined
          ? { worktreePath: input.worktreePath || undefined }
          : {}),
        ...(input.worktreeBranch !== undefined
          ? { worktreeBranch: input.worktreeBranch || undefined }
          : {}),
        unread: true,
        archived: false,
        updatedAt: Math.max(now, existing.updatedAt + 1),
      };
      const normalized = normalizeInboxItem(updated) ?? updated;
      list[idx] = normalized;
      this.save(list);
      return normalized;
    }

    const created: AssistantInboxItem = {
      id: input.id?.trim() || `inbox-${randomUUID().slice(0, 8)}`,
      dedupeKey,
      kind: input.kind,
      severity: input.severity,
      title: input.title.trim() || dedupeKey,
      summary: input.summary,
      ...(input.externalKey ? { externalKey: input.externalKey } : {}),
      ...(input.jobId ? { jobId: input.jobId } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.scheduleId ? { scheduleId: input.scheduleId } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.workerSessionId ? { workerSessionId: input.workerSessionId } : {}),
      ...(input.projectRoot ? { projectRoot: input.projectRoot } : {}),
      ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
      ...(input.worktreeBranch ? { worktreeBranch: input.worktreeBranch } : {}),
      unread: true,
      archived: false,
      createdAt: now,
      updatedAt: now,
    };
    const normalized = normalizeInboxItem(created) ?? created;
    list.push(normalized);
    this.save(list);
    return normalized;
  }

  /**
   * 自动消解已恢复或已终态任务的过期阻塞告警（置 archived: true, unread: false）。
   */
  resolveTaskAlerts(
    taskIdOrOptions:
      | string
      | { taskId?: string; jobId?: string; resolveJobAttention?: boolean },
    extra?: { jobId?: string; resolveJobAttention?: boolean },
  ): number {
    const opts =
      typeof taskIdOrOptions === "string"
        ? { taskId: taskIdOrOptions, ...extra }
        : taskIdOrOptions;
    const taskId = opts.taskId?.trim() || "";
    const jobId = opts.jobId?.trim() || "";
    const resolveJob = opts.resolveJobAttention === true;
    if (!taskId && !(jobId && resolveJob)) return 0;

    const list = this.load();
    const now = Date.now();
    let changed = 0;
    for (const item of list) {
      const matchTaskAlert =
        taskId &&
        (item.dedupeKey === `task:${taskId}:alert` ||
          (item.kind === "task_attention" && item.taskId === taskId));
      const matchJobAlert =
        resolveJob &&
        jobId &&
        (item.dedupeKey === `job:${jobId}:attention` ||
          (item.kind === "task_attention" && item.jobId === jobId && !item.taskId));
      if (matchTaskAlert || matchJobAlert) {
        if (!item.archived || item.unread) {
          item.archived = true;
          item.unread = false;
          item.updatedAt = Math.max(now, item.updatedAt + 1);
          changed += 1;
        }
      }
    }
    if (changed > 0) {
      this.save(list);
    }
    return changed;
  }

  markRead(id: string, unread = false): AssistantInboxItem | null {
    const list = this.load();
    const idx = list.findIndex((item) => item.id === id);
    if (idx < 0) return null;
    if (list[idx].unread === unread) return list[idx];
    list[idx] = {
      ...list[idx],
      unread,
    };
    this.save(list);
    return list[idx];
  }

  markAllRead(): number {
    const list = this.load();
    let changed = 0;
    for (const item of list) {
      if (!item.archived && item.unread) {
        item.unread = false;
        changed += 1;
      }
    }
    if (changed > 0) {
      this.save(list);
    }
    return changed;
  }

  setArchived(id: string, archived: boolean): AssistantInboxItem | null {
    const list = this.load();
    const idx = list.findIndex((item) => item.id === id);
    if (idx < 0) return null;
    const now = Date.now();
    list[idx] = {
      ...list[idx],
      archived,
      ...(archived ? { unread: false } : {}),
      updatedAt: Math.max(now, list[idx].updatedAt + 1),
    };
    this.save(list);
    return list[idx];
  }

  /**
   * 验收或取消时，批量归档关联 itemId / jobId / taskId 的未归档卡片。
   */
  archiveRelated(params: {
    itemId?: string;
    jobId?: string;
    taskId?: string;
    taskIds?: readonly string[];
  }): string[] {
    const list = this.load();
    const taskIdSet = new Set<string>(params.taskIds ?? []);
    if (params.taskId?.trim()) taskIdSet.add(params.taskId.trim());
    const itemId = params.itemId?.trim() || "";
    const jobId = params.jobId?.trim() || "";

    const archivedIds: string[] = [];
    const now = Date.now();
    for (const item of list) {
      const matched =
        (itemId && item.id === itemId) ||
        (jobId && item.jobId === jobId) ||
        (item.taskId ? taskIdSet.has(item.taskId) : false);
      if (matched && (!item.archived || item.unread)) {
        item.archived = true;
        item.unread = false;
        item.updatedAt = Math.max(now, item.updatedAt + 1);
        archivedIds.push(item.id);
      }
    }
    if (archivedIds.length > 0) {
      this.save(list);
    }
    return archivedIds;
  }
}

/* --------------------- 4. AssistantScheduleStore (v2) --------------------- */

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
    ...(obj.model !== undefined
      ? { model: obj.model === null ? null : normalizeAssistantModel(obj.model) }
      : {}),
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
      const obj = parsed as Record<string, unknown>;
      if (obj.version !== 2 || !Array.isArray(obj.schedules)) return [];
      const out: AssistantSchedule[] = [];
      for (const item of obj.schedules) {
        const normalized = normalizeSchedule(item);
        if (normalized) out.push(normalized);
      }
      return out;
    } catch {
      return [];
    }
  }

  save(schedules: readonly AssistantSchedule[]): AssistantSchedule[] {
    const out: AssistantSchedule[] = [];
    for (const raw of schedules) {
      const s = normalizeSchedule(raw);
      if (s) out.push(s);
    }
    writeJsonAtomic(this.filePath, { version: 2, schedules: out });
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
