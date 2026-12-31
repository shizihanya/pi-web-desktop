/**
 * 通用双层任务编排与桌面任务收件箱（PLAN-06）核心类型与纯逻辑。
 *
 * 注意：本模块不 import electron，以便 node --experimental-strip-types 回归脚本直接导入。
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type {
  AssistantInboxItem,
  AssistantInboxKind,
  AssistantInboxSeverity,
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
  AssistantTaskAbortInput,
  AssistantTaskAcceptInput,
  AssistantTaskActionResult,
  AssistantTaskJob,
  AssistantTaskOpenSessionInput,
  AssistantTaskPanelApi,
  AssistantTaskPanelSnapshot,
  AssistantTaskStep,
  ManagedWorkerStatus,
  ManagedWorkerTask,
  TaskJobSource,
  TaskJobStatus,
  TaskStepStatus,
  WorkerNotifyMode,
} from "../../shared/types.ts";

export type {
  AssistantInboxItem,
  AssistantInboxKind,
  AssistantInboxSeverity,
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
  AssistantTaskAbortInput,
  AssistantTaskAcceptInput,
  AssistantTaskActionResult,
  AssistantTaskJob,
  AssistantTaskOpenSessionInput,
  AssistantTaskPanelApi,
  AssistantTaskPanelSnapshot,
  AssistantTaskStep,
  ManagedWorkerStatus,
  ManagedWorkerTask,
  TaskJobSource,
  TaskJobStatus,
  TaskStepStatus,
  WorkerNotifyMode,
};

export interface AssistantState {
  version: 2;
  workspaceTrusted: boolean;
  bootReconciledAt?: number;
}

export interface PersistedTaskStoreV2 {
  version: 2;
  jobs: AssistantTaskJob[];
  tasks: ManagedWorkerTask[];
}

export interface PersistedInboxStoreV1 {
  version: 1;
  items: AssistantInboxItem[];
}

export const WORKBENCH_DISPLAY_NAME = "工作台";

export const ASSISTANT_CONTROL_FILENAME = "assistant-control.json";
export const MAX_FINISHED_TASK_JOBS = 200;
export const MAX_FINISHED_WORKER_TASKS = 200;
export const MAX_ARCHIVED_INBOX_ITEMS = 200;
export const ACTIVE_TASKS_SNAPSHOT_MAX_BYTES = 512;
export const MAX_TASK_SENDS = 10;
export const TOOL_APPROVAL_TTL_MS = 5 * 60 * 1000;
export const ASSISTANT_CALLBACK_MARKER = "[assistant-monitor-callback]";
export const SCHEDULE_NO_ALERT_MARKER = "[NO_ALERT]";
export const DEFAULT_SCHEDULE_TIMEOUT_MS = 10 * 60 * 1000;
export const MIN_SCHEDULE_TIMEOUT_MS = 10 * 1000;
export const MAX_SCHEDULE_TIMEOUT_MS = 60 * 60 * 1000;

export const CONTROLLED_CUSTOM_TOOLS = new Set([
  "task_dispatch",
  "task_send",
  "task_adopt",
  "schedule_upsert",
  "schedule_delete",
  "schedule_run_now",
]);

export const ALL_ASSISTANT_CUSTOM_TOOLS = new Set([
  "task_plan",
  "task_dispatch",
  "task_send",
  "task_adopt",
  "task_finish",
  "task_list",
  "task_read",
  "task_open_tab",
  "schedule_list",
  "schedule_upsert",
  "schedule_delete",
  "schedule_run_now",
]);

export const BUILTIN_SHELL_TOOLS = new Set(["bash", "powershell"]);
export const BUILTIN_WRITE_TOOLS = new Set(["write", "edit"]);
const CONTROL_FILE_SHELL_RE = /(?:^|[\s"'\\/])assistant-control(?:\.|[*?]|$)/i;

export interface PendingToolApproval {
  id: string;
  sessionId: string;
  toolName: string;
  canonicalArgsHash: string;
  issuedUserTurnSeq: number;
  expiresAt: number;
  summary?: string;
}

export interface AssistantControlInfo {
  port: number;
  token: string;
  pid: number;
  updatedAt: number;
}

export const DEFAULT_ASSISTANT_SETTINGS: AssistantSettings = {
  enabled: false,
  model: null,
  permissionMode: "smart",
  workerNotifyMode: "alerts-only",
  hideAssistantInNormalTabs: true,
};

export const DEFAULT_ASSISTANT_STATE: AssistantState = {
  version: 2,
  workspaceTrusted: false,
};

export function isAssistantDisabledByEnv(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.PI_WEB_DESKTOP_DISABLE_ASSISTANT === "1";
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

/**
 * 合并并规范化工作台设置：
 * - 兼容既有 settings.json（缺失字段回落默认值，静默忽略已废弃旧字段如 displayName）；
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
  const hideAssistantInNormalTabs =
    typeof obj.hideAssistantInNormalTabs === "boolean"
      ? obj.hideAssistantInNormalTabs
      : base.hideAssistantInNormalTabs;

  return {
    enabled,
    model,
    permissionMode,
    workerNotifyMode,
    hideAssistantInNormalTabs,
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

export function assistantExcludedRoots(appDataDir: string): string[] {
  return [assistantWorkspaceDir(appDataDir)];
}

/** 置于 assistant-workspace 工作区目录之外，避免被搜索工具暴露给模型 */
export function assistantControlFilePath(appDataDir: string): string {
  return join(appDataDir, ASSISTANT_CONTROL_FILENAME);
}

export function normalizeExternalKey(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.trim().toLowerCase();
}

export function isTerminalJobStatus(status: TaskJobStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

export function isTerminalWorkerStatus(status: ManagedWorkerStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

export function normalizeDirKey(p: string): string {
  return process.platform === "win32"
    ? p.replace(/[\\/]+$/, "").toLowerCase()
    : p.replace(/\/+$/, "");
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
  // "both" 用于白名单放行（如工作区内文件写入：词法与真实物理路径均必须在目录内，防软链接逃逸）。
  return mode === "any" ? lexicalInside || realInside : lexicalInside && realInside;
}

export function isProtectedPiPath(targetPath: string, workspaceDir: string, cwd?: string): boolean {
  return isPathInsideDir(targetPath, join(workspaceDir, ".pi"), {
    cwd,
    followSymlinks: "any",
  });
}

export function isInsideAssistantWorkspace(
  targetPath: string,
  workspaceDir: string,
  cwd?: string,
): boolean {
  return isPathInsideDir(targetPath, workspaceDir, {
    cwd: cwd ?? workspaceDir,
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
      .filter((key) => key !== "_callerSessionId" && obj[key] !== undefined)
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

  if (
    /(?:^|[\s"'\\/])\.pi(?:[\\/\s"']|$)/i.test(cmd) &&
    (/[>]|(?:\b(?:rm|del|erase|rmdir|rd|mv|cp|move|copy|tee|Set-Content|Add-Content|Out-File|Remove-Item|Copy-Item|Move-Item|New-Item)\b)/i.test(
      cmd,
    ) ||
      /\bsed\s+-i\b/.test(cmd))
  ) {
    return { risk: "destructive", reason: "通过命令行修改或删除 .pi 配置目录" };
  }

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
    if (/\b(?:Remove-Item|ri)\b/i.test(s)) {
      const hasRecurse = /\s-Recurse\b/i.test(s);
      const hasForce = /\s-Force\b/i.test(s);
      const targetsRootOrWildcard =
        /(?:\s|^)(?:["']?(?:[a-zA-Z]:[\\/]|\/|\*|~\/\*|\.\*)|[^\s"']*\*)/.test(s);
      if (hasRecurse || (hasForce && targetsRootOrWildcard)) {
        return { risk: "destructive", reason: "递归/批量强制删除 (Remove-Item -Recurse/-Force *)" };
      }
    }
    if (/\b(?:del|erase)\b/i.test(s) && /(?:\s\/[a-zA-Z]*[sqf]|\s-(?:Recurse|Force)\b)/i.test(s)) {
      return { risk: "destructive", reason: "批量强制删除文件 (del /s /q /f)" };
    }
    if (/\b(?:rmdir|rd)\b/i.test(s) && /(?:\s\/[a-zA-Z]*[sq]|\s-(?:Recurse|Force)\b)/i.test(s)) {
      return { risk: "destructive", reason: "递归删除目录 (rmdir /s)" };
    }
  }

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

export const EXTERNAL_WRITE_DENY_REASON =
  "编排工作台会话禁止直接修改外部目录文件，请调用 task_dispatch 派发目标目录的执行对话处理。";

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

  // 全模式硬护栏 1：禁止模型直接 read/grep/write/edit 或通过 shell 访问 <dataDir>/assistant-control.json
  if (BUILTIN_SHELL_TOOLS.has(toolName) && CONTROL_FILE_SHELL_RE.test(shellCommand)) {
    return {
      action: "deny",
      reason: "禁止通过命令行访问或修改工作台控制文件 assistant-control.json",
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
        reason: "禁止直接读取或修改工作台控制文件 assistant-control.json",
      };
    }
  }

  // 全模式硬护栏 2 & 3：禁止 write/edit 修改 .pi/** 或 <assistant-workspace> 以外的外部目录文件
  if (BUILTIN_WRITE_TOOLS.has(toolName)) {
    const targetPath = extractToolTargetPath(input);
    if (targetPath && isProtectedPiPath(targetPath, workspaceDir, cwd ?? workspaceDir)) {
      return {
        action: "deny",
        reason: "禁止直接修改工作台专属目录的 .pi/ 配置与扩展文件（仅主进程维护）",
      };
    }
    if (!targetPath || !isInsideAssistantWorkspace(targetPath, workspaceDir, cwd ?? workspaceDir)) {
      return {
        action: "deny",
        reason: EXTERNAL_WRITE_DENY_REASON,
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

  // ask 模式：放行单条纯只读探测命令与只读/台账工具；拦截受控自定义写工具、非只读 shell 命令与工作区内 write/edit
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
    return {
      action: "require_approval",
      summary: `写入工作区文件 ${toolName}: ${targetPath ?? "(unknown)"}`,
    };
  }
  return { action: "allow" };
}

/**
 * ask / smart 模式跨用户轮次「参数指纹 + 轮次序号」核销表。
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

  hasPendingForSession(sessionId: string, now = Date.now()): boolean {
    for (const [k, item] of this.pending.entries()) {
      if (item.expiresAt <= now) {
        this.pending.delete(k);
        continue;
      }
      if (item.sessionId === sessionId) return true;
    }
    return false;
  }

  getPendingSummaryForSession(sessionId: string, now = Date.now()): string | null {
    let latest: PendingToolApproval | null = null;
    for (const [k, item] of this.pending.entries()) {
      if (item.expiresAt <= now) {
        this.pending.delete(k);
        continue;
      }
      if (item.sessionId === sessionId) {
        if (!latest || item.expiresAt >= latest.expiresAt) {
          latest = item;
        }
      }
    }
    return latest ? latest.summary || latest.toolName : null;
  }

  checkOrIssue(params: {
    sessionId: string;
    toolName: string;
    canonicalArgsHash: string;
    summary?: string;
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
      ...(params.summary ? { summary: params.summary } : {}),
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

function isSameLocalCalendarDay(tsA: number, tsB: number): boolean {
  if (!Number.isFinite(tsA) || !Number.isFinite(tsB)) return false;
  const a = new Date(tsA);
  const b = new Date(tsB);
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/**
 * 构建尾部瞬态注入的活跃与当日近期任务台账快照（严格 <= 512 UTF-8 字节）。
 * 无任何活跃或当日近期任务时返回空串，context 钩子不注入任何消息。
 */
export function buildActiveTasksSnapshot(params: {
  jobs: readonly AssistantTaskJob[];
  tasks: readonly ManagedWorkerTask[];
  sessionId?: string;
  nowMs?: number;
  maxBytes?: number;
}): string {
  const nowMs = params.nowMs ?? Date.now();
  const maxBytes = params.maxBytes ?? ACTIVE_TASKS_SNAPSHOT_MAX_BYTES;
  const caller = params.sessionId?.trim() || "";

  const sortByCallerAndTime = <T extends { originSessionId?: string; updatedAt: number }>(
    list: T[],
  ): T[] =>
    [...list].sort((a, b) => {
      const aOwn = caller && a.originSessionId === caller ? 1 : 0;
      const bOwn = caller && b.originSessionId === caller ? 1 : 0;
      if (aOwn !== bOwn) return bOwn - aOwn;
      return b.updatedAt - a.updatedAt;
    });

  const activeJobs = sortByCallerAndTime(params.jobs.filter((j) => !isTerminalJobStatus(j.status)));
  const activeTasks = sortByCallerAndTime(
    params.tasks.filter((t) => !isTerminalWorkerStatus(t.status)),
  );
  const todayDoneJobs = sortByCallerAndTime(
    params.jobs.filter(
      (j) => isTerminalJobStatus(j.status) && isSameLocalCalendarDay(j.updatedAt, nowMs),
    ),
  );
  const activeJobIds = new Set(activeJobs.map((j) => j.id));
  const todayDoneJobIds = new Set(todayDoneJobs.map((j) => j.id));
  const todayDoneStandaloneTasks = sortByCallerAndTime(
    params.tasks.filter(
      (t) =>
        isTerminalWorkerStatus(t.status) &&
        (!t.jobId || (!activeJobIds.has(t.jobId) && !todayDoneJobIds.has(t.jobId))) &&
        isSameLocalCalendarDay(t.updatedAt, nowMs),
    ),
  );

  if (
    activeJobs.length === 0 &&
    activeTasks.length === 0 &&
    todayDoneJobs.length === 0 &&
    todayDoneStandaloneTasks.length === 0
  ) {
    return "";
  }

  const lines: string[] = ["[Active Tasks]"];
  for (const job of activeJobs) {
    const doneSteps = job.steps.filter((s) => s.status === "done").length;
    const stepTag = job.steps.length > 0 ? ` ${doneSteps}/${job.steps.length}` : "";
    const keyTag = job.externalKey ? ` [${job.externalKey}]` : "";
    lines.push(`- Job ${job.id}${keyTag} (${job.status}${stepTag}): ${job.title}`);
  }
  for (const task of activeTasks) {
    const keyTag = task.externalKey ? ` [${task.externalKey}]` : "";
    const jobTag = task.jobId ? ` job=${task.jobId}` : "";
    const wtTag = task.worktreeBranch ? ` wt=${task.worktreeBranch}` : "";
    lines.push(`- Task ${task.id}${keyTag} (${task.status}${jobTag}${wtTag}): ${task.title}`);
  }
  for (const job of todayDoneJobs.slice(0, 3)) {
    const keyTag = job.externalKey ? ` [${job.externalKey}]` : "";
    lines.push(`- [今日已结] Job ${job.id}${keyTag} (${job.status}): ${job.title}`);
  }
  for (const task of todayDoneStandaloneTasks.slice(0, 3)) {
    const keyTag = task.externalKey ? ` [${task.externalKey}]` : "";
    lines.push(`- [今日已结] Task ${task.id}${keyTag} (${task.status}): ${task.title}`);
  }

  const combined = lines.join("\n");
  return truncateUtf8ByLineBoundary(combined, maxBytes, "\n...(更多请调 task_list)").text;
}

/**
 * 首次初始化 <assistant-workspace>/AGENTS.md 的通用模板（仅在文件不存在时创建，绝不覆盖用户修改）。
 */
export function buildDefaultWorkspaceAgentsMd(): string {
  return [
    "# 编排工作台配置 (AGENTS.md)",
    "",
    "本文件由桌面端首次初始化生成，后续不会自动覆盖。请在此维护你的本地项目目录映射与通用执行规范。",
    "",
    "## 本地工作目录映射",
    "",
    "| 别名 / 模块 | 本地绝对路径 | 说明 |",
    "| --- | --- | --- |",
    "| example-project | /path/to/your/project | 示例条目（请替换为真实本地项目路径） |",
    "",
    "## 通用执行与验收规范",
    "",
    "- 编排工作台会话负责需求拆解、只读巡检汇总、外部幂等键（`externalKey`）防重与跨目录任务串联，不直接修改外部项目文件。",
    "- 代码改动、构建与测试统一通过 `task_dispatch` 派发至目标项目目录的执行对话现场闭环完成。",
    "- 执行对话收尾阶段应在项目现场运行必要的静态检查、测试及独立审查，并在结果摘要中报告验证结论。",
    "- 默认禁止自动推送远端分支、发布软件包或执行其他不可逆外部副作用操作，统一交由收件箱人工验收决定。",
    "",
  ].join("\n");
}

/**
 * 动态生成 <assistant-workspace>/.pi/APPEND_SYSTEM.md。
 * 严格控制在 < 1024 UTF-8 字节。
 */
export function buildAppendSystemPrompt(settings: AssistantSettings): string {
  const permissionLine =
    settings.permissionMode === "auto"
      ? "权限模式(auto)：可直接调用工具与派发，仍禁直接写外部目录或改 .pi/。"
      : settings.permissionMode === "ask"
        ? "权限模式(ask)：只读直查；派发/续推/收编/定时与写操作须等用户下一轮确认。"
        : "权限模式(smart)：常规分析与派发直跑；高危破坏性命令须等用户确认。";

  return [
    `# ${WORKBENCH_DISPLAY_NAME}`,
    "定位：结合工作区 AGENTS.md 与 Skills 处理只读分析/巡检汇总，或派发项目执行对话（严禁直接写外部目录或改 .pi/）。",
    "编排：代码修改与耗时执行调 task_dispatch。独立任务默认 awaitCallback=false，派完即结束本轮由宿主盯梢入收件箱（勿轮询）；多步/跨目录串行依赖先 task_plan，再设 awaitCallback=true 接力推进，完成后调 task_finish。辅以 task_list/task_read/task_send/task_adopt/task_open_tab；schedule_* 管 cron/once 与 [NO_ALERT] 静默巡检。",
    "边界：外部来源任务必传 externalKey 防重；默认禁止自动推送远端仓库或不可逆破坏操作。",
    permissionLine,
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
  activeJobs?: number;
  activeWorkers: number;
  activeSchedules: number;
  serverManaged: boolean;
}): QuitConfirmPrompt | null {
  const jobs = Math.max(0, Math.trunc(params.activeJobs ?? 0));
  const workers = Math.max(0, Math.trunc(params.activeWorkers));
  const schedules = Math.max(0, Math.trunc(params.activeSchedules));
  const total = jobs + workers + schedules;
  if (total <= 0) return null;

  const message = params.serverManaged
    ? `仍有 ${total} 个任务正在运行，退出将中断本应用托管的 pi-web 服务与任务，确定退出吗？`
    : `仍有 ${total} 个受托管任务正在跟进，退出将停止桌面后台盯梢与定时调度（外部 pi-web 会话本身继续运行），确定退出吗？`;

  const breakdown: string[] = [];
  if (jobs > 0) breakdown.push(`${jobs} 个运行中编排任务单`);
  if (workers > 0) breakdown.push(`${workers} 个托管执行会话`);
  if (schedules > 0) breakdown.push(`${schedules} 个正在执行的定时任务`);
  const detail = `含 ${breakdown.join("、")}。任务台账、收件箱与对话历史会保留，下次启动自动对账。`;

  return {
    title: "确认退出 Pi Web Desktop",
    message,
    detail,
    buttons: ["取消", "仍要退出"],
  };
}
