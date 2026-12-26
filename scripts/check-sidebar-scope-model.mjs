#!/usr/bin/env node
/**
 * PLAN-04 纯逻辑与持久化兼容回归（src/main/tabs/sidebar-scope-model.ts）。
 *
 *   npm run check:sidebar-scope-model
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SIDEBAR_SCOPE,
  isPersistedNonDefaultScope,
  normalizeExcludedRoots,
  normalizeFolderPath,
  normalizeSidebarScope,
  sameSidebarScope,
  toPersistedSidebarScope,
  withExcludedRoots,
} from "../src/main/tabs/sidebar-scope-model.ts";
import { SIDEBAR_SCOPE_ACTION_PREFIX, SIDEBAR_SCOPE_READ_SCRIPT } from "../src/main/tabs/sidebar-scope-bridge.ts";
import { SidebarScopeManager } from "../src/main/tabs/sidebar-scope-manager.ts";
import { toPersistedTabs } from "../src/main/tabs/tab-model.ts";
import { loadTabs, saveTabs } from "../src/main/tabs/tab-persistence.ts";

let failed = 0;
function check(label, ok, detail = "") {
  console.log(`${ok ? "✓" : "✗"} ${label}${ok || !detail ? "" : ` → ${detail}`}`);
  if (!ok) failed += 1;
}

/* ---- 路径规范化（Windows 盘符大小写 / 分隔符 / 尾斜杠） ---- */
check(
  "Windows 路径大小写与分隔符规范化",
  normalizeFolderPath("D:\\Work\\ProjectA\\") === normalizeFolderPath("d:/work/projecta"),
);
check("保留 Windows 盘符根目录", normalizeFolderPath("C:\\") === "c:/");

/* ---- Scope 校验与等价判定 ---- */
check("默认值是 all", DEFAULT_SIDEBAR_SCOPE.mode === "all");
check("非法/缺失 scope 回落 all", normalizeSidebarScope(null).mode === "all" && normalizeSidebarScope({ mode: "weird" }).mode === "all");
check("空 folder scope 回落 all", normalizeSidebarScope({ mode: "folder" }).mode === "all");
check("current scope 保留", normalizeSidebarScope({ mode: "current" }).mode === "current");
check(
  "folder scope 大小写不同仍判等价",
  sameSidebarScope(
    { mode: "folder", folderKey: "D:\\App\\", folderRoot: "D:\\App\\" },
    { mode: "folder", folderKey: "d:/app", folderRoot: "d:/app" },
  ),
);
check("all 不写入持久化标记", !isPersistedNonDefaultScope({ mode: "all" }) && !isPersistedNonDefaultScope(undefined));
check("current/folder 写入持久化标记", isPersistedNonDefaultScope({ mode: "current" }));
check(
  "locked 标志与 extraRoots 规范化、等价比较与持久化剥离",
  normalizeSidebarScope({ mode: "folder", folderKey: "w", folderRoot: "w", locked: true, extraRoots: ["D:\\Tasks\\", "d:/tasks"] }).locked === true &&
    normalizeSidebarScope({ mode: "folder", folderKey: "w", folderRoot: "w", locked: true, extraRoots: ["D:\\Tasks\\", "d:/tasks"] }).extraRoots?.length === 1 &&
    !sameSidebarScope(
      { mode: "folder", folderKey: "w", folderRoot: "w", locked: true },
      { mode: "folder", folderKey: "w", folderRoot: "w" },
    ) &&
    !sameSidebarScope(
      { mode: "folder", folderKey: "w", folderRoot: "w", locked: true, extraRoots: ["D:\\Tasks"] },
      { mode: "folder", folderKey: "w", folderRoot: "w", locked: true },
    ) &&
    sameSidebarScope(
      { mode: "folder", folderKey: "w", folderRoot: "w", locked: true, extraRoots: ["D:\\Tasks\\"] },
      { mode: "folder", folderKey: "w", folderRoot: "w", locked: true, extraRoots: ["d:/tasks"] },
    ) &&
    toPersistedSidebarScope({ mode: "folder", folderKey: "w", folderRoot: "w", locked: true, extraRoots: ["D:\\Tasks"] })?.locked === undefined &&
    toPersistedSidebarScope({ mode: "folder", folderKey: "w", folderRoot: "w", locked: true, extraRoots: ["D:\\Tasks"] })?.extraRoots === undefined,
);
check(
  "excludedRoots 去重规范化、等价比较与 withExcludedRoots",
  normalizeExcludedRoots(["D:\\Data\\Assistant\\", "d:/data/assistant", "", "D:\\Data\\General"]).length === 2 &&
    sameSidebarScope(
      withExcludedRoots({ mode: "all" }, ["D:\\A\\", "D:\\B"]),
      withExcludedRoots({ mode: "all" }, ["d:/b", "d:/a"]),
    ) &&
    !sameSidebarScope({ mode: "all" }, withExcludedRoots({ mode: "all" }, ["D:\\A"])) &&
    toPersistedSidebarScope(withExcludedRoots({ mode: "all" }, ["D:\\A"])) === undefined,
);

/* ---- 持久化兼容（tabs.json） ---- */
const dir = mkdtempSync(join(tmpdir(), "pi-web-desktop-scope-"));
try {
  const persisted = toPersistedTabs({
    tabs: [
      { id: "t1", path: "/?session=a1", title: "A", pinned: false, sidebarScope: { mode: "all" } },
      { id: "t2", path: "/?session=b1", title: "B", pinned: false, sidebarScope: { mode: "current" } },
      {
        id: "t3",
        path: "/",
        title: "C",
        pinned: false,
        sidebarScope: { mode: "folder", folderKey: "d:/proja", folderRoot: "D:\\projA", folderName: "projA" },
      },
    ],
    activeId: "t1",
    groups: [{ tabIds: ["t1", "t2", "t3"], activeId: "t1" }],
    focused: 0,
    layout: "columns",
  });
  check("all 模式不写冗余 sidebarScope 字段", persisted.tabs[0].sidebarScope === undefined);
  saveTabs(dir, persisted);
  const loaded = loadTabs(dir);
  check(
    "重启恢复：current 与 folder scope 原样还原",
    loaded.tabs[0].sidebarScope === undefined &&
      loaded.tabs[1].sidebarScope?.mode === "current" &&
      loaded.tabs[2].sidebarScope?.mode === "folder" &&
      loaded.tabs[2].sidebarScope?.folderName === "projA",
    JSON.stringify(loaded.tabs),
  );

  // 老格式 + 非法 scope 字段兼容
  writeFileSync(
    join(dir, "tabs.json"),
    JSON.stringify({
      version: 2,
      activeIndex: 0,
      tabs: [
        { path: "/", title: "Old", pinned: false },
        { path: "/?session=x", title: "Bad", pinned: false, sidebarScope: { mode: "bogus" } },
      ],
    }),
    "utf8",
  );
  const legacy = loadTabs(dir);
  check(
    "老格式无 sidebarScope 或非法值均安全回落",
    legacy.tabs[0].sidebarScope === undefined && legacy.tabs[1].sidebarScope === undefined,
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}

/* ---- SidebarScopeManager 行为回归（state 信号 / refresh 超时 / 多页签聚合） ---- */
function makeMockContents(execImpl) {
  const listeners = new Map();
  const calls = [];
  return {
    calls,
    isDestroyed: () => false,
    executeJavaScript: async (code, userGesture) => {
      calls.push({ code, userGesture });
      return execImpl(code, userGesture);
    },
    on: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
    },
    off: (ev, fn) => {
      listeners.get(ev)?.delete(fn);
    },
    emit: (ev, ...args) => {
      for (const fn of listeners.get(ev) || []) fn(...args);
    },
  };
}

{
  let lastCompat = null;
  const manager = new SidebarScopeManager({
    enabled: true,
    onState: () => {},
    onCompatibility: (v) => { lastCompat = v; },
  });
  const payload = JSON.stringify({
    installed: true,
    wrapped: true,
    mode: "all",
    currentFolder: null,
    resolvedTarget: null,
    folders: [{ key: "d:/proja", root: "D:\\projA", name: "projA", count: 3 }],
    compat: {
      installed: true,
      wrapped: true,
      sessionsApi: true,
      uiStateApi: true,
      searchApi: false,
      headerAnchor: true,
      unreadGuard: true,
      channelGuard: true,
      error: null,
    },
  });
  const wc1 = makeMockContents((code) => (code === SIDEBAR_SCOPE_READ_SCRIPT ? payload : "null"));
  manager.attach("t1", wc1, () => ({ mode: "all" }));
  wc1.emit("console-message", { message: `${SIDEBAR_SCOPE_ACTION_PREFIX}{"action":"state"}` });
  await new Promise((r) => setTimeout(r, 20));
  check(
    "state 信号触发 READ 脚本并更新 folders 与 compatible 结论（userGesture=false）",
    wc1.calls.some((c) => c.code === SIDEBAR_SCOPE_READ_SCRIPT && c.userGesture === false) &&
      manager.allFolders().length === 1 &&
      lastCompat?.level === "compatible",
    JSON.stringify({ calls: wc1.calls.length, folders: manager.allFolders(), lastCompat }),
  );

  const wc2 = makeMockContents(async () => {
    throw new Error("boom");
  });
  manager.attach("t2", wc2, () => ({ mode: "all" }));
  await manager.installAndApply("t2", wc2, { mode: "all" });
  check(
    "多页签聚合：t2 注入失败且 t1 正常 → degraded",
    lastCompat?.level === "degraded" && lastCompat.reason.includes("1 个页签"),
    JSON.stringify(lastCompat),
  );
  manager.detach("t2", wc2);
  check("detach 失败页签后聚合结论恢复 compatible", lastCompat?.level === "compatible", JSON.stringify(lastCompat));

  const wcTimeout = makeMockContents(() => new Promise(() => {}));
  const ok = await manager.refresh("t3", wcTimeout, 25);
  check("refresh 超时返回 false 且不抛错", ok === false);
  manager.dispose();
}

if (failed) process.exit(1);
console.log("左侧对话分组筛选模型检查通过");
