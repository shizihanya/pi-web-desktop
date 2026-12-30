/**
 * 右侧停靠槽协调器（纯逻辑模块，零 Electron 依赖）。
 *
 * 统一管理 `draft`（独立输入工作区）与 `tasks`（任务 & 收件箱）两个互斥抽屉：
 * - 任一时刻最多一个槽位展开；
 * - 切换槽位时先更新 activeSlot 与目标状态，再通知另一槽位收起，
 *   防止旧槽位的 close 回调把 reservedRightWidth 覆盖回 0；
 * - 窗口缩放 / 最大化 / 还原时统一重新钳制并刷新 WebContentsView 右侧预留宽度。
 */

import { clampPanelWidth, DRAFT_MAX_WIDTH, DRAFT_MIN_WIDTH, DRAFT_PANEL_WIDTH } from "./draft-model.ts";

export type RightDockSlot = "draft" | "tasks";

export const TASKS_PANEL_DEFAULT_WIDTH = 380;
export const TASKS_PANEL_MIN_WIDTH = 300;
export const TASKS_PANEL_MAX_WIDTH = 560;
export const SPLIT_AUTO_COLLAPSE_WINDOW_WIDTH = 1_000;

export function maxTasksPanelWidth(windowWidth: number): number {
  if (!Number.isFinite(windowWidth) || windowWidth <= 0) return TASKS_PANEL_MAX_WIDTH;
  return Math.max(
    TASKS_PANEL_MIN_WIDTH,
    Math.min(TASKS_PANEL_MAX_WIDTH, Math.floor(windowWidth * 0.6)),
  );
}

export function clampTasksPanelWidth(px: number, windowWidth: number): number {
  const safe = Number.isFinite(px) ? Math.round(px) : TASKS_PANEL_DEFAULT_WIDTH;
  const maxAllowed = maxTasksPanelWidth(windowWidth);
  return Math.min(maxAllowed, Math.max(TASKS_PANEL_MIN_WIDTH, safe));
}

export function maxSlotWidth(slot: RightDockSlot, windowWidth: number): number {
  if (slot === "tasks") return maxTasksPanelWidth(windowWidth);
  if (!Number.isFinite(windowWidth) || windowWidth <= 0) return DRAFT_MAX_WIDTH;
  return Math.max(DRAFT_MIN_WIDTH, Math.min(DRAFT_MAX_WIDTH, Math.floor(windowWidth * 0.6)));
}

export function clampSlotWidth(slot: RightDockSlot, px: number, windowWidth: number): number {
  if (slot === "tasks") return clampTasksPanelWidth(px, windowWidth);
  return clampPanelWidth(px, windowWidth);
}

export interface RightDockCoordinatorOptions {
  getWindowWidth: () => number;
  setReservedRightWidth: (px: number) => void;
  initialDraftWidth?: number;
  initialTasksWidth?: number;
  /** 当槽位被协调器强制收起（互斥切换 / 窄窗分屏自动收起）时回调，调用方只更新自身布尔态而不应再调用 close() */
  onSlotClosed?: (slot: RightDockSlot) => void;
  onChange?: (active: RightDockSlot | null, reservedWidth: number) => void;
}

interface SlotState {
  open: boolean;
  width: number;
}

export class RightDockCoordinator {
  private readonly options: RightDockCoordinatorOptions;
  private readonly slots: Record<RightDockSlot, SlotState>;
  private activeSlot: RightDockSlot | null = null;
  private appliedWidth = -1;

  constructor(options: RightDockCoordinatorOptions) {
    this.options = options;
    const winW = this.safeWindowWidth();
    this.slots = {
      draft: {
        open: false,
        width: clampSlotWidth("draft", options.initialDraftWidth ?? DRAFT_PANEL_WIDTH, winW),
      },
      tasks: {
        open: false,
        width: clampSlotWidth("tasks", options.initialTasksWidth ?? TASKS_PANEL_DEFAULT_WIDTH, winW),
      },
    };
  }

  active(): RightDockSlot | null {
    return this.activeSlot;
  }

  isOpen(slot: RightDockSlot): boolean {
    return this.activeSlot === slot && this.slots[slot].open;
  }

  width(slot: RightDockSlot): number {
    return this.slots[slot].width;
  }

  maxWidth(slot: RightDockSlot, windowWidth?: number): number {
    return maxSlotWidth(slot, windowWidth ?? this.safeWindowWidth());
  }

  reservedWidth(): number {
    if (!this.activeSlot) return 0;
    return clampSlotWidth(this.activeSlot, this.slots[this.activeSlot].width, this.safeWindowWidth());
  }

  open(slot: RightDockSlot): void {
    const other: RightDockSlot = slot === "draft" ? "tasks" : "draft";
    const hadOther = this.slots[other].open || this.activeSlot === other;
    const alreadyOpen = this.activeSlot === slot && this.slots[slot].open;

    // 关键：先切换到目标槽位并置旧槽位 open=false，再触发 onSlotClosed(other)，
    // 防止旧槽位的关闭回调把 reservedRightWidth 重置为 0。
    this.slots[other].open = false;
    this.slots[slot].open = true;
    this.activeSlot = slot;

    if (hadOther) {
      this.options.onSlotClosed?.(other);
    }

    const reserved = this.applyWidth();
    if (!alreadyOpen || hadOther) {
      this.options.onChange?.(this.activeSlot, reserved);
    }
  }

  close(slot: RightDockSlot): void {
    const wasOpen = this.slots[slot].open || this.activeSlot === slot;
    if (!wasOpen) return;
    this.slots[slot].open = false;
    if (this.activeSlot === slot) {
      this.activeSlot = null;
    }
    const reserved = this.applyWidth();
    this.options.onChange?.(this.activeSlot, reserved);
  }

  setWidth(slot: RightDockSlot, px: number, windowWidth?: number): number {
    const clamped = clampSlotWidth(slot, px, windowWidth ?? this.safeWindowWidth());
    this.slots[slot].width = clamped;
    if (this.activeSlot === slot) {
      const reserved = this.applyWidth(windowWidth);
      this.options.onChange?.(this.activeSlot, reserved);
    }
    return clamped;
  }

  onWindowResize(windowWidth?: number): void {
    const winW = windowWidth ?? this.safeWindowWidth();
    this.slots.draft.width = clampSlotWidth("draft", this.slots.draft.width, winW);
    this.slots.tasks.width = clampSlotWidth("tasks", this.slots.tasks.width, winW);
    const reserved = this.applyWidth(winW);
    this.options.onChange?.(this.activeSlot, reserved);
  }

  /** 分屏看执行时若窗口内容宽度不足 1000px，自动收起任务抽屉让出横向空间 */
  collapseTasksIfNarrowForSplit(windowWidth?: number): boolean {
    if (this.activeSlot !== "tasks") return false;
    const winW = windowWidth ?? this.safeWindowWidth();
    if (winW >= SPLIT_AUTO_COLLAPSE_WINDOW_WIDTH) return false;
    this.slots.tasks.open = false;
    this.activeSlot = null;
    this.options.onSlotClosed?.("tasks");
    const reserved = this.applyWidth(winW);
    this.options.onChange?.(this.activeSlot, reserved);
    return true;
  }

  /** TabManager 重建后强制把当前预留宽度重新应用到新视图 */
  reapply(): void {
    this.appliedWidth = -1;
    this.applyWidth();
  }

  private safeWindowWidth(): number {
    const raw = this.options.getWindowWidth();
    return Number.isFinite(raw) && raw > 0 ? raw : 1_440;
  }

  private applyWidth(windowWidth?: number): number {
    const winW = windowWidth ?? this.safeWindowWidth();
    const width = this.activeSlot
      ? clampSlotWidth(this.activeSlot, this.slots[this.activeSlot].width, winW)
      : 0;
    if (width !== this.appliedWidth) {
      this.appliedWidth = width;
      this.options.setReservedRightWidth(width);
    }
    return width;
  }
}
