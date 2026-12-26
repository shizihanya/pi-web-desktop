/**
 * Windows 通知兼容补丁（只在 Windows 启用，可独立关闭）。
 *
 * pi-web 的任务完成通知优先走 ServiceWorkerRegistration.showNotification()，
 * 实测 Electron/Windows 上这条路径会 resolve 但根本没有 toast；而 pi-web 一旦成功就直接
 * 返回 "service-worker"，不再回落 new Notification()。另外 WebContentsView 在主窗口失焦后
 * 仍报告 document.hasFocus() === true，会让 pi-web 判定「页面仍在前台」而不发通知。
 *
 * 补丁负责：
 *  1. 让 SW showNotification reject，回落到 window.Notification；
 *  2. 用 __piDesktopWindowFocused 把 BrowserWindow 焦点同步给 document.hasFocus()；
 *  3. 包装 Notification 构造器，把页签名拼进通知标题；
 *  4. Windows 下把通知交给主进程创建带 launch 的 Toast，并保留上游 onclick；
 *  5. preload 缺失时回落到 Chromium Web Notification 与 Plan 01 点击桥。
 *
 * 幂等：dom-ready / did-finish-load 各执行一次；页面 realm 重建后自动重新安装。
 * 注入脚本返回 JSON 诊断，交给 compat.ts 做 notificationCompatible 判定；
 * 上游改了通知实现时优先降级（保留原生），而不是强行改写新的实现。
 */

export interface NotificationPatchResult {
  hasNotification: boolean;
  hasDocumentHasFocus: boolean;
  hasServiceWorkerRegistration: boolean;
  focusPatchInstalled: boolean;
  swPatchInstalled: boolean;
  notificationWrapped: boolean;
  toastBridgeInstalled: boolean;
  error: string | null;
}

export const WINDOWS_NOTIFICATION_PATCH = String.raw`(() => {
  var result = {
    hasNotification: false,
    hasDocumentHasFocus: false,
    hasServiceWorkerRegistration: false,
    focusPatchInstalled: false,
    swPatchInstalled: false,
    notificationWrapped: false,
    toastBridgeInstalled: false,
    error: null
  };
  try {
    result.hasNotification = typeof window.Notification === "function";
    result.hasDocumentHasFocus = typeof document.hasFocus === "function";
    var proto = window.ServiceWorkerRegistration && window.ServiceWorkerRegistration.prototype;
    result.hasServiceWorkerRegistration = !!proto;

    if (window.__piDesktopWindowFocused === undefined) {
      window.__piDesktopWindowFocused = true;
    }
    if (!document.__piDesktopHasFocusPatch && result.hasDocumentHasFocus) {
      var original = document.hasFocus.bind(document);
      Object.defineProperty(document, "hasFocus", {
        configurable: true,
        writable: true,
        value: function () {
          return window.__piDesktopWindowFocused === false ? false : original();
        }
      });
      Object.defineProperty(document, "__piDesktopHasFocusPatch", { value: true });
    }
    result.focusPatchInstalled = !!document.__piDesktopHasFocusPatch;

    if (proto && !proto.__piDesktopNotificationPatch) {
      proto.showNotification = function () {
        return Promise.reject(new Error("pi-web-desktop: force window.Notification fallback"));
      };
      Object.defineProperty(proto, "__piDesktopNotificationPatch", { value: true });
    }
    result.swPatchInstalled = !!(proto && proto.__piDesktopNotificationPatch);

    var OriginalNotification = window.Notification;
    var bridge = window.__piDesktopNotificationBridge;
    result.toastBridgeInstalled = !!(
      bridge && typeof bridge.create === "function" && typeof bridge.onActivated === "function"
    );

    if (OriginalNotification && !window.__piDesktopNotificationWrapped) {
      var tabTitle = function () {
        try {
          return (document.title || "").replace(/\s*[-\u2013\u2014]\s*Pi\s*Web\s*$/i, "").trim();
        } catch (e) { return ""; }
      };
      var finalTitleOf = function (title) {
        var finalTitle = typeof title === "string" ? title : "";
        try {
          var tab = tabTitle();
          if (tab && finalTitle && finalTitle.indexOf(tab) === -1) {
            finalTitle = tab + " \u2014 " + finalTitle;
          } else if (tab && !finalTitle) {
            finalTitle = tab;
          }
        } catch (e) {}
        return finalTitle;
      };
      var fallbackNotification = function (finalTitle, options) {
        var native = new OriginalNotification(finalTitle, options);
        try {
          if (typeof native.addEventListener === "function") {
            var reported = false;
            native.addEventListener("click", function () {
              if (reported) return;
              reported = true;
              try {
                var b = window.__piDesktopNotificationBridge;
                if (b && typeof b.clicked === "function") b.clicked();
              } catch (e) {}
            });
          }
        } catch (e) {}
        return native;
      };

      var activeInstances = Object.create(null);
      var activeOrder = [];
      var boundBridge = null;
      var MAX_INSTANCES = 100;

      var unregisterInstance = function (id) {
        if (!id) return;
        delete activeInstances[id];
        var idx = activeOrder.indexOf(id);
        if (idx >= 0) activeOrder.splice(idx, 1);
      };

      var registerInstance = function (id, instance) {
        activeInstances[id] = instance;
        var idx = activeOrder.indexOf(id);
        if (idx >= 0) activeOrder.splice(idx, 1);
        activeOrder.push(id);
        while (activeOrder.length > MAX_INSTANCES) {
          var oldest = activeOrder.shift();
          if (oldest) delete activeInstances[oldest];
        }
      };

      var ensureBridgeListener = function (activeBridge) {
        if (boundBridge === activeBridge) return;
        boundBridge = activeBridge;
        activeBridge.onActivated(function (payload) {
          var target = payload && payload.id ? activeInstances[payload.id] : null;
          if (target && !target.__closed) target.__dispatchClick();
        });
      };

      var emitListeners = function (instance, type, inlineHandler) {
        try {
          if (typeof inlineHandler === "function") inlineHandler.call(instance, {});
        } catch (e) {}
        try {
          var list = instance.__listeners[type] || [];
          for (var i = 0; i < list.length; i += 1) list[i].call(instance, {});
        } catch (e) {}
      };

      class PiDesktopNotification {
        constructor(title, options) {
          var finalTitle = finalTitleOf(title);
          var opts = options || {};
          var activeBridge = window.__piDesktopNotificationBridge;
          if (!activeBridge || typeof activeBridge.create !== "function" ||
              typeof activeBridge.onActivated !== "function") {
            return fallbackNotification(finalTitle, options);
          }

          this.title = finalTitle;
          this.body = typeof opts.body === "string" ? opts.body : "";
          this.tag = opts.tag === undefined || opts.tag === null ? "" : String(opts.tag);
          this.silent = opts.silent === true;
          this.__onclick = null;
          this.__onclose = null;
          this.__onshow = null;
          this.__onerror = null;
          this.__listeners = {};
          this.__closed = false;
          this.__id = null;

          var id = null;
          try {
            id = activeBridge.create({
              title: finalTitle,
              body: this.body,
              tag: this.tag,
              silent: this.silent
            });
          } catch (e) {}
          if (typeof id !== "string" || !id) {
            return fallbackNotification(finalTitle, options);
          }
          if (id.indexOf("suppressed:") === 0) {
            this.__id = id;
            this.__closed = true;
            return;
          }

          this.__id = id;
          var self = this;
          try {
            registerInstance(id, self);
            ensureBridgeListener(activeBridge);
          } catch (e) {}

          try {
            setTimeout(function () {
              if (!self.__closed) emitListeners(self, "show", self.__onshow);
            }, 0);
          } catch (e) {}
        }

        get onclick() { return this.__onclick; }
        set onclick(fn) { this.__onclick = typeof fn === "function" ? fn : null; }

        get onclose() { return this.__onclose; }
        set onclose(fn) { this.__onclose = typeof fn === "function" ? fn : null; }

        get onshow() { return this.__onshow; }
        set onshow(fn) { this.__onshow = typeof fn === "function" ? fn : null; }

        get onerror() { return this.__onerror; }
        set onerror(fn) { this.__onerror = typeof fn === "function" ? fn : null; }

        __dispatchClick() {
          if (this.__closed) return;
          this.__closed = true;
          unregisterInstance(this.__id);
          emitListeners(this, "click", this.__onclick);
          emitListeners(this, "close", this.__onclose);
        }

        addEventListener(type, listener) {
          if (typeof listener !== "function") return;
          if (!this.__listeners[type]) this.__listeners[type] = [];
          this.__listeners[type].push(listener);
        }

        removeEventListener(type, listener) {
          var list = this.__listeners[type] || [];
          var index = list.indexOf(listener);
          if (index >= 0) list.splice(index, 1);
        }

        close() {
          if (this.__closed) return;
          this.__closed = true;
          unregisterInstance(this.__id);
          try {
            var b = window.__piDesktopNotificationBridge;
            if (b && typeof b.close === "function" && this.__id) b.close(this.__id);
          } catch (e) {}
          emitListeners(this, "close", this.__onclose);
        }
      }

      try {
        Object.setPrototypeOf(PiDesktopNotification, OriginalNotification);
      } catch (e) {}
      window.Notification = PiDesktopNotification;
      Object.defineProperty(window, "__piDesktopNotificationWrapped", { value: true });
    }
    result.notificationWrapped = !!window.__piDesktopNotificationWrapped;
  } catch (error) {
    result.error = String(error && error.message ? error.message : error);
  }
  return JSON.stringify(result);
})()`;

/** 只检测 Web API 形状，不打补丁（用于「通知增强关闭」时也能给出兼容性结论） */
export const NOTIFICATION_COMPAT_SCRIPT = String.raw`(() => {
  try {
    var proto = window.ServiceWorkerRegistration && window.ServiceWorkerRegistration.prototype;
    var bridge = window.__piDesktopNotificationBridge;
    return JSON.stringify({
      hasNotification: typeof window.Notification === "function",
      hasDocumentHasFocus: typeof document.hasFocus === "function",
      hasServiceWorkerRegistration: !!proto,
      focusPatchInstalled: !!document.__piDesktopHasFocusPatch,
      swPatchInstalled: !!(proto && proto.__piDesktopNotificationPatch),
      notificationWrapped: !!window.__piDesktopNotificationWrapped,
      toastBridgeInstalled: !!(bridge && typeof bridge.create === "function" && typeof bridge.onActivated === "function"),
      error: null
    });
  } catch (error) {
    return JSON.stringify({ error: String(error && error.message ? error.message : error) });
  }
})()`;
