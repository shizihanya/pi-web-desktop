# PLAN-04：左侧对话分组按文件夹筛选（与顶部页签强绑定）

> 目标：在零修改 `@agegr/pi-web` 上游源码、依赖和 `.next` 构建产物的前提下，让每个桌面顶部页签独立控制左侧对话列表的文件夹显示范围（全部组 / 跟随当前页签文件夹 / 锁定指定文件夹），置顶、归档和搜索结果保持一致。
> 约束：严格遵循 `AGENTS.md`——上游零侵入、桌面独立实现、支持环境变量独立关闭（`PI_WEB_DESKTOP_DISABLE_SIDEBAR_SCOPE=1`）和运行时 `compat.ts` 自动降级。
> 上游实证基线：本机 `@agegr/pi-web` **v0.25.0**。

配套：[上游兼容性清单](development/pi-web-compatibility.md) · [PLAN-01 独立输入工作区](PLAN-01-independent-input-workspace.md) · [PLAN-03 顶部栏重设计](PLAN-03-topbar-tabs-delivery.md)

---

## 一、核心需求与已确认的产品规则

| # | 规则 | 确认方案 |
| --- | --- | --- |
| 1 | 置顶对话 | **严格按选定文件夹隔离**：仅显示选定文件夹内的置顶对话；置顶/取消置顶仍走上游 `POST /api/sessions/ui-state`，跨页签实时共享。 |
| 2 | 归档对话 | **严格按选定文件夹过滤**：仅显示选定文件夹内的归档对话；当前文件夹无归档对话时不显示归档入口（上游 `archivedCount > 0` 才渲染 `footer-archived`，过滤后自动隐藏）。 |
| 3 | 绑定关系 | `SidebarScope`（`all` / `current` / `folder`）**强绑定到顶部页签（Tab）本身**，允许同一文件夹打开多个页签与分屏，互相独立。新建普通页签默认 `all`；复制页签（`duplicateTab`）继承来源页签的 Scope。 |
| 4 | 当前对话保护 | 切换 Scope 不关闭右侧正在打开的 ChatWindow；冷启动恢复跨项目 URL（例如 `?session=B1` 且该页签保存了 `folder=A`）时通过首帧挂载守卫放行 `B1`，待 `GET /api/sessions/B1` 完成后再收紧侧栏过滤，避免 `sidebar.sessionNotFound`。若冷启动注入晚于首次 `/api/sessions` 完成，首帧可能短暂闪现全量列表后再收紧（已知限制）。 |

---

## 二、上游 `@agegr/pi-web` v0.25.0 只读实证契约

由于左侧栏是绝对定位虚拟滚动列表（`session-tree-row` 使用 React 计算的 `top`/`height`，视窗外行不在 DOM 内），不能通过 CSS/DOM 隐藏行实现筛选。利用每个顶部页签都是独立 `WebContentsView`（独立 JS realm）的架构优势，采用 **Per-Tab 只读响应过滤桥**。

| 接口 | 只读实证返回字段与行为 | 过滤桥策略 |
| --- | --- | --- |
| `GET /api/sessions`（含 `?summary=1`、`?force=1`） | `{ sessions: Session[], sessionListVersion, runningSessionIds, awaitingInputSessionIds, completionNotificationSuppressedSessionIds }`；每条会话含 `id`、`cwd`、`projectRoot`、`projectKey`、`relation.parentSessionId` | 先从完整响应更新未过滤目录缓存 `catalogBySession` / `foldersByKey`，再按目标文件夹过滤 `sessions`（保留子代理/side chat 关联）；`sessionListVersion` 叠加 `epoch * OFFSET_STEP` |
| `GET /api/sessions/<id>`（排除 `/ui-state`、`/search`、`/stats`、`/delete`） | 读取单个会话详情 | 原样透传；若命中冷启动 `bootSessionId`，解除首帧守卫并触发一次延迟重绘收紧侧栏 |
| `GET /api/sessions/search?q=...` | `{ results: [{ session, entryId, blockIndex, ... }], truncated }` | 按 `item.session`（及 `catalogBySession` 兜底）过滤 `results`，保证搜索与侧栏一致 |
| `GET / POST /api/sessions/ui-state` | `{ state: { revision, sessions, projects, projectOrder, projectNames, readAt } }` | **请求体 100% 透传**（置顶/归档写入零拦截）；仅对响应副本更新 `foldersByKey`，并在筛选态过滤 `state.projects` 中的非目标空项目；**不动 `state.sessions`**；`state.revision` 叠加 `epoch * OFFSET_STEP` |
| `GET /api/agent/running` | `{ sessionListVersion, sessionUiStateRevision, runningSessionIds, awaitingInputSessionIds, subagentsActiveSessionIds, serverNow }` | **绝不过滤**运行/等待/子代理数组，仅在 `epoch > 0` 时对数值型 `sessionListVersion`、`sessionUiStateRevision` 叠加 `epoch * OFFSET_STEP` |

### 无刷新即时重绘与跨页签隔离机制

上游在 `visibilitychange` 触发时会立即轮询 `/api/agent/running`，当检测到 `sessionListVersion` 或 `sessionUiStateRevision` 变化时自动重新拉取 `/api/sessions` 与 `/api/sessions/ui-state` 并重绘虚拟列表。切换 Scope、或在 `current` 模式下 URL 切换导致文件夹变化、或冷启动守卫解除时，桥脚本递增 `epoch` 并在页面处于可见态时派发 `document.dispatchEvent(new Event("visibilitychange"))`，实现**无刷新切换且不中断任何正在运行的 Agent**。

补充实证细节：
- 上游本身每 **2.5s** 轮询一次 `/api/agent/running`，且初始加载约 **15s** 窗口内可能跳过刷新；即使不派发事件，最终也会在 ≤2.5s 内收敛。
- 合成 `visibilitychange` 在页面已可见时还会触发上游会话续租、可见时长统计和拖拽取消等监听器，均为无害幂等操作。
- **未读标记保护层**：上游 `onSessionsLoaded` 会按 `/api/sessions` 返回的 ID 裁剪 `localStorage["pi-web:unread-session-ids"]`，并通过 `storage` 事件同步到同分区所有页签。桥内只针对该键包装 `Storage.prototype.setItem` / `removeItem`，保留最近一次过滤隐藏的会话未读项（仅从当前存储值读取，不会复活别处已读的项）；切换 Scope 时通过合成 `StorageEvent` 让上游重新读回完整未读集合，且仅在新 `/api/sessions` 响应到达后才更新/清空 `hiddenSessionIds`。若 `Storage.prototype` 包装失败，`/api/sessions` 自动降级为全量透传并上报 `degraded`。
- **BroadcastChannel 版本号换算**：上游在收到更大的 `ui-state.revision` 后会向 `BroadcastChannel("pi-web:session-ui-state")` 广播 `{ revision }`。桥内只在频道边界做「发送端去偏移、接收端加本页签偏移」（覆盖 `onmessage` 与 `addEventListener("message")`），确保跨页签始终传递原始服务端 `revision`，避免不同 `epoch` 导致连锁重拉。

---

## 三、数据模型与持久化兼容

### 3.1 `SidebarScope` 与 `SidebarFolderInfo`

```ts
export type SidebarScope =
  | { mode: "all" }
  | { mode: "current" }
  | { mode: "folder"; folderKey: string; folderRoot: string; folderName?: string };

export interface SidebarFolderInfo {
  key: string;
  root: string;
  name: string;
  count: number;
}
```

### 3.2 `tabs.json` 向后兼容

- `PersistedTab` 新增可选字段 `sidebarScope?: SidebarScope`。
- `toPersistedTabs()` 仅在 `sidebarScope && sidebarScope.mode !== "all"` 时写出该字段，保持旧版最小结构。
- `loadTabs()` 对缺失或非法的 `sidebarScope` 省略该字段，运行时统一按 `{ mode: "all" }` 处理，不破坏任何旧用户数据。

---

## 四、降级策略与功能开关

- 独立开关：`PI_WEB_DESKTOP_DISABLE_SIDEBAR_SCOPE=1` 可完全关闭页面注入（侧栏头部按钮不注入、页签右键菜单隐藏「左侧分组显示范围」子菜单，pi-web 原生行为零改动）。
- `compat.ts` 新增 `sidebarScope` 独立结论，并由 `SidebarScopeManager` 按 `tabId` 维护后经 `aggregateSidebarScopeVerdicts()` 聚合上报（避免多页签互相覆盖）：
  - 关闭开关或全部页签注入异常 → `disabled`（写明「左侧文件夹筛选已安全降级，pi-web 原生列表不受影响」）
  - 部分页签注入异常、未读标记保护层未安装（此时 `/api/sessions` 自动降级全量透传）或 `BroadcastChannel` 转换未安装 → `degraded`
  - 已包装、保护层就绪且至少成功观测过一次有效的 `/api/sessions` 响应 → `compatible`
  - 其余等待观测 → `unverified`
- 任何 JSON 解析或结构异常都直接原样返回上游 `Response`，绝不抛错、绝不截断原生响应。
- 当文件面板处于「标签页」布局（`.sidebar-tabs-list` 显示导致 `.sidebar-header-spacer` 被上游隐藏）时，按**方案 A** 在 `.sidebar-new-button` 前插入仅图标的备用宿主 `.pi-desktop-scope-fallback-host`；`compat.headerAnchor` 改为检测真实可见性（`display !== "none"`、`visibility !== "hidden"`、`width/height > 0`），并在切回下方布局时自动迁回原位。若两个锚点均不可用，仍可通过页签右键菜单「左侧分组显示范围」兜底。
- **双布局响应式规范**：
  - 文件栏在顶部与会话并列（`.sidebar-tabs-list`）：保持 `.sidebar-header-spacer` 隐藏；备用按钮去重左边框并补齐右分隔线；右侧 **漏斗 / `+` / 放大镜 / 时钟** 统一纯图标显示，极窄态（`data-fit="2"`）按 `clamp(28px, 16.66%, var(--top-bar-height))` 等比收折防裁切。
  - 文件栏在下（`is-files-below`）：`data-fit="0"`（`min-width: 76px`）与 `+ 新建` 同步展示文字、`data-fit="1"` 同步收折为 `36px` 纯图标、`data-fit="2"` 保留漏斗且四图标统一 `30px` 等宽方格；修复 `@container` 内 `.pi-desktop-scope-caret` 选择器权重避免小箭头残留，并在挂载后按需同步 `data-fit`。

---

## 五、文件级改造清单

| 模块 / 文件 | 职责 |
| --- | --- |
| `src/shared/types.ts` | 新增 `SidebarScope`、`SidebarFolderInfo`（不扩大 IPC/Preload 暴露面） |
| `src/main/tabs/sidebar-scope-model.ts` | 精简纯逻辑：路径规范化、Scope 校验、等价判定与持久化标记（运行时过滤逻辑统一收口到桥脚本，避免双份漂移） |
| `src/main/tabs/tab-persistence.ts` & `src/main/tabs/tab-model.ts` | `tabs.json` 可选字段 `sidebarScope` 的向后兼容读写 |
| `src/main/tabs/sidebar-scope-bridge.ts` | 新增独立注入脚本模块（`String.raw`）：只读拦截 `fetch`、冷启动守卫、未读标记保护层、`BroadcastChannel("pi-web:session-ui-state")` 版本换算、无刷新重绘、首次/变更 `state` 就绪信号；在 `.sidebar-header-spacer`（隐藏时回落到 `.sidebar-new-button` 前的仅图标备用宿主）幂等挂载筛选按钮；单击弹出页面内原生主题下拉面板 `.pi-desktop-scope-popover`，右键快速切换 `全部 ↔ 当前` |
| `src/main/tabs/compat.ts` | 新增 `sidebarScope` 兼容性判定 `evaluateSidebarScope` 与多页签聚合 `aggregateSidebarScopeVerdicts` |
| `src/main/tabs/sidebar-scope-manager.ts` | 新增无 Electron 依赖的编排器：attach/detach/dispose、`console-message` 动作信号（`state` / `toggle` / `set` / `new-tab`）接收、`refresh()`（300ms 超时调用 `SIDEBAR_SCOPE_READ_SCRIPT`）、按页签聚合兼容性及文件夹列表汇总 |
| `src/main/tabs/tab-manager.ts` | 接入 Scope 状态、持久化（`setSidebarScope` 仅 `scheduleSave()`）、复制继承、静默缓存更新及 `async showMenu`（弹菜单前 300ms 刷新文件夹列表） |
| `scripts/check-sidebar-scope-model.mjs` | 纯逻辑与持久化兼容回归 |
| `scripts/check-sidebar-scope-bridge.mjs` | Node `vm` 沙箱实跑桥脚本全场景回归 |
| `scripts/check-compat.mjs` & `scripts/check-contracts.mjs` & `package.json` | 接入兼容性测试、契约守卫与 `npm run check` 链 |
| `docs/development/pi-web-compatibility.md` | 补充 `sidebarScope` 依赖与开关文档 |

> 说明：`src/main/ipc.ts`、`src/preload/tabbar.ts` 与 `src/renderer/tabbar/*` 均保持 **0 改动**。

---

## 六、回归验证矩阵

1. **纯逻辑与编排器（`check:sidebar-scope-model`）**：Windows 路径大小写与分隔符规范化、Scope 容错校验与等价判定、`tabs.json` 新旧格式持久化兼容、以及 mock `SidebarScopeManager`（`state` 信号触发读取、`refresh` 超时回退、多页签 `verdictByTab` 聚合与 `detach` 清理）。
2. **桥脚本（`check:sidebar-scope-bridge`）**：`all` 全量透传、`folder` 过滤 `/api/sessions` + `/api/sessions/search` + `/api/sessions/ui-state`（POST 请求体原样透传）、`current` 随 `?session=` / `?cwd=` 切换与空白 `/` 回退、超过 4 层的深层父子/子代理链完整保留、版本偏移 + `visibilitychange` 触发且不过滤运行数组、冷启动跨项目放行与解除、异常 JSON 原样透传、`pi-web:unread-session-ids` 未读保护/跨页签已读不复活/`removeItem` 保护/`StorageEvent` 回灌/缺失降级、`BroadcastChannel("pi-web:session-ui-state")` 双向 revision 换算与非目标频道透传、侧栏主/备用锚点自动切换、双布局窄栏响应式 CSS 规则、下拉面板严格单选 `✓` 与 `set` / `toggle` / `state` 信号。
3. **全量检查与构建**：`npm run check`、`npm run build`、`npm run smoke` 全部退出码为 0。

---

## 七、性能与系统通知设计考量

### 7.1 性能考量
- **精简 IPC 广播**：`sidebarScopes.onState` 仅在主进程内存静默更新 `tab.currentFolder`（不推送 `tabs:changed`、不写盘）；`setSidebarScope` 仅调用 `scheduleSave()` 落盘 `tabs.json`，因为 `TabInfo` 不含 Scope 字段，无需全量快照广播或托盘/草稿刷新。
- **全量模式零额外开销**：当 `mode === "all"` 且 `epoch === 0` 时，`/api/sessions`、`/api/sessions/ui-state`、`/api/sessions/search`、`/api/agent/running` 均直接原样返回上游 `res`，不重新序列化或构造 `Response`。
- **DOM 监听节流**：`installHeaderObserver()` 在按钮可见且无需从备用宿主迁回时直接 O(1) 短路返回；其余情况以 `150ms` 定时器合并 `MutationObserver` 回调，避免 Agent 流式输出高频触发 `querySelector`。
- **状态信号节流**：桥仅在首次成功观测 `/api/sessions` 时立即发送 `state` 信号，后续文件夹签名变化按 `1000ms` 节流。
- **缓存防残留**：`updateCatalogFromSessions()` 每次用全新 `Object.create(null)` 替换 `catalogBySession`，避免已删除会话长期驻留内存。
- **单源运行状态复用**：继续沿用现有 `TabStatusManager`（每轮仅选 1 个页签请求 `/api/agent/running` 共享快照），不额外增加轮询或 SSE 连接。
- **16GB 内存边界说明**：本阶段保持「一页签一 `WebContentsView`」模型以零侵入兼容上游；若后续需要进一步压低多页签内存，可独立演进「非运行/非等待空闲页签休眠」。

### 7.2 系统通知与未读保障
- **后台通知不受筛选影响**：过滤桥只处理侧栏列表/搜索/项目元数据，绝不过滤 `/api/agent/running` 的 `runningSessionIds`、`awaitingInputSessionIds`、`subagentsActiveSessionIds`，也不干扰上游 `window.Notification` 与 [notification-lifecycle.ts](../src/main/tabs/notification-lifecycle.ts) 的 Windows Toast 通道。
- **原生未读标记零误删**：通过 `Storage.prototype` 写入合并保护 `localStorage["pi-web:unread-session-ids"]`，避免筛选页签把其他文件夹的未读红点裁剪并同步给同分区所有页签；切换 Scope 时回灌完整未读集合。
- **跨页签 BroadcastChannel 不连锁重拉**：在 `pi-web:session-ui-state` 频道边界还原/叠加 `revision` 偏移。
- **无刷新重绘不重发通知**：切换 Scope 派发 `visibilitychange` 仅刷新会话列表版本号与虚拟列表，不重载页面、不中断运行中任务、不重复触发完成通知。
- **多页签去重与回跳定位**：多个页签打开同一会话时，主进程 `notification-lifecycle.ts` 继续按原始 `tag` 的 SHA-256 稳定身份去重替换；点击通知按 `tabId` / `path` 激活对应页签，不受其他页签 Scope 影响。
- **后续增强留白**：若未来引入空闲页签休眠（释放无任务的 `WebContentsView`）或发现上游存在无 `tag` 重复通知，应在下一阶段统一在主进程 `notification-lifecycle.ts` 增加短窗去重及休眠态状态跟踪。
