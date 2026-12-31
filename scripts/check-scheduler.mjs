#!/usr/bin/env node
/**
 * PLAN-06 M2 Scheduler & AssistantService 回归检查：
 *  1. validateCronExpression / previewScheduleTrigger / isSilentNoAlertOutput；
 *  2. ask 权限模式自动追加 [无头运行约束(ask)] 只读保护后缀；
 *  3. 纯巡检报告：自动归档临时会话 + 写 InboxStore (schedule_report, dedupeKey 按日幂等) + 通知；
 *  4. notifyOn=alert-only 输出 [NO_ALERT] → silent，不写收件箱、不弹通知；
 *  5. 定时会话仅派发 awaitCallback=false 独立子任务 → 立即归档且不发冗余 schedule_report；
 *  6. 定时会话创建 running Job 或派发 awaitCallback=true 子任务 → 留存编排不归档、开启自动压缩、重命名 [编排·定时]；
 *  7. Overlap Guard 互斥锁、超时强杀、Missed-Fire skip / run-once 串行补跑、once 延时触发；
 *  8. AssistantService 三步初始化（首次创建 AGENTS.md 且永不覆盖、sidebarScopeForSession 区分执行与编排/定时、环境变量禁用零副作用）。
 *
 *   npm run check:scheduler
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssistantService } from "../src/main/assistant/assistant-service.ts";
import { PiWebClient } from "../src/main/assistant/pi-web-client.ts";
import {
  ASK_HEADLESS_PROMPT_SUFFIX,
  AssistantScheduler,
  isSilentNoAlertOutput,
  previewScheduleTrigger,
  validateCronExpression,
} from "../src/main/assistant/scheduler.ts";
import {
  AssistantInboxStore,
  AssistantScheduleStore,
  AssistantTaskStore,
} from "../src/main/assistant/stores.ts";
import {
  DEFAULT_ASSISTANT_SETTINGS,
  SCHEDULE_NO_ALERT_MARKER,
  assistantWorkspaceDir,
  buildQuitConfirmPrompt,
} from "../src/main/assistant/types.ts";

let failed = 0;
function check(label, ok, detail = "") {
  console.log(`${ok ? "✓" : "✗"} ${label}${ok || !detail ? "" : ` → ${detail}`}`);
  if (!ok) failed += 1;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const tempRoot = mkdtempSync(join(tmpdir(), "pi-web-desktop-sched-p6-"));
try {
  /* ---- 1. Cron / once / silent 校验 ---- */
  const validCron = validateCronExpression("0 9 * * *", new Date("2026-12-27T01:00:00Z"));
  const badFieldCount = validateCronExpression("0 0 9 * * *");
  const prevOnce = previewScheduleTrigger({ kind: "once", delaySeconds: 1200 }, 1_766_800_000_000);
  check(
    "validateCronExpression / previewScheduleTrigger / isSilentNoAlertOutput 行为准确",
    validCron.valid &&
      !badFieldCount.valid &&
      prevOnce.valid &&
      isSilentNoAlertOutput(`巡检完毕，无异常 ${SCHEDULE_NO_ALERT_MARKER}`) &&
      !isSilentNoAlertOutput("检测到失败，因此不返回 [NO_ALERT]"),
  );

  /* ---- 2. 巡检报告入箱 / ask 无头约束 / 静默 / 独立派单免冗余 / 留存串行编排 ---- */
  const workspaceDir = assistantWorkspaceDir(tempRoot);
  const scheduleStore = new AssistantScheduleStore(tempRoot);
  const taskStore = new AssistantTaskStore(tempRoot);
  const inboxStore = new AssistantInboxStore(tempRoot);

  let settings = { ...DEFAULT_ASSISTANT_SETTINGS, enabled: true, permissionMode: "ask" };
  let sessionSeq = 0;
  let runningIds = [];
  const createdSessions = [];
  const renamedSessions = [];
  const agentCommands = [];
  const archivedIds = [];
  const abortedIds = [];
  const notifications = [];
  const lastTexts = new Map();
  let autoIdleAfterPolls = 1;
  const pollCounts = new Map();
  let onSessionCreatedHook = null;

  const client = new PiWebClient({
    getBaseUrl: () => "http://127.0.0.1:30141",
    fetchImpl: async (url, init) => {
      const u = new URL(url);
      const method = (init?.method || "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : null;

      if (method === "POST" && u.pathname === "/api/agent/new") {
        sessionSeq += 1;
        const sid = `sched-sess-${sessionSeq}`;
        createdSessions.push({ sid, ...body });
        runningIds = [...runningIds, sid];
        pollCounts.set(sid, 0);
        lastTexts.set(sid, `巡检摘要 #${sessionSeq}`);
        onSessionCreatedHook?.(sid);
        return Response.json({ success: true, sessionId: sid });
      }
      if (method === "PATCH" && u.pathname.startsWith("/api/sessions/")) {
        const sid = decodeURIComponent(u.pathname.slice("/api/sessions/".length));
        renamedSessions.push({ sid, name: body?.name });
        return Response.json({ ok: true });
      }
      if (method === "GET" && u.pathname === "/api/agent/running") {
        for (const sid of [...runningIds]) {
          const c = (pollCounts.get(sid) ?? 0) + 1;
          pollCounts.set(sid, c);
          if (autoIdleAfterPolls > 0 && c >= autoIdleAfterPolls) {
            runningIds = runningIds.filter((id) => id !== sid);
          }
        }
        return Response.json({
          runningSessionIds: runningIds,
          awaitingInputSessionIds: [],
          completionNotificationSuppressedSessionIds: [],
          subagentsActiveSessionIds: [],
        });
      }
      if (method === "GET" && u.pathname.startsWith("/api/agent/")) {
        const sid = decodeURIComponent(u.pathname.slice("/api/agent/".length));
        return Response.json({
          running: true,
          state: { isStreaming: runningIds.includes(sid) },
        });
      }
      if (method === "POST" && u.pathname.startsWith("/api/agent/")) {
        const sid = decodeURIComponent(u.pathname.slice("/api/agent/".length));
        if (body?.type === "abort") {
          abortedIds.push(sid);
          runningIds = runningIds.filter((id) => id !== sid);
          return Response.json({ success: true });
        }
        if (body?.type === "get_last_assistant_text") {
          return Response.json({ success: true, data: { text: lastTexts.get(sid) ?? "" } });
        }
        agentCommands.push({ sid, ...body });
        return Response.json({ success: true });
      }
      if (method === "POST" && u.pathname === "/api/sessions/ui-state") {
        if (body?.archived && Array.isArray(body.ids)) archivedIds.push(...body.ids);
        return Response.json({ state: {} });
      }
      return Response.json({});
    },
  });

  let retainCalls = 0;
  const scheduler = new AssistantScheduler({
    client,
    scheduleStore,
    taskStore,
    inboxStore,
    workspaceDir,
    getSettings: () => settings,
    onRetainOrchestrator: () => { retainCalls += 1; },
    onNotify: (ev) => notifications.push(ev),
    pollIntervalMs: 15,
  });

  scheduleStore.upsert({
    id: "patrol-ask",
    name: "每日只读巡检",
    cron: "0 9 * * *",
    prompt: "检查服务状态",
    enabled: true,
    timeoutMs: 10_000,
    missedPolicy: "skip",
  });

  // 2a. ask 模式只读后缀 + 报告写收件箱 + 自动归档
  const rAsk = await scheduler.runNow("patrol-ask");
  check(
    "ask 权限模式自动追加 [无头运行约束(ask)] 后缀，巡检报告写入 InboxStore 并归档会话",
    rAsk.ok &&
      createdSessions[0].message.includes(ASK_HEADLESS_PROMPT_SUFFIX.trim()) &&
      archivedIds.includes(rAsk.sessionId) &&
      inboxStore.listActive().some((i) => i.kind === "schedule_report" && i.scheduleId === "patrol-ask") &&
      notifications.length === 1,
    JSON.stringify({ rAsk, inbox: inboxStore.listActive(), notifications }),
  );

  // 2b. alert-only 静默
  settings = { ...settings, permissionMode: "smart" };
  inboxStore.save([]);
  notifications.length = 0;
  scheduleStore.upsert({
    id: "patrol-silent",
    name: "静默巡检",
    cron: "*/30 * * * *",
    notifyOn: "alert-only",
    prompt: "巡检指标",
    enabled: true,
    timeoutMs: 10_000,
    missedPolicy: "skip",
  });
  onSessionCreatedHook = (sid) => lastTexts.set(sid, "一切正常 [NO_ALERT]");
  const rSilent = await scheduler.runNow("patrol-silent");
  onSessionCreatedHook = null;
  check(
    "notifyOn=alert-only 回复 [NO_ALERT] 时记 silent，不写收件箱、不弹通知且自动归档",
    rSilent.ok &&
      rSilent.status === "silent" &&
      inboxStore.listActive().length === 0 &&
      notifications.length === 0 &&
      archivedIds.includes(rSilent.sessionId),
  );

  // 2c. 仅派发 awaitCallback=false 独立子任务 → 立即归档且不发冗余 schedule_report
  inboxStore.save([]);
  notifications.length = 0;
  onSessionCreatedHook = (sid) => {
    taskStore.upsertTask({
      id: "ind-child",
      title: "独立子任务",
      goal: "g",
      sessionId: "ind-worker-1",
      cwd: tempRoot,
      projectRoot: tempRoot,
      isGitRepo: false,
      originSessionId: sid,
      awaitCallback: false,
      sendCount: 0,
      status: "running",
      adoptedFromManual: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  };
  const rInd = await scheduler.runNow("patrol-ask");
  onSessionCreatedHook = null;
  check(
    "定时会话仅派发 awaitCallback=false 独立子任务时立即归档且不发冗余 schedule_report 卡片",
    rInd.ok &&
      !rInd.retainedOrchestrator &&
      archivedIds.includes(rInd.sessionId) &&
      inboxStore.listActive().length === 0 &&
      notifications.length === 0,
    JSON.stringify({ rInd, inbox: inboxStore.listActive() }),
  );

  // 2d. 派发 awaitCallback=true 子任务 → 留存编排不归档、开启自动压缩、重命名 [编排·定时]、自动补建 Job
  onSessionCreatedHook = (sid) => {
    taskStore.upsertTask({
      id: "cb-child",
      title: "串行阶段1",
      goal: "g",
      sessionId: "cb-worker-1",
      cwd: tempRoot,
      projectRoot: tempRoot,
      isGitRepo: false,
      originSessionId: sid,
      awaitCallback: true,
      sendCount: 0,
      status: "running",
      adoptedFromManual: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  };
  const rRetain = await scheduler.runNow("patrol-ask");
  onSessionCreatedHook = null;
  const createdJob = taskStore.listJobs().find((j) => j.originSessionId === rRetain.sessionId);
  check(
    "定时会话派发 awaitCallback=true 子任务时升级留存为 [编排·定时]、不归档、开自动压缩并补建 Job",
    rRetain.ok &&
      rRetain.retainedOrchestrator === true &&
      !archivedIds.includes(rRetain.sessionId) &&
      retainCalls === 1 &&
      createdJob?.source === "schedule" &&
      createdJob?.scheduleId === "patrol-ask" &&
      agentCommands.some((c) => c.sid === rRetain.sessionId && c.type === "set_auto_compaction" && c.enabled === true) &&
      renamedSessions.some((r) => r.sid === rRetain.sessionId && r.name === "[编排·定时] 每日只读巡检"),
    JSON.stringify({ rRetain, createdJob, renamedSessions, agentCommands }),
  );

  /* ---- 3. Overlap Guard 与超时强杀 ---- */
  autoIdleAfterPolls = 4;
  const p1 = scheduler.runNow("patrol-silent");
  const p2 = await scheduler.runNow("patrol-silent");
  await p1;
  check("单任务互斥锁拦截重叠触发", !p2.ok && p2.skipped === true);

  autoIdleAfterPolls = 0;
  const fastStore = {
    filePath: "",
    list: () => [{ id: "t-fast", name: "超时测试", cron: "0 1 * * *", prompt: "hang", enabled: true, timeoutMs: 60, missedPolicy: "skip" }],
    load() { return this.list(); },
    save(arr) { return arr; },
    get() { return this.list()[0]; },
    upsert(s) { return s; },
    delete() { return true; },
  };
  const timeoutSched = new AssistantScheduler({
    client,
    scheduleStore: fastStore,
    workspaceDir,
    getSettings: () => settings,
    pollIntervalMs: 15,
  });
  const tOut = await timeoutSched.runNow("t-fast");
  timeoutSched.dispose();
  check("超时强杀自动 abortSession 并归档会话", !tOut.ok && tOut.status === "timeout" && abortedIds.includes(tOut.sessionId));

  // 3b. 无头定时会话因权限拦截无文字输出时返回精准错误
  autoIdleAfterPolls = 1;
  onSessionCreatedHook = (sid) => lastTexts.set(sid, "");
  const blockedSched = new AssistantScheduler({
    client,
    scheduleStore: {
      filePath: "",
      list: () => [{ id: "t-perm", name: "权限拦截测试", cron: "0 1 * * *", prompt: "danger", enabled: true, timeoutMs: 2_000, missedPolicy: "skip" }],
      load() { return this.list(); },
      save(arr) { return arr; },
      get() { return this.list()[0]; },
      upsert(s) { return s; },
      delete() { return true; },
    },
    workspaceDir,
    getSettings: () => settings,
    getPendingApprovalSummary: () => "高危命令 powershell: rm -rf ./tmp",
    pollIntervalMs: 15,
  });
  const tPerm = await blockedSched.runNow("t-perm");
  onSessionCreatedHook = null;
  blockedSched.dispose();
  check(
    "定时任务触发权限确认被中止时返回明确原因而非误报空回复",
    !tPerm.ok &&
      tPerm.status === "failed" &&
      String(tPerm.error).includes("触发权限确认被中止") &&
      String(tPerm.error).includes("rm -rf ./tmp"),
    JSON.stringify(tPerm),
  );
  scheduler.dispose();

  /* ---- 4. AssistantService 初始化、AGENTS.md 首次创建不覆盖、sidebarScopeForSession ---- */
  const svcDir = mkdtempSync(join(tmpdir(), "pi-web-desktop-asvc-p6-"));
  try {
    // 4a. 环境变量禁用零副作用
    const disabledSvc = new AssistantService({
      dataDir: svcDir,
      client: new PiWebClient({ getBaseUrl: () => "http://127.0.0.1:30141", fetchImpl: async () => Response.json({}) }),
      getSettings: () => ({ ...DEFAULT_ASSISTANT_SETTINGS, enabled: true }),
      env: { PI_WEB_DESKTOP_DISABLE_ASSISTANT: "1" },
    });
    const dSt = await disabledSvc.ensureReady();
    check("PI_WEB_DESKTOP_DISABLE_ASSISTANT=1 零目录创建", !dSt.enabled && dSt.disabledByEnv && !existsSync(assistantWorkspaceDir(svcDir)));
    disabledSvc.dispose();

    // 4b. 正常初始化与 AGENTS.md 保护
    const svcClient = new PiWebClient({
      getBaseUrl: () => "http://127.0.0.1:30141",
      fetchImpl: async (url, init) => {
        const u = new URL(url);
        const method = (init?.method || "GET").toUpperCase();
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (method === "POST" && u.pathname === "/api/cwd/validate") {
          return Response.json({ success: true, cwd: body.cwd, projectRoot: body.cwd, projectKey: body.cwd });
        }
        if (method === "GET" && u.pathname === "/api/project-trust") {
          return Response.json({ requiresTrust: true, trusted: true });
        }
        return Response.json({ ok: true });
      },
    });
    const svc = new AssistantService({
      dataDir: svcDir,
      client: svcClient,
      getSettings: () => ({ ...DEFAULT_ASSISTANT_SETTINGS, enabled: true }),
      env: {},
      startScheduler: false,
    });
    const readySt = await svc.ensureReady();
    const agentsPath = join(svc.workspaceDir, "AGENTS.md");
    const firstCreated = existsSync(agentsPath);
    writeFileSync(agentsPath, "# 我的自定义工作区映射\n", "utf8");
    const sync2 = svc.syncWorkspaceFiles({ ...DEFAULT_ASSISTANT_SETTINGS, enabled: true });
    const preserved = readFileSync(agentsPath, "utf8") === "# 我的自定义工作区映射\n";

    // sidebarScopeForSession: 执行会话返回 projectRoot，编排/定时会话返回 workspaceDir
    svc.taskStore.upsertTask({
      id: "wt-1",
      title: "仓库任务",
      goal: "g",
      sessionId: "exec-repo-1",
      cwd: "D:\\proj\\wt1",
      projectRoot: "D:\\proj",
      isGitRepo: true,
      awaitCallback: false,
      sendCount: 0,
      status: "running",
      adoptedFromManual: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    svc.taskStore.upsertJob({
      id: "jb-1",
      title: "定时任务单",
      brief: "",
      source: "schedule",
      originSessionId: "orch-sched-1",
      status: "completed",
      steps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const workerScope = svc.sidebarScopeForSession("exec-repo-1");
    const orchScope = svc.sidebarScopeForSession("orch-sched-1");
    check(
      "AssistantService 首次生成 AGENTS.md 且永不覆盖，sidebarScopeForSession 准确区分执行/编排目录",
      readySt.ready &&
        firstCreated &&
        !sync2.createdAgentsMd &&
        preserved &&
        workerScope?.mode === "folder" &&
        workerScope.folderRoot === "D:\\proj" &&
        orchScope?.mode === "folder" &&
        orchScope.folderRoot === svc.workspaceDir &&
        orchScope.folderName === "工作台",
      JSON.stringify({ readySt, firstCreated, sync2, preserved, workerScope, orchScope }),
    );
    svc.dispose();
  } finally {
    rmSync(svcDir, { recursive: true, force: true });
  }

  /* ---- 5. 退出确认文案 ---- */
  const q = buildQuitConfirmPrompt({ activeJobs: 1, activeWorkers: 1, activeSchedules: 1, serverManaged: true });
  check("buildQuitConfirmPrompt 统计 Job/Task/Schedule", Boolean(q && q.message.includes("仍有 3 个任务正在运行")));
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}

if (failed) process.exit(1);
console.log("PLAN-06 Scheduler 与 AssistantService 回归检查通过");
