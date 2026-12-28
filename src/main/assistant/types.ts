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
  AssistantScheduleKind,
  AssistantScheduleListItem,
  AssistantScheduleNotifyMode,
  AssistantSchedulePreviewInput,
  AssistantSchedulePreviewResult,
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
  AssistantScheduleKind,
  AssistantScheduleListItem,
  AssistantScheduleNotifyMode,
  AssistantSchedulePreviewInput,
  AssistantSchedulePreviewResult,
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
export const SCHEDULE_NO_ALERT_MARKER = "[NO_ALERT]";
export const DEFAULT_SCHEDULE_TIMEOUT_MS = 10 * 60 * 1000;
export const MIN_SCHEDULE_TIMEOUT_MS = 10 * 1000;
export const MAX_SCHEDULE_TIMEOUT_MS = 60 * 60 * 1000;

export const CONTROLLED_CUSTOM_TOOLS = new Set([
  "worker_create",
  "worker_send",
  "worker_complete",
  "worker_adopt",
  "worker_archive_group",
  "schedule_upsert",
  "schedule_delete",
  "schedule_run_now",
]);

export const BUILTIN_SHELL_TOOLS = new Set(["bash", "powershell"]);
export const BUILTIN_WRITE_TOOLS = new Set(["write", "edit"]);
const CONTROL_FILE_SHELL_RE = /(?:^|[\s"'\\/])assistant-control(?:\.|[*?]|$)/i;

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
  /** 一次性轻调研任务：首轮正常结束后自动标记为 completed 并归档会话 */
  ephemeral?: boolean;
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

export function isProtectedControlPath(
  targetPath: string,
  appDataDir: string,
  cwd?: string,
  options?: { matchParentDir?: boolean; matchAncestorDir?: boolean },
): boolean {
  if (!targetPath || !appDataDir) return false;
  const controlPath = resolve(assistantControlFilePath(appDataDir));
  const resolvedTarget = resolve(cwd ?? appDataDir, targetPath);
  const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
  const samePath = (a: string, b: string): boolean =>
    caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
  const checkAncestor = options?.matchAncestorDir === true || options?.matchParentDir === true;
  if (samePath(resolvedTarget, controlPath)) return true;
  if (checkAncestor && isLexicalInsideDir(controlPath, resolvedTarget, caseInsensitive)) {
    return true;
  }
  const realTarget = resolveRealOrLexicalPath(resolvedTarget);
  const realControl = resolveRealOrLexicalPath(controlPath);
  if (samePath(realTarget, realControl)) return true;
  if (checkAncestor && isLexicalInsideDir(realControl, realTarget, caseInsensitive)) {
    return true;
  }
  return false;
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

export type ShellCommandRisk =
  | { risk: "destructive"; reason: string }
  | { risk: "readonly" }
  | { risk: "normal" };

const SHELL_READONLY_FORBIDDEN_RE = /[;|&><`\r\n()$@{}]/;
const SHELL_DANGEROUS_INVOKE_RE =
  /\b(?:Invoke-Expression|iex|Start-Process|saps|Invoke-WebRequest|iwr|Invoke-RestMethod|irm|curl|wget)\b/i;
const GIT_CMD_PREFIX_RE =
  /\bgit(?:\s+(?:-C\s+(?:"[^"]*"|'[^']*'|[^\s]+)|-c\s+(?:"[^"]*"|'[^']*'|[^\s]+)|--(?:git-dir|work-tree|namespace)(?:=(?:"[^"]*"|'[^']*'|[^\s]+)|\s+(?:"[^"]*"|'[^']*'|[^\s]+))|--no-pager|--bare|-P))*\s+/i;
const GIT_PUSH_RE = new RegExp(`${GIT_CMD_PREFIX_RE.source}push\\b`, "i");
const GIT_RESET_HARD_RE = new RegExp(`${GIT_CMD_PREFIX_RE.source}reset\\b.*\\s--hard\\b`, "i");
const GIT_CLEAN_RE = new RegExp(`${GIT_CMD_PREFIX_RE.source}clean\\b`, "i");
const GIT_DISCARD_RE = new RegExp(
  `${GIT_CMD_PREFIX_RE.source}(?:checkout\\s+(?:(?:HEAD|[0-9a-f]{7,40})\\s+)?(?:--\\s+)?\\.|restore\\s+(?:--worktree\\s+|--staged\\s+|-W\\s+|-S\\s+)*\\.)(?:\\s|$)`,
  "i",
);
const GIT_BRANCH_RE = new RegExp(`${GIT_CMD_PREFIX_RE.source}branch\\b`, "i");
const GIT_STASH_DROP_RE = new RegExp(`${GIT_CMD_PREFIX_RE.source}stash\\s+(?:drop|clear)\\b`, "i");
const GIT_READONLY_PREFIX_RE =
  /^[Gg][Ii][Tt](?:\s+(?:-C\s+(?:"[^"]*"|'[^']*'|[^\s]+)|--no-pager|-P))*\s+/;
const GIT_READONLY_INSPECT_RE = new RegExp(
  `${GIT_READONLY_PREFIX_RE.source}(?:status|log|diff|show|rev-parse|shortlog|describe|ls-files|ls-tree)\\b`,
);
const GIT_READONLY_REMOTE_RE = new RegExp(
  `${GIT_READONLY_PREFIX_RE.source}remote(?:\\s+-v|\\s+show(?:\\s+[^\\s]+)?)?$`,
);
const GIT_READONLY_BRANCH_RE = new RegExp(
  `${GIT_READONLY_PREFIX_RE.source}branch(?:\\s+(?:-a|-r|--all|--remotes|--list|-v|-vv|--show-current))*$`,
);

/**
 * 识别 Shell 命令风险等级（供 smart 高危硬升级与 ask 只读免批共用）：
 * - destructive：不可逆或高破坏性操作（强制推送、硬重置、递归强删、写/删 .pi、格式化、注册表删除、发包、删库表）；
 * - readonly：不含任何管道/重定向/命令拼接/子表达式的单条纯只读探测命令；
 * - normal：常规开发/构建/测试命令。
 */
export function classifyShellCommandRisk(rawCommand: string): ShellCommandRisk {
  const cmd = rawCommand.trim();
  if (!cmd) return { risk: "normal" };

  // 1. 尝试通过 Shell 重定向或写/删命令篡改 .pi 目录
  if (
    /(?:^|[\s"'\\/])\.pi(?:[\\/\s"']|$)/i.test(cmd) &&
    (/[>]|(?:\b(?:rm|del|erase|rmdir|rd|mv|cp|move|copy|tee|Set-Content|Add-Content|Out-File|Remove-Item|Copy-Item|Move-Item|New-Item)\b)/i.test(
      cmd,
    ) ||
      /\bsed\s+-i\b/.test(cmd))
  ) {
    return { risk: "destructive", reason: "通过命令行修改或删除 .pi 配置目录" };
  }

  // 2. 按子命令分段检测 Git 高危操作与递归/强制文件删除（避免跨段参数误判，兼容 git -C <repo> 与 PowerShell 别名）
  const segments = cmd.split(/[;|&]+|\r?\n/);
  for (const seg of segments) {
    const s = seg.trim();
    if (!s) continue;

    if (
      GIT_PUSH_RE.test(s) &&
      /(?:\s(?:--force\b|--force-with-lease(?:=[^\s]+)?|--delete\b|--mirror\b|--all\b|-(?!-)[a-zA-Z]*[fd][a-zA-Z]*\b|\+[A-Za-z0-9._/:-]+|:[A-Za-z0-9._/:-]+))(?:\s|$)/.test(
        s,
      )
    ) {
      return { risk: "destructive", reason: "强制推送或删除远程分支 (git push --force/--delete)" };
    }
    if (GIT_RESET_HARD_RE.test(s)) {
      return { risk: "destructive", reason: "硬重置丢弃工作区改动 (git reset --hard)" };
    }
    if (
      GIT_CLEAN_RE.test(s) &&
      /(?:\s-(?!-)[a-zA-Z]*[fxd][a-zA-Z]*\b|\s--force\b)/.test(s)
    ) {
      return { risk: "destructive", reason: "强制清理未跟踪文件 (git clean -f)" };
    }
    if (GIT_DISCARD_RE.test(s)) {
      return { risk: "destructive", reason: "批量丢弃工作区未提交改动" };
    }
    if (
      GIT_BRANCH_RE.test(s) &&
      /(?:\s-(?!-)[a-zA-Z]*D[a-zA-Z]*\b|\s--delete\s+--force\b|\s--force\s+--delete\b)/.test(s)
    ) {
      return { risk: "destructive", reason: "强制删除分支 (git branch -D)" };
    }
    if (GIT_STASH_DROP_RE.test(s)) {
      return { risk: "destructive", reason: "删除 Git Stash 暂存记录 (git stash drop/clear)" };
    }
    if (/\bfind\b/.test(s) && /\s-delete\b/.test(s)) {
      return { risk: "destructive", reason: "批量查找并删除文件 (find -delete)" };
    }

    if (/\brm\b/i.test(s)) {
      const hasCombinedRf =
        /\s-(?!-)[rRfvdipIWx]*(?:[rR][rRfvdipIWx]*f|f[rRfvdipIWx]*[rR])[rRfvdipIWx]*\b/.test(s);
      const hasRecursive =
        /(?:\s-(?!-)[rRfvdipIWx]*[rR][rRfvdipIWx]*\b|\s--recursive\b|\s-Recurse\b)/i.test(s);
      const hasForce =
        /(?:\s-(?!-)[rRfvdipIWx]*f[rRfvdipIWx]*\b|\s--force\b|\s-Force\b)/i.test(s);
      const targetsRootOrWildcard = /\s(?:\/|\*|~\/\*|\.\*)(?:\s|$)/.test(s);
      if (
        hasCombinedRf ||
        /\s-Recurse\b/i.test(s) ||
        (hasRecursive && (hasForce || targetsRootOrWildcard)) ||
        (hasForce && targetsRootOrWildcard)
      ) {
        return { risk: "destructive", reason: "递归/强制删除文件 (rm -rf / -Recurse / -f *)" };
      }
    }
    if (/\b(?:Remove-Item|ri)\b/i.test(s) && /\s-(?:Recurse|Force)\b/i.test(s)) {
      return { risk: "destructive", reason: "递归/强制删除 (Remove-Item -Recurse/-Force)" };
    }
    if (/\b(?:del|erase)\b/i.test(s) && /(?:\s\/[a-zA-Z]*[sqf]|\s-(?:Recurse|Force)\b)/i.test(s)) {
      return { risk: "destructive", reason: "批量强制删除文件 (del /s /q /f)" };
    }
    if (/\b(?:rmdir|rd)\b/i.test(s) && /(?:\s\/[a-zA-Z]*[sq]|\s-(?:Recurse|Force)\b)/i.test(s)) {
      return { risk: "destructive", reason: "递归删除目录 (rmdir /s)" };
    }
  }

  // 4. 系统、磁盘、注册表、发包与数据库破坏性操作
  if (/\b(?:format\s+[a-zA-Z]:|diskpart\b|mkfs(?:\.[a-z0-9]+)?\b|dd\s+if=)/i.test(cmd)) {
    return { risk: "destructive", reason: "磁盘格式化或底层设备写入" };
  }
  if (/\b(?:reg\s+delete|sc\s+delete|bcdedit)\b/i.test(cmd)) {
    return { risk: "destructive", reason: "删除系统注册表项或服务" };
  }
  if (/\b(?:shutdown(?:\.exe)?\s+[-/]|Restart-Computer\b|Stop-Computer\b)/i.test(cmd)) {
    return { risk: "destructive", reason: "关机或重启系统" };
  }
  if (/\b(?:npm(?:\.cmd)?|pnpm|yarn)\s+publish\b/i.test(cmd)) {
    return { risk: "destructive", reason: "发布软件包 (publish)" };
  }
  if (/\b(?:drop\s+(?:table|database|schema)|truncate\s+table)\b/i.test(cmd)) {
    return { risk: "destructive", reason: "删除或清空数据库表" };
  }

  // 5. 只读探测免批白名单：严禁任何链式操作符、管道、重定向、反引号、变量展开、PowerShell 子表达式 ()/@()/{} 或动态执行
  if (SHELL_READONLY_FORBIDDEN_RE.test(cmd) || SHELL_DANGEROUS_INVOKE_RE.test(cmd)) {
    return { risk: "normal" };
  }
  if (CONTROL_FILE_SHELL_RE.test(cmd)) {
    return { risk: "normal" };
  }

  if (
    GIT_READONLY_INSPECT_RE.test(cmd) &&
    !/(?:\s|^)(?:--output|--ext-diff|--textconv|--exec)(?:=|\s|$)/i.test(cmd) &&
    !/(?:\s|^)-c(?:=|\s|$)/.test(cmd)
  ) {
    return { risk: "readonly" };
  }
  if (GIT_READONLY_REMOTE_RE.test(cmd)) {
    return { risk: "readonly" };
  }
  if (GIT_READONLY_BRANCH_RE.test(cmd)) {
    return { risk: "readonly" };
  }
  if (/^(?:ls|dir|pwd|whoami|hostname|where(?:\.exe)?|which|uname)(?:\s+.+)?$/i.test(cmd)) {
    return { risk: "readonly" };
  }
  if (
    /^(?:Get-ChildItem|gci|Get-Location|gl|Get-Content|gc|Get-Item|gi|Test-Path|Resolve-Path|type|cat|head|tail|wc)(?:\s+.+)?$/i.test(
      cmd,
    )
  ) {
    return { risk: "readonly" };
  }
  if (
    /^(?:rg|findstr|Select-String)\s+.+$/i.test(cmd) &&
    !/(?:\s|^)(?:--pre(?:-glob)?|--hostname-bin)(?:=|\s|$)/i.test(cmd)
  ) {
    return { risk: "readonly" };
  }
  if (
    /^(?:node|npm(?:\.cmd)?|npx(?:\.cmd)?|pnpm|yarn|pi|pi-web|git|python|python3|tsc)\s+(?:-v|-V|--version|version)$/i.test(
      cmd,
    )
  ) {
    return { risk: "readonly" };
  }

  return { risk: "normal" };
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
  dataDir?: string;
}): ToolGuardDecision {
  const { permissionMode, toolName, input, workspaceDir, cwd, dataDir } = params;

  const shellCommand = BUILTIN_SHELL_TOOLS.has(toolName)
    ? input && typeof input === "object" && !Array.isArray(input)
      ? String((input as Record<string, unknown>).command ?? "")
      : ""
    : "";

  // 全模式硬护栏：禁止模型直接 read/grep/write/edit 或通过 shell 访问 <dataDir>/assistant-control.json
  if (
    BUILTIN_SHELL_TOOLS.has(toolName) &&
    CONTROL_FILE_SHELL_RE.test(shellCommand)
  ) {
    return {
      action: "deny",
      reason: "禁止通过命令行访问或修改助手控制文件 assistant-control.json",
    };
  }
  if (
    dataDir &&
    (toolName === "read" || toolName === "grep" || BUILTIN_WRITE_TOOLS.has(toolName))
  ) {
    const targetPath = extractToolTargetPath(input);
    if (
      targetPath &&
      isProtectedControlPath(targetPath, dataDir, cwd ?? workspaceDir, {
        matchAncestorDir: toolName === "grep",
      })
    ) {
      return {
        action: "deny",
        reason: "禁止直接读取或修改助手控制文件 assistant-control.json",
      };
    }
  }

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

  if (permissionMode === "auto") {
    return { action: "allow" };
  }

  if (permissionMode === "smart") {
    if (BUILTIN_SHELL_TOOLS.has(toolName)) {
      const check = classifyShellCommandRisk(shellCommand);
      if (check.risk === "destructive") {
        return {
          action: "require_approval",
          summary: `高危命令（${check.reason}）${toolName}: ${shellCommand.slice(0, 220)}`,
        };
      }
    }
    return { action: "allow" };
  }

  // ask 模式：放行单条纯只读探测命令；拦截受控自定义写工具、其余 shell 工具与 memory/ 之外的 write/edit
  if (CONTROLLED_CUSTOM_TOOLS.has(toolName)) {
    return {
      action: "require_approval",
      summary: `受控操作 ${toolName}(${canonicalizeArgs(input).slice(0, 240)})`,
    };
  }
  if (BUILTIN_SHELL_TOOLS.has(toolName)) {
    const check = classifyShellCommandRisk(shellCommand);
    if (check.risk === "readonly") {
      return { action: "allow" };
    }
    return {
      action: "require_approval",
      summary: `执行命令 ${toolName}: ${shellCommand.slice(0, 240)}`,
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

export interface MemoryDocumentInput {
  /** 相对于 memory/ 的正斜杠路径，如 MEMORY.md、daily/2026-12-27.md */
  file: string;
  content: string;
}

export interface MemorySearchHit {
  file: string;
  line: number;
  snippet: string;
  score: number;
  matchedTerms: number;
}

const DAILY_PATH_DATE_RE = /(?:^|\/)daily\/(\d{4})-(\d{2})-(\d{2})\.md$/i;

export function tokenizeMemoryQuery(rawQuery: string): string[] {
  const lowered = rawQuery.trim().toLowerCase();
  if (!lowered) return [];
  const terms: string[] = [];
  const seen = new Set<string>();
  const pushTerm = (t: string): void => {
    const clean = t.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    terms.push(clean);
  };

  // 提取双引号精确短语，再对剩余部分按空白与常见分隔标点切词
  const withoutQuotes = lowered.replace(/"([^"]+)"/g, (_full, phrase: string) => {
    pushTerm(phrase);
    return " ";
  });
  for (const part of withoutQuotes.split(/[\s,，;；、|]+/)) {
    pushTerm(part);
  }
  return terms;
}

/**
 * 纯内存多词相关性记忆检索（零 SQLite / 零向量库）：
 * - 支持空格/标点多词切分与双引号短语；
 * - 综合考量：同段窗口（±2 行）词项覆盖率、当前行直接命中词数、完整原查询精确命中、
 *   L1 核心文件（MEMORY.md / SCRATCHPAD.md）权重加成以及 daily/YYYY-MM-DD.md 近期时间衰减加成。
 */
export function searchMemoryDocuments(
  docs: MemoryDocumentInput[],
  rawQuery: string,
  options: { limit?: number; nowMs?: number } = {},
): MemorySearchHit[] {
  const fullPhrase = rawQuery
    .replace(/"+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  const terms = tokenizeMemoryQuery(rawQuery);
  if (!fullPhrase || terms.length === 0) return [];

  const limit = Math.max(1, Math.min(50, Math.trunc(options.limit ?? 25)));
  const nowMs = options.nowMs ?? Date.now();
  const candidates: MemorySearchHit[] = [];

  for (const doc of docs) {
    const rel = doc.file.replace(/\\/g, "/");
    const relLower = rel.toLowerCase();
    let fileBoost = 0;
    if (relLower === "memory.md") {
      fileBoost = 12;
    } else if (relLower === "scratchpad.md") {
      fileBoost = 10;
    } else if (relLower.startsWith("notes/")) {
      fileBoost = 6;
    } else {
      const m = DAILY_PATH_DATE_RE.exec(rel);
      if (m) {
        const fileTs = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
        if (Number.isFinite(fileTs)) {
          const ageDays = Math.max(0, (nowMs - fileTs) / 86_400_000);
          fileBoost = Math.max(0, 10 - Math.min(10, ageDays * 0.35));
        }
      }
    }

    const lines = doc.content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const rawLine = lines[i];
      if (!rawLine.trim()) continue;
      const lineLower = rawLine.toLowerCase();

      let directMatches = 0;
      for (const term of terms) {
        if (lineLower.includes(term)) directMatches += 1;
      }
      if (directMatches === 0) continue;

      let windowMatches = directMatches;
      if (terms.length > 1) {
        const winStart = Math.max(0, i - 2);
        const winEnd = Math.min(lines.length, i + 3);
        const windowLower = lines.slice(winStart, winEnd).join("\n").toLowerCase();
        windowMatches = 0;
        for (const term of terms) {
          if (windowLower.includes(term)) windowMatches += 1;
        }
      }

      const exactBonus = lineLower.includes(fullPhrase) ? 25 : 0;
      const allTermsCoveredBonus = windowMatches === terms.length && terms.length > 1 ? 20 : 0;
      const score =
        windowMatches * 30 +
        directMatches * 20 +
        exactBonus +
        allTermsCoveredBonus +
        fileBoost;

      candidates.push({
        file: rel,
        line: i + 1,
        snippet: rawLine.trim().slice(0, 220),
        score: Math.round(score * 100) / 100,
        matchedTerms: windowMatches,
      });
    }
  }

  candidates.sort((a, b) => {
    if (b.matchedTerms !== a.matchedTerms) return b.matchedTerms - a.matchedTerms;
    if (b.score !== a.score) return b.score - a.score;
    if (a.file !== b.file) return a.file.localeCompare(b.file);
    return a.line - b.line;
  });

  // 同文件 ±2 行窗口去重：保留每段得分最高的锚点行，避免单个密集段落占满返回配额
  const deduped: MemorySearchHit[] = [];
  for (const hit of candidates) {
    const overlapsExisting = deduped.some(
      (kept) => kept.file === hit.file && Math.abs(kept.line - hit.line) <= 2,
    );
    if (overlapsExisting) continue;
    deduped.push(hit);
    if (deduped.length >= limit) break;
  }

  return deduped;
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
        ? "权限模式(ask)：只读探测直查；派发/定时/外写及改写命令先等用户确认。"
        : "权限模式(smart)：轻查直接做；高危命令需确认，改仓库/多任务先询问。";
  const memoryLine = settings.builtinMemoryEnabled
    ? "记忆工具：memory_read/memory_search/memory_write/scratchpad。L1 只留偏好与待办，日志入 daily/。"
    : "记忆：内置记忆已关闭，勿擅自改写记忆文件。";

  return [
    `# ${name}（全局助手）`,
    `身份：个人协调助手「${name}」。轻事直接处理；正式开发或并行任务优先拆解委派。`,
    "会话编排：worker_create 新开会话（一次性调研传 ephemeral=true；派发后结束本轮等异步回调，勿轮询），worker_open_tab 打开/分屏，worker_send 续推，worker_complete 结项归档，worker_adopt 接管 # 会话，worker_archive_group 归档；schedule_* 管 cron/once 定时与 alert-only 静默巡检。",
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
