#!/usr/bin/env node
/**
 * 功能级兼容性检测回归（src/main/tabs/compat.ts）。
 * 四个增强各自独立判定；不依据版本号，只依据实际探测结果。
 * 验证：检测通过 / 部分检测失败只降级相关增强 / 未知版本→未验证 /
 *       注入失败→disabled 但保留 pi-web 原生功能 / 上游通知实现变化→优先降级。
 *
 *   npm run check:compat
 */
import {
  CompatibilityTracker,
  aggregateSidebarScopeVerdicts,
  evaluateAssistant,
  evaluateComposer,
  evaluateNotificationPatch,
  evaluateSidebarScope,
  evaluateStatusProbe,
  evaluateThemeProbe,
} from "../src/main/tabs/compat.ts";

let failed = 0;
function check(label, ok, detail = "") {
  console.log(`${ok ? "✓" : "✗"} ${label}${ok || !detail ? "" : ` → ${detail}`}`);
  if (!ok) failed += 1;
}
function verdict(label, actual, level) {
  check(label, actual.level === level, `得到 ${actual.level}，期望 ${level}`);
}

const snap = (overrides = {}) => ({
  runningSessionIds: [],
  awaitingInputSessionIds: [],
  subagentsActiveSessionIds: [],
  at: Date.now(),
  ready: true,
  ok: true,
  ...overrides,
});
const session = (overrides = {}) => ({
  sessionId: "s1",
  sessionSource: "url",
  domRunning: false,
  domAwaiting: false,
  hasSelectedRow: false,
  pageReady: true,
  ...overrides,
});
const notification = (overrides = {}) => ({
  hasNotification: true,
  hasDocumentHasFocus: true,
  hasServiceWorkerRegistration: true,
  swPatchInstalled: true,
  notificationWrapped: true,
  focusPatchInstalled: true,
  toastBridgeInstalled: true,
  error: null,
  ...overrides,
});

/* ------------------------- statusProbeCompatible ------------------------- */
verdict("状态探测：接口结构有效 → compatible", evaluateStatusProbe(snap(), session()), "compatible");
verdict(
  "状态探测：最近一次请求失败 → degraded（沿用最后有效快照，不当 idle）",
  evaluateStatusProbe(snap({ ok: false }), session()),
  "degraded",
);
verdict(
  "状态探测：接口从未成功但会话可定位 → degraded（DOM/URL 兜底）",
  evaluateStatusProbe(null, session({ hasSelectedRow: true })),
  "degraded",
);
verdict(
  "未知 pi-web 版本 / 页面已加载但无依据 → unverified（做契约检测，不误报兼容）",
  evaluateStatusProbe(null, session({ sessionSource: null, sessionId: null })),
  "unverified",
);
verdict(
  "页面尚未初始化 → unverified",
  evaluateStatusProbe(null, session({ pageReady: false, sessionSource: null, sessionId: null })),
  "unverified",
);

/* ------------------------- themeProbeCompatible ------------------------- */
verdict(
  "主题：读到 CSS Variables → compatible",
  evaluateThemeProbe({ fromPage: true, vars: { "--bg": "#fff", "--text": "#000", "--accent": "#f00" } }),
  "compatible",
);
verdict(
  "主题：页面未加载完 / 上游改变量名 → degraded（保留当前主题，不影响 pi-web 显示）",
  evaluateThemeProbe({ fromPage: false, vars: {} }),
  "degraded",
);
verdict("主题：探测脚本执行失败 → disabled", evaluateThemeProbe({ error: "x" }), "disabled");
verdict("主题：尚无结果 → unverified", evaluateThemeProbe(null), "unverified");

/* ------------------------- notificationCompatible ------------------------- */
verdict(
  "通知：补丁完整安装 → compatible",
  evaluateNotificationPatch(notification(), { enabled: true }),
  "compatible",
);
verdict(
  "通知：上游移除 window.Notification → degraded（保留原生，不强行改写）",
  evaluateNotificationPatch(notification({ hasNotification: false }), { enabled: true }),
  "degraded",
);
verdict(
  "通知：上游改了 SW 通知实现、回落补丁没装上 → degraded",
  evaluateNotificationPatch(notification({ swPatchInstalled: false }), { enabled: true }),
  "degraded",
);
verdict(
  "通知：preload 宿主桥未安装 → degraded",
  evaluateNotificationPatch(notification({ toastBridgeInstalled: false }), { enabled: true }),
  "degraded",
);
verdict(
  "通知：注入脚本报错 → disabled（不影响 pi-web 原生通知）",
  evaluateNotificationPatch(notification({ error: "boom" }), { enabled: true }),
  "disabled",
);
verdict(
  "通知：增强关闭（非 Windows / 环境变量） → disabled",
  evaluateNotificationPatch(notification(), { enabled: false }),
  "disabled",
);
verdict("通知：尚无结果 → unverified", evaluateNotificationPatch(null, { enabled: true }), "unverified");

/* ------------------------- composerCompatible ------------------------- */
const composerProbe = (overrides = {}) => ({
  textarea: true, scoped: true, sendButton: true, sendEnabled: true,
  busy: false, pageReady: true, error: null,
  modes: { send: true, steer: false, followUp: false, attach: true }, ...overrides,
});
verdict("Composer：主输入框 + 原生发送按钮齐备 → compatible", evaluateComposer(composerProbe()), "compatible");
verdict(
  "Composer：输入框为空时发送按钮 disabled（pi-web 正常状态）仍算 compatible",
  evaluateComposer(composerProbe({ sendEnabled: false })),
  "compatible",
);
verdict("Composer：尚无探针 → unverified（禁止发送）", evaluateComposer(null), "unverified");
verdict(
  "Composer：页面未加载完 → unverified，不误判为不兼容",
  evaluateComposer(composerProbe({ pageReady: false, textarea: false })),
  "unverified",
);
verdict(
  "Composer：找不到主输入框 → disabled（禁止发送，原生输入框不受影响）",
  evaluateComposer(composerProbe({ textarea: false })),
  "disabled",
);
verdict(
  "Composer：作用域不明（可能只找到 side chat）→ disabled，禁止错误发送",
  evaluateComposer(composerProbe({ scoped: false })),
  "disabled",
);
verdict(
  "Composer：所有提交按钮都找不到 → degraded",
  evaluateComposer(composerProbe({ sendButton: false, modes: { send: false, steer: false, followUp: false, attach: false } })),
  "degraded",
);
verdict(
  "Composer：Agent 运行时 send 被 steer/followUp 替换 → 仍 compatible（不误降级）",
  evaluateComposer(composerProbe({ sendButton: false, modes: { send: false, steer: true, followUp: true, attach: true } })),
  "compatible",
);
verdict("Composer：probe 注入失败 → disabled", evaluateComposer(composerProbe({ error: "boom" })), "disabled");
verdict(
  "Composer：增强被环境变量关闭 → disabled",
  evaluateComposer(composerProbe(), { enabled: false }),
  "disabled",
);
check(
  "Composer 不兼容结论写明「原生输入框不受影响」或「禁止发送」",
  /原生输入框不受影响|禁止发送/.test(evaluateComposer(composerProbe({ textarea: false })).reason),
  evaluateComposer(composerProbe({ textarea: false })).reason,
);

/* ------------------------- sidebarScopeCompatible ------------------------- */
verdict(
  "分组筛选：已包装且观测到 /api/sessions → compatible",
  evaluateSidebarScope({ installed: true, wrapped: true, sessionsApi: true, error: null }, { enabled: true }),
  "compatible",
);
verdict(
  "分组筛选：尚未观测到 /api/sessions → unverified",
  evaluateSidebarScope({ installed: true, wrapped: true, sessionsApi: false, error: null }, { enabled: true }),
  "unverified",
);
verdict(
  "分组筛选：未能包装 fetch → degraded",
  evaluateSidebarScope({ installed: true, wrapped: false, sessionsApi: false, error: null }, { enabled: true }),
  "degraded",
);
verdict(
  "分组筛选：注入异常 → disabled（原生列表不受影响）",
  evaluateSidebarScope({ installed: false, wrapped: false, error: "boom" }, { enabled: true }),
  "disabled",
);
verdict(
  "分组筛选：环境变量关闭 → disabled",
  evaluateSidebarScope({ installed: true, wrapped: true, sessionsApi: true }, { enabled: false }),
  "disabled",
);
verdict(
  "分组筛选：未读保护层未安装 → degraded",
  evaluateSidebarScope(
    { installed: true, wrapped: true, sessionsApi: true, unreadGuard: false, channelGuard: true, error: null },
    { enabled: true },
  ),
  "degraded",
);
verdict(
  "分组筛选：BroadcastChannel 转换未安装 → degraded",
  evaluateSidebarScope(
    { installed: true, wrapped: true, sessionsApi: true, unreadGuard: true, channelGuard: false, error: null },
    { enabled: true },
  ),
  "degraded",
);
verdict(
  "分组筛选聚合：空集合 → unverified",
  aggregateSidebarScopeVerdicts([]),
  "unverified",
);
verdict(
  "分组筛选聚合：enabled=false → disabled",
  aggregateSidebarScopeVerdicts([{ level: "compatible", reason: "ok" }], { enabled: false }),
  "disabled",
);
verdict(
  "分组筛选聚合：全 compatible → compatible",
  aggregateSidebarScopeVerdicts([
    { level: "compatible", reason: "ok1" },
    { level: "compatible", reason: "ok2" },
  ]),
  "compatible",
);
verdict(
  "分组筛选聚合：compatible + unverified → compatible",
  aggregateSidebarScopeVerdicts([
    { level: "unverified", reason: "wait" },
    { level: "compatible", reason: "ok" },
  ]),
  "compatible",
);
verdict(
  "分组筛选聚合：部分 disabled → degraded",
  aggregateSidebarScopeVerdicts([
    { level: "compatible", reason: "ok" },
    { level: "disabled", reason: "fail" },
  ]),
  "degraded",
);
verdict(
  "分组筛选聚合：全部 disabled → disabled",
  aggregateSidebarScopeVerdicts([
    { level: "disabled", reason: "fail1" },
    { level: "disabled", reason: "fail2" },
  ]),
  "disabled",
);
verdict(
  "分组筛选聚合：compatible + degraded → degraded",
  aggregateSidebarScopeVerdicts([
    { level: "compatible", reason: "ok" },
    { level: "degraded", reason: "warn" },
  ]),
  "degraded",
);

/* ------------------------- assistantCompatible ------------------------- */
verdict("助手：环境变量禁用 → disabled", evaluateAssistant({ disabledByEnv: true }, { enabled: true }), "disabled");
verdict("助手：开关关闭 → disabled", evaluateAssistant(null, { enabled: false }), "disabled");
verdict("助手：等待初始化 → unverified", evaluateAssistant(null, { enabled: true }), "unverified");
verdict("助手：鉴权异常 → degraded", evaluateAssistant({ authError: true, reason: "401" }, { enabled: true }), "degraded");
verdict("助手：降级态 → degraded", evaluateAssistant({ degraded: true, reason: "busy" }, { enabled: true }), "degraded");
verdict("助手：已就绪但未信任 → degraded", evaluateAssistant({ ready: true, workspaceTrusted: false }, { enabled: true }), "degraded");
verdict("助手：已就绪且受信任 → compatible", evaluateAssistant({ ready: true, workspaceTrusted: true }, { enabled: true }), "compatible");

/* ------------------------- 独立报告 / 去重 ------------------------- */
const changes = [];
const tracker = new CompatibilityTracker({
  piWebVersion: "0.17.0",
  onChange: (result) => changes.push(`${result.feature}:${result.level}`),
});
const initial = changes.length;
tracker.set("statusProbe", evaluateStatusProbe(snap(), session()));
tracker.set("themeProbe", evaluateThemeProbe({ fromPage: false, vars: {} }));
tracker.set("notification", evaluateNotificationPatch(notification({ error: "x" })));
const report = tracker.report();
check(
  "每个功能单独记录，互不影响",
  report.features.statusProbe.level === "compatible" &&
    report.features.themeProbe.level === "degraded" &&
    report.features.notification.level === "disabled" &&
    report.features.composer.level === "unverified" &&
    report.features.sidebarScope.level === "unverified" &&
    report.features.assistant.level === "disabled",
  JSON.stringify(report.features),
);
check("版本号只记录、不参与判定", report.piWebVersion === "0.17.0");
const before = changes.length;
tracker.set("statusProbe", evaluateStatusProbe(snap(), session()));
check(
  "结论未变化时不重复回调（避免刷日志）",
  initial === 6 && changes.length === before,
  `initial=${initial} before=${before} after=${changes.length}`,
);

if (failed) process.exit(1);
console.log("功能级兼容性检测检查通过");
