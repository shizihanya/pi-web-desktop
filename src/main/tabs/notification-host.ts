import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { app, ipcMain, Notification, type WebContents } from "electron";
import { NOTIFICATION_IPC, type NotificationToastPayload } from "../../shared/types";
import { createNotificationLifecycle } from "./notification-lifecycle";
import { resolveToastActivatorCommand } from "./notification-toast";

export { resolveToastActivatorCommand } from "./notification-toast";

export interface NotificationHostDeps {
  isNotificationSender(wc: object): boolean;
  findTabIdBySender(sender: WebContents): string | null;
  findTabPathBySender(sender: WebContents): string | null;
  isTabAlive(tabId: string): boolean;
  showWindow(): void;
  activateTab(tabId: string): void;
  activatePath(path: string): void;
  isNotificationsEnabled?: () => boolean;
  shouldSuppressNotification?: (ctx: {
    payload: NotificationToastPayload;
    tabId: string | null;
    tabPath: string | null;
    sessionId: string | null;
  }) => boolean;
  toastActivatorClsid?: string;
  log?(message: string): void;
}

export interface NotificationHostHandle {
  emitSystemNotification(payload: NotificationToastPayload, targetPath?: string | null): string | null;
  clearTab(tabId: string): void;
  dispose(): void;
}

function syncToastActivatorLocalServer(
  clsid: string,
  command: string,
  log?: (message: string) => void,
): void {
  if (process.platform !== "win32" || !clsid || !command) return;
  const key = `HKCU\\Software\\Classes\\CLSID\\${clsid}\\LocalServer32`;
  execFile(
    "reg.exe",
    ["add", key, "/ve", "/t", "REG_SZ", "/d", command, "/f"],
    { windowsHide: true },
    (error) => {
      if (error) {
        log?.(`[notify] 同步 ToastActivator LocalServer32 失败: ${error.message}`);
      } else if (process.env.PI_WEB_DESKTOP_DEBUG_NOTIFY) {
        log?.(`[notify] 已同步 LocalServer32: ${command}`);
      }
    },
  );
}

/** Windows 下由主进程创建唯一 Toast，并通过 launch 参数接收历史通知激活。 */
export function installNotificationHost(deps: NotificationHostDeps): NotificationHostHandle | null {
  if (process.platform !== "win32") return null;

  const activatorCommand = resolveToastActivatorCommand({
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    appPath: app.getAppPath(),
    portableExeFile: process.env.PORTABLE_EXECUTABLE_FILE,
  });
  let syncedAfterShow = false;
  const ensureActivatorSynced = (): void => {
    if (!deps.toastActivatorClsid) return;
    syncToastActivatorLocalServer(deps.toastActivatorClsid, activatorCommand, deps.log);
  };

  const lifecycle = createNotificationLifecycle<Notification>({
    createId: () => randomUUID(),
    createNotification: (options) => {
      const notification = new Notification(options);
      const originalShow = notification.show.bind(notification);
      notification.show = () => {
        originalShow();
        if (!syncedAfterShow) {
          syncedAfterShow = true;
          ensureActivatorSynced();
        }
      };
      return notification;
    },
    isSenderValid: (sender) => deps.isNotificationSender(sender),
    findTabIdBySender: (sender) => deps.findTabIdBySender(sender as WebContents),
    findTabPathBySender: (sender) => deps.findTabPathBySender(sender as WebContents),
    isTabAlive: (tabId) => deps.isTabAlive(tabId),
    showWindow: () => deps.showWindow(),
    activateTab: (tabId) => deps.activateTab(tabId),
    activatePath: (path) => deps.activatePath(path),
    sendActivated: (sender, id) => {
      const webContents = sender as WebContents;
      if (!webContents.isDestroyed()) {
        webContents.send(NOTIFICATION_IPC.activatedEvent, { id });
      }
    },
    isGlobalMuted: () => deps.isNotificationsEnabled?.() === false,
    shouldSuppress: (payload, ctx) =>
      deps.shouldSuppressNotification?.({
        payload,
        tabId: ctx.tabId,
        tabPath: ctx.tabPath,
        sessionId: ctx.sessionId,
      }) === true,
    log: deps.log,
  });

  // sendSync 的回复值只能赋值一次：Electron 在 event.returnValue 首次赋值时就发出同步回复，
  // 先置 null 再覆写会让渲染层拿到 null，误判桥失败而回落 Chromium 通知（每次完成弹两条 toast）。
  let onCreate: (event: Electron.IpcMainEvent, rawPayload: unknown) => void;
  ipcMain.on(NOTIFICATION_IPC.create, (onCreate = (event, rawPayload: unknown): void => {
    const reply =
      event.sender.isDestroyed() ? null : lifecycle.create(event.sender, rawPayload);
    event.returnValue = reply;
  }));

  let onClose: (event: Electron.IpcMainEvent, id: unknown) => void;
  ipcMain.on(NOTIFICATION_IPC.close, (onClose = (event, id: unknown): void => {
    if (event.sender.isDestroyed()) return;
    lifecycle.close(event.sender, id);
  }));

  try {
    Notification.handleActivation((details) => lifecycle.handleActivation(details.arguments));
    ensureActivatorSynced();
    deps.log?.("[notify] handleActivation 已注册");
  } catch (error) {
    deps.log?.(`[notify] handleActivation 注册失败: ${String(error)}`);
  }

  return {
    emitSystemNotification: (payload, targetPath) =>
      lifecycle.emitSystemNotification(payload, targetPath ?? null),
    clearTab: (tabId) => lifecycle.clearTab(tabId),
    dispose: () => {
      ipcMain.off(NOTIFICATION_IPC.create, onCreate);
      ipcMain.off(NOTIFICATION_IPC.close, onClose);
      lifecycle.clearAll();
    },
  };
}
