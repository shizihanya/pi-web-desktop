#!/usr/bin/env node
/**
 * PLAN-05 Phase 2 WorkerMonitor 回归检查：
 *  - createWorker + 三级目录 + 1.5s 微批回调合并（2 个并行 Worker → 1 条回调消息）；
 *  - sendToWorker 使用 { type: "prompt", streamingBehavior: "followUp" } 原子续推；
 *  - maxAutoTurns 安全阀停止自动续推并触发高优告警；
 *  - human_takeover 条目指纹识别（普通轮次与 worker_adopt 历史消息不误判，人工插话立刻让权）；
 *  - archiveWorkerGroup 批量归档 + worktree 清理（脏 worktree 409 保留）；
 *  - reconcileOnBoot 区分仍在运行 / 已完成 / interrupted（绝不盲目重跑）；
 *  - 401/429 立即熔断停轮询；
 *  - shouldSuppressSessionNotification 分级通知策略与主对话中间编排轮次抑制。
 *
 *   npm run check:worker-monitor
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiWebClient } from "../src/main/assistant/pi-web-client.ts";
import { AssistantStateStore, AssistantTaskStore } from "../src/main/assistant/stores.ts";
import { WorkerMonitor } from "../src/main/assistant/worker-monitor.ts";
import {
  ASSISTANT_CALLBACK_MARKER,
  DEFAULT_ASSISTANT_SETTINGS,
  assistantTasksGeneralDir,
  assistantTasksRootDir,
  hashPromptText,
} from "../src/main/assistant/types.ts";

let failed = 0;
function check(label, ok, detail = "") {
  console.log(`${ok ? "✓" : "✗"} ${label}${ok || !detail ? "" : ` → ${detail}`}`);
  if (!ok) failed += 1;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const tempRoot = mkdtempSync(join(tmpdir(), "pi-web-desktop-wmon-"));
try {
  let settings = { ...DEFAULT_ASSISTANT_SETTINGS, enabled: true, maxAutoTurns: 2, workerNotifyMode: "alerts-only" };
  let runningIds = [];
  let awaitingIds = [];
  let subagentIds = [];
  let seq = 0;
  let forceAuthStatus = 0;

  const sentPrompts = [];
  const uiStateCalls = [];
  const deletedWorktrees = [];
  const details = new Map();
  const lastTexts = new Map();
  const alerts = [];

  const client = new PiWebClient({
    getBaseUrl: () => "http://127.0.0.1:30141",
    fetchImpl: async (url, init) => {
      if (forceAuthStatus) {
        return Response.json({ error: "auth failed" }, { status: forceAuthStatus });
      }
      const u = new URL(url);
      const method = (init?.method || "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : null;

      if (method === "POST" && u.pathname === "/api/cwd/validate") {
        return Response.json({ success: true, cwd: body.cwd, projectRoot: body.cwd, projectKey: body.cwd });
      }
      if (method === "POST" && u.pathname === "/api/worktrees") {
        return Response.json({ worktreePath: join(body.cwd, ".wt", body.branch), branch: body.branch });
      }
      if (method === "DELETE" && u.pathname === "/api/worktrees") {
        deletedWorktrees.push(body);
        if (String(body.path).includes("dirty")) {
          return Response.json({ error: "dirty working tree", dirty: true }, { status: 409 });
        }
        return Response.json({ success: true });
      }
      if (method === "POST" && u.pathname === "/api/agent/new") {
        seq += 1;
        const sid = `w-${seq}`;
        details.set(sid, {
          sessionId: sid,
          leafId: `leaf-${sid}-1`,
          info: { cwd: body.cwd, projectRoot: body.cwd },
          context: { messages: [{ id: `leaf-${sid}-1`, role: "user", content: body.message }] },
        });
        return Response.json({ success: true, sessionId: sid });
      }
      if (method === "GET" && u.pathname === "/api/agent/running") {
        return Response.json({
          runningSessionIds: runningIds,
          awaitingInputSessionIds: awaitingIds,
          completionNotificationSuppressedSessionIds: [],
          subagentsActiveSessionIds: subagentIds,
        });
      }
      if (method === "GET" && u.pathname.startsWith("/api/agent/")) {
        const sid = decodeURIComponent(u.pathname.slice("/api/agent/".length));
        const busy = runningIds.includes(sid) || subagentIds.includes(sid);
        return Response.json({
          running: true,
          state: { isStreaming: busy, isPromptRunning: false, isBashRunning: false, isCompacting: false },
        });
      }
      if (method === "POST" && u.pathname.startsWith("/api/agent/")) {
        const sid = decodeURIComponent(u.pathname.slice("/api/agent/".length));
        if (body?.type === "get_last_assistant_text") {
          return Response.json({ success: true, data: { text: lastTexts.get(sid) ?? "done text" } });
        }
        if (body?.type === "prompt") {
          sentPrompts.push({ sid, ...body });
          return Response.json({ success: true });
        }
        return Response.json({ success: true });
      }
      if (method === "GET" && u.pathname.startsWith("/api/sessions/")) {
        const sid = decodeURIComponent(u.pathname.slice("/api/sessions/".length));
        const d = details.get(sid);
        if (!d) return Response.json({ error: "not found" }, { status: 404 });
        return Response.json(d);
      }
      if (method === "PATCH" && u.pathname.startsWith("/api/sessions/")) {
        return Response.json({ ok: true });
      }
      if (method === "POST" && u.pathname === "/api/sessions/ui-state") {
        uiStateCalls.push(body);
        return Response.json({ state: {} });
      }
      return Response.json({});
    },
  });

  const stateStore = new AssistantStateStore(tempRoot);
  const taskStore = new AssistantTaskStore(tempRoot);
  const monitor = new WorkerMonitor({
    client,
    taskStore,
    stateStore,
    dataDir: tempRoot,
    getSettings: () => settings,
    getMainSessionId: () => "main-session",
    onNotifyHighPriority: (ev) => alerts.push(ev),
    pollIntervalMs: 10_000, // 手动调用 pollOnce() 确保确定性
    microBatchMs: 30,
  });

  /* ------------------------- 1. 微批回调合并 ------------------------- */
  const c1 = await monitor.createWorker({ title: "子任务A", goal: "g1", prompt: "执行A", groupKind: "general" });
  const c2 = await monitor.createWorker({ title: "子任务B", goal: "g2", prompt: "执行B", groupKind: "task-group", groupSlug: "batch-demo" });
  check("createWorker 成功创建两个并行 Worker", c1.ok && c2.ok && c1.task && c2.task);

  runningIds = [c1.task.sessionId, c2.task.sessionId];
  await monitor.pollOnce();
  lastTexts.set(c1.task.sessionId, "A 完成");
  lastTexts.set(c2.task.sessionId, "B 完成");
  runningIds = [];
  await monitor.pollOnce();
  await wait(80);

  const cbPrompts = sentPrompts.filter((p) => p.sid === "main-session");
  check(
    "2 个并行 Worker 完成经微批合并为 1 条 followUp 回调消息",
    cbPrompts.length === 1 &&
      cbPrompts[0].streamingBehavior === "followUp" &&
      cbPrompts[0].message.startsWith(ASSISTANT_CALLBACK_MARKER) &&
      cbPrompts[0].message.includes("子任务A") &&
      cbPrompts[0].message.includes("子任务B") &&
      cbPrompts[0].message.includes(`http://127.0.0.1:30141/?session=${c1.task.sessionId}`),
    JSON.stringify(cbPrompts),
  );
  check(
    "alerts-only 模式下普通中间轮次不弹高优告警",
    alerts.length === 0,
    JSON.stringify(alerts),
  );

  /* ------------------------- 2. 原子续推 + 主对话中间编排轮次抑制 + maxAutoTurns ------------------------- */
  const s1 = await monitor.sendToWorker({ taskId: c1.task.id, message: "继续步骤2" });
  const workerPrompt = sentPrompts.find((p) => p.sid === c1.task.sessionId);
  check(
    "sendToWorker 使用 type=prompt + streamingBehavior=followUp 且递增 autoTurns",
    s1.ok && s1.task?.autoTurns === 1 && workerPrompt?.type === "prompt" && workerPrompt?.streamingBehavior === "followUp",
  );
  check(
    "回调唤醒后继续派发/续推且仍有活跃 Worker → 抑制主对话中间轮次通知",
    monitor.shouldSuppressSessionNotification("main-session") === true &&
      monitor.shouldSuppressSessionNotification("main-session") === false,
  );

  const s2 = await monitor.sendToWorker({ taskId: c1.task.id, message: "继续步骤3" });
  const s3 = await monitor.sendToWorker({ taskId: c1.task.id, message: "超过上限" });
  check(
    "达到 maxAutoTurns(2) 后拦截续推并触发高优告警",
    s2.ok && s2.task?.autoTurns === 2 && !s3.ok && s3.maxTurnsReached === true && alerts.some((a) => a.reason === "max_turns_reached"),
    JSON.stringify({ s2: s2.ok, s3, alerts }),
  );

  /* ------------------------- 3. worker_adopt 与 human_takeover ------------------------- */
  details.set("manual-1", {
    sessionId: "manual-1",
    leafId: "m-leaf-2",
    info: { cwd: "D:\\repo\\demo", projectRoot: "D:\\repo\\demo", name: "手动重构登录" },
    context: {
      messages: [
        { id: "m-leaf-1", role: "user", content: "历史用户消息1" },
        { id: "m-leaf-2", role: "assistant", content: "历史回复" },
      ],
    },
  });
  const adopted = await monitor.adoptWorker({ sessionId: "manual-1", goal: "跑通单测" });
  check("worker_adopt 成功收编手动会话", adopted.ok && adopted.task?.adoptedFromManual === true && adopted.task?.groupKind === "repo");

  // 验证收编 general / task-group 目录下的会话时动态推断 groupKind
  details.set("manual-gen", {
    sessionId: "manual-gen",
    leafId: "mg-1",
    info: { cwd: assistantTasksGeneralDir(tempRoot), projectRoot: assistantTasksGeneralDir(tempRoot), name: "通用手动对话" },
    context: { messages: [] },
  });
  details.set("manual-grp", {
    sessionId: "manual-grp",
    leafId: "mgr-1",
    info: { cwd: join(assistantTasksRootDir(tempRoot), "20261227-pay"), projectRoot: join(assistantTasksRootDir(tempRoot), "20261227-pay"), name: "分组手动对话" },
    context: { messages: [] },
  });
  const adoptedGen = await monitor.adoptWorker({ sessionId: "manual-gen", goal: "g" });
  const adoptedGrp = await monitor.adoptWorker({ sessionId: "manual-grp", goal: "g" });
  check(
    "worker_adopt 根据会话 cwd 动态推断 general / task-group / repo",
    adoptedGen.task?.groupKind === "general" && adoptedGrp.task?.groupKind === "task-group",
    JSON.stringify({ gen: adoptedGen.task?.groupKind, grp: adoptedGrp.task?.groupKind }),
  );

  // 模拟助手发送带 #session: 引用的续推消息，且上游展开为 <session-reference> 写盘 → 不误判 human_takeover
  const refSend = await monitor.sendToWorker({
    taskId: adoptedGen.task.id,
    message: "请参考 [历史上下文](#session:manual-1) 汇总结论",
  });
  details.set("manual-gen", {
    ...details.get("manual-gen"),
    leafId: "mg-2",
    context: {
      messages: [
        {
          id: "mg-2",
          role: "user",
          content:
            '请参考 \n\n<session-reference id="manual-1" title="历史上下文" messages="2">\nUser: 历史用户消息1\n\nAssistant: 历史回复\n</session-reference>\n\n 汇总结论',
        },
      ],
    },
  });
  const refFalsePositive = await monitor.detectHumanTakeover(taskStore.get(adoptedGen.task.id));
  check(
    "助手发送含 #session: 引用的提示词经上游展开写盘后不误判 human_takeover",
    refSend.ok && refFalsePositive === false,
    JSON.stringify({ refSend: refSend.ok, refFalsePositive }),
  );

  // 模拟压缩后 leafId 变了但内容只有历史已记录消息 → 不误判 human_takeover
  details.set("manual-1", {
    ...details.get("manual-1"),
    leafId: "m-leaf-compacted",
    context: {
      messages: [{ id: "m-leaf-compacted", role: "user", content: "历史用户消息1" }],
    },
  });
  const falsePositive = await monitor.detectHumanTakeover(adopted.task);
  check("压缩后历史用户消息不误判 human_takeover", falsePositive === false);

  // 模拟用户新插话
  details.set("manual-1", {
    ...details.get("manual-1"),
    leafId: "m-leaf-3",
    context: {
      messages: [
        { id: "m-leaf-compacted", role: "user", content: "历史用户消息1" },
        { id: "m-leaf-3", role: "user", content: "等下，我自己来改这一段" },
      ],
    },
  });
  const blockedSend = await monitor.sendToWorker({ taskId: adopted.task.id, message: "助手续推" });
  check(
    "检测到人工新输入后切换 human_takeover 并停止自动续推",
    !blockedSend.ok && blockedSend.takeover === true && taskStore.get(adopted.task.id)?.status === "human_takeover",
    JSON.stringify(blockedSend),
  );

  // 通知分级策略：human_takeover 在 alerts-only 下放行，在 silent 下静音
  check(
    "alerts-only 放行 human_takeover，silent 抑制全部 Worker 通知",
    monitor.shouldSuppressSessionNotification("manual-1") === false &&
      (() => {
        settings = { ...settings, workerNotifyMode: "silent" };
        const res = monitor.shouldSuppressSessionNotification("manual-1");
        settings = { ...settings, workerNotifyMode: "alerts-only" };
        return res === true;
      })(),
  );

  /* ------------------------- 4. archiveWorkerGroup 与脏 worktree 保护 ------------------------- */
  const wtClean = await monitor.createWorker({
    title: "干净WT",
    goal: "g",
    prompt: "p",
    groupKind: "repo",
    repoPath: "D:\\repo\\wt",
    worktreeBranch: "clean-branch",
  });
  const wtDirty = await monitor.createWorker({
    title: "脏WT",
    goal: "g",
    prompt: "p",
    groupKind: "repo",
    repoPath: "D:\\repo\\wt",
    worktreeBranch: "dirty-branch",
  });
  const archRes = await monitor.archiveWorkerGroup({
    taskIds: [wtClean.task.id, wtDirty.task.id],
    cleanupWorktrees: true,
  });
  check(
    "archiveWorkerGroup 批量归档、清理干净 worktree 并保留 409 脏 worktree",
    archRes.ok &&
      archRes.archivedSessionIds.length === 2 &&
      archRes.cleanedWorktrees.length === 1 &&
      archRes.dirtyWorktrees.length === 1 &&
      uiStateCalls.some((c) => c.action === "set" && c.archived === true && c.ids.length === 2),
    JSON.stringify({ archRes, uiStateCalls, deletedWorktrees }),
  );

  /* ------------------------- 5. Boot Reconcile ------------------------- */
  sentPrompts.length = 0;
  taskStore.save([
    {
      id: "boot-run", title: "外部仍在跑", goal: "g", sessionId: "b-run", cwd: tempRoot,
      groupKind: "general", groupRoot: tempRoot, status: "running", autoTurns: 0, maxAutoTurns: 5,
      lastKnownLeafId: null, assistantPromptHashes: [], adoptedFromManual: false, createdAt: 1, updatedAt: 1,
    },
    {
      id: "boot-done", title: "已跑完", goal: "g", sessionId: "b-done", cwd: tempRoot,
      groupKind: "general", groupRoot: tempRoot, status: "running", autoTurns: 0, maxAutoTurns: 5,
      lastKnownLeafId: null, assistantPromptHashes: [], adoptedFromManual: false, createdAt: 1, updatedAt: 1,
    },
    {
      id: "boot-cut", title: "被中断", goal: "g", sessionId: "b-cut", cwd: tempRoot,
      groupKind: "general", groupRoot: tempRoot, status: "running", autoTurns: 0, maxAutoTurns: 5,
      lastKnownLeafId: null, assistantPromptHashes: [], adoptedFromManual: false, createdAt: 1, updatedAt: 1,
    },
  ]);
  runningIds = ["b-run"];
  details.set("b-done", {
    sessionId: "b-done", leafId: "bd-2", info: {},
    context: { messages: [{ id: "bd-1", role: "user", content: "hi" }, { id: "bd-2", role: "assistant", content: "已全部完成" }] },
  });
  lastTexts.set("b-done", "已全部完成");
  details.set("b-cut", {
    sessionId: "b-cut", leafId: "bc-1", info: {},
    context: { messages: [{ id: "bc-1", role: "user", content: "跑命令" }] },
  });
  lastTexts.set("b-cut", "");

  const boot = await monitor.reconcileOnBoot();
  check(
    "reconcileOnBoot 正确区分 running / review_pending / interrupted 且不自动重跑",
    boot.stillRunning.includes("boot-run") &&
      boot.completed.includes("boot-done") &&
      boot.interrupted.includes("boot-cut") &&
      taskStore.get("boot-cut")?.status === "interrupted" &&
      sentPrompts.filter((p) => p.sid === "b-cut").length === 0 &&
      sentPrompts.some(
        (p) =>
          p.sid === "main-session" &&
          p.message.includes("中断未完成") &&
          p.message.includes("http://127.0.0.1:30141/?session=b-cut"),
      ),
    JSON.stringify({ boot, sentPrompts }),
  );

  /* ------------------------- 6. 401/429 立即熔断停轮询 ------------------------- */
  forceAuthStatus = 429;
  monitor.start();
  await monitor.pollOnce();
  check(
    "429 鉴权失败后立即熔断并停止后台轮询",
    client.isAuthCircuitOpen() && !monitor.isPolling(),
  );

  /* ------------------------- 7. 无气泡回调 deliverHiddenCallback 与 markTaskReviewed 去重 ------------------------- */
  {
    const hiddenMsgs = [];
    const fallbackPrompts = [];
    let allowHidden = true;
    const hClient = new PiWebClient({
      getBaseUrl: () => "http://127.0.0.1:30141",
      fetchImpl: async (url, init) => {
        const u = new URL(url);
        const method = (init?.method || "GET").toUpperCase();
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (method === "GET" && u.pathname === "/api/agent/running") {
          return Response.json({
            runningSessionIds: [],
            awaitingInputSessionIds: [],
            completionNotificationSuppressedSessionIds: [],
            subagentsActiveSessionIds: [],
          });
        }
        if (method === "GET" && u.pathname.startsWith("/api/sessions/")) {
          return Response.json({ sessionId: "hw-1", leafId: "l1", info: {}, context: { messages: [] } });
        }
        if (method === "GET" && u.pathname.startsWith("/api/agent/")) {
        const sid = decodeURIComponent(u.pathname.slice("/api/agent/".length));
        const busy = runningIds.includes(sid) || subagentIds.includes(sid);
        return Response.json({
          running: true,
          state: { isStreaming: busy, isPromptRunning: false, isBashRunning: false, isCompacting: false },
        });
      }
      if (method === "POST" && u.pathname.startsWith("/api/agent/")) {
          if (body?.type === "get_last_assistant_text") {
            return Response.json({ success: true, data: { text: "完成" } });
          }
          if (body?.type === "prompt") {
            fallbackPrompts.push(body.message);
            return Response.json({ success: true });
          }
        }
        return Response.json({});
      },
    });
    const hStore = new AssistantTaskStore(join(tempRoot, "hidden"));
    const hMon = new WorkerMonitor({
      client: hClient,
      taskStore: hStore,
      dataDir: tempRoot,
      getSettings: () => settings,
      getMainSessionId: () => "main-h",
      deliverHiddenCallback: async (_sid, msg) => {
        if (!allowHidden) return false;
        hiddenMsgs.push(msg);
        return true;
      },
      pollIntervalMs: 10_000,
      microBatchMs: 500,
    });
    hStore.save([
      {
        id: "ht-1", title: "隐藏回调任务1", goal: "g", sessionId: "hw-1", cwd: tempRoot,
        groupKind: "general", groupRoot: tempRoot, status: "running", autoTurns: 0, maxAutoTurns: 5,
        lastKnownLeafId: "l1", assistantPromptHashes: [], adoptedFromManual: false, createdAt: 1, updatedAt: 1,
      },
    ]);
    await hMon.pollOnce();
    const flushedHidden = await hMon.flushPendingCallbacks();
    check(
      "deliverHiddenCallback 成功时走无气泡通道且不调用 promptSession",
      flushedHidden && hiddenMsgs.length === 1 && fallbackPrompts.length === 0,
    );

    // markTaskReviewed 取消尚未 flush 的重复回调
    hStore.update("ht-1", { status: "running" });
    await hMon.pollOnce();
    hMon.markTaskReviewed("ht-1");
    const flushedAfterReview = await hMon.flushPendingCallbacks();
    check("markTaskReviewed 后不再投递重复回调", !flushedAfterReview && hiddenMsgs.length === 1);

    // deliverHiddenCallback 返回 false 时回退 promptSession
    allowHidden = false;
    hStore.update("ht-1", { status: "running" });
    await hMon.pollOnce();
    await hMon.flushPendingCallbacks();
    check("deliverHiddenCallback 不可用时安全回退 promptSession", fallbackPrompts.length === 1);
    hMon.dispose();
  }

  /* ------------------------- 8. 过期共享快照防误判、忙态二次确认与不抢弹上限告警 ------------------------- */
  {
    const nowTs = Date.now();
    let freshCalls = 0;
    let liveBusy = true;
    const guardCallbacks = [];
    const guardAlerts = [];
    const gClient = new PiWebClient({
      getBaseUrl: () => "http://127.0.0.1:30141",
      fetchImpl: async (url, init) => {
        const u = new URL(url);
        const method = (init?.method || "GET").toUpperCase();
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (method === "GET" && u.pathname === "/api/agent/running") {
          freshCalls += 1;
          return Response.json({
            runningSessionIds: [],
            awaitingInputSessionIds: [],
            completionNotificationSuppressedSessionIds: [],
            subagentsActiveSessionIds: [],
          });
        }
        if (method === "GET" && u.pathname.startsWith("/api/agent/")) {
          return Response.json({
            running: true,
            state: { isStreaming: liveBusy, isPromptRunning: false, isBashRunning: false, isCompacting: false },
          });
        }
        if (method === "GET" && u.pathname.startsWith("/api/sessions/")) {
          return Response.json({ sessionId: "gw-1", leafId: "gl-1", info: {}, context: { messages: [] } });
        }
        if (method === "POST" && u.pathname.startsWith("/api/agent/")) {
          if (body?.type === "get_last_assistant_text") {
            return Response.json({ success: true, data: { text: "最终答案" } });
          }
          return Response.json({ success: true });
        }
        return Response.json({});
      },
    });
    const gStore = new AssistantTaskStore(join(tempRoot, "guard"));
    const gMon = new WorkerMonitor({
      client: gClient,
      taskStore: gStore,
      dataDir: tempRoot,
      getSettings: () => ({ ...settings, maxAutoTurns: 1, workerNotifyMode: "alerts-only" }),
      getMainSessionId: () => "main-g",
      getSharedRunningSnapshot: () => ({
        runningSessionIds: [],
        awaitingInputSessionIds: [],
        subagentsActiveSessionIds: [],
        at: nowTs - 200, // 比任务创建时间早 200ms 的旧快照
        ready: true,
        ok: true,
      }),
      deliverHiddenCallback: async (_sid, msg) => {
        guardCallbacks.push(msg);
        return true;
      },
      onNotifyHighPriority: (ev) => guardAlerts.push(ev),
      pollIntervalMs: 10_000,
      microBatchMs: 500,
    });
    gStore.save([
      {
        id: "gt-1", title: "启动防误判任务", goal: "g", sessionId: "gw-1", cwd: tempRoot,
        groupKind: "general", groupRoot: tempRoot, status: "running", autoTurns: 1, maxAutoTurns: 1,
        lastKnownLeafId: "gl-1", assistantPromptHashes: [], adoptedFromManual: false,
        createdAt: nowTs, updatedAt: nowTs,
      },
    ]);
    await gMon.pollOnce();
    check(
      "过期 sharedRunningSnapshot 被跳过且 getAgent 仍忙时不误判空闲",
      freshCalls === 1 &&
        gStore.get("gt-1")?.status === "running" &&
        gMon.pendingCallbackCount() === 0,
      JSON.stringify({ freshCalls, status: gStore.get("gt-1")?.status }),
    );

    // 真实完成（autoTurns === maxAutoTurns）：回调主对话，但不抢先弹 max_turns_reached Toast
    liveBusy = false;
    await gMon.pollOnce();
    await gMon.flushPendingCallbacks();
    check(
      "干净回合完成（autoTurns === maxAutoTurns）时不抢弹 max_turns_reached 通知",
      gStore.get("gt-1")?.status === "review_pending" &&
        guardCallbacks.length === 1 &&
        guardAlerts.length === 0,
      JSON.stringify({ status: gStore.get("gt-1")?.status, cb: guardCallbacks.length, alerts: guardAlerts }),
    );
    // 只有真正尝试继续超出上限时才弹高优告警
    const blockedLimit = await gMon.sendToWorker({ taskId: "gt-1", message: "还要继续" });
    check(
      "超过 maxAutoTurns 尝试续推时才触发 max_turns_reached 高优告警",
      !blockedLimit.ok &&
        blockedLimit.maxTurnsReached === true &&
        guardAlerts.some((a) => a.reason === "max_turns_reached"),
    );
    gMon.dispose();
  }

  /* ------------------------- 9. Phase 4A 一次性 ephemeral Worker 自动归档与 worker_complete ------------------------- */
  {
    client.resetAuthCircuit();
    forceAuthStatus = 0;
    uiStateCalls.length = 0;
    sentPrompts.length = 0;

    const eph = await monitor.createWorker({
      title: "快速调研日志库",
      goal: "对比选型",
      prompt: "调研 pino 与 winston",
      groupKind: "general",
      ephemeral: true,
    });
    runningIds = [eph.task.sessionId];
    await monitor.pollOnce();
    lastTexts.set(eph.task.sessionId, "推荐 pino，开销更低");
    runningIds = [];
    await monitor.pollOnce();
    await monitor.flushPendingCallbacks();

    const ephSaved = taskStore.get(eph.task.id);
    check(
      "ephemeral Worker 首轮正常结束后自动归档会话、标记 completed 并回调主对话",
      eph.ok &&
        ephSaved?.ephemeral === true &&
        ephSaved?.status === "completed" &&
        ephSaved?.lastSummary === "推荐 pino，开销更低" &&
        uiStateCalls.some((c) => c.action === "set" && c.archived === true && c.ids.includes(eph.task.sessionId)) &&
        sentPrompts.some(
          (p) => p.sid === "main-session" && p.message.includes("一次性任务（ephemeral）已完成并自动归档会话"),
        ),
      JSON.stringify({ ephSaved, uiStateCalls, sentPrompts }),
    );

    const normalTask = await monitor.createWorker({
      title: "多轮排查任务",
      goal: "定位泄漏",
      prompt: "先看堆栈",
      groupKind: "general",
    });
    // 任务仍处于 running 时调用 completeWorker：自动发送 abortSession 并归档，后续 pollOnce 不回写覆盖终态
    const completedRes = await monitor.completeWorker({
      taskId: normalTask.task.id,
      archive: true,
      summary: "已定位并验证无泄漏",
    });
    runningIds = [];
    await monitor.pollOnce();
    check(
      "completeWorker 对运行中任务自动 abortSession、标记 completed 并归档，且后续 pollOnce 不覆盖终态",
      completedRes.ok &&
        completedRes.aborted === true &&
        completedRes.archived === true &&
        taskStore.get(normalTask.task.id)?.status === "completed" &&
        taskStore.get(normalTask.task.id)?.lastSummary === "已定位并验证无泄漏" &&
        uiStateCalls.some((c) => c.archived === true && c.ids.includes(normalTask.task.sessionId)),
      JSON.stringify(completedRes),
    );
  }

  /* ------------------------- 10. 审阅修复回归：回调重排/失败重试/异常回退与 pollOnce TOCTOU ------------------------- */
  {
    // 10a. flushing 期间入队的新事件在首轮 finally 后继续调度送出；deliverHiddenCallback 抛错回退 promptSession；503 自动 requeue 重试
    const deliveredPrompts = [];
    let hiddenCalls = 0;
    let promptAttempts = 0;
    let releaseFirstFlush;
    const firstFlushStarted = new Promise((resolve) => {
      releaseFirstFlush = resolve;
    });
    let allowFirstFinish;
    const firstFlushGate = new Promise((resolve) => {
      allowFirstFinish = resolve;
    });

    const retryClient = new PiWebClient({
      getBaseUrl: () => "http://127.0.0.1:30141",
      fetchImpl: async (url, init) => {
        const u = new URL(url);
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (u.pathname === "/api/agent/main-retry" && body?.type === "prompt") {
          promptAttempts += 1;
          if (promptAttempts === 1) {
            return Response.json({ error: "temporary unavailable" }, { status: 503 });
          }
          deliveredPrompts.push(body.message);
          return Response.json({ success: true });
        }
        return Response.json({});
      },
    });
    const retryStore = new AssistantTaskStore(join(tempRoot, "retry-store"));
    const retryMon = new WorkerMonitor({
      client: retryClient,
      taskStore: retryStore,
      dataDir: tempRoot,
      getSettings: () => ({ ...settings, workerNotifyMode: "alerts-only" }),
      getMainSessionId: () => "main-retry",
      deliverHiddenCallback: async (_sid, msg) => {
        hiddenCalls += 1;
        if (hiddenCalls === 1) {
          releaseFirstFlush();
          await firstFlushGate;
          throw new Error("sse push boom");
        }
        deliveredPrompts.push(msg);
        return true;
      },
      microBatchMs: 20,
      pollIntervalMs: 10_000,
    });
    retryMon.enqueueCallback({
      taskId: "cb-1",
      title: "首条回调",
      sessionId: "s-cb-1",
      kind: "turn_completed",
      autoTurns: 0,
      maxAutoTurns: 5,
    });
    const flushPromise = retryMon.flushPendingCallbacks();
    await firstFlushStarted;
    // 首轮 flushing 进行中入队第二条回调，并等待其 batchTimer 提前触发撞上 flushing=true
    retryMon.enqueueCallback({
      taskId: "cb-2",
      title: "并发入队回调",
      sessionId: "s-cb-2",
      kind: "turn_completed",
      autoTurns: 0,
      maxAutoTurns: 5,
    });
    await new Promise((r) => setTimeout(r, 40));
    allowFirstFinish();
    const firstResult = await flushPromise;
    await new Promise((r) => setTimeout(r, 150));
    check(
      "deliverHiddenCallback 抛错回退 promptSession，503 自动 requeue 重试且 flushing 期间新入队回调不滞留",
      firstResult === false &&
        hiddenCalls === 2 &&
        promptAttempts === 1 &&
        deliveredPrompts.length === 1 &&
        deliveredPrompts[0].includes("首条回调") &&
        deliveredPrompts[0].includes("并发入队回调") &&
        retryMon.pendingCallbackCount() === 0,
      JSON.stringify({ firstResult, hiddenCalls, promptAttempts, deliveredPrompts, pending: retryMon.pendingCallbackCount() }),
    );
    retryMon.dispose();

    // 10b. pollOnce 中途被 sendToWorker 推进新一轮（updatedAt / autoTurns 变更）时不覆盖为 review_pending
    let textRequested;
    const textGate = new Promise((resolve) => {
      textRequested = resolve;
    });
    let releaseText;
    const textResponseGate = new Promise((resolve) => {
      releaseText = resolve;
    });
    const toctouStore = new AssistantTaskStore(join(tempRoot, "toctou-store"));
    const baseTs = Date.now() - 500;
    toctouStore.save([
      {
        id: "toctou-1",
        title: "并发续推测试",
        goal: "g",
        sessionId: "s-toctou-1",
        cwd: tempRoot,
        groupKind: "general",
        groupRoot: tempRoot,
        status: "running",
        autoTurns: 0,
        maxAutoTurns: 5,
        lastKnownLeafId: "leaf-1",
        assistantPromptHashes: [],
        adoptedFromManual: false,
        createdAt: baseTs,
        updatedAt: baseTs,
      },
    ]);
    const toctouClient = new PiWebClient({
      getBaseUrl: () => "http://127.0.0.1:30141",
      fetchImpl: async (url, init) => {
        const u = new URL(url);
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (u.pathname === "/api/agent/running") {
          return Response.json({
            runningSessionIds: [],
            awaitingInputSessionIds: [],
            completionNotificationSuppressedSessionIds: [],
            subagentsActiveSessionIds: [],
          });
        }
        if (u.pathname === "/api/agent/s-toctou-1" && (init?.method || "GET") === "GET") {
          return Response.json({ running: false });
        }
        if (u.pathname === "/api/sessions/s-toctou-1") {
          return Response.json({
            sessionId: "s-toctou-1",
            leafId: "leaf-1",
            context: { messages: [] },
          });
        }
        if (u.pathname === "/api/agent/s-toctou-1" && body?.type === "get_last_assistant_text") {
          textRequested();
          await textResponseGate;
          return Response.json({ success: true, data: { text: "旧轮次输出" } });
        }
        return Response.json({});
      },
    });
    const toctouMon = new WorkerMonitor({
      client: toctouClient,
      taskStore: toctouStore,
      dataDir: tempRoot,
      getSettings: () => ({ ...settings, workerNotifyMode: "alerts-only" }),
      getMainSessionId: () => "main-toctou",
      pollIntervalMs: 10_000,
      microBatchMs: 500,
    });
    const pollPromise = toctouMon.pollOnce();
    await textGate;
    // 模拟并发 sendToWorker 更新同一任务为新一轮 running
    toctouStore.update("toctou-1", {
      status: "running",
      autoTurns: 1,
      updatedAt: baseTs + 1_000,
    });
    releaseText();
    await pollPromise;
    const afterToctou = toctouStore.get("toctou-1");
    check(
      "pollOnce 中途发生并发 sendToWorker（autoTurns/updatedAt 变化）时不覆盖为 review_pending",
      afterToctou?.status === "running" &&
        afterToctou?.autoTurns === 1 &&
        toctouMon.pendingCallbackCount() === 0,
      JSON.stringify({ afterToctou, pending: toctouMon.pendingCallbackCount() }),
    );
    toctouMon.dispose();

    // 10c. ephemeral 分支归档 await 期间发生并发 sendToWorker 时不覆盖为 completed 终态
    let archiveStarted;
    const archiveGate = new Promise((resolve) => {
      archiveStarted = resolve;
    });
    let releaseArchive;
    const archiveHold = new Promise((resolve) => {
      releaseArchive = resolve;
    });
    const ephToctouStore = new AssistantTaskStore(join(tempRoot, "eph-toctou-store"));
    const ephTs = Date.now() - 500;
    ephToctouStore.save([
      {
        id: "eph-toctou-1",
        title: "一次性并发测试",
        goal: "g",
        sessionId: "s-eph-toctou",
        cwd: tempRoot,
        groupKind: "general",
        groupRoot: tempRoot,
        status: "running",
        autoTurns: 0,
        maxAutoTurns: 5,
        ephemeral: true,
        lastKnownLeafId: "leaf-1",
        assistantPromptHashes: [],
        adoptedFromManual: false,
        createdAt: ephTs,
        updatedAt: ephTs,
      },
    ]);
    const ephToctouClient = new PiWebClient({
      getBaseUrl: () => "http://127.0.0.1:30141",
      fetchImpl: async (url, init) => {
        const u = new URL(url);
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (u.pathname === "/api/agent/running") {
          return Response.json({
            runningSessionIds: [],
            awaitingInputSessionIds: [],
            completionNotificationSuppressedSessionIds: [],
            subagentsActiveSessionIds: [],
          });
        }
        if (u.pathname === "/api/agent/s-eph-toctou" && (init?.method || "GET") === "GET") {
          return Response.json({ running: false });
        }
        if (u.pathname === "/api/sessions/s-eph-toctou") {
          return Response.json({ sessionId: "s-eph-toctou", leafId: "leaf-1", context: { messages: [] } });
        }
        if (u.pathname === "/api/agent/s-eph-toctou" && body?.type === "get_last_assistant_text") {
          return Response.json({ success: true, data: { text: "old eph output" } });
        }
        if (u.pathname === "/api/sessions/ui-state") {
          archiveStarted();
          await archiveHold;
          return Response.json({ state: {} });
        }
        return Response.json({});
      },
    });
    const ephToctouMon = new WorkerMonitor({
      client: ephToctouClient,
      taskStore: ephToctouStore,
      dataDir: tempRoot,
      getSettings: () => ({ ...settings, workerNotifyMode: "alerts-only" }),
      getMainSessionId: () => "main-eph-toctou",
      pollIntervalMs: 10_000,
      microBatchMs: 500,
    });
    const ephPollPromise = ephToctouMon.pollOnce();
    await archiveGate;
    ephToctouStore.update("eph-toctou-1", { status: "running", autoTurns: 1 });
    releaseArchive();
    await ephPollPromise;
    const afterEphToctou = ephToctouStore.get("eph-toctou-1");
    check(
      "ephemeral 分支在归档请求期间发生并发续推时不覆盖为 completed 终态",
      afterEphToctou?.status === "running" &&
        afterEphToctou?.autoTurns === 1 &&
        ephToctouMon.pendingCallbackCount() === 0,
      JSON.stringify({ afterEphToctou, pending: ephToctouMon.pendingCallbackCount() }),
    );
    ephToctouMon.dispose();

    // 10d. detectHumanTakeover 在 leafId 变化且均为已知助手消息时 self-refresh 后，pollOnce 仍能正常收敛为 review_pending
    const selfRefreshStore = new AssistantTaskStore(join(tempRoot, "self-refresh-store"));
    const srTs = Date.now() - 500;
    const knownPrompt = "请继续检查测试覆盖";
    selfRefreshStore.save([
      {
        id: "sr-1",
        title: "leafId 自刷新测试",
        goal: "g",
        sessionId: "s-sr-1",
        cwd: tempRoot,
        groupKind: "general",
        groupRoot: tempRoot,
        status: "running",
        autoTurns: 0,
        maxAutoTurns: 5,
        lastKnownLeafId: "leaf-old",
        assistantPromptHashes: [hashPromptText(knownPrompt)],
        adoptedFromManual: false,
        createdAt: srTs,
        updatedAt: srTs,
      },
    ]);
    const srClient = new PiWebClient({
      getBaseUrl: () => "http://127.0.0.1:30141",
      fetchImpl: async (url, init) => {
        const u = new URL(url);
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (u.pathname === "/api/agent/running") {
          return Response.json({
            runningSessionIds: [],
            awaitingInputSessionIds: [],
            completionNotificationSuppressedSessionIds: [],
            subagentsActiveSessionIds: [],
          });
        }
        if (u.pathname === "/api/agent/s-sr-1" && (init?.method || "GET") === "GET") {
          return Response.json({ running: false });
        }
        if (u.pathname === "/api/sessions/s-sr-1") {
          return Response.json({
            sessionId: "s-sr-1",
            leafId: "leaf-new",
            context: {
              messages: [
                { id: "m-1", role: "user", content: knownPrompt },
                { id: "m-2", role: "assistant", content: "已完成" },
              ],
            },
          });
        }
        if (u.pathname === "/api/agent/s-sr-1" && body?.type === "get_last_assistant_text") {
          return Response.json({ success: true, data: { text: "已完成" } });
        }
        return Response.json({});
      },
    });
    const srMon = new WorkerMonitor({
      client: srClient,
      taskStore: selfRefreshStore,
      dataDir: tempRoot,
      getSettings: () => ({ ...settings, workerNotifyMode: "alerts-only" }),
      getMainSessionId: () => "main-sr",
      pollIntervalMs: 10_000,
      microBatchMs: 500,
    });
    await srMon.pollOnce();
    const afterSr = selfRefreshStore.get("sr-1");
    check(
      "detectHumanTakeover 自刷新 leafId 与 updatedAt 后 pollOnce 不误判 stale 并正常收敛 review_pending",
      afterSr?.status === "review_pending" &&
        afterSr?.lastKnownLeafId === "leaf-new" &&
        srMon.pendingCallbackCount() === 1,
      JSON.stringify({ afterSr, pending: srMon.pendingCallbackCount() }),
    );
    srMon.dispose();

    // 10e. flushing 期间调用 markTaskReviewed 且遇 503 失败时，已读任务不回队；遇 404 不重试
    let markRespStatus = 503;
    let markAttempts = 0;
    const markClient = new PiWebClient({
      getBaseUrl: () => "http://127.0.0.1:30141",
      fetchImpl: async (url, init) => {
        const u = new URL(url);
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (u.pathname === "/api/agent/main-mark" && body?.type === "prompt") {
          markAttempts += 1;
          return Response.json({ error: "err" }, { status: markRespStatus });
        }
        return Response.json({});
      },
    });
    const markStore = new AssistantTaskStore(join(tempRoot, "mark-store"));
    const markMon = new WorkerMonitor({
      client: markClient,
      taskStore: markStore,
      dataDir: tempRoot,
      getSettings: () => ({ ...settings, workerNotifyMode: "alerts-only" }),
      getMainSessionId: () => "main-mark",
      deliverHiddenCallback: async () => {
        markMon.markTaskReviewed("mark-t1");
        return false;
      },
      pollIntervalMs: 10_000,
      microBatchMs: 50,
    });
    markMon.enqueueCallback({
      taskId: "mark-t1",
      title: "已读任务",
      sessionId: "s-mark-1",
      kind: "turn_completed",
      autoTurns: 0,
      maxAutoTurns: 5,
    });
    await markMon.flushPendingCallbacks();
    const pendingAfterReviewed = markMon.pendingCallbackCount();

    markRespStatus = 404;
    markMon.enqueueCallback({
      taskId: "mark-404",
      title: "主会话已删",
      sessionId: "s-mark-404",
      kind: "turn_completed",
      autoTurns: 0,
      maxAutoTurns: 5,
    });
    await markMon.flushPendingCallbacks();
    const pendingAfter404 = markMon.pendingCallbackCount();
    check(
      "flushing 期间 markTaskReviewed 的任务遇 503 不再回队，404 主会话不重试",
      pendingAfterReviewed === 0 && pendingAfter404 === 0 && markAttempts === 2,
      JSON.stringify({ pendingAfterReviewed, pendingAfter404, markAttempts }),
    );
    markMon.dispose();

    // 10f. stop() 清空 timer 后积压在 pendingCallbacks 里的事件在下次 start() 时自动续排送出
    const backlogSent = [];
    const backlogMon = new WorkerMonitor({
      client: markClient,
      taskStore: markStore,
      dataDir: tempRoot,
      getSettings: () => ({ ...settings, workerNotifyMode: "alerts-only" }),
      getMainSessionId: () => "main-backlog",
      deliverHiddenCallback: async (_sid, msg) => {
        backlogSent.push(msg);
        return true;
      },
      pollIntervalMs: 10_000,
      microBatchMs: 25,
    });
    backlogMon.enqueueCallback({
      taskId: "bg-1",
      title: "积压回调",
      sessionId: "s-bg-1",
      kind: "turn_completed",
      autoTurns: 0,
      maxAutoTurns: 5,
    });
    backlogMon.stop();
    await new Promise((r) => setTimeout(r, 60));
    const beforeStart = backlogSent.length;
    backlogMon.start();
    await new Promise((r) => setTimeout(r, 80));
    check(
      "start() 自动续排 stop() 前积压的 pendingCallbacks",
      beforeStart === 0 && backlogSent.length === 1 && backlogSent[0].includes("积压回调"),
      JSON.stringify({ beforeStart, backlogSent }),
    );
    backlogMon.dispose();
  }

  monitor.dispose();
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}

if (failed) process.exit(1);
console.log("WorkerMonitor 回归检查通过");
