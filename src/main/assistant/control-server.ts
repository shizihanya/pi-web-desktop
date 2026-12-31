/**
 * ControlServer（PLAN-06）：
 *  - 仅监听 127.0.0.1 随机端口，每次启动生成 24 字节随机 Bearer Token；
 *  - 原子写入 <dataDir>/assistant-control.json（置于工作区目录之外），停用或退出时立即清理；
 *  - 拒绝带 Origin 头的跨站请求（403），使用 timingSafeEqual 校验 Bearer Token（401）；
 *  - 承接扩展生命周期钩子（user-turn / tool-guard / context-tasks / events SSE）
 *    以及全部 12 个通用 task_* / schedule_* 编排工具。
 *
 * 注意：本模块不 import electron，可被回归脚本直接启动真实回环服务验证。
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { PiWebClient } from "./pi-web-client.ts";
import { prepareScheduleUpsert } from "./scheduler.ts";
import {
  removeAssistantControlFile,
  writeAssistantControlFile,
  type AssistantScheduleStore,
  type AssistantTaskStore,
} from "./stores.ts";
import {
  MAX_TASK_SENDS,
  ToolApprovalRegistry,
  buildActiveTasksSnapshot,
  evaluateToolCallGuard,
  hashCanonicalArgs,
  isTerminalJobStatus,
  isTerminalWorkerStatus,
  normalizeExternalKey,
  type AssistantControlInfo,
  type AssistantScheduleKind,
  type AssistantScheduleNotifyMode,
  type AssistantSettings,
  type TaskStepStatus,
} from "./types.ts";
import type { WorkerMonitor } from "./worker-monitor.ts";

const MAX_BODY_BYTES = 2 * 1024 * 1024;

export interface ControlServerOptions {
  dataDir: string;
  workspaceDir: string;
  client: PiWebClient;
  taskStore: AssistantTaskStore;
  scheduleStore: AssistantScheduleStore;
  workerMonitor: WorkerMonitor;
  getSettings: () => AssistantSettings;
  onOpenWorkerTab?: (sessionId: string, options?: { splitRight?: boolean }) => boolean | void;
  onScheduleChanged?: () => void;
  onRunScheduleNow?: (
    scheduleId: string,
  ) => Promise<{ ok: boolean; message?: string; error?: string }>;
  onLog?: (message: string) => void;
  approvalTtlMs?: number;
}

function formatLocalTimestamp(ts: number): string {
  if (!Number.isFinite(ts)) return "—";
  const date = new Date(ts);
  const y = String(date.getFullYear());
  const mo = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  const h = String(date.getHours()).padStart(2, "0");
  const mi = String(date.getMinutes()).padStart(2, "0");
  const s = String(date.getSeconds()).padStart(2, "0");
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  const oh = String(Math.floor(abs / 60)).padStart(2, "0");
  const om = String(abs % 60).padStart(2, "0");
  return `${y}-${mo}-${d} ${h}:${mi}:${s} (UTC${sign}${oh}:${om})`;
}

function bearerEquals(headerValue: string | undefined, expectedToken: string): boolean {
  if (!headerValue || !expectedToken) return false;
  const prefix = "Bearer ";
  if (!headerValue.startsWith(prefix)) return false;
  const provided = headerValue.slice(prefix.length).trim();
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expectedToken, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        rejectPromise(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolvePromise({});
        return;
      }
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          rejectPromise(new Error("Expected JSON object"));
          return;
        }
        resolvePromise(parsed as Record<string, unknown>);
      } catch (error) {
        rejectPromise(error);
      }
    });
    req.on("error", rejectPromise);
  });
}

export class ControlServer {
  readonly approvals: ToolApprovalRegistry;
  private readonly options: ControlServerOptions;
  private readonly eventClients = new Map<string, Set<ServerResponse>>();
  private server: Server | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private info: AssistantControlInfo | null = null;

  constructor(options: ControlServerOptions) {
    this.options = options;
    this.approvals = new ToolApprovalRegistry({ ttlMs: options.approvalTtlMs });
  }

  getInfo(): AssistantControlInfo | null {
    return this.info ? { ...this.info } : null;
  }

  isRunning(): boolean {
    return this.server !== null && this.info !== null;
  }

  async start(): Promise<AssistantControlInfo> {
    if (this.server && this.info) return { ...this.info };

    const token = randomBytes(24).toString("hex");
    const server = createServer((req, res) => {
      void this.handleRequest(req, res, token);
    });

    const port = await new Promise<number>((resolvePort, rejectPort) => {
      server.once("error", rejectPort);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", rejectPort);
        const addr = server.address();
        if (!addr || typeof addr === "string") {
          rejectPort(new Error("ControlServer failed to bind port"));
          return;
        }
        resolvePort(addr.port);
      });
    });

    const info: AssistantControlInfo = {
      port,
      token,
      pid: process.pid,
      updatedAt: Date.now(),
    };
    this.server = server;
    this.info = info;
    if (this.keepaliveTimer === null) {
      this.keepaliveTimer = setInterval(() => {
        for (const clients of this.eventClients.values()) {
          for (const res of clients) {
            if (!res.destroyed && !res.writableEnded) {
              try {
                res.write(": ping\n\n");
              } catch {
                // ignore
              }
            }
          }
        }
      }, 20_000);
      this.keepaliveTimer.unref?.();
    }
    writeAssistantControlFile(this.options.dataDir, info);
    this.options.onLog?.(`[assistant] ControlServer 已启动：127.0.0.1:${port}`);
    return { ...info };
  }

  hasEventClient(sessionId: string): boolean {
    const clients = this.eventClients.get(sessionId);
    if (!clients || clients.size === 0) return false;
    for (const res of clients) {
      if (!res.destroyed && !res.writableEnded) return true;
    }
    return false;
  }

  pushSessionCallback(sessionId: string, content: string): boolean {
    const clients = this.eventClients.get(sessionId);
    if (!clients || clients.size === 0) return false;
    const frame = `event: assistant_callback\ndata: ${JSON.stringify({ content })}\n\n`;
    let delivered = false;
    for (const res of [...clients]) {
      if (res.destroyed || res.writableEnded) {
        clients.delete(res);
        continue;
      }
      try {
        res.write(frame);
        delivered = true;
      } catch {
        clients.delete(res);
      }
    }
    if (clients.size === 0) this.eventClients.delete(sessionId);
    return delivered;
  }

  async stop(): Promise<void> {
    if (this.keepaliveTimer !== null) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    for (const clients of this.eventClients.values()) {
      for (const res of clients) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    }
    this.eventClients.clear();
    const server = this.server;
    this.server = null;
    this.info = null;
    removeAssistantControlFile(this.options.dataDir);
    if (server) {
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
    }
    this.approvals.clearAll();
  }

  /** 同步清理控制发现文件（用于退出 / dispose 兜底） */
  cleanupControlFileSync(): void {
    removeAssistantControlFile(this.options.dataDir);
  }

  private async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    expectedToken: string,
  ): Promise<void> {
    try {
      if (req.headers.origin) {
        sendJson(res, 403, { ok: false, error: "Forbidden: Origin header not allowed" });
        return;
      }
      if (!bearerEquals(req.headers.authorization, expectedToken)) {
        sendJson(res, 401, { ok: false, error: "Unauthorized" });
        return;
      }

      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const method = (req.method ?? "GET").toUpperCase();

      if (method === "GET" && url.pathname === "/health") {
        sendJson(res, 200, { ok: true, pid: process.pid });
        return;
      }

      if (method === "GET" && url.pathname === "/events") {
        const sessionId = url.searchParams.get("sessionId")?.trim() || "";
        if (!sessionId) {
          sendJson(res, 400, { ok: false, error: "sessionId is required" });
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });
        res.flushHeaders?.();
        res.write(": connected\n\n");
        let clients = this.eventClients.get(sessionId);
        if (!clients) {
          clients = new Set();
          this.eventClients.set(sessionId, clients);
        }
        clients.add(res);
        const cleanup = (): void => {
          const set = this.eventClients.get(sessionId);
          if (!set) return;
          set.delete(res);
          if (set.size === 0) this.eventClients.delete(sessionId);
        };
        req.on("close", cleanup);
        res.on("close", cleanup);
        return;
      }

      if (method !== "POST") {
        sendJson(res, 404, { ok: false, error: "Not found" });
        return;
      }

      const body = await readJsonBody(req);

      if (url.pathname === "/hooks/user-turn") {
        const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
        const prompt = typeof body.prompt === "string" ? body.prompt : "";
        if (!sessionId) {
          sendJson(res, 400, { ok: false, error: "sessionId is required" });
          return;
        }
        const seq = this.approvals.recordUserTurn(sessionId, prompt);
        this.options.workerMonitor.onSessionTurnStarted(sessionId, prompt);
        sendJson(res, 200, { ok: true, userTurnSeq: seq });
        return;
      }

      if (url.pathname === "/hooks/tool-guard") {
        const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "default";
        const toolName = typeof body.toolName === "string" ? body.toolName.trim() : "";
        const cwd = typeof body.cwd === "string" ? body.cwd : undefined;
        const input = body.input;
        const settings = this.options.getSettings();

        const decision = evaluateToolCallGuard({
          permissionMode: settings.permissionMode,
          toolName,
          input,
          workspaceDir: this.options.workspaceDir,
          cwd,
          dataDir: this.options.dataDir,
        });

        if (decision.action === "allow") {
          sendJson(res, 200, { allow: true });
          return;
        }
        if (decision.action === "deny") {
          sendJson(res, 200, { allow: false, terminate: false, reason: decision.reason });
          return;
        }

        const canonicalArgsHash = hashCanonicalArgs(toolName, input);
        const approval = this.approvals.checkOrIssue({
          sessionId,
          toolName,
          canonicalArgsHash,
          summary: decision.summary,
        });
        if (approval.allowed) {
          sendJson(res, 200, { allow: true, approved: true, approvalId: approval.consumedId });
          return;
        }

        const modeTag = `[权限模式 ${settings.permissionMode}]`;
        const reason = approval.sameTurnBlocked
          ? `${modeTag} 同一用户轮次内禁止重试执行未获确认的操作：${decision.summary}。请直接向用户展示拟执行操作并等待下一轮回复确认。`
          : `${modeTag} 需要用户确认后才可执行：${decision.summary}。请在本轮结束前向用户清晰说明操作内容与影响，等待用户在下一轮回复同意后再以相同参数调用。`;
        sendJson(res, 200, {
          allow: false,
          terminate: true,
          sameTurnBlocked: approval.sameTurnBlocked,
          pendingId: approval.pending.id,
          reason,
        });
        return;
      }

      if (url.pathname === "/hooks/context-tasks") {
        const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
        const data = this.options.taskStore.load();
        const text = buildActiveTasksSnapshot({
          jobs: data.jobs,
          tasks: data.tasks,
          sessionId,
        });
        sendJson(res, 200, { ok: true, text });
        return;
      }

      if (url.pathname.startsWith("/tools/")) {
        const toolName = decodeURIComponent(url.pathname.slice("/tools/".length));
        const callerSessionId =
          typeof body._callerSessionId === "string" ? body._callerSessionId.trim() : "";
        const cleanArgs = { ...body };
        delete cleanArgs._callerSessionId;
        const result = await this.dispatchTool(toolName, cleanArgs, callerSessionId);
        sendJson(res, result.ok ? 200 : 400, result);
        return;
      }

      sendJson(res, 404, { ok: false, error: `Unknown endpoint: ${url.pathname}` });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.options.onLog?.(`[assistant] ControlServer 请求异常：${msg}`);
      sendJson(res, 500, { ok: false, error: msg });
    }
  }

  private async dispatchTool(
    toolName: string,
    args: Record<string, unknown>,
    callerSessionId: string,
  ): Promise<{ ok: boolean; text: string; details?: unknown }> {
    switch (toolName) {
      case "task_plan": {
        const rawSteps = Array.isArray(args.steps) ? args.steps : [];
        const steps = rawSteps
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
          .map((s) => ({
            ...(typeof s.id === "string" ? { id: s.id } : {}),
            title: typeof s.title === "string" ? s.title : "",
            ...(s.status === "pending" ||
            s.status === "running" ||
            s.status === "done" ||
            s.status === "blocked"
              ? { status: s.status as TaskStepStatus }
              : {}),
            ...(typeof s.workerTaskId === "string" ? { workerTaskId: s.workerTaskId } : {}),
            ...(typeof s.note === "string" ? { note: s.note } : {}),
          }));
        const res = this.options.workerMonitor.planJob({
          jobId: typeof args.jobId === "string" ? args.jobId : undefined,
          title: typeof args.title === "string" ? args.title : "",
          brief: typeof args.brief === "string" ? args.brief : undefined,
          externalKey: typeof args.externalKey === "string" ? args.externalKey : undefined,
          steps,
          callerSessionId,
        });
        if (!res.ok || !res.job) {
          return { ok: false, text: res.error ?? "创建或更新任务计划失败", details: res };
        }
        const doneCount = res.job.steps.filter((s) => s.status === "done").length;
        const stepLines = res.job.steps
          .map((s) => `  - [${s.status}] (${s.id}) ${s.title}${s.workerTaskId ? ` -> ${s.workerTaskId}` : ""}`)
          .join("\n");
        return {
          ok: true,
          text: `已保存任务计划：${res.job.title} (jobId=${res.job.id}${
            res.job.externalKey ? `, externalKey=${res.job.externalKey}` : ""
          }, 进度=${doneCount}/${res.job.steps.length})\n${stepLines}`,
          details: res.job,
        };
      }

      case "task_dispatch": {
        const provider = typeof args.provider === "string" ? args.provider.trim() : "";
        const modelId = typeof args.modelId === "string" ? args.modelId.trim() : "";
        const thinkingLevel = typeof args.thinkingLevel === "string" ? args.thinkingLevel.trim() : "";
        const model =
          provider && modelId
            ? { provider, modelId, ...(thinkingLevel ? { thinkingLevel } : {}) }
            : undefined;
        const res = await this.options.workerMonitor.dispatchTask({
          cwd: typeof args.cwd === "string" ? args.cwd : "",
          title: typeof args.title === "string" ? args.title : "",
          goal: typeof args.goal === "string" ? args.goal : undefined,
          prompt: typeof args.prompt === "string" ? args.prompt : "",
          jobId: typeof args.jobId === "string" ? args.jobId : undefined,
          stepId: typeof args.stepId === "string" ? args.stepId : undefined,
          externalKey: typeof args.externalKey === "string" ? args.externalKey : undefined,
          worktreeBranch: typeof args.worktreeBranch === "string" ? args.worktreeBranch : undefined,
          awaitCallback: args.awaitCallback === true,
          ephemeral: args.ephemeral === true,
          model,
          callerSessionId,
        });
        if (!res.ok || !res.task) {
          return { ok: false, text: res.error ?? "派发执行会话失败", details: res };
        }
        const modeHint = res.task.awaitCallback
          ? "已开启串行回调（awaitCallback=true）：请结束本轮等待系统异步回调结果，勿用命令或 task_read 轮询。"
          : "已按自闭环模式运行（awaitCallback=false）：完成后系统将自动转入桌面任务收件箱并通知用户，你可直接结束本轮，无需等待回调。";
        return {
          ok: true,
          text: [
            `已派发${res.task.ephemeral ? "一次性" : ""}执行会话：${res.task.title}`,
            `taskId=${res.task.id}${res.task.jobId ? ` | jobId=${res.task.jobId}` : ""}${
              res.task.externalKey ? ` | externalKey=${res.task.externalKey}` : ""
            }`,
            `sessionId=${res.task.sessionId}`,
            `cwd=${res.task.cwd}${res.task.worktreeBranch ? ` (worktreeBranch=${res.task.worktreeBranch})` : ""}`,
            `链接：${this.options.client.sessionUrl(res.task.sessionId)}`,
            `提示：${modeHint}`,
          ].join("\n"),
          details: res.task,
        };
      }

      case "task_send": {
        const mode =
          args.mode === "steer" || args.mode === "followUp" || args.mode === "abort"
            ? args.mode
            : "prompt";
        const res = await this.options.workerMonitor.sendToTask({
          taskId: typeof args.taskId === "string" ? args.taskId : "",
          mode,
          message: typeof args.message === "string" ? args.message : undefined,
          callerSessionId,
        });
        if (!res.ok) return { ok: false, text: res.error ?? "发送失败", details: res };
        return {
          ok: true,
          text:
            mode === "abort"
              ? `已中止执行任务：${res.task?.id}`
              : `已发送指令至执行任务：${res.task?.id}（sendCount=${res.task?.sendCount}/${MAX_TASK_SENDS}）`,
          details: res.task,
        };
      }

      case "task_adopt": {
        const res = await this.options.workerMonitor.adoptTask({
          sessionId: typeof args.sessionId === "string" ? args.sessionId : "",
          title: typeof args.title === "string" ? args.title : undefined,
          goal: typeof args.goal === "string" ? args.goal : undefined,
          jobId: typeof args.jobId === "string" ? args.jobId : undefined,
          externalKey: typeof args.externalKey === "string" ? args.externalKey : undefined,
          awaitCallback: args.awaitCallback === true,
          callerSessionId,
        });
        if (!res.ok || !res.task) {
          return { ok: false, text: res.error ?? "收编会话失败", details: res };
        }
        return {
          ok: true,
          text: `已收编会话：${res.task.title}\ntaskId=${res.task.id}\nsessionId=${res.task.sessionId}\nstatus=${res.task.status}`,
          details: res.task,
        };
      }

      case "task_finish": {
        const status =
          args.status === "completed" ||
          args.status === "failed" ||
          args.status === "cancelled" ||
          args.status === "ready_for_review"
            ? args.status
            : "ready_for_review";
        const res = await this.options.workerMonitor.finishJobOrTask({
          jobId: typeof args.jobId === "string" ? args.jobId : undefined,
          taskId: typeof args.taskId === "string" ? args.taskId : undefined,
          status,
          summary: typeof args.summary === "string" ? args.summary : "",
          archiveOrchestrator: args.archiveOrchestrator !== false,
          callerSessionId,
        });
        if (!res.ok) {
          return { ok: false, text: res.error ?? "结项失败", details: res };
        }
        const targetLabel = res.job
          ? `任务单 ${res.job.title} (jobId=${res.job.id}, status=${res.job.status})`
          : `任务 ${res.task?.title} (taskId=${res.task?.id}, status=${res.task?.status})`;
        return {
          ok: true,
          text: `已结项并更新桌面任务收件箱：${targetLabel}${
            res.archivedOrchestrator ? "（当前编排会话已自动归档）" : ""
          }`,
          details: res,
        };
      }

      case "task_list": {
        const includeFinished = args.includeFinished === true;
        const filterJobId = typeof args.jobId === "string" ? args.jobId.trim() : "";
        const filterExt = normalizeExternalKey(args.externalKey);
        const data = this.options.taskStore.load();

        const jobs = data.jobs.filter((j) => {
          if (!includeFinished && isTerminalJobStatus(j.status)) return false;
          if (filterJobId && j.id !== filterJobId) return false;
          if (filterExt && normalizeExternalKey(j.externalKey) !== filterExt) return false;
          return true;
        });
        const tasks = data.tasks.filter((t) => {
          if (!includeFinished && isTerminalWorkerStatus(t.status)) return false;
          if (filterJobId && t.jobId !== filterJobId) return false;
          if (filterExt && normalizeExternalKey(t.externalKey) !== filterExt) return false;
          return true;
        });

        if (jobs.length === 0 && tasks.length === 0) {
          return {
            ok: true,
            text: "当前没有匹配的任务单或托管执行会话。",
            details: { jobs: [], tasks: [] },
          };
        }

        const lines: string[] = [];
        if (jobs.length > 0) {
          lines.push("### 任务单 (Jobs)");
          for (const j of jobs) {
            const done = j.steps.filter((s) => s.status === "done").length;
            lines.push(
              `- [${j.status}] ${j.title} | jobId=${j.id}${
                j.externalKey ? ` | externalKey=${j.externalKey}` : ""
              } | steps=${done}/${j.steps.length} | origin=${j.originSessionId}`,
            );
          }
        }
        if (tasks.length > 0) {
          lines.push("### 执行会话 (Tasks)");
          for (const t of tasks) {
            lines.push(
              `- [${t.status}] ${t.title} | taskId=${t.id} | sessionId=${t.sessionId}${
                t.jobId ? ` | jobId=${t.jobId}` : ""
              }${t.externalKey ? ` | externalKey=${t.externalKey}` : ""} | cwd=${t.cwd}${
                t.worktreeBranch ? ` | branch=${t.worktreeBranch}` : ""
              } | sends=${t.sendCount}/${MAX_TASK_SENDS}`,
            );
          }
        }
        return { ok: true, text: lines.join("\n"), details: { jobs, tasks } };
      }

      case "task_read": {
        const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
        const rawSessionId = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
        const task = taskId
          ? this.options.taskStore.getTask(taskId)
          : rawSessionId
            ? this.options.taskStore.findBySessionId(rawSessionId)
            : null;
        const sessionId = rawSessionId || task?.sessionId || "";
        if (!sessionId) return { ok: false, text: "错误：必须提供 taskId 或 sessionId" };

        const tail =
          typeof args.tail === "number" && Number.isFinite(args.tail) && args.tail > 0
            ? Math.min(50, Math.trunc(args.tail))
            : 12;
        const res = await this.options.client.getSessionDetail(sessionId, {
          tail,
          tree: "summary",
          deferThinking: true,
          deferMedia: true,
        });
        if (!res.ok || !res.data) return { ok: false, text: res.error ?? "读取会话失败" };
        if (task && task.status === "ready_for_review") {
          this.options.workerMonitor.markTaskReviewed(task.id);
        }
        const msgs = res.data.messages
          .map((m) => `[${m.role}] ${m.text.slice(0, 600)}`)
          .join("\n\n");
        return {
          ok: true,
          text: `sessionId=${res.data.sessionId} leafId=${res.data.leafId ?? "null"}\n\n${
            msgs || "（无消息）"
          }`,
          details: {
            sessionId: res.data.sessionId,
            leafId: res.data.leafId,
            count: res.data.messages.length,
          },
        };
      }

      case "task_open_tab": {
        const rawSessionId = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
        const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
        const sessionId = rawSessionId || this.options.taskStore.getTask(taskId)?.sessionId || "";
        if (!sessionId) return { ok: false, text: "错误：必须提供 sessionId 或 taskId" };
        const splitRight = args.splitRight === true;
        this.options.onOpenWorkerTab?.(sessionId, { splitRight });
        return {
          ok: true,
          text: `已在桌面端打开会话 ${sessionId}${splitRight ? "（右侧分屏）" : ""}`,
        };
      }

      case "schedule_list": {
        const list = this.options.scheduleStore.list();
        if (list.length === 0) {
          return { ok: true, text: "当前没有定时任务。", details: { schedules: [] } };
        }
        const text = list
          .map((s) => {
            const triggerDesc =
              s.kind === "once"
                ? `once="${s.runAt ? formatLocalTimestamp(s.runAt) : "—"}"`
                : `cron="${s.cron}"`;
            const notifyDesc = s.notifyOn === "alert-only" ? ", notifyOn=alert-only" : "";
            return `- [${s.enabled ? "启用" : "停用"}] ${s.name} (id=${s.id}, ${triggerDesc}${notifyDesc}, missed=${s.missedPolicy}, last=${s.lastStatus ?? "—"}, next=${s.nextRunAt ? formatLocalTimestamp(s.nextRunAt) : "—"})`;
          })
          .join("\n");
        return { ok: true, text, details: { schedules: list } };
      }

      case "schedule_upsert": {
        const reqId = typeof args.id === "string" && args.id.trim() ? args.id.trim() : undefined;
        const existing = reqId ? this.options.scheduleStore.get(reqId) : null;
        const provider = typeof args.provider === "string" ? args.provider.trim() : "";
        const modelId = typeof args.modelId === "string" ? args.modelId.trim() : "";
        const thinkingLevel = typeof args.thinkingLevel === "string" ? args.thinkingLevel.trim() : "";
        const model =
          provider && modelId
            ? { provider, modelId, ...(thinkingLevel ? { thinkingLevel } : {}) }
            : args.model === null
              ? null
              : undefined;
        const kind: AssistantScheduleKind | undefined =
          args.kind === "once" || args.kind === "cron" ? args.kind : undefined;
        const notifyOn: AssistantScheduleNotifyMode | undefined =
          args.notifyOn === "alert-only" || args.notifyOn === "always"
            ? args.notifyOn
            : undefined;
        const prepared = prepareScheduleUpsert({
          input: {
            id: reqId,
            name: typeof args.name === "string" ? args.name : undefined,
            kind,
            cron: typeof args.cron === "string" ? args.cron : undefined,
            delaySeconds: args.delaySeconds,
            runAt: args.runAt,
            notifyOn,
            prompt: typeof args.prompt === "string" ? args.prompt : undefined,
            enabled: typeof args.enabled === "boolean" ? args.enabled : undefined,
            timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : undefined,
            missedPolicy:
              args.missedPolicy === "run-once" || args.missedPolicy === "skip"
                ? args.missedPolicy
                : undefined,
            ...(model !== undefined ? { model } : {}),
          },
          existing,
        });
        if (!prepared.ok) {
          return { ok: false, text: `错误：${prepared.error}` };
        }
        const saved = this.options.scheduleStore.upsert(prepared.schedule);
        this.options.onScheduleChanged?.();
        const triggerInfo =
          saved.kind === "once"
            ? `kind=once, runAt=${saved.runAt ? formatLocalTimestamp(saved.runAt) : "—"}`
            : `cron="${saved.cron}"`;
        return {
          ok: true,
          text: `已保存定时任务：${saved.name} (id=${saved.id}, ${triggerInfo}${
            saved.notifyOn === "alert-only" ? ", notifyOn=alert-only" : ""
          }${saved.nextRunAt ? `, next=${formatLocalTimestamp(saved.nextRunAt)}` : ""})`,
          details: saved,
        };
      }

      case "schedule_delete": {
        const id = typeof args.id === "string" ? args.id.trim() : "";
        if (!id) return { ok: false, text: "错误：id 不能为空" };
        const deleted = this.options.scheduleStore.delete(id);
        if (deleted) this.options.onScheduleChanged?.();
        return {
          ok: deleted,
          text: deleted ? `已删除定时任务：${id}` : `未找到定时任务：${id}`,
        };
      }

      case "schedule_run_now": {
        const id = typeof args.id === "string" ? args.id.trim() : "";
        if (!id) return { ok: false, text: "错误：id 不能为空" };
        if (!this.options.scheduleStore.get(id)) {
          return { ok: false, text: `未找到定时任务：${id}` };
        }
        if (!this.options.onRunScheduleNow) {
          return {
            ok: false,
            text: "定时任务调度引擎尚未就绪。",
          };
        }
        const runRes = await this.options.onRunScheduleNow(id);
        return {
          ok: runRes.ok,
          text: runRes.ok ? runRes.message ?? `已触发定时任务：${id}` : runRes.error ?? "触发失败",
        };
      }

      default:
        return { ok: false, text: `未知编排工具：${toolName}` };
    }
  }
}
