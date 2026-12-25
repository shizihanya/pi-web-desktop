/**
 * SidebarScopeManager（PLAN-04：编排左侧对话分组按文件夹筛选的页面桥）。
 *
 * 不依赖 Electron：ScopeContents 是结构接口，方便 Node mock 回归。
 * 职责：
 *  - 为每个页签的 WebContents 挂接 dom-ready / did-finish-load，幂等安装筛选桥并下发该页签 Scope；
 *  - detach / dispose 干净摘除全部监听，避免重建或关页签后泄漏；
 *  - 汇总所有页签观测到的项目文件夹列表（folders），供页签右键菜单兜底使用；
 *  - 向 CompatibilityTracker 报告 "sidebarScope" 独立结论。
 */

import {
  SIDEBAR_SCOPE_ACTION_PREFIX,
  SIDEBAR_SCOPE_BRIDGE_SCRIPT,
  SIDEBAR_SCOPE_NOTIFY_NAV_SCRIPT,
  SIDEBAR_SCOPE_READ_SCRIPT,
  buildSetSidebarScopeScript,
  type SidebarScopeBridgeState,
} from "./sidebar-scope-bridge.ts";
import {
  aggregateSidebarScopeVerdicts,
  evaluateSidebarScope,
  type CompatVerdict,
} from "./compat.ts";
import { normalizeSidebarScope } from "./sidebar-scope-model.ts";
import type { SidebarFolderInfo, SidebarScope } from "../../shared/types.ts";

export type SidebarScopeAction =
  | { action: "toggle" }
  | { action: "set"; scope: SidebarScope }
  | { action: "new-tab"; folderKey: string; folderRoot: string; folderName?: string };

export interface ScopeContents {
  isDestroyed(): boolean;
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
  on(event: string, listener: (...args: any[]) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
}

export interface SidebarScopeManagerOptions {
  enabled: boolean;
  onState(tabId: string, state: SidebarScopeBridgeState): void;
  onAction?(tabId: string, action: SidebarScopeAction): void;
  onCompatibility(verdict: CompatVerdict): void;
  onDebug?(message: string): void;
}

interface AttachedEntry {
  tabId: string;
  handler: () => void;
  console: (...args: any[]) => void;
}

function parseBridgeState(raw: unknown): SidebarScopeBridgeState | null {
  if (typeof raw !== "string" || raw === "null") return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.error === "string") {
      return {
        installed: false,
        wrapped: false,
        mode: "all",
        currentFolder: null,
        resolvedTarget: null,
        folders: [],
        compat: {
          installed: false,
          wrapped: false,
          sessionsApi: false,
          uiStateApi: false,
          searchApi: false,
          error: parsed.error,
        },
      };
    }
    const compatRaw =
      parsed.compat && typeof parsed.compat === "object"
        ? (parsed.compat as Record<string, unknown>)
        : {};
    const folders = Array.isArray(parsed.folders)
      ? parsed.folders.filter(
          (item): item is SidebarFolderInfo =>
            Boolean(item) &&
            typeof (item as SidebarFolderInfo).key === "string" &&
            typeof (item as SidebarFolderInfo).root === "string" &&
            typeof (item as SidebarFolderInfo).name === "string",
        )
      : [];
    return {
      installed: parsed.installed === true,
      wrapped: parsed.wrapped === true,
      mode:
        parsed.mode === "current" || parsed.mode === "folder"
          ? parsed.mode
          : "all",
      currentFolder: (parsed.currentFolder as SidebarFolderInfo | null) ?? null,
      resolvedTarget: (parsed.resolvedTarget as SidebarFolderInfo | null) ?? null,
      folders,
      compat: {
        installed: compatRaw.installed === true,
        wrapped: compatRaw.wrapped === true,
        sessionsApi: compatRaw.sessionsApi === true,
        uiStateApi: compatRaw.uiStateApi === true,
        searchApi: compatRaw.searchApi === true,
        headerAnchor: compatRaw.headerAnchor === true,
        ...(typeof compatRaw.unreadGuard === "boolean"
          ? { unreadGuard: compatRaw.unreadGuard }
          : {}),
        ...(typeof compatRaw.channelGuard === "boolean"
          ? { channelGuard: compatRaw.channelGuard }
          : {}),
        error: typeof compatRaw.error === "string" ? compatRaw.error : null,
      },
    };
  } catch {
    return null;
  }
}

export class SidebarScopeManager {
  private readonly attached = new Map<ScopeContents, AttachedEntry>();
  private readonly foldersByTab = new Map<string, SidebarFolderInfo[]>();
  private readonly verdictByTab = new Map<string, CompatVerdict>();
  private lastAggregated: CompatVerdict | null = null;
  private readonly options: SidebarScopeManagerOptions;

  constructor(options: SidebarScopeManagerOptions) {
    this.options = options;
    if (!options.enabled) {
      const verdict = evaluateSidebarScope(null, { enabled: false });
      this.lastAggregated = verdict;
      this.options.onCompatibility(verdict);
    }
  }

  /** 给新页签挂接筛选桥监听；重复调用幂等 */
  attach(tabId: string, wc: ScopeContents, getScope: () => SidebarScope): void {
    if (!this.options.enabled || this.attached.has(wc)) return;
    const handler = (): void => {
      if (wc.isDestroyed()) return;
      void this.installAndApply(tabId, wc, getScope());
    };
    const consoleListener = (...args: any[]): void => {
      const details = args[0] as { message?: string } | undefined;
      const legacy = args[2];
      const text = details?.message ?? (typeof legacy === "string" ? legacy : "");
      if (!text.startsWith(SIDEBAR_SCOPE_ACTION_PREFIX)) return;
      const raw = text.slice(SIDEBAR_SCOPE_ACTION_PREFIX.length);
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (!parsed || typeof parsed !== "object") return;
        if (parsed.action === "state") {
          void this.refresh(tabId, wc);
          return;
        }
        if (parsed.action === "toggle") {
          this.options.onAction?.(tabId, { action: "toggle" });
          return;
        }
        if (parsed.action === "set") {
          this.options.onAction?.(tabId, {
            action: "set",
            scope: normalizeSidebarScope(parsed.scope),
          });
          return;
        }
        if (
          parsed.action === "new-tab" &&
          typeof parsed.folderRoot === "string" &&
          parsed.folderRoot.trim()
        ) {
          const folderRoot = parsed.folderRoot.trim();
          const folderKey =
            typeof parsed.folderKey === "string" && parsed.folderKey.trim()
              ? parsed.folderKey.trim()
              : folderRoot;
          const folderName =
            typeof parsed.folderName === "string" && parsed.folderName.trim()
              ? parsed.folderName.trim()
              : undefined;
          this.options.onAction?.(tabId, {
            action: "new-tab",
            folderKey,
            folderRoot,
            ...(folderName ? { folderName } : {}),
          });
        }
      } catch {
        // 忽略非法信号载荷
      }
    };
    wc.on("dom-ready", handler);
    wc.on("did-finish-load", handler);
    wc.on("console-message", consoleListener);
    this.attached.set(wc, { tabId, handler, console: consoleListener });
  }

  detach(tabId: string, wc: ScopeContents): void {
    this.foldersByTab.delete(tabId);
    this.verdictByTab.delete(tabId);
    const entry = this.attached.get(wc);
    if (!entry) {
      this.emitAggregatedCompatibility();
      return;
    }
    try {
      wc.off("dom-ready", entry.handler);
      wc.off("did-finish-load", entry.handler);
      wc.off("console-message", entry.console);
    } catch {
      // WebContents 可能已销毁
    }
    this.attached.delete(wc);
    this.emitAggregatedCompatibility();
  }

  dispose(): void {
    for (const [wc, entry] of [...this.attached.entries()]) {
      this.detach(entry.tabId, wc);
    }
    this.foldersByTab.clear();
    this.verdictByTab.clear();
    this.lastAggregated = null;
  }

  /** 汇总所有页签观测到的完整文件夹列表（去重、保留最大计数与自定义名称） */
  allFolders(): SidebarFolderInfo[] {
    const merged = new Map<string, SidebarFolderInfo>();
    for (const list of this.foldersByTab.values()) {
      for (const item of list) {
        const key = item.key || item.root;
        const prev = merged.get(key);
        if (!prev) {
          merged.set(key, { ...item });
        } else {
          merged.set(key, {
            key,
            root: prev.root || item.root,
            name: item.name || prev.name,
            count: Math.max(prev.count, item.count),
          });
        }
      }
    }
    return [...merged.values()].sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return a.name.localeCompare(b.name);
    });
  }

  async installAndApply(tabId: string, wc: ScopeContents, scope: SidebarScope): Promise<void> {
    if (!this.options.enabled || wc.isDestroyed()) return;
    try {
      await wc.executeJavaScript(SIDEBAR_SCOPE_BRIDGE_SCRIPT, false);
      const raw = await wc.executeJavaScript(buildSetSidebarScopeScript(scope), false);
      this.ingest(tabId, raw);
    } catch (error) {
      this.recordVerdict(tabId, {
        level: "disabled",
        reason: `左侧文件夹筛选桥注入失败（pi-web 原生列表不受影响）：${String(error)}`,
      });
      this.options.onDebug?.(`[scope] 注入失败：${String(error)}`);
    }
  }

  async applyScope(tabId: string, wc: ScopeContents, scope: SidebarScope): Promise<void> {
    if (!this.options.enabled || wc.isDestroyed()) return;
    await this.installAndApply(tabId, wc, scope);
  }

  async refresh(tabId: string, wc: ScopeContents, timeoutMs = 300): Promise<boolean> {
    if (!this.options.enabled || wc.isDestroyed()) return false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const result = await Promise.race([
        wc.executeJavaScript(SIDEBAR_SCOPE_READ_SCRIPT, false),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), Math.max(10, timeoutMs));
        }),
      ]);
      if (typeof result === "string") {
        this.ingest(tabId, result);
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  async onNavigate(tabId: string, wc: ScopeContents): Promise<void> {
    if (!this.options.enabled || wc.isDestroyed()) return;
    try {
      const raw = await wc.executeJavaScript(SIDEBAR_SCOPE_NOTIFY_NAV_SCRIPT, false);
      this.ingest(tabId, raw);
    } catch {
      // 页面尚在加载中，忽略本次同步
    }
  }

  private recordVerdict(tabId: string, verdict: CompatVerdict): void {
    this.verdictByTab.set(tabId, verdict);
    this.emitAggregatedCompatibility();
  }

  private emitAggregatedCompatibility(): void {
    const next = aggregateSidebarScopeVerdicts([...this.verdictByTab.values()], {
      enabled: this.options.enabled,
    });
    if (
      this.lastAggregated &&
      this.lastAggregated.level === next.level &&
      this.lastAggregated.reason === next.reason
    ) {
      return;
    }
    this.lastAggregated = next;
    this.options.onCompatibility(next);
  }

  private ingest(tabId: string, raw: unknown): void {
    const state = parseBridgeState(raw);
    if (!state) return;
    if (state.folders.length > 0) {
      this.foldersByTab.set(tabId, state.folders);
    }
    this.recordVerdict(
      tabId,
      evaluateSidebarScope(state.compat, { enabled: this.options.enabled }),
    );
    this.options.onState(tabId, state);
  }
}
