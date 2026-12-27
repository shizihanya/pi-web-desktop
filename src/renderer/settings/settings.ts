import type {
  AssistantModelOption,
  AssistantModelOverride,
  AssistantPermissionMode,
  AssistantScheduleListItem,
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
const schedNewBtn = el<HTMLButtonElement>("assistant-schedule-new");
const schedRefreshBtn = el<HTMLButtonElement>("assistant-schedule-refresh");
const schedForm = el<HTMLDivElement>("assistant-schedule-form");
const schedName = el<HTMLInputElement>("sched-name");
const schedTemplate = el<HTMLSelectElement>("sched-template");
const schedPreset = el<HTMLSelectElement>("sched-preset");
const schedCronField = el<HTMLLabelElement>("sched-cron-field");
const schedCron = el<HTMLInputElement>("sched-cron");
const schedDelayField = el<HTMLLabelElement>("sched-delay-field");
const schedDelayMinutes = el<HTMLInputElement>("sched-delay-minutes");
const schedNotifyOn = el<HTMLSelectElement>("sched-notify-on");
const schedMissed = el<HTMLSelectElement>("sched-missed");
const schedPreviewNote = el<HTMLDivElement>("sched-preview-note");
const schedPromptLabel = el<HTMLSpanElement>("sched-prompt-label");
const schedPrompt = el<HTMLTextAreaElement>("sched-prompt");
const schedCancelBtn = el<HTMLButtonElement>("sched-cancel");
const schedSaveBtn = el<HTMLButtonElement>("sched-save");
const schedList = el<HTMLUListElement>("assistant-schedules-list");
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
let assistantSchedules: AssistantScheduleListItem[] = [];
let editingScheduleId: string | null = null;
let scheduleBusy = false;
let schedulePollTimer: ReturnType<typeof setTimeout> | null = null;
let schedulePreviewTimer: ReturnType<typeof setTimeout> | null = null;
let schedulePreviewSeq = 0;
let scheduleDelayTouched = false;
let scheduleCronTouched = false;

const KNOWN_CRON_PRESETS = new Set(["0 9 * * *", "0 9 * * 1-5", "0 23 * * *", "*/30 * * * *"]);

const SLEEP_REVIEW_DEFAULT_PROMPT = [
  "执行一次记忆睡眠蒸馏（只生成提案，禁止直接修改或覆盖 MEMORY.md）：",
  "1. 使用 memory_read 读取 memory/MEMORY.md（如存在）以及下列近期 memory/daily/ 日志；",
  "2. 去重、消解矛盾、剔除已过期临时过程垃圾，提炼值得长期沉淀的偏好、约定、事实与项目别名；",
  "3. 输出一份结构化「MEMORY.md 更新提案」，明确标注【新增】/【修改】/【建议移除】及依据来源；",
  "4. 不要调用 memory_write 覆盖 MEMORY.md，等待用户在助手主对话确认后再合并写入。",
].join("\n");

function stripSleepDefaultPrompt(raw?: string): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed || trimmed === SLEEP_REVIEW_DEFAULT_PROMPT) return "";
  if (trimmed.startsWith(SLEEP_REVIEW_DEFAULT_PROMPT)) {
    return trimmed
      .slice(SLEEP_REVIEW_DEFAULT_PROMPT.length)
      .replace(/^\s*补充要求[:：]?\s*/u, "")
      .trim();
  }
  return trimmed;
}

function clearSchedulePollTimer(): void {
  if (schedulePollTimer !== null) {
    clearTimeout(schedulePollTimer);
    schedulePollTimer = null;
  }
}

function syncScheduleAutoPoll(): void {
  clearSchedulePollTimer();
  if (activeSectionId !== "section-assistant") return;
  if (!assistantSchedules.some((item) => item.running)) return;
  schedulePollTimer = setTimeout(() => {
    schedulePollTimer = null;
    if (activeSectionId !== "section-assistant" || scheduleBusy) {
      syncScheduleAutoPoll();
      return;
    }
    void refreshAssistantSchedules();
  }, 2_000);
}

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

  if (id === "section-assistant") {
    if (!assistantModelsLoaded || assistantModelsError) {
      void refreshAssistantModels();
    }
    void refreshAssistantSchedules();
  } else {
    clearSchedulePollTimer();
  }
}

const SCHEDULE_STATUS_LABEL: Record<NonNullable<AssistantScheduleListItem["lastStatus"]>, string> = {
  ok: "成功",
  failed: "失败",
  timeout: "超时",
  skipped: "已跳过",
  silent: "静默无异常",
};

function formatScheduleTime(ts?: number): string {
  if (typeof ts !== "number" || !Number.isFinite(ts)) return "—";
  const d = new Date(ts);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function isOnceScheduleMode(): boolean {
  return schedPreset.value === "once:delay";
}

function syncScheduleModeVisibility(): void {
  const once = isOnceScheduleMode();
  schedCronField.hidden = once;
  schedDelayField.hidden = !once;
}

function scheduleTriggerPreviewRefresh(): void {
  if (schedulePreviewTimer !== null) {
    clearTimeout(schedulePreviewTimer);
  }
  schedulePreviewTimer = setTimeout(() => {
    schedulePreviewTimer = null;
    void refreshScheduleTriggerPreview();
  }, 120);
}

async function refreshScheduleTriggerPreview(): Promise<void> {
  if (schedForm.hidden) return;
  const seq = ++schedulePreviewSeq;
  const once = isOnceScheduleMode();
  const existing = editingScheduleId
    ? assistantSchedules.find((s) => s.id === editingScheduleId)
    : undefined;

  try {
    if (once) {
      if (existing?.kind === "once" && !scheduleDelayTouched) {
        if (!existing.enabled) {
          schedPreviewNote.textContent = "该一次性任务当前已停用（修改延时分钟数后保存可重新启用）";
          schedPreviewNote.classList.remove("is-err");
          return;
        }
        if (typeof existing.runAt === "number" && existing.runAt > Date.now()) {
          schedPreviewNote.textContent = `原定一次性触发时间：${formatScheduleTime(existing.runAt)}（未修改延时将保持原精确时间）`;
          schedPreviewNote.classList.remove("is-err");
          return;
        }
      }

      const mins = Number(schedDelayMinutes.value);
      if (!Number.isFinite(mins) || mins <= 0) {
        schedPreviewNote.textContent = "延时分钟数需大于 0";
        schedPreviewNote.classList.add("is-err");
        return;
      }
      const res = await window.piWebSettings.previewAssistantSchedule({
        kind: "once",
        delaySeconds: Math.round(mins * 60),
      });
      if (seq !== schedulePreviewSeq) return;
      if (res.valid && res.nextRunAt) {
        const reEnableHint = existing && !existing.enabled ? "保存后将自动启用，" : "";
        schedPreviewNote.textContent = `一次性触发预览：${formatScheduleTime(res.nextRunAt)}（${reEnableHint}执行后自动停用）`;
        schedPreviewNote.classList.remove("is-err");
      } else {
        schedPreviewNote.textContent = res.error ?? "触发时间无效";
        schedPreviewNote.classList.add("is-err");
      }
      return;
    }

    const cronVal = schedCron.value.trim();
    if (!cronVal) {
      schedPreviewNote.textContent = "请输入 5 字段 Cron 表达式（分 时 日 月 周）";
      schedPreviewNote.classList.remove("is-err");
      return;
    }
    const res = await window.piWebSettings.previewAssistantSchedule({
      kind: "cron",
      cron: cronVal,
    });
    if (seq !== schedulePreviewSeq) return;
    if (res.valid) {
      schedPreviewNote.textContent = res.nextRunAt
        ? `预计下次触发：${formatScheduleTime(res.nextRunAt)}`
        : "表达式合法（暂无下次触发时间）";
      schedPreviewNote.classList.remove("is-err");
    } else {
      schedPreviewNote.textContent = res.error ?? "无效的 Cron 表达式";
      schedPreviewNote.classList.add("is-err");
    }
  } catch (error) {
    if (seq !== schedulePreviewSeq) return;
    schedPreviewNote.textContent = `预览失败：${String(error)}`;
    schedPreviewNote.classList.add("is-err");
  }
}

function updateScheduleTemplateHint(): void {
  const isSleep = schedTemplate.value === "memory-sleep-review";
  schedPromptLabel.textContent = isSleep ? "补充要求（留空使用睡眠蒸馏默认提示词）" : "任务提示词";
  schedPrompt.placeholder = isSleep
    ? "留空即可自动读取近期 daily/ 日志生成 MEMORY.md 更新提案…"
    : "定时触发时在后台临时会话中执行的指令…";
  if (isSleep) {
    if (!schedName.value.trim()) schedName.value = "睡眠记忆蒸馏";
    if (!isOnceScheduleMode() && (!schedCron.value.trim() || (!editingScheduleId && !scheduleCronTouched))) {
      schedCron.value = "0 23 * * *";
      schedPreset.value = "cron:0 23 * * *";
    }
    schedNotifyOn.value = "always";
  }
  scheduleTriggerPreviewRefresh();
}

function openScheduleForm(item?: AssistantScheduleListItem): void {
  editingScheduleId = item?.id ?? null;
  scheduleDelayTouched = false;
  scheduleCronTouched = Boolean(item?.cron?.trim());
  schedName.value = item?.name ?? "";
  const isSleep = item?.template === "memory-sleep-review";
  schedTemplate.value = isSleep ? "memory-sleep-review" : "custom";
  if (item?.kind === "once") {
    schedPreset.value = "once:delay";
    const remainMin =
      typeof item.runAt === "number" && item.runAt > Date.now()
        ? Math.max(1, Math.round((item.runAt - Date.now()) / 60_000))
        : 20;
    schedDelayMinutes.value = String(remainMin);
    schedCron.value = "";
  } else {
    const cronVal = item?.cron?.trim() || "0 9 * * *";
    schedCron.value = cronVal;
    schedPreset.value = KNOWN_CRON_PRESETS.has(cronVal) ? `cron:${cronVal}` : "cron:custom";
    schedDelayMinutes.value = "20";
  }
  schedNotifyOn.value = item?.notifyOn === "alert-only" ? "alert-only" : "always";
  schedMissed.value = item?.missedPolicy === "run-once" ? "run-once" : "skip";
  schedPrompt.value = isSleep ? stripSleepDefaultPrompt(item?.prompt) : item?.prompt ?? "";
  syncScheduleModeVisibility();
  schedForm.hidden = false;
  updateScheduleTemplateHint();
  schedName.focus();
}

function closeScheduleForm(): void {
  editingScheduleId = null;
  if (schedulePreviewTimer !== null) {
    clearTimeout(schedulePreviewTimer);
    schedulePreviewTimer = null;
  }
  schedPreviewNote.textContent = "";
  schedPreviewNote.classList.remove("is-err");
  schedForm.hidden = true;
}

function renderAssistantSchedules(list: AssistantScheduleListItem[]): void {
  assistantSchedules = list;
  syncScheduleAutoPoll();
  schedList.replaceChildren();
  if (list.length === 0) {
    const empty = document.createElement("li");
    empty.className = "schedule-empty";
    empty.textContent = "暂无定时任务。可点击右上角「新建任务」或在助手对话中直接添加。";
    schedList.append(empty);
    return;
  }

  for (const item of list) {
    const li = document.createElement("li");
    li.className = `schedule-item${item.enabled ? "" : " is-disabled"}`;

    const head = document.createElement("div");
    head.className = "schedule-item-head";

    const titleWrap = document.createElement("div");
    titleWrap.className = "schedule-item-title-wrap";

    const toggle = document.createElement("input");
    toggle.type = "checkbox";
    toggle.checked = item.enabled;
    toggle.title = item.enabled ? "停用该定时任务" : "启用该定时任务";
    toggle.disabled = scheduleBusy;
    toggle.addEventListener("change", () => {
      void withScheduleBusy(async () => {
        const res = await window.piWebSettings.upsertAssistantSchedule({
          id: item.id,
          name: item.name,
          kind: item.kind,
          cron: item.cron,
          runAt: item.runAt,
          notifyOn: item.notifyOn,
          prompt: item.prompt,
          enabled: toggle.checked,
          timeoutMs: item.timeoutMs,
          missedPolicy: item.missedPolicy,
          template: item.template,
        });
        renderAssistantSchedules(res.schedules);
        setStatus(
          res.ok ? (toggle.checked ? `已启用「${item.name}」` : `已停用「${item.name}」`) : res.error ?? "更新失败",
          res.ok ? "ok" : "err",
        );
      });
    });

    const name = document.createElement("span");
    name.className = "schedule-item-name";
    name.textContent = item.name;
    name.title = `${item.name} (${item.id})`;
    titleWrap.append(toggle, name);

    if (item.kind === "once") {
      const badge = document.createElement("span");
      badge.className = "schedule-badge is-once";
      badge.textContent = "一次性";
      titleWrap.append(badge);
    }
    if (item.notifyOn === "alert-only") {
      const badge = document.createElement("span");
      badge.className = "schedule-badge";
      badge.textContent = "静默巡检";
      titleWrap.append(badge);
    }
    if (item.template === "memory-sleep-review") {
      const badge = document.createElement("span");
      badge.className = "schedule-badge is-template";
      badge.textContent = "睡眠蒸馏";
      titleWrap.append(badge);
    }
    if (item.running) {
      const badge = document.createElement("span");
      badge.className = "schedule-badge is-running";
      badge.textContent = "运行中";
      titleWrap.append(badge);
    } else if (!item.enabled) {
      const badge = document.createElement("span");
      badge.className = "schedule-badge";
      badge.textContent = "已停用";
      titleWrap.append(badge);
    }

    const actions = document.createElement("div");
    actions.className = "schedule-item-actions";

    const runBtn = document.createElement("button");
    runBtn.type = "button";
    runBtn.className = "copy";
    runBtn.textContent = "立即运行";
    runBtn.disabled = scheduleBusy || item.running;
    runBtn.addEventListener("click", () => {
      void withScheduleBusy(async () => {
        const res = await window.piWebSettings.runAssistantScheduleNow(item.id);
        renderAssistantSchedules(res.schedules);
        setStatus(res.ok ? res.message ?? `已触发「${item.name}」` : res.error ?? "触发失败", res.ok ? "ok" : "err");
      });
    });

    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "copy";
    editBtn.textContent = "编辑";
    editBtn.disabled = scheduleBusy;
    editBtn.addEventListener("click", () => openScheduleForm(item));

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "copy";
    delBtn.textContent = "删除";
    delBtn.disabled = scheduleBusy;
    delBtn.addEventListener("click", () => {
      void withScheduleBusy(async () => {
        const res = await window.piWebSettings.deleteAssistantSchedule(item.id);
        renderAssistantSchedules(res.schedules);
        if (editingScheduleId === item.id) closeScheduleForm();
        setStatus(res.ok ? res.message ?? `已删除「${item.name}」` : res.error ?? "删除失败", res.ok ? "ok" : "err");
      });
    });

    actions.append(runBtn, editBtn, delBtn);
    head.append(titleWrap, actions);

    const meta = document.createElement("div");
    meta.className = "schedule-item-meta";
    const cronCode = document.createElement("code");
    cronCode.textContent =
      item.kind === "once" ? `once @ ${formatScheduleTime(item.runAt)}` : item.cron;
    const nextSpan = document.createElement("span");
    nextSpan.textContent = `下次：${item.enabled ? formatScheduleTime(item.nextRunAt) : "—"}`;
    const lastSpan = document.createElement("span");
    const lastStatusLabel = item.lastStatus ? SCHEDULE_STATUS_LABEL[item.lastStatus] : "未执行";
    lastSpan.textContent = `上次：${lastStatusLabel}${item.lastRunAt ? `（${formatScheduleTime(item.lastRunAt)}）` : ""}`;
    const missedSpan = document.createElement("span");
    missedSpan.textContent = item.missedPolicy === "run-once" ? "漏跑补跑 1 次" : "漏跑跳过";
    meta.append(cronCode, nextSpan, lastSpan, missedSpan);

    const promptPreview = document.createElement("div");
    promptPreview.className = "schedule-item-prompt";
    promptPreview.textContent = item.prompt.replace(/\s+/g, " ").trim();
    promptPreview.title = item.prompt;

    li.append(head, meta, promptPreview);
    schedList.append(li);
  }
}

async function withScheduleBusy(fn: () => Promise<void>): Promise<void> {
  if (scheduleBusy) return;
  scheduleBusy = true;
  schedNewBtn.disabled = true;
  schedRefreshBtn.disabled = true;
  schedSaveBtn.disabled = true;
  try {
    await fn();
  } catch (error) {
    setStatus(`定时任务操作失败：${String(error)}`, "err");
  } finally {
    scheduleBusy = false;
    schedNewBtn.disabled = false;
    schedRefreshBtn.disabled = false;
    schedSaveBtn.disabled = false;
  }
}

async function refreshAssistantSchedules(): Promise<void> {
  schedRefreshBtn.disabled = true;
  try {
    const list = await window.piWebSettings.listAssistantSchedules();
    renderAssistantSchedules(list);
  } catch (error) {
    setStatus(`读取定时任务失败：${String(error)}`, "err");
  } finally {
    schedRefreshBtn.disabled = false;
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
    if (activeSectionId === "section-assistant") {
      void refreshAssistantSchedules();
    }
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
      void refreshAssistantSchedules();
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
  schedNewBtn.addEventListener("click", () => openScheduleForm());
  schedRefreshBtn.addEventListener("click", () => void refreshAssistantSchedules());
  schedTemplate.addEventListener("change", () => updateScheduleTemplateHint());
  schedPreset.addEventListener("change", () => {
    const val = schedPreset.value;
    if (val === "once:delay") {
      scheduleDelayTouched = true;
      schedMissed.value = "run-once";
    } else if (val.startsWith("cron:") && val !== "cron:custom") {
      scheduleCronTouched = true;
      schedCron.value = val.slice("cron:".length);
    }
    syncScheduleModeVisibility();
    scheduleTriggerPreviewRefresh();
  });
  schedCron.addEventListener("input", () => {
    scheduleCronTouched = true;
    const trimmed = schedCron.value.trim();
    schedPreset.value = KNOWN_CRON_PRESETS.has(trimmed) ? `cron:${trimmed}` : "cron:custom";
    scheduleTriggerPreviewRefresh();
  });
  schedDelayMinutes.addEventListener("input", () => {
    scheduleDelayTouched = true;
    scheduleTriggerPreviewRefresh();
  });
  schedCancelBtn.addEventListener("click", () => closeScheduleForm());
  schedSaveBtn.addEventListener("click", () => {
    const template =
      schedTemplate.value === "memory-sleep-review" ? "memory-sleep-review" : "custom";
    const existing = editingScheduleId
      ? assistantSchedules.find((s) => s.id === editingScheduleId)
      : undefined;
    const once = isOnceScheduleMode();
    const delayMins = Number(schedDelayMinutes.value);
    const notifyOn = schedNotifyOn.value === "alert-only" ? "alert-only" : "always";
    const preserveExistingOnce =
      once &&
      existing?.kind === "once" &&
      !scheduleDelayTouched &&
      (!existing.enabled || (typeof existing.runAt === "number" && existing.runAt > Date.now()));
    void withScheduleBusy(async () => {
      const res = await window.piWebSettings.upsertAssistantSchedule({
        ...(editingScheduleId ? { id: editingScheduleId } : {}),
        name: schedName.value.trim(),
        kind: once ? "once" : "cron",
        ...(once
          ? preserveExistingOnce
            ? { runAt: existing.runAt, enabled: existing.enabled }
            : { delaySeconds: Number.isFinite(delayMins) ? Math.round(delayMins * 60) : 0, enabled: true }
          : { cron: schedCron.value.trim(), ...(existing ? { enabled: existing.enabled } : {}) }),
        notifyOn,
        prompt: schedPrompt.value.trim(),
        missedPolicy: schedMissed.value === "run-once" ? "run-once" : "skip",
        template,
      });
      renderAssistantSchedules(res.schedules);
      if (res.ok) {
        closeScheduleForm();
        setStatus(res.message ?? "定时任务已保存。", "ok");
      } else {
        setStatus(res.error ?? "保存定时任务失败。", "err");
      }
    });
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
