import { win32 } from "node:path";

export interface NotificationToastPayload {
  title: string;
  body: string;
  tag: string;
  silent: boolean;
}

export interface ParsedNotificationLaunch {
  id: string;
  path: string | null;
}

const LAUNCH_PREFIX = "piweb-desktop";
const MAX_LAUNCH_PATH_LENGTH = 512;

export function clampText(value: unknown, maxLength: number, fallback = ""): string {
  if (typeof value !== "string") return fallback;
  return value.length > maxLength ? value.slice(0, maxLength) : value;
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Windows tag 只保留安全字符，避免把上游 tag 直接当作 XML / launch 数据使用。 */
export function sanitizeNotificationTag(tag: unknown, fallback: string): string {
  const raw = typeof tag === "string" ? tag : "";
  const safe = raw.replace(/[^A-Za-z0-9]/g, "").slice(0, 64);
  return safe || fallback.replace(/[^A-Za-z0-9]/g, "").slice(0, 64) || "piwebnotification";
}

/** 仅接受站内相对路径（以单斜杠开头、无控制字符），防止异常 launch 参数诱导打开非预期地址。 */
export function sanitizeNotificationPath(path: unknown): string | null {
  if (typeof path !== "string" || !path) return null;
  if (!path.startsWith("/") || path.startsWith("//")) return null;
  if (path.length > MAX_LAUNCH_PATH_LENGTH || /[\r\n\0]/.test(path)) return null;
  return path;
}

export function buildNotificationToastXml(
  payload: NotificationToastPayload,
  notificationId: string,
  targetPath?: string | null,
): string {
  const title = clampText(payload.title, 256, "Pi Web Desktop") || "Pi Web Desktop";
  const body = clampText(payload.body, 1024);
  const safePath = sanitizeNotificationPath(targetPath);
  const launchBase = `${LAUNCH_PREFIX}&nid=${encodeURIComponent(notificationId)}`;
  const launch = safePath ? `${launchBase}&path=${encodeURIComponent(safePath)}` : launchBase;
  const audio = payload.silent ? "<audio silent=\"true\"/>" : "";
  const bodyNode = body ? `<text>${escapeXml(body)}</text>` : "";

  return (
    `<toast launch="${escapeXml(launch)}">` +
    "<visual>" +
    "<binding template=\"ToastGeneric\">" +
    `<text>${escapeXml(title)}</text>` +
    bodyNode +
    "</binding>" +
    "</visual>" +
    audio +
    "</toast>"
  );
}

/** 从 Windows 原始 launch 参数中解析桌面通知 ID 与可选目标路径；任何异常都返回 null。 */
export function parseNotificationLaunch(argumentsText: unknown): ParsedNotificationLaunch | null {
  if (typeof argumentsText !== "string" || !argumentsText) return null;
  try {
    const params = new URLSearchParams(argumentsText);
    const id = params.get("nid");
    if (!id || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) return null;
    const path = sanitizeNotificationPath(params.get("path"));
    return { id, path };
  } catch {
    return null;
  }
}

/** 从 Windows 原始 launch 参数中解析桌面通知 ID；任何异常都返回 null。 */
export function parseNotificationLaunchArguments(argumentsText: unknown): string | null {
  return parseNotificationLaunch(argumentsText)?.id ?? null;
}

export interface ToastActivatorCommandOptions {
  isPackaged: boolean;
  execPath: string;
  appPath: string;
  portableExeFile?: string | null;
}

/**
 * 计算写入 HKCU\Software\Classes\CLSID\<clsid>\LocalServer32 的命令行：
 * - 单文件绿色版（PORTABLE_EXECUTABLE_FILE）：指回外部绿色 exe 本身，避免指向退出即删的 %TEMP% 解压目录；
 * - 未打包开发态：带上 out\main\index.js，防止点击历史通知时弹出空白 Electron 默认界面；
 * - 常规打包态（安装版 / win-unpacked）：直接指向应用主 exe。
 */
export function resolveToastActivatorCommand(options: ToastActivatorCommandOptions): string {
  const portable = typeof options.portableExeFile === "string" ? options.portableExeFile.trim() : "";
  if (portable) return `"${portable}"`;
  if (!options.isPackaged) {
    return `"${options.execPath}" "${win32.join(options.appPath, "out", "main", "index.js")}"`;
  }
  return `"${options.execPath}"`;
}
