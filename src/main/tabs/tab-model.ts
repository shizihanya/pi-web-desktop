/**
 * 页签顺序 / 固定 / 持久化的纯计算（第八阶段：让「创建、关闭、固定、移动、恢复」可回归）。
 *
 * 只抽出 TabManager 里不依赖 Electron 的那部分判定，TabManager 仍持有 WebContentsView
 * 与窗格状态，对外接口、TabInfo / TabsSnapshot 语义、快捷键都不变。
 * 不重复实现 tab-persistence.ts：读写文件仍走那边，这里只做「内存态 ↔ 持久化态」的映射。
 */

import type { PersistedSplit, PersistedTabs } from "./tab-persistence.ts";
import type { SplitLayout } from "../../shared/split.ts";
import type { SidebarScope, TabKind } from "../../shared/types.ts";
import {
  LAYOUT_SCHEMA_VERSION,
  toPersistedTree,
  type LayoutNode,
  type PersistedLayout,
  type PersistedLayoutNode,
} from "../../shared/split-model.ts";
import {
  isPersistedNonDefaultScope,
  toPersistedSidebarScope,
} from "./sidebar-scope-model.ts";

export interface OrderedTab {
  pinned: boolean;
  kind?: TabKind;
}

export function isAssistantTab(tab: { kind?: TabKind } | null | undefined): boolean {
  return tab?.kind === "assistant";
}

function assistantCountOf(tabs: readonly OrderedTab[]): number {
  return tabs.filter((tab) => isAssistantTab(tab)).length;
}

/**
 * 新页签插入点：
 * - assistant 专属页签恒定下标 0；
 * - 普通固定页签插在固定区末尾且不能挤占 assistant 位置；
 * - 普通页签追加到整个列表末尾。
 */
export function resolveInsertIndex(
  tabs: readonly OrderedTab[],
  index: number | undefined,
  pinned: boolean,
  kind: TabKind = "normal",
): number {
  if (kind === "assistant") return 0;
  const assistantCount = assistantCountOf(tabs);
  const pinnedCount = tabs.filter((tab) => tab.pinned || isAssistantTab(tab)).length;
  if (index !== undefined && Number.isInteger(index)) {
    const min = pinned ? assistantCount : pinnedCount;
    return Math.min(Math.max(index, min), tabs.length);
  }
  return pinned ? pinnedCount : tabs.length;
}

/** 拖动排序的目标下标：助手锁定 0，普通固定页签不能左移越过助手，普通页签不能进入固定区 */
export function moveTargetIndex(
  tabs: readonly OrderedTab[],
  from: number,
  targetIndex: number,
): number {
  const source = tabs[from];
  if (!source) return from;
  if (isAssistantTab(source)) return 0;
  const assistantCount = assistantCountOf(tabs);
  const pinnedCount = tabs.filter((tab) => tab.pinned || isAssistantTab(tab)).length;
  const min = source.pinned ? assistantCount : pinnedCount;
  const max = source.pinned
    ? Math.max(pinnedCount - 1, assistantCount)
    : Math.max(tabs.length - 1, pinnedCount);
  return Math.min(Math.max(targetIndex, min), max);
}

/** 固定 / 取消固定后的插入点（调用方先把该页签从数组里摘掉） */
export function pinnedReorderIndex(tabsWithoutTab: readonly OrderedTab[]): number {
  return tabsWithoutTab.filter((tab) => tab.pinned || isAssistantTab(tab)).length;
}

/** 助手页签在任何情况下都不允许关闭；普通固定页签需显式 force */
export function canCloseTab(pinned: boolean, force: boolean, kind: TabKind = "normal"): boolean {
  if (kind === "assistant") return false;
  return !pinned || force;
}

/** 恢复时把持久化的激活下标钳到当前页签数量内 */
export function clampActiveIndex(raw: number | undefined | null, count: number): number {
  if (count <= 0) return 0;
  const value = Number.isInteger(raw) ? Number(raw) : 0;
  return Math.min(Math.max(value, 0), count - 1);
}

export interface PersistableTab {
  id: string;
  path: string;
  title: string;
  pinned: boolean;
  kind?: TabKind;
  sidebarScope?: SidebarScope;
}

export interface PersistableGroup {
  tabIds: string[];
  activeId: string | null;
}

export interface TabStateForSave {
  tabs: PersistableTab[];
  activeId: string | null;
  groups: PersistableGroup[];
  focused: number;
  layout: SplitLayout;
  /** v2：Split Tree；不传则仍然输出 v1 平面结构（旧调用方 / 测试兼容） */
  tree?: LayoutNode | null;
  focusedPaneId?: string | null;
}

/**
 * 内存态 → tabs.json。分屏布局按「页签下标」保存，端口 / 页签 id 变了也能恢复。
 * 复用 tab-persistence.ts 的 PersistedTabs 结构，不另起一套格式。
 */
export function toPersistedTabs(state: TabStateForSave): PersistedTabs {
  const indexOf = (id: string): number => state.tabs.findIndex((tab) => tab.id === id);
  const legacy: PersistedSplit = {
    groups: state.groups.map((group) =>
      group.tabIds.map(indexOf).filter((index) => index >= 0),
    ),
    active: state.groups.map((group) => {
      if (!group.activeId) return null;
      const index = indexOf(group.activeId);
      return index >= 0 ? index : null;
    }),
    focused: state.focused,
    layout: state.layout,
  };
  const activeIndex = Math.max(state.tabs.findIndex((tab) => tab.id === state.activeId), 0);
  const tabs = state.tabs.map((tab) => {
    const assistant = isAssistantTab(tab);
    const scope = assistant ? undefined : toPersistedSidebarScope(tab.sidebarScope);
    return {
      path: tab.path,
      title: tab.title,
      pinned: assistant ? true : tab.pinned,
      ...(assistant ? { kind: "assistant" as const } : {}),
      ...(isPersistedNonDefaultScope(scope) ? { sidebarScope: scope } : {}),
    };
  });
  // 没有树时保持 v1 原样（老调用 / 回归用）；有树时写 v2，并保留 split 作为降级镜像。
  if (!state.tree) return { version: 1, activeIndex, tabs, split: legacy };
  return {
    version: LAYOUT_SCHEMA_VERSION,
    activeIndex,
    tabs,
    split: legacy,
    layout: {
      version: LAYOUT_SCHEMA_VERSION,
      root: toPersistedTree(state.tree, indexOf),
      focusedPaneId: state.focusedPaneId ?? "",
    },
  };
}

function remapPersistedTree(
  node: PersistedLayoutNode,
  indexMap: ReadonlyMap<number, number>,
): PersistedLayoutNode | null {
  if (node.type === "pane") {
    const tabIds: number[] = [];
    for (const oldIdx of node.tabIds) {
      const mapped = indexMap.get(oldIdx);
      if (mapped !== undefined && !tabIds.includes(mapped)) {
        tabIds.push(mapped);
      }
    }
    if (tabIds.length === 0) return null;
    const mappedActive =
      node.activeId !== null ? (indexMap.get(node.activeId) ?? null) : null;
    return {
      type: "pane",
      id: node.id,
      tabIds,
      activeId: mappedActive !== null && tabIds.includes(mappedActive) ? mappedActive : tabIds[0],
    };
  }

  const left = remapPersistedTree(node.children[0], indexMap);
  const right = remapPersistedTree(node.children[1], indexMap);
  if (!left && !right) return null;
  if (!left) return right;
  if (!right) return left;
  return {
    type: "split",
    id: node.id,
    direction: node.direction,
    ratio: node.ratio,
    children: [left, right],
  };
}

/**
 * 关闭助手时无损剔除 tabs.json 中的 assistant 页签，并对 activeIndex、
 * v1 split、v2 layout.root 执行下标重映射与空节点折叠，确保普通页签分屏零错位。
 */
export function stripAssistantFromPersistedTabs(persisted: PersistedTabs): PersistedTabs {
  const indexMap = new Map<number, number>();
  const tabs: PersistedTabs["tabs"] = [];
  for (let i = 0; i < persisted.tabs.length; i += 1) {
    const tab = persisted.tabs[i];
    if (isAssistantTab(tab)) continue;
    indexMap.set(i, tabs.length);
    tabs.push(tab);
  }
  if (tabs.length === persisted.tabs.length) {
    return persisted;
  }

  let nextActiveIndex = 0;
  if (tabs.length > 0) {
    const mapped = indexMap.get(persisted.activeIndex);
    nextActiveIndex = mapped !== undefined ? mapped : clampActiveIndex(persisted.activeIndex, tabs.length);
  }

  let nextSplit: PersistedSplit | undefined;
  if (persisted.split && persisted.split.groups.length > 0) {
    const groups: number[][] = [];
    const active: (number | null)[] = [];
    let focused = 0;
    for (let g = 0; g < persisted.split.groups.length; g += 1) {
      const mappedIds = persisted.split.groups[g]
        .map((oldIdx) => indexMap.get(oldIdx))
        .filter((idx): idx is number => idx !== undefined);
      if (mappedIds.length === 0) continue;
      if (g === persisted.split.focused) {
        focused = groups.length;
      }
      const oldActive = persisted.split.active[g];
      const mappedActive = oldActive !== null && oldActive !== undefined
        ? (indexMap.get(oldActive) ?? null)
        : null;
      groups.push(mappedIds);
      active.push(
        mappedActive !== null && mappedIds.includes(mappedActive) ? mappedActive : mappedIds[0],
      );
    }
    if (groups.length > 1) {
      nextSplit = {
        groups,
        active,
        focused: Math.min(focused, groups.length - 1),
        layout: persisted.split.layout,
      };
    }
  }

  let nextLayout: PersistedLayout | undefined;
  if (persisted.layout) {
    const root = remapPersistedTree(persisted.layout.root, indexMap);
    if (root) {
      nextLayout = {
        version: persisted.layout.version,
        root,
        focusedPaneId: persisted.layout.focusedPaneId,
      };
    }
  }

  return {
    version: persisted.version,
    activeIndex: nextActiveIndex,
    tabs,
    ...(nextSplit ? { split: nextSplit } : {}),
    ...(nextLayout ? { layout: nextLayout } : {}),
  };
}
