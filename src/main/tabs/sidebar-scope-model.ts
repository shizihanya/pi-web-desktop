/**
 * 左侧对话分组按文件夹筛选（PLAN-04）纯逻辑模块。
 *
 * 不依赖 Electron / Node API，可供 Node 的 --experimental-strip-types 直接回归测试
 * （scripts/check-sidebar-scope-model.mjs）。
 *
 * 规则：
 *  - SidebarScope 强绑定到顶部页签本身：all / current / folder 三态；
 *  - 路径规范化兼容 Windows 盘符大小写、反斜杠与尾斜杠；
 *  - 会话/搜索/ui-state 的运行时过滤逻辑统一维护在 sidebar-scope-bridge.ts，
 *    避免主进程模型与注入脚本双份漂移。
 */

import type { SidebarScope } from "../../shared/types.ts";

export const DEFAULT_SIDEBAR_SCOPE: SidebarScope = { mode: "all" };

/** 统一分隔符、去除末尾多余斜杠（保留 `/` 与 `C:/`），Windows 路径转小写以便稳定比对。 */
export function normalizeFolderPath(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  let value = raw.trim();
  if (!value) return "";
  value = value.replace(/\\/g, "/");
  // 去掉连续斜杠（保留 UNC 开头 //）
  if (value.startsWith("//")) {
    value = "//" + value.slice(2).replace(/\/+/g, "/");
  } else {
    value = value.replace(/\/+/g, "/");
  }
  const isWindowsAbs = /^[a-zA-Z]:\//.test(value) || /^[a-zA-Z]:$/.test(value);
  if (isWindowsAbs && value.length === 2) value += "/";
  // 去除尾斜杠，但保留根 "/" 或 "C:/"
  while (value.length > 1 && value.endsWith("/")) {
    if (/^[a-zA-Z]:\/$/.test(value)) break;
    value = value.slice(0, -1);
  }
  if (isWindowsAbs || value.startsWith("//")) {
    value = value.toLowerCase();
  }
  return value;
}

/** 规范化并去重排除目录列表，保持稳定顺序。 */
export function normalizeExcludedRoots(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const norm = normalizeFolderPath(trimmed);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(trimmed);
  }
  return out;
}

/** 安全校验持久化或 IPC 传入的 SidebarScope，非法/缺失统一回落 all。 */
export function normalizeSidebarScope(raw: unknown): SidebarScope {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { mode: "all" };
  }
  const value = raw as Record<string, unknown>;
  if (value.mode === "current") {
    return { mode: "current" };
  }
  if (value.mode === "folder") {
    const folderRoot = typeof value.folderRoot === "string" ? value.folderRoot.trim() : "";
    const folderKey = typeof value.folderKey === "string" ? value.folderKey.trim() : "";
    const resolvedKey = folderKey || folderRoot;
    const resolvedRoot = folderRoot || folderKey;
    if (!resolvedKey && !resolvedRoot) return { mode: "all" };
    const folderName =
      typeof value.folderName === "string" && value.folderName.trim()
        ? value.folderName.trim()
        : undefined;
    const locked = value.locked === true;
    const extraRoots = normalizeExcludedRoots(value.extraRoots);
    return {
      mode: "folder",
      folderKey: resolvedKey,
      folderRoot: resolvedRoot,
      ...(folderName ? { folderName } : {}),
      ...(locked ? { locked: true } : {}),
      ...(extraRoots.length > 0 ? { extraRoots } : {}),
    };
  }
  const excludedRoots = normalizeExcludedRoots(value.excludedRoots);
  return excludedRoots.length > 0 ? { mode: "all", excludedRoots } : { mode: "all" };
}

export function withExcludedRoots(
  scope: SidebarScope,
  excludedRoots: readonly string[],
): SidebarScope {
  if (scope.mode !== "all") return scope;
  const normalized = normalizeExcludedRoots(excludedRoots);
  return normalized.length > 0 ? { mode: "all", excludedRoots: normalized } : { mode: "all" };
}

function sameExcludedRoots(a?: readonly string[], b?: readonly string[]): boolean {
  const normA = normalizeExcludedRoots(a ?? []).map(normalizeFolderPath).sort();
  const normB = normalizeExcludedRoots(b ?? []).map(normalizeFolderPath).sort();
  if (normA.length !== normB.length) return false;
  for (let i = 0; i < normA.length; i += 1) {
    if (normA[i] !== normB[i]) return false;
  }
  return true;
}

export function sameSidebarScope(a: SidebarScope, b: SidebarScope): boolean {
  if (a.mode !== b.mode) return false;
  if (a.mode === "all" && b.mode === "all") {
    return sameExcludedRoots(a.excludedRoots, b.excludedRoots);
  }
  if (a.mode !== "folder" || b.mode !== "folder") return true;
  if (Boolean(a.locked) !== Boolean(b.locked)) return false;
  if (!sameExcludedRoots(a.extraRoots, b.extraRoots)) return false;
  const keyA = normalizeFolderPath(a.folderKey || a.folderRoot);
  const keyB = normalizeFolderPath(b.folderKey || b.folderRoot);
  if (keyA !== keyB) return false;
  const rootA = normalizeFolderPath(a.folderRoot || a.folderKey);
  const rootB = normalizeFolderPath(b.folderRoot || b.folderKey);
  return rootA === rootB;
}

/** 只有非默认 all（不含运行时 excludedRoots / locked）时才写入 tabs.json。 */
export function isPersistedNonDefaultScope(
  scope: SidebarScope | undefined,
): scope is SidebarScope {
  return Boolean(scope && scope.mode !== "all");
}

/** 持久化前剔除运行时锁定标志，避免下次关闭助手或改路径后遗留旧锁定态。 */
export function toPersistedSidebarScope(scope: SidebarScope | undefined): SidebarScope | undefined {
  if (!scope || scope.mode === "all") return undefined;
  if (scope.mode === "current") return { mode: "current" };
  return {
    mode: "folder",
    folderKey: scope.folderKey,
    folderRoot: scope.folderRoot,
    ...(scope.folderName ? { folderName: scope.folderName } : {}),
  };
}
