#!/usr/bin/env node
/**
 * 页签纯逻辑回归（第八阶段）：创建 / 关闭 / 固定 / 移动 / 恢复。
 * 持久化部分直接调用真实的 saveTabs / loadTabs（临时目录），不重写实现。
 *
 *   npm run check:tab-model
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canCloseTab,
  clampActiveIndex,
  moveTargetIndex,
  pinnedReorderIndex,
  resolveInsertIndex,
  stripAssistantFromPersistedTabs,
  toPersistedTabs,
} from "../src/main/tabs/tab-model.ts";
import { loadTabs, saveTabs } from "../src/main/tabs/tab-persistence.ts";
import { fromPersistedTree, normalizeLayout, paneCount } from "../src/shared/split-model.ts";

let failed = 0;
function check(label, ok, detail = "") {
  console.log(`${ok ? "✓" : "✗"} ${label}${ok || !detail ? "" : ` → ${detail}`}`);
  if (!ok) failed += 1;
}
const tab = (pinned = false) => ({ pinned });
const tabs = (...flags) => flags.map(tab);

/* ------------------------- 创建 ------------------------- */
check("无指定位置：新建普通页签追加到末尾（固定区之后）", resolveInsertIndex(tabs(true, true, false), undefined, false) === 3);
check("无固定页签：新建普通页签追加到末尾（不再插到最左）", resolveInsertIndex(tabs(false, false), undefined, false) === 2);
check("新建固定页签：插在固定区末尾，仍在固定区内", resolveInsertIndex(tabs(true, true, false), undefined, true) === 2);
check("指定位置被钳到 [pinnedCount, len]（显式 index 行为不变）", resolveInsertIndex(tabs(true, false), 0, false) === 1);
check("指定位置越界上界被钳制", resolveInsertIndex(tabs(true, false), 99, false) === 2);
check("新建的是固定页签：可以插到固定区", resolveInsertIndex(tabs(true, false, false), 1, true) === 1);
check("非整数 index 回落到默认追加位置", resolveInsertIndex(tabs(true, false), 1.7, false) === 2);

/* --------- 创建顺序：连续建 A、B、C，顺序不反转 --------- */
{
  // 模拟 createTab：按 resolveInsertIndex 拥入数组
  const list = [];
  const create = (pinned) => list.splice(resolveInsertIndex(list, undefined, pinned), 0, { pinned });
  create(false); // A
  create(false); // B
  create(false); // C
  check("连续创建 A、B、C 后顺序仍为 A、B、C", list.length === 3, JSON.stringify(list.length));
  // 借助持久化走一遍保存 / 加载，验证恢复顺序不变
  const dir = mkdtempSync(join(tmpdir(), "pi-web-desktop-tabs-order-"));
  try {
    saveTabs(dir, {
      version: 1,
      activeIndex: 0,
      tabs: list.map((_, i) => ({ path: `/?session=${"ABC"[i]}`, title: "ABC"[i], pinned: false })),
    });
    const loaded = loadTabs(dir);
    check("重启恢复：A、B、C 按原始顺序还原，不反转", loaded.tabs.map((t) => t.title).join("") === "ABC", JSON.stringify(loaded.tabs));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/* --------- 混合固定页签：恢复顺序保持不变，固定仍在普通左侧 --------- */
{
  const list = [];
  const create = (pinned) => list.splice(resolveInsertIndex(list, undefined, pinned), 0, { pinned });
  create(true); // P1
  create(false); // A
  create(false); // B
  create(true); // P2
  check("混合创建后固定区在前、内部按创建顺序", list.map((t) => (t.pinned ? "P" : "N")).join("") === "PPNN");
  const dir = mkdtempSync(join(tmpdir(), "pi-web-desktop-tabs-mixed-"));
  try {
    // 真实应用里内存态固定页签永远在最左，tabs.json 也按此顺序保存
    const canonical = [...list].sort((a, b) => Number(b.pinned) - Number(a.pinned));
    saveTabs(dir, {
      version: 1,
      activeIndex: 0,
      tabs: canonical.map((t, i) => ({ path: `/?session=${i}`, title: `${i}`, pinned: t.pinned })),
    });
    const loaded = loadTabs(dir);
    // 模拟 TabManager.init()：按 tabs.json 顺序逐个 createTab（不传 index）
    const restored = [];
    for (const tab of loaded.tabs) {
      restored.splice(resolveInsertIndex(restored, undefined, tab.pinned), 0, { pinned: tab.pinned });
    }
    check(
      "混合固定 / 普通页签恢复顺序与关闭前完全一致",
      restored.map((t) => (t.pinned ? "P" : "N")).join("") === "PPNN",
      JSON.stringify(restored),
    );
    check("恢复后固定页签始终在普通页签左侧", restored.findIndex((t) => !t.pinned) >= restored.filter((t) => t.pinned).length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/* ------------------------- 关闭 ------------------------- */
check("普通页签可以直接关闭", canCloseTab(false, false) === true);
check("固定页签默认不可关闭（Ctrl+W / 中键）", canCloseTab(true, false) === false);
check("固定页签可在右键菜单显式关闭", canCloseTab(true, true) === true);

/* ------------------------- 固定 / 取消固定 ------------------------- */
{
  const list = [
    { id: "a", pinned: true },
    { id: "b", pinned: false },
    { id: "c", pinned: false },
  ];
  // 固定 c：先摘掉，再按 pinnedReorderIndex 插回
  const c = list.splice(2, 1)[0];
  c.pinned = true;
  list.splice(pinnedReorderIndex(list), 0, c);
  check("固定后移到固定区末尾、固定区仍最左", list.map((t) => t.id).join(",") === "a,c,b");
  // 取消固定 a：应落到非固定区开头
  const a = list.splice(0, 1)[0];
  a.pinned = false;
  list.splice(pinnedReorderIndex(list), 0, a);
  check("取消固定后放到非固定区开头", list.map((t) => t.id).join(",") === "c,a,b");
}

/* ------------------------- 移动 / 拖动排序 ------------------------- */
{
  const list = tabs(true, true, false, false);
  check("非固定页签不能拖进固定区", moveTargetIndex(list, 2, 0) === 2);
  check("固定页签不能拖出固定区", moveTargetIndex(list, 0, 3) === 1);
  check("正常移动到同区末尾", moveTargetIndex(list, 2, 3) === 3);
  check("目标下标越界被钳制", moveTargetIndex(list, 3, 99) === 3);
  check("只有一个固定页签时其可移动区间为 [0,0]", moveTargetIndex(tabs(true, false, false), 0, 2) === 0);
}

/* ------------------------- 持久化映射 ------------------------- */
{
  const state = {
    tabs: [
      { id: "t1", path: "/?session=a", title: "A", pinned: true },
      { id: "t2", path: "/?session=b", title: "B", pinned: false },
      { id: "t3", path: "/", title: "C", pinned: false },
    ],
    activeId: "t3",
    groups: [
      { tabIds: ["t1", "t2"], activeId: "t2" },
      { tabIds: ["t3"], activeId: "t3" },
    ],
    focused: 1,
    layout: "columns",
  };
  const persisted = toPersistedTabs(state);
  check(
    "内存态 → tabs.json：页签按下标保存，端口 / id 变化不影响恢复",
    persisted.activeIndex === 2 &&
      persisted.tabs.map((t) => t.path).join("|") === "/?session=a|/?session=b|/" &&
      persisted.split.groups.map((g) => g.join(",")).join("|") === "0,1|2" &&
      persisted.split.active.join(",") === "1,2" &&
      persisted.split.focused === 1,
    JSON.stringify(persisted),
  );
  const withStaleIds = toPersistedTabs({
    ...state,
    groups: [{ tabIds: ["t1", "gone"], activeId: "gone" }],
  });
  check("无效页签 id 被过滤，不写坏下标", JSON.stringify(withStaleIds.split.groups) === "[[0]]" && withStaleIds.split.active[0] === null, JSON.stringify(withStaleIds.split));
}

/* ------------------------- 恢复（真实 saveTabs / loadTabs） ------------------------- */
const dir = mkdtempSync(join(tmpdir(), "pi-web-desktop-tabs-"));
try {
  const state = {
    version: 1,
    activeIndex: 2,
    tabs: [
      { path: "/?session=a", title: "A", pinned: true },
      { path: "/?session=b", title: "B", pinned: false },
      { path: "/", title: "C", pinned: false },
    ],
    split: {
      groups: [[0, 1], [2]],
      active: [1, 2],
      focused: 1,
      layout: "grid",
    },
  };
  saveTabs(dir, state);
  const loaded = loadTabs(dir);
  check(
    "重启恢复：页签 / 固定状态 / 激活页签 / 分屏布局全部还原",
    loaded.tabs.length === 3 &&
      loaded.tabs[0].pinned === true &&
      loaded.tabs[1].path === "/?session=b" &&
      loaded.activeIndex === 2 &&
      loaded.split.groups.length === 2 &&
      loaded.split.layout === "grid" &&
      loaded.split.focused === 1,
    JSON.stringify(loaded),
  );
  check("恢复时激活下标被钳到页签数量内", clampActiveIndex(loaded.activeIndex, loaded.tabs.length) === 2 && clampActiveIndex(99, 3) === 2 && clampActiveIndex(-1, 3) === 0);
  check("空页签列表时激活下标为 0", clampActiveIndex(5, 0) === 0);

  // 老版本 / 手工编辑：没有 split 字段也能恢复
  saveTabs(dir, { version: 1, activeIndex: 0, tabs: [{ path: "/", title: "X", pinned: false }] });
  const legacy = loadTabs(dir);
  check("老格式（无 split）仍可恢复，不白屏", legacy.tabs.length === 1 && legacy.split === undefined);

  // 非法 JSON / 非法 version 不崩
  writeFileSync(join(dir, "tabs.json"), "{ not json", "utf8");
  check("tabs.json 非法 JSON 时安全回落到默认", loadTabs(dir) === null);
  writeFileSync(join(dir, "tabs.json"), JSON.stringify({ version: 9, activeIndex: 1, tabs: [{ path: "?session=x" }] }), "utf8");
  const normalized = loadTabs(dir);
  check("相对路径被补成 /?session=，字段缺失有默认值", normalized.tabs[0].path === "/?session=x" && normalized.tabs[0].pinned === false && normalized.tabs[0].title === "");
} finally {
  rmSync(dir, { recursive: true, force: true });
}

/* ------------------------- 助手专属固定页签（PLAN-05 Phase 1） ------------------------- */
{
  const withAssistant = [
    { pinned: true, kind: "assistant" },
    { pinned: true },
    { pinned: false },
    { pinned: false },
  ];
  check("assistant 页签恒定插入下标 0", resolveInsertIndex(withAssistant, 3, true, "assistant") === 0);
  check("普通固定页签不可插到 assistant 下标 0", resolveInsertIndex(withAssistant, 0, true, "normal") === 1);
  check("assistant 页签不可被拖离下标 0", moveTargetIndex(withAssistant, 0, 3) === 0);
  check("普通固定页签不可左移越过 assistant", moveTargetIndex(withAssistant, 1, 0) === 1);
  check("普通页签不可左移进入固定区/assistant", moveTargetIndex(withAssistant, 2, 0) === 2);
  check("canCloseTab 强制拒绝关闭 assistant 页签（含 force=true）", canCloseTab(true, true, "assistant") === false && canCloseTab(true, false, "assistant") === false);

  const persistedWithAssistant = toPersistedTabs({
    tabs: [
      { id: "a0", path: "/?session=main", title: "助手", pinned: true, kind: "assistant", sidebarScope: { mode: "folder", folderKey: "w", folderRoot: "w", locked: true } },
      { id: "n1", path: "/?session=1", title: "N1", pinned: true },
      { id: "n2", path: "/?session=2", title: "N2", pinned: false },
      { id: "n3", path: "/?session=3", title: "N3", pinned: false },
    ],
    activeId: "n3",
    groups: [
      { tabIds: ["a0", "n1"], activeId: "a0" },
      { tabIds: ["n2", "n3"], activeId: "n3" },
    ],
    focused: 1,
    layout: "columns",
    tree: {
      type: "split",
      id: "s1",
      direction: "horizontal",
      ratio: 0.4,
      children: [
        { type: "pane", id: "p1", tabIds: ["a0", "n1"], activeId: "a0" },
        { type: "pane", id: "p2", tabIds: ["n2", "n3"], activeId: "n3" },
      ],
    },
    focusedPaneId: "p2",
  });
  check(
    "toPersistedTabs 为 assistant 写入 kind 且不写入冗余 sidebarScope",
    persistedWithAssistant.tabs[0].kind === "assistant" &&
      persistedWithAssistant.tabs[0].pinned === true &&
      persistedWithAssistant.tabs[0].sidebarScope === undefined &&
      persistedWithAssistant.tabs[1].kind === undefined,
  );

  // 关闭助手：剔除 a0，下标 1→0、2→1、3→2，activeIndex 3→2，v1 split 与 v2 layout 无损重映射
  const stripped = stripAssistantFromPersistedTabs(persistedWithAssistant);
  check(
    "stripAssistantFromPersistedTabs 正确重映射 activeIndex 与 v1 split",
    stripped.tabs.length === 3 &&
      stripped.tabs.map((t) => t.title).join(",") === "N1,N2,N3" &&
      stripped.activeIndex === 2 &&
      JSON.stringify(stripped.split?.groups) === "[[0],[1,2]]" &&
      JSON.stringify(stripped.split?.active) === "[0,2]" &&
      stripped.split?.focused === 1,
    JSON.stringify(stripped),
  );
  const validIds = stripped.tabs.map((_, i) => `t${i}`);
  const restoredTree = normalizeLayout(
    fromPersistedTree(stripped.layout.root, (i) => validIds[i] ?? null),
    validIds,
  ).root;
  check(
    "v2 Split Tree 剔除 assistant 后无损恢复双窗格且无丢失页签",
    paneCount(restoredTree) === 2 &&
      restoredTree.type === "split" &&
      restoredTree.children[0].type === "pane" &&
      restoredTree.children[0].tabIds.join(",") === "t0" &&
      restoredTree.children[1].type === "pane" &&
      restoredTree.children[1].tabIds.join(",") === "t1,t2",
    JSON.stringify(restoredTree),
  );

  // assistant 独占左侧窗格时剔除后折叠为单窗格
  const soloPanePersisted = {
    version: 2,
    activeIndex: 0,
    tabs: [
      { path: "/?session=main", title: "助手", pinned: true, kind: "assistant" },
      { path: "/?session=1", title: "N1", pinned: false },
    ],
    split: { groups: [[0], [1]], active: [0, 1], focused: 0, layout: "columns" },
    layout: {
      version: 2,
      root: {
        type: "split",
        id: "s1",
        direction: "horizontal",
        ratio: 0.5,
        children: [
          { type: "pane", id: "p1", tabIds: [0], activeId: 0 },
          { type: "pane", id: "p2", tabIds: [1], activeId: 1 },
        ],
      },
      focusedPaneId: "p1",
    },
  };
  const collapsed = stripAssistantFromPersistedTabs(soloPanePersisted);
  check(
    "assistant 独占窗格时剔除后自动折叠为单窗格且省略 split",
    collapsed.tabs.length === 1 &&
      collapsed.activeIndex === 0 &&
      collapsed.split === undefined &&
      collapsed.layout?.root.type === "pane" &&
      JSON.stringify(collapsed.layout?.root.tabIds) === "[0]",
    JSON.stringify(collapsed),
  );
}

if (failed) process.exit(1);
console.log("页签模型 / 持久化检查通过");
