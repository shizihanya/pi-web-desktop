# 自测清单（打包前反复使用）

用 `npm run dev`（开发热更新）或 `npm run app`（跑构建产物，更接近打包后行为）启动。自测中发现的问题按文末格式记下来，攒一批一起改。

## 数据与日志位置

```
%APPDATA%\Pi Web Desktop\
├── settings.json            设置（端口、关闭行为、通知总开关、助手设置、局域网开关…）
├── tabs.json                页签（路径 / 标题 / 是否固定 / 激活索引 / 分屏窗格布局 / 可选 kind & sidebarScope）
├── assistant-state.json     全局助手主会话绑定与工作区信任状态
├── assistant-tasks.json     受托管 Worker 任务状态与接管基线（保留最近 200 条已完成任务）
├── assistant-schedules.json 主进程常驻定时任务规则与运行游标
├── assistant-workspace\     助手受信任专属工作区（.pi/ 配置与扩展、memory/ 分层记忆）
├── secure.bin               局域网访问密码（系统凭据加密，不是明文）
├── server.log               服务日志（超过 2MB 自动轮转为 server.1.log）
└── shot-*.png               调试截图（只有设了对应环境变量才有）
```

## 主流程清单

| # | 操作 | 预期 |
| --- | --- | --- |
| 1 | 启动 | 先出 splash（进度 + 日志），随后主窗口 + 页签栏，无系统浏览器弹出 |
| 2 | 点右上 `+` 或 `Ctrl+T` | 新页签打开 pi-web 根页 |
| 3 | pi-web 侧栏会话右键 →「在新标签页打开」 | 变成 App 内新页签（不是外部浏览器） |
| 4 | 页签右键 →「固定页签」 | 收到最左、只显图标；`Ctrl+W` 关不掉 |
| 4b | 在 pi-web 设置里切 `mist` / `pine` / `sand` / `contrast-dark` 等不同主题 | 页签栏、右上角窗口控件的底色/图标色都跟着变，不再是只有黑白（≤ 1 秒）；`server.log` 里 `[theme]` 能看到主题名和配色 |
| 4c | 看任务栏 / Alt+Tab 图标 | 是彩色 π 图标（而不是 Electron 的原子图标）；不对就跑 `npm run shortcut` 重建开始菜单 AUMID 注册点，必要时取消任务栏旧固定项 |
| 4d | 深色主题（如 `pine`/`zenburn`）下退出再冷启动 | 主窗口从第一帧就是深色，**不应先闪一下浅色**；`server.log` 里 `[theme]` 只有一条「窗口控件配色」、没有「切换为 …」（说明用的是 `theme.json` 缓存）。删掉 `%APPDATA%\Pi Web Desktop\theme.json` 后首次启动会看到一次切换并重建缓存，属正常 |
| 4e | 把 `theme.json` 改成非法 JSON / 改坏 `version` 再启动 | 不报错、不白屏，退回系统明暗并在探测成功后自动重建 `theme.json` |
| 5 | 拖动页签 | 顺序变化，不能跨过固定区 |
| 6 | 关闭窗口（×） | 窗口消失，**托盘图标仍在**，服务继续（手机仍可访问） |
| 7 | 托盘图标单击 / 双击 | 窗口重新出现 |
| 8 | 托盘 → `退出并停止服务` | 应用退出，`pi-web status` 里看不到它拉起的实例 |
| 9 | 重启应用 | 页签、固定状态、激活页签全部恢复 |
| 10 | 设置 → 端口改 30150 → 保存并重启服务 | 窗口重建，页签换到新端口仍能打开 |
| 11 | 设置 → 勾选局域网 → 生成密码 → 保存并重启 | 服务绑定 `0.0.0.0`，设置页列出局域网地址 |
| 12 | 手机打开设置页给的地址 | 出现登录页，输入密码后进入 pi-web |
| 13 | 设置 → 取消局域网 → 保存并重启 | 服务回到 `127.0.0.1`，手机不可访问 |
| 14 | 设置 → 开机自启（可选） | 注册表 Run 项出现/消失（默认关闭，绿色版置灰） |
| 15 | 菜单 → 服务 → 状态 | 弹出状态框：地址、版本、数据目录、局域网地址 |
| 16 | 菜单 → 服务 → 检查 pi-web 更新 | 显示当前版本与 `update --check` 输出 |
| 17 | 跑一个对话，任务完成前把窗口最小化，或让窗口仍可见但切到别的程序 | 两种情况都应在任务完成时弹出 Windows 系统通知，标题带页签名（如 `sgs_web_week — 任务完成`；会话名与页签名相同时只显一次），点击回到该会话；开始菜单不会长期残留 `Electron.lnk`（最多 500ms） |
| 18 | 后台页签里跑一个对话（切到别的页签看别的） | 该页签名后出现**转圈**（样式同 pi-web 侧栏的 running）；回答结束后变成**蓝色提示点**；切到该页签后提示点消失 |
| 19 | 对话跑到「等你确认 / 回答提问」时（后台页签） | 页签名后出现**橙色提示点**（比蓝点更急，样式同侧栏 awaiting）；处理后恢复转圈或变蓝点 |
| 20 | 固定页签里有活动对话 | 转圈/提示点显示在图标右上角的小徽标，不挤占标题区 |
| 21 | `PI_WEB_DESKTOP_SELFTEST_STATUS=1` 启动（不跑真对话） | 第一个页签每 2.2s 依次演示：转圈 → 蓝点 → 橙点 → 无，样式与上面一致 |
| 22 | 先跑过几个对话（pi-web 侧栏里留着旧会话的未读点），再在某一个页签里完成新对话 | **只有那个页签**出现提示点；其它页签名后、以及**所有页签的图标**都不能同时出现圆点。开 `PI_WEB_DESKTOP_DEBUG_STATUS=1` 可在 `server.log` 看到 `[status] 页签名: idle → running → unread`，日志里的 session 应与该页签 URL 的 `?session=` 一致 |
| 23 | 不打开分屏，看页签栏 | **和以前完全一样**：只有一条页签栏，页签上没有 `1` 徽标、没有第二行、没有边框；拖动仍然只是页签排序 |
| 24 | `Ctrl+Alt+2` / 点分屏按钮选「左右双栏」 | 变成**左右两个展示区域，各带一条页签条**，没有上下两层；两个 pi-web 页面并排、都能打字；当前窗格的 active 页签是强调色下划线，非焦点是淡线；右上工具区不与窗口控件重叠 |
| 25 | 拖动一个页签到右侧区域 / 拖到窗口最右边缘 | 前者把页签移到右组；若左组只剩这一个页签，会与右组当前页签**互换**，保证仍是两个区域；后者直接**新建一个窗格**并放入。拖动时能看到投放区，松手后内容立刻恢复 |
| 26 | 每条页签条的 `+`、右键空白页签条、`Ctrl+Shift+\` | `+` 只在该窗格开新页签；右键可「把哪个页签移动到这里」/ 关窗格 / 退出分屏；关窗格不关页签，关到 1 组自动回单栏 |
| 27 | `Ctrl+\` 连按到 4 格 / `Ctrl+Alt+3` / `Ctrl+Alt+4` | 三栏、四宫格布局正确，每条页签条都在自己区域的顶部、任意两格内容不重叠；`Ctrl+Alt+1` 回单栏，所有页签都还在 |
| 28 | `Ctrl+Alt+←/→`，然后 `Ctrl+W` / `Ctrl+R` / `F12` | 焦点只在窗格间切换；这些键只作用于当前窗格 |
| 29 | 分屏状态下重启应用 | `tabs.json` 里有 `split.groups`，重启后窗格数、布局、每组的页签和各自显示的页签都恢复 |
| 30 | 分屏里让某个可见页签跑任务到完成 | 可见页签都算「已查看」，**不再亮未读点**；未显示的后台页签仍正常提示 |
| 31 | 点页签栏 `⌗` | 右侧展开独立输入面板；**对话区仍然完整显示、能正常滚动**，面板自己有独立滚动条。DevTools 里看 pi-web 视图宽度应从全宽收窄 380px（不是被面板盖住） |
| 32 | 在面板里粘贴 / 输入几万字的长文本，滚动、编辑 | 字数实时更新，独立滚动区正常，pi-web 对话区不受影响 |
| 33 | 面板里写草稿 A → 切到另一个页签 → 再切回来 | 切走时草稿为空（不串用别的页签），切回来 A 还在 |
| 34 | 在同一页签里换会话（侧栏点别的对话） | 面板显示的是新会话的空草稿，不会把旧会话草稿带过去；`?cwd=` 的新会话同理 |
| 35 | 收起面板（× / `Esc`）再重新打开 | 草稿**不丢**；右侧宽度还给 pi-web 页面 |
| 36 | 写一段草稿 → `Ctrl/Cmd+Enter` 或点「发送到对话」 | 通过 pi-web **原生输入框 + 原生发送按钮**发出；成功后草稿清空。DevTools Network 里不应出现壳子自己发的 `/api/agent/*` 请求 |
| 37 | 断网 / 停掉服务后发送 | 发送失败，草稿**完整保留**，面板给失败原因 |
| 38 | 快速连点「发送到对话」多次 | 只有第一次提交，后续点击被拦住（日志 `[draft] 发送被阻止：上一次发送尚未结束`），不会重复发消息 |
| 39 | 用 `PI_WEB_DESKTOP_DISABLE_DRAFT_WORKSPACE=1` 启动 | 页签栏按钮置灰，页面零注入，pi-web 原生输入框照常收发消息 |
| 40 | 面板展开时 `PI_WEB_DESKTOP_DEBUG_COMPAT=1` 启动 | `server.log` 有 `[compat] composer: compatible — …`；改成找不到输入框时应为 `disabled` 且明确写「禁止发送，原生输入框不受影响」 |
| 41 | 应用退出（托盘 → 退出并停止服务）后重启 | `drafts.json` 里草稿仍在，重启后按「路径 + 会话」恢复到对应页签 |
| 42 | 展开面板，对比面板字体与 pi-web 原生输入框 | 字体 / 字号 / 行高 / 颜色一致（探针直接读原生 computed style）；`PI_WEB_DESKTOP_SELFTEST_DRAFT=1` 日志里 `fontMatch=true` |
| 43 | 拖动面板左边缘分隔条 | 宽度在 280–720px（且不超过窗口 60%）之间变化，pi-web 视图同步收窄；`resized=920x860@x0` 表示拖到 520px 后视图宽度 1440-520；重启后宽度保持 |
| 44 | 面板里粘贴 / 拖入图片，或点底部「附加文件」图标 | 图标 / 尺寸 / 配色与 pi-web 原生一致（无边框 SVG）；出现附件条目、可逐张 × 移除；发送时通过原生 `onPaste` 进入附件，不写进 `drafts.json`；有附件时显示「图片仅保留在本次运行期间，重启应用后需重新附加」提示 |
| 45 | **点击附件 chip** | 在**右侧面板内**打开图片预览（只盖编辑区、不压暗左侧对话），图片按面板尺寸 contain 居中、带标题和 ×，点空白 / × / `Esc` 关闭；`PI_WEB_DESKTOP_SELFTEST_DRAFT=1` 日志里 `imgVisible=true` |
| 46 | 看底部提交区 | **只有一个** `发送到对话` 主按钮，没有 `▾` 下拉、没有模式按钮排、没有第二个「原生输入框」按钮（`singleSubmit=true`） |
| 47 | 让 Agent 跑起来，再看主按钮 | 文案**自动**变成 `发送引导`（steer 不可用时 `排队后续消息`），跑完自动变回 `发送到对话`；无需任何手动选择，点的仍是 pi-web 自己的按钮。回归见 `check:draft-workspace` 的自动模式断言 |
| 48 | 编辑器里右键，或按 `Ctrl+Shift+Enter` | 「在原生输入框中继续…」：草稿 + 图片进入 pi-web 原生输入框并聚焦，可用 `@` 文件补全 / `/` 命令 / 模型 / 工具继续编辑；面板草稿清空并收起（`contextNative=true`） |
| 49 | 触发一次成功操作（如 48），等 4 秒 | 底部 `✓ …` 提示**自动消失**；失败原因保留；重新输入即清除（`successHintAutoHide=true`） |
| 50 | 看 pi-web 发送按钮左边 | **不应有** `⤢` 小按钮：页面 realm 零可见注入，唯一入口是页签栏 `⌗`；`PI_WEB_DESKTOP_SELFTEST_DRAFT=1` 日志里 `noInjectedEntry=true` |
| 51 | 原生输入框为空时点「发送到对话」 | **不应**再报「找不到可用的原生发送按钮」：先写文本让 React 启用按钮再点；日志 `sendPreflight=true (disabled true→false)` |
| 52 | 只贴一张图片、文字留空后发送 | **纯图片可发送**（不报「草稿为空」，也不超时误报失败）；文字+图片、纯文字同样可发；只有文字和图片都空才拒绝。回归见 `check:composer-send` / `check:draft-workspace` |
| 53 | Agent 运行中发送（steer / followUp） | 脚本按当前模式点 pi-web 自己的「引导」/「后续消息」按钮，不因 `fieldset.disabled` 被提前拒掉；`PI_WEB_DESKTOP_SELFTEST_DRAFT=1` 日志里 `send=true steer=true followUp=true imageOnly=true lockedByMode=true` |
| 54 | 快速连续两次触发发送脚本 | 页面 realm 的 `__piDesktopDraftSending` 闸门在 `setTimeout` **之前**置位、所有出口统一释放，第二次立即被忽略；`check:composer-send` 覆盖 |
| 55 | 发送失败后检查图片附件 | 草稿文本**和图片附件都保留**，不会被清空 |
| 56 | 设置 → 窗口 → 取消勾选「启用桌面系统通知」 | 全部系统 Toast 弹窗静音（不回落 Chromium 原生通知），页签内转圈/蓝点/橙点状态提示仍正常 |
| 57 | 设置 → 助手 → 启用全局助手并保存 | 页签栏最左下标 0 挂载无关闭按钮的助手专属固定页签（锁定自定义称呼、可参与分屏）；直接进入 `assistant-workspace` 就绪输入框，首条消息落盘后自动绑定 `mainSessionId`；关闭助手后隐藏页签且普通页签分屏布局零错位恢复 |
| 58 | 在助手页签派发 Worker / 用 `#` 引用收编手动会话 / 在 Worker 中直接插话 | 助手侧栏顶部固定主目录并展示 `assistant-tasks/**` 任务组；Worker 回调无伪造用户气泡，点击完整记录链接在新页签打开且带任务组文件夹范围；人工在 Worker 插话后自动切换 `human_takeover` 停止续推 |
| 59 | 设置 → 助手 → 定时任务（新建 / 睡眠蒸馏模板 / 立即运行）及退出保护 | 定时任务在后台临时会话执行后自动归档，摘要推送至主对话并写 `memory/daily/`；存在活跃托管 Worker 或运行中定时任务时，托盘/菜单/关窗退出均弹出二次确认 |

## 异常路径清单

| # | 操作 | 预期 |
| --- | --- | --- |
| A | 用任务管理器杀掉 node（pi-web）进程 | 约 1 秒内自动重拉并恢复（日志 `[health] 已自动恢复`），页签自动刷新 |
| A2 | 先复用你终端里的实例，然后把终端关掉 | 约 10–15 秒内自动**接管**（自己拉起一个，同端口），页签自动刷新 |
| A3 | 连续杀掉服务 4 次 | 达到上限后停止自动重启并弹通知，可菜单「服务 → 重启服务」手动恢复 |
| B | 先手动在终端跑 `pi-web`，再开应用 | 直接复用（状态显示「复用」，黄色圆点），退出应用不会杀掉它 |
| C | 端口 30141 被占用（非 pi-web） | 自动退到 30142，日志里有说明 |
| D | 把 `%APPDATA%\Pi Web Desktop\settings.json` 改成非法 JSON | 用默认值启动，不崩 |
| E | 开启局域网但清空密码后保存 | 拒绝保存并提示「请先设置访问密码」 |
| F | 断网 / 拔网线 | 应用照常本机可用，局域网列表为空 |
| G | 用任务管理器杀掉某个 pi-web 页签的渲染进程 | 页签**不消失**、不自动重载、服务不停；标题变成「页面崩溃（原因）」，页签栏出现「↻」，右键菜单为「重新加载崩溃页面」；点 ↻ 后恢复原会话，转圈/橙点等状态提示重新工作 |
| H | 崩溃后先把 pi-web 服务停掉，再点 ↻ | 不盲目重载，回到 Crashed 并提示「服务未就绪」；服务恢复后可再次点击 |
| I | 切 `mist` / `pine` 等主题，看 `server.log` 的 `[theme]` | 主题立即跟随（事件驱动），不再需要等 1s 轮询；5s 兜底轮询只在 observer 失效时起作用 |
| J | 设置 → 检查 pi-web 更新，故意让 npm registry 不可用 | 报「无法读取最新版本」，服务仍在跑（没被停掉），终端里的 pi-web 仍可用 |
| K | 更新成功但新版本启动失败 / npm 安装中途失败 | 设置页明确说明是否已把全局包恢复并验证到旧版本；未验证通过时给出手动 `npm i -g @agegr/pi-web@<旧版本>` 命令，不谎称「已回滚」 |
| L | pi-web 升级后 Composer DOM 变了（或 `PI_WEB_DESKTOP_SELFTEST_DRAFT_INCOMPAT=1` 模拟） | 面板顶部显示 `disabled` + 原因，**发送按钮不可用**，草稿保留；pi-web 原生输入框仍能正常打字、发送 |
| M | 手工把 `drafts.json` 改成非法 JSON / 超长单条 / 乱字段 | 忽略坏条目，不崩、不白屏；正常草稿仍可用 |

## 图标专项排查

任务栏不是 π 时：

1. 看开始菜单 `Programs` 里有没有 `Electron.lnk`（带 `com.local.piweb.desktop`、图标为空）。有就说明弹过 Windows toast 通知，Electron 自动创建了它。
2. `npm run shortcut`：重建项目 / 桌面 / 开始菜单快捷方式（target=官方 `electron.exe`、图标=`build/icon.ico`、写入 `System.AppUserModel.ID` 与固定 `ToastActivatorCLSID`），并清理所有同 AUMID 的注册点。
3. 看 `server.log` 的 `[icon] 窗口图标：` 是否为 `build/icon.ico`，以及有没有 `[icon] 已清理通知自动生成的快捷方式`（watch 命中）。
4. 任务栏上若还固定着旧图标：取消固定后重新拖上去（必要时重启资源管理器）。

原理：主进程声明 AUMID `com.local.piweb.desktop` 与固定 `ToastActivatorCLSID`，Windows 任务栏按 AUMID 找开始菜单里带同 ID 的快捷方式取图标，会覆盖窗口 icon；托盘图标由 `Tray` 直接创建，不经过 AUMID。主进程服务失败提示走 `Tray.displayBalloon()`；pi-web 页面里的任务完成通知走 `window.Notification`（Windows toast），这是功能需要，关不掉。每次 toast 都会让 Electron 生成 `Electron.lnk`，主进程通过 `watchAutoShortcuts()` 在 500ms 内清掉（启动清一次 + 10 秒兜底轮询），所以任务栏图标最多闪一下。

## 调试用环境变量

```powershell
$env:PI_WEB_DESKTOP_AUTOQUIT_MS = "20000"      # 20s 后优雅退出（自动化用）
$env:PI_WEB_DESKTOP_SELFTEST = "1"             # 页签自测：window.open 接管 / 固定 / 关闭
$env:PI_WEB_DESKTOP_SELFTEST_SPLIT = "grid-2x2"  # 分屏自测：single / columns-2 / rows-2 / columns-3 / grid-2x2
$env:PI_WEB_DESKTOP_SPLIT_SHOT = "D:\tmp\split.png"  # 配合上面，拍窗口截图
$env:PI_WEB_DESKTOP_SELFTEST_TRAY = "1"        # 关窗口→托盘 自测
$env:PI_WEB_DESKTOP_SELFTEST_REMOTE = "1"      # 局域网+密码 自测（结束后自动恢复）
$env:PI_WEB_DESKTOP_SCREENSHOT = "D:\tmp\tab.png"        # 激活页签截图
$env:PI_WEB_DESKTOP_TABBAR_SHOT = "D:\tmp\bar.png"       # 页签栏截图
$env:PI_WEB_DESKTOP_SPLASH_SHOT = "D:\tmp\splash.png"    # splash 截图
$env:PI_WEB_DESKTOP_SETTINGS_SHOT = "D:\tmp\set.png"     # 设置页截图（配 OPEN_SETTINGS）
$env:PI_WEB_DESKTOP_OPEN_SETTINGS = "1"        # 启动后自动打开设置页
$env:PI_WEB_DESKTOP_HOLD_SPLASH = "1"          # 停在 splash 不打开主窗口
$env:PI_WEB_DESKTOP_DEBUG_THEME = "1"          # 打印主题探测日志 + WCO 布局/配色
$env:PI_WEB_DESKTOP_DEBUG_NOTIFY = "1"         # 打印「已注入通知回落 + 窗口焦点同步补丁」及焦点同步日志
$env:PI_WEB_DESKTOP_SELFTEST_STATUS = "1"     # 页签状态演示：第一个页签每 2.2s 依次显示 转圈/蓝点/橙点/无
$env:PI_WEB_DESKTOP_DEBUG_STATUS = "1"        # 打印页签状态变化日志（[status] 标题: old → new）
$env:PI_WEB_DESKTOP_DEBUG_COMPAT = "1"         # 打印全部功能级兼容性结论（[compat] 功能: 级别 — 原因）
$env:PI_WEB_DESKTOP_DISABLE_STATUS_PROBE = "1" # 单独关闭页签状态探测（原生 pi-web 不受影响）
$env:PI_WEB_DESKTOP_DISABLE_THEME_PROBE = "1"  # 单独关闭主题跟随
$env:PI_WEB_DESKTOP_DISABLE_NOTIFICATION_PATCH = "1" # 单独关闭 Windows 通知增强
$env:PI_WEB_DESKTOP_DISABLE_DRAFT_WORKSPACE = "1"  # 单独关闭独立输入工作区（原生 Composer 不受影响）
$env:PI_WEB_DESKTOP_DISABLE_SIDEBAR_SCOPE = "1"    # 单独关闭左侧对话分组按文件夹筛选
$env:PI_WEB_DESKTOP_DISABLE_ASSISTANT = "1"        # 单独关闭全局助手 Assistant（零目录/服务开销，无损还原普通页签）
$env:PI_WEB_DESKTOP_SELFTEST_DRAFT = "1"          # 独立输入工作区 GUI 自测（不发真实消息）
$env:PI_WEB_DESKTOP_SELFTEST_DRAFT_INCOMPAT = "1" # 配合上面：模拟 Composer DOM 不兼容并验证降级
$env:PI_WEB_DESKTOP_DRAFT_SHOT = ".pi/draft.png"   # 配合上面：保存面板截图
$env:PI_WEB_DESKTOP_DIAG_COMPOSER = "1"             # 升级上游后 dump 真实 Composer 按钮/字体到 server.log
$env:PI_WEB_DESKTOP_PREVIEW_SHOT = ".pi/preview.png" # 配合 SELFTEST_DRAFT：保存图片预览打开时的截图
$env:PI_WEB_DESKTOP_SELFTEST_THEME = "1"       # 自动切主题，验证页签栏跟随
$env:PI_WEB_DESKTOP_SELFTEST_THEME_NAME = "mist" # 配合上面，可指定 pine/sand/zenburn…
$env:PI_WEB_DESKTOP_SHOT_DELAY_MS = "11000"    # 配合截图，延迟到指定毫秒再拍
$env:PI_WEB_DESKTOP_NATIVE_TITLEBAR = "1"      # 退回系统原生标题栏（不自绘）
```

## 升级 pi-web 后

先跑 `npm run check:all`（不启动 GUI 的静态/纯逻辑回归 + 契约冒烟），
再按 [上游兼容性清单](development/pi-web-compatibility.md) 的人工回归清单过一遍；
独立输入工作区依赖的 Composer 选择器由 `check:contracts` / `check:composer-bridge` 只读守着，
发送脚本的实际行为由 `check:composer-send` 在 DOM 桩里真跑回归，
契约破坏时增强会降级为 `disabled` 并禁止发送，但 pi-web 原生输入框照常可用。
重点：4 个页签同时打开时 `/api/agent/running` 每轮只应有 **1 个**请求；
关掉作为状态源的页签后状态提示仍能更新；服务重启后状态能重新初始化；
更新失败时确认全局包版本确实恢复到了更新前的版本（不能只看服务能启动）。

## 发现问题的记录方式

1. 复现步骤写清（第几次启动、有没有开局域网、端口多少）。
2. 附 `%APPDATA%\Pi Web Desktop\server.log` 尾部（里面有 resolve / spawn / reuse / ready / stop 全过程）。
3. 涉及页签的，附 `tabs.json` 内容。
