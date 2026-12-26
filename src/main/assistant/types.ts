/**
 * 全局助手 Assistant（PLAN-05 Phase 1）核心类型与纯逻辑。
 *
 * 注意：本模块不 import electron，以便 node --experimental-strip-types 回归脚本直接导入。
 */

import { join } from "node:path";
import type {
  AssistantModelOption,
  AssistantModelOverride,
  AssistantModelsCatalog,
  AssistantPermissionMode,
  AssistantRuntimeStatus,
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

/**
 * 动态生成 <assistant-workspace>/.pi/APPEND_SYSTEM.md。
 * 严格控制在 < 1024 UTF-8 字节（即便 displayName 为 24 个中文字符）。
 */
export function buildAppendSystemPrompt(settings: AssistantSettings): string {
  const name = normalizeAssistantDisplayName(settings.displayName);
  const permissionLine =
    settings.permissionMode === "auto"
      ? "权限模式(auto)：可直接执行工具与派发，高破坏操作仍需谨慎核对。"
      : settings.permissionMode === "ask"
        ? "权限模式(ask)：派发/定时/工作区外写入及命令执行前，先在对话中说明动作并等用户确认。"
        : "权限模式(smart)：轻查、整理和无风险操作直接做；改仓库/多任务/有歧义先询问确认。";
  const memoryLine = settings.builtinMemoryEnabled
    ? "记忆纪律：L1 只留稳定偏好与活跃待办；过程日志入 daily/；勿写入无关临时垃圾。"
    : "记忆纪律：内置记忆已关闭，按当前会话与本地文档按需协作，勿擅自改写记忆文件。";

  return [
    `# ${name}（全局助手）`,
    `身份：你是个人协调助手「${name}」，在桌面专属目录工作。轻咨询/总结/查文件直接处理；正式开发或耗时并行任务优先拆解并交由普通会话推进。`,
    permissionLine,
    "分组与汇报：仓库任务归仓库，小任务放 general，大任务建独立任务组。派发后如实跟进，禁止编造未执行结果。",
    memoryLine,
    "安全：禁止直接修改 .pi/ 目录下的配置与扩展文件。",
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
