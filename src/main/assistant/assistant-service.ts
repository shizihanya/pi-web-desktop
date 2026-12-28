/**
 * AssistantService（PLAN-05 Phase 1）：助手生命周期、确定性三步初始化与设置热同步。
 *
 * 三步确定性初始化时序（防止 403 cwd-denied / 409 trust-not-required / 空载规则）：
 *   Step 1：写入专属工作区磁盘资源（.pi/settings.json、.pi/APPEND_SYSTEM.md、memory/）；
 *   Step 2：调用 POST /api/cwd/validate 将 assistant-workspace 加入 allowedRoots，
 *           并校验已保存的 mainSessionId 是否真实落盘（404 则清空，交由页签打开 ?cwd= 直接开首轮对话）；
 *   Step 3：GET /api/project-trust 检查 → 空闲时 POST /api/project-trust 授权并自动 reload；
 *           若存在已落盘主会话则开启 set_auto_compaction。
 *
 * 本模块不 import electron，可被回归脚本使用临时目录 + mock PiWebClient 直接验证。
 */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SidebarScope } from "../../shared/types.ts";
import type { CompatVerdict } from "../tabs/compat.ts";
import { normalizeFolderPath } from "../tabs/sidebar-scope-model.ts";
import { ControlServer } from "./control-server.ts";
import { ASSISTANT_EXTENSION_FILENAME, buildAssistantExtensionSource } from "./extension-template.ts";
import { isBusyAgentState, type PiWebClient, type SessionSummaryInfo } from "./pi-web-client.ts";
import {
  AssistantScheduler,
  prepareScheduleUpsert,
  previewScheduleTrigger,
  type ScheduleNotificationEvent,
} from "./scheduler.ts";
import {
  AssistantScheduleStore,
  AssistantStateStore,
  AssistantTaskStore,
  writeTextAtomic,
} from "./stores.ts";
import {
  assistantControlFilePath,
  assistantTasksGeneralDir,
  assistantWorkspaceDir,
  buildAppendSystemPrompt,
  buildAssistantPiSettings,
  isAssistantDisabledByEnv,
  sameAssistantModel,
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
  onLog?: (message: string) => void;
  /** 主会话正忙时延迟热同步 / 信任重试间隔（默认 2000ms） */
  busyRetryMs?: number;
  /** Phase 2：共享全局运行快照、打开 Worker 页签、高优通知与主会话刷新回调 */
  getSharedRunningSnapshot?: () => SharedRunningSnapshotLike | null;
  isSessionOpenInAnyTab?: (sessionId: string) => boolean;
  onOpenWorkerTab?: (sessionId: string, options?: { splitRight?: boolean }) => boolean | void;
  onNotifyHighPriority?: (event: WorkerAlertNotification) => void;
  onNotifyScheduleResult?: (event: ScheduleNotificationEvent) => void;
  onRefreshMainTab?: (mainSessionId: string) => void;
  onScheduleChanged?: () => void;
  onRunScheduleNow?: (scheduleId: string) => Promise<{ ok: boolean; message?: string; error?: string }>;
  preCompactExtractor?: (input: {
    sessionId: string;
    text: string;
    signal: AbortSignal;
  }) => Promise<string | null>;
  startControlServer?: boolean;
  startScheduler?: boolean;
  schedulerPollIntervalMs?: number;
  workerPollIntervalMs?: number;
  workerMicroBatchMs?: number;
  approvalTtlMs?: number;
}

interface PendingHotSync {
  reload: boolean;
  updateName: boolean;
  updateModel: boolean;
  retryTrust: boolean;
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
  readonly tasksGeneralDir: string;
  readonly store: AssistantStateStore;
  readonly taskStore: AssistantTaskStore;
  readonly scheduleStore: AssistantScheduleStore;
  readonly workerMonitor: WorkerMonitor;
  readonly scheduler: AssistantScheduler;
  readonly controlServer: ControlServer;

  private readonly options: AssistantServiceOptions;
  private readonly env: Record<string, string | undefined>;
  private readonly busyRetryMs: number;
  private readonly startControlServerEnabled: boolean;
  private readonly startSchedulerEnabled: boolean;
  private currentStatus: AssistantRuntimeStatus;
  private lastCompat: CompatVerdict;
  private serialChain: Promise<unknown> = Promise.resolve();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingHotSync: PendingHotSync = {
    reload: false,
    updateName: false,
    updateModel: false,
    retryTrust: false,
  };
  private bootReconciled = false;
  private disposed = false;

  constructor(options: AssistantServiceOptions) {
    this.options = options;
    this.env = options.env ?? process.env;
    this.busyRetryMs = Math.max(20, options.busyRetryMs ?? 2_000);
    this.startControlServerEnabled = options.startControlServer !== false;
    this.startSchedulerEnabled = options.startScheduler !== false;
    this.workspaceDir = assistantWorkspaceDir(options.dataDir);
    this.tasksGeneralDir = assistantTasksGeneralDir(options.dataDir);
    this.store = new AssistantStateStore(options.dataDir);
    this.taskStore = new AssistantTaskStore(options.dataDir);
    this.scheduleStore = new AssistantScheduleStore(options.dataDir);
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
      stateStore: this.store,
      dataDir: options.dataDir,
      getSettings: options.getSettings,
      getMainSessionId: () => this.currentStatus.mainSessionId,
      getSharedRunningSnapshot: options.getSharedRunningSnapshot,
      isSessionOpenInAnyTab: options.isSessionOpenInAnyTab,
      onNotifyHighPriority: options.onNotifyHighPriority,
      onRefreshMainTab: options.onRefreshMainTab,
      onLog: options.onLog,
      deliverHiddenCallback,
      pollIntervalMs: options.workerPollIntervalMs,
      microBatchMs: options.workerMicroBatchMs,
    });
    this.scheduler = new AssistantScheduler({
      client: options.client,
      scheduleStore: this.scheduleStore,
      workspaceDir: this.workspaceDir,
      getSettings: options.getSettings,
      getMainSessionId: () => this.currentStatus.mainSessionId,
      getSharedRunningSnapshot: options.getSharedRunningSnapshot,
      deliverHiddenCallback,
      onNotify: options.onNotifyScheduleResult,
      onRefreshMainTab: options.onRefreshMainTab,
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
      getMainSessionId: () => this.currentStatus.mainSessionId,
      onOpenWorkerTab: options.onOpenWorkerTab,
      onScheduleChanged: () => {
        this.scheduler.sync();
        options.onScheduleChanged?.();
      },
      onRunScheduleNow:
        options.onRunScheduleNow ??
        (async (scheduleId) => this.scheduler.triggerNow(scheduleId)),
      preCompactExtractor:
        options.preCompactExtractor ??
        ((input) => this.runDefaultPreCompactExtractor(input)),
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
      mainSessionId: saved.mainSessionId,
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
        ? "全局助手已由环境变量禁用"
        : settings.enabled
          ? "等待助手初始化"
          : "全局助手未启用",
    };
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

  activeTaskSummary(): { workers: number; schedules: number; total: number } {
    if (!this.isEffectivelyEnabled()) {
      return { workers: 0, schedules: 0, total: 0 };
    }
    const workers = this.workerMonitor.activeTaskCount();
    const schedules = this.scheduler.activeRunCount();
    return { workers, schedules, total: workers + schedules };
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
        error: "请先启用并等待全局助手就绪后再运行定时任务",
        schedules: this.listSchedules(),
      };
    }
    const res = this.scheduler.triggerNow(cleanId);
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

  /** 为独立打开的 Worker 页签返回对应任务组文件夹 scope，避免落入普通页签排除盲区 */
  sidebarScopeForSession(sessionId: string): SidebarScope | null {
    const task = this.taskStore.findBySessionId(sessionId);
    if (!task) return null;
    return {
      mode: "folder",
      folderKey: task.groupRoot,
      folderRoot: task.groupRoot,
      ...(task.groupLabel ? { folderName: task.groupLabel } : {}),
    };
  }

  /** Step 1：按当前设置落盘专属目录与 .pi 资源（仅变更时写盘） */
  syncWorkspaceFiles(settings: AssistantSettings): { changed: boolean } {
    mkdirSync(join(this.workspaceDir, ".pi", "extensions"), { recursive: true });
    mkdirSync(join(this.workspaceDir, "memory", "daily"), { recursive: true });
    mkdirSync(join(this.workspaceDir, "memory", "notes"), { recursive: true });
    mkdirSync(this.tasksGeneralDir, { recursive: true });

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
    return { changed: changedSettings || changedPrompt || changedExt };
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
        this.resetPendingHotSync();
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
            mainSessionId: saved.mainSessionId,
            reason: disabledByEnv
              ? "已由环境变量 PI_WEB_DESKTOP_DISABLE_ASSISTANT=1 禁用"
              : null,
          },
          {
            level: "disabled",
            reason: disabledByEnv ? "全局助手已由环境变量禁用" : "全局助手未启用",
          },
        );
        return this.status();
      }

      if (!prev.enabled && next.enabled) {
        return this.ensureReadyInner();
      }

      // 保持启用：同步磁盘资源并按需热重载到存活主对话
      if (next.permissionMode !== prev.permissionMode) {
        this.controlServer.approvals.clearAll();
      }
      const files = this.syncWorkspaceFiles(next);
      const nameChanged = next.displayName !== prev.displayName;
      const modelChanged = !sameAssistantModel(next.model, prev.model);
      const promptChanged =
        files.changed ||
        nameChanged ||
        next.permissionMode !== prev.permissionMode ||
        next.builtinMemoryEnabled !== prev.builtinMemoryEnabled;

      if (!this.currentStatus.ready) {
        return this.ensureReadyInner();
      }

      if (!nameChanged && !modelChanged && !promptChanged) {
        return this.status();
      }

      // 尚未发出首条消息（mainSessionId 为 null）时，磁盘上的 .pi/settings.json 与 APPEND_SYSTEM.md 已更新，
      // 下次对话会自动读取最新配置，无需调用 reload 报错。
      if (!this.currentStatus.mainSessionId) {
        if (nameChanged) {
          await this.syncWorkspaceDisplayName(next.displayName);
        }
        this.options.onLog?.("[assistant] 专属目录配置已更新，首轮对话发送时生效");
        return this.status();
      }

      if (promptChanged) this.pendingHotSync.reload = true;
      if (nameChanged) this.pendingHotSync.updateName = true;
      if (modelChanged) this.pendingHotSync.updateModel = true;

      await this.flushPendingHotSync(next);
      return this.status();
    });
  }

  /**
   * 校验会话是否可作为助手主会话：已落盘（非 transient）、非旁聊、且若返回目录信息则必须归属 assistant-workspace。
   */
  private validateMainSessionCandidate(summary: SessionSummaryInfo): { ok: true } | { ok: false; reason: string } {
    if (!summary.exists || summary.transient) {
      return { ok: false, reason: "未落盘或已删除" };
    }
    if (summary.relationKind === "side") {
      return { ok: false, reason: "属于旁聊会话（side chat）" };
    }
    const workspaceNorm = normalizeFolderPath(this.workspaceDir);
    const hasDirInfo = Boolean(summary.cwd || summary.projectRoot);
    if (hasDirInfo) {
      const cwdMatch = summary.cwd ? normalizeFolderPath(summary.cwd) === workspaceNorm : false;
      const rootMatch = summary.projectRoot
        ? normalizeFolderPath(summary.projectRoot) === workspaceNorm
        : false;
      if (!cwdMatch && !rootMatch) {
        return {
          ok: false,
          reason: `目录不匹配（实际 ${summary.cwd ?? summary.projectRoot}）`,
        };
      }
    }
    return { ok: true };
  }

  /**
   * 首次在助手固定页签发出消息落盘后，前端 URL 切为 ?session=<id>，由此绑定唯一主会话。
   * 已有 mainSessionId 时直接忽略，避免用户打开原生旁聊时误覆盖主对话。
   */
  async bindMainSession(sessionId: string): Promise<AssistantRuntimeStatus> {
    const cleanId = sessionId.trim();
    if (!cleanId) return this.status();
    return this.runSerialized(async () => {
      if (this.disposed || !this.isEffectivelyEnabled()) return this.status();
      const saved = this.store.load();
      if (saved.mainSessionId) {
        return this.status();
      }
      const summaryRes = await this.options.client.getSessionSummary(cleanId);
      if (!summaryRes.ok || !summaryRes.data) {
        this.options.onLog?.(
          `[assistant] 暂不绑定主会话 ${cleanId}：校验失败（${summaryRes.error ?? summaryRes.status}）`,
        );
        return this.status();
      }
      const check = this.validateMainSessionCandidate(summaryRes.data);
      if (!check.ok) {
        this.options.onLog?.(`[assistant] 拒绝绑定主会话 ${cleanId}：${check.reason}`);
        return this.status();
      }
      this.store.patch({ mainSessionId: cleanId });
      this.currentStatus = {
        ...this.currentStatus,
        mainSessionId: cleanId,
      };
      this.options.onStatusChange?.(this.status());
      this.options.onLog?.(`[assistant] 已绑定主会话：${cleanId}`);

      const settings = this.options.getSettings();
      const compactRes = await this.options.client.sendAgentCommand(cleanId, {
        type: "set_auto_compaction",
        enabled: true,
      });
      if (!compactRes.ok) {
        this.options.onLog?.(
          `[assistant] 开启主会话自动压缩失败：${compactRes.error ?? compactRes.status}`,
        );
      }
      await this.options.client.sendAgentCommand(cleanId, {
        type: "set_session_name",
        name: settings.displayName,
      });
      if (settings.model) {
        await this.applyModelOverride(cleanId, settings.model);
      }
      return this.status();
    });
  }

  async listModels(): Promise<AssistantModelsCatalog> {
    // 禁止在禁用状态下为查模型擅自创建 assistant-workspace；若尚未创建则回退到已存在的 dataDir。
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
    this.resetPendingHotSync();
    this.scheduler.dispose();
    this.workerMonitor.dispose();
    this.controlServer.cleanupControlFileSync();
    void this.controlServer.stop();
  }

  /** 应用退出时的异步收尾：限时等待运行中定时任务发送 abort 与归档请求，并关闭 ControlServer */
  async shutdown(timeoutMs = 1_500): Promise<void> {
    this.disposed = true;
    this.clearRetryTimer();
    this.resetPendingHotSync();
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
      this.resetPendingHotSync();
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
          mainSessionId: saved.mainSessionId,
          reason: disabledByEnv
            ? "已由环境变量 PI_WEB_DESKTOP_DISABLE_ASSISTANT=1 禁用"
            : null,
        },
        {
          level: "disabled",
          reason: disabledByEnv ? "全局助手已由环境变量禁用" : "全局助手未启用",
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

    // Step 1：先启动 ControlServer（写入工作区外的 assistant-control.json），
    // 再落盘 .pi/settings.json、.pi/APPEND_SYSTEM.md 与 .pi/extensions/assistant-core.ts（确保 requiresTrust === true）
    let workspaceFilesChanged = false;
    try {
      if (this.startControlServerEnabled && !this.controlServer.isRunning()) {
        await this.controlServer.start();
      }
      workspaceFilesChanged = this.syncWorkspaceFiles(settings).changed;
    } catch (error) {
      const msg = `初始化助手目录失败：${error instanceof Error ? error.message : String(error)}`;
      this.markDegraded(msg, saved.mainSessionId, false);
      return this.status();
    }

    // Step 2：通过 /api/cwd/validate 注册 allowedRoots（不创建未落盘的幽灵会话）
    const validateRes = await this.options.client.validateCwd(this.workspaceDir);
    if (!validateRes.ok) {
      this.markDegraded(
        validateRes.error ?? "注册助手目录白名单失败",
        saved.mainSessionId,
        saved.workspaceTrusted,
      );
      return this.status();
    }
    if (validateRes.data?.projectKey) {
      await this.options.client.renameProject(validateRes.data.projectKey, settings.displayName);
    }

    let mainSessionId = saved.mainSessionId;
    if (mainSessionId) {
      const summaryRes = await this.options.client.getSessionSummary(mainSessionId);
      if (!summaryRes.ok || !summaryRes.data) {
        this.markDegraded(
          summaryRes.error ?? "校验助手主会话状态失败",
          mainSessionId,
          saved.workspaceTrusted,
        );
        return this.status();
      }
      const check = this.validateMainSessionCandidate(summaryRes.data);
      if (!check.ok) {
        this.options.onLog?.(
          `[assistant] 原主会话 ${mainSessionId} 无效（${check.reason}），已清空等待首轮对话重新绑定`,
        );
        mainSessionId = null;
        this.store.patch({ mainSessionId: null });
      }
    }

    // Step 3：校验并授权项目信任（空闲会话会自动 reload）
    const trustCheck = await this.options.client.getProjectTrust(this.workspaceDir);
    if (!trustCheck.ok || !trustCheck.data) {
      if (trustCheck.status === 403) {
        this.markDegraded(
          "助手目录尚未加入 pi-web 允许列表（403 cwd-denied），请点击重试授权",
          mainSessionId,
          false,
        );
      } else {
        this.markDegraded(
          trustCheck.error ?? "检查助手工作区信任状态失败",
          mainSessionId,
          saved.workspaceTrusted,
        );
      }
      return this.status();
    }

    let workspaceTrusted = trustCheck.data.trusted || !trustCheck.data.requiresTrust;
    let justTrusted = false;
    if (trustCheck.data.requiresTrust && !trustCheck.data.trusted) {
      if (mainSessionId) {
        const agentRes = await this.options.client.getAgent(mainSessionId, { systemPrompt: false });
        if (agentRes.ok && agentRes.data?.running && isBusyAgentState(agentRes.data.state)) {
          this.store.patch({ workspaceTrusted: false });
          this.pendingHotSync.retryTrust = true;
          this.scheduleRetry();
          this.markDegraded(
            "助手主对话正在运行，等待空闲后自动完成工作区信任授权",
            mainSessionId,
            false,
          );
          return this.status();
        }
      }

      const trustRes = await this.options.client.trustProject(this.workspaceDir);
      if (trustRes.ok) {
        workspaceTrusted = true;
        justTrusted = true;
      } else if (trustRes.status === 409 && trustRes.code === "trust-not-required") {
        workspaceTrusted = true;
      } else if (trustRes.status === 409 && trustRes.code === "session-busy") {
        this.store.patch({ workspaceTrusted: false });
        this.pendingHotSync.retryTrust = true;
        this.scheduleRetry();
        this.markDegraded(
          "助手主对话正忙（409 session-busy），等待空闲后重试信任授权",
          mainSessionId,
          false,
        );
        return this.status();
      } else {
        this.store.patch({ workspaceTrusted: false });
        this.markDegraded(
          trustRes.error ?? "助手工作区信任授权失败，请点击重试授权",
          mainSessionId,
          false,
        );
        return this.status();
      }
    }

    this.store.patch({ mainSessionId, workspaceTrusted });

    // 若已存在已落盘主会话，在 .pi/ 文件变更且未刚触发 trust reload 时立即 reload，
    // 并确保开启自动压缩与指定模型同步。
    let deferredReload = false;
    if (mainSessionId) {
      if (workspaceFilesChanged && !justTrusted) {
        const agentRes = await this.options.client.getAgent(mainSessionId, { systemPrompt: false });
        if (!agentRes.ok && agentRes.circuitOpen) {
          this.markDegraded(agentRes.error ?? "鉴权已熔断", mainSessionId, workspaceTrusted);
          return this.status();
        }
        if (agentRes.ok && agentRes.data?.running && isBusyAgentState(agentRes.data.state)) {
          deferredReload = true;
          this.pendingHotSync.reload = true;
          this.options.onLog?.("[assistant] 专属目录已更新，主会话正忙，挂起 reload 至空闲后执行");
        } else {
          const reloadRes = await this.options.client.sendAgentCommand(mainSessionId, {
            type: "reload",
          });
          if (!reloadRes.ok && reloadRes.circuitOpen) {
            this.markDegraded(reloadRes.error ?? "鉴权已熔断", mainSessionId, workspaceTrusted);
            return this.status();
          }
          if (reloadRes.ok) {
            this.options.onLog?.("[assistant] 检测到专属目录配置变化，已 reload 主会话");
          }
        }
      }

      const compactRes = await this.options.client.sendAgentCommand(mainSessionId, {
        type: "set_auto_compaction",
        enabled: true,
      });
      if (!compactRes.ok && compactRes.circuitOpen) {
        this.markDegraded(compactRes.error ?? "鉴权已熔断", mainSessionId, workspaceTrusted);
        return this.status();
      }

      if (settings.model) {
        await this.applyModelOverride(mainSessionId, settings.model);
      }
    }

    if (deferredReload) {
      this.scheduleRetry();
    } else {
      this.clearRetryTimer();
      this.resetPendingHotSync();
    }
    this.updateState(
      {
        enabled: true,
        disabledByEnv: false,
        ready: true,
        degraded: false,
        workspaceTrusted,
        mainSessionId,
        reason: null,
      },
      {
        level: "compatible",
        reason: mainSessionId
          ? "助手专属工作区已受信任，主会话就绪并开启自动压缩"
          : "助手专属工作区已受信任，等待首轮对话创建并绑定主会话",
      },
    );
    this.workerMonitor.start();
    if (this.startSchedulerEnabled) {
      this.scheduler.start();
    }
    if (!this.bootReconciled) {
      this.bootReconciled = true;
      void this.workerMonitor.reconcileOnBoot().catch((error: unknown) => {
        this.options.onLog?.(`[assistant] 启动对账失败：${String(error)}`);
      });
    }
    return this.status();
  }

  private async flushPendingHotSync(settings: AssistantSettings): Promise<void> {
    const mainSessionId = this.currentStatus.mainSessionId;
    if (!mainSessionId) return;

    const agentRes = await this.options.client.getAgent(mainSessionId, { systemPrompt: false });
    if (!agentRes.ok) {
      if (agentRes.circuitOpen) {
        this.markDegraded(agentRes.error ?? "鉴权已熔断", mainSessionId, this.currentStatus.workspaceTrusted);
      }
      return;
    }

    if (agentRes.data?.running && isBusyAgentState(agentRes.data.state)) {
      this.options.onLog?.("[assistant] 主会话正在运行，热同步已挂起至空闲后执行");
      this.scheduleRetry();
      return;
    }

    if (this.pendingHotSync.retryTrust) {
      await this.ensureReadyInner();
      return;
    }

    if (this.pendingHotSync.reload) {
      const reloadRes = await this.options.client.sendAgentCommand(mainSessionId, {
        type: "reload",
      });
      if (!reloadRes.ok) {
        if (reloadRes.circuitOpen) {
          this.markDegraded(reloadRes.error ?? "鉴权已熔断", mainSessionId, this.currentStatus.workspaceTrusted);
          return;
        }
        if (reloadRes.status === 404) {
          this.options.onLog?.(`[assistant] 主会话 ${mainSessionId} 已不存在（404），清空绑定`);
          this.store.patch({ mainSessionId: null });
          this.currentStatus = { ...this.currentStatus, mainSessionId: null };
          this.options.onStatusChange?.(this.status());
          this.resetPendingHotSync();
          this.clearRetryTimer();
          return;
        }
        this.options.onLog?.(`[assistant] reload 失败：${reloadRes.error ?? reloadRes.status}`);
      }
      this.pendingHotSync.reload = false;
    }

    if (this.pendingHotSync.updateName) {
      await this.options.client.sendAgentCommand(mainSessionId, {
        type: "set_session_name",
        name: settings.displayName,
      });
      await this.syncWorkspaceDisplayName(settings.displayName);
      this.pendingHotSync.updateName = false;
    }

    if (this.pendingHotSync.updateModel && settings.model) {
      await this.applyModelOverride(mainSessionId, settings.model);
      this.pendingHotSync.updateModel = false;
    } else {
      this.pendingHotSync.updateModel = false;
    }

    await this.options.client.sendAgentCommand(mainSessionId, {
      type: "set_auto_compaction",
      enabled: true,
    });
    this.clearRetryTimer();
    this.options.onLog?.("[assistant] 设置已热同步到主对话");
  }

  private async syncWorkspaceDisplayName(displayName: string): Promise<void> {
    try {
      const validateRes = await this.options.client.validateCwd(this.workspaceDir);
      if (validateRes.ok && validateRes.data?.projectKey) {
        await this.options.client.renameProject(validateRes.data.projectKey, displayName);
      }
    } catch {
      // best-effort
    }
  }

  private async applyModelOverride(
    sessionId: string,
    model: NonNullable<AssistantSettings["model"]>,
  ): Promise<void> {
    await this.options.client.sendAgentCommand(sessionId, {
      type: "set_model",
      provider: model.provider,
      modelId: model.modelId,
    });
    if (model.thinkingLevel) {
      await this.options.client.sendAgentCommand(sessionId, {
        type: "set_thinking_level",
        level: model.thinkingLevel,
      });
    }
  }

  private hasPendingHotSync(): boolean {
    return (
      this.pendingHotSync.reload ||
      this.pendingHotSync.updateName ||
      this.pendingHotSync.updateModel ||
      this.pendingHotSync.retryTrust
    );
  }

  private resetPendingHotSync(): void {
    this.pendingHotSync = {
      reload: false,
      updateName: false,
      updateModel: false,
      retryTrust: false,
    };
  }

  private scheduleRetry(): void {
    if (this.disposed || this.retryTimer !== null) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.disposed || !this.isEffectivelyEnabled() || !this.hasPendingHotSync()) return;
      void this.runSerialized(async () => {
        if (this.disposed || !this.isEffectivelyEnabled()) return;
        await this.flushPendingHotSync(this.options.getSettings());
      });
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
    mainSessionId = this.currentStatus.mainSessionId,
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
        mainSessionId,
        reason,
      },
      {
        level: "degraded",
        reason,
      },
    );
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

  /**
   * 默认轻量无头压缩前记忆抽取器（≤12s 超时、Fail-Open）：
   * - 运行在 assistant-tasks/general 目录（不加载 assistant-workspace 下的扩展，零重入风险）；
   * - toolNames: [] 禁用一切工具调用，纯文本快速提炼关键增量；
   * - 结束或超时后立即自动归档临时会话，失败返回 null 回落正则兜底。
   */
  private async runDefaultPreCompactExtractor(input: {
    sessionId: string;
    text: string;
    signal: AbortSignal;
  }): Promise<string | null> {
    if (this.disposed || !this.isEffectivelyEnabled() || input.signal.aborted) return null;
    if (this.options.client.isAuthCircuitOpen() || !this.options.client.baseUrl()) return null;
    const trimmed = input.text.trim();
    if (trimmed.length < 160) return null;

    const controller = new AbortController();
    const onExternalAbort = (): void => controller.abort();
    input.signal.addEventListener("abort", onExternalAbort, { once: true });
    if (input.signal.aborted) controller.abort();
    const timer = setTimeout(() => controller.abort(), 12_000);
    timer.unref?.();

    let tempSessionId: string | null = null;
    let tempRunning = false;

    try {
      mkdirSync(this.tasksGeneralDir, { recursive: true });
      const valRes = await this.options.client.validateCwd(this.tasksGeneralDir, {
        timeoutMs: 4_000,
        signal: controller.signal,
      });
      if (!valRes.ok || controller.signal.aborted) return null;

      const settings = this.options.getSettings();
      const prompt = [
        "请从以下即将被压缩归档的对话片段中，仅提炼值得记入每日工作日志的增量要点（关键决定、用户偏好变更、未完成待办、重要结论、阻塞问题）。",
        "要求：输出简短 Markdown 无序列表（最多 8 条，每条不超过 120 字）；若无任何值得记录的实质信息，仅输出 NONE。",
        "",
        "<conversation_excerpt>",
        trimmed.slice(0, 16_000),
        "</conversation_excerpt>",
      ].join("\n");

      const createRes = await this.options.client.createAndPromptSession(
        {
          cwd: this.tasksGeneralDir,
          message: prompt,
          toolNames: [],
          ...(settings.model
            ? { provider: settings.model.provider, modelId: settings.model.modelId }
            : {}),
        },
        { timeoutMs: 6_000, signal: controller.signal },
      );
      if (!createRes.ok || !createRes.data?.sessionId) return null;
      tempSessionId = createRes.data.sessionId;
      tempRunning = true;
      const startedAt = Date.now();
      let sawBusy = false;

      await this.options.client
        .renameSession(tempSessionId, "[自动归档] 压缩前记忆提炼")
        .catch(() => null);

      while (!controller.signal.aborted) {
        const waited = await new Promise<boolean>((resolveWait) => {
          const onAbort = (): void => {
            clearTimeout(pollTimer);
            resolveWait(false);
          };
          const pollTimer = setTimeout(() => {
            controller.signal.removeEventListener("abort", onAbort);
            resolveWait(true);
          }, 400);
          controller.signal.addEventListener("abort", onAbort, { once: true });
        });
        if (!waited) break;

        const live = await this.options.client.getAgent(tempSessionId, {
          systemPrompt: false,
          timeoutMs: 3_000,
          signal: controller.signal,
        });
        if (!live.ok) break;
        if (live.data?.running && isBusyAgentState(live.data.state)) {
          sawBusy = true;
          continue;
        }

        if (!sawBusy) {
          const snap = await this.options.client.getRunningSnapshot({
            timeoutMs: 3_000,
            signal: controller.signal,
          });
          if (
            snap.ok &&
            snap.data &&
            (snap.data.runningSessionIds.includes(tempSessionId) ||
              snap.data.subagentsActiveSessionIds.includes(tempSessionId))
          ) {
            sawBusy = true;
            continue;
          }
        }

        const textRes = await this.options.client.getLastAssistantText(tempSessionId, {
          timeoutMs: 3_000,
          signal: controller.signal,
        });
        if (!textRes.ok) break;
        const out = (textRes.data ?? "").trim();
        if (out.length > 0) {
          tempRunning = false;
          if (/^none\.?$/i.test(out)) return null;
          return out;
        }

        // 启动宽限期（2s）：刚建会话尚未观测到 busy 且尚无 assistant 回复文本时继续轮询
        if (!sawBusy && Date.now() - startedAt < 2_000) {
          continue;
        }

        // 仅在确已观测过 busy→idle 转换时免除 abort；从未观测到 busy 超宽限退出时保留 tempRunning=true 让 finally 发 abort 兜底
        if (sawBusy) {
          tempRunning = false;
        }
        return null;
      }
      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      input.signal.removeEventListener("abort", onExternalAbort);
      if (tempSessionId) {
        if (tempRunning) {
          await this.options.client.abortSession(tempSessionId).catch(() => null);
        }
        await this.options.client
          .setSessionsUiState([tempSessionId], { archived: true })
          .catch(() => null);
      }
    }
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
