/**
 * 全局助手 Assistant（PLAN-05 Phase 1）核心类型与纯逻辑。
 *
 * 注意：本模块不 import electron，以便 node --experimental-strip-types 回归脚本直接导入。
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type {
  AssistantModelOption,
  AssistantModelOverride,
  AssistantModelsCatalog,
  AssistantPermissionMode,
  AssistantRuntimeStatus,
  AssistantSchedule,
  AssistantScheduleActionResult,
  AssistantScheduleListItem,
  AssistantScheduleUpsertInput,
  AssistantSettings,
  AssistantSettingsPatch,
  WorkerNotifyMode,
} from "../../shared/types.ts";

export type {
  AssistantModelOption,
  AssistantModelOverride,
  AssistantModelsCatalog,
  AssistantPermissionMode,
  AssistantRuntimeStatus,
  AssistantSchedule,
  AssistantScheduleActionResult,
  AssistantScheduleListItem,
  AssistantScheduleUpsertInput,
  AssistantSettings,
  AssistantSettingsPatch,
  WorkerNotifyMode,
};

export interface AssistantState {
  version: 1;
  mainSessionId: string | null;
  workspaceTrusted: boolean;
  bootReconciledAt?: number;
}

export const DEFAULT_ASSISTANT_DISPLAY_NAME = "助手";
export const MAX_ASSISTANT_DISPLAY_NAME_LENGTH = 24;
export const MIN_AUTO_TURNS = 1;
export const MAX_AUTO_TURNS = 20;
export const DEFAULT_MAX_AUTO_TURNS = 5;

export const ASSISTANT_CONTROL_FILENAME = "assistant-control.json";
export const MAX_FINISHED_WORKER_TASKS = 200;
export const L1_MEMORY_MAX_BYTES = 2048;
export const TOOL_APPROVAL_TTL_MS = 5 * 60 * 1000;
export const ASSISTANT_CALLBACK_MARKER = "[assistant-monitor-callback]";
export const DEFAULT_SCHEDULE_TIMEOUT_MS = 10 * 60 * 1000;
export const MIN_SCHEDULE_TIMEOUT_MS = 10 * 1000;
export const MAX_SCHEDULE_TIMEOUT_MS = 60 * 60 * 1000;

export const CONTROLLED_CUSTOM_TOOLS = new Set([
  "worker_create",
  "worker_send",
  "worker_adopt",
  "worker_archive_group",
  "schedule_upsert",
  "schedule_delete",
  "schedule_run_now",
]);

export const BUILTIN_SHELL_TOOLS = new Set(["bash", "powershell"]);
export const BUILTIN_WRITE_TOOLS = new Set(["write", "edit"]);

export type WorkerGroupKind = "repo" | "general" | "task-group";

export type ManagedWorkerStatus =
  | "running"
  | "waiting_input"
  | "review_pending"
  | "human_takeover"
  | "interrupted"
  | "completed"
  | "failed"
  | "cancelled";

export interface ManagedWorkerTask {
  id: string;
  title: string;
  goal: string;
  sessionId: string;
  cwd: string;
  groupKind: WorkerGroupKind;
  groupRoot: string;
  groupLabel?: string;
  worktreePath?: string;
  status: ManagedWorkerStatus;
  autoTurns: number;
  maxAutoTurns: number;
  /** 防 human_takeover 误判基线：最近一次核对的会话树 leafId + 助手注入提示词指纹集合 */
  lastKnownLeafId: string | null;
  assistantPromptHashes: string[];
  lastSummary?: string;
  lastNotifiedState?: string;
  adoptedFromManual: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface PendingToolApproval {
  id: string;
  sessionId: string;
  toolName: string;
  canonicalArgsHash: string;
  issuedUserTurnSeq: number;
  expiresAt: number;
}

export interface AssistantControlInfo {
  port: number;
  token: string;
  pid: number;
  updatedAt: number;
}

export const DEFAULT_ASSISTANT_SETTINGS: AssistantSettings = {
  enabled: false,
  displayName: DEFAULT_ASSISTANT_DISPLAY_NAME,
  model: null,
  permissionMode: "smart",
  workerNotifyMode: "alerts-only",
  maxAutoTurns: DEFAULT_MAX_AUTO_TURNS,
  hideAssistantInNormalTabs: true,
  builtinMemoryEnabled: true,
};

export const DEFAULT_ASSISTANT_STATE: AssistantState = {
  version: 1,
  mainSessionId: null,
  workspaceTrusted: false,
};

export function isAssistantDisabledByEnv(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.PI_WEB_DESKTOP_DISABLE_ASSISTANT === "1";
}

export function normalizeAssistantDisplayName(
  raw: unknown,
  fallback = DEFAULT_ASSISTANT_DISPLAY_NAME,
): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return fallback;
  return Array.from(cleaned).slice(0, MAX_ASSISTANT_DISPLAY_NAME_LENGTH).join("");
}

export function normalizeAssistantModel(raw: unknown): AssistantModelOverride | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const provider = typeof obj.provider === "string" ? obj.provider.trim() : "";
  const modelId = typeof obj.modelId === "string" ? obj.modelId.trim() : "";
  if (!provider || !modelId) return null;
  const thinkingLevel =
    typeof obj.thinkingLevel === "string" && obj.thinkingLevel.trim()
      ? obj.thinkingLevel.trim()
      : undefined;
  return thinkingLevel ? { provider, modelId, thinkingLevel } : { provider, modelId };
}

function normalizePermissionMode(
  raw: unknown,
  fallback: AssistantPermissionMode,
): AssistantPermissionMode {
  return raw === "auto" || raw === "smart" || raw === "ask" ? raw : fallback;
}

function normalizeWorkerNotifyMode(raw: unknown, fallback: WorkerNotifyMode): WorkerNotifyMode {
  return raw === "alerts-only" || raw === "all-turns" || raw === "silent" ? raw : fallback;
}

function normalizeMaxAutoTurns(raw: unknown, fallback: number): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(MAX_AUTO_TURNS, Math.max(MIN_AUTO_TURNS, Math.trunc(num)));
}

/**
 * 合并并规范化助手设置：
 * - 兼容旧配置（缺失字段自动回落默认值）；
 * - model 为 null 时显式清空为跟随默认；为 undefined 时保留 base.model。
 */
export function normalizeAssistantSettings(
  raw: unknown,
  base: AssistantSettings = DEFAULT_ASSISTANT_SETTINGS,
): AssistantSettings {
  const obj =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const enabled = typeof obj.enabled === "boolean" ? obj.enabled : base.enabled;
  const displayName =
    obj.displayName !== undefined
      ? normalizeAssistantDisplayName(obj.displayName, base.displayName)
      : normalizeAssistantDisplayName(base.displayName);
  const model =
    obj.model === null
      ? null
      : obj.model !== undefined
        ? normalizeAssistantModel(obj.model)
        : base.model
          ? normalizeAssistantModel(base.model)
          : null;
  const permissionMode = normalizePermissionMode(obj.permissionMode, base.permissionMode);
  const workerNotifyMode = normalizeWorkerNotifyMode(obj.workerNotifyMode, base.workerNotifyMode);
  const maxAutoTurns = normalizeMaxAutoTurns(obj.maxAutoTurns, base.maxAutoTurns);
  const hideAssistantInNormalTabs =
    typeof obj.hideAssistantInNormalTabs === "boolean"
      ? obj.hideAssistantInNormalTabs
      : base.hideAssistantInNormalTabs;
  const builtinMemoryEnabled =
    typeof obj.builtinMemoryEnabled === "boolean"
      ? obj.builtinMemoryEnabled
      : base.builtinMemoryEnabled;

  return {
    enabled,
    displayName,
    model,
    permissionMode,
    workerNotifyMode,
    maxAutoTurns,
    hideAssistantInNormalTabs,
    builtinMemoryEnabled,
  };
}

export function sameAssistantModel(
  a: AssistantModelOverride | null,
  b: AssistantModelOverride | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.provider === b.provider &&
    a.modelId === b.modelId &&
    (a.thinkingLevel ?? "") === (b.thinkingLevel ?? "")
  );
}

export function assistantWorkspaceDir(appDataDir: string): string {
  return join(appDataDir, "assistant-workspace");
}

export function assistantTasksRootDir(appDataDir: string): string {
  return join(appDataDir, "assistant-tasks");
}

export function assistantTasksGeneralDir(appDataDir: string): string {
  return join(appDataDir, "assistant-tasks", "general");
}

export function assistantExcludedRoots(appDataDir: string): string[] {
  return [assistantWorkspaceDir(appDataDir), assistantTasksGeneralDir(appDataDir)];
}

/** 置于 assistant-workspace 工作区目录之外，避免被搜索工具暴露给模型 */
export function assistantControlFilePath(appDataDir: string): string {
  return join(appDataDir, ASSISTANT_CONTROL_FILENAME);
}

export function isTerminalWorkerStatus(status: ManagedWorkerStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function isLexicalInsideDir(
  resolvedTarget: string,
  resolvedBase: string,
  caseInsensitive: boolean,
): boolean {
  const a = caseInsensitive ? resolvedBase.toLowerCase() : resolvedBase;
  const b = caseInsensitive ? resolvedTarget.toLowerCase() : resolvedTarget;
  const rel = relative(a, b);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * 解析目标路径的真实物理路径（处理已存在祖先目录的软链接 / Windows Junction）。
 * 若路径尚不存在，向上找到最近的已存在祖先做 realpathSync 再拼接剩余子路径。
 */
export function resolveRealOrLexicalPath(targetPath: string): string {
  const full = resolve(targetPath);
  const tailSegments: string[] = [];
  let current = full;

  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) {
      return full;
    }
    tailSegments.unshift(relative(parent, current));
    current = parent;
  }

  try {
    const realAncestor = realpathSync(current);
    return tailSegments.length > 0 ? resolve(realAncestor, ...tailSegments) : realAncestor;
  } catch {
    return full;
  }
}

export function isPathInsideDir(
  targetPath: string,
  baseDir: string,
  options: { cwd?: string; caseInsensitive?: boolean; followSymlinks?: "both" | "any" | "none" } = {},
): boolean {
  if (!targetPath || !baseDir) return false;
  const resolvedBase = resolve(baseDir);
  const resolvedTarget = resolve(options.cwd ?? resolvedBase, targetPath);
  const caseInsensitive = options.caseInsensitive ?? process.platform === "win32";
  const lexicalInside = isLexicalInsideDir(resolvedTarget, resolvedBase, caseInsensitive);

  const mode = options.followSymlinks ?? "both";
  if (mode === "none") {
    return lexicalInside;
  }

  const realBase = resolveRealOrLexicalPath(resolvedBase);
  const realTarget = resolveRealOrLexicalPath(resolvedTarget);
  const realInside = isLexicalInsideDir(realTarget, realBase, caseInsensitive);

  // "any" 用于黑名单保护（如 .pi/**：词法命中或软链接指向 .pi 均拦截）；
  // "both" 用于白名单放行（如 memory/**：词法与真实物理路径均必须在目录内，防软链接逃逸）。
  return mode === "any" ? lexicalInside || realInside : lexicalInside && realInside;
}

export function isProtectedPiPath(targetPath: string, workspaceDir: string, cwd?: string): boolean {
  return isPathInsideDir(targetPath, join(workspaceDir, ".pi"), {
    cwd,
    followSymlinks: "any",
  });
}

export function isAssistantMemoryPath(targetPath: string, workspaceDir: string, cwd?: string): boolean {
  return isPathInsideDir(targetPath, join(workspaceDir, "memory"), {
    cwd,
    followSymlinks: "both",
  });
}

export function extractToolTargetPath(input: unknown): string | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const rec = input as Record<string, unknown>;
  for (const key of ["path", "file_path", "filePath", "target_file"]) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return null;
}

export function canonicalizeArgs(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeArgs(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((key) => obj[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalizeArgs(obj[key])}`).join(",")}}`;
  }
  return JSON.stringify(String(value));
}

export function hashCanonicalArgs(toolName: string, input: unknown): string {
  return createHash("sha256")
    .update(`${toolName}\0${canonicalizeArgs(input)}`, "utf8")
    .digest("hex");
}

/**
 * 归一化提示词文本以生成抗上游展开的稳定指纹：
 * - 上游 runPrompt 会把 [标题](#session:<UUID>) 展开为 <session-reference id="<UUID>" ...>...</session-reference> 写盘；
 * - 上游也会把 /skill:<name> 展开为 <skill name="<name>" ...>...</skill> 写盘；
 * 将展开前后的两种形态统一折叠为相同的占位标记并归一化空白符，避免 detectHumanTakeover 误判。
 */
export function normalizePromptForFingerprint(text: string): string {
  let out = text.replace(/\r\n/g, "\n");
  // 1. 折叠展开后的 <session-reference ...>...</session-reference>
  out = out.replace(
    /<session-reference\b([^>]*)>[\s\S]*?<\/session-reference>/g,
    (_full, attrs: string) => {
      const idMatch = /\bid="([^"]+)"/.exec(attrs);
      return idMatch && idMatch[1] ? ` #session:${idMatch[1].trim()} ` : " #session-ref ";
    },
  );
  // 2. 折叠展开前的 Markdown 会话引用 [标题](#session:<id>)
  out = out.replace(/\[[^\]]*\]\(#session:([^)\s]+)\)/g, (_full, id: string) => ` #session:${id.trim()} `);
  // 3. 折叠展开后的 <skill name="...">...</skill>
  out = out.replace(/<skill\b([^>]*)>[\s\S]*?<\/skill>/g, (_full, attrs: string) => {
    const nameMatch = /\bname="([^"\n]+)"/.exec(attrs);
    return nameMatch && nameMatch[1] ? ` /skill:${nameMatch[1].trim()} ` : " /skill ";
  });
  return out.replace(/\s+/g, " ").trim();
}

export function hashPromptText(text: string): string {
  return createHash("sha256")
    .update(normalizePromptForFingerprint(text), "utf8")
    .digest("hex");
}

export type ToolGuardDecision =
  | { action: "allow" }
  | { action: "deny"; reason: string }
  | { action: "require_approval"; summary: string };

export function evaluateToolCallGuard(params: {
  permissionMode: AssistantPermissionMode;
  toolName: string;
  input: unknown;
  workspaceDir: string;
  cwd?: string;
}): ToolGuardDecision {
  const { permissionMode, toolName, input, workspaceDir, cwd } = params;

  // 全模式硬护栏：禁止模型直接 write/edit <assistant-workspace>/.pi/**
  if (BUILTIN_WRITE_TOOLS.has(toolName)) {
    const targetPath = extractToolTargetPath(input);
    if (targetPath && isProtectedPiPath(targetPath, workspaceDir, cwd)) {
      return {
        action: "deny",
        reason: "禁止直接修改助手专属目录的 .pi/ 配置与扩展文件（仅主进程维护）",
      };
    }
  }

  if (permissionMode === "auto" || permissionMode === "smart") {
    return { action: "allow" };
  }

  // ask 模式：拦截受控自定义写工具、shell 工具与 memory/ 之外的 write/edit
  if (CONTROLLED_CUSTOM_TOOLS.has(toolName)) {
    return {
      action: "require_approval",
      summary: `受控操作 ${toolName}(${canonicalizeArgs(input).slice(0, 240)})`,
    };
  }
  if (BUILTIN_SHELL_TOOLS.has(toolName)) {
    const cmd =
      input && typeof input === "object" && !Array.isArray(input)
        ? String((input as Record<string, unknown>).command ?? "")
        : "";
    return {
      action: "require_approval",
      summary: `执行命令 ${toolName}: ${cmd.slice(0, 240)}`,
    };
  }
  if (BUILTIN_WRITE_TOOLS.has(toolName)) {
    const targetPath = extractToolTargetPath(input);
    if (targetPath && isAssistantMemoryPath(targetPath, workspaceDir, cwd)) {
      return { action: "allow" };
    }
    return {
      action: "require_approval",
      summary: `写入工作区外文件 ${toolName}: ${targetPath ?? "(unknown)"}`,
    };
  }
  return { action: "allow" };
}

/**
 * ask 模式跨用户轮次「参数指纹 + 轮次序号」核销表。
 * 同一用户轮次内绝不允许自批；必须等到下一条真实用户消息（非回调消息）且参数完全一致且未过期才一次性核销。
 */
export class ToolApprovalRegistry {
  private readonly userTurnSeqs = new Map<string, number>();
  private readonly pending = new Map<string, PendingToolApproval>();
  private readonly ttlMs: number;

  constructor(options: { ttlMs?: number } = {}) {
    this.ttlMs = Math.max(1_000, options.ttlMs ?? TOOL_APPROVAL_TTL_MS);
  }

  private key(sessionId: string, toolName: string, canonicalArgsHash: string): string {
    return `${sessionId}\0${toolName}\0${canonicalArgsHash}`;
  }

  recordUserTurn(sessionId: string, prompt?: string): number {
    const text = typeof prompt === "string" ? prompt.trimStart() : "";
    if (text.startsWith(ASSISTANT_CALLBACK_MARKER)) {
      return this.getUserTurnSeq(sessionId);
    }
    const next = this.getUserTurnSeq(sessionId) + 1;
    this.userTurnSeqs.set(sessionId, next);
    return next;
  }

  getUserTurnSeq(sessionId: string): number {
    return this.userTurnSeqs.get(sessionId) ?? 0;
  }

  checkOrIssue(params: {
    sessionId: string;
    toolName: string;
    canonicalArgsHash: string;
    now?: number;
  }):
    | { allowed: true; consumedId: string }
    | { allowed: false; sameTurnBlocked: boolean; pending: PendingToolApproval } {
    const now = params.now ?? Date.now();
    for (const [k, item] of this.pending.entries()) {
      if (item.expiresAt <= now) this.pending.delete(k);
    }

    const k = this.key(params.sessionId, params.toolName, params.canonicalArgsHash);
    const currentSeq = this.getUserTurnSeq(params.sessionId);
    const existing = this.pending.get(k);

    if (existing) {
      if (currentSeq > existing.issuedUserTurnSeq) {
        this.pending.delete(k);
        return { allowed: true, consumedId: existing.id };
      }
      return { allowed: false, sameTurnBlocked: true, pending: existing };
    }

    const next: PendingToolApproval = {
      id: randomUUID(),
      sessionId: params.sessionId,
      toolName: params.toolName,
      canonicalArgsHash: params.canonicalArgsHash,
      issuedUserTurnSeq: currentSeq,
      expiresAt: now + this.ttlMs,
    };
    this.pending.set(k, next);
    return { allowed: false, sameTurnBlocked: false, pending: next };
  }

  clearSession(sessionId: string): void {
    this.userTurnSeqs.delete(sessionId);
    for (const [k, item] of this.pending.entries()) {
      if (item.sessionId === sessionId) this.pending.delete(k);
    }
  }

  clearAll(): void {
    this.userTurnSeqs.clear();
    this.pending.clear();
  }
}

export function truncateUtf8ByLineBoundary(
  text: string,
  maxBytes: number,
  suffix = "",
): { text: string; truncated: boolean; byteLength: number } {
  const limit = Math.max(0, Math.trunc(maxBytes));
  const fullBytes = Buffer.byteLength(text, "utf8");
  if (fullBytes <= limit) {
    return { text, truncated: false, byteLength: fullBytes };
  }

  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const effectiveSuffix = suffixBytes <= limit ? suffix : "";
  const budget = limit - Buffer.byteLength(effectiveSuffix, "utf8");

  const lines = text.split("\n");
  const kept: string[] = [];
  let used = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const addition = i === 0 ? line : `\n${line}`;
    const addBytes = Buffer.byteLength(addition, "utf8");
    if (used + addBytes <= budget) {
      kept.push(line);
      used += addBytes;
    } else {
      break;
    }
  }

  if (kept.length > 0) {
    const out = `${kept.join("\n")}${effectiveSuffix}`;
    return { text: out, truncated: true, byteLength: Buffer.byteLength(out, "utf8") };
  }

  // 单行超限：按 Unicode 码点裁剪，避免截断中文多字节序列
  let acc = "";
  let accBytes = 0;
  for (const ch of Array.from(text)) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (accBytes + chBytes > budget) break;
    acc += ch;
    accBytes += chBytes;
  }
  const out = `${acc}${effectiveSuffix}`;
  return { text: out, truncated: true, byteLength: Buffer.byteLength(out, "utf8") };
}

export function buildL1MemoryInjection(
  memoryMd: string,
  scratchpadMd: string,
  maxBytes = L1_MEMORY_MAX_BYTES,
): string {
  const mem = memoryMd.replace(/\r\n/g, "\n").trim();
  const scratchLines = scratchpadMd
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => !/^\s*[-*]\s*\[[xX]\]/.test(line));
  const scratch = scratchLines.join("\n").trim();

  const sections: string[] = [];
  if (mem) {
    sections.push(`[Assistant Memory]\n${mem}`);
  }
  if (scratch) {
    sections.push(`[Assistant Scratchpad]\n${scratch}`);
  }
  if (sections.length === 0) return "";

  const combined = sections.join("\n\n");
  const suffix = "\n...(L1 记忆已按 2KB 预算截断，按需调用 memory_read 查看完整内容)";
  return truncateUtf8ByLineBoundary(combined, maxBytes, suffix).text;
}

function formatYyyymmdd(date: Date): string {
  const y = String(date.getFullYear());
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

function sanitizeGroupSlug(raw: string): string {
  const cleaned = raw
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, "-")
    .replace(/\.\.+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  const limited = Array.from(cleaned).slice(0, 48).join("");
  return limited || "task";
}

export function resolveWorkerDirectory(params: {
  dataDir: string;
  groupKind: WorkerGroupKind;
  repoPath?: string;
  groupSlug?: string;
  groupLabel?: string;
  title?: string;
  now?: Date;
}): { cwd: string; groupKind: WorkerGroupKind; groupRoot: string; groupLabel?: string } {
  const { dataDir, groupKind } = params;
  if (groupKind === "repo") {
    const repo = params.repoPath?.trim() ?? "";
    if (!repo) {
      throw new Error("groupKind=repo 必须提供 repoPath");
    }
    const resolved = resolve(repo);
    return { cwd: resolved, groupKind: "repo", groupRoot: resolved };
  }
  if (groupKind === "general") {
    const dir = assistantTasksGeneralDir(dataDir);
    return {
      cwd: dir,
      groupKind: "general",
      groupRoot: dir,
      groupLabel: "助手任务 · 通用",
    };
  }
  const datePrefix = formatYyyymmdd(params.now ?? new Date());
  const slugBase = sanitizeGroupSlug(params.groupSlug?.trim() || params.title?.trim() || "task");
  const folderName = /^\d{8}-/.test(slugBase) ? slugBase : `${datePrefix}-${slugBase}`;
  const dir = join(assistantTasksRootDir(dataDir), folderName);
  const groupLabel =
    params.groupLabel?.trim() || (params.title?.trim() ? `任务：${params.title.trim()}` : folderName);
  return {
    cwd: dir,
    groupKind: "task-group",
    groupRoot: dir,
    groupLabel,
  };
}

/**
 * 动态生成 <assistant-workspace>/.pi/APPEND_SYSTEM.md。
 * 严格控制在 < 1024 UTF-8 字节（即便 displayName 为 24 个中文字符）。
 */
export function buildAppendSystemPrompt(settings: AssistantSettings): string {
  const name = normalizeAssistantDisplayName(settings.displayName);
  const permissionLine =
    settings.permissionMode === "auto"
      ? "权限模式(auto)：可直接执行工具与派发，高破坏操作仍核对。"
      : settings.permissionMode === "ask"
        ? "权限模式(ask)：派发/定时/工作区外写及命令前，先说明并等用户确认。"
        : "权限模式(smart)：轻查整理直接做；改仓库/多任务/有歧义先询问。";
  const memoryLine = settings.builtinMemoryEnabled
    ? "记忆工具：memory_read/memory_search/memory_write/scratchpad。L1 只留偏好与待办，日志入 daily/。"
    : "记忆：内置记忆已关闭，勿擅自改写记忆文件。";

  return [
    `# ${name}（全局助手）`,
    `身份：个人协调助手「${name}」。轻事直接处理；正式开发或并行任务优先拆解委派。`,
    "会话编排：worker_create 新开普通会话（派发后直接结束本轮等异步回调，勿轮询），worker_open_tab 桌面打开/分屏，worker_send 续推，worker_adopt 接管 # 引用会话，worker_archive_group 归档；schedule_* 管定时任务。",
    permissionLine,
    "分组：仓库任务归仓库，小任务放 general，大任务建独立组；禁止编造未执行结果。",
    memoryLine,
    "安全：禁止直接修改 .pi/。",
    "",
  ].join("\n");
}

export function buildAssistantPiSettings(settings: AssistantSettings): Record<string, unknown> {
  if (!settings.model) return {};
  return {
    defaultProvider: settings.model.provider,
    defaultModel: settings.model.modelId,
    ...(settings.model.thinkingLevel ? { defaultThinkingLevel: settings.model.thinkingLevel } : {}),
  };
}

export interface QuitConfirmPrompt {
  title: string;
  message: string;
  detail: string;
  buttons: [string, string];
}

export function buildQuitConfirmPrompt(params: {
  activeWorkers: number;
  activeSchedules: number;
  serverManaged: boolean;
}): QuitConfirmPrompt | null {
  const workers = Math.max(0, Math.trunc(params.activeWorkers));
  const schedules = Math.max(0, Math.trunc(params.activeSchedules));
  const total = workers + schedules;
  if (total <= 0) return null;

  const message = params.serverManaged
    ? `仍有 ${total} 个任务正在运行，退出将中断本应用托管的 pi-web 服务与任务，确定退出吗？`
    : `仍有 ${total} 个受托管任务正在跟进，退出将停止助手后台盯梢与定时任务（外部 pi-web 会话本身继续运行），确定退出吗？`;

  const breakdown: string[] = [];
  if (workers > 0) breakdown.push(`${workers} 个托管 Worker 任务`);
  if (schedules > 0) breakdown.push(`${schedules} 个正在执行的定时任务`);
  const detail = `含 ${breakdown.join("、")}。对话历史、记忆与规则会保留，下次启动自动对账。`;

  return {
    title: "确认退出 Pi Web Desktop",
    message,
    detail,
    buttons: ["取消", "仍要退出"],
  };
}
