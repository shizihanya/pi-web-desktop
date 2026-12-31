/**
 * AssistantService（PLAN-06）：双层任务编排生命周期、确定性三步工作区初始化与收件箱协调。
 *
 * 三步确定性初始化时序（防止 403 cwd-denied / 409 trust-not-required / 空载规则）：
 *   Step 1：启动回环 ControlServer（写工作区外 assistant-control.json），
 *           落盘专属工作区资源（.pi/settings.json、.pi/APPEND_SYSTEM.md、.pi/extensions/assistant-core.ts
 *           以及首次创建永不覆盖的 AGENTS.md）；
 *   Step 2：调用 POST /api/cwd/validate 将 assistant-workspace 加入 allowedRoots 并同步显示名称；
 *   Step 3：GET /api/project-trust 检查 → POST /api/project-trust 授权，启动 WorkerMonitor、Scheduler 与对账。
 *
 * 本模块不 import electron，可被回归脚本使用临时目录 + mock PiWebClient 直接验证。
 */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SidebarScope } from "../../shared/types.ts";
import type { CompatVerdict } from "../tabs/compat.ts";
import { ControlServer } from "./control-server.ts";
import { ASSISTANT_EXTENSION_FILENAME, buildAssistantExtensionSource } from "./extension-template.ts";
import type { PiWebClient } from "./pi-web-client.ts";
import {
  AssistantScheduler,
  prepareScheduleUpsert,
  previewScheduleTrigger,
  type ScheduleNotificationEvent,
} from "./scheduler.ts";
import {
  AssistantInboxStore,
  AssistantScheduleStore,
  AssistantStateStore,
  AssistantTaskStore,
  writeTextAtomic,
} from "./stores.ts";
import {
  WORKBENCH_DISPLAY_NAME,
  assistantControlFilePath,
  assistantWorkspaceDir,
  buildAppendSystemPrompt,
  buildAssistantPiSettings,
  buildDefaultWorkspaceAgentsMd,
  isAssistantDisabledByEnv,
  normalizeDirKey,
  resolveRealOrLexicalPath,
  type AssistantControlInfo,
  type AssistantModelsCatalog,
  type AssistantRuntimeStatus,
  type AssistantScheduleActionResult,
  type AssistantScheduleListItem,
  type AssistantSchedulePreviewInput,
  type AssistantSchedulePreviewResult,
  type AssistantScheduleUpsertInput,
  type AssistantSettings,
} from "./types.ts";
import {
  WorkerMonitor,
  type SharedRunningSnapshotLike,
  type WorkerAlertNotification,
} from "./worker-monitor.ts";

export interface AssistantServiceOptions {
  dataDir: string;
  client: PiWebClient;
  getSettings: () => AssistantSettings;
  env?: Record<string, string | undefined>;
  onStatusChange?: (status: AssistantRuntimeStatus) => void;
  onCompat?: (verdict: CompatVerdict) => void;
  onTaskStateChange?: () => void;
  onLog?: (message: string) => void;
  /** 信任授权遇 409 session-busy 时自动重试间隔（默认 2000ms） */
  busyRetryMs?: number;
  getSharedRunningSnapshot?: () => SharedRunningSnapshotLike | null;
  onOpenWorkerTab?: (sessionId: string, options?: { splitRight?: boolean }) => boolean | void;
  onNotifyHighPriority?: (event: WorkerAlertNotification) => void;
  onNotifyScheduleResult?: (event: ScheduleNotificationEvent) => void;
  onScheduleChanged?: () => void;
  onRunScheduleNow?: (
    scheduleId: string,
  ) => Promise<{ ok: boolean; message?: string; error?: string }>;
  startControlServer?: boolean;
  startScheduler?: boolean;
  schedulerPollIntervalMs?: number;
  workerPollIntervalMs?: number;
  workerMicroBatchMs?: number;
  jobIdleGraceMs?: number;
  approvalTtlMs?: number;
}

function writeTextIfChanged(filePath: string, content: string): boolean {
  if (existsSync(filePath)) {
    try {
      if (readFileSync(filePath, "utf8") === content) return false;
    } catch {
      // 读取失败则覆盖写
    }
  }
  writeTextAtomic(filePath, content);
  return true;
}

export class AssistantService {
  readonly workspaceDir: string;
  readonly store: AssistantStateStore;
  readonly taskStore: AssistantTaskStore;
  readonly inboxStore: AssistantInboxStore;
  readonly scheduleStore: AssistantScheduleStore;
  readonly workerMonitor: WorkerMonitor;
  readonly scheduler: AssistantScheduler;
  readonly controlServer: ControlServer;

  private readonly options: AssistantServiceOptions;
  private readonly env: Record<string, string | undefined>;
  private readonly busyRetryMs: number;
  private readonly startControlServerEnabled: boolean;
  private readonly startSchedulerEnabled: boolean;
  private readonly stateListeners = new Set<() => void>();
  private currentStatus: AssistantRuntimeStatus;
  private lastCompat: CompatVerdict;
  private serialChain: Promise<unknown> = Promise.resolve();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private bootReconciled = false;
  private disposed = false;

  constructor(options: AssistantServiceOptions) {
    this.options = options;
    this.env = options.env ?? process.env;
    this.busyRetryMs = Math.max(20, options.busyRetryMs ?? 2_000);
    this.startControlServerEnabled = options.startControlServer !== false;
    this.startSchedulerEnabled = options.startScheduler !== false;
    this.workspaceDir = assistantWorkspaceDir(options.dataDir);
    this.store = new AssistantStateStore(options.dataDir);
    this.taskStore = new AssistantTaskStore(options.dataDir);
    this.inboxStore = new AssistantInboxStore(options.dataDir);
    this.scheduleStore = new AssistantScheduleStore(options.dataDir);

    const notifyTaskStateChange = (): void => {
      options.onTaskStateChange?.();
      for (const listener of this.stateListeners) {
        listener();
      }
    };

    const deliverHiddenCallback = async (sessionId: string, message: string): Promise<boolean> => {
      if (this.controlServer.pushSessionCallback(sessionId, message)) return true;
      // 会话可能已空闲回收：先 get_state 唤醒扩展并短暂等待 SSE 连接
      await options.client.sendAgentCommand(sessionId, { type: "get_state" });
      for (let i = 0; i < 8; i += 1) {
        if (this.controlServer.hasEventClient(sessionId)) {
          return this.controlServer.pushSessionCallback(sessionId, message);
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      return false;
    };

    this.workerMonitor = new WorkerMonitor({
      client: options.client,
      taskStore: this.taskStore,
      inboxStore: this.inboxStore,
      stateStore: this.store,
      dataDir: options.dataDir,
      getSettings: options.getSettings,
      getSharedRunningSnapshot: options.getSharedRunningSnapshot,
      hasPendingApproval: (sessionId) => this.controlServer.approvals.hasPendingForSession(sessionId),
      onNotifyHighPriority: options.onNotifyHighPriority,
      onStateChanged: notifyTaskStateChange,
      onLog: options.onLog,
      deliverHiddenCallback,
      pollIntervalMs: options.workerPollIntervalMs,
      microBatchMs: options.workerMicroBatchMs,
      jobIdleGraceMs: options.jobIdleGraceMs,
    });

    this.scheduler = new AssistantScheduler({
      client: options.client,
      scheduleStore: this.scheduleStore,
      taskStore: this.taskStore,
      inboxStore: this.inboxStore,
      workspaceDir: this.workspaceDir,
      getSettings: options.getSettings,
      getSharedRunningSnapshot: options.getSharedRunningSnapshot,
      getPendingApprovalSummary: (sessionId) =>
        this.controlServer.approvals.getPendingSummaryForSession(sessionId),
      onRetainOrchestrator: () => this.workerMonitor.start(),
      onNotify: options.onNotifyScheduleResult,
      onStateChanged: notifyTaskStateChange,
      onLog: options.onLog,
      pollIntervalMs: options.schedulerPollIntervalMs,
    });

    this.controlServer = new ControlServer({
      dataDir: options.dataDir,
      workspaceDir: this.workspaceDir,
      client: options.client,
      taskStore: this.taskStore,
      scheduleStore: this.scheduleStore,
      workerMonitor: this.workerMonitor,
      getSettings: options.getSettings,
      onOpenWorkerTab: options.onOpenWorkerTab,
      onScheduleChanged: () => {
        this.scheduler.sync();
        options.onScheduleChanged?.();
        notifyTaskStateChange();
      },
      onRunScheduleNow:
        options.onRunScheduleNow ??
        (async (scheduleId) => this.scheduler.triggerNow(scheduleId)),
      onLog: options.onLog,
      approvalTtlMs: options.approvalTtlMs,
    });

    const disabledByEnv = isAssistantDisabledByEnv(this.env);
    const settings = options.getSettings();
    const saved = this.store.load();
    this.currentStatus = {
      enabled: settings.enabled && !disabledByEnv,
      disabledByEnv,
      ready: false,
      degraded: false,
      workspaceTrusted: saved.workspaceTrusted,
      workspaceDir: this.workspaceDir,
      reason: disabledByEnv
        ? "已由环境变量 PI_WEB_DESKTOP_DISABLE_ASSISTANT=1 禁用"
        : settings.enabled
          ? "等待初始化"
          : null,
    };
    this.lastCompat = {
      level: disabledByEnv || !settings.enabled ? "disabled" : "unverified",
      reason: disabledByEnv
        ? "工作台已由环境变量禁用"
        : settings.enabled
          ? "等待工作台初始化"
          : "工作台未启用",
    };
  }

  onTaskStateChanged(cb: () => void): () => void {
    this.stateListeners.add(cb);
    return () => this.stateListeners.delete(cb);
  }

  private emitTaskStateChanged(): void {
    this.options.onTaskStateChange?.();
    for (const listener of this.stateListeners) {
      listener();
    }
  }

  status(): AssistantRuntimeStatus {
    return { ...this.currentStatus };
  }

  compatVerdict(): CompatVerdict {
    return { ...this.lastCompat };
  }

  isEffectivelyEnabled(): boolean {
    return !isAssistantDisabledByEnv(this.env) && this.options.getSettings().enabled;
  }

  getControlServerInfo(): AssistantControlInfo | null {
    return this.controlServer.getInfo();
  }

  activeTaskSummary(): { jobs: number; workers: number; schedules: number; total: number } {
    if (!this.isEffectivelyEnabled()) {
      return { jobs: 0, workers: 0, schedules: 0, total: 0 };
    }
    const jobs = this.workerMonitor.activeStandaloneRunningJobCount();
    const workers = this.workerMonitor.activeTaskCount();
    const schedules = this.scheduler.activeRunCount();
    return { jobs, workers, schedules, total: jobs + workers + schedules };
  }

  activeManagedTaskCount(): number {
    return this.activeTaskSummary().total;
  }

  listSchedules(): AssistantScheduleListItem[] {
    return this.scheduleStore.list().map((item) => ({
      ...item,
      running: this.scheduler.isRunning(item.id),
    }));
  }

  previewSchedule(input: AssistantSchedulePreviewInput): AssistantSchedulePreviewResult {
    return previewScheduleTrigger(input);
  }

  upsertSchedule(input: AssistantScheduleUpsertInput): AssistantScheduleActionResult {
    const cleanId =
      typeof input.id === "string" && input.id.trim() ? input.id.trim() : undefined;
    const existing = cleanId ? this.scheduleStore.get(cleanId) : null;
    const prepared = prepareScheduleUpsert({
      input,
      existing,
    });
    if (!prepared.ok) {
      return { ok: false, error: prepared.error, schedules: this.listSchedules() };
    }
    const saved = this.scheduleStore.upsert(prepared.schedule);
    this.scheduler.sync();
    this.options.onScheduleChanged?.();
    this.emitTaskStateChanged();
    return {
      ok: true,
      message: `已保存定时任务「${saved.name}」`,
      schedules: this.listSchedules(),
    };
  }

  deleteSchedule(id: string): AssistantScheduleActionResult {
    const cleanId = id.trim();
    if (!cleanId) {
      return { ok: false, error: "定时任务 ID 不能为空", schedules: this.listSchedules() };
    }
    const deleted = this.scheduleStore.delete(cleanId);
    if (deleted) {
      this.scheduler.sync();
      this.options.onScheduleChanged?.();
      this.emitTaskStateChanged();
    }
    return {
      ok: deleted,
      ...(deleted ? { message: "已删除定时任务" } : { error: `未找到定时任务：${cleanId}` }),
      schedules: this.listSchedules(),
    };
  }

  runScheduleNow(id: string): AssistantScheduleActionResult {
    const cleanId = id.trim();
    if (!cleanId) {
      return { ok: false, error: "定时任务 ID 不能为空", schedules: this.listSchedules() };
    }
    if (!this.isEffectivelyEnabled() || !this.currentStatus.ready) {
      return {
        ok: false,
        error: "请先启用并等待工作台就绪后再运行定时任务",
        schedules: this.listSchedules(),
      };
    }
    const res = this.scheduler.triggerNow(cleanId);
    this.emitTaskStateChanged();
    return {
      ok: res.ok,
      ...(res.message ? { message: res.message } : {}),
      ...(res.error ? { error: res.error } : {}),
      schedules: this.listSchedules(),
    };
  }

  shouldSuppressNotification(sessionId: string | null): boolean {
    if (!this.isEffectivelyEnabled()) return false;
    return this.workerMonitor.shouldSuppressSessionNotification(sessionId);
  }

  private isWorkspaceRoot(root: string): boolean {
    if (!root || !this.workspaceDir) return false;
    return (
      normalizeDirKey(resolveRealOrLexicalPath(root)) ===
      normalizeDirKey(resolveRealOrLexicalPath(this.workspaceDir))
    );
  }

  /**
   * 为独立打开的会话页签解析对应左侧栏文件夹 Scope：
   *  - 执行会话（Worker）→ 返回真实项目根目录 projectRoot（命中工作台目录时统一命名为「工作台」）；
   *  - 编排会话 / 归档定时任务会话 → 返回 assistant-workspace Scope，避免落入普通页签排除盲区。
   */
  sidebarScopeForSession(sessionId: string): SidebarScope | null {
    const cleanId = sessionId.trim();
    if (!cleanId) return null;

    const task = this.taskStore.findBySessionId(cleanId);
    if (task) {
      if (this.isWorkspaceRoot(task.projectRoot)) {
        return {
          mode: "folder",
          folderKey: this.workspaceDir,
          folderRoot: this.workspaceDir,
          folderName: WORKBENCH_DISPLAY_NAME,
        };
      }
      return {
        mode: "folder",
        folderKey: task.projectRoot,
        folderRoot: task.projectRoot,
      };
    }

    const job = this.taskStore.listJobs().find((j) => j.originSessionId === cleanId);
    if (job) {
      return {
        mode: "folder",
        folderKey: this.workspaceDir,
        folderRoot: this.workspaceDir,
        folderName: WORKBENCH_DISPLAY_NAME,
      };
    }

    const inboxItem = this.inboxStore
      .list()
      .find((item) => item.workerSessionId === cleanId || item.sessionId === cleanId);
    if (inboxItem) {
      if (inboxItem.workerSessionId === cleanId && inboxItem.projectRoot) {
        if (this.isWorkspaceRoot(inboxItem.projectRoot)) {
          return {
            mode: "folder",
            folderKey: this.workspaceDir,
            folderRoot: this.workspaceDir,
            folderName: WORKBENCH_DISPLAY_NAME,
          };
        }
        return {
          mode: "folder",
          folderKey: inboxItem.projectRoot,
          folderRoot: inboxItem.projectRoot,
        };
      }
      if (inboxItem.kind === "schedule_report" || inboxItem.jobId) {
        return {
          mode: "folder",
          folderKey: this.workspaceDir,
          folderRoot: this.workspaceDir,
          folderName: WORKBENCH_DISPLAY_NAME,
        };
      }
      if (inboxItem.projectRoot) {
        if (this.isWorkspaceRoot(inboxItem.projectRoot)) {
          return {
            mode: "folder",
            folderKey: this.workspaceDir,
            folderRoot: this.workspaceDir,
            folderName: WORKBENCH_DISPLAY_NAME,
          };
        }
        return {
          mode: "folder",
          folderKey: inboxItem.projectRoot,
          folderRoot: inboxItem.projectRoot,
        };
      }
    }

    return null;
  }

  /**
   * Step 1：按当前设置落盘专属工作区 .pi 资源（仅变更时写盘），
   * 并按需首次创建 <assistant-workspace>/AGENTS.md（若已存在绝不覆盖）。
   */
  syncWorkspaceFiles(settings: AssistantSettings): { changed: boolean; createdAgentsMd: boolean } {
    mkdirSync(join(this.workspaceDir, ".pi", "extensions"), { recursive: true });

    const piSettingsJson = `${JSON.stringify(buildAssistantPiSettings(settings), null, 2)}\n`;
    const appendSystemMd = buildAppendSystemPrompt(settings);
    const extensionSource = buildAssistantExtensionSource({
      controlFilePath: assistantControlFilePath(this.options.dataDir),
      workspaceDir: this.workspaceDir,
    });

    const changedSettings = writeTextIfChanged(
      join(this.workspaceDir, ".pi", "settings.json"),
      piSettingsJson,
    );
    const changedPrompt = writeTextIfChanged(
      join(this.workspaceDir, ".pi", "APPEND_SYSTEM.md"),
      appendSystemMd,
    );
    const changedExt = writeTextIfChanged(
      join(this.workspaceDir, ".pi", "extensions", ASSISTANT_EXTENSION_FILENAME),
      extensionSource,
    );

    let createdAgentsMd = false;
    const agentsMdPath = join(this.workspaceDir, "AGENTS.md");
    if (!existsSync(agentsMdPath)) {
      writeTextAtomic(agentsMdPath, buildDefaultWorkspaceAgentsMd());
      createdAgentsMd = true;
    }

    return {
      changed: changedSettings || changedPrompt || changedExt,
      createdAgentsMd,
    };
  }

  async ensureReady(): Promise<AssistantRuntimeStatus> {
    return this.runSerialized(() => this.ensureReadyInner());
  }

  async retryTrust(): Promise<AssistantRuntimeStatus> {
    this.options.client.resetAuthCircuit();
    return this.ensureReady();
  }

  onServerRestarted(options: { managed: boolean }): void {
    this.options.client.resetAuthCircuit();
    if (options.managed) {
      this.bootReconciled = false;
      if (this.scheduler.isStarted()) {
        this.scheduler.recheckMissed();
      }
    }
  }

  async onSettingsChanged(
    next: AssistantSettings,
    prev: AssistantSettings,
  ): Promise<AssistantRuntimeStatus> {
    return this.runSerialized(async () => {
      if (this.disposed) return this.status();
      if (isAssistantDisabledByEnv(this.env) || !next.enabled) {
        this.clearRetryTimer();
        this.scheduler.stop();
        this.workerMonitor.stop();
        await this.controlServer.stop();
        const saved = this.store.load();
        const disabledByEnv = isAssistantDisabledByEnv(this.env);
        this.updateState(
          {
            enabled: false,
            disabledByEnv,
            ready: false,
            degraded: false,
            workspaceTrusted: saved.workspaceTrusted,
            reason: disabledByEnv
              ? "已由环境变量 PI_WEB_DESKTOP_DISABLE_ASSISTANT=1 禁用"
              : null,
          },
          {
            level: "disabled",
            reason: disabledByEnv ? "工作台已由环境变量禁用" : "工作台未启用",
          },
        );
        this.emitTaskStateChanged();
        return this.status();
      }

      if (!prev.enabled && next.enabled) {
        const res = await this.ensureReadyInner();
        this.emitTaskStateChanged();
        return res;
      }

      if (next.permissionMode !== prev.permissionMode) {
        this.controlServer.approvals.clearAll();
      }
      this.syncWorkspaceFiles(next);

      if (!this.currentStatus.ready) {
        const res = await this.ensureReadyInner();
        this.emitTaskStateChanged();
        return res;
      }

      this.emitTaskStateChanged();
      return this.status();
    });
  }

  async listModels(): Promise<AssistantModelsCatalog> {
    const targetCwd = existsSync(this.workspaceDir) ? this.workspaceDir : this.options.dataDir;
    let res = await this.options.client.listModels(targetCwd);
    if (!res.ok && res.status === 403 && !res.circuitOpen) {
      const validated = await this.options.client.validateCwd(targetCwd);
      if (validated.ok) {
        res = await this.options.client.listModels(targetCwd);
      } else {
        res = {
          ok: false,
          status: validated.status,
          ...(validated.code ? { code: validated.code } : {}),
          ...(validated.circuitOpen ? { circuitOpen: true } : {}),
          error: validated.error,
        };
      }
    }
    if (!res.ok || !res.data) {
      if (res.circuitOpen) {
        this.markDegraded(res.error ?? "pi-web 鉴权异常，已熔断后台请求");
      }
      return {
        models: [],
        defaultModel: null,
        defaultThinkingLevel: null,
        error: res.error ?? "无法获取模型列表",
      };
    }
    return res.data;
  }

  dispose(): void {
    this.disposed = true;
    this.clearRetryTimer();
    this.scheduler.dispose();
    this.workerMonitor.dispose();
    this.controlServer.cleanupControlFileSync();
    void this.controlServer.stop();
  }

  async shutdown(timeoutMs = 1_500): Promise<void> {
    this.disposed = true;
    this.clearRetryTimer();
    this.workerMonitor.dispose();
    this.controlServer.cleanupControlFileSync();
    await Promise.race([
      Promise.allSettled([this.scheduler.shutdown(timeoutMs), this.controlServer.stop()]),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.max(50, timeoutMs));
        timer.unref?.();
      }),
    ]);
  }

  private async ensureReadyInner(): Promise<AssistantRuntimeStatus> {
    if (this.disposed) return this.status();
    const disabledByEnv = isAssistantDisabledByEnv(this.env);
    const settings = this.options.getSettings();
    const saved = this.store.load();

    if (disabledByEnv || !settings.enabled) {
      this.clearRetryTimer();
      this.scheduler.stop();
      this.workerMonitor.stop();
      await this.controlServer.stop();
      this.updateState(
        {
          enabled: false,
          disabledByEnv,
          ready: false,
          degraded: false,
          workspaceTrusted: saved.workspaceTrusted,
          reason: disabledByEnv
            ? "已由环境变量 PI_WEB_DESKTOP_DISABLE_ASSISTANT=1 禁用"
            : null,
        },
        {
          level: "disabled",
          reason: disabledByEnv ? "工作台已由环境变量禁用" : "工作台未启用",
        },
      );
      return this.status();
    }

    if (this.options.client.isAuthCircuitOpen()) {
      this.scheduler.stop();
      this.workerMonitor.stop();
      const info = this.options.client.authCircuitInfo();
      this.markDegraded(info.reason ?? "鉴权已熔断，请检查登录状态或密码后重试");
      return this.status();
    }

    // Step 1：启动 ControlServer 并落盘 .pi 资源与首次 AGENTS.md
    try {
      if (this.startControlServerEnabled && !this.controlServer.isRunning()) {
        await this.controlServer.start();
      }
      this.syncWorkspaceFiles(settings);
    } catch (error) {
      const msg = `初始化编排工作区失败：${error instanceof Error ? error.message : String(error)}`;
      this.markDegraded(msg, false);
      return this.status();
    }

    // Step 2：通过 /api/cwd/validate 注册 allowedRoots 并同步分组显示名
    const validateRes = await this.options.client.validateCwd(this.workspaceDir);
    if (!validateRes.ok) {
      this.markDegraded(validateRes.error ?? "注册工作台目录白名单失败", saved.workspaceTrusted);
      return this.status();
    }
    if (validateRes.data?.projectKey) {
      await this.options.client.renameProject(validateRes.data.projectKey, WORKBENCH_DISPLAY_NAME);
    }

    // Step 3：校验并授权项目信任
    const trustCheck = await this.options.client.getProjectTrust(this.workspaceDir);
    if (!trustCheck.ok || !trustCheck.data) {
      if (trustCheck.status === 403) {
        this.markDegraded(
          "工作台目录尚未加入 pi-web 允许列表（403 cwd-denied），请点击重试授权",
          false,
        );
      } else {
        this.markDegraded(
          trustCheck.error ?? "检查工作台目录信任状态失败",
          saved.workspaceTrusted,
        );
      }
      return this.status();
    }

    let workspaceTrusted = trustCheck.data.trusted || !trustCheck.data.requiresTrust;
    if (trustCheck.data.requiresTrust && !trustCheck.data.trusted) {
      const trustRes = await this.options.client.trustProject(this.workspaceDir);
      if (trustRes.ok) {
        workspaceTrusted = true;
      } else if (trustRes.status === 409 && trustRes.code === "trust-not-required") {
        workspaceTrusted = true;
      } else if (trustRes.status === 409 && trustRes.code === "session-busy") {
        this.store.patch({ workspaceTrusted: false });
        this.scheduleTrustRetry();
        this.markDegraded(
          "编排工作区中有会话正忙（409 session-busy），等待空闲后自动重试信任授权",
          false,
        );
        return this.status();
      } else {
        this.store.patch({ workspaceTrusted: false });
        this.markDegraded(
          trustRes.error ?? "工作台目录信任授权失败，请点击重试授权",
          false,
        );
        return this.status();
      }
    }

    this.clearRetryTimer();
    this.store.patch({ workspaceTrusted });
    this.updateState(
      {
        enabled: true,
        disabledByEnv: false,
        ready: true,
        degraded: false,
        workspaceTrusted,
        reason: null,
      },
      {
        level: "compatible",
        reason: "编排工作区已受信任，任务编排与收件箱服务已就绪",
      },
    );

    this.workerMonitor.start();
    if (this.startSchedulerEnabled) {
      this.scheduler.start();
    }
    if (!this.bootReconciled) {
      this.bootReconciled = true;
      void this.workerMonitor
        .reconcileOnBoot()
        .then(() => this.workerMonitor.pruneDeletedHistorySessions())
        .catch((error: unknown) => {
          this.options.onLog?.(`[assistant] 启动对账或历史清理失败：${String(error)}`);
        });
    }
    this.emitTaskStateChanged();
    return this.status();
  }

  private scheduleTrustRetry(): void {
    if (this.disposed || this.retryTimer !== null) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.disposed || !this.isEffectivelyEnabled()) return;
      void this.ensureReady();
    }, this.busyRetryMs);
    this.retryTimer.unref?.();
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private markDegraded(
    reason: string,
    workspaceTrusted = this.currentStatus.workspaceTrusted,
  ): void {
    this.scheduler.stop();
    this.workerMonitor.stop();
    this.options.onLog?.(`[assistant] 降级：${reason}`);
    this.updateState(
      {
        enabled: true,
        disabledByEnv: false,
        ready: false,
        degraded: true,
        workspaceTrusted,
        reason,
      },
      {
        level: "degraded",
        reason,
      },
    );
    this.emitTaskStateChanged();
  }

  private updateState(
    next: Omit<AssistantRuntimeStatus, "workspaceDir">,
    verdict: CompatVerdict,
  ): void {
    this.currentStatus = {
      ...next,
      workspaceDir: this.workspaceDir,
    };
    this.lastCompat = verdict;
    this.options.onCompat?.({ ...verdict });
    this.options.onStatusChange?.(this.status());
  }

  private runSerialized<T>(task: () => Promise<T>): Promise<T> {
    const next = this.serialChain.then(task, task);
    this.serialChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}
