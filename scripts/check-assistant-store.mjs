#!/usr/bin/env node
/**
 * PLAN-05 Phase 2 存储与 ControlServer 回归检查：
 *  - AssistantStateStore / AssistantTaskStore / AssistantScheduleStore 原子写与损坏 JSON 容错；
 *  - AssistantTaskStore 已完成任务上限裁剪（保留全部活跃任务）；
 *  - assistant-control.json 生命周期（置于工作区外、stop() 后立即清理）；
 *  - ControlServer 回环安全（Origin 403、缺失/错误 Token 401）、hooks 与 memory/schedule 工具。
 *
 *   npm run check:assistant-store
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  AssistantScheduleStore,
  AssistantStateStore,
  AssistantTaskStore,
  readAssistantControlFile,
  removeAssistantControlFile,
} from "../src/main/assistant/stores.ts";
import { ControlServer } from "../src/main/assistant/control-server.ts";
import { buildAssistantExtensionSource } from "../src/main/assistant/extension-template.ts";
import { PiWebClient } from "../src/main/assistant/pi-web-client.ts";
import { WorkerMonitor } from "../src/main/assistant/worker-monitor.ts";
import {
  ASSISTANT_CALLBACK_MARKER,
  DEFAULT_ASSISTANT_SETTINGS,
  L1_MEMORY_MAX_BYTES,
  assistantControlFilePath,
  assistantWorkspaceDir,
} from "../src/main/assistant/types.ts";

let failed = 0;
function check(label, ok, detail = "") {
  console.log(`${ok ? "✓" : "✗"} ${label}${ok || !detail ? "" : ` → ${detail}`}`);
  if (!ok) failed += 1;
}

const tempRoot = mkdtempSync(join(tmpdir(), "pi-web-desktop-astore-"));
try {
  /* ------------------------- 1. 三类原子存储与裁剪 ------------------------- */
  const stateStore = new AssistantStateStore(tempRoot);
  stateStore.save({ version: 1, mainSessionId: "main-1", workspaceTrusted: true });
  writeFileSync(stateStore.filePath, "{broken", "utf8");
  check("AssistantStateStore 损坏 JSON 回落默认", stateStore.load().mainSessionId === null);

  const taskStore = new AssistantTaskStore(tempRoot, { maxFinishedTasks: 3 });
  const now = Date.now();
  const tasks = [
    {
      id: "active-1",
      title: "活跃任务",
      goal: "g",
      sessionId: "s-active",
      cwd: tempRoot,
      groupKind: "general",
      groupRoot: tempRoot,
      status: "running",
      autoTurns: 1,
      maxAutoTurns: 5,
      lastKnownLeafId: null,
      assistantPromptHashes: [],
      adoptedFromManual: false,
      createdAt: now,
      updatedAt: now,
    },
    ...Array.from({ length: 6 }, (_, i) => ({
      id: `done-${i}`,
      title: `已完成-${i}`,
      goal: "g",
      sessionId: `s-done-${i}`,
      cwd: tempRoot,
      groupKind: "general",
      groupRoot: tempRoot,
      status: "completed",
      autoTurns: 1,
      maxAutoTurns: 5,
      lastKnownLeafId: null,
      assistantPromptHashes: [],
      adoptedFromManual: false,
      createdAt: now + i,
      updatedAt: now + i * 100,
    })),
  ];
  taskStore.save(tasks);
  const loadedTasks = taskStore.load();
  const doneIds = loadedTasks.filter((t) => t.status === "completed").map((t) => t.id);
  check(
    "AssistantTaskStore 保留全部活跃任务并按 updatedAt 倒序裁剪已完成任务",
    loadedTasks.some((t) => t.id === "active-1") &&
      doneIds.length === 3 &&
      doneIds.includes("done-5") &&
      doneIds.includes("done-4") &&
      doneIds.includes("done-3") &&
      !existsSync(`${taskStore.filePath}.tmp`),
    JSON.stringify({ count: loadedTasks.length, doneIds }),
  );
  writeFileSync(taskStore.filePath, "not-json", "utf8");
  check("AssistantTaskStore 损坏 JSON 安全返回空数组", taskStore.load().length === 0);

  const scheduleStore = new AssistantScheduleStore(tempRoot);
  scheduleStore.upsert({
    id: "daily-digest",
    name: "每日汇总",
    cron: "0 9 * * *",
    prompt: "汇总昨日进展",
    enabled: true,
    timeoutMs: 60_000,
    missedPolicy: "run-once",
  });
  scheduleStore.upsert({
    id: "once-check",
    name: "一次性巡检",
    kind: "once",
    cron: "",
    runAt: Date.now() + 60_000,
    notifyOn: "alert-only",
    prompt: "检查部署状态",
    enabled: true,
    timeoutMs: 60_000,
    missedPolicy: "run-once",
    lastStatus: "silent",
  });
  check(
    "AssistantScheduleStore 原子写与恢复（兼容 v1 cron 与 Phase 4A once/alert-only/silent）",
    scheduleStore.list().length === 2 &&
      scheduleStore.get("daily-digest")?.missedPolicy === "run-once" &&
      scheduleStore.get("once-check")?.kind === "once" &&
      scheduleStore.get("once-check")?.notifyOn === "alert-only" &&
      scheduleStore.get("once-check")?.lastStatus === "silent",
  );
  check(
    "AssistantScheduleStore delete 正常工作",
    scheduleStore.delete("daily-digest") &&
      scheduleStore.delete("once-check") &&
      scheduleStore.list().length === 0,
  );
  writeFileSync(scheduleStore.filePath, "[bad", "utf8");
  check("AssistantScheduleStore 损坏 JSON 安全返回空数组", scheduleStore.load().length === 0);

  /* ------------------------- 2. ControlServer 生命周期与接口 ------------------------- */
  let settings = { ...DEFAULT_ASSISTANT_SETTINGS, enabled: true, permissionMode: "ask" };
  const workspaceDir = assistantWorkspaceDir(tempRoot);
  const client = new PiWebClient({
    getBaseUrl: () => "http://127.0.0.1:30141",
    fetchImpl: async () => Response.json({}),
  });
  const monitor = new WorkerMonitor({
    client,
    taskStore,
    stateStore,
    dataDir: tempRoot,
    getSettings: () => settings,
    getMainSessionId: () => "main-1",
  });
  const control = new ControlServer({
    dataDir: tempRoot,
    workspaceDir,
    client,
    taskStore,
    scheduleStore,
    workerMonitor: monitor,
    getSettings: () => settings,
    getMainSessionId: () => "main-1",
    preCompactExtractor: async () => "- 关键决定：保留双通道鉴权",
  });

  const info = await control.start();
  const controlPath = assistantControlFilePath(tempRoot);
  check(
    "assistant-control.json 写在工作区外且字段完整",
    existsSync(controlPath) &&
      !existsSync(join(workspaceDir, "assistant-control.json")) &&
      readAssistantControlFile(tempRoot)?.port === info.port &&
      readAssistantControlFile(tempRoot)?.token === info.token,
  );

  const post = (path, body, headers = {}) =>
    fetch(`http://127.0.0.1:${info.port}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${info.token}`,
        ...headers,
      },
      body: JSON.stringify(body),
    });

  const noAuthRes = await fetch(`http://127.0.0.1:${info.port}/health`);
  const csrfRes = await post("/hooks/context-memory", {}, { Origin: "https://evil.example" });
  check(
    "ControlServer 拒绝无 Token (401) 与带 Origin 跨站请求 (403)",
    noAuthRes.status === 401 && csrfRes.status === 403,
    `noAuth=${noAuthRes.status} csrf=${csrfRes.status}`,
  );

  // ask 模式跨轮次确认全链路
  await post("/hooks/user-turn", { sessionId: "main-1", prompt: "帮我跑测试" });
  const guard1 = await (await post("/hooks/tool-guard", { sessionId: "main-1", toolName: "bash", input: { command: "npm test" } })).json();
  const guardSame = await (await post("/hooks/tool-guard", { sessionId: "main-1", toolName: "bash", input: { command: "npm test" } })).json();
  await post("/hooks/user-turn", { sessionId: "main-1", prompt: `${ASSISTANT_CALLBACK_MARKER} worker update` });
  const guardAfterCb = await (await post("/hooks/tool-guard", { sessionId: "main-1", toolName: "bash", input: { command: "npm test" } })).json();
  await post("/hooks/user-turn", { sessionId: "main-1", prompt: "可以，执行吧" });
  const guardNext = await (await post("/hooks/tool-guard", { sessionId: "main-1", toolName: "bash", input: { command: "npm test" } })).json();
  check(
    "ControlServer /hooks/tool-guard 完整实现 ask 跨轮次核销",
    guard1.allow === false &&
      guard1.terminate === true &&
      guardSame.allow === false &&
      guardSame.sameTurnBlocked === true &&
      guardAfterCb.allow === false &&
      guardNext.allow === true &&
      guardNext.approved === true,
    JSON.stringify({ guard1, guardSame, guardAfterCb, guardNext }),
  );

  // memory_* + scratchpad + context-memory + 压缩归档
  await post("/tools/memory_write", { path: "MEMORY.md", content: "- 用户偏好：中文简洁回复", mode: "overwrite" });
  await post("/tools/scratchpad", { action: "set", content: "- [x] 已完成\n- [ ] 待检查通知" });
  const traverseRes = await (await post("/tools/memory_write", { path: "../.pi/APPEND_SYSTEM.md", content: "hack" })).json();
  const memCtx = await (await post("/hooks/context-memory", { sessionId: "main-1" })).json();
  const otherCtx = await (await post("/hooks/context-memory", { sessionId: "other-chat-1" })).json();
  const memSearch = await (await post("/tools/memory_search", { query: "中文简洁" })).json();
  const multiTermSearch = await (await post("/tools/memory_search", { query: "简洁 回复" })).json();
  check(
    "memory_write 拦截越界路径、memory_search 支持逆序多词匹配且 context-memory 仅对非主对话注入角色提示并控字节预算",
    traverseRes.ok === false &&
      memCtx.text.includes("中文简洁回复") &&
      memCtx.text.includes("待检查通知") &&
      !memCtx.text.includes("已完成") &&
      !memCtx.text.includes("[Session Role]") &&
      otherCtx.text.includes("[Session Role]") &&
      otherCtx.text.includes("other-chat-1") &&
      otherCtx.text.includes("main-1") &&
      Buffer.byteLength(otherCtx.text, "utf8") <= L1_MEMORY_MAX_BYTES &&
      memSearch.text.includes("MEMORY.md") &&
      multiTermSearch.text.includes("MEMORY.md"),
    JSON.stringify({ traverseRes, memCtx, otherCtx, memSearch, multiTermSearch }),
  );

  // smart 模式下高危命令经 ControlServer /hooks/tool-guard 跨轮次确认，只读命令在 ask 模式下免批放行
  const askReadonly = await (
    await post("/hooks/tool-guard", { sessionId: "main-1", toolName: "bash", input: { command: "git status" } })
  ).json();
  settings = { ...settings, permissionMode: "smart" };
  await post("/hooks/user-turn", { sessionId: "main-1", prompt: "清理一下构建产物" });
  const smartDanger1 = await (
    await post("/hooks/tool-guard", { sessionId: "main-1", toolName: "bash", input: { command: "rm -rf ./out" } })
  ).json();
  await post("/hooks/user-turn", { sessionId: "main-1", prompt: "确认删除 ./out" });
  const smartDanger2 = await (
    await post("/hooks/tool-guard", { sessionId: "main-1", toolName: "bash", input: { command: "rm -rf ./out" } })
  ).json();
  settings = { ...settings, permissionMode: "ask" };
  check(
    "ControlServer /hooks/tool-guard：ask 免批放行 git status，smart 拦截高危命令并在下一轮确认后放行",
    askReadonly.allow === true &&
      smartDanger1.allow === false &&
      String(smartDanger1.reason).includes("[权限模式 smart]") &&
      smartDanger2.allow === true &&
      smartDanger2.approved === true,
    JSON.stringify({ askReadonly, smartDanger1, smartDanger2 }),
  );

  taskStore.upsert({
    id: "t-comp",
    title: "重构登录",
    goal: "g",
    sessionId: "s-comp",
    cwd: tempRoot,
    groupKind: "general",
    groupRoot: tempRoot,
    status: "running",
    autoTurns: 0,
    maxAutoTurns: 5,
    lastKnownLeafId: null,
    assistantPromptHashes: [],
    adoptedFromManual: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  await post("/hooks/before-compact", { sessionId: "main-1", text: "TODO: 确认双通道鉴权细节" });
  await post("/hooks/after-compact", { sessionId: "main-1", summary: "本次会话已完成 Phase 2 设计" });
  const d = new Date();
  const dailyFile = join(
    workspaceDir,
    "memory",
    "daily",
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}.md`,
  );
  const dailyText = readFileSync(dailyFile, "utf8");
  check(
    "压缩前后钩子写入 daily/ 日志且包含活跃托管任务快照",
    dailyText.includes("保留双通道鉴权") &&
      dailyText.includes("本次会话已完成 Phase 2 设计") &&
      dailyText.includes("t-comp"),
    dailyText,
  );

  // schedule_* 工具 CRUD（含本地时区可读时间戳格式）
  const sUpsert = await (await post("/tools/schedule_upsert", { id: "s1", name: "早报", cron: "0 9 * * *", prompt: "生成早报" })).json();
  const sList = await (await post("/tools/schedule_list", {})).json();
  const sDel = await (await post("/tools/schedule_delete", { id: "s1" })).json();
  check(
    "schedule_upsert / schedule_list / schedule_delete 正常协作且输出本地时区时间",
    sUpsert.ok &&
      /UTC[+-]\d{2}:\d{2}/.test(sUpsert.text) &&
      sList.text.includes("早报") &&
      /UTC[+-]\d{2}:\d{2}/.test(sList.text) &&
      sDel.ok,
    JSON.stringify({ upsertText: sUpsert.text, listText: sList.text }),
  );

  // GET /events SSE 无气泡回调通道（401 / 403 / 推送 / stop 立即释放）
  // 以及回退路径下 /hooks/user-turn 传入回调标记不误清 callbackTurnActive
  settings = { ...settings, permissionMode: "auto" };
  taskStore.upsert({
    id: "cb-turn-task",
    title: "回调续推任务",
    goal: "g",
    sessionId: "s-cb-turn",
    cwd: tempRoot,
    groupKind: "general",
    groupRoot: tempRoot,
    status: "review_pending",
    autoTurns: 0,
    maxAutoTurns: 5,
    lastKnownLeafId: null,
    assistantPromptHashes: [],
    adoptedFromManual: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  await post("/hooks/user-turn", {
    sessionId: "main-1",
    prompt: `${ASSISTANT_CALLBACK_MARKER} 收到托管 Worker 状态更新`,
  });
  const sendInCb = await (
    await post("/tools/worker_send", { taskId: "cb-turn-task", message: "继续下一步" })
  ).json();
  const suppressedOnCb = monitor.shouldSuppressSessionNotification("main-1");
  await post("/hooks/user-turn", {
    sessionId: "main-1",
    prompt: `${ASSISTANT_CALLBACK_MARKER} 第二次回调`,
  });
  await post("/tools/worker_send", { taskId: "cb-turn-task", message: "继续第三步" });
  // 真实用户新一轮输入应清除中间编排抑制
  await post("/hooks/user-turn", { sessionId: "main-1", prompt: "帮我看看进度" });
  const notSuppressedOnRealUser = !monitor.shouldSuppressSessionNotification("main-1");
  const wcRes = await (
    await post("/tools/worker_complete", { taskId: "cb-turn-task", archive: true })
  ).json();
  check(
    "ControlServer /hooks/user-turn 在回调消息时不误清 callbackTurnActive，且 worker_complete 回包提示中止与归档",
    sendInCb.ok === true &&
      suppressedOnCb === true &&
      notSuppressedOnRealUser === true &&
      wcRes.ok === true &&
      String(wcRes.text).includes("运行中的会话已先中止") &&
      String(wcRes.text).includes("会话已自动归档"),
    JSON.stringify({ sendInCb, suppressedOnCb, notSuppressedOnRealUser, wcRes }),
  );
  settings = { ...settings, permissionMode: "ask" };

  const sseNoAuth = await fetch(`http://127.0.0.1:${info.port}/events?sessionId=main-1`);
  const sseCsrf = await fetch(`http://127.0.0.1:${info.port}/events?sessionId=main-1`, {
    headers: { Authorization: `Bearer ${info.token}`, Origin: "https://evil.example" },
  });
  const sseAbort = new AbortController();
  const sseRes = await fetch(`http://127.0.0.1:${info.port}/events?sessionId=main-1`, {
    headers: { Authorization: `Bearer ${info.token}` },
    signal: sseAbort.signal,
  });
  const reader = sseRes.body.getReader();
  const dec = new TextDecoder();
  await reader.read(); // : connected
  const pushed = control.pushSessionCallback("main-1", "后台回调内容");
  const frameChunk = await reader.read();
  const frameText = dec.decode(frameChunk.value);
  sseAbort.abort();
  check(
    "GET /events SSE 校验鉴权/Origin 并成功推送 assistant_callback",
    sseNoAuth.status === 401 &&
      sseCsrf.status === 403 &&
      sseRes.status === 200 &&
      pushed === true &&
      frameText.includes("event: assistant_callback") &&
      frameText.includes("后台回调内容"),
    JSON.stringify({ s1: sseNoAuth.status, s2: sseCsrf.status, pushed, frameText }),
  );

  // 生成的扩展 SSE 代际号回归：连续 4 次 session_start 后即使超过 2s 重连间隔也仅保留 1 条连接、收到 1 次回调
  const extSource = buildAssistantExtensionSource({
    controlFilePath: controlPath,
    workspaceDir: assistantWorkspaceDir(tempRoot),
  });
  const runnableExtSource = extSource
    .replace('import { Type } from "typebox";', 'const Type = new Proxy({}, { get: () => () => ({}) });')
    .replace('import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";', "");
  const extFile = join(tempRoot, "ext-sse-check.ts");
  writeFileSync(extFile, runnableExtSource, "utf8");
  const { default: assistantCoreExtension } = await import(pathToFileURL(extFile).href);
  const handlers = new Map();
  const sentMessages = [];
  assistantCoreExtension({
    on: (name, fn) => handlers.set(name, fn),
    registerTool: () => {},
    sendMessage: (msg, opts) => sentMessages.push({ msg, opts }),
  });
  const onStart = handlers.get("session_start");
  const onShutdown = handlers.get("session_shutdown");
  const ctx = { sessionManager: { getSessionId: () => "sse-gen-session" } };
  for (let i = 0; i < 4; i += 1) {
    onStart({}, ctx);
  }
  await new Promise((r) => setTimeout(r, 100));
  control.pushSessionCallback("sse-gen-session", "first-push");
  await new Promise((r) => setTimeout(r, 2_200));
  control.pushSessionCallback("sse-gen-session", "second-push");
  await new Promise((r) => setTimeout(r, 100));
  onShutdown?.();
  check(
    "扩展 SSE 代际号防止多次 session_start 后重连累积重复投递",
    sentMessages.length === 2 &&
      sentMessages[0].msg.content === "first-push" &&
      sentMessages[1].msg.content === "second-push",
    JSON.stringify(sentMessages),
  );

  // 验证生成模板的本地 tool_call 兜底拦截 read/grep/write 控制文件及 grep 数据根目录
  const onToolCall = handlers.get("tool_call");
  const wsDir = assistantWorkspaceDir(tempRoot);
  const blockReadCtrl = await onToolCall({ toolName: "read", input: { path: controlPath } }, { cwd: wsDir });
  const blockGrepCtrl = await onToolCall({ toolName: "grep", input: { pattern: "Bearer", path: controlPath } }, { cwd: wsDir });
  const blockGrepRoot = await onToolCall({ toolName: "grep", input: { pattern: "Bearer", path: tempRoot } }, { cwd: wsDir });
  const blockGrepAncestor = await onToolCall({ toolName: "grep", input: { pattern: "Bearer", path: dirname(tempRoot) } }, { cwd: wsDir });
  const blockBashCtrl = await onToolCall({ toolName: "bash", input: { command: `cat "${controlPath}"` } }, { cwd: wsDir });
  const blockPsCtrl = await onToolCall({ toolName: "powershell", input: { command: "Get-Content assistant-control.*" } }, { cwd: wsDir });
  const blockWriteCtrl = await onToolCall({ toolName: "write", input: { path: controlPath, content: "x" } }, { cwd: wsDir });
  const allowGrepWs = await onToolCall({ toolName: "grep", input: { pattern: "TODO", path: wsDir } }, { cwd: wsDir });
  check(
    "生成扩展模板本地 tool_call 兜底拦截 read/grep(含祖先目录)/write/shell 控制文件",
    blockReadCtrl?.block === true &&
      blockGrepCtrl?.block === true &&
      blockGrepRoot?.block === true &&
      blockGrepAncestor?.block === true &&
      blockBashCtrl?.block === true &&
      blockPsCtrl?.block === true &&
      blockWriteCtrl?.block === true &&
      !allowGrepWs?.block,
    JSON.stringify({ blockReadCtrl, blockGrepCtrl, blockGrepRoot, blockGrepAncestor, blockBashCtrl, blockPsCtrl, blockWriteCtrl, allowGrepWs }),
  );

  // stop() 清空 approvals 并清理 assistant-control.json（仅清当前 PID 随机 .tmp，不误删他进程）
  control.approvals.checkOrIssue({
    sessionId: "stop-clear",
    toolName: "worker_create",
    canonicalArgsHash: "hash-stop-clear",
  });
  const ownRandomTmp = `${controlPath}.${process.pid}.abcdef.tmp`;
  const otherPidTmp = `${controlPath}.${process.pid + 1}.xyz789.tmp`;
  writeFileSync(ownRandomTmp, "{}", "utf8");
  writeFileSync(otherPidTmp, "{}", "utf8");
  await control.stop();
  control.approvals.recordUserTurn("stop-clear", "next turn");
  const afterStopApproval = control.approvals.checkOrIssue({
    sessionId: "stop-clear",
    toolName: "worker_create",
    canonicalArgsHash: "hash-stop-clear",
  });
  removeAssistantControlFile(tempRoot);
  monitor.dispose();
  check(
    "ControlServer.stop() 清空审批记录并仅清理本进程随机临时文件",
    !existsSync(controlPath) &&
      !existsSync(ownRandomTmp) &&
      existsSync(otherPidTmp) &&
      !afterStopApproval.allowed &&
      afterStopApproval.sameTurnBlocked === false,
    JSON.stringify({ existsCtrl: existsSync(controlPath), existsOwnTmp: existsSync(ownRandomTmp), existsOtherTmp: existsSync(otherPidTmp), afterStopApproval }),
  );
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}

if (failed) process.exit(1);
console.log("助手存储与控制服务检查通过");
