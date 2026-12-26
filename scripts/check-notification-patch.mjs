#!/usr/bin/env node
/**
 * Windows 通知补丁的回归检查：不启动 Electron，把注入脚本抽出来在模拟 realm 里跑。
 *
 * 覆盖：窗口聚焦/失焦通知、多页签通知标题、重复注入幂等、页面重新加载后重装、
 *       Toast 接管、上游 onclick 保留、preload 缺失降级、增强关闭只读检测。
 *
 *   npm run check:notification
 */
import fs from "node:fs";

const src = fs.readFileSync("src/main/tabs/notification-patch.ts", "utf8");
function extract(name) {
  const match = new RegExp(`export const ${name} = String\\.raw\`([\\s\\S]*?)\`;`).exec(src);
  if (!match) throw new Error(`${name} 未找到`);
  return match[1];
}
const PATCH = extract("WINDOWS_NOTIFICATION_PATCH");
const COMPAT = extract("NOTIFICATION_COMPAT_SCRIPT");
for (const [name, code] of [
  ["WINDOWS_NOTIFICATION_PATCH", PATCH],
  ["NOTIFICATION_COMPAT_SCRIPT", COMPAT],
]) {
  try {
    new Function(code);
  } catch (error) {
    console.error(`✗ ${name} 脚本语法错误：${error.message}`);
    process.exit(1);
  }
}
console.log("✓ 2 段通知脚本语法正确");

let failed = 0;
function check(label, ok, detail = "") {
  console.log(`${ok ? "✓" : "✗"} ${label}${ok || !detail ? "" : ` → ${detail}`}`);
  if (!ok) failed += 1;
}

/** 一个全新的页面 realm（页面 reload 后就是这么干净） */
function makeRealm({ title = "会话A - Pi Web", withSw = true, withNotification = true, withBridge = true } = {}) {
  const nativeCreated = [];
  class FakeNotification {
    constructor(titleText, options) {
      this.title = titleText;
      this.options = options;
      this.listeners = new Map();
      this.onclick = null;
      nativeCreated.push(this);
    }
    addEventListener(type, listener) {
      const list = this.listeners.get(type) ?? [];
      list.push(listener);
      this.listeners.set(type, list);
    }
    dispatch(type) {
      if (type === "click" && typeof this.onclick === "function") this.onclick.call(this, {});
      for (const listener of [...(this.listeners.get(type) ?? [])]) listener.call(this, {});
    }
  }
  const win = {};
  const bridgeCalls = { clicked: 0 };
  const bridgeState = { created: [], closed: [], listeners: [], seq: 0 };
  if (withNotification) win.Notification = FakeNotification;
  if (withBridge) {
    win.__piDesktopNotificationBridge = {
      clicked: () => { bridgeCalls.clicked += 1; },
      create: (payload) => {
        bridgeState.created.push(payload);
        bridgeState.seq += 1;
        return `nid-${bridgeState.seq}`;
      },
      close: (id) => bridgeState.closed.push(id),
      onActivated: (cb) => {
        bridgeState.listeners.push(cb);
        return () => {
          const idx = bridgeState.listeners.indexOf(cb);
          if (idx >= 0) bridgeState.listeners.splice(idx, 1);
        };
      },
    };
  }
  if (withSw) {
    win.ServiceWorkerRegistration = {
      prototype: { showNotification: () => Promise.resolve("service-worker") },
    };
  }
  const doc = { title, hasFocus: () => true };
  globalThis.window = win;
  globalThis.document = doc;
  return {
    win,
    doc,
    nativeCreated,
    bridgeCalls,
    bridgeState,
    originalNotification: win.Notification,
  };
}
function apply(code) {
  const raw = new Function(`return ${code}`)();
  return JSON.parse(raw);
}
function activate(realm, id) {
  for (const listener of [...realm.bridgeState.listeners]) listener({ id });
}

/* ------------------------- 安装 / 回落 / 焦点 ------------------------- */
const realm = makeRealm();
const result = apply(PATCH);
check(
  "补丁完整安装：hasFocus / SW 回落 / Notification 包装 / Toast 桥",
  result.focusPatchInstalled === true &&
    result.swPatchInstalled === true &&
    result.notificationWrapped === true &&
    result.toastBridgeInstalled === true &&
    result.error === null,
  JSON.stringify(result),
);
const swRejected = await realm.win.ServiceWorkerRegistration.prototype
  .showNotification("x")
  .then(() => false, () => true);
check("SW showNotification reject → pi-web 回落 window.Notification", swRejected === true);

const n1 = new realm.win.Notification("任务完成", { body: "A", tag: "t1" });
check(
  "通知标题拼进页签名（去掉 ' - Pi Web' 后缀）",
  n1.title === "会话A — 任务完成",
  n1.title,
);
check(
  "Windows Toast 接管：不创建 Chromium 原生通知",
  realm.nativeCreated.length === 0 && realm.bridgeState.created.length === 1,
  `native=${realm.nativeCreated.length} bridge=${realm.bridgeState.created.length}`,
);
check(
  "通知数据通过受控 preload 交给主进程",
  realm.bridgeState.created[0].title === "会话A — 任务完成" &&
    realm.bridgeState.created[0].body === "A" &&
    realm.bridgeState.created[0].tag === "t1",
  JSON.stringify(realm.bridgeState.created[0]),
);

let upstreamClicks = 0;
let upstreamCloses = 0;
let listenerCloses = 0;
let listenerShows = 0;
let inlineShows = 0;
n1.onclick = () => { upstreamClicks += 1; };
n1.onclose = () => { upstreamCloses += 1; };
n1.onshow = () => { inlineShows += 1; };
n1.addEventListener("close", () => { listenerCloses += 1; });
n1.addEventListener("show", () => { listenerShows += 1; });
await new Promise((r) => setTimeout(r, 10));
check(
  "支持 onshow 与 show 事件监听",
  inlineShows === 1 && listenerShows === 1,
  `inline=${inlineShows} listener=${listenerShows}`,
);
activate(realm, n1.__id);
activate(realm, n1.__id);
check(
  "主进程激活保留上游 onclick 与 onclose，且同一通知只执行一次",
  upstreamClicks === 1 && upstreamCloses === 1 && listenerCloses === 1,
  `click=${upstreamClicks} close=${upstreamCloses}/${listenerCloses}`,
);

/* ------------------------- 监听器防泄漏与 close() ------------------------- */
const nExtra1 = new realm.win.Notification("第二条", { body: "1" });
const nExtra2 = new realm.win.Notification("第三条", { body: "2" });
let closedByMethod = 0;
nExtra1.onclose = () => { closedByMethod += 1; };
nExtra1.close();
activate(realm, nExtra1.__id);
check(
  "多次创建通知只注册 1 个桥接激活监听（不泄漏 ipcRenderer 监听器）",
  realm.bridgeState.listeners.length === 1,
  `listeners=${realm.bridgeState.listeners.length}`,
);
check(
  "close() 触发 onclose 并注销实例，后续同 id 激活不再响应",
  closedByMethod === 1 && realm.bridgeState.closed.includes(nExtra1.__id),
  `closed=${closedByMethod} bridgeClosed=${JSON.stringify(realm.bridgeState.closed)}`,
);
nExtra2.close();

realm.win.__piDesktopWindowFocused = true;
check("窗口聚焦：document.hasFocus() 为 true", realm.doc.hasFocus() === true);
realm.win.__piDesktopWindowFocused = false;
check("窗口失焦：document.hasFocus() 跟随为 false", realm.doc.hasFocus() === false);
realm.win.__piDesktopWindowFocused = true;

/* ------------------------- 幂等 / 重载 ------------------------- */
const Wrapped = realm.win.Notification;
const again = apply(PATCH);
const n2 = new realm.win.Notification("任务完成", { body: "B" });
check(
  "重复注入幂等：不重复包装、标题不重复拼前缀",
  realm.win.Notification === Wrapped &&
    n2.title === "会话A — 任务完成" &&
    again.focusPatchInstalled === true &&
    again.notificationWrapped === true,
  `${n2.title} / ${realm.win.Notification === Wrapped}`,
);
const reloaded = makeRealm({ title: "会话B - Pi Web" });
const afterReload = apply(PATCH);
check(
  "页面重新加载（全新 realm）后重新安装补丁",
  afterReload.focusPatchInstalled === true &&
    afterReload.swPatchInstalled === true &&
    afterReload.notificationWrapped === true,
);
check(
  "多页签通知标题互不串扰",
  new reloaded.win.Notification("任务完成").title === "会话B — 任务完成",
);

/* ------------------------- 关闭 / 上游变化 ------------------------- */
const disabled = makeRealm();
const compatOnly = apply(COMPAT);
check(
  "通知增强关闭：只读检测不打补丁（不改任何 Web API）",
  compatOnly.error === null &&
    compatOnly.swPatchInstalled === false &&
    disabled.win.Notification === disabled.originalNotification &&
    typeof disabled.win.ServiceWorkerRegistration.prototype.showNotification === "function" &&
    disabled.win.ServiceWorkerRegistration.prototype.showNotification().then !== undefined,
  JSON.stringify(compatOnly),
);

const upstreamChanged = makeRealm({ withSw: false });
const changedResult = apply(PATCH);
check(
  "上游不再用 ServiceWorker 通知：不强行改写新实现，仍能包装原生 Notification",
  changedResult.hasServiceWorkerRegistration === false &&
    changedResult.swPatchInstalled === false &&
    changedResult.notificationWrapped === true &&
    changedResult.error === null &&
    new upstreamChanged.win.Notification("任务完成").title === "会话A — 任务完成",
  JSON.stringify(changedResult),
);

const noNotification = makeRealm({ withNotification: false });
const missingResult = apply(PATCH);
check(
  "上游移除 window.Notification：注入不抛错、保留 pi-web 原生行为",
  missingResult.hasNotification === false &&
    missingResult.notificationWrapped === false &&
    missingResult.error === null,
  JSON.stringify(missingResult),
);

/* ------------------------- 降级路径 ------------------------- */
const noBridge = makeRealm({ withBridge: false });
noBridge.win.__piDesktopNotificationBridge = {
  clicked: () => { noBridge.bridgeCalls.clicked += 1; },
};
apply(PATCH);
let missingBridgeSafe = true;
let missingBridgeUpstream = 0;
try {
  const n3 = new noBridge.win.Notification("任务完成");
  n3.onclick = () => { missingBridgeUpstream += 1; };
  n3.dispatch("click");
} catch (error) {
  missingBridgeSafe = false;
}
check(
  "preload 缺失时回落 Chromium 通知：不抛错，上游 onclick 与 Plan 01 点击桥仍工作",
  missingBridgeSafe &&
    missingBridgeUpstream === 1 &&
    noBridge.nativeCreated.length === 1 &&
    noBridge.bridgeCalls.clicked === 1,
  `safe=${missingBridgeSafe} upstream=${missingBridgeUpstream} clicked=${noBridge.bridgeCalls.clicked}`,
);

/* ------------------------- suppressed: 哨兵静音 ------------------------- */
const suppressedRealm = makeRealm();
suppressedRealm.win.__piDesktopNotificationBridge = {
  clicked: () => {},
  create: () => "suppressed:mute-001",
  close: () => {},
  onActivated: () => () => {},
};
apply(PATCH);
let suppressedShowCount = 0;
const nMuted = new suppressedRealm.win.Notification("应被静音", { body: "x", tag: "t-mute" });
nMuted.onshow = () => { suppressedShowCount += 1; };
await new Promise((r) => setTimeout(r, 15));
check(
  "主进程返回 suppressed:<id> 哨兵时绝不回落 OriginalNotification 且不触发 onshow",
  suppressedRealm.nativeCreated.length === 0 &&
    nMuted.__id === "suppressed:mute-001" &&
    nMuted.__closed === true &&
    suppressedShowCount === 0,
  `native=${suppressedRealm.nativeCreated.length} id=${nMuted.__id} show=${suppressedShowCount}`,
);

if (failed) process.exit(1);
console.log("通知补丁检查通过");
