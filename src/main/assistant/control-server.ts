/**
 * ControlServer（PLAN-05 Phase 2）：
 *  - 仅监听 127.0.0.1 随机端口，每次启动生成 24 字节随机 Bearer Token；
 *  - 原子写入 <dataDir>/assistant-control.json（置于工作区目录之外），停用或退出时立即清理；
 *  - 拒绝带 Origin 头的跨站请求（403），使用 timingSafeEqual 校验 Bearer Token（401）；
 *  - 承接项目级内置扩展的生命周期钩子（user-turn / tool-guard / context-memory / before-compact / after-compact）
 *    以及全部 17 个 memory_* / worker_* / schedule_* 工具。
 *
 * 注意：本模块不 import electron，可被回归脚本直接启动真实回环服务验证。
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join, relative, resolve } from "node:path";
import type { PiWebClient } from "./pi-web-client.ts";
import {
  removeAssistantControlFile,
  writeAssistantControlFile,
  writeTextAtomic,
  type AssistantScheduleStore,
  type AssistantTaskStore,
} from "./stores.ts";
import {
  MEMORY_SLEEP_REVIEW_TEMPLATE_ID,
  prepareScheduleUpsert,
} from "./scheduler.ts";
import {
  L1_MEMORY_MAX_BYTES,
  ToolApprovalRegistry,
  buildL1MemoryInjection,
  evaluateToolCallGuard,
  hashCanonicalArgs,
  isAssistantMemoryPath,
  searchMemoryDocuments,
  truncateUtf8ByLineBoundary,
  type AssistantControlInfo,
  type AssistantScheduleKind,
  type AssistantScheduleNotifyMode,
  type AssistantSettings,
  type WorkerGroupKind,
} from "./types.ts";
import type { WorkerMonitor } from "./worker-monitor.ts";

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_MEMORY_SEARCH_FILE_BYTES = 512 * 1024;
const BEFORE_COMPACT_TIMEOUT_MS = 15_000;

export interface ControlServerOptions {
  dataDir: string;
  workspaceDir: string;
  client: PiWebClient;
  taskStore: AssistantTaskStore;
  scheduleStore: AssistantScheduleStore;
  workerMonitor: WorkerMonitor;
  getSettings: () => AssistantSettings;
  getMainSessionId: () => string | null;
  onOpenWorkerTab?: (sessionId: string, options?: { splitRight?: boolean }) => boolean | void;
  onScheduleChanged?: () => void;
  onRunScheduleNow?: (scheduleId: string) => Promise<{ ok: boolean; message?: string; error?: string }>;
  /** 可选：注入独立轻量压缩前抽取器（≤15s 超时，Fail-Open） */
  preCompactExtractor?: (input: {
    sessionId: string;
    text: string;
    signal: AbortSignal;
  }) => Promise<string | null>;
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

function formatDateIso(date = new Date()): string {
  const y = String(date.getFullYear());
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function formatTimeHm(date = new Date()): string {
  const h = String(date.getHours()).padStart(2, "0");
  const m = String(date.getMinutes()).padStart(2, "0");
  return `${h}:${m}`;
}

function safeReadText(filePath: string): string {
  if (!existsSync(filePath)) return "";
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

function listFilesRecursive(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full));
    else if (entry.isFile() && /\.(md|txt)$/i.test(entry.name)) out.push(full);
  }
  return out;
}

function extractKeyDecisionsFallback(rawText: string): string {
  const lines = rawText
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const picked: string[] = [];
  for (const line of lines) {
    if (
      /TODO|FIXME|待办|决定|约定|注意|结论|下一步|blocked|阻塞/i.test(line) ||
      /^[-*]\s*\[\s\]/.test(line)
    ) {
      picked.push(`- ${line.slice(0, 200)}`);
    }
    if (picked.length >= 12) break;
  }
  return picked.join("\n");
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

  private memoryRoot(): string {
    return join(this.options.workspaceDir, "memory");
  }

  private dailyFilePath(date = new Date()): string {
    return join(this.memoryRoot(), "daily", `${formatDateIso(date)}.md`);
  }

  private appendDailyEntry(heading: string, body: string): void {
    const content = body.trim();
    if (!content) return;
    const filePath = this.dailyFilePath();
    mkdirSync(dirname(filePath), { recursive: true });
    const entry = `\n## ${formatTimeHm()} · ${heading}\n\n${content}\n`;
    appendFileSync(filePath, entry, "utf8");
  }

  private resolveSafeMemoryFile(relOrAbs: string): string | null {
    const trimmed = relOrAbs.trim();
    if (!trimmed) return null;
    const memRoot = this.memoryRoot();
    const candidate = resolve(memRoot, trimmed);
    if (!isAssistantMemoryPath(candidate, this.options.workspaceDir, memRoot)) {
      return null;
    }
    return candidate;
  }

  private async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    expectedToken: string,
  ): Promise<void> {
    try {
      // 拒绝任何携带 Origin 的浏览器跨站请求（CSRF 防护）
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
        this.options.workerMonitor.onMainUserTurnStarted(sessionId, prompt);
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

      if (url.pathname === "/hooks/context-memory") {
        const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
        const mainSessionId = this.options.getMainSessionId();
        const rolePrefix =
          mainSessionId && sessionId && sessionId !== "default" && sessionId !== mainSessionId
            ? `[Session Role]\n当前是助手目录内的独立辅助/旁聊会话（sessionId=${sessionId}），不是助手主对话（主对话 sessionId=${mainSessionId}）。本会话仍可调用助手工具与记忆，但后台 Worker 回调与定时任务结果统一推送回主对话。`
            : "";

        if (!this.options.getSettings().builtinMemoryEnabled) {
          sendJson(res, 200, { ok: true, text: rolePrefix });
          return;
        }
        const memMd = safeReadText(join(this.memoryRoot(), "MEMORY.md"));
        const scratchMd = safeReadText(join(this.memoryRoot(), "SCRATCHPAD.md"));
        const memoryText = buildL1MemoryInjection(memMd, scratchMd);
        const text = rolePrefix
          ? truncateUtf8ByLineBoundary(
              memoryText ? `${rolePrefix}\n\n${memoryText}` : rolePrefix,
              L1_MEMORY_MAX_BYTES,
              "\n...(L1 记忆已按 2KB 预算截断，按需调用 memory_read 查看完整内容)",
            ).text
          : memoryText;
        sendJson(res, 200, { ok: true, text });
        return;
      }

      if (url.pathname === "/hooks/before-compact") {
        const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
        const text = typeof body.text === "string" ? body.text : "";
        if (!this.options.getSettings().builtinMemoryEnabled || !text.trim()) {
          sendJson(res, 200, { ok: true, skipped: true });
          return;
        }

        let extracted = "";
        if (this.options.preCompactExtractor) {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), BEFORE_COMPACT_TIMEOUT_MS);
          timer.unref?.();
          try {
            const resText = await this.options.preCompactExtractor({
              sessionId,
              text: text.slice(0, 24_000),
              signal: controller.signal,
            });
            if (typeof resText === "string" && resText.trim()) {
              extracted = resText.trim();
            }
          } catch {
            // Fail-Open：压缩前抽取超时或报错一律放行压缩
          } finally {
            clearTimeout(timer);
          }
        }
        if (!extracted) {
          extracted = extractKeyDecisionsFallback(text);
        }
        if (extracted) {
          this.appendDailyEntry("压缩前关键增量", extracted);
        }
        sendJson(res, 200, { ok: true, archived: Boolean(extracted) });
        return;
      }

      if (url.pathname === "/hooks/after-compact") {
        const summary = typeof body.summary === "string" ? body.summary.trim() : "";
        if (!this.options.getSettings().builtinMemoryEnabled) {
          sendJson(res, 200, { ok: true, skipped: true });
          return;
        }
        const activeTasks = this.options.taskStore.listActive();
        const parts: string[] = [];
        if (summary) parts.push(summary);
        if (activeTasks.length > 0) {
          parts.push(
            `### 活跃托管任务快照\n${activeTasks
              .map((t) => `- [${t.status}] ${t.title} (${t.id}, session=${t.sessionId})`)
              .join("\n")}`,
          );
        }
        if (parts.length > 0) {
          this.appendDailyEntry("会话压缩归档", parts.join("\n\n"));
        }
        sendJson(res, 200, { ok: true, archived: parts.length > 0 });
        return;
      }

      if (url.pathname.startsWith("/tools/")) {
        const toolName = decodeURIComponent(url.pathname.slice("/tools/".length));
        const result = await this.dispatchTool(toolName, body);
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
  ): Promise<{ ok: boolean; text: string; details?: unknown }> {
    const builtinMem = this.options.getSettings().builtinMemoryEnabled;

    switch (toolName) {
      case "memory_read": {
        const relPath = typeof args.path === "string" ? args.path.trim() : "";
        if (!relPath) {
          return { ok: false, text: "错误：path 不能为空（例如 MEMORY.md、SCRATCHPAD.md、daily/2026-12-26.md）" };
        }
        const full = this.resolveSafeMemoryFile(relPath);
        if (!full) {
          return { ok: false, text: "错误：仅允许读取 memory/ 目录内的文件" };
        }
        if (!existsSync(full)) {
          return { ok: true, text: `（文件尚不存在：${relPath}）`, details: { exists: false } };
        }
        const content = readFileSync(full, "utf8");
        return { ok: true, text: content || "（空文件）", details: { path: relPath } };
      }

      case "memory_search": {
        const rawQuery = typeof args.query === "string" ? args.query.trim() : "";
        if (!rawQuery) return { ok: false, text: "错误：query 不能为空" };
        const root = this.memoryRoot();
        const files = listFilesRecursive(root);
        const docs: Array<{ file: string; content: string }> = [];
        for (const file of files) {
          try {
            if (statSync(file).size > MAX_MEMORY_SEARCH_FILE_BYTES) continue;
          } catch {
            continue;
          }
          docs.push({
            file: relative(root, file).replace(/\\/g, "/"),
            content: safeReadText(file),
          });
        }
        const hits = searchMemoryDocuments(docs, rawQuery, { limit: 25 });
        if (hits.length === 0) {
          return {
            ok: true,
            text: `未在 memory/ 中找到匹配 "${rawQuery}" 的内容。`,
            details: { hits: [] },
          };
        }
        return {
          ok: true,
          text: hits.map((h) => `- ${h.file}:${h.line}  ${h.snippet}`).join("\n"),
          details: { hits },
        };
      }

      case "memory_write": {
        if (!builtinMem) {
          return { ok: false, text: "内置记忆已关闭（设置 → 助手 → 启用内置记忆），跳过写入。" };
        }
        const relPath = typeof args.path === "string" ? args.path.trim() : "";
        const content = typeof args.content === "string" ? args.content : "";
        const mode = args.mode === "append" ? "append" : "overwrite";
        const full = this.resolveSafeMemoryFile(relPath);
        if (!full) {
          return { ok: false, text: "错误：memory_write 仅允许写入 memory/ 目录内的文件" };
        }
        if (mode === "append") {
          mkdirSync(dirname(full), { recursive: true });
          const prefix = existsSync(full) && statSync(full).size > 0 ? "\n" : "";
          appendFileSync(full, `${prefix}${content}\n`, "utf8");
        } else {
          writeTextAtomic(full, content);
        }
        return { ok: true, text: `已${mode === "append" ? "追加" : "写入"} ${relPath}`, details: { path: relPath, mode } };
      }

      case "scratchpad": {
        const scratchPath = join(this.memoryRoot(), "SCRATCHPAD.md");
        const action = typeof args.action === "string" ? args.action : "read";
        if (action === "read") {
          return {
            ok: true,
            text: safeReadText(scratchPath) || "（SCRATCHPAD 为空）",
          };
        }
        if (!builtinMem) {
          return { ok: false, text: "内置记忆已关闭，跳过修改 SCRATCHPAD。" };
        }
        const content = typeof args.content === "string" ? args.content : "";
        if (action === "set") {
          writeTextAtomic(scratchPath, content);
          return { ok: true, text: "已更新 SCRATCHPAD.md" };
        }
        if (action === "append") {
          mkdirSync(dirname(scratchPath), { recursive: true });
          const prefix = existsSync(scratchPath) && statSync(scratchPath).size > 0 ? "\n" : "";
          appendFileSync(scratchPath, `${prefix}${content}\n`, "utf8");
          return { ok: true, text: "已追加到 SCRATCHPAD.md" };
        }
        return { ok: false, text: `不支持的 scratchpad action: ${action}` };
      }

      case "worker_list": {
        const tasks = this.options.taskStore.list();
        const includeFinished = args.includeFinished === true;
        const filtered = includeFinished
          ? tasks
          : tasks.filter((t) => t.status !== "completed" && t.status !== "cancelled");
        if (filtered.length === 0) {
          return { ok: true, text: "当前没有匹配的托管 Worker 任务。", details: { tasks: [] } };
        }
        const text = filtered
          .map(
            (t) =>
              `- [${t.status}] ${t.title} | taskId=${t.id} | sessionId=${t.sessionId} | group=${t.groupKind}${t.ephemeral ? " | ephemeral" : ""} | turns=${t.autoTurns}/${t.maxAutoTurns}`,
          )
          .join("\n");
        return { ok: true, text, details: { tasks: filtered } };
      }

      case "worker_search": {
        const q = typeof args.query === "string" ? args.query.trim() : "";
        if (!q) return { ok: false, text: "错误：query 不能为空" };
        const res = await this.options.client.searchSessions(q);
        if (!res.ok) return { ok: false, text: res.error ?? "搜索会话失败" };
        return {
          ok: true,
          text: JSON.stringify(res.data, null, 2).slice(0, 6_000),
          details: res.data,
        };
      }

      case "worker_read": {
        const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
        const rawSessionId = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
        const task = taskId ? this.options.taskStore.get(taskId) : null;
        const sessionId = rawSessionId || task?.sessionId || "";
        if (!sessionId) return { ok: false, text: "错误：必须提供 taskId 或 sessionId" };
        const res = await this.options.client.getSessionDetail(sessionId, {
          tail: Number(args.tail) > 0 ? Math.min(50, Math.trunc(Number(args.tail))) : 12,
          tree: "summary",
          deferThinking: true,
          deferMedia: true,
        });
        if (!res.ok || !res.data) return { ok: false, text: res.error ?? "读取会话失败" };
        if (task && task.status === "review_pending") {
          this.options.workerMonitor.markTaskReviewed(task.id);
        }
        const msgs = res.data.messages
          .map((m) => `[${m.role}] ${m.text.slice(0, 600)}`)
          .join("\n\n");
        return {
          ok: true,
          text: `sessionId=${res.data.sessionId} leafId=${res.data.leafId ?? "null"}\n\n${msgs || "（无消息）"}`,
          details: { sessionId: res.data.sessionId, leafId: res.data.leafId, count: res.data.messages.length },
        };
      }

      case "worker_create": {
        const groupKind: WorkerGroupKind =
          args.groupKind === "repo" || args.groupKind === "task-group"
            ? args.groupKind
            : "general";
        const provider = typeof args.provider === "string" ? args.provider.trim() : "";
        const modelId = typeof args.modelId === "string" ? args.modelId.trim() : "";
        const thinkingLevel = typeof args.thinkingLevel === "string" ? args.thinkingLevel.trim() : "";
        const model =
          provider && modelId
            ? { provider, modelId, ...(thinkingLevel ? { thinkingLevel } : {}) }
            : undefined;
        const res = await this.options.workerMonitor.createWorker({
          title: typeof args.title === "string" ? args.title : "",
          goal: typeof args.goal === "string" ? args.goal : "",
          prompt: typeof args.prompt === "string" ? args.prompt : "",
          groupKind,
          repoPath: typeof args.repoPath === "string" ? args.repoPath : undefined,
          worktreeBranch: typeof args.worktreeBranch === "string" ? args.worktreeBranch : undefined,
          groupSlug: typeof args.groupSlug === "string" ? args.groupSlug : undefined,
          groupLabel: typeof args.groupLabel === "string" ? args.groupLabel : undefined,
          model,
          ephemeral: args.ephemeral === true,
        });
        if (!res.ok || !res.task) return { ok: false, text: res.error ?? "创建 Worker 失败" };
        return {
          ok: true,
          text: `已后台派发${res.task.ephemeral ? "一次性" : ""} Worker：${res.task.title}\ntaskId=${res.task.id}\nsessionId=${res.task.sessionId}\ncwd=${res.task.cwd}\n链接：${this.options.client.sessionUrl(res.task.sessionId)}\n提示：任务已在后台异步运行，请直接简短告知用户并结束本轮，等待系统自动回调结果（展示给用户时请保留完整 http 链接，勿用 bash/worker_read 轮询等待）。`,
          details: res.task,
        };
      }

      case "worker_complete": {
        const res = await this.options.workerMonitor.completeWorker({
          taskId: typeof args.taskId === "string" ? args.taskId : "",
          archive: args.archive !== false,
          summary: typeof args.summary === "string" ? args.summary : undefined,
        });
        if (!res.ok || !res.task) return { ok: false, text: res.error ?? "结项 Worker 失败", details: res };
        const notes: string[] = [];
        if (res.aborted) notes.push("运行中的会话已先中止");
        if (res.archived) notes.push("会话已自动归档");
        const noteSuffix = notes.length > 0 ? `，${notes.join("，")}` : "";
        return {
          ok: true,
          text: `已结项 Worker：${res.task.title} (taskId=${res.task.id}${noteSuffix})`,
          details: res,
        };
      }

      case "worker_send": {
        const mode =
          args.mode === "steer" || args.mode === "followUp" || args.mode === "abort"
            ? args.mode
            : "prompt";
        const res = await this.options.workerMonitor.sendToWorker({
          taskId: typeof args.taskId === "string" ? args.taskId : "",
          message: typeof args.message === "string" ? args.message : undefined,
          mode,
          resumeFromTakeover: args.resumeFromTakeover === true,
        });
        if (!res.ok) return { ok: false, text: res.error ?? "发送失败", details: res };
        return {
          ok: true,
          text:
            mode === "abort"
              ? `已中止 Worker：${res.task?.id}`
              : `已投递给 Worker：${res.task?.id}（autoTurns=${res.task?.autoTurns}/${res.task?.maxAutoTurns}）`,
          details: res.task,
        };
      }

      case "worker_adopt": {
        const res = await this.options.workerMonitor.adoptWorker({
          sessionId: typeof args.sessionId === "string" ? args.sessionId : "",
          goal: typeof args.goal === "string" ? args.goal : "",
          title: typeof args.title === "string" ? args.title : undefined,
        });
        if (!res.ok || !res.task) return { ok: false, text: res.error ?? "收编会话失败" };
        return {
          ok: true,
          text: `已接管手动会话：${res.task.title}\ntaskId=${res.task.id}\nsessionId=${res.task.sessionId}\nstatus=${res.task.status}`,
          details: res.task,
        };
      }

      case "worker_open_tab": {
        const rawSessionId = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
        const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
        const sessionId = rawSessionId || this.options.taskStore.get(taskId)?.sessionId || "";
        if (!sessionId) return { ok: false, text: "错误：必须提供 sessionId 或 taskId" };
        const splitRight = args.splitRight === true;
        this.options.onOpenWorkerTab?.(sessionId, { splitRight });
        return { ok: true, text: `已在桌面端打开会话 ${sessionId}${splitRight ? "（右侧分屏）" : ""}` };
      }

      case "worker_archive_group": {
        const res = await this.options.workerMonitor.archiveWorkerGroup({
          groupRoot: typeof args.groupRoot === "string" ? args.groupRoot : undefined,
          taskIds: Array.isArray(args.taskIds)
            ? args.taskIds.filter((x): x is string => typeof x === "string")
            : undefined,
          cleanupWorktrees: args.cleanupWorktrees === true,
        });
        if (!res.ok) return { ok: false, text: res.error ?? "归档失败", details: res };
        const parts = [`已归档 ${res.archivedSessionIds.length} 个会话`];
        if (res.cleanedWorktrees.length > 0) {
          parts.push(`已清理 worktree：${res.cleanedWorktrees.join(", ")}`);
        }
        if (res.dirtyWorktrees.length > 0) {
          parts.push(
            `已保留脏 worktree（请提醒用户提交/合并）：${res.dirtyWorktrees.map((d) => `${d.path} (${d.error})`).join("; ")}`,
          );
        }
        return { ok: true, text: parts.join("\n"), details: res };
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
        const template: "custom" | "memory-sleep-review" | undefined =
          args.template === MEMORY_SLEEP_REVIEW_TEMPLATE_ID || args.template === "custom"
            ? args.template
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
            template,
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
          text: `已保存定时任务：${saved.name} (id=${saved.id}, ${triggerInfo}${saved.notifyOn === "alert-only" ? ", notifyOn=alert-only" : ""}${saved.nextRunAt ? `, next=${formatLocalTimestamp(saved.nextRunAt)}` : ""})`,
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
            text: "定时任务执行引擎尚未启动（将在 Phase 3 主进程常驻 Scheduler 接入后可用）。",
          };
        }
        const runRes = await this.options.onRunScheduleNow(id);
        return {
          ok: runRes.ok,
          text: runRes.ok ? runRes.message ?? `已触发定时任务：${id}` : runRes.error ?? "触发失败",
        };
      }

      default:
        return { ok: false, text: `未知助手工具：${toolName}` };
    }
  }
}
