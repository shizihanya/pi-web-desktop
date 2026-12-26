import type {
  AssistantModelOption,
  AssistantModelOverride,
  AssistantPermissionMode,
  LanAddress,
  PiUpdateProgress,
  PiWebUpdateProgress,
  SettingsView,
  WorkerNotifyMode,
} from "../../shared/types";

if (new URLSearchParams(location.search).get("titlebar") === "overlay") {
  document.documentElement.dataset.titlebar = "overlay";
}

const el = <T extends HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing #${id}`);
  return node as T;
};

const closeBehavior = el<HTMLSelectElement>("close-behavior");
const alwaysOnTop = el<HTMLInputElement>("always-on-top");
const launchAtLogin = el<HTMLInputElement>("launch-at-login");
const loginRow = el<HTMLLabelElement>("login-row");
const restoreTabs = el<HTMLInputElement>("restore-tabs");
const notificationsEnabled = el<HTMLInputElement>("notifications-enabled");
const assistantStatusBox = el<HTMLDivElement>("assistant-status-box");
const assistantStatusText = el<HTMLSpanElement>("assistant-status-text");
const assistantRetryTrust = el<HTMLButtonElement>("assistant-retry-trust");
const assistantEnabledRow = el<HTMLLabelElement>("assistant-enabled-row");
const assistantEnabled = el<HTMLInputElement>("assistant-enabled");
const assistantDisplayName = el<HTMLInputElement>("assistant-display-name");
const assistantModelMode = el<HTMLSelectElement>("assistant-model-mode");
const assistantRefreshModels = el<HTMLButtonElement>("assistant-refresh-models");
const assistantModelCustomRow = el<HTMLDivElement>("assistant-model-custom-row");
const assistantModelSelect = el<HTMLSelectElement>("assistant-model-select");
const assistantThinkingLevel = el<HTMLSelectElement>("assistant-thinking-level");
const assistantModelsNote = el<HTMLElement>("assistant-models-note");
const assistantPermissionMode = el<HTMLSelectElement>("assistant-permission-mode");
const assistantWorkerNotify = el<HTMLSelectElement>("assistant-worker-notify");
const assistantMaxAutoTurns = el<HTMLInputElement>("assistant-max-auto-turns");
const assistantHideNormal = el<HTMLInputElement>("assistant-hide-normal");
const assistantBuiltinMemory = el<HTMLInputElement>("assistant-builtin-memory");
const port = el<HTMLInputElement>("port");
const portNote = el<HTMLElement>("port-note");
const piwebInfo = el<HTMLElement>("piweb-info");
const serverInfo = el<HTMLElement>("server-info");
const remoteEnabled = el<HTMLInputElement>("remote-enabled");
const remoteBox = el<HTMLDivElement>("remote-box");
const password = el<HTMLInputElement>("password");
const passwordState = el<HTMLSpanElement>("password-state");
const lanList = el<HTMLUListElement>("lan-list");
const firewallCmd = el<HTMLElement>("firewall-cmd");
const status = el<HTMLSpanElement>("status");
const dataDirLabel = el<HTMLSpanElement>("data-dir");
const checkUpdate = el<HTMLButtonElement>("check-piweb-update");
const updateLog = el<HTMLPreElement>("piweb-update-log");
const checkPiUpdate = el<HTMLButtonElement>("check-pi-update");
const piUpdateLog = el<HTMLPreElement>("pi-update-log");
const saveButton = el<HTMLButtonElement>("save");
const saveRestartButton = el<HTMLButtonElement>("save-restart");
const togglePasswordButton = el<HTMLButtonElement>("toggle-password");

const contentScroll = el<HTMLElement>("content-scroll");
const navItems = Array.from(document.querySelectorAll<HTMLButtonElement>(".nav-item"));
const sections = Array.from(document.querySelectorAll<HTMLElement>(".settings-section"));
const sectionScroll = new Map<string, number>();

let view: SettingsView | null = null;
let activeSectionId = "section-window";
let passwordTouched = false;
let updateRunning = false;
let piUpdateRunning = false;
let lastExplicitStatus = false;
let assistantModels: AssistantModelOption[] = [];
let assistantModelsLoaded = false;
let assistantModelsError: string | null = null;
let assistantSavedModel: AssistantModelOverride | null = null;

const PHASE_LABEL: Record<SettingsView["server"]["phase"], string> = {
  idle: "未启动",
  resolving: "定位安装",
  starting: "启动中",
  ready: "运行中",
  failed: "启动失败",
};

const UPDATE_TAG: Record<PiWebUpdateProgress["phase"], string> = {
  checking: "检查",
  stopping: "停服",
  installing: "安装",
  restarting: "重启",
  "up-to-date": "完成",
  done: "完成",
  failed: "失败",
};

const PI_UPDATE_TAG: Record<PiUpdateProgress["phase"], string> = {
  checking: "检查",
  updating: "更新",
  "up-to-date": "完成",
  done: "完成",
  failed: "失败",
};

/** 只切换可见性，不改任何表单值，避免未保存的修改在分类切换时丢失。 */
function activateSection(id: string): void {
  const section = sections.find((item) => item.id === id);
  if (!section) return;

  sectionScroll.set(activeSectionId, contentScroll.scrollTop);
  activeSectionId = id;

  for (const item of navItems) {
    const active = item.dataset.target === id;
    item.classList.toggle("is-active", active);
    if (active) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
  }

  for (const item of sections) item.hidden = item.id !== id;
  contentScroll.scrollTop = sectionScroll.get(id) ?? 0;

  if (id === "section-assistant" && (!assistantModelsLoaded || assistantModelsError)) {
    void refreshAssistantModels();
  }
}

function modelKey(provider: string, modelId: string): string {
  return `${provider}\0${modelId}`;
}

function readSelectedModel(): AssistantModelOverride | null {
  if (assistantModelMode.value !== "custom") return null;
  const raw = assistantModelSelect.value;
  if (!raw) return null;
  const sep = raw.indexOf("\0");
  if (sep <= 0) return null;
  const provider = raw.slice(0, sep);
  const modelId = raw.slice(sep + 1);
  if (!provider || !modelId) return null;
  const thinkingLevel = assistantThinkingLevel.value.trim() || undefined;
  return thinkingLevel ? { provider, modelId, thinkingLevel } : { provider, modelId };
}

function sameModel(a: AssistantModelOverride | null, b: AssistantModelOverride | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.provider === b.provider &&
    a.modelId === b.modelId &&
    (a.thinkingLevel ?? "") === (b.thinkingLevel ?? "")
  );
}

function renderThinkingOptions(preferred?: string): void {
  const raw = assistantModelSelect.value;
  const sep = raw.indexOf("\0");
  const matched =
    sep > 0
      ? assistantModels.find(
          (item) => item.provider === raw.slice(0, sep) && item.modelId === raw.slice(sep + 1),
        )
      : undefined;
  const levels = matched?.thinkingLevels ?? [];
  assistantThinkingLevel.replaceChildren();

  const autoOpt = document.createElement("option");
  autoOpt.value = "";
  autoOpt.textContent = "默认思考强度";
  assistantThinkingLevel.append(autoOpt);

  const seen = new Set<string>([""]);
  for (const level of levels) {
    if (seen.has(level)) continue;
    seen.add(level);
    const opt = document.createElement("option");
    opt.value = level;
    opt.textContent = level;
    assistantThinkingLevel.append(opt);
  }

  if (preferred && !seen.has(preferred)) {
    const fallback = document.createElement("option");
    fallback.value = preferred;
    fallback.textContent = `${preferred}（已保存）`;
    assistantThinkingLevel.append(fallback);
  }

  assistantThinkingLevel.value = preferred ?? "";
}

function renderAssistantModelOptions(targetModel: AssistantModelOverride | null): void {
  assistantModelSelect.replaceChildren();
  const seen = new Set<string>();
  for (const item of assistantModels) {
    const key = modelKey(item.provider, item.modelId);
    if (seen.has(key)) continue;
    seen.add(key);
    const opt = document.createElement("option");
    opt.value = key;
    opt.textContent = `${item.providerName} · ${item.name}`;
    assistantModelSelect.append(opt);
  }

  // 离线或已移除模型时保留当前保存值，避免打开设置页误清空配置
  if (targetModel) {
    const savedKey = modelKey(targetModel.provider, targetModel.modelId);
    if (!seen.has(savedKey)) {
      const opt = document.createElement("option");
      opt.value = savedKey;
      opt.textContent = `${targetModel.provider} · ${targetModel.modelId}（已保存）`;
      assistantModelSelect.append(opt);
    }
    assistantModelSelect.value = savedKey;
  } else if (assistantModelSelect.options.length > 0 && !assistantModelSelect.value) {
    assistantModelSelect.selectedIndex = 0;
  }

  if (assistantModelsError) {
    assistantModelsNote.textContent = `模型列表暂不可用：${assistantModelsError}`;
  } else if (assistantModels.length > 0) {
    assistantModelsNote.textContent = `已加载 ${assistantModels.length} 个可用模型。`;
  } else {
    assistantModelsNote.textContent = assistantModelsLoaded ? "未发现可用模型。" : "点击「刷新」加载可用模型。";
  }

  renderThinkingOptions(targetModel?.thinkingLevel);
}

async function refreshAssistantModels(): Promise<void> {
  assistantRefreshModels.disabled = true;
  assistantModelsNote.textContent = "正在加载可用模型…";
  const currentChoice = readSelectedModel() ?? assistantSavedModel;
  try {
    const catalog = await window.piWebSettings.listAssistantModels();
    assistantModels = catalog.models;
    assistantModelsError = catalog.error ?? null;
    assistantModelsLoaded = true;
  } catch (error) {
    assistantModels = [];
    assistantModelsError = String(error);
    assistantModelsLoaded = true;
  } finally {
    assistantRefreshModels.disabled = false;
    renderAssistantModelOptions(currentChoice);
  }
}

function renderAssistantStatus(next: SettingsView): void {
  const st = next.assistantStatus;
  if (st.disabledByEnv) {
    assistantStatusBox.hidden = false;
    assistantStatusBox.className = "assistant-status is-warn";
    assistantStatusText.textContent = st.reason ?? "已由环境变量 PI_WEB_DESKTOP_DISABLE_ASSISTANT=1 禁用";
    assistantRetryTrust.hidden = true;
    return;
  }
  if (st.degraded) {
    assistantStatusBox.hidden = false;
    assistantStatusBox.className = "assistant-status is-err";
    assistantStatusText.textContent = st.reason ?? "助手处于降级状态，不影响普通聊天。";
    assistantRetryTrust.hidden = false;
    return;
  }
  if (next.assistant.enabled && st.ready && !st.workspaceTrusted) {
    assistantStatusBox.hidden = false;
    assistantStatusBox.className = "assistant-status is-warn";
    assistantStatusText.textContent = "助手专属工作区尚未完成信任授权。";
    assistantRetryTrust.hidden = false;
    return;
  }
  assistantStatusBox.hidden = true;
  assistantRetryTrust.hidden = true;
}

function setStatus(text: string, kind: "ok" | "err" | "" = "", explicit = true): void {
  lastExplicitStatus = explicit && Boolean(text);
  status.textContent = text;
  status.className = `status ${kind}`.trim();
}

function syncDirtyState(): void {
  if (!view) return;
  const restartChanged =
    Number(port.value) !== view.port ||
    remoteEnabled.checked !== view.remoteAccessEnabled ||
    (passwordTouched && password.value.trim().length > 0);
  const selectedModel = readSelectedModel();
  const parsedTurns = Math.trunc(Number(assistantMaxAutoTurns.value));
  const clampedTurns = Number.isFinite(parsedTurns)
    ? Math.min(20, Math.max(1, parsedTurns))
    : view.assistant.maxAutoTurns;
  const dirty =
    restartChanged ||
    (closeBehavior.value === "quit" ? "quit" : "tray") !== view.closeBehavior ||
    alwaysOnTop.checked !== view.alwaysOnTop ||
    launchAtLogin.checked !== view.launchAtLogin ||
    restoreTabs.checked !== view.restoreTabs ||
    notificationsEnabled.checked !== view.notificationsEnabled ||
    assistantEnabled.checked !== view.assistant.enabled ||
    (assistantDisplayName.value.trim() || "助手") !== view.assistant.displayName ||
    !sameModel(selectedModel, view.assistant.model) ||
    assistantPermissionMode.value !== view.assistant.permissionMode ||
    assistantWorkerNotify.value !== view.assistant.workerNotifyMode ||
    clampedTurns !== view.assistant.maxAutoTurns ||
    assistantHideNormal.checked !== view.assistant.hideAssistantInNormalTabs ||
    assistantBuiltinMemory.checked !== view.assistant.builtinMemoryEnabled;

  saveButton.classList.toggle("primary", !restartChanged);
  saveRestartButton.classList.toggle("primary", restartChanged);

  if (!updateRunning && !piUpdateRunning && !lastExplicitStatus) {
    status.textContent = dirty ? (restartChanged ? "有未保存的更改（需重启服务生效）" : "有未保存的更改") : "";
    status.className = "status";
  }
}

function renderLan(addresses: LanAddress[], serverPort: number): void {
  lanList.replaceChildren();
  if (addresses.length === 0) {
    const li = document.createElement("li");
    const span = document.createElement("span");
    span.className = "empty";
    span.textContent = "没有找到可用的局域网地址（检查是否连上 Wi-Fi / 有线网络）";
    li.append(span);
    lanList.append(li);
    return;
  }
  for (const item of addresses) {
    const li = document.createElement("li");
    const iface = document.createElement("span");
    iface.className = "iface";
    iface.textContent = item.name;
    const url = document.createElement("span");
    url.textContent = item.url;
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "copy";
    copy.textContent = "复制";
    copy.addEventListener("click", () => {
      void window.piWebSettings.copy(item.url);
      setStatus(`已复制 ${item.url}`, "ok");
    });
    li.append(iface, url, copy);
    lanList.append(li);
  }
  firewallCmd.textContent = `netsh advfirewall firewall add rule name="Pi Web Desktop" dir=in action=allow protocol=TCP localport=${serverPort}`;
}

function render(next: SettingsView): void {
  view = next;

  closeBehavior.value = next.closeBehavior;
  alwaysOnTop.checked = next.alwaysOnTop;
  launchAtLogin.checked = next.launchAtLogin;
  restoreTabs.checked = next.restoreTabs;
  notificationsEnabled.checked = next.notificationsEnabled;
  assistantSavedModel = next.assistant.model ? { ...next.assistant.model } : null;
  assistantEnabled.checked = next.assistant.enabled;
  assistantEnabled.disabled = next.assistantStatus.disabledByEnv;
  assistantEnabledRow.classList.toggle("disabled", next.assistantStatus.disabledByEnv);
  assistantDisplayName.value = next.assistant.displayName;
  assistantModelMode.value = next.assistant.model ? "custom" : "default";
  assistantModelCustomRow.hidden = !next.assistant.model;
  renderAssistantModelOptions(assistantSavedModel);
  assistantPermissionMode.value = next.assistant.permissionMode;
  assistantWorkerNotify.value = next.assistant.workerNotifyMode;
  assistantMaxAutoTurns.value = String(next.assistant.maxAutoTurns);
  assistantHideNormal.checked = next.assistant.hideAssistantInNormalTabs;
  assistantBuiltinMemory.checked = next.assistant.builtinMemoryEnabled;
  renderAssistantStatus(next);
  port.value = String(next.port);
  portNote.textContent = `端口被占用时会自动尝试 ${next.portFallbackRange[0]}–${next.portFallbackRange[1]}。`;

  if (next.portable) {
    loginRow.classList.add("disabled");
    launchAtLogin.disabled = true;
    loginRow.title = "绿色版路径可能变化，不支持开机自启";
  } else {
    loginRow.classList.remove("disabled");
    launchAtLogin.disabled = false;
    loginRow.removeAttribute("title");
  }

  const resolved = next.resolved;
  piwebInfo.textContent = resolved
    ? `v${resolved.version} · node ${resolved.nodeVersion}\n${resolved.scriptPath}`
    : "未找到（请先 npm i -g @agegr/pi-web）";
  piwebInfo.style.whiteSpace = "pre-wrap";

  const server = next.server;
  serverInfo.textContent = server.phase === "ready"
    ? `${PHASE_LABEL[server.phase]} · ${server.url}${server.managed ? "" : "（复用外部实例）"}`
    : `${PHASE_LABEL[server.phase]}${server.message ? ` · ${server.message}` : ""}`;

  remoteEnabled.checked = next.remoteAccessEnabled;
  remoteBox.hidden = !next.remoteAccessEnabled;
  passwordState.textContent = next.hasPassword ? "已保存密码（留空表示不修改）" : "尚未设置密码";
  password.placeholder = next.hasPassword ? "留空表示不修改" : "至少 8 位";

  renderLan(next.lanAddresses, next.port);
  dataDirLabel.textContent = next.dataDir;
  dataDirLabel.title = `点击复制路径：${next.dataDir}`;
  syncDirtyState();
}

function collect(): Parameters<typeof window.piWebSettings.save>[0] {
  const passwordValue = password.value.trim();
  const displayName = assistantDisplayName.value.trim() || "助手";
  const maxTurnsRaw = Math.trunc(Number(assistantMaxAutoTurns.value));
  const maxAutoTurns = Number.isFinite(maxTurnsRaw)
    ? Math.min(20, Math.max(1, maxTurnsRaw))
    : 5;
  const permissionMode: AssistantPermissionMode =
    assistantPermissionMode.value === "auto" || assistantPermissionMode.value === "ask"
      ? assistantPermissionMode.value
      : "smart";
  const workerNotifyMode: WorkerNotifyMode =
    assistantWorkerNotify.value === "all-turns" || assistantWorkerNotify.value === "silent"
      ? assistantWorkerNotify.value
      : "alerts-only";
  return {
    port: Number(port.value),
    closeBehavior: closeBehavior.value === "quit" ? "quit" : "tray",
    alwaysOnTop: alwaysOnTop.checked,
    launchAtLogin: launchAtLogin.checked,
    restoreTabs: restoreTabs.checked,
    notificationsEnabled: notificationsEnabled.checked,
    assistant: {
      enabled: assistantEnabled.checked,
      displayName,
      model: readSelectedModel(),
      permissionMode,
      workerNotifyMode,
      maxAutoTurns,
      hideAssistantInNormalTabs: assistantHideNormal.checked,
      builtinMemoryEnabled: assistantBuiltinMemory.checked,
    },
    remoteAccess: {
      enabled: remoteEnabled.checked,
      // 没动过密码输入框就不传，避免把已保存的密码清掉
      ...(passwordTouched && passwordValue.length > 0 ? { password: passwordValue } : {}),
      ...(passwordTouched && passwordValue.length === 0 && !view?.hasPassword ? { password: null } : {}),
    },
  };
}

/** 一键：检查 → 停服 → npm 全局更新 → 重启服务 */
async function runPiWebUpdate(): Promise<void> {
  if (updateRunning || piUpdateRunning) return;
  updateRunning = true;
  const buttons = [
    checkUpdate,
    checkPiUpdate,
    saveButton,
    saveRestartButton,
  ];
  for (const button of buttons) button.disabled = true;
  updateLog.hidden = false;
  updateLog.textContent = "";
  setStatus("正在检查 pi-web 更新…");

  const append = (line: string): void => {
    updateLog.textContent += `${line}\n`;
    updateLog.scrollTop = updateLog.scrollHeight;
  };

  const off = window.piWebSettings.onPiWebUpdate((progress) => {
    if (progress.log) {
      append(progress.log);
      return;
    }
    append(`[${UPDATE_TAG[progress.phase]}] ${progress.message}`);
    const kind = progress.phase === "failed" ? "err"
      : progress.phase === "done" || progress.phase === "up-to-date" ? "ok"
      : "";
    setStatus(progress.message, kind);
  });

  try {
    const result = await window.piWebSettings.updatePiWeb();
    render(result.view);
    setStatus(result.message, result.ok ? "ok" : "err");
    if (!result.ok) append(`[失败] ${result.message}`);
  } catch (error) {
    const message = `更新失败：${String(error)}`;
    setStatus(message, "err");
    append(message);
  } finally {
    off();
    updateRunning = false;
    for (const button of buttons) button.disabled = false;
  }
}

/** pi 自带「检查 + 按需更新」：直接走 pi update --all。 */
async function runPiUpdate(): Promise<void> {
  if (updateRunning || piUpdateRunning) return;
  piUpdateRunning = true;
  const buttons = [
    checkUpdate,
    checkPiUpdate,
    saveButton,
    saveRestartButton,
  ];
  for (const button of buttons) button.disabled = true;
  piUpdateLog.hidden = false;
  piUpdateLog.textContent = "";
  setStatus("正在检查 pi / 扩展更新…");

  const append = (line: string): void => {
    piUpdateLog.textContent += `${line}\n`;
    piUpdateLog.scrollTop = piUpdateLog.scrollHeight;
  };

  const off = window.piWebSettings.onPiUpdate((progress) => {
    if (progress.log) {
      append(progress.log);
      return;
    }
    append(`[${PI_UPDATE_TAG[progress.phase]}] ${progress.message}`);
    const kind = progress.phase === "failed" ? "err"
      : progress.phase === "done" || progress.phase === "up-to-date" ? "ok"
      : "";
    setStatus(progress.message, kind);
  });

  try {
    const result = await window.piWebSettings.updatePi();
    render(result.view);
    setStatus(result.message, result.ok ? "ok" : "err");
    if (!result.ok) append(`[失败] ${result.message}`);
  } catch (error) {
    const message = `pi 更新失败：${String(error)}`;
    setStatus(message, "err");
    append(message);
  } finally {
    off();
    piUpdateRunning = false;
    for (const button of buttons) button.disabled = false;
  }
}

async function save(withRestart: boolean): Promise<void> {
  if (updateRunning || piUpdateRunning) return;
  const buttons = [
    checkUpdate,
    checkPiUpdate,
    saveButton,
    saveRestartButton,
  ];
  for (const button of buttons) button.disabled = true;
  setStatus(withRestart ? "正在保存并重启服务…" : "正在保存…");

  try {
    const result = withRestart
      ? await window.piWebSettings.saveAndRestart(collect())
      : await window.piWebSettings.save(collect());

    render(result.view);
    if (!result.ok) {
      setStatus(result.message ?? "保存失败", "err");
      return;
    }
    password.value = "";
    passwordTouched = false;
    setStatus(
      result.needsRestart
        ? withRestart
          ? "已保存并重启服务。"
          : "已保存。端口 / 远程访问的改动需要重启服务后生效。"
        : "已保存。",
      "ok",
    );
  } catch (error) {
    setStatus(`保存失败：${String(error)}`, "err");
  } finally {
    for (const button of buttons) button.disabled = false;
  }
}

async function main(): Promise<void> {
  render(await window.piWebSettings.load());

  for (const item of navItems) {
    item.addEventListener("click", () => activateSection(item.dataset.target ?? "section-window"));
  }
  activateSection("section-window");

  remoteEnabled.addEventListener("change", () => {
    remoteBox.hidden = !remoteEnabled.checked;
    lastExplicitStatus = false;
    syncDirtyState();
  });

  for (const field of [
    closeBehavior,
    alwaysOnTop,
    launchAtLogin,
    restoreTabs,
    notificationsEnabled,
    assistantEnabled,
    assistantPermissionMode,
    assistantWorkerNotify,
    assistantHideNormal,
    assistantBuiltinMemory,
    assistantThinkingLevel,
    port,
  ]) {
    field.addEventListener("change", () => {
      lastExplicitStatus = false;
      syncDirtyState();
    });
  }
  for (const field of [port, assistantDisplayName, assistantMaxAutoTurns]) {
    field.addEventListener("input", () => {
      lastExplicitStatus = false;
      syncDirtyState();
    });
  }
  assistantModelMode.addEventListener("change", () => {
    const custom = assistantModelMode.value === "custom";
    assistantModelCustomRow.hidden = !custom;
    if (custom && (!assistantModelsLoaded || assistantModelsError)) {
      void refreshAssistantModels();
    } else if (custom) {
      renderAssistantModelOptions(readSelectedModel() ?? assistantSavedModel);
    }
    lastExplicitStatus = false;
    syncDirtyState();
  });
  assistantModelSelect.addEventListener("change", () => {
    renderThinkingOptions(undefined);
    lastExplicitStatus = false;
    syncDirtyState();
  });
  assistantRefreshModels.addEventListener("click", () => {
    void refreshAssistantModels();
  });
  assistantRetryTrust.addEventListener("click", async () => {
    assistantRetryTrust.disabled = true;
    setStatus("正在重试助手工作区授权…");
    try {
      const next = await window.piWebSettings.retryAssistantTrust();
      render(next);
      setStatus(
        next.assistantStatus.ready ? "助手工作区授权已完成。" : next.assistantStatus.reason ?? "授权仍未完成。",
        next.assistantStatus.ready ? "ok" : "err",
      );
    } catch (error) {
      setStatus(`重试授权失败：${String(error)}`, "err");
    } finally {
      assistantRetryTrust.disabled = false;
    }
  });

  password.addEventListener("input", () => {
    passwordTouched = true;
    passwordState.textContent = password.value.trim() ? "将使用这个新密码" : "留空表示不修改";
    lastExplicitStatus = false;
    syncDirtyState();
  });

  togglePasswordButton.addEventListener("click", () => {
    const visible = password.type === "text";
    password.type = visible ? "password" : "text";
    togglePasswordButton.textContent = visible ? "显示" : "隐藏";
  });

  dataDirLabel.addEventListener("click", async () => {
    if (!view?.dataDir) return;
    await window.piWebSettings.copy(view.dataDir);
    setStatus("已复制数据目录路径", "ok");
  });

  el<HTMLButtonElement>("gen-password").addEventListener("click", async () => {
    password.value = await window.piWebSettings.generatePassword();
    password.type = "text";
    togglePasswordButton.textContent = "隐藏";
    passwordTouched = true;
    passwordState.textContent = "已生成新密码（记得保存）";
    await window.piWebSettings.copy(password.value);
    setStatus("新密码已生成并复制到剪贴板", "ok");
    syncDirtyState();
  });

  el<HTMLButtonElement>("refresh-lan").addEventListener("click", async () => {
    const addresses = await window.piWebSettings.refreshLan();
    renderLan(addresses, Number(port.value) || 30141);
    setStatus(addresses.length ? `找到 ${addresses.length} 个局域网地址` : "没有找到局域网地址", "");
  });

  el<HTMLButtonElement>("copy-firewall").addEventListener("click", async () => {
    await window.piWebSettings.copy(firewallCmd.textContent ?? "");
    setStatus("防火墙命令已复制", "ok");
  });

  checkUpdate.addEventListener("click", () => void runPiWebUpdate());
  checkPiUpdate.addEventListener("click", () => void runPiUpdate());
  saveButton.addEventListener("click", () => void save(false));
  saveRestartButton.addEventListener("click", () => void save(true));

  // 取消按钮与窗口右上角关闭功能重复，改由 Esc / 窗口控件关闭。
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !updateRunning && !piUpdateRunning) {
      void window.piWebSettings.close();
    }
  });
}

void main();
