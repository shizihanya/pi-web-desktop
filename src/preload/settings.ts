import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type {
  AssistantModelsCatalog,
  AssistantScheduleActionResult,
  AssistantScheduleListItem,
  AssistantSchedulePreviewInput,
  AssistantSchedulePreviewResult,
  AssistantScheduleUpsertInput,
  LanAddress,
  PiUpdateProgress,
  PiUpdateResult,
  PiWebUpdateProgress,
  PiWebUpdateResult,
  SaveResult,
  SettingsApi,
  SettingsPatch,
  SettingsView,
} from "../shared/types";

// sandbox preload 不能 require 共享 chunk，通道名内联（与 src/shared/types.ts 一致）
const CH = {
  load: "settings:load",
  save: "settings:save",
  saveAndRestart: "settings:save-restart",
  generatePassword: "settings:generate-password",
  refreshLan: "settings:lan",
  copy: "settings:copy",
  close: "settings:close",
  updatePiWeb: "settings:piweb-update",
  piWebUpdateEvent: "settings:piweb-update-event",
  updatePi: "settings:pi-update",
  piUpdateEvent: "settings:pi-update-event",
  listAssistantModels: "settings:assistant-models",
  retryAssistantTrust: "settings:assistant-retry-trust",
  listAssistantSchedules: "settings:assistant-schedules-list",
  upsertAssistantSchedule: "settings:assistant-schedules-upsert",
  deleteAssistantSchedule: "settings:assistant-schedules-delete",
  runAssistantScheduleNow: "settings:assistant-schedules-run-now",
  previewAssistantSchedule: "settings:assistant-schedules-preview",
} as const;

const api: SettingsApi = {
  load: () => ipcRenderer.invoke(CH.load) as Promise<SettingsView>,
  save: (patch: SettingsPatch) => ipcRenderer.invoke(CH.save, patch) as Promise<SaveResult>,
  saveAndRestart: (patch: SettingsPatch) =>
    ipcRenderer.invoke(CH.saveAndRestart, patch) as Promise<SaveResult>,
  generatePassword: () => ipcRenderer.invoke(CH.generatePassword) as Promise<string>,
  refreshLan: () => ipcRenderer.invoke(CH.refreshLan) as Promise<LanAddress[]>,
  copy: (text: string) => ipcRenderer.invoke(CH.copy, text) as Promise<void>,
  close: () => ipcRenderer.invoke(CH.close) as Promise<void>,
  updatePiWeb: () => ipcRenderer.invoke(CH.updatePiWeb) as Promise<PiWebUpdateResult>,
  onPiWebUpdate: (cb: (progress: PiWebUpdateProgress) => void) => {
    const listener = (_event: IpcRendererEvent, progress: PiWebUpdateProgress): void => cb(progress);
    ipcRenderer.on(CH.piWebUpdateEvent, listener);
    return () => ipcRenderer.removeListener(CH.piWebUpdateEvent, listener);
  },
  updatePi: () => ipcRenderer.invoke(CH.updatePi) as Promise<PiUpdateResult>,
  onPiUpdate: (cb: (progress: PiUpdateProgress) => void) => {
    const listener = (_event: IpcRendererEvent, progress: PiUpdateProgress): void => cb(progress);
    ipcRenderer.on(CH.piUpdateEvent, listener);
    return () => ipcRenderer.removeListener(CH.piUpdateEvent, listener);
  },
  listAssistantModels: () =>
    ipcRenderer.invoke(CH.listAssistantModels) as Promise<AssistantModelsCatalog>,
  retryAssistantTrust: () =>
    ipcRenderer.invoke(CH.retryAssistantTrust) as Promise<SettingsView>,
  listAssistantSchedules: () =>
    ipcRenderer.invoke(CH.listAssistantSchedules) as Promise<AssistantScheduleListItem[]>,
  upsertAssistantSchedule: (input: AssistantScheduleUpsertInput) =>
    ipcRenderer.invoke(CH.upsertAssistantSchedule, input) as Promise<AssistantScheduleActionResult>,
  deleteAssistantSchedule: (id: string) =>
    ipcRenderer.invoke(CH.deleteAssistantSchedule, id) as Promise<AssistantScheduleActionResult>,
  runAssistantScheduleNow: (id: string) =>
    ipcRenderer.invoke(CH.runAssistantScheduleNow, id) as Promise<AssistantScheduleActionResult>,
  previewAssistantSchedule: (input: AssistantSchedulePreviewInput) =>
    ipcRenderer.invoke(CH.previewAssistantSchedule, input) as Promise<AssistantSchedulePreviewResult>,
};

contextBridge.exposeInMainWorld("piWebSettings", api);
