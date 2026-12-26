/**
 * 左侧对话分组按文件夹筛选（PLAN-04）页面注入桥（独立模块，不修改 pi-web 上游）。
 *
 * 设计要点：
 *  - 所有脚本使用 String.raw，内部不使用模板字符串；
 *  - 幂等安装到 window.__piDesktopSidebarScope，只做只读 fetch 响应过滤；
 *  - 绝不修改任何请求体，写操作（如置顶/归档 POST /api/sessions/ui-state）100% 透传；
 *  - 绝不过滤 /api/agent/running 的 runningSessionIds / awaitingInputSessionIds /
 *    subagentsActiveSessionIds，只按 epoch 偏移版本字段触发上游无刷新重绘；
 *  - 任何 JSON 解析或结构异常均原样返回原始 Response，不影响 pi-web 原生功能；
 *  - 未读标记保护层：仅针对 localStorage["pi-web:unread-session-ids"] 包装
 *    Storage.prototype.setItem/removeItem，保留被筛选隐藏会话的未读项并在切换时
 *    通过合成 StorageEvent 回灌；包装失败时安全降级为 /api/sessions 全量透传；
 *  - 跨页签频道换算：在 BroadcastChannel("pi-web:session-ui-state") 边界还原/叠加
 *    revision 偏移，避免不同页签 epoch 导致连锁重拉；
 *  - 冷启动恢复跨项目 URL 时临时放行 bootSessionId，待 GET /api/sessions/<id> 完成后
 *    自动解除并收紧侧栏，避免 sidebar.sessionNotFound。
 */

import type { SidebarFolderInfo, SidebarScope } from "../../shared/types.ts";

export const SIDEBAR_SCOPE_ACTION_PREFIX = "__PI_WEB_DESKTOP_SCOPE_ACTION__:";

export interface SidebarScopeBridgeCompat {
  installed: boolean;
  wrapped: boolean;
  sessionsApi: boolean;
  uiStateApi: boolean;
  searchApi: boolean;
  headerAnchor?: boolean;
  unreadGuard?: boolean;
  channelGuard?: boolean;
  error: string | null;
}

export interface SidebarScopeBridgeState {
  installed: boolean;
  wrapped: boolean;
  mode: SidebarScope["mode"];
  currentFolder: SidebarFolderInfo | null;
  resolvedTarget: SidebarFolderInfo | null;
  folders: SidebarFolderInfo[];
  compat: SidebarScopeBridgeCompat;
}

export const SIDEBAR_SCOPE_BRIDGE_SCRIPT = String.raw`(() => {
  if (window.__piDesktopSidebarScope) return;

  var OFFSET_STEP = 100000;
  var UNREAD_KEY = "pi-web:unread-session-ids";
  var UI_STATE_CHANNEL = "pi-web:session-ui-state";
  var RESERVED_SESSION_SEGMENTS = {
    "ui-state": true,
    "search": true,
    "stats": true,
    "delete": true
  };

  var config = { mode: "all", folderKey: "", folderRoot: "", folderName: "", locked: false, extraRoots: [], excludedRoots: [] };
  var epoch = 0;
  var catalogBySession = Object.create(null);
  var foldersByKey = Object.create(null);
  var projectNamesByKey = Object.create(null);
  var lastCurrentTargetSig = "";
  var bootSessionId = null;
  var bootHydrated = true;
  var bootIncludedMismatch = false;
  var bootReleaseTimer = null;
  var hiddenSessionIds = Object.create(null);
  var hiddenSessionCount = 0;
  var unreadGuardInstalled = false;
  var origStorageGet = null;
  var firstSessionsSignaled = false;
  var lastStateSignalSig = "";
  var stateSignalTimer = null;

  var compat = {
    installed: true,
    wrapped: false,
    sessionsApi: false,
    uiStateApi: false,
    searchApi: false,
    headerAnchor: false,
    unreadGuard: false,
    channelGuard: true,
    error: null
  };
  var scopeBtn = null;
  var scopeLabelEl = null;
  var headerObserver = null;
  var popoverEl = null;
  var popoverCleanup = null;

  try {
    bootSessionId = new URLSearchParams(window.location.search).get("session") || null;
    bootHydrated = !bootSessionId;
  } catch (e) {
    bootSessionId = null;
    bootHydrated = true;
  }

  function normPath(raw) {
    if (typeof raw !== "string") return "";
    var value = raw.trim();
    if (!value) return "";
    value = value.split("\\").join("/");
    if (value.indexOf("//") === 0) {
      value = "//" + value.slice(2).replace(/\/+/g, "/");
    } else {
      value = value.replace(/\/+/g, "/");
    }
    var isWinAbs = /^[a-zA-Z]:\//.test(value) || /^[a-zA-Z]:$/.test(value);
    if (isWinAbs && value.length === 2) value += "/";
    while (value.length > 1 && value.charAt(value.length - 1) === "/") {
      if (/^[a-zA-Z]:\/$/.test(value)) break;
      value = value.slice(0, -1);
    }
    if (isWinAbs || value.indexOf("//") === 0) value = value.toLowerCase();
    return value;
  }

  function baseName(raw) {
    if (typeof raw !== "string") return "";
    var cleaned = raw.trim().split("\\").join("/");
    while (cleaned.length > 1 && cleaned.charAt(cleaned.length - 1) === "/") {
      if (/^[a-zA-Z]:\/$/.test(cleaned)) break;
      cleaned = cleaned.slice(0, -1);
    }
    if (!cleaned) return raw.trim();
    if (/^[a-zA-Z]:$/.test(cleaned)) return cleaned + "/";
    var idx = cleaned.lastIndexOf("/");
    var name = idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
    return name || cleaned;
  }

  function folderNameFor(key, root) {
    var custom = projectNamesByKey[key];
    if (typeof custom === "string" && custom.trim()) return custom.trim();
    return baseName(root || key);
  }

  function matchesPrimaryTarget(candKey, candRoot, target) {
    if (!target) return false;
    var tKey = typeof target.key === "string" ? target.key.trim() : "";
    var tRoot = normPath(target.root || tKey);
    var cKey = typeof candKey === "string" ? candKey.trim() : "";
    var cRoot = normPath(candRoot || "");
    if (tKey && cKey && normPath(tKey) === normPath(cKey)) return true;
    if (tRoot && cRoot && tRoot === cRoot) return true;
    if (tRoot && cKey && tRoot === normPath(cKey)) return true;
    if (tKey && cRoot && normPath(tKey) === cRoot) return true;
    return false;
  }

  function matchesTarget(candKey, candRoot, target) {
    if (!target) return false;
    if (matchesPrimaryTarget(candKey, candRoot, target)) return true;
    var cKey = typeof candKey === "string" ? candKey.trim() : "";
    var cRoot = normPath(candRoot || "");
    if (config.mode === "folder" && Array.isArray(config.extraRoots) && config.extraRoots.length > 0) {
      for (var i = 0; i < config.extraRoots.length; i += 1) {
        var ex = config.extraRoots[i];
        var prefix = ex.charAt(ex.length - 1) === "/" ? ex : ex + "/";
        if (cRoot && (cRoot === ex || cRoot.indexOf(prefix) === 0)) return true;
        if (cKey && (cKey === ex || cKey.indexOf(prefix) === 0)) return true;
      }
    }
    return false;
  }

  function normExcludedList(raw) {
    if (!Array.isArray(raw)) return [];
    var seen = Object.create(null);
    var out = [];
    for (var i = 0; i < raw.length; i += 1) {
      var n = normPath(raw[i]);
      if (n && !seen[n]) {
        seen[n] = true;
        out.push(n);
      }
    }
    out.sort();
    return out;
  }

  function isExcludedPath(candKey, candRoot) {
    var list = config.excludedRoots;
    if (!list || list.length === 0) return false;
    var cKey = normPath(candKey || "");
    var cRoot = normPath(candRoot || "");
    for (var i = 0; i < list.length; i += 1) {
      var ex = list[i];
      var prefix = ex.charAt(ex.length - 1) === "/" ? ex : ex + "/";
      if (cRoot && (cRoot === ex || cRoot.indexOf(prefix) === 0)) return true;
      if (cKey && (cKey === ex || cKey.indexOf(prefix) === 0)) return true;
    }
    return false;
  }

  function hasActiveExclusion() {
    return config.mode === "all" && Array.isArray(config.excludedRoots) && config.excludedRoots.length > 0;
  }

  function filterRuleSignature() {
    var target = resolveTarget();
    var targetSig = targetSignature(target);
    var lockSig = config.locked ? "1" : "0";
    var extraSig = config.mode === "folder" && Array.isArray(config.extraRoots) ? config.extraRoots.join("|") : "";
    var exclSig = hasActiveExclusion() ? config.excludedRoots.join("|") : "";
    return config.mode + "#" + targetSig + "#" + lockSig + "#" + extraSig + "#" + exclSig;
  }

  function resolveCurrentFolder() {
    var sessionId = null;
    var cwd = null;
    try {
      var params = new URLSearchParams(window.location.search);
      sessionId = params.get("session") || null;
      cwd = params.get("cwd") ? params.get("cwd").trim() : null;
    } catch (e) {}

    if (sessionId) {
      var entry = catalogBySession[sessionId];
      if (entry) {
        return {
          key: entry.key,
          root: entry.root,
          name: folderNameFor(entry.key, entry.root),
          count: foldersByKey[entry.key] ? foldersByKey[entry.key].count : 0
        };
      }
    }
    if (cwd) {
      var cwdNorm = normPath(cwd);
      var keys = Object.keys(foldersByKey);
      for (var i = 0; i < keys.length; i += 1) {
        var f = foldersByKey[keys[i]];
        if (f && (normPath(f.root) === cwdNorm || normPath(f.key) === cwdNorm)) {
          return {
            key: f.key,
            root: f.root,
            name: folderNameFor(f.key, f.root),
            count: f.count
          };
        }
      }
      return { key: cwd, root: cwd, name: baseName(cwd), count: 0 };
    }
    return null;
  }

  function resolveTarget() {
    if (config.mode === "all") return null;
    if (config.mode === "folder") {
      var fKey = config.folderKey || config.folderRoot;
      var fRoot = config.folderRoot || config.folderKey;
      if (!fKey && !fRoot) return null;
      var known = foldersByKey[fKey];
      var name = config.folderName || folderNameFor(fKey, fRoot);
      return {
        key: fKey,
        root: fRoot,
        name: name,
        count: known ? known.count : 0
      };
    }
    if (config.mode === "current") {
      return resolveCurrentFolder();
    }
    return null;
  }

  function targetSignature(target) {
    if (!target) return "";
    return normPath(target.key || "") + "|" + normPath(target.root || "");
  }

  function parentIdOf(session) {
    if (session && session.relation && typeof session.relation.parentSessionId === "string" && session.relation.parentSessionId) {
      return session.relation.parentSessionId;
    }
    if (session && typeof session.parentSessionId === "string" && session.parentSessionId) {
      return session.parentSessionId;
    }
    return null;
  }

  function emitScopeAction(payload) {
    try {
      console.info("__PI_WEB_DESKTOP_SCOPE_ACTION__:" + JSON.stringify(payload));
    } catch (e) {}
  }

  function stateSignalSignature() {
    var keys = Object.keys(foldersByKey).sort();
    var parts = [compat.sessionsApi ? "1" : "0", compat.headerAnchor ? "1" : "0"];
    for (var i = 0; i < keys.length; i += 1) {
      var k = keys[i];
      var f = foldersByKey[k];
      if (!f) continue;
      parts.push(k + ":" + folderNameFor(f.key, f.root) + ":" + (typeof f.count === "number" ? f.count : 0));
    }
    return parts.join("|");
  }

  function scheduleStateSignal(immediate) {
    var sig = stateSignalSignature();
    if (immediate) {
      if (stateSignalTimer !== null) {
        clearTimeout(stateSignalTimer);
        stateSignalTimer = null;
      }
      lastStateSignalSig = sig;
      emitScopeAction({ action: "state" });
      return;
    }
    if (sig === lastStateSignalSig || stateSignalTimer !== null) return;
    stateSignalTimer = setTimeout(function () {
      stateSignalTimer = null;
      var latest = stateSignalSignature();
      if (latest === lastStateSignalSig) return;
      lastStateSignalSig = latest;
      emitScopeAction({ action: "state" });
    }, 1000);
  }

  function parseUnreadMap(raw) {
    var out = Object.create(null);
    if (!raw || typeof raw !== "string") return out;
    var parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      return out;
    }
    if (Array.isArray(parsed)) {
      for (var i = 0; i < parsed.length; i += 1) {
        if (typeof parsed[i] === "string") out[parsed[i]] = 0;
      }
    } else if (parsed && typeof parsed === "object") {
      var keys = Object.keys(parsed);
      for (var j = 0; j < keys.length; j += 1) {
        var k = keys[j];
        var v = parsed[k];
        if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
          out[k] = v;
        }
      }
    }
    return out;
  }

  function updateHiddenSessions(allSessions, filteredSessions) {
    if (!filteredSessions) {
      hiddenSessionIds = Object.create(null);
      hiddenSessionCount = 0;
      return;
    }
    var kept = Object.create(null);
    var i;
    for (i = 0; i < filteredSessions.length; i += 1) {
      var fs = filteredSessions[i];
      if (fs && typeof fs.id === "string") kept[fs.id] = true;
    }
    var nextHidden = Object.create(null);
    var count = 0;
    for (i = 0; i < allSessions.length; i += 1) {
      var s = allSessions[i];
      if (s && typeof s.id === "string" && !kept[s.id] && !nextHidden[s.id]) {
        nextHidden[s.id] = true;
        count += 1;
      }
    }
    hiddenSessionIds = nextHidden;
    hiddenSessionCount = count;
  }

  function mergeUnreadValue(nextRaw) {
    var storedRaw = null;
    try {
      if (origStorageGet && window.localStorage) {
        storedRaw = origStorageGet.call(window.localStorage, UNREAD_KEY);
      }
    } catch (e) {
      storedRaw = null;
    }
    var stored = parseUnreadMap(storedRaw);
    var next = parseUnreadMap(nextRaw);
    var storedKeys = Object.keys(stored);
    for (var i = 0; i < storedKeys.length; i += 1) {
      var id = storedKeys[i];
      if (hiddenSessionIds[id] && !Object.prototype.hasOwnProperty.call(next, id)) {
        next[id] = stored[id];
      }
    }
    return next;
  }

  function installUnreadGuard() {
    try {
      if (typeof Storage !== "function" || !Storage.prototype || !window.localStorage) {
        unreadGuardInstalled = false;
        compat.unreadGuard = false;
        return;
      }
      var proto = Storage.prototype;
      var origGet = proto.getItem;
      var origSet = proto.setItem;
      var origRemove = proto.removeItem;
      if (typeof origGet !== "function" || typeof origSet !== "function" || typeof origRemove !== "function") {
        unreadGuardInstalled = false;
        compat.unreadGuard = false;
        return;
      }
      origStorageGet = origGet;
      proto.setItem = function (key, value) {
        if (this === window.localStorage && key === UNREAD_KEY && hiddenSessionCount > 0) {
          var merged = mergeUnreadValue(typeof value === "string" ? value : String(value));
          return origSet.call(this, key, JSON.stringify(merged));
        }
        return origSet.call(this, key, value);
      };
      proto.removeItem = function (key) {
        if (this === window.localStorage && key === UNREAD_KEY && hiddenSessionCount > 0) {
          var kept = mergeUnreadValue(null);
          if (Object.keys(kept).length > 0) {
            return origSet.call(this, key, JSON.stringify(kept));
          }
        }
        return origRemove.call(this, key);
      };
      unreadGuardInstalled = true;
      compat.unreadGuard = true;
    } catch (e) {
      unreadGuardInstalled = false;
      compat.unreadGuard = false;
    }
  }

  function rehydrateUnreadFromStorage() {
    try {
      if (!origStorageGet || !window.localStorage || typeof window.dispatchEvent !== "function") return;
      var raw = origStorageGet.call(window.localStorage, UNREAD_KEY);
      var evt;
      try {
        evt = new StorageEvent("storage", {
          key: UNREAD_KEY,
          newValue: raw,
          storageArea: window.localStorage,
          url: window.location && window.location.href ? window.location.href : ""
        });
      } catch (e) {
        evt = new Event("storage");
        try {
          Object.defineProperty(evt, "key", { value: UNREAD_KEY });
          Object.defineProperty(evt, "newValue", { value: raw });
          Object.defineProperty(evt, "storageArea", { value: window.localStorage });
        } catch (e2) {}
      }
      window.dispatchEvent(evt);
    } catch (e) {}
  }

  function findPropDescriptor(obj, prop) {
    var cur = obj;
    while (cur) {
      var desc = Object.getOwnPropertyDescriptor(cur, prop);
      if (desc) return desc;
      cur = Object.getPrototypeOf(cur);
    }
    return null;
  }

  function translateIncomingEvent(channel, ev) {
    if (!channel || channel.name !== UI_STATE_CHANNEL || epoch <= 0) return ev;
    if (!ev || !ev.data || typeof ev.data !== "object" || typeof ev.data.revision !== "number") return ev;
    var nextData = {};
    var keys = Object.keys(ev.data);
    for (var i = 0; i < keys.length; i += 1) {
      nextData[keys[i]] = ev.data[keys[i]];
    }
    nextData.revision = ev.data.revision + epoch * OFFSET_STEP;
    return {
      data: nextData,
      origin: ev.origin,
      lastEventId: ev.lastEventId,
      source: ev.source,
      ports: ev.ports,
      target: ev.target || channel,
      currentTarget: ev.currentTarget || channel,
      type: ev.type || "message"
    };
  }

  function installUiStateChannelGuard() {
    if (typeof BroadcastChannel !== "function" || !BroadcastChannel.prototype) {
      compat.channelGuard = true;
      return;
    }
    compat.channelGuard = false;
    try {
      var proto = BroadcastChannel.prototype;
      var origPost = proto.postMessage;
      if (typeof origPost !== "function") return;
      proto.postMessage = function (message) {
        if (
          this &&
          this.name === UI_STATE_CHANNEL &&
          epoch > 0 &&
          message &&
          typeof message === "object" &&
          typeof message.revision === "number"
        ) {
          var cloned = {};
          var keys = Object.keys(message);
          for (var i = 0; i < keys.length; i += 1) {
            cloned[keys[i]] = message[keys[i]];
          }
          cloned.revision = Math.max(0, message.revision - epoch * OFFSET_STEP);
          return origPost.call(this, cloned);
        }
        return origPost.call(this, message);
      };

      var onMsgDesc = findPropDescriptor(proto, "onmessage");
      if (!onMsgDesc || !onMsgDesc.configurable || typeof onMsgDesc.get !== "function" || typeof onMsgDesc.set !== "function") {
        return;
      }
      var onMsgRaw = new WeakMap();
      Object.defineProperty(proto, "onmessage", {
        configurable: true,
        enumerable: Boolean(onMsgDesc.enumerable),
        get: function () {
          return onMsgRaw.has(this) ? onMsgRaw.get(this) : null;
        },
        set: function (fn) {
          if (typeof fn !== "function") {
            onMsgRaw.delete(this);
            onMsgDesc.set.call(this, fn);
            return;
          }
          onMsgRaw.set(this, fn);
          var wrapped = function (ev) {
            return fn.call(this, translateIncomingEvent(this, ev));
          };
          onMsgDesc.set.call(this, wrapped);
        }
      });

      var origAdd = proto.addEventListener;
      var origRemove = proto.removeEventListener;
      if (typeof origAdd === "function" && typeof origRemove === "function") {
        var listenerMaps = new WeakMap();
        proto.addEventListener = function (type, listener, options) {
          if (type === "message" && this && this.name === UI_STATE_CHANNEL && typeof listener === "function") {
            var map = listenerMaps.get(this);
            if (!map) {
              map = new WeakMap();
              listenerMaps.set(this, map);
            }
            var wrapped = map.get(listener);
            if (!wrapped) {
              wrapped = function (ev) {
                return listener.call(this, translateIncomingEvent(this, ev));
              };
              map.set(listener, wrapped);
            }
            return origAdd.call(this, type, wrapped, options);
          }
          return origAdd.call(this, type, listener, options);
        };
        proto.removeEventListener = function (type, listener, options) {
          if (type === "message" && this && this.name === UI_STATE_CHANNEL && typeof listener === "function") {
            var map = listenerMaps.get(this);
            var wrapped = map ? map.get(listener) : null;
            if (wrapped) {
              map.delete(listener);
              return origRemove.call(this, type, wrapped, options);
            }
          }
          return origRemove.call(this, type, listener, options);
        };
      }
      compat.channelGuard = true;
    } catch (e) {
      compat.channelGuard = false;
    }
  }

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    try {
      if (typeof window.getComputedStyle === "function") {
        var style = window.getComputedStyle(el);
        if (style && (style.display === "none" || style.visibility === "hidden")) return false;
      }
    } catch (e) {}
    try {
      if (typeof el.getBoundingClientRect === "function") {
        var rect = el.getBoundingClientRect();
        if (rect && typeof rect.width === "number" && typeof rect.height === "number") {
          if (rect.width <= 0 || rect.height <= 0) return false;
        }
      }
    } catch (e) {}
    return true;
  }

  function ensureScopeStyle() {
    try {
      if (!document || !document.head) return;
      if (document.getElementById && document.getElementById("pi-desktop-scope-style")) return;
      var style = document.createElement("style");
      style.id = "pi-desktop-scope-style";
      style.textContent =
        ".sidebar-header-spacer.pi-desktop-scope-host{display:flex;align-items:stretch;justify-content:flex-end;min-width:76px;padding:0;overflow:hidden;container-type:inline-size;container-name:pi-scope-host;}" +
        ".sidebar-tabs-list+.sidebar-header-spacer.pi-desktop-scope-host{display:none;}" +
        '.sidebar-header[data-fit="1"] .sidebar-header-spacer.pi-desktop-scope-host{min-width:var(--top-bar-height);}' +
        '.sidebar-header[data-fit="2"]:has(>.sidebar-brand) .sidebar-brand{margin-left:4px;padding:2px 2px;min-width:0;}' +
        '.sidebar-header[data-fit="2"]:has(>.sidebar-brand) .sidebar-header-spacer.pi-desktop-scope-host{min-width:30px;}' +
        '.sidebar-header[data-fit="2"]:has(>.sidebar-brand) .pi-desktop-scope-btn,.sidebar-header[data-fit="2"]:has(>.sidebar-brand) .sidebar-new-button,.sidebar-header[data-fit="2"]:has(>.sidebar-brand) .sidebar-search-toggle{width:30px;max-width:30px;}' +
        ".pi-desktop-scope-fallback-host{display:flex;flex:none;align-items:stretch;width:var(--top-bar-height);padding:0;overflow:hidden;}" +
        ".pi-desktop-scope-fallback-host .pi-desktop-scope-label,.pi-desktop-scope-fallback-host .pi-desktop-scope-caret{display:none;}" +
        ".pi-desktop-scope-fallback-host .pi-desktop-scope-btn{width:100%;max-width:var(--top-bar-height);padding:0;gap:0;border-left:0;border-right:1px solid var(--border);}" +
        ".pi-desktop-scope-fallback-host .pi-desktop-scope-icon{width:13px;height:13px;transform:translateY(1px);stroke-width:1.85;}" +
        ".sidebar-header:has(>.pi-desktop-scope-fallback-host) .sidebar-new-button{width:var(--top-bar-height);padding:0;}" +
        ".sidebar-header:has(>.pi-desktop-scope-fallback-host) .sidebar-new-button .sidebar-new-label{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;}" +
        '.sidebar-header[data-fit="2"]:has(>.pi-desktop-scope-fallback-host) .sidebar-tabs-list{min-width:0;}' +
        '.sidebar-header[data-fit="2"]:has(>.pi-desktop-scope-fallback-host) .sidebar-tab{padding:0 4px;gap:3px;min-width:28px;}' +
        '.sidebar-header[data-fit="2"]:has(>.pi-desktop-scope-fallback-host) .pi-desktop-scope-fallback-host,.sidebar-header[data-fit="2"]:has(>.pi-desktop-scope-fallback-host) .sidebar-new-button,.sidebar-header[data-fit="2"]:has(>.pi-desktop-scope-fallback-host) .sidebar-search-toggle{width:clamp(28px,16.66%,var(--top-bar-height));}' +
        ".pi-desktop-scope-btn{display:flex;flex:0 1 auto;align-items:center;justify-content:center;height:100%;max-width:100%;min-width:0;padding:0 10px;gap:5px;border:0;border-left:1px solid var(--border);border-top:2px solid transparent;border-radius:0;box-sizing:border-box;background:transparent;color:var(--text-muted);font:inherit;font-size:12px;font-weight:500;white-space:nowrap;overflow:hidden;cursor:pointer;}" +
        ".pi-desktop-scope-btn:hover{background:var(--bg-hover);color:var(--text);}" +
        ".pi-desktop-scope-btn:focus{outline:none;}" +
        ".pi-desktop-scope-btn:focus-visible{outline:2px solid var(--accent);outline-offset:-2px;}" +
        ".pi-desktop-scope-btn.is-locked{cursor:default;opacity:0.86;}" +
        ".pi-desktop-scope-btn.is-locked:hover{background:transparent;color:var(--text-muted);}" +
        ".pi-desktop-scope-btn.is-locked .pi-desktop-scope-caret{display:none;}" +
        ".pi-desktop-scope-btn svg{flex:none;display:block;}" +
        ".pi-desktop-scope-icon{width:11px;height:11px;transform:translateY(1px);}" +
        ".pi-desktop-scope-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;}" +
        ".pi-desktop-scope-label.is-latin{transform:translateY(-1.5px);}" +
        ".pi-desktop-scope-caret{width:10px;height:10px;opacity:0.6;transform:translateY(0.5px);}" +
        '.sidebar-header[data-fit="1"] .pi-desktop-scope-label,.sidebar-header[data-fit="2"] .pi-desktop-scope-label,.sidebar-header[data-fit="1"] .pi-desktop-scope-caret,.sidebar-header[data-fit="2"] .pi-desktop-scope-caret{display:none;}' +
        '.sidebar-header[data-fit="1"] .pi-desktop-scope-btn,.sidebar-header[data-fit="2"] .pi-desktop-scope-btn{width:100%;max-width:var(--top-bar-height);padding:0;gap:0;}' +
        '.sidebar-header[data-fit="1"] .pi-desktop-scope-icon,.sidebar-header[data-fit="2"] .pi-desktop-scope-icon{width:13px;height:13px;transform:translateY(1px);stroke-width:1.85;}' +
        "@container pi-scope-host (max-width:75px){.pi-desktop-scope-btn .pi-desktop-scope-label,.pi-desktop-scope-btn .pi-desktop-scope-caret{display:none;}.pi-desktop-scope-btn{width:100%;max-width:var(--top-bar-height);padding:0;gap:0;}.pi-desktop-scope-icon{width:13px;height:13px;transform:translateY(1px);stroke-width:1.85;}}" +
        ".pi-desktop-scope-popover{position:fixed;top:0;left:0;z-index:450;box-sizing:border-box;min-width:210px;max-width:min(300px,calc(100vw - 16px));padding:4px;border:1px solid var(--border);border-radius:8px;background:var(--bg);color:var(--text);box-shadow:0 8px 24px rgba(0,0,0,0.16);font:inherit;font-size:12px;}" +
        ".pi-desktop-scope-sep{height:1px;margin:4px 2px;background:var(--border);}" +
        ".pi-desktop-scope-section{padding:4px 8px 2px;color:var(--text-dim);font-size:11px;font-weight:500;user-select:none;}" +
        ".pi-desktop-scope-list{max-height:260px;overflow-y:auto;overscroll-behavior:contain;}" +
        ".pi-desktop-scope-item{display:flex;align-items:center;gap:6px;width:100%;height:28px;padding:0 8px;box-sizing:border-box;border:0;border-radius:5px;background:transparent;color:var(--text);font:inherit;font-size:12px;text-align:left;cursor:pointer;}" +
        ".pi-desktop-scope-item:hover,.pi-desktop-scope-item:focus-visible{background:var(--bg-hover);outline:none;}" +
        ".pi-desktop-scope-item.is-selected{font-weight:500;}" +
        ".pi-desktop-scope-item.is-disabled{cursor:default;opacity:0.5;}" +
        ".pi-desktop-scope-item.is-disabled:hover{background:transparent;}" +
        ".pi-desktop-scope-check{display:inline-flex;flex:none;width:14px;height:14px;align-items:center;justify-content:center;color:var(--accent);}" +
        ".pi-desktop-scope-item-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}" +
        ".pi-desktop-scope-item-meta{flex:none;color:var(--text-dim);font-size:11px;font-variant-numeric:tabular-nums;max-width:96px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}" +
        '.pi-desktop-scope-locked .session-tree-row[data-row-key="footer-open"]{display:none !important;}';
      document.head.appendChild(style);
    } catch (e) {}
  }

  function currentScopeLabel() {
    if (config.mode === "all") return "全部";
    if (config.mode === "current") {
      var cur = resolveCurrentFolder();
      return cur && cur.name ? cur.name : "全部";
    }
    var fname = config.folderName || folderNameFor(config.folderKey, config.folderRoot);
    return fname || "全部";
  }

  function syncScopeButton() {
    try {
      ensureScopeButton();
      if (!scopeBtn || !isElementVisible(scopeBtn)) {
        compat.headerAnchor = false;
        return;
      }
      compat.headerAnchor = true;
      var label = currentScopeLabel();
      if (scopeLabelEl && scopeLabelEl.textContent !== label) {
        scopeLabelEl.textContent = label;
      }
      if (scopeLabelEl && scopeLabelEl.classList && typeof scopeLabelEl.classList.toggle === "function") {
        scopeLabelEl.classList.toggle("is-latin", /^[\x20-\x7e]+$/.test(label));
      }
      var isLocked = config.locked === true;
      syncLockedRootClass();
      if (scopeBtn.classList && typeof scopeBtn.classList.toggle === "function") {
        scopeBtn.classList.toggle("is-locked", isLocked);
      }
      scopeBtn.disabled = isLocked;
      var tip = isLocked
        ? "左侧对话分组：" + label + "（已锁定）"
        : "左侧对话分组：" + label + "（单击选择范围 · 右键快速切换全部/当前）";
      if (scopeBtn.title !== tip) scopeBtn.title = tip;
      if (typeof scopeBtn.setAttribute === "function") {
        scopeBtn.setAttribute("aria-label", isLocked ? "左侧对话分组：" + label + "（已锁定）" : "左侧对话分组：" + label);
        if (isLocked) scopeBtn.setAttribute("aria-disabled", "true");
        else if (typeof scopeBtn.removeAttribute === "function") scopeBtn.removeAttribute("aria-disabled");
      }
    } catch (e) {}
  }

  function closePopover() {
    if (popoverCleanup) {
      try { popoverCleanup(); } catch (e) {}
      popoverCleanup = null;
    }
    if (popoverEl) {
      try {
        if (typeof popoverEl.remove === "function") popoverEl.remove();
        else if (popoverEl.parentNode && typeof popoverEl.parentNode.removeChild === "function") {
          popoverEl.parentNode.removeChild(popoverEl);
        }
      } catch (e) {}
      popoverEl = null;
    }
  }

  function makeMenuItem(opts) {
    var item = document.createElement("button");
    item.type = "button";
    item.className = "pi-desktop-scope-item" + (opts.selected ? " is-selected" : "") + (opts.disabled ? " is-disabled" : "");
    if (typeof item.setAttribute === "function") {
      item.setAttribute("role", opts.isAction ? "menuitem" : "menuitemradio");
      if (!opts.isAction) item.setAttribute("aria-checked", opts.selected ? "true" : "false");
      if (opts.disabled) item.setAttribute("aria-disabled", "true");
    }
    if (opts.title) item.title = opts.title;
    var check = document.createElement("span");
    check.className = "pi-desktop-scope-check";
    if (opts.selected) {
      check.innerHTML =
        '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        '<path d="M20 6 9 17l-5-5"></path></svg>';
    } else if (opts.prefixPlus) {
      check.innerHTML =
        '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        '<path d="M12 5v14M5 12h14"></path></svg>';
    }
    var name = document.createElement("span");
    name.className = "pi-desktop-scope-item-name";
    name.textContent = opts.label;
    item.appendChild(check);
    item.appendChild(name);
    if (opts.meta) {
      var meta = document.createElement("span");
      meta.className = "pi-desktop-scope-item-meta";
      meta.textContent = opts.meta;
      item.appendChild(meta);
    }
    if (!opts.disabled && typeof opts.onSelect === "function" && typeof item.addEventListener === "function") {
      item.addEventListener("click", function (ev) {
        if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
        if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
        opts.onSelect();
      });
    }
    return item;
  }

  function makeSep() {
    var sep = document.createElement("div");
    sep.className = "pi-desktop-scope-sep";
    return sep;
  }

  function applyLocalAndEmit(nextScope) {
    closePopover();
    setConfig(nextScope);
    emitScopeAction({ action: "set", scope: nextScope });
  }

  function openPopover() {
    if (!document || !document.body || !scopeBtn) return;
    closePopover();
    ensureScopeStyle();

    var state = readStateObject();
    var pop = document.createElement("div");
    pop.className = "pi-desktop-scope-popover";
    if (typeof pop.setAttribute === "function") {
      pop.setAttribute("role", "menu");
      pop.setAttribute("aria-label", "左侧对话分组范围");
    }

    pop.appendChild(makeMenuItem({
      label: "显示所有组",
      selected: config.mode === "all",
      onSelect: function () { applyLocalAndEmit({ mode: "all" }); }
    }));

    pop.appendChild(makeMenuItem({
      label: "跟随当前页签",
      meta: state.currentFolder && state.currentFolder.name ? state.currentFolder.name : "",
      title: state.currentFolder && state.currentFolder.root ? state.currentFolder.root : "",
      selected: config.mode === "current",
      onSelect: function () { applyLocalAndEmit({ mode: "current" }); }
    }));

    pop.appendChild(makeSep());

    var section = document.createElement("div");
    section.className = "pi-desktop-scope-section";
    section.textContent = "项目文件夹";
    pop.appendChild(section);

    var listEl = document.createElement("div");
    listEl.className = "pi-desktop-scope-list";
    var folders = state.folders || [];
    if (folders.length === 0) {
      listEl.appendChild(makeMenuItem({
        label: "尚未发现项目文件夹",
        disabled: true
      }));
    } else {
      for (var i = 0; i < folders.length; i += 1) {
        (function (folder) {
          var isSelected =
            config.mode === "folder" &&
            matchesTarget(folder.key, folder.root, { key: config.folderKey, root: config.folderRoot });
          listEl.appendChild(makeMenuItem({
            label: folder.name,
            meta: folder.count > 0 ? String(folder.count) : "",
            title: folder.root,
            selected: isSelected,
            onSelect: function () {
              applyLocalAndEmit({
                mode: "folder",
                folderKey: folder.key,
                folderRoot: folder.root,
                folderName: folder.name
              });
            }
          }));
        })(folders[i]);
      }
    }
    pop.appendChild(listEl);

    var activeTarget =
      config.mode === "folder"
        ? { key: config.folderKey, root: config.folderRoot, name: config.folderName || folderNameFor(config.folderKey, config.folderRoot) }
        : (config.mode === "current" && state.currentFolder ? state.currentFolder : null);
    if (activeTarget && activeTarget.root) {
      pop.appendChild(makeSep());
      pop.appendChild(makeMenuItem({
        label: "在 " + (activeTarget.name || activeTarget.root) + " 新建页签",
        isAction: true,
        prefixPlus: true,
        onSelect: function () {
          closePopover();
          emitScopeAction({
            action: "new-tab",
            folderKey: activeTarget.key || activeTarget.root,
            folderRoot: activeTarget.root,
            folderName: activeTarget.name || ""
          });
        }
      }));
    }

    document.body.appendChild(pop);
    popoverEl = pop;

    try {
      var rect =
        typeof scopeBtn.getBoundingClientRect === "function"
          ? scopeBtn.getBoundingClientRect()
          : { left: 8, bottom: 40 };
      var vw = typeof window.innerWidth === "number" ? window.innerWidth : 1024;
      var vh = typeof window.innerHeight === "number" ? window.innerHeight : 768;
      var popWidth = pop.offsetWidth || 220;
      var left = Math.max(8, Math.min(Math.round(rect.left || 8), vw - popWidth - 8));
      var top = Math.round((rect.bottom || 40) + 4);
      var maxH = Math.max(120, vh - top - 12);
      if (pop.style) {
        pop.style.left = left + "px";
        pop.style.top = top + "px";
        pop.style.maxHeight = maxH + "px";
        pop.style.overflowY = "auto";
      }
    } catch (e) {}

    var onPointerDown = function (ev) {
      var target = ev && ev.target;
      if (!popoverEl) return;
      if (target && ((typeof popoverEl.contains === "function" && popoverEl.contains(target)) ||
          (scopeBtn && typeof scopeBtn.contains === "function" && scopeBtn.contains(target)))) {
        return;
      }
      closePopover();
    };
    var onKeyDown = function (ev) {
      if (ev && ev.key === "Escape") closePopover();
    };
    var onBlur = function () { closePopover(); };
    if (typeof document.addEventListener === "function") {
      document.addEventListener("pointerdown", onPointerDown, true);
      document.addEventListener("keydown", onKeyDown, true);
    }
    if (typeof window.addEventListener === "function") {
      window.addEventListener("blur", onBlur);
    }
    popoverCleanup = function () {
      if (typeof document.removeEventListener === "function") {
        document.removeEventListener("pointerdown", onPointerDown, true);
        document.removeEventListener("keydown", onKeyDown, true);
      }
      if (typeof window.removeEventListener === "function") {
        window.removeEventListener("blur", onBlur);
      }
    };
  }

  function togglePopover() {
    if (popoverEl) closePopover();
    else openPopover();
  }

  function getOrCreateScopeButton() {
    if (scopeBtn) return scopeBtn;
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "pi-desktop-scope-btn";
    if (typeof btn.setAttribute === "function") {
      btn.setAttribute("aria-haspopup", "menu");
    }
    btn.innerHTML =
      '<svg class="pi-desktop-scope-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"></polygon></svg>' +
      '<span class="pi-desktop-scope-label">全部</span>' +
      '<svg class="pi-desktop-scope-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="m6 9 6 6 6-6"></path></svg>';
    var labelNode =
      typeof btn.querySelector === "function"
        ? btn.querySelector(".pi-desktop-scope-label")
        : null;
    if (typeof btn.addEventListener === "function") {
      btn.addEventListener("click", function (ev) {
        if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
        if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
        if (config.locked === true) return;
        togglePopover();
      });
      btn.addEventListener("contextmenu", function (ev) {
        if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
        if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
        if (config.locked === true) return;
        closePopover();
        emitScopeAction({ action: "toggle" });
      });
    }
    scopeBtn = btn;
    scopeLabelEl = labelNode;
    return btn;
  }

  function removeNode(node) {
    if (!node) return;
    if (typeof node.remove === "function") node.remove();
    else if (node.parentNode && typeof node.parentNode.removeChild === "function") {
      node.parentNode.removeChild(node);
    }
  }

  function syncHeaderFit(header) {
    try {
      if (!header || !header.dataset) return;
      if (typeof header.scrollWidth !== "number" || typeof header.clientWidth !== "number") return;
      if (header.scrollWidth <= header.clientWidth) return;
      var modes = ["0", "1", "2"];
      for (var i = 0; i < modes.length; i += 1) {
        header.dataset.fit = modes[i];
        if (header.scrollWidth <= header.clientWidth) return;
      }
    } catch (e) {}
  }

  function ensureScopeButton() {
    try {
      if (!document || typeof document.querySelector !== "function") return;
      ensureScopeStyle();
      var spacer = document.querySelector(".sidebar-header-spacer");
      var existingFallback = document.querySelector(".pi-desktop-scope-fallback-host");
      if (spacer && isElementVisible(spacer)) {
        if (spacer.classList && typeof spacer.classList.add === "function") {
          spacer.classList.add("pi-desktop-scope-host");
        }
        var existing =
          typeof spacer.querySelector === "function"
            ? spacer.querySelector(".pi-desktop-scope-btn")
            : null;
        if (!scopeBtn && existing) {
          scopeBtn = existing;
          scopeLabelEl =
            typeof existing.querySelector === "function"
              ? existing.querySelector(".pi-desktop-scope-label")
              : null;
        } else {
          var btn = getOrCreateScopeButton();
          if (btn.parentNode !== spacer) spacer.appendChild(btn);
        }
        if (existingFallback) removeNode(existingFallback);
        syncHeaderFit(spacer.parentNode);
        return;
      }

      var newBtn =
        document.querySelector(".sidebar-header .sidebar-new-button") ||
        document.querySelector(".sidebar-new-button");
      if (newBtn && newBtn.parentNode) {
        var host = existingFallback;
        if (!host) {
          host = document.createElement("span");
          host.className = "pi-desktop-scope-fallback-host";
        }
        if (host.parentNode !== newBtn.parentNode || host.nextSibling !== newBtn) {
          if (typeof newBtn.parentNode.insertBefore === "function") {
            newBtn.parentNode.insertBefore(host, newBtn);
          } else {
            newBtn.parentNode.appendChild(host);
          }
        }
        var fallbackBtn =
          typeof host.querySelector === "function"
            ? host.querySelector(".pi-desktop-scope-btn")
            : null;
        if (!scopeBtn && fallbackBtn) {
          scopeBtn = fallbackBtn;
          scopeLabelEl =
            typeof fallbackBtn.querySelector === "function"
              ? fallbackBtn.querySelector(".pi-desktop-scope-label")
              : null;
        } else {
          var b = getOrCreateScopeButton();
          if (b.parentNode !== host) host.appendChild(b);
        }
        syncHeaderFit(newBtn.parentNode);
      }
    } catch (e) {}
  }

  function installHeaderObserver() {
    try {
      if (headerObserver || typeof MutationObserver !== "function" || !document || !document.body) {
        return;
      }
      var headerCheckTimer = null;
      headerObserver = new MutationObserver(function () {
        var inFallback = Boolean(
          scopeBtn &&
          scopeBtn.parentNode &&
          scopeBtn.parentNode.classList &&
          scopeBtn.parentNode.classList.contains("pi-desktop-scope-fallback-host")
        );
        if (
          scopeBtn &&
          isElementVisible(scopeBtn) &&
          !(inFallback && typeof document.querySelector === "function" && isElementVisible(document.querySelector(".sidebar-header-spacer")))
        ) {
          return;
        }
        if (headerCheckTimer !== null) return;
        headerCheckTimer = setTimeout(function () {
          headerCheckTimer = null;
          syncScopeButton();
        }, 150);
      });
      headerObserver.observe(document.body, { childList: true, subtree: true });
    } catch (e) {}
  }

  function updateCatalogFromSessions(sessions) {
    var nextCatalog = Object.create(null);
    var counts = Object.create(null);
    var nextFolders = Object.create(null);
    var i;
    for (i = 0; i < sessions.length; i += 1) {
      var s = sessions[i];
      if (!s || typeof s !== "object" || typeof s.id !== "string") continue;
      var root = typeof s.projectRoot === "string" && s.projectRoot.trim()
        ? s.projectRoot.trim()
        : (typeof s.cwd === "string" && s.cwd.trim() ? s.cwd.trim() : "");
      var key = typeof s.projectKey === "string" && s.projectKey.trim()
        ? s.projectKey.trim()
        : root;
      if (!key && !root) continue;
      nextCatalog[s.id] = { key: key || root, root: root || key };
      counts[key || root] = (counts[key || root] || 0) + 1;
      if (!nextFolders[key || root]) {
        nextFolders[key || root] = {
          key: key || root,
          root: root || key,
          name: folderNameFor(key || root, root || key),
          count: 0
        };
      }
    }
    catalogBySession = nextCatalog;
    var countKeys = Object.keys(counts);
    for (i = 0; i < countKeys.length; i += 1) {
      var ck = countKeys[i];
      nextFolders[ck].count = counts[ck];
    }
    // 保留 ui-state.projects 里已知但暂时没有会话的文件夹
    var oldKeys = Object.keys(foldersByKey);
    for (i = 0; i < oldKeys.length; i += 1) {
      var ok = oldKeys[i];
      if (!nextFolders[ok] && foldersByKey[ok] && foldersByKey[ok].fromUiState) {
        nextFolders[ok] = foldersByKey[ok];
      }
    }
    foldersByKey = nextFolders;
    syncScopeButton();
  }

  function updateFoldersFromUiState(state) {
    if (!state || typeof state !== "object") return;
    if (state.projectNames && typeof state.projectNames === "object") {
      var nameKeys = Object.keys(state.projectNames);
      for (var i = 0; i < nameKeys.length; i += 1) {
        var nk = nameKeys[i];
        var nv = state.projectNames[nk];
        if (typeof nv === "string" && nv.trim()) {
          projectNamesByKey[nk] = nv.trim();
          if (foldersByKey[nk]) foldersByKey[nk].name = nv.trim();
        }
      }
    }
    if (state.projects && typeof state.projects === "object") {
      var projKeys = Object.keys(state.projects);
      for (var j = 0; j < projKeys.length; j += 1) {
        var pk = projKeys[j];
        var pv = state.projects[pk];
        var root = pv && typeof pv.root === "string" && pv.root.trim() ? pv.root.trim() : pk;
        if (!foldersByKey[pk]) {
          foldersByKey[pk] = {
            key: pk,
            root: root,
            name: folderNameFor(pk, root),
            count: 0,
            fromUiState: true
          };
        } else if (root && !foldersByKey[pk].root) {
          foldersByKey[pk].root = root;
        }
      }
    }
    syncScopeButton();
  }

  function filterSessions(sessions, target, extraKeepId) {
    var kept = Object.create(null);
    var byId = Object.create(null);
    var i;
    for (i = 0; i < sessions.length; i += 1) {
      var s = sessions[i];
      if (!s || typeof s !== "object" || typeof s.id !== "string") continue;
      byId[s.id] = s;
      var root = typeof s.projectRoot === "string" && s.projectRoot ? s.projectRoot : s.cwd;
      if (matchesTarget(s.projectKey, root, target)) {
        kept[s.id] = true;
      }
    }
    if (extraKeepId && byId[extraKeepId]) {
      var cursor = extraKeepId;
      for (var depth = 0; depth < sessions.length && cursor; depth += 1) {
        if (kept[cursor]) break;
        kept[cursor] = true;
        cursor = byId[cursor] ? parentIdOf(byId[cursor]) : null;
      }
    }
    for (var round = 0; round < sessions.length; round += 1) {
      var added = false;
      for (i = 0; i < sessions.length; i += 1) {
        var item = sessions[i];
        if (!item || typeof item.id !== "string" || kept[item.id]) continue;
        var pid = parentIdOf(item);
        if (pid && kept[pid]) {
          kept[item.id] = true;
          added = true;
        }
      }
      if (!added) break;
    }
    var out = [];
    for (i = 0; i < sessions.length; i += 1) {
      var row = sessions[i];
      if (row && typeof row.id === "string" && kept[row.id]) out.push(row);
    }
    return out;
  }

  function filterSessionsByExclusion(sessions, extraKeepId) {
    var kept = Object.create(null);
    var excludedRoots = Object.create(null);
    var byId = Object.create(null);
    var i;
    for (i = 0; i < sessions.length; i += 1) {
      var s = sessions[i];
      if (!s || typeof s !== "object" || typeof s.id !== "string") continue;
      byId[s.id] = s;
      var root = typeof s.projectRoot === "string" && s.projectRoot ? s.projectRoot : s.cwd;
      if (isExcludedPath(s.projectKey, root)) {
        excludedRoots[s.id] = true;
      } else {
        kept[s.id] = true;
      }
    }
    // 排除项下的派生子会话/旁聊一并排除（避免孤儿条目漏出）
    for (var round = 0; round < sessions.length; round += 1) {
      var changed = false;
      for (i = 0; i < sessions.length; i += 1) {
        var item = sessions[i];
        if (!item || typeof item.id !== "string" || !kept[item.id]) continue;
        var pid = parentIdOf(item);
        if (pid && excludedRoots[pid]) {
          delete kept[item.id];
          excludedRoots[item.id] = true;
          changed = true;
        }
      }
      if (!changed) break;
    }
    if (extraKeepId && byId[extraKeepId]) {
      var cursor = extraKeepId;
      for (var depth = 0; depth < sessions.length && cursor; depth += 1) {
        if (kept[cursor]) break;
        kept[cursor] = true;
        cursor = byId[cursor] ? parentIdOf(byId[cursor]) : null;
      }
    }
    var out = [];
    for (i = 0; i < sessions.length; i += 1) {
      var row = sessions[i];
      if (row && typeof row.id === "string" && kept[row.id]) out.push(row);
    }
    return out;
  }

  function filterSearchResultsByExclusion(results) {
    var out = [];
    for (var i = 0; i < results.length; i += 1) {
      var item = results[i];
      var s = item && item.session;
      if (!s || typeof s !== "object") continue;
      var root = typeof s.projectRoot === "string" && s.projectRoot ? s.projectRoot : s.cwd;
      if (isExcludedPath(s.projectKey, root)) continue;
      var mapped = typeof s.id === "string" ? catalogBySession[s.id] : null;
      if (mapped && isExcludedPath(mapped.key, mapped.root)) continue;
      out.push(item);
    }
    return out;
  }

  function filterUiStateProjectsByExclusion(state) {
    if (!state || typeof state !== "object" || !state.projects || typeof state.projects !== "object") {
      return state;
    }
    var nextProjects = {};
    var keys = Object.keys(state.projects);
    for (var i = 0; i < keys.length; i += 1) {
      var key = keys[i];
      var entry = state.projects[key];
      var root = entry && typeof entry.root === "string" ? entry.root : "";
      if (!isExcludedPath(key, root)) {
        nextProjects[key] = entry;
      }
    }
    var nextState = {};
    var stateKeys = Object.keys(state);
    for (var j = 0; j < stateKeys.length; j += 1) {
      var sk = stateKeys[j];
      nextState[sk] = sk === "projects" ? nextProjects : state[sk];
    }
    if (config.locked === true && config.mode === "folder") {
      var seenKeys = Object.create(null);
      var primaryKeys = [];
      var secondaryKeys = [];
      var pushOrderKey = function (rawKey) {
        if (typeof rawKey !== "string" || !rawKey || seenKeys[rawKey]) return;
        var root =
          (foldersByKey[rawKey] && typeof foldersByKey[rawKey].root === "string" ? foldersByKey[rawKey].root : "") ||
          (state.projects[rawKey] && typeof state.projects[rawKey].root === "string" ? state.projects[rawKey].root : "");
        if (!matchesTarget(rawKey, root, target)) return;
        seenKeys[rawKey] = true;
        if (matchesPrimaryTarget(rawKey, root, target)) primaryKeys.push(rawKey);
        else secondaryKeys.push(rawKey);
      };
      if (Array.isArray(state.projectOrder)) {
        for (var o = 0; o < state.projectOrder.length; o += 1) pushOrderKey(state.projectOrder[o]);
      }
      var npKeys = Object.keys(nextProjects);
      for (var p = 0; p < npKeys.length; p += 1) pushOrderKey(npKeys[p]);
      var fbKeys = Object.keys(foldersByKey);
      for (var f = 0; f < fbKeys.length; f += 1) pushOrderKey(fbKeys[f]);
      if (primaryKeys.length > 0) {
        nextState.projectOrder = primaryKeys.concat(secondaryKeys);
      }
    }
    return nextState;
  }

  function filterSearchResults(results, target) {
    var out = [];
    for (var i = 0; i < results.length; i += 1) {
      var item = results[i];
      var s = item && item.session;
      if (!s || typeof s !== "object") continue;
      var root = typeof s.projectRoot === "string" && s.projectRoot ? s.projectRoot : s.cwd;
      if (matchesTarget(s.projectKey, root, target)) {
        out.push(item);
        continue;
      }
      var mapped = typeof s.id === "string" ? catalogBySession[s.id] : null;
      if (mapped && matchesTarget(mapped.key, mapped.root, target)) {
        out.push(item);
      }
    }
    return out;
  }

  function filterUiStateProjects(state, target) {
    if (!state || typeof state !== "object" || !state.projects || typeof state.projects !== "object") {
      return state;
    }
    var nextProjects = {};
    var keys = Object.keys(state.projects);
    for (var i = 0; i < keys.length; i += 1) {
      var key = keys[i];
      var entry = state.projects[key];
      var root = entry && typeof entry.root === "string" ? entry.root : "";
      if (matchesTarget(key, root, target)) {
        nextProjects[key] = entry;
      }
    }
    var nextState = {};
    var stateKeys = Object.keys(state);
    for (var j = 0; j < stateKeys.length; j += 1) {
      var sk = stateKeys[j];
      nextState[sk] = sk === "projects" ? nextProjects : state[sk];
    }
    if (config.locked === true && config.mode === "folder") {
      var seenKeys = Object.create(null);
      var primaryKeys = [];
      var secondaryKeys = [];
      var pushOrderKey = function (rawKey) {
        if (typeof rawKey !== "string" || !rawKey || seenKeys[rawKey]) return;
        var root =
          (foldersByKey[rawKey] && typeof foldersByKey[rawKey].root === "string" ? foldersByKey[rawKey].root : "") ||
          (state.projects[rawKey] && typeof state.projects[rawKey].root === "string" ? state.projects[rawKey].root : "");
        if (!matchesTarget(rawKey, root, target)) return;
        seenKeys[rawKey] = true;
        if (matchesPrimaryTarget(rawKey, root, target)) primaryKeys.push(rawKey);
        else secondaryKeys.push(rawKey);
      };
      if (Array.isArray(state.projectOrder)) {
        for (var o = 0; o < state.projectOrder.length; o += 1) pushOrderKey(state.projectOrder[o]);
      }
      var npKeys = Object.keys(nextProjects);
      for (var p = 0; p < npKeys.length; p += 1) pushOrderKey(npKeys[p]);
      var fbKeys = Object.keys(foldersByKey);
      for (var f = 0; f < fbKeys.length; f += 1) pushOrderKey(fbKeys[f]);
      if (primaryKeys.length > 0) {
        nextState.projectOrder = primaryKeys.concat(secondaryKeys);
      }
    }
    return nextState;
  }

  function rebuildJsonResponse(res, payload) {
    var headers = new Headers(res.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    if (!headers.get("content-type")) headers.set("content-type", "application/json");
    return new Response(JSON.stringify(payload), {
      status: res.status,
      statusText: res.statusText,
      headers: headers
    });
  }

  function dispatchRefresh() {
    try {
      if (document && document.visibilityState === "visible") {
        document.dispatchEvent(new Event("visibilitychange"));
      }
    } catch (e) {}
  }

  function bumpAndRefresh() {
    epoch += 1;
    rehydrateUnreadFromStorage();
    dispatchRefresh();
  }

  function scheduleBootRelease() {
    if (bootReleaseTimer !== null) return;
    bootReleaseTimer = setTimeout(function () {
      bootReleaseTimer = null;
      if (!bootHydrated) {
        bootHydrated = true;
        if (bootIncludedMismatch) {
          bootIncludedMismatch = false;
          bumpAndRefresh();
        }
      }
    }, 1500);
  }

  function parseRequestMeta(input, init) {
    var urlStr = "";
    var method = "GET";
    var cacheMode = "";
    try {
      if (typeof input === "string") {
        urlStr = input;
      } else if (input && typeof input.url === "string") {
        urlStr = input.url;
        if (typeof input.method === "string") method = input.method.toUpperCase();
        if (typeof input.cache === "string") cacheMode = input.cache;
      } else if (input && typeof input.toString === "function") {
        urlStr = input.toString();
      }
      if (init && typeof init.method === "string") {
        method = init.method.toUpperCase();
      }
      if (init && typeof init.cache === "string") {
        cacheMode = init.cache;
      }
      var parsed = new URL(urlStr, window.location.origin);
      var isSidebarListRequest =
        cacheMode === "no-store" ||
        parsed.searchParams.has("summary") ||
        parsed.searchParams.has("force");
      return {
        sameOrigin: parsed.origin === window.location.origin,
        pathname: parsed.pathname,
        method: method,
        isSidebarListRequest: isSidebarListRequest
      };
    } catch (e) {
      return { sameOrigin: false, pathname: "", method: method, isSidebarListRequest: false };
    }
  }

  function readStateObject() {
    syncScopeButton();
    var list = [];
    var keys = Object.keys(foldersByKey);
    var excl = hasActiveExclusion();
    for (var i = 0; i < keys.length; i += 1) {
      var f = foldersByKey[keys[i]];
      if (!f) continue;
      if (excl && isExcludedPath(f.key, f.root)) continue;
      list.push({
        key: f.key,
        root: f.root,
        name: folderNameFor(f.key, f.root),
        count: typeof f.count === "number" ? f.count : 0
      });
    }
    list.sort(function (a, b) {
      if (b.count !== a.count) return b.count - a.count;
      return a.name.localeCompare(b.name);
    });
    return {
      installed: true,
      wrapped: compat.wrapped,
      mode: config.mode,
      currentFolder: resolveCurrentFolder(),
      resolvedTarget: resolveTarget(),
      folders: list,
      compat: {
        installed: compat.installed,
        wrapped: compat.wrapped,
        sessionsApi: compat.sessionsApi,
        uiStateApi: compat.uiStateApi,
        searchApi: compat.searchApi,
        headerAnchor: compat.headerAnchor,
        unreadGuard: compat.unreadGuard,
        channelGuard: compat.channelGuard,
        error: compat.error
      }
    };
  }

  function syncLockedRootClass() {
    try {
      if (
        document &&
        document.documentElement &&
        document.documentElement.classList &&
        typeof document.documentElement.classList.toggle === "function"
      ) {
        document.documentElement.classList.toggle("pi-desktop-scope-locked", config.locked === true);
      }
    } catch (e) {}
  }

  function setConfig(next) {
    if (!next || typeof next !== "object") return JSON.stringify(readStateObject());
    var prevRuleSig = filterRuleSignature();
    if (next.mode === "current") {
      config = { mode: "current", folderKey: "", folderRoot: "", folderName: "", locked: false, extraRoots: [], excludedRoots: [] };
    } else if (next.mode === "folder") {
      var fk = typeof next.folderKey === "string" ? next.folderKey.trim() : "";
      var fr = typeof next.folderRoot === "string" ? next.folderRoot.trim() : "";
      var fn = typeof next.folderName === "string" ? next.folderName.trim() : "";
      var lk = next.locked === true;
      var er = normExcludedList(next.extraRoots);
      if (!fk && !fr) {
        config = { mode: "all", folderKey: "", folderRoot: "", folderName: "", locked: false, extraRoots: [], excludedRoots: [] };
      } else {
        config = { mode: "folder", folderKey: fk || fr, folderRoot: fr || fk, folderName: fn, locked: lk, extraRoots: er, excludedRoots: [] };
      }
    } else {
      config = {
        mode: "all",
        folderKey: "",
        folderRoot: "",
        folderName: "",
        locked: false,
        extraRoots: [],
        excludedRoots: normExcludedList(next.excludedRoots)
      };
    }
    syncLockedRootClass();
    if (config.locked === true) closePopover();
    var nextTarget = resolveTarget();
    var nextTargetSig = targetSignature(nextTarget);
    var nextRuleSig = filterRuleSignature();
    lastCurrentTargetSig = config.mode === "current" ? nextTargetSig : "";
    if (prevRuleSig !== nextRuleSig) {
      bumpAndRefresh();
    }
    syncScopeButton();
    return JSON.stringify(readStateObject());
  }

  function notifyNav() {
    if (config.mode === "current") {
      var nextTarget = resolveTarget();
      var nextSig = targetSignature(nextTarget);
      if (nextSig !== lastCurrentTargetSig) {
        lastCurrentTargetSig = nextSig;
        bumpAndRefresh();
      }
    }
    syncScopeButton();
    return JSON.stringify(readStateObject());
  }

  function matchSingleSessionId(pathname) {
    var prefix = "/api/sessions/";
    if (pathname.indexOf(prefix) !== 0) return null;
    var rest = pathname.slice(prefix.length);
    if (!rest || rest.indexOf("/") >= 0) return null;
    if (RESERVED_SESSION_SEGMENTS[rest]) return null;
    try {
      return decodeURIComponent(rest);
    } catch (e) {
      return rest;
    }
  }

  try {
    var originalFetch = window.fetch;
    if (typeof originalFetch === "function") {
      window.fetch = function (input, init) {
        var meta = parseRequestMeta(input, init);
        var promise = originalFetch.apply(this, arguments);
        if (!meta.sameOrigin) return promise;

        // 1. GET /api/sessions
        if (meta.method === "GET" && meta.pathname === "/api/sessions") {
          return promise.then(function (res) {
            if (!res || !res.ok) return res;
            return res.clone().json().then(function (data) {
              if (!data || typeof data !== "object" || !Array.isArray(data.sessions)) {
                return res;
              }
              compat.sessionsApi = true;
              updateCatalogFromSessions(data.sessions);
              var emitImmediate = !firstSessionsSignaled;
              firstSessionsSignaled = true;
              scheduleStateSignal(emitImmediate);
              var rawTarget = resolveTarget();
              if (config.mode === "current") {
                lastCurrentTargetSig = targetSignature(rawTarget);
              }
              // 助手锁定页签：对 # 会话引用选择器（无 cache:no-store / summary / force 的纯 fetch）
              // 放行克隆的全量会话列表，不偏移 epoch、绝不调用 updateHiddenSessions 清空未读保护。
              if (config.locked === true && config.mode === "folder" && !meta.isSidebarListRequest) {
                return rebuildJsonResponse(res, data);
              }
              var excludeActive = hasActiveExclusion();
              var target = unreadGuardInstalled ? rawTarget : null;
              var applyExclude = unreadGuardInstalled && excludeActive;
              if (!target && !applyExclude) {
                updateHiddenSessions(data.sessions, null);
                if (epoch === 0) return res;
              }
              var nextData = {};
              var keys = Object.keys(data);
              for (var i = 0; i < keys.length; i += 1) {
                nextData[keys[i]] = data[keys[i]];
              }
              if (target) {
                var extraKeep = null;
                if (!bootHydrated && bootSessionId) {
                  var matchedInFull = false;
                  var matchedInFiltered = false;
                  for (var j = 0; j < data.sessions.length; j += 1) {
                    var row = data.sessions[j];
                    if (row && row.id === bootSessionId) {
                      matchedInFull = true;
                      var rr = typeof row.projectRoot === "string" && row.projectRoot ? row.projectRoot : row.cwd;
                      if (matchesTarget(row.projectKey, rr, target)) matchedInFiltered = true;
                      break;
                    }
                  }
                  if (matchedInFull && !matchedInFiltered) {
                    extraKeep = bootSessionId;
                    bootIncludedMismatch = true;
                    scheduleBootRelease();
                  }
                }
                var filteredSessions = filterSessions(data.sessions, target, extraKeep);
                updateHiddenSessions(data.sessions, filteredSessions);
                nextData.sessions = filteredSessions;
              } else if (applyExclude) {
                var extraKeepExcl = null;
                if (!bootHydrated && bootSessionId) {
                  for (var k = 0; k < data.sessions.length; k += 1) {
                    var erow = data.sessions[k];
                    if (erow && erow.id === bootSessionId) {
                      var er = typeof erow.projectRoot === "string" && erow.projectRoot ? erow.projectRoot : erow.cwd;
                      if (isExcludedPath(erow.projectKey, er)) {
                        extraKeepExcl = bootSessionId;
                        bootIncludedMismatch = true;
                        scheduleBootRelease();
                      }
                      break;
                    }
                  }
                }
                var exclSessions = filterSessionsByExclusion(data.sessions, extraKeepExcl);
                updateHiddenSessions(data.sessions, exclSessions);
                nextData.sessions = exclSessions;
              }
              if (typeof data.sessionListVersion === "number" && epoch > 0) {
                nextData.sessionListVersion = data.sessionListVersion + epoch * OFFSET_STEP;
              }
              return rebuildJsonResponse(res, nextData);
            }).catch(function () {
              return res;
            });
          });
        }

        // 2. GET /api/sessions/<id> (release boot guard once active session finishes loading)
        if (meta.method === "GET") {
          var singleId = matchSingleSessionId(meta.pathname);
          if (singleId && !bootHydrated && bootSessionId && singleId === bootSessionId) {
            return promise.then(function (res) {
              bootHydrated = true;
              if (bootReleaseTimer !== null) {
                clearTimeout(bootReleaseTimer);
                bootReleaseTimer = null;
              }
              if (bootIncludedMismatch) {
                bootIncludedMismatch = false;
                setTimeout(function () {
                  bumpAndRefresh();
                }, 80);
              }
              return res;
            });
          }
        }

        // 3. GET /api/sessions/search
        if (meta.method === "GET" && meta.pathname === "/api/sessions/search") {
          return promise.then(function (res) {
            if (!res || !res.ok) return res;
            return res.clone().json().then(function (data) {
              if (!data || typeof data !== "object" || !Array.isArray(data.results)) {
                return res;
              }
              compat.searchApi = true;
              var target = resolveTarget();
              var excl = hasActiveExclusion();
              if (!target && !excl) return res;
              var nextData = {};
              var keys = Object.keys(data);
              for (var i = 0; i < keys.length; i += 1) {
                nextData[keys[i]] = data[keys[i]];
              }
              nextData.results = target
                ? filterSearchResults(data.results, target)
                : filterSearchResultsByExclusion(data.results);
              return rebuildJsonResponse(res, nextData);
            }).catch(function () {
              return res;
            });
          });
        }

        // 4. GET / POST /api/sessions/ui-state (request body untouched; only copy response)
        if ((meta.method === "GET" || meta.method === "POST") && meta.pathname === "/api/sessions/ui-state") {
          return promise.then(function (res) {
            if (!res || !res.ok) return res;
            return res.clone().json().then(function (data) {
              if (!data || typeof data !== "object" || !data.state || typeof data.state !== "object") {
                return res;
              }
              compat.uiStateApi = true;
              updateFoldersFromUiState(data.state);
              scheduleStateSignal(false);
              var target = resolveTarget();
              var excl = hasActiveExclusion();
              if (!target && !excl && epoch === 0) return res;
              var nextState = target
                ? filterUiStateProjects(data.state, target)
                : excl
                  ? filterUiStateProjectsByExclusion(data.state)
                  : data.state;
              if (typeof nextState.revision === "number" && epoch > 0) {
                var clonedState = {};
                var sKeys = Object.keys(nextState);
                for (var sIdx = 0; sIdx < sKeys.length; sIdx += 1) {
                  clonedState[sKeys[sIdx]] = nextState[sKeys[sIdx]];
                }
                clonedState.revision = nextState.revision + epoch * OFFSET_STEP;
                nextState = clonedState;
              }
              var nextData = {};
              var keys = Object.keys(data);
              for (var i = 0; i < keys.length; i += 1) {
                nextData[keys[i]] = keys[i] === "state" ? nextState : data[keys[i]];
              }
              return rebuildJsonResponse(res, nextData);
            }).catch(function () {
              return res;
            });
          });
        }

        // 5. GET /api/agent/running (NEVER filter running/awaiting/subagents arrays)
        if (meta.method === "GET" && meta.pathname === "/api/agent/running") {
          return promise.then(function (res) {
            if (!res || !res.ok || epoch === 0) return res;
            return res.clone().json().then(function (data) {
              if (!data || typeof data !== "object") return res;
              var nextData = {};
              var keys = Object.keys(data);
              for (var i = 0; i < keys.length; i += 1) {
                nextData[keys[i]] = data[keys[i]];
              }
              if (typeof data.sessionListVersion === "number") {
                nextData.sessionListVersion = data.sessionListVersion + epoch * OFFSET_STEP;
              }
              if (typeof data.sessionUiStateRevision === "number") {
                nextData.sessionUiStateRevision = data.sessionUiStateRevision + epoch * OFFSET_STEP;
              }
              return rebuildJsonResponse(res, nextData);
            }).catch(function () {
              return res;
            });
          });
        }

        return promise;
      };
      compat.wrapped = true;
    } else {
      compat.error = "window.fetch unavailable";
    }
  } catch (error) {
    compat.error = String(error && error.message ? error.message : error);
  }

  installUnreadGuard();
  installUiStateChannelGuard();
  window.__piDesktopSidebarScope = {
    setConfig: setConfig,
    notifyNav: notifyNav,
    readState: function () {
      return JSON.stringify(readStateObject());
    }
  };
  ensureScopeStyle();
  syncScopeButton();
  installHeaderObserver();
})()`;

/** 把目标页签的 SidebarScope 下发给页面桥，并返回最新状态 JSON 字符串。 */
export function buildSetSidebarScopeScript(scope: SidebarScope): string {
  const payload =
    scope.mode === "folder"
      ? {
          mode: "folder",
          folderKey: scope.folderKey,
          folderRoot: scope.folderRoot,
          folderName: scope.folderName ?? "",
          locked: scope.locked === true,
          extraRoots: Array.isArray(scope.extraRoots) ? scope.extraRoots : [],
        }
      : scope.mode === "all"
        ? {
            mode: "all",
            excludedRoots: Array.isArray(scope.excludedRoots) ? scope.excludedRoots : [],
          }
        : { mode: scope.mode };
  return (
    "(() => { try { var b = window.__piDesktopSidebarScope; return b ? b.setConfig(" +
    JSON.stringify(payload) +
    ') : "null"; } catch (e) { return JSON.stringify({ error: String(e) }); } })()'
  );
}

export const SIDEBAR_SCOPE_READ_SCRIPT = String.raw`(() => {
  try {
    var b = window.__piDesktopSidebarScope;
    return b ? b.readState() : "null";
  } catch (e) {
    return JSON.stringify({ error: String(e) });
  }
})()`;

export const SIDEBAR_SCOPE_NOTIFY_NAV_SCRIPT = String.raw`(() => {
  try {
    var b = window.__piDesktopSidebarScope;
    return b ? b.notifyNav() : "null";
  } catch (e) {
    return JSON.stringify({ error: String(e) });
  }
})()`;
