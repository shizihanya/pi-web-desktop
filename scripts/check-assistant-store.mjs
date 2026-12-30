#!/usr/bin/env node
/**
 * PLAN-06 M2 存储与 ControlServer / 扩展模板回归检查：
 *  - AssistantStateStore (v2) / AssistantTaskStore (v2) / AssistantInboxStore (v1) / AssistantScheduleStore (v2)
 *    原子写、坏 JSON / 版本不匹配回落；
 *  - assistant-control.json 生命周期（置于工作区外、stop() 后立即清理）；
 *  - ControlServer 回环安全（Origin 403、缺失 Token 401）、/hooks/user-turn、/hooks/tool-guard
 *    （ask 跨轮次核销、smart 高危拦截、全模式硬拒外部目录 write/edit 与控制文件）、/hooks/context-tasks（<=512B）；
 *  - _callerSessionId 透传与剥离（且不影响 ask 参数哈希）；
 *  - 全部 12 个通用 task_* / schedule_* 工具端到端调用；
 *  - GET /events SSE 无气泡推送 + 扩展模板 SSE 代际号防重连重复投递；
 *  - 扩展模板不调用 setActiveTools、context 钩子把 [Active Tasks] 插在最后一条 user 消息前、本地 tool_call 兜底硬拦截；
 *  - ControlServer.stop() 清空审批记录并仅清理本进程临时文件。
 *
 *   npm run check:assistant-store
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  AssistantInboxStore,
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
  ACTIVE_TASKS_SNAPSHOT_MAX_BYTES,
  ASSISTANT_CALLBACK_MARKER,
  DEFAULT_ASSISTANT_SETTINGS,
  EXTERNAL_WRITE_DENY_REASON,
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
  /* ------------------------- 1. 四类原子存储与裁剪 ------------------------- */
  const stateStore = new AssistantStateStore(tempRoot);
  stateStore.save({ version: 2, workspaceTrusted: true, bootReconciledAt: 100 });
  writeFileSync(stateStore.filePath, "{broken", "utf8");
  check("AssistantStateStore v2 损坏 JSON 回落默认", stateStore.load().version === 2 && stateStore.load().workspaceTrusted === false);

  const taskStore = new AssistantTaskStore(tempRoot, { maxFinishedJobs: 2, maxFinishedTasks: 3 });
  const now = Date.now();
  taskStore.save({
    jobs: [
      {
        id: "j-act",
        title: "活跃单",
        brief: "",
        source: "manual",
        originSessionId: "orch-1",
        status: "running",
        steps: [],
        createdAt: now,
        updatedAt: now,
      },
      ...Array.from({ length: 4 }, (_, i) => ({
        id: `j-done-${i}`,
        title: `完成单-${i}`,
        brief: "",
        source: "manual",
        originSessionId: `orch-d-${i}`,
        status: "completed",
        steps: [],
        createdAt: now + i,
        updatedAt: now + i * 100,
      })),
    ],
    tasks: [
      {
        id: "active-1",
        title: "活跃任务",
        goal: "g",
        sessionId: "s-active",
        cwd: tempRoot,
        projectRoot: tempRoot,
        isGitRepo: false,
        awaitCallback: false,
        sendCount: 0,
        status: "running",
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
        projectRoot: tempRoot,
        isGitRepo: false,
        awaitCallback: false,
        sendCount: 0,
        status: "completed",
        adoptedFromManual: false,
        createdAt: now + i,
        updatedAt: now + i * 100,
      })),
    ],
  });
  const loadedStore = taskStore.load();
  const doneIds = loadedStore.tasks.filter((t) => t.status === "completed").map((t) => t.id);
  const doneJobIds = loadedStore.jobs.filter((j) => j.status === "completed").map((j) => j.id);
  check(
    "AssistantTaskStore v2 保留全部非终态并按 updatedAt 倒序裁剪终态 jobs 与 tasks",
    loadedStore.jobs.some((j) => j.id === "j-act") &&
      doneJobIds.length === 2 &&
      doneJobIds.includes("j-done-3") &&
      doneJobIds.includes("j-done-2") &&
      loadedStore.tasks.some((t) => t.id === "active-1") &&
      doneIds.length === 3 &&
      doneIds.includes("done-5") &&
      doneIds.includes("done-4") &&
      doneIds.includes("done-3") &&
      !existsSync(`${taskStore.filePath}.tmp`),
    JSON.stringify({ doneJobIds, doneIds }),
  );
  writeFileSync(taskStore.filePath, "not-json", "utf8");
  check("AssistantTaskStore v2 损坏 JSON 返回空结构", taskStore.load().jobs.length === 0 && taskStore.load().tasks.length === 0);

  const inboxStore = new AssistantInboxStore(tempRoot, { maxArchivedItems: 2 });
  inboxStore.upsertByDedupeKey({
    dedupeKey: "k1",
    kind: "task_completed",
    severity: "info",
    title: "t1",
    summary: "s1",
  });
  writeFileSync(inboxStore.filePath, "broken", "utf8");
  check("AssistantInboxStore v1 损坏 JSON 返回空数组", inboxStore.load().length === 0);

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
    "AssistantScheduleStore v2 原子写与恢复（cron + once/alert-only/silent）",
    scheduleStore.list().length === 2 &&
      scheduleStore.get("daily-digest")?.missedPolicy === "run-once" &&
      scheduleStore.get("once-check")?.kind === "once" &&
      scheduleStore.get("once-check")?.notifyOn === "alert-only" &&
      scheduleStore.get("once-check")?.lastStatus === "silent" &&
      scheduleStore.delete("daily-digest") &&
      scheduleStore.delete("once-check") &&
      scheduleStore.list().length === 0,
  );
  writeFileSync(scheduleStore.filePath, "[bad", "utf8");
  check("AssistantScheduleStore v2 损坏 JSON 返回空数组", scheduleStore.load().length === 0);

  /* ------------------------- 2. ControlServer 生命周期与工具 ------------------------- */
  let settings = { ...DEFAULT_ASSISTANT_SETTINGS, enabled: true, permissionMode: "ask" };
  const workspaceDir = assistantWorkspaceDir(tempRoot);
  const externalRepo = join(tempRoot, "repo-alpha");
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(externalRepo, { recursive: true });

  let sessionSeq = 0;
  const openedTabs = [];
  const archivedSessions = [];
  const createdSessions = [];
  const client = new PiWebClient({
    getBaseUrl: () => "http://127.0.0.1:30141",
    fetchImpl: async (url, init) => {
      const u = new URL(url);
      const method = (init?.method || "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (method === "POST" && u.pathname === "/api/cwd/validate") {
        return Response.json({ success: true, cwd: body.cwd, projectRoot: body.cwd, projectKey: body.cwd });
      }
      if (method === "GET" && u.pathname === "/api/worktrees") {
        return Response.json({ isGitRepo: false, worktrees: [] });
      }
      if (method === "POST" && u.pathname === "/api/agent/new") {
        sessionSeq += 1;
        const sid = `exec-s-${sessionSeq}`;
        createdSessions.push({ sid, ...body });
        return Response.json({ success: true, sessionId: sid });
      }
      if (method === "GET" && u.pathname === "/api/agent/running") {
        return Response.json({
          runningSessionIds: [],
          awaitingInputSessionIds: [],
          completionNotificationSuppressedSessionIds: [],
          subagentsActiveSessionIds: [],
        });
      }
      if (method === "GET" && u.pathname.startsWith("/api/sessions/")) {
        const sid = decodeURIComponent(u.pathname.slice("/api/sessions/".length));
        return Response.json({
          sessionId: sid,
          leafId: "l-1",
          info: { cwd: externalRepo, projectRoot: externalRepo, name: "已有会话" },
          context: { messages: [{ id: "l-1", role: "assistant", content: "阶段完成" }] },
        });
      }
      if (method === "POST" && u.pathname === "/api/sessions/ui-state") {
        if (body?.archived === true && Array.isArray(body.ids)) {
          archivedSessions.push(...body.ids);
        }
        return Response.json({ state: {} });
      }
      return Response.json({ ok: true, success: true });
    },
  });
  const monitor = new WorkerMonitor({
    client,
    taskStore,
    inboxStore,
    stateStore,
    dataDir: tempRoot,
    getSettings: () => settings,
    pollIntervalMs: 10_000,
    microBatchMs: 500,
  });
  const control = new ControlServer({
    dataDir: tempRoot,
    workspaceDir,
    client,
    taskStore,
    scheduleStore,
    workerMonitor: monitor,
    getSettings: () => settings,
    onOpenWorkerTab: (sessionId, opts) => openedTabs.push({ sessionId, opts }),
    onRunScheduleNow: async (id) => ({ ok: true, message: `已后台触发 ${id}` }),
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
  const csrfRes = await post("/hooks/context-tasks", {}, { Origin: "https://evil.example" });
  check(
    "ControlServer 拒绝无 Token (401) 与带 Origin 跨站请求 (403)",
    noAuthRes.status === 401 && csrfRes.status === 403,
    `noAuth=${noAuthRes.status} csrf=${csrfRes.status}`,
  );

  // ask 模式跨轮次确认（忽略 _callerSessionId）+ 外部目录 write/edit 全模式硬拦截
  await post("/hooks/user-turn", { sessionId: "orch-a", prompt: "请执行任务" });
  const guard1 = await (await post("/hooks/tool-guard", {
    sessionId: "orch-a",
    toolName: "task_dispatch",
    input: { cwd: externalRepo, title: "t", prompt: "p" },
  })).json();
  const guardSame = await (await post("/hooks/tool-guard", {
    sessionId: "orch-a",
    toolName: "task_dispatch",
    input: { cwd: externalRepo, title: "t", prompt: "p", _callerSessionId: "orch-a" },
  })).json();
  await post("/hooks/user-turn", { sessionId: "orch-a", prompt: `${ASSISTANT_CALLBACK_MARKER} cb` });
  const guardAfterCb = await (await post("/hooks/tool-guard", {
    sessionId: "orch-a",
    toolName: "task_dispatch",
    input: { cwd: externalRepo, title: "t", prompt: "p" },
  })).json();
  await post("/hooks/user-turn", { sessionId: "orch-a", prompt: "同意派发" });
  const guardNext = await (await post("/hooks/tool-guard", {
    sessionId: "orch-a",
    toolName: "task_dispatch",
    input: { cwd: externalRepo, title: "t", prompt: "p", _callerSessionId: "orch-a" },
  })).json();
  const guardOutside = await (await post("/hooks/tool-guard", {
    sessionId: "orch-a",
    toolName: "write",
    cwd: workspaceDir,
    input: { path: join(externalRepo, "a.ts"), content: "x" },
  })).json();
  check(
    "ControlServer /hooks/tool-guard：ask 跨轮次核销忽略 _callerSessionId 且硬拒绝外部目录 write/edit",
    guard1.allow === false &&
      guard1.terminate === true &&
      guardSame.allow === false &&
      guardSame.sameTurnBlocked === true &&
      guardAfterCb.allow === false &&
      guardNext.allow === true &&
      guardNext.approved === true &&
      guardOutside.allow === false &&
      guardOutside.reason === EXTERNAL_WRITE_DENY_REASON,
    JSON.stringify({ guard1, guardSame, guardNext, guardOutside }),
  );

  // smart 模式高危拦截与 ask 只读命令放行
  const askReadonly = await (await post("/hooks/tool-guard", {
    sessionId: "orch-a",
    toolName: "bash",
    input: { command: "git status" },
  })).json();
  settings = { ...settings, permissionMode: "smart" };
  const smartDanger = await (await post("/hooks/tool-guard", {
    sessionId: "orch-a",
    toolName: "bash",
    input: { command: "rm -rf ./out" },
  })).json();
  const smartOutside = await (await post("/hooks/tool-guard", {
    sessionId: "orch-a",
    toolName: "edit",
    cwd: workspaceDir,
    input: { path: join(externalRepo, "b.ts") },
  })).json();
  check(
    "ControlServer /hooks/tool-guard：ask 放行 git status，smart 拦截高危命令且仍硬拒外部 edit",
    askReadonly.allow === true &&
      smartDanger.allow === false &&
      String(smartDanger.reason).includes("[权限模式 smart]") &&
      smartOutside.allow === false &&
      smartOutside.reason === EXTERNAL_WRITE_DENY_REASON,
  );

  // 12 个通用工具全链路 + _callerSessionId 剥离 + /hooks/context-tasks
  const planRes = await (await post("/tools/task_plan", {
    title: "联调任务单",
    brief: "两步串行",
    externalKey: "REQ-42",
    steps: [{ id: "s1", title: "实现", status: "pending" }],
    _callerSessionId: "orch-plan-1",
  })).json();
  const jobId = planRes.details?.id;

  const dispatchRes = await (await post("/tools/task_dispatch", {
    cwd: externalRepo,
    title: "执行实现",
    prompt: "完成改动并运行测试",
    jobId,
    stepId: "s1",
    awaitCallback: true,
    _callerSessionId: "orch-plan-1",
  })).json();
  const taskId = dispatchRes.details?.id;
  const workerSid = dispatchRes.details?.sessionId;

  const ctxSnap = await (await post("/hooks/context-tasks", { sessionId: "orch-plan-1" })).json();
  const sendRes = await (await post("/tools/task_send", {
    taskId,
    mode: "followUp",
    message: "补齐边界测试",
    _callerSessionId: "orch-plan-1",
  })).json();
  const adoptRes = await (await post("/tools/task_adopt", {
    sessionId: "manual-exist-1",
    title: "收编会话",
    _callerSessionId: "orch-plan-2",
  })).json();
  const listRes = await (await post("/tools/task_list", {
    includeFinished: false,
    _callerSessionId: "orch-plan-1",
  })).json();
  const readRes = await (await post("/tools/task_read", {
    taskId,
    tail: 5,
    _callerSessionId: "orch-plan-1",
  })).json();
  const openRes = await (await post("/tools/task_open_tab", {
    taskId,
    splitRight: true,
    _callerSessionId: "orch-plan-1",
  })).json();
  const abortRes = await (await post("/tools/task_send", {
    taskId,
    mode: "abort",
    _callerSessionId: "orch-plan-1",
  })).json();
  const finishRes = await (await post("/tools/task_finish", {
    jobId,
    status: "ready_for_review",
    summary: "联调验证完成",
    _callerSessionId: "orch-plan-1",
  })).json();
  const sUpsert = await (await post("/tools/schedule_upsert", {
    id: "s1",
    name: "早间巡检",
    cron: "0 9 * * *",
    prompt: "检查状态",
    _callerSessionId: "orch-plan-1",
  })).json();
  const sList = await (await post("/tools/schedule_list", {})).json();
  const sRun = await (await post("/tools/schedule_run_now", { id: "s1" })).json();
  const sDel = await (await post("/tools/schedule_delete", { id: "s1" })).json();

  check(
    "全部 12 个通用 task_* / schedule_* 工具与 /hooks/context-tasks 正常协作且 _callerSessionId 正确归属",
    planRes.ok &&
      planRes.details?.originSessionId === "orch-plan-1" &&
      dispatchRes.ok &&
      dispatchRes.details?.originSessionId === "orch-plan-1" &&
      dispatchRes.details?.awaitCallback === true &&
      ctxSnap.ok &&
      ctxSnap.text.includes("[Active Tasks]") &&
      ctxSnap.text.includes("REQ-42") &&
      Buffer.byteLength(ctxSnap.text, "utf8") <= ACTIVE_TASKS_SNAPSHOT_MAX_BYTES &&
      sendRes.ok &&
      sendRes.details?.sendCount === 1 &&
      adoptRes.ok &&
      adoptRes.details?.adoptedFromManual === true &&
      listRes.ok &&
      listRes.text.includes("联调任务单") &&
      listRes.text.includes(workerSid) &&
      readRes.ok &&
      readRes.text.includes("阶段完成") &&
      openRes.ok &&
      openedTabs.some((t) => t.sessionId === workerSid && t.opts?.splitRight === true) &&
      abortRes.ok &&
      taskStore.getTask(taskId)?.status === "cancelled" &&
      finishRes.ok &&
      inboxStore.listActive().some((i) => i.jobId === jobId && i.kind === "task_completed") &&
      archivedSessions.includes("orch-plan-1") &&
      sUpsert.ok &&
      /UTC[+-]\d{2}:\d{2}/.test(sUpsert.text) &&
      sList.text.includes("早间巡检") &&
      sRun.ok &&
      sDel.ok,
    JSON.stringify({
      planOk: planRes.ok,
      dispatchOk: dispatchRes.ok,
      ctxSnap,
      sendOk: sendRes.ok,
      adoptOk: adoptRes.ok,
      finishOk: finishRes.ok,
      archivedSessions,
      sUpsert,
    }),
  );

  // SSE 推送 & 生成扩展模板校验
  const sseAbort = new AbortController();
  const sseRes = await fetch(`http://127.0.0.1:${info.port}/events?sessionId=orch-sse`, {
    headers: { Authorization: `Bearer ${info.token}` },
    signal: sseAbort.signal,
  });
  const reader = sseRes.body.getReader();
  const dec = new TextDecoder();
  await reader.read();
  const pushed = control.pushSessionCallback("orch-sse", "无气泡回调消息");
  const frameText = dec.decode((await reader.read()).value);
  sseAbort.abort();
  check(
    "GET /events SSE 推送 assistant_callback 正常",
    sseRes.status === 200 && pushed && frameText.includes("event: assistant_callback") && frameText.includes("无气泡回调消息"),
  );

  const extSource = buildAssistantExtensionSource({
    controlFilePath: controlPath,
    workspaceDir,
  });
  const expectedTools = [
    "task_plan",
    "task_dispatch",
    "task_send",
    "task_adopt",
    "task_finish",
    "task_list",
    "task_read",
    "task_open_tab",
    "schedule_list",
    "schedule_upsert",
    "schedule_delete",
    "schedule_run_now",
  ];
  check(
    "扩展模板注册 12 个通用工具、绝不调 setActiveTools 且无记忆/压缩旧钩子",
    expectedTools.every((t) => extSource.includes(`"${t}"`)) &&
      (extSource.match(/registerControlTool\(\n\s+"[a-z_]+",/g) ?? []).length === 12 &&
      !extSource.includes("setActiveTools(") &&
      !extSource.includes("session_before_compact") &&
      !extSource.includes("memory_read"),
  );

  const runnableExtSource = extSource
    .replace('import { Type } from "typebox";', "const Type = new Proxy({}, { get: () => () => ({}) });")
    .replace('import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";', "");
  const extFile = join(tempRoot, "ext-plan06-check.ts");
  writeFileSync(extFile, runnableExtSource, "utf8");
  const { default: assistantCoreExtension } = await import(pathToFileURL(extFile).href);
  const handlers = new Map();
  const sentMessages = [];
  assistantCoreExtension({
    on: (name, fn) => handlers.set(name, fn),
    registerTool: () => {},
    sendMessage: (msg, opts) => sentMessages.push({ msg, opts }),
  });

  // context 钩子将 [Active Tasks] 注入到最后一条 user 消息之前
  const onContext = handlers.get("context");
  const ctxOut = await onContext(
    {
      messages: [
        { role: "user", content: "第一问" },
        { role: "assistant", content: "第一答" },
        { role: "custom", customType: "assistant-active-tasks", content: "旧快照", display: false, timestamp: 0 },
        { role: "user", content: "第二问" },
      ],
    },
    { sessionManager: { getSessionId: () => "orch-plan-1" } },
  );
  check(
    "扩展 context 钩子移除旧快照并把新 [Active Tasks] 插在最后一条 user 消息前",
    Array.isArray(ctxOut?.messages) &&
      ctxOut.messages.length === 4 &&
      ctxOut.messages[2].customType === "assistant-active-tasks" &&
      ctxOut.messages[2].content.includes("REQ-42") &&
      ctxOut.messages[3].role === "user" &&
      ctxOut.messages[3].content === "第二问",
    JSON.stringify(ctxOut),
  );

  // 本地 tool_call 兜底硬拦截：控制文件、.pi/**、外部目录 write/edit
  const onToolCall = handlers.get("tool_call");
  const blockCtrlRead = await onToolCall({ toolName: "read", input: { path: controlPath } }, { cwd: workspaceDir });
  const blockCtrlGrep = await onToolCall({ toolName: "grep", input: { pattern: "x", path: dirname(tempRoot) } }, { cwd: workspaceDir });
  const blockPiWrite = await onToolCall({ toolName: "write", input: { path: join(workspaceDir, ".pi", "settings.json"), content: "{}" } }, { cwd: workspaceDir });
  const blockOutsideEdit = await onToolCall({ toolName: "edit", input: { path: join(externalRepo, "app.ts") } }, { cwd: workspaceDir });
  const allowWsWrite = await onToolCall({ toolName: "write", input: { path: join(workspaceDir, "AGENTS.md"), content: "# ok" } }, { cwd: workspaceDir });
  check(
    "扩展本地 tool_call 兜底拦截控制文件、.pi/** 与外部目录 write/edit，放行工作区内 AGENTS.md",
    blockCtrlRead?.block === true &&
      blockCtrlGrep?.block === true &&
      blockPiWrite?.block === true &&
      blockOutsideEdit?.block === true &&
      blockOutsideEdit?.reason === EXTERNAL_WRITE_DENY_REASON &&
      !allowWsWrite?.block,
    JSON.stringify({ blockCtrlRead, blockCtrlGrep, blockPiWrite, blockOutsideEdit, allowWsWrite }),
  );

  // SSE 代际号回归
  const onStart = handlers.get("session_start");
  const onShutdown = handlers.get("session_shutdown");
  const sseCtx = { sessionManager: { getSessionId: () => "sse-gen-p6" } };
  for (let i = 0; i < 4; i += 1) {
    onStart({}, sseCtx);
  }
  await new Promise((r) => setTimeout(r, 100));
  control.pushSessionCallback("sse-gen-p6", "p1");
  await new Promise((r) => setTimeout(r, 2_200));
  control.pushSessionCallback("sse-gen-p6", "p2");
  await new Promise((r) => setTimeout(r, 100));
  onShutdown?.();
  check(
    "扩展 SSE 代际号防止多次 session_start 后重复投递",
    sentMessages.length === 2 &&
      sentMessages[0].msg.content === "p1" &&
      sentMessages[1].msg.content === "p2",
    JSON.stringify(sentMessages),
  );

  // stop() 清理审批记录与本进程临时文件
  control.approvals.checkOrIssue({
    sessionId: "stop-clear",
    toolName: "task_dispatch",
    canonicalArgsHash: "h1",
  });
  const ownTmp = `${controlPath}.${process.pid}.abcdef.tmp`;
  const otherTmp = `${controlPath}.${process.pid + 1}.xyz789.tmp`;
  writeFileSync(ownTmp, "{}", "utf8");
  writeFileSync(otherTmp, "{}", "utf8");
  await control.stop();
  control.approvals.recordUserTurn("stop-clear", "next turn");
  const afterStop = control.approvals.checkOrIssue({
    sessionId: "stop-clear",
    toolName: "task_dispatch",
    canonicalArgsHash: "h1",
  });
  removeAssistantControlFile(tempRoot);
  monitor.dispose();
  check(
    "ControlServer.stop() 清空审批记录并仅清理本进程随机临时文件",
    !existsSync(controlPath) &&
      !existsSync(ownTmp) &&
      existsSync(otherTmp) &&
      !afterStop.allowed &&
      afterStop.sameTurnBlocked === false,
  );
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}

if (failed) process.exit(1);
console.log("PLAN-06 存储、ControlServer 与扩展模板检查通过");
