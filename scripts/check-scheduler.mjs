#!/usr/bin/env node
/**
 * PLAN-05 Phase 3 Scheduler 回归检查：
 *  - validateCronExpression 校验标准 5 字段 cron（拒绝 6 字段与非法表达式）；
 *  - 临时会话端到端闭环：创建 → 轮询至空闲 → 自动归档 → 写 daily/ → 投递 Main Session → 通知 → 持久化；
 *  - deliverHiddenCallback 优先无气泡投递 + 不可用时回退 promptSession(..., "followUp")；
 *  - 单任务互斥锁（Overlap Guard）：并发触发第 2 次跳过且绝不新建第 2 个临时会话；
 *  - 超时强杀（AbortController）：自动调用 abortSession、status="timeout" 且仍归档临时会话；
 *  - Missed-Fire 保护：skip 推进不补跑；run-once 最多补跑 1 次且多任务严格串行（最大并发 === 1）；
 *  - memory-sleep-review 睡眠蒸馏模板：识别近期 daily/ 文件并生成提案型提示词（经 ControlServer CRUD + triggerNow）；
 *  - AssistantService 停用助手时停止 scheduler 且保留持久化规则；
 *  - buildQuitConfirmPrompt 正确区分 0 活跃任务 / managed=true / managed=false。
 *
 *   npm run check:scheduler
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssistantService } from "../src/main/assistant/assistant-service.ts";
import { PiWebClient } from "../src/main/assistant/pi-web-client.ts";
import {
  AssistantScheduler,
  DEFAULT_MEMORY_SLEEP_REVIEW_PROMPT,
  MEMORY_SLEEP_REVIEW_TEMPLATE_ID,
  buildMemorySleepReviewPrompt,
  isSilentNoAlertOutput,
  previewScheduleTrigger,
  stripDefaultMemorySleepPrompt,
  validateCronExpression,
} from "../src/main/assistant/scheduler.ts";
import { AssistantScheduleStore } from "../src/main/assistant/stores.ts";
import {
  ASSISTANT_CALLBACK_MARKER,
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

const tempRoot = mkdtempSync(join(tmpdir(), "pi-web-desktop-sched-"));
try {
  /* ------------------------- 1. Cron 校验 ------------------------- */
  const validCron = validateCronExpression("0 9 * * *", new Date("2026-12-27T01:00:00Z"));
  const badFieldCount = validateCronExpression("0 0 9 * * *");
  const badSyntax = validateCronExpression("99 99 * * *");
  check(
    "validateCronExpression 接受标准 5 字段 cron 并拒绝 6 字段与非法表达式",
    validCron.valid &&
      typeof validCron.nextRunAt === "number" &&
      !badFieldCount.valid &&
      !badSyntax.valid,
    JSON.stringify({ validCron, badFieldCount, badSyntax }),
  );

  /* ------------------------- 2. 端到端闭环（隐藏回调 & 回退 followUp） ------------------------- */
  const workspaceDir = assistantWorkspaceDir(tempRoot);
  mkdirSync(join(workspaceDir, "memory", "daily"), { recursive: true });

  const scheduleStore = new AssistantScheduleStore(tempRoot);
  let settings = { ...DEFAULT_ASSISTANT_SETTINGS, enabled: true, builtinMemoryEnabled: true };
  let sessionSeq = 0;
  let runningIds = [];
  let awaitingIds = [];
  const createdSessions = [];
  const abortedSessions = [];
  const archivedCalls = [];
  const fallbackPrompts = [];
  const hiddenCallbacks = [];
  const notifications = [];
  const refreshedMainTabs = [];
  const lastTexts = new Map();
  let autoIdleAfterPolls = 1;
  const pollCounts = new Map();
  let useHiddenCallback = true;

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
        lastTexts.set(sid, `任务完成摘要 #${sessionSeq}`);
        return Response.json({ success: true, sessionId: sid });
      }
      if (method === "PATCH" && u.pathname.startsWith("/api/sessions/")) {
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
          awaitingInputSessionIds: awaitingIds,
          completionNotificationSuppressedSessionIds: [],
          subagentsActiveSessionIds: [],
        });
      }
      if (method === "GET" && u.pathname.startsWith("/api/agent/")) {
        const sid = decodeURIComponent(u.pathname.slice("/api/agent/".length));
        const busy = runningIds.includes(sid);
        return Response.json({
          running: true,
          state: { isStreaming: busy, isPromptRunning: false, isBashRunning: false, isCompacting: false },
        });
      }
      if (method === "POST" && u.pathname.startsWith("/api/agent/")) {
        const sid = decodeURIComponent(u.pathname.slice("/api/agent/".length));
        if (body?.type === "abort") {
          abortedSessions.push(sid);
          runningIds = runningIds.filter((id) => id !== sid);
          return Response.json({ success: true });
        }
        if (body?.type === "get_last_assistant_text") {
          return Response.json({ success: true, data: { text: lastTexts.get(sid) ?? "" } });
        }
        if (body?.type === "prompt") {
          fallbackPrompts.push({ sid, ...body });
          return Response.json({ success: true });
        }
        return Response.json({ success: true });
      }
      if (method === "POST" && u.pathname === "/api/sessions/ui-state") {
        archivedCalls.push(body);
        return Response.json({ state: {} });
      }
      return Response.json({});
    },
  });

  const scheduler = new AssistantScheduler({
    client,
    scheduleStore,
    workspaceDir,
    getSettings: () => settings,
    getMainSessionId: () => "main-sched",
    deliverHiddenCallback: async (_sid, msg) => {
      if (!useHiddenCallback) return false;
      hiddenCallbacks.push(msg);
      return true;
    },
    onNotify: (ev) => notifications.push(ev),
    onRefreshMainTab: (sid) => refreshedMainTabs.push(sid),
    pollIntervalMs: 15,
  });

  scheduleStore.upsert({
    id: "morning-brief",
    name: "早间简报",
    cron: "0 9 * * *",
    prompt: "汇总今日待办",
    enabled: true,
    timeoutMs: 10_000,
    missedPolicy: "skip",
  });

  const res1 = await scheduler.runNow("morning-brief");
  const saved1 = scheduleStore.get("morning-brief");
  const d = new Date();
  const dailyFile = join(
    workspaceDir,
    "memory",
    "daily",
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}.md`,
  );
  const dailyContent = existsSync(dailyFile) ? readFileSync(dailyFile, "utf8") : "";
  check(
    "定时任务端到端闭环：建临时会话 → 自动归档 → 写 daily/ → 无气泡投递主对话 → 通知 → 持久化",
    res1.ok &&
      res1.status === "ok" &&
      res1.sessionId === "sched-sess-1" &&
      createdSessions[0]?.cwd === workspaceDir &&
      archivedCalls.some((c) => c.action === "set" && c.archived === true && c.ids.includes("sched-sess-1")) &&
      dailyContent.includes("早间简报") &&
      dailyContent.includes("任务完成摘要 #1") &&
      hiddenCallbacks.length === 1 &&
      hiddenCallbacks[0].startsWith(ASSISTANT_CALLBACK_MARKER) &&
      hiddenCallbacks[0].includes("http://127.0.0.1:30141/?session=sched-sess-1") &&
      fallbackPrompts.length === 0 &&
      notifications.length === 1 &&
      notifications[0].tag === "assistant-schedule:morning-brief" &&
      refreshedMainTabs.includes("main-sched") &&
      saved1?.lastStatus === "ok" &&
      typeof saved1?.lastRunAt === "number" &&
      typeof saved1?.nextRunAt === "number" &&
      saved1.nextRunAt > Date.now(),
    JSON.stringify({ res1, saved1, archivedCalls, hiddenCallbacks, notifications }),
  );

  // 回退 promptSession(..., "followUp")
  useHiddenCallback = false;
  const res2 = await scheduler.runNow("morning-brief");
  check(
    "deliverHiddenCallback 不可用时回退 promptSession(main, msg, 'followUp')",
    res2.ok &&
      fallbackPrompts.length === 1 &&
      fallbackPrompts[0].sid === "main-sched" &&
      fallbackPrompts[0].streamingBehavior === "followUp" &&
      fallbackPrompts[0].message.includes("sched-sess-2"),
    JSON.stringify(fallbackPrompts),
  );
  useHiddenCallback = true;

  /* ------------------------- 3. 单任务互斥锁（Overlap Guard） ------------------------- */
  autoIdleAfterPolls = 4;
  const createdBeforeOverlap = createdSessions.length;
  const pFirst = scheduler.runNow("morning-brief");
  const activeMid = scheduler.activeRunCount();
  const pSecond = await scheduler.runNow("morning-brief");
  const firstDone = await pFirst;
  check(
    "单任务互斥锁拦截重叠触发且不新建第 2 个临时会话",
    activeMid === 1 &&
      !pSecond.ok &&
      pSecond.skipped === true &&
      firstDone.ok &&
      createdSessions.length === createdBeforeOverlap + 1 &&
      scheduler.activeRunCount() === 0,
    JSON.stringify({ activeMid, pSecond, firstDone, createdDelta: createdSessions.length - createdBeforeOverlap }),
  );

  /* ------------------------- 4. 超时强杀（AbortController） ------------------------- */
  autoIdleAfterPolls = 0; // 永不自动变空闲
  // 使用内存 store 包装，避免 normalizeSchedule 将单测 60ms 超时钳制到最小值 10000ms
  const rawTimeoutSched = {
    id: "t-fast",
    name: "快速超时",
    cron: "0 10 * * *",
    prompt: "hang",
    enabled: true,
    timeoutMs: 60,
    missedPolicy: "skip",
  };
  const fastTimeoutMap = new Map([[rawTimeoutSched.id, { ...rawTimeoutSched }]]);
  const fastTimeoutStore = {
    filePath: "",
    load: () => [...fastTimeoutMap.values()],
    save: (arr) => {
      fastTimeoutMap.clear();
      for (const item of arr) fastTimeoutMap.set(item.id, { ...item });
      return arr;
    },
    list: () => [...fastTimeoutMap.values()],
    get: (id) => fastTimeoutMap.get(id) ?? null,
    upsert: (s) => {
      fastTimeoutMap.set(s.id, { ...s });
      return s;
    },
    delete: (id) => fastTimeoutMap.delete(id),
  };
  const timeoutScheduler = new AssistantScheduler({
    client,
    scheduleStore: fastTimeoutStore,
    workspaceDir,
    getSettings: () => settings,
    getMainSessionId: () => "main-sched",
    onNotify: (ev) => notifications.push(ev),
    pollIntervalMs: 15,
  });
  const tOut = await timeoutScheduler.runNow("t-fast");
  check(
    "超时强杀触发 abortSession、标记 status=timeout 并自动归档临时会话",
    !tOut.ok &&
      tOut.status === "timeout" &&
      Boolean(tOut.sessionId) &&
      abortedSessions.includes(tOut.sessionId) &&
      archivedCalls.some((c) => c.ids.includes(tOut.sessionId)) &&
      fastTimeoutStore.get("t-fast")?.lastStatus === "timeout",
    JSON.stringify({ tOut, abortedSessions }),
  );
  timeoutScheduler.dispose();

  /* ------------------------- 5. Missed-Fire 保护（skip + run-once 串行防风暴） ------------------------- */
  const missedDir = mkdtempSync(join(tmpdir(), "pi-web-desktop-missed-"));
  try {
    const missedStore = new AssistantScheduleStore(missedDir);
    const pastTs = Date.now() - 3 * 24 * 60 * 60 * 1000;
    missedStore.save([
      {
        id: "m-skip",
        name: "跳过策略任务",
        cron: "0 8 * * *",
        prompt: "skip me",
        enabled: true,
        timeoutMs: 10_000,
        missedPolicy: "skip",
        nextRunAt: pastTs,
      },
      {
        id: "m-once-1",
        name: "补跑任务1",
        cron: "*/5 * * * *",
        prompt: "run once 1",
        enabled: true,
        timeoutMs: 10_000,
        missedPolicy: "run-once",
        nextRunAt: pastTs,
      },
      {
        id: "m-once-2",
        name: "补跑任务2",
        cron: "*/5 * * * *",
        prompt: "run once 2",
        enabled: true,
        timeoutMs: 10_000,
        missedPolicy: "run-once",
        nextRunAt: pastTs,
      },
    ]);

    let concurrent = 0;
    let maxConcurrent = 0;
    const executedPrompts = [];
    const missedClient = new PiWebClient({
      getBaseUrl: () => "http://127.0.0.1:30141",
      fetchImpl: async (url, init) => {
        const u = new URL(url);
        const method = (init?.method || "GET").toUpperCase();
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (method === "POST" && u.pathname === "/api/agent/new") {
          concurrent += 1;
          maxConcurrent = Math.max(maxConcurrent, concurrent);
          executedPrompts.push(body.message);
          await wait(30);
          return Response.json({ success: true, sessionId: `ms-${executedPrompts.length}` });
        }
        if (method === "GET" && u.pathname === "/api/agent/running") {
          return Response.json({
            runningSessionIds: [],
            awaitingInputSessionIds: [],
            completionNotificationSuppressedSessionIds: [],
            subagentsActiveSessionIds: [],
          });
        }
        if (method === "GET" && u.pathname.startsWith("/api/agent/")) {
          return Response.json({ running: false });
        }
        if (method === "POST" && u.pathname.startsWith("/api/agent/")) {
          if (body?.type === "get_last_assistant_text") {
            return Response.json({ success: true, data: { text: "missed ok" } });
          }
          return Response.json({ success: true });
        }
        if (method === "POST" && u.pathname === "/api/sessions/ui-state") {
          concurrent = Math.max(0, concurrent - 1);
          return Response.json({ state: {} });
        }
        return Response.json({});
      },
    });

    const missedScheduler = new AssistantScheduler({
      client: missedClient,
      scheduleStore: missedStore,
      workspaceDir: assistantWorkspaceDir(missedDir),
      getSettings: () => settings,
      getMainSessionId: () => "main-missed",
      pollIntervalMs: 10,
    });
    missedScheduler.start();
    await wait(260);
    const skipAfter = missedStore.get("m-skip");
    const once1After = missedStore.get("m-once-1");
    const once2After = missedStore.get("m-once-2");
    check(
      "Missed-Fire：skip 推进不补跑；run-once 各补跑 1 次且严格串行（maxConcurrent === 1）",
      skipAfter?.lastStatus === "skipped" &&
        typeof skipAfter?.nextRunAt === "number" &&
        skipAfter.nextRunAt > Date.now() &&
        !executedPrompts.includes("skip me") &&
        executedPrompts.filter((p) => p === "run once 1").length === 1 &&
        executedPrompts.filter((p) => p === "run once 2").length === 1 &&
        maxConcurrent === 1 &&
        once1After?.lastStatus === "ok" &&
        once2After?.lastStatus === "ok",
      JSON.stringify({ skipAfter, once1After, once2After, executedPrompts, maxConcurrent }),
    );
    missedScheduler.dispose();
  } finally {
    rmSync(missedDir, { recursive: true, force: true });
  }

  /* ------------------------- 6. 睡眠蒸馏模板 & ControlServer 联动 ------------------------- */
  writeFileSync(join(workspaceDir, "memory", "daily", "2026-12-25.md"), "旧日志内容", "utf8");
  writeFileSync(join(workspaceDir, "memory", "daily", "2026-12-26.md"), "新日志内容", "utf8");
  const sleepPrompt = buildMemorySleepReviewPrompt(workspaceDir);
  const editedSleepPrompt = buildMemorySleepReviewPrompt(
    workspaceDir,
    `${DEFAULT_MEMORY_SLEEP_REVIEW_PROMPT}\n\n重点保留端口与分支规范`,
  );
  const defaultOccurrences = editedSleepPrompt.split("执行一次记忆睡眠蒸馏").length - 1;
  check(
    "memory-sleep-review 模板包含近期 daily 文件、禁止直接覆盖 MEMORY.md 且二次编辑不重复拼接默认指令",
    sleepPrompt.includes("daily/2026-12-26.md") &&
      sleepPrompt.includes("daily/2026-12-25.md") &&
      sleepPrompt.includes("禁止直接修改或覆盖 MEMORY.md") &&
      sleepPrompt.includes("MEMORY.md 更新提案") &&
      stripDefaultMemorySleepPrompt(DEFAULT_MEMORY_SLEEP_REVIEW_PROMPT) === "" &&
      defaultOccurrences === 1 &&
      editedSleepPrompt.includes("重点保留端口与分支规范"),
    editedSleepPrompt,
  );

  const svcDir = mkdtempSync(join(tmpdir(), "pi-web-desktop-asvc-sched-"));
  try {
    let svcSettings = { ...DEFAULT_ASSISTANT_SETTINGS, enabled: true };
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
        if (method === "POST" && u.pathname === "/api/agent/new") {
          return Response.json({ success: true, sessionId: "sleep-sess-1" });
        }
        if (method === "GET" && u.pathname === "/api/agent/running") {
          return Response.json({
            runningSessionIds: [],
            awaitingInputSessionIds: [],
            completionNotificationSuppressedSessionIds: [],
            subagentsActiveSessionIds: [],
          });
        }
        if (method === "GET" && u.pathname.startsWith("/api/agent/")) {
          return Response.json({ running: false });
        }
        if (method === "POST" && u.pathname.startsWith("/api/agent/")) {
          if (body?.type === "get_last_assistant_text") {
            return Response.json({ success: true, data: { text: "【新增】偏好简洁汇报" } });
          }
          return Response.json({ success: true });
        }
        if (method === "POST" && u.pathname === "/api/sessions/ui-state") {
          return Response.json({ state: {} });
        }
        return Response.json({});
      },
    });
    const sleepMessages = [];
    const svc = new AssistantService({
      dataDir: svcDir,
      client: svcClient,
      getSettings: () => svcSettings,
      env: {},
      schedulerPollIntervalMs: 15,
      onNotifyScheduleResult: (ev) => sleepMessages.push(ev),
    });
    await svc.ensureReady();
    const ctrl = svc.getControlServerInfo();
    const postCtrl = (path, body) =>
      fetch(`http://127.0.0.1:${ctrl.port}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${ctrl.token}` },
        body: JSON.stringify(body),
      });

    const badUpsert = await (
      await postCtrl("/tools/schedule_upsert", { id: "bad", name: "坏规则", cron: "not-a-cron", prompt: "x" })
    ).json();
    const sleepUpsert = await (
      await postCtrl("/tools/schedule_upsert", {
        id: "sleep-1",
        name: "每晚睡眠蒸馏",
        cron: "0 23 * * *",
        template: MEMORY_SLEEP_REVIEW_TEMPLATE_ID,
      })
    ).json();
    const runRes = await (await postCtrl("/tools/schedule_run_now", { id: "sleep-1" })).json();
    await wait(120);
    const savedSleep = svc.scheduleStore.get("sleep-1");
    check(
      "ControlServer schedule_upsert 拦截非法 cron、支持睡眠蒸馏默认 prompt 并通过 schedule_run_now 非阻塞触发",
      svc.scheduler.isStarted() &&
        badUpsert.ok === false &&
        sleepUpsert.ok === true &&
        savedSleep?.prompt === DEFAULT_MEMORY_SLEEP_REVIEW_PROMPT &&
        runRes.ok === true &&
        runRes.text.includes("已在后台触发") &&
        sleepMessages.some((m) => m.scheduleId === "sleep-1" && m.status === "ok"),
      JSON.stringify({ badUpsert, sleepUpsert, runRes, sleepMessages }),
    );

    const prev = { ...svcSettings };
    svcSettings = { ...svcSettings, enabled: false };
    await svc.onSettingsChanged(svcSettings, prev);
    const disabledRun = svc.runScheduleNow("sleep-1");
    check(
      "停用助手时 scheduler.stop() 暂停调度、拒绝 runScheduleNow 并保留规则",
      !svc.scheduler.isStarted() &&
        !disabledRun.ok &&
        svc.scheduleStore.get("sleep-1")?.id === "sleep-1",
      JSON.stringify(disabledRun),
    );

    // 设置页管理接口：upsert / list / 非法 cron 拦截 / sleep 默认提示词 / delete
    const badSvcUpsert = svc.upsertSchedule({
      id: "ui-bad",
      name: "非法 cron",
      cron: "0 0 9 * * *",
      prompt: "x",
    });
    const sleepSvcUpsert = svc.upsertSchedule({
      id: "ui-sleep",
      name: "",
      cron: "0 23 * * *",
      template: MEMORY_SLEEP_REVIEW_TEMPLATE_ID,
    });
    const listAfterUpsert = svc.listSchedules();
    const delSvcRes = svc.deleteSchedule("ui-sleep");
    check(
      "AssistantService 定时任务管理接口（校验 cron / 睡眠模板默认文案 / list / delete）",
      !badSvcUpsert.ok &&
        sleepSvcUpsert.ok &&
        listAfterUpsert.some(
          (item) =>
            item.id === "ui-sleep" &&
            item.name === "睡眠记忆蒸馏" &&
            item.prompt === DEFAULT_MEMORY_SLEEP_REVIEW_PROMPT &&
            item.running === false,
        ) &&
        delSvcRes.ok &&
        !delSvcRes.schedules.some((item) => item.id === "ui-sleep"),
      JSON.stringify({ badSvcUpsert, sleepSvcUpsert, listAfterUpsert, delSvcRes }),
    );
    svc.dispose();

    // 6b. shutdown() 退出优雅收尾：等待运行中定时任务发出 abortSession 与自动归档请求
    const shutAborted = [];
    const shutArchived = [];
    const shutStore = new AssistantScheduleStore(svcDir);
    shutStore.upsert({
      id: "shut-1",
      name: "退出收尾任务",
      cron: "0 12 * * *",
      prompt: "long job",
      enabled: true,
      timeoutMs: 30_000,
      missedPolicy: "skip",
    });
    const shutClient = new PiWebClient({
      getBaseUrl: () => "http://127.0.0.1:30141",
      fetchImpl: async (url, init) => {
        const u = new URL(url);
        const method = (init?.method || "GET").toUpperCase();
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (method === "POST" && u.pathname === "/api/agent/new") {
          return Response.json({ success: true, sessionId: "shut-sess-1" });
        }
        if (method === "GET" && u.pathname === "/api/agent/running") {
          return Response.json({
            runningSessionIds: ["shut-sess-1"],
            awaitingInputSessionIds: [],
            completionNotificationSuppressedSessionIds: [],
            subagentsActiveSessionIds: [],
          });
        }
        if (method === "POST" && u.pathname.startsWith("/api/agent/")) {
          if (body?.type === "abort") {
            await wait(20);
            shutAborted.push("shut-sess-1");
          }
          return Response.json({ success: true });
        }
        if (method === "POST" && u.pathname === "/api/sessions/ui-state") {
          await wait(20);
          shutArchived.push(...(body?.ids ?? []));
          return Response.json({ state: {} });
        }
        return Response.json({});
      },
    });
    const shutScheduler = new AssistantScheduler({
      client: shutClient,
      scheduleStore: shutStore,
      workspaceDir: assistantWorkspaceDir(svcDir),
      getSettings: () => ({ ...DEFAULT_ASSISTANT_SETTINGS, enabled: true }),
      getMainSessionId: () => "main-shut",
      pollIntervalMs: 500,
    });
    const trig = shutScheduler.triggerNow("shut-1");
    await wait(30); // 确保 createAndPromptSession 已拿到 shut-sess-1 并进入等待循环
    await shutScheduler.shutdown(1_000);
    check(
      "scheduler.shutdown() 限时等待在途定时任务完成 abortSession 与临时会话自动归档",
      trig.ok &&
        shutAborted.includes("shut-sess-1") &&
        shutArchived.includes("shut-sess-1") &&
        shutScheduler.activeRunCount() === 0,
      JSON.stringify({ trig, shutAborted, shutArchived }),
    );
  } finally {
    rmSync(svcDir, { recursive: true, force: true });
  }

  /* ------------------------- 7. 统一退出确认文案 ------------------------- */
  const qNone = buildQuitConfirmPrompt({ activeWorkers: 0, activeSchedules: 0, serverManaged: true });
  const qManaged = buildQuitConfirmPrompt({ activeWorkers: 2, activeSchedules: 1, serverManaged: true });
  const qExternal = buildQuitConfirmPrompt({ activeWorkers: 1, activeSchedules: 0, serverManaged: false });
  check(
    "buildQuitConfirmPrompt 正确处理 0 任务与 managed=true/false 文案",
    qNone === null &&
      qManaged?.message.includes("仍有 3 个任务正在运行") &&
      qManaged?.message.includes("中断本应用托管的 pi-web 服务") &&
      qManaged?.detail.includes("2 个托管 Worker 任务") &&
      qManaged?.detail.includes("1 个正在执行的定时任务") &&
      qExternal?.message.includes("仍有 1 个受托管任务正在跟进") &&
      qExternal?.message.includes("外部 pi-web 会话本身继续运行"),
    JSON.stringify({ qNone, qManaged, qExternal }),
  );

  /* ------------------------- 8. Phase 4A 一次性延时任务（once）与静默巡检（[NO_ALERT]） ------------------------- */
  const previewDir = mkdtempSync(join(tmpdir(), "pi-web-desktop-once-silent-"));
  try {
    const nowRef = 1_766_800_000_000;
    const prevCron = previewScheduleTrigger({ kind: "cron", cron: "*/30 * * * *" }, nowRef);
    const prevOnce = previewScheduleTrigger({ kind: "once", delaySeconds: 1200 }, nowRef);
    const prevPast = previewScheduleTrigger({ kind: "once", runAt: nowRef - 1000 }, nowRef);
    check(
      "previewScheduleTrigger 支持 cron 与 once 预览，isSilentNoAlertOutput 拒绝否定语句与长篇故障报告",
      prevCron.valid &&
        typeof prevCron.nextRunAt === "number" &&
        prevOnce.valid &&
        prevOnce.nextRunAt === nowRef + 1_200_000 &&
        !prevPast.valid &&
        isSilentNoAlertOutput(`巡检完毕，无异常 ${SCHEDULE_NO_ALERT_MARKER}`) &&
        !isSilentNoAlertOutput("检测到构建失败，因此本次不返回 [NO_ALERT]：exit code 1") &&
        !isSilentNoAlertOutput("Build failed, so not returning [NO_ALERT]") &&
        !isSilentNoAlertOutput(`告警详情：\n${"流水线报错日志行\n".repeat(12)}（非 [NO_ALERT]）`),
      JSON.stringify({ prevCron, prevOnce, prevPast }),
    );

    const p4Store = new AssistantScheduleStore(previewDir);
    const p4Workspace = assistantWorkspaceDir(previewDir);
    mkdirSync(join(p4Workspace, "memory", "daily"), { recursive: true });

    const p4Created = [];
    const p4Archived = [];
    const p4Callbacks = [];
    const p4Notifies = [];
    let nextReplyText = "一次性提醒到点啦";

    const p4Client = new PiWebClient({
      getBaseUrl: () => "http://127.0.0.1:30141",
      fetchImpl: async (url, init) => {
        const u = new URL(url);
        const method = (init?.method || "GET").toUpperCase();
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (method === "POST" && u.pathname === "/api/agent/new") {
          const sid = `p4-sess-${p4Created.length + 1}`;
          p4Created.push({ sid, ...body });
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
        if (method === "GET" && u.pathname.startsWith("/api/agent/")) {
          return Response.json({ running: false });
        }
        if (method === "POST" && u.pathname.startsWith("/api/agent/")) {
          if (body?.type === "get_last_assistant_text") {
            return Response.json({ success: true, data: { text: nextReplyText } });
          }
          return Response.json({ success: true });
        }
        if (method === "POST" && u.pathname === "/api/sessions/ui-state") {
          p4Archived.push(...(body?.ids ?? []));
          return Response.json({ state: {} });
        }
        return Response.json({});
      },
    });

    // 8a. once Missed-Fire：过期 skip 自动停用，过期 run-once 补跑 1 次后自动停用，未来 once 到点触发后自动停用
    p4Store.save([
      {
        id: "once-missed-skip",
        name: "过期跳过一次性任务",
        kind: "once",
        cron: "",
        runAt: Date.now() - 10_000,
        prompt: "should skip",
        enabled: true,
        timeoutMs: 10_000,
        missedPolicy: "skip",
      },
      {
        id: "once-missed-run",
        name: "过期补跑一次性任务",
        kind: "once",
        cron: "",
        runAt: Date.now() - 10_000,
        prompt: "run missed once",
        enabled: true,
        timeoutMs: 10_000,
        missedPolicy: "run-once",
      },
      {
        id: "once-future",
        name: "延时触发任务",
        kind: "once",
        cron: "",
        runAt: Date.now() + 50,
        prompt: "future timer fire",
        enabled: true,
        timeoutMs: 10_000,
        missedPolicy: "run-once",
      },
    ]);

    const p4Scheduler = new AssistantScheduler({
      client: p4Client,
      scheduleStore: p4Store,
      workspaceDir: p4Workspace,
      getSettings: () => ({ ...DEFAULT_ASSISTANT_SETTINGS, enabled: true, builtinMemoryEnabled: true }),
      getMainSessionId: () => "main-p4",
      deliverHiddenCallback: async (_sid, msg) => {
        p4Callbacks.push(msg);
        return true;
      },
      onNotify: (ev) => p4Notifies.push(ev),
      pollIntervalMs: 10,
    });
    p4Scheduler.start();
    await wait(220);

    const afterSkip = p4Store.get("once-missed-skip");
    const afterMissedRun = p4Store.get("once-missed-run");
    const afterFuture = p4Store.get("once-future");
    check(
      "一次性任务（kind=once）支持延时触发与漏跑策略，并在执行后自动停用不重跑",
      afterSkip?.enabled === false &&
        afterSkip?.lastStatus === "skipped" &&
        afterSkip?.nextRunAt === undefined &&
        afterMissedRun?.enabled === false &&
        afterMissedRun?.lastStatus === "ok" &&
        afterMissedRun?.nextRunAt === undefined &&
        afterFuture?.enabled === false &&
        afterFuture?.lastStatus === "ok" &&
        afterFuture?.nextRunAt === undefined &&
        p4Created.filter((c) => c.message === "should skip").length === 0 &&
        p4Created.filter((c) => c.message === "run missed once").length === 1 &&
        p4Created.filter((c) => c.message === "future timer fire").length === 1,
      JSON.stringify({ afterSkip, afterMissedRun, afterFuture, p4Created }),
    );

    // 8b. notifyOn: "alert-only" 静默巡检（[NO_ALERT] 零打扰归档 vs 发现异常正常通知）
    p4Callbacks.length = 0;
    p4Notifies.length = 0;
    p4Archived.length = 0;
    const p4DailyDir = join(p4Workspace, "memory", "daily");
    rmSync(p4DailyDir, { recursive: true, force: true });
    mkdirSync(p4DailyDir, { recursive: true });

    p4Store.upsert({
      id: "patrol-ci",
      name: "CI 静默巡检",
      cron: "*/30 * * * *",
      notifyOn: "alert-only",
      prompt: "检查 main 分支构建健康度",
      enabled: true,
      timeoutMs: 10_000,
      missedPolicy: "skip",
    });

    nextReplyText = "所有流水线均绿灯。[NO_ALERT]";
    const silentOutcome = await p4Scheduler.runNow("patrol-ci");
    const d = new Date();
    const p4DailyFile = join(
      p4DailyDir,
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}.md`,
    );
    const silentSaved = p4Store.get("patrol-ci");
    check(
      "notifyOn=alert-only 输出 [NO_ALERT] 时静默归档临时会话，零主会话唤醒、零 Toast、零 daily 噪音",
      silentOutcome.ok &&
        silentOutcome.status === "silent" &&
        Boolean(silentOutcome.sessionId) &&
        p4Archived.includes(silentOutcome.sessionId) &&
        p4Created.at(-1)?.message.includes(SCHEDULE_NO_ALERT_MARKER) &&
        p4Callbacks.length === 0 &&
        p4Notifies.length === 0 &&
        !existsSync(p4DailyFile) &&
        silentSaved?.lastStatus === "silent",
      JSON.stringify({ silentOutcome, silentSaved, p4Callbacks, p4Notifies }),
    );

    nextReplyText = "告警：release 分支打包失败（exit code 1）";
    const alertOutcome = await p4Scheduler.runNow("patrol-ci");
    check(
      "notifyOn=alert-only 未输出 [NO_ALERT]（存在异常）时正常唤醒主对话、写 daily 并弹系统通知",
      alertOutcome.ok &&
        alertOutcome.status === "ok" &&
        p4Callbacks.length === 1 &&
        p4Callbacks[0].includes("release 分支打包失败") &&
        p4Notifies.length === 1 &&
        existsSync(p4DailyFile) &&
        p4Store.get("patrol-ci")?.lastStatus === "ok",
      JSON.stringify({ alertOutcome, p4Callbacks, p4Notifies }),
    );

    // 8c. 尚未到点的 once 任务点击「立即运行」不销毁原定未来触发计划
    const futureRunAt = Date.now() + 600_000;
    p4Store.upsert({
      id: "once-manual-preview",
      name: "手动试跑一次性任务",
      kind: "once",
      cron: "",
      runAt: futureRunAt,
      prompt: "manual test run",
      enabled: true,
      timeoutMs: 10_000,
      missedPolicy: "run-once",
    });
    nextReplyText = "试跑成功";
    const manualOnceRes = await p4Scheduler.runNow("once-manual-preview");
    const afterManualOnce = p4Store.get("once-manual-preview");
    check(
      "对未来启用态 once 任务手动 runNow 试跑后仍保留 enabled=true 与原定 runAt",
      manualOnceRes.ok &&
        afterManualOnce?.enabled === true &&
        afterManualOnce?.nextRunAt === futureRunAt,
      JSON.stringify({ manualOnceRes, afterManualOnce }),
    );
    p4Scheduler.dispose();

    // 8d. 审阅修复回归：空文本输出不得判 ok；首拍空闲+空文本在启动宽限期内继续轮询等待真实结果
    const emptyClient = new PiWebClient({
      getBaseUrl: () => "http://127.0.0.1:30141",
      fetchImpl: async (url, init) => {
        const u = new URL(url);
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (u.pathname === "/api/agent/new") {
          return Response.json({ success: true, sessionId: "empty-sched-s1" });
        }
        if (u.pathname === "/api/agent/running") {
          return Response.json({
            runningSessionIds: [],
            awaitingInputSessionIds: [],
            completionNotificationSuppressedSessionIds: [],
            subagentsActiveSessionIds: [],
          });
        }
        if (u.pathname.startsWith("/api/agent/") && (init?.method || "GET") === "GET") {
          return Response.json({ running: false });
        }
        if (u.pathname.startsWith("/api/agent/") && body?.type === "get_last_assistant_text") {
          return Response.json({ success: true, data: { text: "   " } });
        }
        return Response.json({});
      },
    });
    const emptyStore = new AssistantScheduleStore(join(previewDir, "empty-sched"));
    emptyStore.upsert({
      id: "empty-1",
      name: "空输出任务",
      cron: "0 9 * * *",
      prompt: "test empty",
      enabled: true,
      timeoutMs: 5_000,
      missedPolicy: "skip",
    });
    const emptyScheduler = new AssistantScheduler({
      client: emptyClient,
      scheduleStore: emptyStore,
      workspaceDir: p4Workspace,
      getSettings: () => ({ ...DEFAULT_ASSISTANT_SETTINGS, enabled: true }),
      getMainSessionId: () => "main-empty",
      deliverHiddenCallback: async () => true,
      pollIntervalMs: 15,
    });
    const emptyOutcome = await emptyScheduler.runNow("empty-1");
    check(
      "定时任务返回空输出时判定 failed 而非 ok",
      !emptyOutcome.ok && emptyOutcome.status === "failed",
      JSON.stringify(emptyOutcome),
    );
    emptyScheduler.dispose();

    let gracePoll = 0;
    const graceClient = new PiWebClient({
      getBaseUrl: () => "http://127.0.0.1:30141",
      fetchImpl: async (url, init) => {
        const u = new URL(url);
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (u.pathname === "/api/agent/new") {
          return Response.json({ success: true, sessionId: "grace-sched-s1" });
        }
        if (u.pathname === "/api/agent/running") {
          gracePoll += 1;
          // 第 1 拍误报空闲，第 2 拍进入 running，第 3 拍完成
          return Response.json({
            runningSessionIds: gracePoll === 2 ? ["grace-sched-s1"] : [],
            awaitingInputSessionIds: [],
            completionNotificationSuppressedSessionIds: [],
            subagentsActiveSessionIds: [],
          });
        }
        if (u.pathname.startsWith("/api/agent/") && (init?.method || "GET") === "GET") {
          return Response.json({ running: gracePoll === 2, state: { isStreaming: gracePoll === 2 } });
        }
        if (u.pathname.startsWith("/api/agent/") && body?.type === "get_last_assistant_text") {
          return Response.json({ success: true, data: { text: gracePoll >= 3 ? "宽限后真实结果" : "" } });
        }
        return Response.json({});
      },
    });
    const graceStore = new AssistantScheduleStore(join(previewDir, "grace-sched"));
    graceStore.upsert({
      id: "grace-1",
      name: "启动宽限任务",
      cron: "0 9 * * *",
      prompt: "test grace",
      enabled: true,
      timeoutMs: 5_000,
      missedPolicy: "skip",
    });
    const graceScheduler = new AssistantScheduler({
      client: graceClient,
      scheduleStore: graceStore,
      workspaceDir: p4Workspace,
      getSettings: () => ({ ...DEFAULT_ASSISTANT_SETTINGS, enabled: true }),
      getMainSessionId: () => "main-grace",
      deliverHiddenCallback: async () => true,
      pollIntervalMs: 15,
    });
    const graceOutcome = await graceScheduler.runNow("grace-1");
    check(
      "定时任务首拍空闲+空输出在启动宽限期内等待进入 busy 并最终拿到真实结果判 ok",
      graceOutcome.ok &&
        graceOutcome.status === "ok" &&
        graceOutcome.summary === "宽限后真实结果" &&
        gracePoll >= 3,
      JSON.stringify({ graceOutcome, gracePoll }),
    );
    graceScheduler.dispose();
  } finally {
    rmSync(previewDir, { recursive: true, force: true });
  }

  scheduler.dispose();
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}

if (failed) process.exit(1);
console.log("Scheduler 回归检查通过");
