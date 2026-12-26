#!/usr/bin/env node
/**
 * PLAN-04 注入桥脚本行为回归（Node vm 沙箱实跑 src/main/tabs/sidebar-scope-bridge.ts）。
 *
 * 覆盖：
 *  - all 全量透传；
 *  - folder 过滤 /api/sessions、/api/sessions/search、/api/sessions/ui-state（POST 请求体原样透传）；
 *  - 置顶/归档严格按文件夹隔离，无归档对话时返回集无归档条目；
 *  - current 随 URL ?session= / ?cwd= 自动解析，空白 / 安全回退全量；
 *  - 切 Scope 时偏移 sessionListVersion 与 sessionUiStateRevision 并派发 visibilitychange；
 *  - /api/agent/running 的 running/awaiting/subagents 数组绝不被过滤；
 *  - 冷启动跨项目 ?session=B1 + folder=A 时首帧放行 B1，待 GET /api/sessions/B1 后收紧到 A；
 *  - 上游异常 JSON / 非预期结构原样返回，不抛错。
 *
 *   npm run check:sidebar-scope-bridge
 */
import vm from "node:vm";
import {
  SIDEBAR_SCOPE_ACTION_PREFIX,
  SIDEBAR_SCOPE_BRIDGE_SCRIPT,
  SIDEBAR_SCOPE_NOTIFY_NAV_SCRIPT,
  SIDEBAR_SCOPE_READ_SCRIPT,
  buildSetSidebarScopeScript,
} from "../src/main/tabs/sidebar-scope-bridge.ts";

let failed = 0;
function check(label, ok, detail = "") {
  console.log(`${ok ? "✓" : "✗"} ${label}${ok || !detail ? "" : ` → ${detail}`}`);
  if (!ok) failed += 1;
}

const fullSessions = [
  { id: "a1", projectKey: "d:/proja", projectRoot: "D:\\projA", cwd: "D:\\projA", pinned: true },
  { id: "a1-side", projectKey: "d:/proja", projectRoot: "D:\\projA", cwd: "D:\\other", relation: { kind: "side", parentSessionId: "a1" } },
  { id: "a2-arch", projectKey: "d:/proja", projectRoot: "D:\\projA", cwd: "D:\\projA", archived: true },
  { id: "b1", projectKey: "d:/projb", projectRoot: "D:\\projB", cwd: "D:\\projB", pinned: true },
  { id: "c1", projectKey: "d:/projc", projectRoot: "D:\\projC", cwd: "D:\\projC" },
];

const fullUiState = {
  state: {
    revision: 10,
    sessions: {
      a1: { pinnedAt: 100 },
      a2_arch: { archivedAt: 200 },
      b1: { pinnedAt: 300 },
    },
    projects: {
      "d:/proja": { root: "D:\\projA", pinnedAt: 1 },
      "d:/projb": { root: "D:\\projB", pinnedAt: 2 },
    },
    projectNames: {
      "d:/proja": "Project Alpha",
    },
    projectOrder: ["d:/proja", "d:/projb"],
  },
};

function makeMockElement(tag, id = "") {
  const classes = new Set();
  const listeners = new Map();
  const children = [];
  const attrs = new Map();
  let innerHtml = "";
  const labelChild = { textContent: "" };
  const el = {
    tagName: tag.toUpperCase(),
    id,
    title: "",
    type: "",
    textContent: "",
    isConnected: false,
    style: {},
    parentNode: null,
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      toggle: (c, force) => {
        const next = force === undefined ? !classes.has(c) : Boolean(force);
        if (next) classes.add(c);
        else classes.delete(c);
        return next;
      },
      contains: (c) => classes.has(c),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    contains: (node) => node === el || children.some((c) => c === node || c?.contains?.(node)),
    appendChild: (child) => {
      children.push(child);
      if (child && typeof child === "object") {
        child.isConnected = el.isConnected;
        child.parentNode = el;
      }
      return child;
    },
    remove: () => {
      if (el.parentNode && Array.isArray(el.parentNode._children)) {
        const idx = el.parentNode._children.indexOf(el);
        if (idx >= 0) el.parentNode._children.splice(idx, 1);
      }
      el.isConnected = false;
      el.parentNode = null;
    },
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch: (type, ev = {}) => {
      for (const fn of listeners.get(type) || []) fn(ev);
    },
    getBoundingClientRect: () => ({ left: 88, bottom: 32, top: 8, right: 168, width: 80, height: 24 }),
    insertBefore: (node, ref) => {
      if (node && node.parentNode && Array.isArray(node.parentNode._children)) {
        const oldIdx = node.parentNode._children.indexOf(node);
        if (oldIdx >= 0) node.parentNode._children.splice(oldIdx, 1);
      }
      const idx = children.indexOf(ref);
      if (idx >= 0) children.splice(idx, 0, node);
      else children.push(node);
      if (node && typeof node === "object") {
        node.isConnected = el.isConnected;
        node.parentNode = el;
      }
      return node;
    },
    get nextSibling() {
      if (!el.parentNode || !Array.isArray(el.parentNode._children)) return null;
      const idx = el.parentNode._children.indexOf(el);
      return idx >= 0 && idx + 1 < el.parentNode._children.length ? el.parentNode._children[idx + 1] : null;
    },
    querySelector: (sel) => {
      if (sel === ".pi-desktop-scope-label" && innerHtml.includes("pi-desktop-scope-label")) {
        return labelChild;
      }
      if (sel === ".pi-desktop-scope-btn") {
        return children.find((c) => c?.classList?.contains?.("pi-desktop-scope-btn")) ?? null;
      }
      for (const c of children) {
        const hit = c?.querySelector?.(sel);
        if (hit) return hit;
      }
      return null;
    },
    get className() {
      return [...classes].join(" ");
    },
    set className(v) {
      classes.clear();
      for (const part of String(v || "").split(/\s+/).filter(Boolean)) classes.add(part);
    },
    get innerHTML() {
      return innerHtml;
    },
    set innerHTML(v) {
      innerHtml = String(v || "");
    },
    _children: children,
    _computedDisplay: "flex",
  };
  return el;
}

function queryTree(root, sel) {
  if (!root || !Array.isArray(root._children)) return null;
  const parts = sel.trim().split(/\s+/);
  const matchOne = (node, s) => {
    if (!node) return false;
    if (s.startsWith(".")) return Boolean(node.classList?.contains?.(s.slice(1)));
    return node.tagName?.toLowerCase() === s.toLowerCase();
  };
  const findAll = (node, s, out = []) => {
    for (const c of node._children || []) {
      if (matchOne(c, s)) out.push(c);
      findAll(c, s, out);
    }
    return out;
  };
  if (parts.length === 1) return findAll(root, parts[0])[0] ?? null;
  const parents = findAll(root, parts[0]);
  for (const p of parents) {
    const child = findAll(p, parts[1])[0];
    if (child) return child;
  }
  return null;
}

function createHarness(initialUrl = "http://127.0.0.1:30141/", opts = {}) {
  const url = new URL(initialUrl);
  let visibilityEvents = 0;
  let lastPostBody = null;
  let returnBadJson = false;
  let returnBadShape = false;
  let activeSessions = opts.sessions || fullSessions;
  const infoLogs = [];
  const winListeners = new Map();
  const storageEvents = [];
  const rawStorage = opts.sharedStorage || new Map();

  class MockStorage {
    getItem(key) {
      return rawStorage.has(key) ? rawStorage.get(key) : null;
    }
    setItem(key, value) {
      rawStorage.set(key, String(value));
    }
    removeItem(key) {
      rawStorage.delete(key);
    }
  }
  const localStorage = new MockStorage();

  class MockStorageEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.key = init.key ?? null;
      this.newValue = init.newValue ?? null;
      this.storageArea = init.storageArea ?? null;
      this.url = init.url ?? "";
    }
  }

  const bus = opts.channelBus || [];
  class MockBroadcastChannel {
    constructor(name) {
      this.name = name;
      this._onmessage = null;
      this._listeners = new Map();
      bus.push(this);
    }
    get onmessage() {
      return this._onmessage;
    }
    set onmessage(fn) {
      this._onmessage = fn;
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this._listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    postMessage(data) {
      for (const peer of bus) {
        if (peer === this || peer.name !== this.name) continue;
        const ev = { data, origin: url.origin, lastEventId: "", source: null, ports: [], target: peer, currentTarget: peer, type: "message" };
        if (typeof peer._onmessage === "function") peer._onmessage(ev);
        for (const fn of [...(peer._listeners.get("message") || [])]) fn(ev);
      }
    }
    close() {
      const idx = bus.indexOf(this);
      if (idx >= 0) bus.splice(idx, 1);
    }
  }

  const head = makeMockElement("head");
  head.isConnected = true;
  const body = makeMockElement("body");
  body.isConnected = true;
  const header = makeMockElement("div");
  header.className = "sidebar-header";
  header.isConnected = true;
  const spacer = opts.withHeaderSpacer === false ? null : makeMockElement("span");
  if (spacer) {
    spacer.className = "sidebar-header-spacer";
    spacer.isConnected = true;
    header.appendChild(spacer);
  }
  const newBtn = opts.withNewButton ? makeMockElement("button") : null;
  if (newBtn) {
    newBtn.className = "sidebar-new-button";
    newBtn.isConnected = true;
    header.appendChild(newBtn);
  }
  body.appendChild(header);

  const docElement = makeMockElement("html");
  docElement.isConnected = true;
  const doc = {
    visibilityState: "visible",
    documentElement: docElement,
    head,
    body,
    createElement: (tag) => makeMockElement(tag),
    getElementById: (id) => head._children.find((c) => c.id === id) ?? null,
    querySelector: (sel) => queryTree(body, sel),
    dispatchEvent(evt) {
      if (evt && evt.type === "visibilitychange") visibilityEvents += 1;
    },
  };
  const win = {
    location: {
      get origin() {
        return url.origin;
      },
      get href() {
        return url.href;
      },
      get search() {
        return url.search;
      },
      setSearch(next) {
        url.search = next;
      },
    },
    ...(opts.withStorage === false ? {} : { localStorage }),
    getComputedStyle: (el) => ({ display: el?._computedDisplay ?? "flex", visibility: "visible" }),
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener: (type, fn) => {
      const list = winListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent: (evt) => {
      if (evt && evt.type === "storage") storageEvents.push(evt);
      for (const fn of winListeners.get(evt?.type) || []) fn(evt);
      return true;
    },
    fetch: async (input, init) => {
      const target = typeof input === "string" ? input : input.url;
      const parsed = new URL(target, url.origin);
      const method = (init?.method || "GET").toUpperCase();
      if (opts.onFetch) opts.onFetch(method, parsed.pathname, init);
      if (returnBadJson) {
        return new Response("not-json", { status: 200, headers: { "content-type": "application/json" } });
      }
      if (parsed.pathname === "/api/sessions") {
        if (returnBadShape) return Response.json({ unexpected: true });
        return Response.json({
          sessions: activeSessions,
          sessionListVersion: 42,
          runningSessionIds: ["b1"],
          awaitingInputSessionIds: ["c1"],
        });
      }
      if (parsed.pathname === "/api/sessions/search") {
        return Response.json({
          results: [
            { session: { id: "a1", projectKey: "d:/proja", projectRoot: "D:\\projA" }, entryId: "ea" },
            { session: { id: "b1", projectKey: "d:/projb", projectRoot: "D:\\projB" }, entryId: "eb" },
            { session: { id: "a1-side" }, entryId: "ea-side" },
          ],
          truncated: false,
        });
      }
      if (parsed.pathname === "/api/sessions/ui-state") {
        if (method === "POST") lastPostBody = init?.body ?? null;
        return Response.json(fullUiState);
      }
      if (parsed.pathname === "/api/agent/running") {
        return Response.json({
          sessionListVersion: 42,
          sessionUiStateRevision: 10,
          runningSessionIds: ["a1", "b1"],
          awaitingInputSessionIds: ["c1"],
          subagentsActiveSessionIds: ["a1-side"],
        });
      }
      if (parsed.pathname.startsWith("/api/sessions/")) {
        return Response.json({ id: parsed.pathname.slice("/api/sessions/".length), ok: true });
      }
      return Response.json({ ok: true });
    },
  };

  const sandbox = {
    window: win,
    document: doc,
    URL,
    URLSearchParams,
    Headers,
    Response,
    WeakMap,
    Event: class Event {
      constructor(type) {
        this.type = type;
      }
    },
    ...(opts.withStorage === false ? {} : { Storage: MockStorage, StorageEvent: MockStorageEvent }),
    BroadcastChannel: MockBroadcastChannel,
    setTimeout,
    clearTimeout,
    console: {
      ...console,
      info: (...args) => infoLogs.push(args.join(" ")),
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(SIDEBAR_SCOPE_BRIDGE_SCRIPT, sandbox);
  // 幂等再装一次不应破坏已安装的桥
  vm.runInContext(SIDEBAR_SCOPE_BRIDGE_SCRIPT, sandbox);

  return {
    win,
    doc,
    sandbox,
    header,
    spacer,
    newBtn,
    body,
    localStorage,
    rawStorage,
    storageEvents: () => storageEvents,
    BroadcastChannel: MockBroadcastChannel,
    setSessions: (next) => { activeSessions = next; },
    infoLogs: () => infoLogs,
    run: (code) => vm.runInContext(code, sandbox),
    visibilityEvents: () => visibilityEvents,
    lastPostBody: () => lastPostBody,
    setBadJson: (v) => { returnBadJson = v; },
    setBadShape: (v) => { returnBadShape = v; },
  };
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---- 1. all 模式全量透传 ---- */
{
  const h = createHarness("http://127.0.0.1:30141/");
  const res = await h.win.fetch("/api/sessions");
  const data = await res.json();
  check("all 模式返回完整 sessions", data.sessions.length === fullSessions.length && data.sessionListVersion === 42);
  const state = JSON.parse(h.run(SIDEBAR_SCOPE_READ_SCRIPT));
  check("桥状态已记录 wrapped=true 与 sessionsApi=true", state.wrapped && state.compat.sessionsApi && state.folders.length === 3);
}

/* ---- 2. folder 模式过滤 sessions / search / ui-state / running 版本偏移 ---- */
{
  const h = createHarness("http://127.0.0.1:30141/");
  await h.win.fetch("/api/sessions");
  await h.win.fetch("/api/sessions/ui-state");
  const beforeVis = h.visibilityEvents();
  h.run(buildSetSidebarScopeScript({ mode: "folder", folderKey: "d:/proja", folderRoot: "D:\\projA", folderName: "Project Alpha" }));
  check("切到 folder 模式触发 visibilitychange 无刷新重绘", h.visibilityEvents() === beforeVis + 1);

  const sessData = await (await h.win.fetch("/api/sessions?summary=1")).json();
  check(
    "folder=A 只返回 A 的会话（含 side chat）并偏移版本",
    sessData.sessions.map((s) => s.id).join(",") === "a1,a1-side,a2-arch" && sessData.sessionListVersion > 42,
    JSON.stringify(sessData),
  );

  const searchData = await (await h.win.fetch("/api/sessions/search?q=test")).json();
  check("folder=A 搜索结果同步过滤（含 catalogBySession 兜底）", searchData.results.map((r) => r.entryId).join(",") === "ea,ea-side");

  const uiData = await (await h.win.fetch("/api/sessions/ui-state")).json();
  check(
    "folder=A ui-state 仅过滤非目标置顶空项目，保留 sessions 并偏移 revision",
    Object.keys(uiData.state.projects).join(",") === "d:/proja" &&
      uiData.state.sessions.b1.pinnedAt === 300 &&
      uiData.state.revision > 10,
    JSON.stringify(uiData),
  );

  const postBody = JSON.stringify({ action: "pin-session", sessionId: "a1", pinned: true });
  await h.win.fetch("/api/sessions/ui-state", { method: "POST", body: postBody, headers: { "content-type": "application/json" } });
  check("POST /api/sessions/ui-state 请求体 100% 原样透传", h.lastPostBody() === postBody);

  const runData = await (await h.win.fetch("/api/agent/running")).json();
  check(
    "/api/agent/running 绝不过滤运行/等待/子代理数组，只偏移版本",
    runData.runningSessionIds.join(",") === "a1,b1" &&
      runData.awaitingInputSessionIds.join(",") === "c1" &&
      runData.subagentsActiveSessionIds.join(",") === "a1-side" &&
      runData.sessionListVersion > 42 &&
      runData.sessionUiStateRevision > 10,
    JSON.stringify(runData),
  );

  // 空文件夹无归档：验证过滤结果为空
  h.run(buildSetSidebarScopeScript({ mode: "folder", folderKey: "d:/projc", folderRoot: "D:\\projC" }));
  const cData = await (await h.win.fetch("/api/sessions")).json();
  check("项目 C 无归档/置顶会话，过滤后只剩 c1", cData.sessions.map((s) => s.id).join(",") === "c1");
}

/* ---- 3. current 模式随 URL 切换，空白 / 回退全量 ---- */
{
  const h = createHarness("http://127.0.0.1:30141/");
  h.run(buildSetSidebarScopeScript({ mode: "current" }));
  const blankData = await (await h.win.fetch("/api/sessions")).json();
  check("current 模式空白 / 安全回退全量", blankData.sessions.length === fullSessions.length);

  h.win.location.setSearch("?session=b1");
  h.run(SIDEBAR_SCOPE_NOTIFY_NAV_SCRIPT);
  const bData = await (await h.win.fetch("/api/sessions")).json();
  check("current 模式随 ?session=b1 切换到 projB", bData.sessions.map((s) => s.id).join(",") === "b1");

  h.win.location.setSearch("?cwd=" + encodeURIComponent("D:\\projC\\"));
  h.run(SIDEBAR_SCOPE_NOTIFY_NAV_SCRIPT);
  const cData = await (await h.win.fetch("/api/sessions")).json();
  check("current 模式随 ?cwd=projC 切换到 projC", cData.sessions.map((s) => s.id).join(",") === "c1");
}

/* ---- 4. 冷启动跨项目首帧守卫 ---- */
{
  const h = createHarness("http://127.0.0.1:30141/?session=b1");
  h.run(buildSetSidebarScopeScript({ mode: "folder", folderKey: "d:/proja", folderRoot: "D:\\projA" }));
  const first = await (await h.win.fetch("/api/sessions")).json();
  check(
    "冷启动跨项目 ?session=b1 + folder=A 时首帧临时放行 b1",
    first.sessions.some((s) => s.id === "b1") && first.sessions.some((s) => s.id === "a1"),
    JSON.stringify(first.sessions.map((s) => s.id)),
  );
  const beforeVis = h.visibilityEvents();
  await h.win.fetch("/api/sessions/b1");
  await delay(120);
  check("GET /api/sessions/b1 完成后自动触发重绘收紧侧栏", h.visibilityEvents() === beforeVis + 1);
  const second = await (await h.win.fetch("/api/sessions")).json();
  check(
    "解除守卫后侧栏收紧到 projA（不含 b1）",
    second.sessions.map((s) => s.id).join(",") === "a1,a1-side,a2-arch",
    JSON.stringify(second.sessions.map((s) => s.id)),
  );
}

/* ---- 5. 异常响应安全透传 ---- */
{
  const h = createHarness("http://127.0.0.1:30141/");
  h.run(buildSetSidebarScopeScript({ mode: "folder", folderKey: "d:/proja", folderRoot: "D:\\projA" }));
  h.setBadJson(true);
  const text = await (await h.win.fetch("/api/sessions")).text();
  check("异常 JSON 原样返回，不抛错", text === "not-json");
  h.setBadJson(false);
  h.setBadShape(true);
  const shape = await (await h.win.fetch("/api/sessions")).json();
  check("非预期结构原样返回，不抛错", shape.unexpected === true);
}

/* ---- 6. 侧栏头部 .sidebar-header-spacer 挂载与交互信号 ---- */
{
  const h = createHarness("http://127.0.0.1:30141/");
  const btn = h.spacer?.querySelector(".pi-desktop-scope-btn");
  check("按钮已自动挂载到 .sidebar-header-spacer 且默认显示「全部」", Boolean(btn) && btn.querySelector(".pi-desktop-scope-label").textContent === "全部");

  await h.win.fetch("/api/sessions");
  await h.win.fetch("/api/sessions/ui-state");
  h.run(buildSetSidebarScopeScript({ mode: "folder", folderKey: "d:/proja", folderRoot: "D:\\projA", folderName: "Project Alpha" }));
  check(
    "切到 folder 后按钮只显示项目名且无 is-on 选中态",
    btn.querySelector(".pi-desktop-scope-label").textContent === "Project Alpha" && !btn.classList.contains("is-on"),
  );

  h.win.location.setSearch("?session=b1");
  h.run(buildSetSidebarScopeScript({ mode: "current" }));
  check(
    "切到 current 后按钮只显示当前项目名",
    btn.querySelector(".pi-desktop-scope-label").textContent === "projB" && !btn.classList.contains("is-on"),
  );

  btn.dispatch("click", { preventDefault() {}, stopPropagation() {} });
  const pop = h.body._children.find((c) => c?.classList?.contains?.("pi-desktop-scope-popover"));
  check("单击打开页面内下拉面板 .pi-desktop-scope-popover", Boolean(pop));
  const collectItems = (node, out = []) => {
    if (!node || !Array.isArray(node._children)) return out;
    for (const c of node._children) {
      if (c?.classList?.contains?.("pi-desktop-scope-item")) out.push(c);
      collectItems(c, out);
    }
    return out;
  };
  const popItems = collectItems(pop);
  const selectedItems = popItems.filter((item) => item.classList.contains("is-selected"));
  check(
    "下拉面板严格单选（仅 1 项带 is-selected，无双选）",
    selectedItems.length === 1,
    `selected=${selectedItems.length}`,
  );
  const projAItem = popItems.find((item) => item._children.some((c) => c.textContent === "Project Alpha"));
  check("下拉面板包含 Project Alpha 项目项", Boolean(projAItem));
  projAItem.dispatch("click", { preventDefault() {}, stopPropagation() {} });
  const setLog = h.infoLogs().find((line) => line.startsWith(SIDEBAR_SCOPE_ACTION_PREFIX) && line.includes('"action":"set"'));
  check(
    "点击项目项关闭面板、切换文案并发射 set 信号",
    !h.body._children.some((c) => c?.classList?.contains?.("pi-desktop-scope-popover")) &&
      btn.querySelector(".pi-desktop-scope-label").textContent === "Project Alpha" &&
      Boolean(setLog),
    setLog,
  );

  btn.dispatch("contextmenu", { preventDefault() {}, stopPropagation() {} });
  const toggleLog = h.infoLogs().find((line) => line.startsWith(SIDEBAR_SCOPE_ACTION_PREFIX) && line.includes('"action":"toggle"'));
  check("右键触发 toggle 快速切换信号", Boolean(toggleLog), toggleLog);

  // 样式校验：启用 container-type:inline-size 响应式收折，漏斗 1px，英文上移 1.5px
  check(
    "注入样式支持窄栏 container query、漏斗 translateY(1px)、英文 translateY(-1.5px)",
    SIDEBAR_SCOPE_BRIDGE_SCRIPT.includes("container-type:inline-size") &&
      SIDEBAR_SCOPE_BRIDGE_SCRIPT.includes("border-top:2px solid transparent") &&
      SIDEBAR_SCOPE_BRIDGE_SCRIPT.includes("translateY(1px)") &&
      SIDEBAR_SCOPE_BRIDGE_SCRIPT.includes("translateY(-1.5px)"),
  );
  check(
    "标签页布局样式保持 spacer 隐藏、备用按钮左去重/右分隔线对齐、四图标统一且窄栏等比收折",
    SIDEBAR_SCOPE_BRIDGE_SCRIPT.includes(".sidebar-tabs-list+.sidebar-header-spacer.pi-desktop-scope-host{display:none;}") &&
      SIDEBAR_SCOPE_BRIDGE_SCRIPT.includes(
        ".pi-desktop-scope-fallback-host .pi-desktop-scope-btn{width:100%;max-width:var(--top-bar-height);padding:0;gap:0;border-left:0;border-right:1px solid var(--border);}",
      ) &&
      SIDEBAR_SCOPE_BRIDGE_SCRIPT.includes(".sidebar-header:has(>.pi-desktop-scope-fallback-host) .sidebar-new-button") &&
      SIDEBAR_SCOPE_BRIDGE_SCRIPT.includes("width:clamp(28px,16.66%,var(--top-bar-height))"),
  );
  check(
    "文件栏在下布局窄栏保留漏斗、修正 caret 选择器权重并等宽 30px",
    !SIDEBAR_SCOPE_BRIDGE_SCRIPT.includes("max-width:23px") &&
      SIDEBAR_SCOPE_BRIDGE_SCRIPT.includes(".pi-desktop-scope-btn .pi-desktop-scope-caret{display:none;}") &&
      SIDEBAR_SCOPE_BRIDGE_SCRIPT.includes('.sidebar-header[data-fit="2"]:has(>.sidebar-brand) .pi-desktop-scope-btn') &&
      SIDEBAR_SCOPE_BRIDGE_SCRIPT.includes("width:30px;max-width:30px;"),
  );

  // 无 .sidebar-header-spacer 时安全降级，fetch 过滤仍正常工作
  const hNoAnchor = createHarness("http://127.0.0.1:30141/", { withHeaderSpacer: false });
  hNoAnchor.run(buildSetSidebarScopeScript({ mode: "folder", folderKey: "d:/proja", folderRoot: "D:\\projA" }));
  const filtered = await (await hNoAnchor.win.fetch("/api/sessions")).json();
  const state = JSON.parse(hNoAnchor.run(SIDEBAR_SCOPE_READ_SCRIPT));
  check(
    "缺少 .sidebar-header-spacer 时不抛错且过滤照常生效",
    state.compat.headerAnchor === false && filtered.sessions.map((s) => s.id).join(",") === "a1,a1-side,a2-arch",
  );

  // 首次 /api/sessions 发射 state 信号
  const stateLog = hNoAnchor.infoLogs().find((line) => line.startsWith(SIDEBAR_SCOPE_ACTION_PREFIX) && line.includes('"action":"state"'));
  check("首次 /api/sessions 发射 state 就绪信号", Boolean(stateLog), stateLog);
}

/* ---- 7. P0-① 未读标记保护层（写入合并 / 跨页签删除不复活 / 回灌 / 降级） ---- */
{
  const UNREAD_KEY = "pi-web:unread-session-ids";
  const h = createHarness("http://127.0.0.1:30141/");
  h.rawStorage.set(UNREAD_KEY, JSON.stringify({ a1: 10, b1: 20, c1: 30, gone: 40 }));
  h.run(buildSetSidebarScopeScript({ mode: "folder", folderKey: "d:/proja", folderRoot: "D:\\projA" }));
  await h.win.fetch("/api/sessions");

  // 上游裁剪后写回仅剩 a1：被隐藏的 b1/c1 保留，已删除的 gone 不保留
  h.win.localStorage.setItem(UNREAD_KEY, JSON.stringify({ a1: 10 }));
  const afterMerge = JSON.parse(h.rawStorage.get(UNREAD_KEY));
  check(
    "folder=A 写入裁剪后保留 b1/c1 未读，且不保护已删除会话 gone",
    afterMerge.a1 === 10 && afterMerge.b1 === 20 && afterMerge.c1 === 30 && afterMerge.gone === undefined,
    JSON.stringify(afterMerge),
  );

  // 另一页签将 b1 标记已读（直接从存储移除）：本页签下次写入不会复活 b1
  h.rawStorage.set(UNREAD_KEY, JSON.stringify({ a1: 10, c1: 30 }));
  h.win.localStorage.setItem(UNREAD_KEY, JSON.stringify({ a1: 10 }));
  const afterReadElsewhere = JSON.parse(h.rawStorage.get(UNREAD_KEY));
  check(
    "另一页签已读 b1 后不会复活 b1",
    afterReadElsewhere.b1 === undefined && afterReadElsewhere.c1 === 30,
    JSON.stringify(afterReadElsewhere),
  );

  // removeItem 在存在受保护项时改为写回受保护项
  h.win.localStorage.removeItem(UNREAD_KEY);
  const afterRemove = JSON.parse(h.rawStorage.get(UNREAD_KEY));
  check("有受保护未读时 removeItem 保留 c1", afterRemove.c1 === 30 && afterRemove.a1 === undefined, JSON.stringify(afterRemove));

  // 切回 all 触发合成 StorageEvent 回灌；在下次 /api/sessions 前仍保护旧 hiddenIds
  h.rawStorage.set(UNREAD_KEY, JSON.stringify({ a1: 10, c1: 30 }));
  const beforeStorageEv = h.storageEvents().length;
  h.run(buildSetSidebarScopeScript({ mode: "all" }));
  const latestEv = h.storageEvents()[h.storageEvents().length - 1];
  check(
    "切回 all 派发合成 StorageEvent 回灌完整未读",
    h.storageEvents().length === beforeStorageEv + 1 && latestEv.key === UNREAD_KEY && JSON.parse(latestEv.newValue).c1 === 30,
  );
  h.win.localStorage.setItem(UNREAD_KEY, JSON.stringify({ a1: 10 }));
  check("在 all 的 /api/sessions 返回前仍保护 c1", JSON.parse(h.rawStorage.get(UNREAD_KEY)).c1 === 30);

  await h.win.fetch("/api/sessions");
  h.win.localStorage.setItem(UNREAD_KEY, JSON.stringify({ a1: 10 }));
  check("all 模式 /api/sessions 返回后写入完全透传", JSON.parse(h.rawStorage.get(UNREAD_KEY)).c1 === undefined);
  h.win.localStorage.removeItem(UNREAD_KEY);
  check("all 模式 removeItem 正常删除", !h.rawStorage.has(UNREAD_KEY));

  // 缺少 Storage 时安全降级为不过滤 /api/sessions，避免误删未读
  const hNoStorage = createHarness("http://127.0.0.1:30141/", { withStorage: false });
  hNoStorage.run(buildSetSidebarScopeScript({ mode: "folder", folderKey: "d:/proja", folderRoot: "D:\\projA" }));
  const degradedRes = await (await hNoStorage.win.fetch("/api/sessions")).json();
  const degradedState = JSON.parse(hNoStorage.run(SIDEBAR_SCOPE_READ_SCRIPT));
  check(
    "未读保护层安装失败时 unreadGuard=false 且安全降级回全量列表",
    degradedState.compat.unreadGuard === false && degradedRes.sessions.length === fullSessions.length,
  );
}

/* ---- 8. P0-③ BroadcastChannel revision 偏移转换 ---- */
{
  const channelBus = [];
  const h1 = createHarness("http://127.0.0.1:30141/", { channelBus });
  const h2 = createHarness("http://127.0.0.1:30141/", { channelBus });
  // 将 h1 推进到 epoch=2
  h1.run(buildSetSidebarScopeScript({ mode: "folder", folderKey: "d:/proja", folderRoot: "D:\\projA" }));
  h1.run(buildSetSidebarScopeScript({ mode: "folder", folderKey: "d:/projb", folderRoot: "D:\\projB" }));

  const ch1 = new h1.BroadcastChannel("pi-web:session-ui-state");
  const ch2 = new h2.BroadcastChannel("pi-web:session-ui-state");
  const gotOnH1 = [];
  const gotOnH2Msg = [];
  const gotOnH2Add = [];
  ch1.onmessage = (ev) => gotOnH1.push(ev.data.revision);
  ch2.onmessage = (ev) => gotOnH2Msg.push(ev.data.revision);
  const addFn = (ev) => gotOnH2Add.push(ev.data.revision);
  ch2.addEventListener("message", addFn);

  ch1.postMessage({ revision: 200010 });
  ch2.postMessage({ revision: 12 });
  check(
    "BroadcastChannel 双向换算为原始/本页签 revision 空间",
    gotOnH2Msg[0] === 10 && gotOnH2Add[0] === 10 && gotOnH1[0] === 200012,
    JSON.stringify({ gotOnH2Msg, gotOnH2Add, gotOnH1 }),
  );
  ch2.removeEventListener("message", addFn);
  ch1.postMessage({ revision: 200013 });
  check("removeEventListener 正确摘除包装后的监听", gotOnH2Add.length === 1 && gotOnH2Msg[1] === 13);

  const other1 = new h1.BroadcastChannel("unrelated");
  const other2 = new h2.BroadcastChannel("unrelated");
  let otherVal = null;
  other2.onmessage = (ev) => { otherVal = ev.data.revision; };
  other1.postMessage({ revision: 999 });
  check("非 ui-state 频道消息完全透传", otherVal === 999, String(otherVal));
}

/* ---- 9. P1-② 方案 A 备用锚点与真实可见性检测 ---- */
{
  const h = createHarness("http://127.0.0.1:30141/", { withNewButton: true });
  h.spacer._computedDisplay = "none";
  const st1 = JSON.parse(h.run(SIDEBAR_SCOPE_READ_SCRIPT));
  const fallbackHost = h.header._children.find((c) => c.classList?.contains?.("pi-desktop-scope-fallback-host"));
  check(
    "spacer 隐藏时在 .sidebar-new-button 前插入备用宿主且 headerAnchor=true",
    st1.compat.headerAnchor === true &&
      Boolean(fallbackHost) &&
      fallbackHost.nextSibling === h.newBtn &&
      Boolean(fallbackHost.querySelector(".pi-desktop-scope-btn")),
    JSON.stringify(st1.compat),
  );

  h.spacer._computedDisplay = "flex";
  const st2 = JSON.parse(h.run(SIDEBAR_SCOPE_READ_SCRIPT));
  check(
    "spacer 恢复可见后迁回按钮并移除备用宿主",
    st2.compat.headerAnchor === true &&
      !h.header._children.some((c) => c.classList?.contains?.("pi-desktop-scope-fallback-host")) &&
      Boolean(h.spacer.querySelector(".pi-desktop-scope-btn")),
  );
}

/* ---- 10. P2-⑨ 深层父子链 (>4层) 完整保留 ---- */
{
  const deepSessions = [
    { id: "n0", projectKey: "d:/proja", projectRoot: "D:\\projA" },
    { id: "n1", cwd: "d:/tmp", relation: { kind: "subagent", parentSessionId: "n0" } },
    { id: "n2", cwd: "d:/tmp", relation: { kind: "subagent", parentSessionId: "n1" } },
    { id: "n3", cwd: "d:/tmp", relation: { kind: "subagent", parentSessionId: "n2" } },
    { id: "n4", cwd: "d:/tmp", relation: { kind: "subagent", parentSessionId: "n3" } },
    { id: "n5", cwd: "d:/tmp", relation: { kind: "subagent", parentSessionId: "n4" } },
    { id: "n6", cwd: "d:/tmp", relation: { kind: "side", parentSessionId: "n5" } },
    { id: "other", projectKey: "d:/projb", projectRoot: "D:\\projB" },
  ];
  const h = createHarness("http://127.0.0.1:30141/", { sessions: deepSessions });
  h.run(buildSetSidebarScopeScript({ mode: "folder", folderKey: "d:/proja", folderRoot: "D:\\projA" }));
  const res = await (await h.win.fetch("/api/sessions")).json();
  check(
    "超过 4 层的子代理/side chat 链完整保留",
    res.sessions.map((s) => s.id).join(",") === "n0,n1,n2,n3,n4,n5,n6",
    JSON.stringify(res.sessions.map((s) => s.id)),
  );
}

/* ---- 11. PLAN-05 Phase 1：助手页签 locked 锁定 + # 选择器无损放行 + 未读保护 ---- */
{
  const UNREAD_KEY = "pi-web:unread-session-ids";
  const sessionsWithAssistant = [
    { id: "asst-main", projectKey: "d:/data/assistant-workspace", projectRoot: "D:\\data\\assistant-workspace", cwd: "D:\\data\\assistant-workspace" },
    { id: "gen-1", projectKey: "d:/data/assistant-tasks/general", projectRoot: "D:\\data\\assistant-tasks\\general", cwd: "D:\\data\\assistant-tasks\\general" },
    { id: "big-1", projectKey: "d:/data/assistant-tasks/20261226-refactor", projectRoot: "D:\\data\\assistant-tasks\\20261226-refactor", cwd: "D:\\data\\assistant-tasks\\20261226-refactor" },
    { id: "proj-a", projectKey: "d:/proja", projectRoot: "D:\\projA", cwd: "D:\\projA" },
  ];
  const h = createHarness("http://127.0.0.1:30141/", { sessions: sessionsWithAssistant });
  h.rawStorage.set(UNREAD_KEY, JSON.stringify({ "asst-main": 10, "proj-a": 20 }));
  h.run(buildSetSidebarScopeScript({
    mode: "folder",
    folderKey: "D:\\data\\assistant-workspace",
    folderRoot: "D:\\data\\assistant-workspace",
    folderName: "助手",
    locked: true,
  }));

  const btn = h.spacer?.querySelector(".pi-desktop-scope-btn");
  check("locked=true 禁用筛选按钮且带 is-locked 类", btn.disabled === true && btn.classList.contains("is-locked"));
  const injectedStyle = h.doc.getElementById("pi-desktop-scope-style")?.textContent ?? "";
  check(
    "locked=true 在根节点标记 pi-desktop-scope-locked 并注入隐藏 footer-open 规则",
    h.doc.documentElement.classList.contains("pi-desktop-scope-locked") &&
      injectedStyle.includes('.pi-desktop-scope-locked .session-tree-row[data-row-key="footer-open"]{display:none !important;}'),
    injectedStyle.slice(-140),
  );
  const beforeLogs = h.infoLogs().length;
  btn.dispatch("click", { preventDefault() {}, stopPropagation() {} });
  btn.dispatch("contextmenu", { preventDefault() {}, stopPropagation() {} });
  check(
    "locked=true 阻止弹出下拉菜单与右键 toggle 切换",
    !h.body._children.some((c) => c?.classList?.contains?.("pi-desktop-scope-popover")) &&
      !h.infoLogs().slice(beforeLogs).some((l) => l.includes('"action":"toggle"')),
  );

  // 侧栏列表请求（cache: no-store）仍严格只看 assistant-workspace
  const sidebarData = await (await h.win.fetch("/api/sessions", { cache: "no-store" })).json();
  check(
    "locked=true 侧栏请求（no-store）严格过滤只看助手目录",
    sidebarData.sessions.map((s) => s.id).join(",") === "asst-main",
    JSON.stringify(sidebarData.sessions.map((s) => s.id)),
  );

  // # 会话引用选择器发出的纯 fetch("/api/sessions")：放行全量列表、不偏移版本、不清空 hiddenSessionIds
  const refData = await (await h.win.fetch("/api/sessions")).json();
  check(
    "locked=true 纯 fetch('/api/sessions') 放行全量会话且不偏移 sessionListVersion",
    refData.sessions.length === sessionsWithAssistant.length && refData.sessionListVersion === 42,
    JSON.stringify({ count: refData.sessions.length, ver: refData.sessionListVersion }),
  );
  // 立即模拟上游裁剪写回未读集合：被隐藏的 proj-a 仍必须受到保护！
  h.win.localStorage.setItem(UNREAD_KEY, JSON.stringify({ "asst-main": 10 }));
  const savedUnread = JSON.parse(h.rawStorage.get(UNREAD_KEY));
  check(
    "# 选择器全量放行后未读保护集合未被清空（proj-a 仍在）",
    savedUnread["proj-a"] === 20,
    JSON.stringify(savedUnread),
  );

  // 助手页签带 extraRoots: [assistant-tasks] 时，侧栏可见主目录 + 全部任务组，且仍隔离普通项目
  const hExtra = createHarness("http://127.0.0.1:30141/", { sessions: sessionsWithAssistant });
  hExtra.rawStorage.set(UNREAD_KEY, JSON.stringify({ "asst-main": 10, "proj-a": 20 }));
  hExtra.run(buildSetSidebarScopeScript({
    mode: "folder",
    folderKey: "D:\\data\\assistant-workspace",
    folderRoot: "D:\\data\\assistant-workspace",
    folderName: "助手",
    locked: true,
    extraRoots: ["D:\\data\\assistant-tasks"],
  }));
  const extraSidebarData = await (await hExtra.win.fetch("/api/sessions", { cache: "no-store" })).json();
  check(
    "locked=true + extraRoots 同时展示助手目录与 assistant-tasks 下所有 Worker，排除普通项目",
    extraSidebarData.sessions.map((s) => s.id).join(",") === "asst-main,gen-1,big-1",
    JSON.stringify(extraSidebarData.sessions.map((s) => s.id)),
  );
  const extraUiData = await (await hExtra.win.fetch("/api/sessions/ui-state")).json();
  const extraOrder = extraUiData.state.projectOrder ?? [];
  check(
    "locked=true + extraRoots 在 ui-state.projectOrder 中强制将助手主目录置顶，任务组排在其后且不含普通项目",
    extraOrder.length === 3 &&
      extraOrder[0] === "d:/data/assistant-workspace" &&
      extraOrder.includes("d:/data/assistant-tasks/general") &&
      extraOrder.includes("d:/data/assistant-tasks/20261226-refactor") &&
      !extraOrder.includes("d:/proja"),
    JSON.stringify(extraOrder),
  );
  // 切换为 unlocked 后根节点类应移除
  hExtra.run(buildSetSidebarScopeScript({ mode: "all" }));
  check(
    "切回 all 模式后移除 pi-desktop-scope-locked 类",
    !hExtra.doc.documentElement.classList.contains("pi-desktop-scope-locked"),
  );

  // 普通页签 all 模式 excludedRoots 反向隐藏助手与通用任务目录，但不误杀独立大任务组
  const hNormal = createHarness("http://127.0.0.1:30141/", { sessions: sessionsWithAssistant });
  hNormal.run(buildSetSidebarScopeScript({
    mode: "all",
    excludedRoots: ["D:\\data\\assistant-workspace", "D:\\data\\assistant-tasks\\general"],
  }));
  const normalData = await (await hNormal.win.fetch("/api/sessions", { cache: "no-store" })).json();
  check(
    "普通页签 excludedRoots 隐藏 assistant-workspace 与 general，保留独立大任务组与普通项目",
    normalData.sessions.map((s) => s.id).join(",") === "big-1,proj-a",
    JSON.stringify(normalData.sessions.map((s) => s.id)),
  );
  const normalState = JSON.parse(hNormal.run(SIDEBAR_SCOPE_READ_SCRIPT));
  check(
    "普通页签下拉列表 folders 同步隐藏 excludedRoots",
    !normalState.folders.some((f) => f.key.includes("assistant-workspace") || f.key.includes("general")) &&
      normalState.folders.some((f) => f.key.includes("20261226-refactor")),
    JSON.stringify(normalState.folders),
  );
}

if (failed) process.exit(1);
console.log("左侧对话分组筛选桥检查通过");
