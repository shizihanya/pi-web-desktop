import { contextBridge, ipcRenderer } from "electron";
import type {
  AssistantTaskAbortInput,
  AssistantTaskAcceptInput,
  AssistantTaskActionResult,
  AssistantTaskDeleteInput,
  AssistantTaskOpenSessionInput,
  AssistantTaskPanelApi,
  AssistantTaskPanelSnapshot,
  DraftApi,
  DraftImageData,
  DraftSendResult,
  DraftSnapshot,
  DropPreview,
  ServerState,
  ShellApi,
  TabbarApi,
  TabsSnapshot,
} from "../shared/types";

// 注意：sandbox 模式下的 preload 不能 require 共享 chunk，
// 所以这里内联通道名，必须与 src/shared/types.ts 里的 IPC / TAB_IPC 保持一致。
const CH = {
  list: "tabs:list",
  open: "tabs:open",
  close: "tabs:close",
  activate: "tabs:activate",
  move: "tabs:move",
  setPinned: "tabs:set-pinned",
  showMenu: "tabs:menu",
  reloadCrashed: "tabs:reload-crashed",
  openSettings: "tabs:open-settings",
  changedEvent: "tabs:changed",
  setSplit: "tabs:set-split",
  splitWith: "tabs:split-with",
  focusGroup: "tabs:focus-group",
  closeGroup: "tabs:close-group",
  newTabInGroup: "tabs:new-tab-in-group",
  moveTabToGroup: "tabs:move-tab-to-group",
  splitTabToEdge: "tabs:split-tab-to-edge",
  beginTabDrag: "tabs:begin-tab-drag",
  endTabDrag: "tabs:end-tab-drag",
  beginSashDrag: "tabs:begin-sash-drag",
  setSashRatio: "tabs:set-sash-ratio",
  endSashDrag: "tabs:end-sash-drag",
  previewTabDrop: "tabs:preview-tab-drop",
  dropTab: "tabs:drop-tab",
  showSplitMenu: "tabs:split-menu",
  showGroupMenu: "tabs:group-menu",
  serverState: "shell:get-state",
  stateEvent: "shell:state",
} as const;

// 启动页现在是主窗口的第一屏，与页签栏共用这个 preload。
// 同样内联通道名（sandbox 模式不能 require 共享 chunk）。
const SHELL_CH = {
  getState: "shell:get-state",
  getLogs: "shell:get-logs",
  retry: "shell:retry",
  openLogFile: "shell:open-log",
  openDataFolder: "shell:open-data-folder",
  quit: "shell:quit",
  stateEvent: "shell:state",
  logEvent: "shell:log",
} as const;

const shellApi: ShellApi = {
  getState: () => ipcRenderer.invoke(SHELL_CH.getState) as Promise<ServerState>,
  getLogs: () => ipcRenderer.invoke(SHELL_CH.getLogs) as Promise<string[]>,
  retry: () => ipcRenderer.invoke(SHELL_CH.retry) as Promise<ServerState>,
  openLogFile: () => ipcRenderer.invoke(SHELL_CH.openLogFile) as Promise<void>,
  openDataFolder: () => ipcRenderer.invoke(SHELL_CH.openDataFolder) as Promise<void>,
  quit: () => ipcRenderer.invoke(SHELL_CH.quit) as Promise<void>,
  onState: (cb) => {
    const handler = (_event: unknown, state: ServerState) => cb(state);
    ipcRenderer.on(SHELL_CH.stateEvent, handler);
    return () => ipcRenderer.off(SHELL_CH.stateEvent, handler);
  },
  onLog: (cb) => {
    const handler = (_event: unknown, line: string) => cb(line);
    ipcRenderer.on(SHELL_CH.logEvent, handler);
    return () => ipcRenderer.off(SHELL_CH.logEvent, handler);
  },
};

const api: TabbarApi = {
  list: () => ipcRenderer.invoke(CH.list) as Promise<TabsSnapshot>,
  open: (path?: string) => ipcRenderer.invoke(CH.open, path) as Promise<void>,
  close: (id: string) => ipcRenderer.invoke(CH.close, id) as Promise<void>,
  activate: (id: string) => ipcRenderer.invoke(CH.activate, id) as Promise<void>,
  move: (id: string, index: number) => ipcRenderer.invoke(CH.move, id, index) as Promise<void>,
  setPinned: (id: string, pinned: boolean) =>
    ipcRenderer.invoke(CH.setPinned, id, pinned) as Promise<void>,
  showMenu: (id: string, x: number, y: number) =>
    ipcRenderer.invoke(CH.showMenu, id, x, y) as Promise<void>,
  reloadCrashed: (id: string) => ipcRenderer.invoke(CH.reloadCrashed, id) as Promise<boolean>,
  openSettings: () => ipcRenderer.invoke(CH.openSettings) as Promise<void>,
  setSplit: (preset) => ipcRenderer.invoke(CH.setSplit, preset) as Promise<void>,
  splitWith: (id, orientation) =>
    ipcRenderer.invoke(CH.splitWith, id, orientation) as Promise<void>,
  focusGroup: (index) => ipcRenderer.invoke(CH.focusGroup, index) as Promise<void>,
  closeGroup: (index) => ipcRenderer.invoke(CH.closeGroup, index) as Promise<void>,
  newTabInGroup: (index) => ipcRenderer.invoke(CH.newTabInGroup, index) as Promise<void>,
  moveTabToGroup: (id, groupIndex, insertIndex) =>
    ipcRenderer.invoke(CH.moveTabToGroup, id, groupIndex, insertIndex) as Promise<void>,
  splitTabToEdge: (id, side) =>
    ipcRenderer.invoke(CH.splitTabToEdge, id, side) as Promise<void>,
  beginTabDrag: () => ipcRenderer.invoke(CH.beginTabDrag) as Promise<void>,
  endTabDrag: () => ipcRenderer.invoke(CH.endTabDrag) as Promise<void>,
  beginSashDrag: (splitId: string) =>
    ipcRenderer.invoke(CH.beginSashDrag, splitId) as Promise<void>,
  setSashRatio: (splitId: string, x: number, y: number, stamp: number) =>
    ipcRenderer.invoke(CH.setSashRatio, splitId, x, y, stamp) as Promise<void>,
  endSashDrag: () => ipcRenderer.invoke(CH.endSashDrag) as Promise<void>,
  previewTabDrop: (id: string, targetPaneId: string, side, insertIndex?) =>
    ipcRenderer.invoke(CH.previewTabDrop, id, targetPaneId, side, insertIndex) as Promise<DropPreview>,
  dropTab: (id: string, targetPaneId: string, side, insertIndex?) =>
    ipcRenderer.invoke(CH.dropTab, id, targetPaneId, side, insertIndex) as Promise<void>,
  showSplitMenu: (x, y) => ipcRenderer.invoke(CH.showSplitMenu, x, y) as Promise<void>,
  showGroupMenu: (index, x, y) =>
    ipcRenderer.invoke(CH.showGroupMenu, index, x, y) as Promise<void>,
  onTabs: (cb) => {
    const handler = (_event: unknown, snapshot: TabsSnapshot) => cb(snapshot);
    ipcRenderer.on(CH.changedEvent, handler);
    return () => ipcRenderer.off(CH.changedEvent, handler);
  },
  getServerState: () => ipcRenderer.invoke(CH.serverState) as Promise<ServerState>,
  onServerState: (cb) => {
    const handler = (_event: unknown, state: ServerState) => cb(state);
    ipcRenderer.on(CH.stateEvent, handler);
    return () => ipcRenderer.off(CH.stateEvent, handler);
  },
};

// 独立输入工作区：同样内联通道名（sandbox 模式不能 require 共享 chunk），
// 必须与 src/shared/types.ts 的 DRAFT_IPC 保持一致。
const DRAFT_CH = {
  get: "drafts:get",
  setText: "drafts:set-text",
  open: "drafts:open",
  close: "drafts:close",
  toggle: "drafts:toggle",
  setWidth: "drafts:set-width",
  addImages: "drafts:add-images",
  removeImage: "drafts:remove-image",
  getImage: "drafts:get-image",
  openInNative: "drafts:open-in-native",
  send: "drafts:send",
  changedEvent: "drafts:changed",
} as const;

const draftApi: DraftApi = {
  get: () => ipcRenderer.invoke(DRAFT_CH.get) as Promise<DraftSnapshot>,
  setText: (text: string) => ipcRenderer.invoke(DRAFT_CH.setText, text) as Promise<void>,
  open: () => ipcRenderer.invoke(DRAFT_CH.open) as Promise<void>,
  close: () => ipcRenderer.invoke(DRAFT_CH.close) as Promise<void>,
  toggle: () => ipcRenderer.invoke(DRAFT_CH.toggle) as Promise<void>,
  setWidth: (px: number) => ipcRenderer.invoke(DRAFT_CH.setWidth, px) as Promise<void>,
  addImages: (images) => ipcRenderer.invoke(DRAFT_CH.addImages, images) as Promise<void>,
  removeImage: (id: string) => ipcRenderer.invoke(DRAFT_CH.removeImage, id) as Promise<void>,
  getImage: (id: string) => ipcRenderer.invoke(DRAFT_CH.getImage, id) as Promise<DraftImageData | null>,
  openInNative: () => ipcRenderer.invoke(DRAFT_CH.openInNative) as Promise<DraftSendResult>,
  send: () => ipcRenderer.invoke(DRAFT_CH.send) as Promise<DraftSendResult>,
  onChange: (cb) => {
    const handler = (_event: unknown, snapshot: DraftSnapshot) => cb(snapshot);
    ipcRenderer.on(DRAFT_CH.changedEvent, handler);
    return () => ipcRenderer.off(DRAFT_CH.changedEvent, handler);
  },
};

contextBridge.exposeInMainWorld("piWebTabs", api);
contextBridge.exposeInMainWorld("piWebShell", shellApi);
contextBridge.exposeInMainWorld("piWebDrafts", draftApi);

// 任务 & 收件箱抽屉：同样内联通道名（sandbox 模式不能 require 共享 chunk），
// 必须与 src/shared/types.ts 的 ASSISTANT_INBOX_IPC 保持一致。
const TASK_CH = {
  get: "assistant-tasks:get",
  open: "assistant-tasks:open",
  close: "assistant-tasks:close",
  toggle: "assistant-tasks:toggle",
  setWidth: "assistant-tasks:set-width",
  markRead: "assistant-tasks:mark-read",
  markAllRead: "assistant-tasks:mark-all-read",
  dismiss: "assistant-tasks:dismiss",
  restore: "assistant-tasks:restore",
  accept: "assistant-tasks:accept",
  abort: "assistant-tasks:abort",
  clearDone: "assistant-tasks:clear-done",
  deleteDone: "assistant-tasks:delete-done",
  runScheduleNow: "assistant-tasks:run-schedule-now",
  setScheduleEnabled: "assistant-tasks:set-schedule-enabled",
  openSession: "assistant-tasks:open-session",
  changedEvent: "assistant-tasks:changed",
} as const;

const assistantTaskApi: AssistantTaskPanelApi = {
  get: () => ipcRenderer.invoke(TASK_CH.get) as Promise<AssistantTaskPanelSnapshot>,
  open: () => ipcRenderer.invoke(TASK_CH.open) as Promise<void>,
  close: () => ipcRenderer.invoke(TASK_CH.close) as Promise<void>,
  toggle: () => ipcRenderer.invoke(TASK_CH.toggle) as Promise<void>,
  setWidth: (px: number) => ipcRenderer.invoke(TASK_CH.setWidth, px) as Promise<void>,
  markRead: (itemId: string) =>
    ipcRenderer.invoke(TASK_CH.markRead, itemId) as Promise<AssistantTaskActionResult>,
  markAllRead: () =>
    ipcRenderer.invoke(TASK_CH.markAllRead) as Promise<AssistantTaskActionResult>,
  dismiss: (itemId: string) =>
    ipcRenderer.invoke(TASK_CH.dismiss, itemId) as Promise<AssistantTaskActionResult>,
  restore: (itemId: string) =>
    ipcRenderer.invoke(TASK_CH.restore, itemId) as Promise<AssistantTaskActionResult>,
  accept: (input: AssistantTaskAcceptInput) =>
    ipcRenderer.invoke(TASK_CH.accept, input) as Promise<AssistantTaskActionResult>,
  abort: (input: AssistantTaskAbortInput) =>
    ipcRenderer.invoke(TASK_CH.abort, input) as Promise<AssistantTaskActionResult>,
  clearDone: () =>
    ipcRenderer.invoke(TASK_CH.clearDone) as Promise<AssistantTaskActionResult>,
  deleteDone: (input: AssistantTaskDeleteInput) =>
    ipcRenderer.invoke(TASK_CH.deleteDone, input) as Promise<AssistantTaskActionResult>,
  runScheduleNow: (scheduleId: string) =>
    ipcRenderer.invoke(TASK_CH.runScheduleNow, scheduleId) as Promise<AssistantTaskActionResult>,
  setScheduleEnabled: (scheduleId: string, enabled: boolean) =>
    ipcRenderer.invoke(
      TASK_CH.setScheduleEnabled,
      scheduleId,
      enabled,
    ) as Promise<AssistantTaskActionResult>,
  openSession: (input: AssistantTaskOpenSessionInput) =>
    ipcRenderer.invoke(TASK_CH.openSession, input) as Promise<AssistantTaskActionResult>,
  onChange: (cb) => {
    const handler = (_event: unknown, snapshot: AssistantTaskPanelSnapshot) => cb(snapshot);
    ipcRenderer.on(TASK_CH.changedEvent, handler);
    return () => ipcRenderer.off(TASK_CH.changedEvent, handler);
  },
};

contextBridge.exposeInMainWorld("piWebAssistantTasks", assistantTaskApi);
