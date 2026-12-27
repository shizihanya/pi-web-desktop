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

  monitor.dispose();
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}

if (failed) process.exit(1);
console.log("WorkerMonitor 回归检查通过");
