/**
 * pi-web 主进程无头 HTTP 客户端（PLAN-05 Phase 1）。
 *
 * 严格限定于后台无头编排（模型目录查询、ensure_session、状态读取、项目信任授权、
 * 热重载与自动压缩开关），绝不替代前端用户交互发送。
 *
 * 鉴权与保护：
 *  - 不发送 Origin / Sec-Fetch-Site 头，回环请求天然通过上游 CSRF 校验；
 *  - 优先复用 persist:piweb 分区的 pi_web_session Cookie（兼容复用外部实例）；
 *  - 携带 Cookie 返回 401 且存在本地密码时，跳过失效 Cookie 单次改用 Basic Auth 重试；
 *  - 其余 401 / 429 立即熔断停请求，防止触发上游指数退避封禁 127.0.0.1。
 *
 * 本模块不 import electron，可被回归脚本注入 fetchImpl 直接测试。
 */

import type { AssistantModelOption, AssistantModelsCatalog } from "./types.ts";

export interface PiWebClientOptions {
  getBaseUrl: () => string | null;
  getSessionCookie?: () => Promise<string | null> | string | null;
  getPassword?: () => string | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  onAuthCircuitOpen?: (status: number, reason: string) => void;
}

export interface PiWebResult<T = unknown> {
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
  code?: string;
  circuitOpen?: boolean;
}

export interface AgentStateSnapshot {
  isStreaming?: boolean;
  isPromptRunning?: boolean;
  isBashRunning?: boolean;
  isCompacting?: boolean;
  autoCompactionEnabled?: boolean;
  model?: { provider?: string; id?: string; modelId?: string } | null;
  thinkingLevel?: string | null;
  [key: string]: unknown;
}

export interface GetAgentResponse {
  running: boolean;
  state?: AgentStateSnapshot;
}

export interface EnsureSessionParams {
  cwd: string;
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
  toolNames?: string[];
}

export interface EnsureSessionResponse {
  success: boolean;
  sessionId: string;
  model?: { provider: string; modelId: string } | null;
  thinkingLevel?: string | null;
}

export interface ProjectTrustResponse {
  requiresTrust: boolean;
  trusted: boolean;
  decision?: boolean | null;
  inherited?: boolean;
  reason?: string;
}

export interface ValidateCwdResponse {
  success: boolean;
  cwd: string;
  projectRoot: string;
  projectKey: string;
}

export interface SessionSummaryInfo {
  exists: boolean;
  transient: boolean;
  cwd: string | null;
  projectRoot: string | null;
  relationKind: string | null;
}

export interface RunningSnapshotResponse {
  sessionListVersion?: number;
  runningSessionIds: string[];
  awaitingInputSessionIds: string[];
  completionNotificationSuppressedSessionIds: string[];
  subagentsActiveSessionIds: string[];
  sessionUiStateRevision?: number;
  serverNow?: number;
}

export interface CreateAndPromptParams {
  cwd: string;
  message: string;
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
  toolNames?: string[];
}

export interface NormalizedSessionMessage {
  id: string | null;
  role: string;
  text: string;
}

export interface SessionDetailInfo {
  sessionId: string;
  leafId: string | null;
  info: Record<string, unknown> | null;
  messages: NormalizedSessionMessage[];
}

export interface WorktreeCreateResult {
  path: string | null;
  branch?: string;
  raw: unknown;
}

export interface WorktreeDeleteResult {
  success: boolean;
  dirty?: boolean;
  error?: string;
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
    } else if (block && typeof block === "object" && !Array.isArray(block)) {
      const rec = block as Record<string, unknown>;
      if (rec.type === "text" && typeof rec.text === "string") {
        parts.push(rec.text);
      }
    }
  }
  return parts.join("\n");
}

function normalizeSessionMessages(rawContext: unknown): NormalizedSessionMessage[] {
  let list: unknown[] = [];
  if (Array.isArray(rawContext)) {
    list = rawContext;
  } else if (rawContext && typeof rawContext === "object") {
    const rec = rawContext as Record<string, unknown>;
    if (Array.isArray(rec.messages)) list = rec.messages;
  }

  const out: NormalizedSessionMessage[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const msg =
      rec.message && typeof rec.message === "object" && !Array.isArray(rec.message)
        ? (rec.message as Record<string, unknown>)
        : rec;
    const role = typeof msg.role === "string" ? msg.role : typeof rec.role === "string" ? rec.role : "";
    if (!role) continue;
    const id =
      typeof rec.id === "string" && rec.id.trim()
        ? rec.id.trim()
        : typeof rec.entryId === "string" && rec.entryId.trim()
          ? rec.entryId.trim()
          : typeof msg.id === "string" && msg.id.trim()
            ? msg.id.trim()
            : null;
    const text = extractMessageText(msg.content ?? msg.text);
    out.push({ id, role, text });
  }
  return out;
}

export function isBusyAgentState(state: AgentStateSnapshot | null | undefined): boolean {
  if (!state || typeof state !== "object") return false;
  return Boolean(
    state.isStreaming ||
      state.isPromptRunning ||
      state.isBashRunning ||
      state.isCompacting,
  );
}

function extractErrorFields(body: unknown, fallbackText: string): { error: string; code?: string } {
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const rec = body as Record<string, unknown>;
    const message =
      typeof rec.error === "string" && rec.error.trim()
        ? rec.error.trim()
        : typeof rec.message === "string" && rec.message.trim()
          ? rec.message.trim()
          : fallbackText;
    const code =
      typeof rec.code === "string" && rec.code.trim()
        ? rec.code.trim()
        : typeof rec.reason === "string" && rec.reason.trim()
          ? rec.reason.trim()
          : undefined;
    return { error: message, ...(code ? { code } : {}) };
  }
  return { error: fallbackText };
}

function parseModelsCatalog(raw: unknown): AssistantModelsCatalog {
  const empty: AssistantModelsCatalog = {
    models: [],
    defaultModel: null,
    defaultThinkingLevel: null,
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return empty;
  const data = raw as Record<string, unknown>;
  const thinkingLevelsMap =
    data.thinkingLevels && typeof data.thinkingLevels === "object" && !Array.isArray(data.thinkingLevels)
      ? (data.thinkingLevels as Record<string, unknown>)
      : {};
  const modelsMap =
    data.models && typeof data.models === "object" && !Array.isArray(data.models)
      ? (data.models as Record<string, unknown>)
      : {};

  const options: AssistantModelOption[] = [];
  if (Array.isArray(data.modelList)) {
    for (const item of data.modelList) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const m = item as Record<string, unknown>;
      const provider = typeof m.provider === "string" ? m.provider.trim() : "";
      const modelId = typeof m.id === "string" ? m.id.trim() : "";
      if (!provider || !modelId) continue;
      const key = `${provider}:${modelId}`;
      const rawLevels = thinkingLevelsMap[key];
      const thinkingLevels = Array.isArray(rawLevels)
        ? rawLevels.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        : [];
      const providerName =
        typeof m.providerName === "string" && m.providerName.trim()
          ? m.providerName.trim()
          : provider;
      const name =
        typeof m.name === "string" && m.name.trim()
          ? m.name.trim()
          : typeof modelsMap[key] === "string"
            ? String(modelsMap[key])
            : modelId;
      options.push({ provider, providerName, modelId, name, thinkingLevels });
    }
  } else {
    for (const [key, label] of Object.entries(modelsMap)) {
      const sep = key.indexOf(":");
      if (sep <= 0) continue;
      const provider = key.slice(0, sep).trim();
      const modelId = key.slice(sep + 1).trim();
      if (!provider || !modelId) continue;
      const rawLevels = thinkingLevelsMap[key];
      const thinkingLevels = Array.isArray(rawLevels)
        ? rawLevels.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        : [];
      options.push({
        provider,
        providerName: provider,
        modelId,
        name: typeof label === "string" && label.trim() ? label.trim() : modelId,
        thinkingLevels,
      });
    }
  }

  let defaultModel: { provider: string; modelId: string } | null = null;
  if (data.defaultModel && typeof data.defaultModel === "object" && !Array.isArray(data.defaultModel)) {
    const dm = data.defaultModel as Record<string, unknown>;
    if (typeof dm.provider === "string" && typeof dm.modelId === "string" && dm.provider && dm.modelId) {
      defaultModel = { provider: dm.provider, modelId: dm.modelId };
    }
  }

  const defaultThinkingLevel =
    typeof data.defaultThinkingLevel === "string" && data.defaultThinkingLevel.trim()
      ? data.defaultThinkingLevel.trim()
      : null;

  return {
    models: options,
    defaultModel,
    defaultThinkingLevel,
  };
}

export class PiWebClient {
  private readonly getBaseUrl: () => string | null;
  private readonly getSessionCookie?: () => Promise<string | null> | string | null;
  private readonly getPassword?: () => string | null;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly onAuthCircuitOpen?: (status: number, reason: string) => void;

  private authCircuitOpen = false;
  private authCircuitStatus: number | null = null;
  private authCircuitReason: string | null = null;
  private rejectedCookieToken: string | null = null;

  constructor(options: PiWebClientOptions) {
    this.getBaseUrl = options.getBaseUrl;
    this.getSessionCookie = options.getSessionCookie;
    this.getPassword = options.getPassword;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 8_000;
    this.onAuthCircuitOpen = options.onAuthCircuitOpen;
  }

  isAuthCircuitOpen(): boolean {
    return this.authCircuitOpen;
  }

  authCircuitInfo(): { open: boolean; status: number | null; reason: string | null } {
    return {
      open: this.authCircuitOpen,
      status: this.authCircuitStatus,
      reason: this.authCircuitReason,
    };
  }

  resetAuthCircuit(): void {
    this.authCircuitOpen = false;
    this.authCircuitStatus = null;
    this.authCircuitReason = null;
    this.rejectedCookieToken = null;
  }

  baseUrl(): string | null {
    return this.getBaseUrl();
  }

  /**
   * 构造带协议的完整同源会话 URL（如 http://127.0.0.1:30141/?session=<id>）。
   * 避免 pi-web Markdown 渲染器把相对路径 /?session=... 误判为本地文件并打开右侧预览面板。
   */
  sessionUrl(sessionId: string): string {
    const rel = `/?session=${encodeURIComponent(sessionId)}`;
    const base = this.getBaseUrl()?.trim();
    if (!base) return rel;
    return `${base.replace(/\/+$/, "")}${rel}`;
  }

  private async buildHeaders(
    hasJsonBody: boolean,
    options?: { skipCookie?: boolean },
  ): Promise<{
    headers: Record<string, string>;
    authMode: "cookie" | "basic" | "none";
    cookieToken: string | null;
  }> {
    const headers: Record<string, string> = {};
    if (hasJsonBody) {
      headers["Content-Type"] = "application/json";
    }
    if (!options?.skipCookie) {
      const rawCookie = this.getSessionCookie ? await this.getSessionCookie() : null;
      const cookieToken = typeof rawCookie === "string" ? rawCookie.trim() : "";
      if (cookieToken && cookieToken !== this.rejectedCookieToken) {
        headers.Cookie = `pi_web_session=${cookieToken}`;
        return { headers, authMode: "cookie", cookieToken };
      }
    }
    const password = this.getPassword?.();
    if (typeof password === "string" && password.length > 0) {
      const encoded = Buffer.from(`pi:${password}`, "utf8").toString("base64");
      headers.Authorization = `Basic ${encoded}`;
      return { headers, authMode: "basic", cookieToken: null };
    }
    return { headers, authMode: "none", cookieToken: null };
  }

  private tripAuthCircuit(status: number, reason: string): void {
    const wasOpen = this.authCircuitOpen;
    this.authCircuitOpen = true;
    this.authCircuitStatus = status;
    this.authCircuitReason = reason;
    if (!wasOpen) {
      this.onAuthCircuitOpen?.(status, reason);
    }
  }

  private async request<T>(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
    options?: { timeoutMs?: number; signal?: AbortSignal },
    internal?: { skipCookie?: boolean; retriedBasic?: boolean },
  ): Promise<PiWebResult<T>> {
    if (this.authCircuitOpen) {
      return {
        ok: false,
        status: this.authCircuitStatus ?? 401,
        circuitOpen: true,
        error:
          this.authCircuitReason ??
          "鉴权已熔断，已停止工作台后台请求以防触发限流",
      };
    }

    const baseUrl = this.getBaseUrl();
    if (!baseUrl) {
      return { ok: false, status: 0, error: "pi-web 服务尚未就绪" };
    }

    const url = new URL(path, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`).toString();
    const hasJsonBody = body !== undefined;

    try {
      const { headers, authMode, cookieToken } = await this.buildHeaders(hasJsonBody, {
        skipCookie: internal?.skipCookie,
      });
      const timeoutSignal = AbortSignal.timeout(options?.timeoutMs ?? this.timeoutMs);
      const signal = options?.signal
        ? AbortSignal.any([options.signal, timeoutSignal])
        : timeoutSignal;
      const response = await this.fetchImpl(url, {
        method,
        headers,
        ...(hasJsonBody ? { body: JSON.stringify(body) } : {}),
        signal,
      });

      let parsed: unknown = undefined;
      const contentType = response.headers.get("content-type") ?? "";
      const text = await response.text();
      if (text) {
        if (contentType.includes("json") || text.trimStart().startsWith("{") || text.trimStart().startsWith("[")) {
          try {
            parsed = JSON.parse(text) as unknown;
          } catch {
            parsed = undefined;
          }
        }
      }

      if (response.status === 401 || response.status === 429) {
        if (response.status === 401 && authMode === "cookie") {
          this.rejectedCookieToken = cookieToken;
          const password = this.getPassword?.();
          if (!internal?.retriedBasic && typeof password === "string" && password.length > 0) {
            return this.request<T>(method, path, body, options, {
              skipCookie: true,
              retriedBasic: true,
            });
          }
        }
        const extracted = extractErrorFields(
          parsed,
          response.status === 429
            ? "pi-web 返回 429（鉴权失败次数过多），已熔断后台请求"
            : "pi-web 返回 401（未登录或密码不匹配），已熔断后台请求",
        );
        this.tripAuthCircuit(response.status, extracted.error);
        return {
          ok: false,
          status: response.status,
          circuitOpen: true,
          error: extracted.error,
          ...(extracted.code ? { code: extracted.code } : {}),
        };
      }

      if (!response.ok) {
        const extracted = extractErrorFields(
          parsed,
          text.trim().slice(0, 200) || `HTTP ${response.status}`,
        );
        return {
          ok: false,
          status: response.status,
          data: parsed as T | undefined,
          error: extracted.error,
          ...(extracted.code ? { code: extracted.code } : {}),
        };
      }

      return {
        ok: true,
        status: response.status,
        data: parsed as T,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, status: 0, error: message };
    }
  }

  async listModels(cwd?: string): Promise<PiWebResult<AssistantModelsCatalog>> {
    const query = cwd
      ? `/api/models?scope=all&cwd=${encodeURIComponent(cwd)}`
      : "/api/models?scope=all";
    const res = await this.request<unknown>("GET", query);
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        ...(res.code ? { code: res.code } : {}),
        ...(res.circuitOpen ? { circuitOpen: true } : {}),
        error: res.error,
      };
    }
    return {
      ok: true,
      status: res.status,
      data: parseModelsCatalog(res.data),
    };
  }

  async ensureSession(params: EnsureSessionParams): Promise<PiWebResult<EnsureSessionResponse>> {
    const body: Record<string, unknown> = {
      cwd: params.cwd,
      type: "ensure_session",
    };
    if (params.provider && params.modelId) {
      body.provider = params.provider;
      body.modelId = params.modelId;
    }
    if (params.thinkingLevel) {
      body.thinkingLevel = params.thinkingLevel;
    }
    if (params.toolNames) {
      body.toolNames = params.toolNames;
    }
    return this.request<EnsureSessionResponse>("POST", "/api/agent/new", body);
  }

  async getAgent(
    sessionId: string,
    options: { systemPrompt?: boolean; timeoutMs?: number; signal?: AbortSignal } = {
      systemPrompt: false,
    },
  ): Promise<PiWebResult<GetAgentResponse>> {
    const suffix = options.systemPrompt === false ? "?systemPrompt=0" : "";
    return this.request<GetAgentResponse>(
      "GET",
      `/api/agent/${encodeURIComponent(sessionId)}${suffix}`,
      undefined,
      { timeoutMs: options.timeoutMs, signal: options.signal },
    );
  }

  async sendAgentCommand<T = unknown>(
    sessionId: string,
    command: Record<string, unknown>,
  ): Promise<PiWebResult<T>> {
    return this.request<T>("POST", `/api/agent/${encodeURIComponent(sessionId)}`, command);
  }

  async getProjectTrust(cwd: string): Promise<PiWebResult<ProjectTrustResponse>> {
    return this.request<ProjectTrustResponse>(
      "GET",
      `/api/project-trust?cwd=${encodeURIComponent(cwd)}`,
    );
  }

  async trustProject(cwd: string): Promise<PiWebResult<unknown>> {
    return this.request<unknown>("POST", "/api/project-trust", { cwd });
  }

  async validateCwd(
    cwd: string,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<PiWebResult<ValidateCwdResponse>> {
    return this.request<ValidateCwdResponse>("POST", "/api/cwd/validate", { cwd }, options);
  }

  /**
   * 读取会话摘要信息（含 transient 内存未落盘标记、cwd/projectRoot 与 relation.kind）。
   * 404 → exists: false；其他错误或 401/429 熔断透传 ok: false。
   */
  async getSessionSummary(sessionId: string): Promise<PiWebResult<SessionSummaryInfo>> {
    const res = await this.request<unknown>(
      "GET",
      `/api/sessions/${encodeURIComponent(sessionId)}?tail=1&tree=summary`,
    );
    if (res.status === 404 && !res.circuitOpen) {
      return {
        ok: true,
        status: 404,
        data: {
          exists: false,
          transient: false,
          cwd: null,
          projectRoot: null,
          relationKind: null,
        },
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        ...(res.code ? { code: res.code } : {}),
        ...(res.circuitOpen ? { circuitOpen: true } : {}),
        error: res.error,
      };
    }
    const raw =
      res.data && typeof res.data === "object" && !Array.isArray(res.data)
        ? (res.data as Record<string, unknown>)
        : {};
    const info =
      raw.info && typeof raw.info === "object" && !Array.isArray(raw.info)
        ? (raw.info as Record<string, unknown>)
        : {};
    const relation =
      info.relation && typeof info.relation === "object" && !Array.isArray(info.relation)
        ? (info.relation as Record<string, unknown>)
        : {};
    return {
      ok: true,
      status: res.status,
      data: {
        exists: true,
        transient: info.transient === true,
        cwd: typeof info.cwd === "string" && info.cwd.trim() ? info.cwd.trim() : null,
        projectRoot:
          typeof info.projectRoot === "string" && info.projectRoot.trim()
            ? info.projectRoot.trim()
            : null,
        relationKind:
          typeof relation.kind === "string" && relation.kind.trim() ? relation.kind.trim() : null,
      },
    };
  }

  /**
   * 校验会话是否已真实落盘（排除仅在内存中存在的 transient 会话）。
   */
  async sessionExistsOnDisk(sessionId: string): Promise<PiWebResult<boolean>> {
    const res = await this.getSessionSummary(sessionId);
    if (!res.ok || !res.data) {
      return {
        ok: false,
        status: res.status,
        ...(res.code ? { code: res.code } : {}),
        ...(res.circuitOpen ? { circuitOpen: true } : {}),
        error: res.error,
      };
    }
    return {
      ok: true,
      status: res.status,
      data: res.data.exists && !res.data.transient,
    };
  }

  /* --------------------- PLAN-05 Phase 2 无头编排接口 --------------------- */

  async getRunningSnapshot(
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<PiWebResult<RunningSnapshotResponse>> {
    const res = await this.request<unknown>("GET", "/api/agent/running", undefined, options);
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        ...(res.code ? { code: res.code } : {}),
        ...(res.circuitOpen ? { circuitOpen: true } : {}),
        error: res.error,
      };
    }
    const raw =
      res.data && typeof res.data === "object" && !Array.isArray(res.data)
        ? (res.data as Record<string, unknown>)
        : {};
    const strArr = (v: unknown): string[] =>
      Array.isArray(v) ? v.filter((item): item is string => typeof item === "string") : [];
    return {
      ok: true,
      status: res.status,
      data: {
        sessionListVersion:
          typeof raw.sessionListVersion === "number" ? raw.sessionListVersion : undefined,
        runningSessionIds: strArr(raw.runningSessionIds),
        awaitingInputSessionIds: strArr(raw.awaitingInputSessionIds),
        completionNotificationSuppressedSessionIds: strArr(
          raw.completionNotificationSuppressedSessionIds,
        ),
        subagentsActiveSessionIds: strArr(raw.subagentsActiveSessionIds),
        sessionUiStateRevision:
          typeof raw.sessionUiStateRevision === "number" ? raw.sessionUiStateRevision : undefined,
        serverNow: typeof raw.serverNow === "number" ? raw.serverNow : undefined,
      },
    };
  }

  async createAndPromptSession(
    params: CreateAndPromptParams,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<PiWebResult<EnsureSessionResponse>> {
    const body: Record<string, unknown> = {
      cwd: params.cwd,
      type: "prompt",
      message: params.message,
    };
    if (params.provider && params.modelId) {
      body.provider = params.provider;
      body.modelId = params.modelId;
    }
    if (params.thinkingLevel) body.thinkingLevel = params.thinkingLevel;
    if (params.toolNames) body.toolNames = params.toolNames;
    return this.request<EnsureSessionResponse>("POST", "/api/agent/new", body, options);
  }

  /**
   * 后台投递统一走 type: "prompt" + streamingBehavior（默认 followUp），
   * 由服务端 runPrompt() 原子判定空闲直跑或排队，避免 TOCTOU 竞态。
   */
  async promptSession(
    sessionId: string,
    message: string,
    streamingBehavior: "followUp" | "steer" = "followUp",
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<PiWebResult<unknown>> {
    return this.request<unknown>(
      "POST",
      `/api/agent/${encodeURIComponent(sessionId)}`,
      { type: "prompt", message, streamingBehavior },
      options,
    );
  }

  async abortSession(sessionId: string): Promise<PiWebResult<unknown>> {
    return this.request<unknown>("POST", `/api/agent/${encodeURIComponent(sessionId)}`, {
      type: "abort",
    });
  }

  async getLastAssistantText(
    sessionId: string,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<PiWebResult<string>> {
    const res = await this.request<unknown>(
      "POST",
      `/api/agent/${encodeURIComponent(sessionId)}`,
      { type: "get_last_assistant_text" },
      options,
    );
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        ...(res.code ? { code: res.code } : {}),
        ...(res.circuitOpen ? { circuitOpen: true } : {}),
        error: res.error,
      };
    }
    const raw =
      res.data && typeof res.data === "object" && !Array.isArray(res.data)
        ? (res.data as Record<string, unknown>)
        : {};
    const inner =
      raw.data && typeof raw.data === "object" && !Array.isArray(raw.data)
        ? (raw.data as Record<string, unknown>)
        : raw;
    const text =
      typeof inner.text === "string"
        ? inner.text
        : typeof raw.text === "string"
          ? raw.text
          : "";
    return { ok: true, status: res.status, data: text };
  }

  async renewLease(sessionId: string): Promise<PiWebResult<unknown>> {
    return this.request<unknown>("POST", `/api/agent/${encodeURIComponent(sessionId)}/lease`);
  }

  async listSessions(options: { summary?: boolean; force?: boolean } = {}): Promise<PiWebResult<unknown>> {
    const params = new URLSearchParams();
    if (options.summary) params.set("summary", "1");
    if (options.force) params.set("force", "1");
    const qs = params.toString();
    return this.request<unknown>("GET", `/api/sessions${qs ? `?${qs}` : ""}`);
  }

  async searchSessions(query: string): Promise<PiWebResult<unknown>> {
    return this.request<unknown>("GET", `/api/sessions/search?q=${encodeURIComponent(query)}`);
  }

  async getSessionDetail(
    sessionId: string,
    options: {
      tail?: number;
      tree?: "summary" | "full";
      deferThinking?: boolean;
      deferMedia?: boolean;
    } = {},
  ): Promise<PiWebResult<SessionDetailInfo>> {
    const params = new URLSearchParams();
    params.set("tail", String(options.tail ?? 20));
    params.set("tree", options.tree ?? "summary");
    if (options.deferThinking !== false) params.set("deferThinking", "1");
    if (options.deferMedia !== false) params.set("deferMedia", "1");
    const res = await this.request<unknown>(
      "GET",
      `/api/sessions/${encodeURIComponent(sessionId)}?${params.toString()}`,
    );
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        ...(res.code ? { code: res.code } : {}),
        ...(res.circuitOpen ? { circuitOpen: true } : {}),
        error: res.error,
      };
    }
    const raw =
      res.data && typeof res.data === "object" && !Array.isArray(res.data)
        ? (res.data as Record<string, unknown>)
        : {};
    const leafId = typeof raw.leafId === "string" && raw.leafId.trim() ? raw.leafId.trim() : null;
    const info =
      raw.info && typeof raw.info === "object" && !Array.isArray(raw.info)
        ? (raw.info as Record<string, unknown>)
        : null;
    return {
      ok: true,
      status: res.status,
      data: {
        sessionId: typeof raw.sessionId === "string" ? raw.sessionId : sessionId,
        leafId,
        info,
        messages: normalizeSessionMessages(raw.context),
      },
    };
  }

  async renameSession(sessionId: string, name: string): Promise<PiWebResult<unknown>> {
    return this.request<unknown>("PATCH", `/api/sessions/${encodeURIComponent(sessionId)}`, {
      name,
    });
  }

  async deleteSession(sessionId: string): Promise<PiWebResult<{ ok?: boolean }>> {
    return this.request<{ ok?: boolean }>("DELETE", `/api/sessions/${encodeURIComponent(sessionId)}`);
  }

  async setSessionsUiState(
    ids: string[],
    patch: { archived?: boolean; pinned?: boolean },
  ): Promise<PiWebResult<unknown>> {
    if (ids.length === 0) return { ok: true, status: 200, data: { skipped: true } };
    const body =
      patch.archived !== undefined
        ? { action: "set", ids, archived: patch.archived }
        : { action: "set", ids, pinned: Boolean(patch.pinned) };
    return this.request<unknown>("POST", "/api/sessions/ui-state", body);
  }

  async renameProject(projectKey: string, name: string | null): Promise<PiWebResult<unknown>> {
    return this.request<unknown>("POST", "/api/sessions/ui-state", {
      action: "rename-project",
      projectKey,
      name,
    });
  }

  async listWorktrees(cwd: string): Promise<PiWebResult<unknown>> {
    return this.request<unknown>("GET", `/api/worktrees?cwd=${encodeURIComponent(cwd)}`);
  }

  async createWorktree(cwd: string, branch: string): Promise<PiWebResult<WorktreeCreateResult>> {
    const res = await this.request<unknown>("POST", "/api/worktrees", { cwd, branch });
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        data: res.data ? { path: null, raw: res.data } : undefined,
        ...(res.code ? { code: res.code } : {}),
        ...(res.circuitOpen ? { circuitOpen: true } : {}),
        error: res.error,
      };
    }
    const raw =
      res.data && typeof res.data === "object" && !Array.isArray(res.data)
        ? (res.data as Record<string, unknown>)
        : {};
    const wtObj =
      raw.worktree && typeof raw.worktree === "object" && !Array.isArray(raw.worktree)
        ? (raw.worktree as Record<string, unknown>)
        : null;
    const wtPath =
      typeof raw.path === "string" && raw.path.trim()
        ? raw.path.trim()
        : typeof raw.worktreePath === "string" && raw.worktreePath.trim()
          ? raw.worktreePath.trim()
          : wtObj && typeof wtObj.path === "string" && wtObj.path.trim()
            ? wtObj.path.trim()
            : null;
    return {
      ok: true,
      status: res.status,
      data: {
        path: wtPath,
        ...(typeof raw.branch === "string" ? { branch: raw.branch } : {}),
        raw: res.data,
      },
    };
  }

  async deleteWorktree(
    cwd: string,
    worktreePath: string,
    force = false,
  ): Promise<PiWebResult<WorktreeDeleteResult>> {
    const body: Record<string, unknown> = { cwd, path: worktreePath };
    if (force) body.force = true;
    const res = await this.request<unknown>("DELETE", "/api/worktrees", body);
    const raw =
      res.data && typeof res.data === "object" && !Array.isArray(res.data)
        ? (res.data as Record<string, unknown>)
        : {};
    if (!res.ok) {
      const dirty = res.status === 409 && raw.dirty === true;
      return {
        ok: false,
        status: res.status,
        data: { success: false, dirty, error: res.error },
        ...(res.code ? { code: res.code } : {}),
        ...(res.circuitOpen ? { circuitOpen: true } : {}),
        error: res.error,
      };
    }
    return {
      ok: true,
      status: res.status,
      data: { success: true },
    };
  }
}
