#!/usr/bin/env node
/**
 * PLAN-06 M2 WorkerMonitor 回归检查：
 *  1. externalKey 大小写无关防重 + 并发 Promise.all 内存预占防重 + 验收后释放；
 *  2. 按需同仓并发 Git Worktree 矩阵（单任务不建 / 同仓并发 Git 自动建 + 409 重试 / 仍失败显式拒绝 /
 *     非 Git 显式传 worktreeBranch 报错 / 非 Git 并发拒派 repoBusy / ready_for_review 后接力不误建）；
 *  3. 双模式收敛：awaitCallback=false 直推收件箱 + 1 次通知；ephemeral 完成自动归档；
 *     awaitCallback=true 按 originSessionId 分桶微批回调且互不串台；404 降级直入收件箱；
 *  4. task_send 续推硬上限 MAX_TASK_SENDS=10 与 abort 中止消解告警；
 *  5. waiting_input 写入告警并置 Job needs_attention，恢复 running 自动消解；
 *  6. 2 层活跃 Job 空闲宽限期兜底（pendingApproval -> needs_attention / 漏调 task_finish -> ready_for_review 归档）；
 *  7. shouldSuppressSessionNotification 分级抑制；
 *  8. reconcileOnBoot 区分 running / waiting_input / ready_for_review / ephemeral / interrupted 与 Job 收敛；
 *  9. 401/429 鉴权熔断立即停轮询。
 *
 *   npm run check:worker-monitor
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiWebClient } from "../src/main/assistant/pi-web-client.ts";
import {
  AssistantInboxStore,
  AssistantStateStore,
  AssistantTaskStore,
} from "../src/main/assistant/stores.ts";
import { WorkerMonitor } from "../src/main/assistant/worker-monitor.ts";
import {
  DEFAULT_ASSISTANT_SETTINGS,
  MAX_TASK_SENDS,
} from "../src/main/assistant/types.ts";

let failed = 0;
function check(label, ok, detail = "") {
  console.log(`${ok ? "✓" : "✗"} ${label}${ok || !detail ? "" : ` → ${detail}`}`);
  if (!ok) failed += 1;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const tempRoot = mkdtempSync(join(tmpdir(), "pi-web-desktop-wmon-p6-"));
try {
  let settings = { ...DEFAULT_ASSISTANT_SETTINGS, enabled: true, workerNotifyMode: "alerts-only" };
  let runningIds = [];
  let awaitingIds = [];
  let subagentIds = [];
  let seq = 0;
  let forceAuthStatus = 0;
  let gitRepos = new Set([join(tempRoot, "git-repo").toLowerCase()]);
  let wtConflictRemaining = 0;
  let wtAlwaysFail = false;
  let existingSessions = [];
  let sessionsApiMode = "ok";
  const deletedSessionCalls = [];
  const deleteSessionModes = new Map();
  const deletedAgentSessions = new Set();

  const sentPrompts = [];
  const uiStateCalls = [];
  const createdWorktrees = [];
  const deletedWorktrees = [];
  const lastTexts = new Map();
  const details = new Map();
  const alerts = [];
  const hiddenDelivered = [];
  let pendingApprovalSessions = new Set();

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
        await wait(5);
        return Response.json({ success: true, cwd: body.cwd, projectRoot: body.cwd, projectKey: body.cwd });
      }
      if (method === "GET" && u.pathname === "/api/worktrees") {
        const cwd = u.searchParams.get("cwd") ?? "";
        return Response.json({ isGitRepo: gitRepos.has(cwd.toLowerCase()), worktrees: [] });
      }
      if (method === "POST" && u.pathname === "/api/worktrees") {
        createdWorktrees.push(body);
        if (wtAlwaysFail) {
          return Response.json({ error: "git worktree failed" }, { status: 500 });
        }
        if (wtConflictRemaining > 0) {
          wtConflictRemaining -= 1;
          return Response.json({ error: "branch already exists" }, { status: 409 });
        }
        return Response.json({
          worktreePath: join(body.cwd, ".wt", String(body.branch).replace(/\//g, "-")),
          branch: body.branch,
        });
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
          leafId: `leaf-${sid}`,
          info: { cwd: body.cwd, projectRoot: body.cwd },
          context: { messages: [{ id: `leaf-${sid}`, role: "user", content: body.message }] },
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
        if (deletedAgentSessions.has(sid)) {
          return Response.json({ error: "not found" }, { status: 404 });
        }
        const busy = runningIds.includes(sid) || subagentIds.includes(sid);
        return Response.json({
          running: true,
          state: { isStreaming: busy, isPromptRunning: false, isBashRunning: false, isCompacting: false },
        });
      }
      if (method === "POST" && u.pathname.startsWith("/api/agent/")) {
        const sid = decodeURIComponent(u.pathname.slice("/api/agent/".length));
        if (deletedAgentSessions.has(sid)) {
          return Response.json({ error: "not found" }, { status: 404 });
        }
        if (body?.type === "get_last_assistant_text") {
          const text = lastTexts.has(sid) ? lastTexts.get(sid) : "执行已完成";
          return Response.json({ success: true, data: { text } });
        }
        if (body?.type === "prompt") {
          if (sid === "deleted-orch") {
            return Response.json({ error: "not found" }, { status: 404 });
          }
          sentPrompts.push({ sid, ...body });
          return Response.json({ success: true });
        }
        return Response.json({ success: true });
      }
      if (method === "GET" && u.pathname === "/api/sessions") {
        if (sessionsApiMode === "error") {
          return Response.json({ error: "server error" }, { status: 500 });
        }
        if (sessionsApiMode === "bad-shape") {
          return Response.json({ sessions: "not-an-array" });
        }
        return Response.json({ sessions: existingSessions.map((id) => ({ id })) });
      }
      if (method === "DELETE" && u.pathname.startsWith("/api/sessions/")) {
        const sid = decodeURIComponent(u.pathname.slice("/api/sessions/".length));
        deletedSessionCalls.push(sid);
        const mode = deleteSessionModes.get(sid) ?? "ok";
        if (mode === "404") return Response.json({ error: "not found" }, { status: 404 });
        if (mode === "500") return Response.json({ error: "delete failed" }, { status: 500 });
        return Response.json({ ok: true });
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
  const inboxStore = new AssistantInboxStore(tempRoot);
  const monitor = new WorkerMonitor({
    client,
    taskStore,
    inboxStore,
    stateStore,
    dataDir: tempRoot,
    getSettings: () => settings,
    hasPendingApproval: (sid) => pendingApprovalSessions.has(sid),
    onNotifyHighPriority: (ev) => alerts.push(ev),
    deliverHiddenCallback: async (sid, msg) => {
      if (sid === "deleted-orch") return false;
      hiddenDelivered.push({ sid, msg });
      return true;
    },
    pollIntervalMs: 10_000,
    microBatchMs: 25,
    jobIdleGraceMs: 60,
  });

  const gitRepo = join(tempRoot, "git-repo");
  const plainDir = join(tempRoot, "plain-dir");

  /* ---- 1. externalKey 并发防重 & 验收后释放 ---- */
  const [dupA, dupB] = await Promise.all([
    monitor.dispatchTask({
      cwd: gitRepo,
      title: "修复单",
      prompt: "p",
      externalKey: "ISSUE-77",
      callerSessionId: "orch-ext",
    }),
    monitor.dispatchTask({
      cwd: gitRepo,
      title: "修复单副本",
      prompt: "p",
      externalKey: " issue-77 ",
      callerSessionId: "orch-ext",
    }),
  ]);
  check(
    "dispatchTask externalKey 并发 Promise.all 内存预占防重（大小写无关）",
    dupA.ok !== dupB.ok && (dupA.duplicate || dupB.duplicate),
    JSON.stringify({ dupA: dupA.ok, dupB: dupB.ok, dupADup: dupA.duplicate, dupBDup: dupB.duplicate }),
  );
  const firstTask = dupA.ok ? dupA.task : dupB.task;
  check("单任务首次派发到 Git 仓不建 Worktree", !firstTask.worktreePath && !firstTask.worktreeBranch && createdWorktrees.length === 0);

  /* ---- 2. 同仓并发自动 Git Worktree 矩阵 ---- */
  wtConflictRemaining = 1;
  const concGit = await monitor.dispatchTask({
    cwd: gitRepo,
    title: "并发特性开发",
    prompt: "p",
    externalKey: "FEAT-99",
    callerSessionId: "orch-wt",
  });
  check(
    "同仓并发 Git 仓自动建 worktree/<slug>-<4hex>（遇 409 冲突自动重试成功）",
    concGit.ok &&
      Boolean(concGit.task?.worktreePath) &&
      /^worktree\/feat-99-[0-9a-f]{4}$/.test(concGit.task?.worktreeBranch ?? "") &&
      createdWorktrees.length === 2,
    JSON.stringify({ concGit, createdWorktrees }),
  );

  wtAlwaysFail = true;
  const failWt = await monitor.dispatchTask({
    cwd: gitRepo,
    title: "Worktree 失败拒派",
    prompt: "p",
  });
  wtAlwaysFail = false;
  check("同仓并发自动建 Worktree 失败时显式拒绝派发", !failWt.ok && failWt.error.includes("拒绝派发"));

  const plainWithBranch = await monitor.dispatchTask({
    cwd: plainDir,
    title: "非Git指定分支",
    prompt: "p",
    worktreeBranch: "feat/bad",
  });
  check("非 Git 目录显式传 worktreeBranch 报错", !plainWithBranch.ok && plainWithBranch.error.includes("不是 Git 仓库"));

  const plain1 = await monitor.dispatchTask({ cwd: plainDir, title: "普通目录1", prompt: "p" });
  const plain2 = await monitor.dispatchTask({ cwd: plainDir, title: "普通目录2", prompt: "p" });
  check(
    "非 Git 目录并发派发显式拒绝返回 repoBusy=true",
    plain1.ok && !plain2.ok && plain2.repoBusy === true,
    JSON.stringify({ plain1: plain1.ok, plain2 }),
  );

  /* ---- 3. Fire-and-Track vs ephemeral vs 分桶回调 vs 404 降级 ---- */
  alerts.length = 0;
  hiddenDelivered.length = 0;
  uiStateCalls.length = 0;
  const ephTask = await monitor.dispatchTask({
    cwd: join(tempRoot, "eph-dir"),
    title: "轻量探查",
    prompt: "p",
    ephemeral: true,
    awaitCallback: false,
  });
  runningIds = [firstTask.sessionId, concGit.task.sessionId, plain1.task.sessionId, ephTask.task.sessionId];
  await monitor.pollOnce();

  lastTexts.set(firstTask.sessionId, "ISSUE-77 修复完成");
  lastTexts.set(ephTask.sessionId, "探查完成");
  // firstTask 与 ephTask 结束，其他保持运行
  runningIds = [concGit.task.sessionId, plain1.task.sessionId];
  await monitor.pollOnce();
  await wait(60);

  check(
    "Fire-and-Track 直推收件箱、自动归档会话并弹 1 次通知（零 SSE 回调）；ephemeral 自动归档 completed",
    taskStore.getTask(firstTask.id)?.status === "ready_for_review" &&
      uiStateCalls.some((c) => c.archived === true && c.ids.includes(firstTask.sessionId)) &&
      inboxStore.listActive().some((i) => i.taskId === firstTask.id && i.kind === "task_completed") &&
      alerts.some((a) => a.taskId === firstTask.id && a.reason === "ready_for_review") &&
      hiddenDelivered.length === 0 &&
      taskStore.getTask(ephTask.task.id)?.status === "completed" &&
      uiStateCalls.some((c) => c.archived === true && c.ids.includes(ephTask.task.sessionId)),
    JSON.stringify({
      firstStatus: taskStore.getTask(firstTask.id)?.status,
      inbox: inboxStore.listActive(),
      alerts,
      uiStateCalls,
      hiddenDelivered,
    }),
  );

  // ready_for_review 后同一 Git 仓再次派发不误建多余 Worktree（先结束 concGit）
  runningIds = [plain1.task.sessionId];
  await monitor.pollOnce();
  const wtCountBefore = createdWorktrees.length;
  const serialNext = await monitor.dispatchTask({
    cwd: gitRepo,
    title: "同仓串行接力阶段2",
    prompt: "p",
    awaitCallback: true,
    callerSessionId: "orch-serial-1",
  });
  check(
    "前序任务处于 ready_for_review 时，同仓新任务不误建多余 Worktree",
    serialNext.ok && !serialNext.task?.worktreePath && createdWorktrees.length === wtCountBefore,
  );

  // 验收释放 externalKey
  await monitor.acceptJobOrTask({ taskId: firstTask.id });
  const reusedExt = await monitor.dispatchTask({
    cwd: join(tempRoot, "other-repo"),
    title: "验收后重新使用键",
    prompt: "p",
    externalKey: "ISSUE-77",
  });
  check("验收 completed 后自动释放 externalKey 允许再次使用", reusedExt.ok && reusedExt.task?.externalKey === "ISSUE-77");

  // 按 originSessionId 分桶隔离 + 404 降级直入收件箱
  hiddenDelivered.length = 0;
  const cbA = await monitor.dispatchTask({ cwd: join(tempRoot, "r-a"), title: "分桶A", prompt: "p", awaitCallback: true, callerSessionId: "orch-A" });
  const cbB = await monitor.dispatchTask({ cwd: join(tempRoot, "r-b"), title: "分桶B", prompt: "p", awaitCallback: true, callerSessionId: "orch-B" });
  const cbGone = await monitor.dispatchTask({ cwd: join(tempRoot, "r-gone"), title: "孤儿回调", prompt: "p", awaitCallback: true, callerSessionId: "deleted-orch" });
  runningIds = [cbA.task.sessionId, cbB.task.sessionId, cbGone.task.sessionId];
  await monitor.pollOnce();
  runningIds = [];
  lastTexts.set(cbGone.task.sessionId, "孤儿执行结果摘要");
  await monitor.pollOnce();
  await wait(80);
  check(
    "awaitCallback=true 按 originSessionId 独立分桶互不串台；404 编排会话降级直入收件箱不丢结果",
    hiddenDelivered.some((d) => d.sid === "orch-A" && d.msg.includes("分桶A") && !d.msg.includes("分桶B")) &&
      hiddenDelivered.some((d) => d.sid === "orch-B" && d.msg.includes("分桶B") && !d.msg.includes("分桶A")) &&
      inboxStore.listActive().some((i) => i.taskId === cbGone.task.id && i.summary.includes("孤儿执行结果摘要")),
    JSON.stringify({ hiddenDelivered, inbox: inboxStore.listActive().map((i) => ({ taskId: i.taskId, summary: i.summary })) }),
  );

  /* ---- 4. task_send 上限与 waiting_input 自动消解 ---- */
  const sendTarget = serialNext.task;
  for (let i = 0; i < MAX_TASK_SENDS; i += 1) {
    const r = await monitor.sendToTask({ taskId: sendTarget.id, message: `msg ${i}` });
    if (!r.ok) break;
  }
  const overLimit = await monitor.sendToTask({ taskId: sendTarget.id, message: "overflow" });
  check(
    "task_send 达到 MAX_TASK_SENDS(10) 硬上限后拒绝继续发送",
    !overLimit.ok && overLimit.maxSendsReached === true && taskStore.getTask(sendTarget.id)?.sendCount === MAX_TASK_SENDS,
  );

  const plan = monitor.planJob({
    title: "阻塞测试单",
    steps: [{ id: "st1", title: "第一步", status: "pending" }],
    callerSessionId: "orch-block",
  });
  const blockTask = await monitor.dispatchTask({
    cwd: join(tempRoot, "r-blk"),
    title: "可能阻塞的任务",
    prompt: "p",
    jobId: plan.job.id,
    stepId: "st1",
    callerSessionId: "orch-block",
  });
  awaitingIds = [blockTask.task.sessionId];
  await monitor.pollOnce();
  const jobBlocked = taskStore.getJob(plan.job.id)?.status === "needs_attention";
  const alertCreated = inboxStore.listActive().some((i) => i.dedupeKey === `task:${blockTask.task.id}:alert`);

  awaitingIds = [];
  runningIds = [blockTask.task.sessionId];
  await monitor.pollOnce();
  const jobResumed = taskStore.getJob(plan.job.id)?.status === "running";
  const alertResolved =
    !inboxStore.listActive().some((i) => i.dedupeKey === `task:${blockTask.task.id}:alert`) &&
    !inboxStore.listArchived().some((i) => i.dedupeKey === `task:${blockTask.task.id}:alert`);
  check(
    "waiting_input 写告警并置 Job needs_attention，恢复 running 直接移除告警并恢复 Job",
    jobBlocked && alertCreated && jobResumed && alertResolved,
    JSON.stringify({ jobBlocked, alertCreated, jobResumed, alertResolved }),
  );

  /* ---- 5. 通知分级抑制 ---- */
  check(
    "shouldSuppressSessionNotification：绑定活跃 Job 的编排会话全程抑制，alerts-only 抑制普通运行中执行会话",
    monitor.shouldSuppressSessionNotification("orch-block") === true &&
      monitor.shouldSuppressSessionNotification(blockTask.task.sessionId) === true,
  );

  /* ---- 6. 2 层活跃 Job 空闲宽限期兜底 ---- */
  const idlePlan = monitor.planJob({
    title: "漏调 finish 兜底单",
    steps: [{ id: "p1", title: "汇总", status: "running" }],
    callerSessionId: "orch-forgot-finish",
  });
  const approvalPlan = monitor.planJob({
    title: "等待审批兜底单",
    steps: [{ id: "p1", title: "审批", status: "running" }],
    callerSessionId: "orch-wait-approval",
  });
  pendingApprovalSessions.add("orch-wait-approval");
  lastTexts.set("orch-forgot-finish", "我是总结正文（忘记调 task_finish）");
  runningIds = [];
  await monitor.pollOnce();
  await wait(80);
  await monitor.pollOnce();
  check(
    "2 层活跃 Job 宽限期兜底：待审批转 needs_attention，彻底空闲自动收敛 ready_for_review 入箱并归档",
    taskStore.getJob(approvalPlan.job.id)?.status === "needs_attention" &&
      taskStore.getJob(idlePlan.job.id)?.status === "ready_for_review" &&
      inboxStore.listActive().some((i) => i.jobId === idlePlan.job.id && i.summary.includes("我是总结正文")) &&
      uiStateCalls.some((c) => c.archived === true && c.ids.includes("orch-forgot-finish")),
    JSON.stringify({
      approvalJob: taskStore.getJob(approvalPlan.job.id)?.status,
      idleJob: taskStore.getJob(idlePlan.job.id)?.status,
    }),
  );

  /* ---- 7. 重启对账 reconcileOnBoot ---- */
  inboxStore.save([]);
  taskStore.save({
    jobs: [
      {
        id: "boot-job",
        title: "重启对账任务单",
        brief: "",
        source: "manual",
        originSessionId: "orch-boot",
        status: "running",
        steps: [],
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    tasks: [
      {
        id: "b-run", title: "仍在跑", goal: "g", sessionId: "bs-run", cwd: tempRoot, projectRoot: tempRoot,
        isGitRepo: false, awaitCallback: false, sendCount: 0, status: "running", adoptedFromManual: false, createdAt: 1, updatedAt: 1,
      },
      {
        id: "b-done", title: "已完成", goal: "g", sessionId: "bs-done", cwd: tempRoot, projectRoot: tempRoot,
        isGitRepo: false, jobId: "boot-job", awaitCallback: false, sendCount: 0, status: "running", adoptedFromManual: false, createdAt: 1, updatedAt: 1,
      },
      {
        id: "b-cut", title: "已中断", goal: "g", sessionId: "bs-cut", cwd: tempRoot, projectRoot: tempRoot,
        isGitRepo: false, awaitCallback: false, sendCount: 0, status: "running", adoptedFromManual: false, createdAt: 1, updatedAt: 1,
      },
    ],
  });
  runningIds = ["bs-run"];
  details.set("bs-done", {
    sessionId: "bs-done",
    leafId: "bd2",
    info: {},
    context: { messages: [{ id: "bd1", role: "user", content: "hi" }, { id: "bd2", role: "assistant", content: "重启前已完成" }] },
  });
  lastTexts.set("bs-done", "重启前已完成");
  details.set("bs-cut", {
    sessionId: "bs-cut",
    leafId: "bc1",
    info: {},
    context: { messages: [{ id: "bc1", role: "user", content: "跑命令" }] },
  });
  lastTexts.set("bs-cut", "");

  const boot = await monitor.reconcileOnBoot();
  check(
    "reconcileOnBoot 区分 running / ready_for_review / interrupted（不自动重跑）且不覆盖已收敛 Job",
    boot.stillRunning.includes("b-run") &&
      boot.completed.includes("b-done") &&
      boot.interrupted.includes("b-cut") &&
      taskStore.getTask("b-cut")?.status === "interrupted" &&
      taskStore.getJob("boot-job")?.status === "ready_for_review" &&
      inboxStore.listActive().some((i) => i.taskId === "b-cut" && i.kind === "task_attention"),
    JSON.stringify({ boot, bootJob: taskStore.getJob("boot-job"), inbox: inboxStore.listActive() }),
  );

  /* ---- 7b. Fix 1：多步串行 Job 重启对账不假完成、不重复建卡 ---- */
  inboxStore.save([]);
  taskStore.save({
    jobs: [
      {
        id: "serial-boot-job",
        title: "多步串行重启单",
        brief: "",
        source: "manual",
        originSessionId: "orch-serial-boot",
        status: "running",
        steps: [
          { id: "s1", title: "步骤1", status: "running", workerTaskId: "sb-t1" },
          { id: "s2", title: "步骤2", status: "pending" },
        ],
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    tasks: [
      {
        id: "sb-t1",
        title: "串行步骤1任务",
        goal: "g",
        sessionId: "sb-s1",
        cwd: tempRoot,
        projectRoot: tempRoot,
        isGitRepo: false,
        jobId: "serial-boot-job",
        stepId: "s1",
        originSessionId: "orch-serial-boot",
        awaitCallback: true,
        sendCount: 0,
        status: "running",
        adoptedFromManual: false,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  });
  runningIds = [];
  details.set("sb-s1", {
    sessionId: "sb-s1",
    leafId: "s1-a",
    info: {},
    context: {
      messages: [
        { id: "s1-u", role: "user", content: "do step 1" },
        { id: "s1-a", role: "assistant", content: "step 1 done" },
      ],
    },
  });
  lastTexts.set("sb-s1", "step 1 done");
  await monitor.reconcileOnBoot();
  const serialInbox = inboxStore.listActive();
  check(
    "Fix 1：多步串行 Job 重启对账转 needs_attention 且仅产生 job:<id>:attention（无假完成卡/重复卡）",
    taskStore.getJob("serial-boot-job")?.status === "needs_attention" &&
      serialInbox.some((i) => i.dedupeKey === "job:serial-boot-job:attention" && i.kind === "task_attention") &&
      !serialInbox.some((i) => i.dedupeKey === "job:serial-boot-job:review") &&
      !serialInbox.some((i) => i.dedupeKey === "task:sb-t1:review"),
    JSON.stringify({ job: taskStore.getJob("serial-boot-job"), serialInbox }),
  );

  /* ---- 7c. Fix 4：会话 404 或零回复异常失败标 failed + error 告警 + failed 回调 ---- */
  inboxStore.save([]);
  hiddenDelivered.length = 0;
  alerts.length = 0;
  taskStore.save({
    jobs: [
      {
        id: "fail-job",
        title: "异常检测任务单",
        brief: "",
        source: "manual",
        originSessionId: "orch-fail",
        status: "running",
        steps: [
          { id: "fs1", title: "步骤1", status: "running", workerTaskId: "f-404" },
          { id: "fs2", title: "步骤2", status: "running", workerTaskId: "f-empty" },
        ],
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    tasks: [
      {
        id: "f-404",
        title: "被删除会话",
        goal: "g",
        sessionId: "sess-deleted-404",
        cwd: tempRoot,
        projectRoot: tempRoot,
        isGitRepo: false,
        jobId: "fail-job",
        stepId: "fs1",
        originSessionId: "orch-fail",
        awaitCallback: true,
        sendCount: 0,
        status: "running",
        adoptedFromManual: false,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "f-empty",
        title: "零回复会话",
        goal: "g",
        sessionId: "sess-empty-reply",
        cwd: tempRoot,
        projectRoot: tempRoot,
        isGitRepo: false,
        jobId: "fail-job",
        stepId: "fs2",
        originSessionId: "orch-fail",
        awaitCallback: false,
        sendCount: 0,
        status: "running",
        adoptedFromManual: false,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  });
  deletedAgentSessions.add("sess-deleted-404");
  details.set("sess-empty-reply", {
    sessionId: "sess-empty-reply",
    leafId: "eu1",
    info: {},
    context: { messages: [{ id: "eu1", role: "user", content: "hi" }] },
  });
  lastTexts.set("sess-empty-reply", "");
  runningIds = [];
  await monitor.pollOnce();
  await wait(60);
  const failInbox = inboxStore.listActive();
  const failJobAfter = taskStore.getJob("fail-job");
  check(
    "Fix 4：404 删除与零回复会话标 failed、父 Job 转 needs_attention、写入 error 告警并入队 failed 回调",
    taskStore.getTask("f-404")?.status === "failed" &&
      taskStore.getTask("f-empty")?.status === "failed" &&
      failJobAfter?.status === "needs_attention" &&
      failJobAfter.steps.find((s) => s.id === "fs1")?.status === "blocked" &&
      failJobAfter.steps.find((s) => s.id === "fs2")?.status === "blocked" &&
      failInbox.some((i) => i.dedupeKey === "task:f-404:alert" && i.kind === "task_attention" && i.severity === "error") &&
      failInbox.some((i) => i.dedupeKey === "task:f-empty:alert" && i.kind === "task_attention" && i.severity === "error") &&
      hiddenDelivered.some((d) => d.sid === "orch-fail" && d.msg.includes("执行失败")),
    JSON.stringify({
      f404: taskStore.getTask("f-404")?.status,
      fEmpty: taskStore.getTask("f-empty")?.status,
      failJobAfter,
      failInbox,
      hiddenDelivered,
    }),
  );

  /* ---- 7d. Fix 5：adoptTask 并发 externalKey 幂等锁 & activeStandaloneRunningJobCount 去重 ---- */
  details.set("adopt-1", {
    sessionId: "adopt-1",
    leafId: "a1",
    info: { cwd: plainDir, projectRoot: plainDir },
    context: { messages: [{ id: "a1", role: "user", content: "hi" }] },
  });
  details.set("adopt-2", {
    sessionId: "adopt-2",
    leafId: "a2",
    info: { cwd: plainDir, projectRoot: plainDir },
    context: { messages: [{ id: "a2", role: "user", content: "hi" }] },
  });
  const [adA, adB] = await Promise.all([
    monitor.adoptTask({ sessionId: "adopt-1", externalKey: "ADOPT-KEY-1", title: "并发收编1" }),
    monitor.adoptTask({ sessionId: "adopt-2", externalKey: "adopt-key-1", title: "并发收编2" }),
  ]);
  check(
    "Fix 5：adoptTask 并发相同 externalKey 通过 inFlightExternalKeys 拦截重复收编",
    adA.ok !== adB.ok && (adA.duplicate === true || adB.duplicate === true),
    JSON.stringify({ adA, adB }),
  );

  taskStore.save({
    jobs: [
      { id: "cnt-parent", title: "带子任务父单", brief: "", source: "manual", originSessionId: "o1", status: "running", steps: [], createdAt: 1, updatedAt: 1 },
      { id: "cnt-solo", title: "独立运行单", brief: "", source: "manual", originSessionId: "o2", status: "running", steps: [], createdAt: 1, updatedAt: 1 },
    ],
    tasks: [
      {
        id: "cnt-child", title: "子任务", goal: "g", sessionId: "cs1", cwd: tempRoot, projectRoot: tempRoot,
        isGitRepo: false, jobId: "cnt-parent", awaitCallback: true, sendCount: 0, status: "running", adoptedFromManual: false, createdAt: 1, updatedAt: 1,
      },
    ],
  });
  check(
    "Fix 5：activeStandaloneRunningJobCount 排除带活跃子 Worker 的父 Job",
    monitor.activeRunningJobCount() === 2 &&
      monitor.activeTaskCount() === 1 &&
      monitor.activeStandaloneRunningJobCount() === 1,
  );

  /* ---- 7e. pruneDeletedHistorySessions & clearFinishedHistory ---- */
  taskStore.save({
    jobs: [
      { id: "p-job-gone", title: "全删终态单", brief: "", source: "manual", originSessionId: "p-orch-gone", status: "completed", steps: [], createdAt: 1, updatedAt: 1 },
      { id: "p-job-partial", title: "保留部分终态单", brief: "", source: "manual", originSessionId: "p-orch-gone2", status: "completed", steps: [], createdAt: 1, updatedAt: 1 },
      { id: "p-job-active", title: "进行中多步单", brief: "", source: "manual", originSessionId: "p-orch-active", status: "running", steps: [], createdAt: 1, updatedAt: 1 },
    ],
    tasks: [
      {
        id: "p-t-gone", title: "已删独立任务", goal: "g", sessionId: "p-s-gone", cwd: tempRoot, projectRoot: tempRoot,
        isGitRepo: false, awaitCallback: false, sendCount: 0, status: "completed", adoptedFromManual: false, createdAt: 1, updatedAt: 1,
      },
      {
        id: "p-t-keep", title: "仍存在独立任务", goal: "g", sessionId: "p-s-keep", cwd: tempRoot, projectRoot: tempRoot,
        isGitRepo: false, awaitCallback: false, sendCount: 0, status: "completed", adoptedFromManual: false, createdAt: 1, updatedAt: 1,
      },
      {
        id: "p-t-active", title: "进行中任务", goal: "g", sessionId: "p-s-active-gone", cwd: tempRoot, projectRoot: tempRoot,
        isGitRepo: false, awaitCallback: false, sendCount: 0, status: "running", adoptedFromManual: false, createdAt: 1, updatedAt: 1,
      },
      {
        id: "p-t-jgone", title: "已删单子任务", goal: "g", sessionId: "p-s-jgone", cwd: tempRoot, projectRoot: tempRoot,
        isGitRepo: false, jobId: "p-job-gone", awaitCallback: true, sendCount: 0, status: "completed", adoptedFromManual: false, createdAt: 1, updatedAt: 1,
      },
      {
        id: "p-t-jpartial", title: "部分单子任务", goal: "g", sessionId: "p-s-jkeep", cwd: tempRoot, projectRoot: tempRoot,
        isGitRepo: false, jobId: "p-job-partial", awaitCallback: true, sendCount: 0, status: "completed", adoptedFromManual: false, createdAt: 1, updatedAt: 1,
      },
      {
        id: "p-t-jactive-done", title: "进行中单已完成子任务", goal: "g", sessionId: "p-s-jactive-gone", cwd: tempRoot, projectRoot: tempRoot,
        isGitRepo: false, jobId: "p-job-active", awaitCallback: true, sendCount: 0, status: "completed", adoptedFromManual: false, createdAt: 1, updatedAt: 1,
      },
    ],
  });
  inboxStore.save([
    { id: "p-i-gone", dedupeKey: "k-p-gone", kind: "task_completed", severity: "info", title: "已删任务卡", summary: "s", taskId: "p-t-gone", sessionId: "p-s-gone", unread: false, archived: true, createdAt: 1, updatedAt: 1 },
    { id: "p-i-keep", dedupeKey: "k-p-keep", kind: "task_completed", severity: "info", title: "保留任务卡", summary: "s", taskId: "p-t-keep", sessionId: "p-s-keep", unread: false, archived: true, createdAt: 1, updatedAt: 1 },
    { id: "p-i-jgone", dedupeKey: "k-p-jgone", kind: "task_completed", severity: "info", title: "已删单卡", summary: "s", jobId: "p-job-gone", sessionId: "p-orch-gone", unread: false, archived: true, createdAt: 1, updatedAt: 1 },
    { id: "p-i-sched-gone", dedupeKey: "k-p-sched-gone", kind: "schedule_report", severity: "info", title: "已删定时报告", summary: "s", sessionId: "p-sched-gone", unread: false, archived: true, createdAt: 1, updatedAt: 1 },
    { id: "p-i-sched-keep", dedupeKey: "k-p-sched-keep", kind: "schedule_report", severity: "info", title: "保留定时报告", summary: "s", sessionId: "p-sched-keep", unread: false, archived: true, createdAt: 1, updatedAt: 1 },
    { id: "p-i-unarchived-review", dedupeKey: "k-p-unarch-rev", kind: "schedule_report", severity: "info", title: "未归档已删定时报告", summary: "s", sessionId: "p-unarch-gone", unread: true, archived: false, createdAt: 1, updatedAt: 1 },
    { id: "p-i-active-alert", dedupeKey: "k-p-alert", kind: "task_attention", severity: "warning", title: "进行中告警", summary: "wait", taskId: "p-t-active", sessionId: "p-s-active-gone", unread: true, archived: false, createdAt: 1, updatedAt: 1 },
  ]);

  existingSessions = ["p-s-keep", "p-s-jkeep", "p-sched-keep"];
  sessionsApiMode = "error";
  const pruneErr = await monitor.pruneDeletedHistorySessions();
  sessionsApiMode = "bad-shape";
  const pruneBad = await monitor.pruneDeletedHistorySessions();
  check(
    "pruneDeletedHistorySessions 在 API 失败或非数组响应时安全跳过、零误删",
    pruneErr.removedJobs === 0 &&
      pruneErr.removedTasks === 0 &&
      pruneErr.removedInbox === 0 &&
      pruneBad.removedJobs === 0 &&
      pruneBad.removedTasks === 0 &&
      pruneBad.removedInbox === 0 &&
      taskStore.listJobs().length === 3 &&
      taskStore.listTasks().length === 6 &&
      inboxStore.load().length === 7,
  );

  sessionsApiMode = "ok";
  const pruneOk = await monitor.pruneDeletedHistorySessions();
  check(
    "pruneDeletedHistorySessions 精确清理已删会话历史（含未归档定时报告），保留活跃单/活跃任务/活跃告警及任一会话仍存在的终态单",
    pruneOk.removedJobs === 1 &&
      pruneOk.removedTasks === 2 &&
      pruneOk.removedInbox === 4 &&
      !taskStore.getJob("p-job-gone") &&
      Boolean(taskStore.getJob("p-job-partial")) &&
      Boolean(taskStore.getJob("p-job-active")) &&
      !taskStore.getTask("p-t-gone") &&
      Boolean(taskStore.getTask("p-t-keep")) &&
      Boolean(taskStore.getTask("p-t-active")) &&
      !taskStore.getTask("p-t-jgone") &&
      Boolean(taskStore.getTask("p-t-jpartial")) &&
      Boolean(taskStore.getTask("p-t-jactive-done")) &&
      !inboxStore.get("p-i-gone") &&
      Boolean(inboxStore.get("p-i-keep")) &&
      !inboxStore.get("p-i-jgone") &&
      !inboxStore.get("p-i-sched-gone") &&
      Boolean(inboxStore.get("p-i-sched-keep")) &&
      !inboxStore.get("p-i-unarchived-review") &&
      Boolean(inboxStore.get("p-i-active-alert")),
    JSON.stringify({ pruneOk, jobs: taskStore.listJobs().map((j) => j.id), tasks: taskStore.listTasks().map((t) => t.id), inbox: inboxStore.load().map((i) => i.id) }),
  );

  const cleared = monitor.clearFinishedHistory();
  check(
    "clearFinishedHistory 清空已完成历史（含 ready_for_review 与定时报告），保留活跃单及其已完成子任务、活跃任务与活跃告警",
    cleared.removedJobs === 1 &&
      cleared.removedTasks === 2 &&
      cleared.removedInbox === 2 &&
      taskStore.listJobs().map((j) => j.id).join(",") === "p-job-active" &&
      Boolean(taskStore.getTask("p-t-active")) &&
      Boolean(taskStore.getTask("p-t-jactive-done")) &&
      taskStore.listTasks().length === 2 &&
      inboxStore.load().map((i) => i.id).join(",") === "p-i-active-alert",
    JSON.stringify({ cleared, jobs: taskStore.listJobs().map((j) => j.id), tasks: taskStore.listTasks().map((t) => t.id), inbox: inboxStore.load().map((i) => i.id) }),
  );

  /* ---- 7f. deleteDoneRecord 双向删除 ---- */
  deletedSessionCalls.length = 0;
  deleteSessionModes.clear();
  taskStore.save({
    jobs: [
      { id: "d-job-done", title: "已完结编排单", brief: "", source: "manual", originSessionId: "d-orch-1", status: "completed", steps: [], createdAt: 1, updatedAt: 1 },
      { id: "d-job-run", title: "进行中编排单", brief: "", source: "manual", originSessionId: "d-orch-run", status: "running", steps: [], createdAt: 1, updatedAt: 1 },
    ],
    tasks: [
      { id: "d-t-single", title: "单任务", goal: "g", sessionId: "d-s-single", cwd: tempRoot, projectRoot: tempRoot, isGitRepo: false, awaitCallback: false, sendCount: 0, status: "ready_for_review", adoptedFromManual: false, createdAt: 1, updatedAt: 1 },
      { id: "d-t-child1", title: "子1", goal: "g", sessionId: "d-s-c1", cwd: tempRoot, projectRoot: tempRoot, isGitRepo: false, jobId: "d-job-done", awaitCallback: true, sendCount: 0, status: "completed", adoptedFromManual: false, createdAt: 1, updatedAt: 1 },
      { id: "d-t-child2", title: "子2", goal: "g", sessionId: "d-s-c2", cwd: tempRoot, projectRoot: tempRoot, isGitRepo: false, jobId: "d-job-done", awaitCallback: true, sendCount: 0, status: "completed", adoptedFromManual: false, createdAt: 1, updatedAt: 1 },
    ],
  });
  inboxStore.save([
    { id: "d-i-single", dedupeKey: "k-d-s", kind: "task_completed", severity: "info", title: "单", summary: "s", taskId: "d-t-single", sessionId: "d-s-single", unread: true, archived: false, createdAt: 1, updatedAt: 1 },
    { id: "d-i-job", dedupeKey: "k-d-j", kind: "task_completed", severity: "info", title: "单", summary: "s", jobId: "d-job-done", sessionId: "d-orch-1", unread: false, archived: true, createdAt: 1, updatedAt: 1 },
    { id: "d-i-rep500", dedupeKey: "k-d-500", kind: "schedule_report", severity: "info", title: "定时失败", summary: "s", sessionId: "d-s-500", unread: true, archived: false, createdAt: 1, updatedAt: 1 },
  ]);
  deleteSessionModes.set("d-s-c2", "404");
  deleteSessionModes.set("d-s-500", "500");

  const delRunning = await monitor.deleteDoneRecord({ jobId: "d-job-run" });
  const delSingle = await monitor.deleteDoneRecord({ taskId: "d-t-single" });
  const delJob = await monitor.deleteDoneRecord({ jobId: "d-job-done" });
  const del500 = await monitor.deleteDoneRecord({ itemId: "d-i-rep500" });
  check(
    "deleteDoneRecord：拒绝删运行中、1:1 删除单任务、级联删除多步编排及多会话（404 幂等成功）、500 降级仍删本地记录",
    !delRunning.ok &&
      Boolean(taskStore.getJob("d-job-run")) &&
      delSingle.ok &&
      delSingle.deletedSessionIds.includes("d-s-single") &&
      !taskStore.getTask("d-t-single") &&
      !inboxStore.get("d-i-single") &&
      delJob.ok &&
      ["d-orch-1", "d-s-c1", "d-s-c2"].every((id) => delJob.deletedSessionIds.includes(id)) &&
      !taskStore.getJob("d-job-done") &&
      !taskStore.getTask("d-t-child1") &&
      !taskStore.getTask("d-t-child2") &&
      !inboxStore.get("d-i-job") &&
      del500.ok &&
      del500.failedSessionIds.includes("d-s-500") &&
      !inboxStore.get("d-i-rep500"),
    JSON.stringify({ delRunning, delSingle, delJob, del500 }),
  );

  // deleteSessions: false 仅移除本地记录，不调 DELETE /api/sessions/:id
  deletedSessionCalls.length = 0;
  taskStore.upsertTask({
    id: "d-t-local-only",
    title: "仅删记录",
    goal: "g",
    sessionId: "d-s-local-only",
    cwd: tempRoot,
    projectRoot: tempRoot,
    isGitRepo: false,
    awaitCallback: false,
    sendCount: 0,
    status: "ready_for_review",
    adoptedFromManual: false,
    createdAt: 1,
    updatedAt: 1,
  });
  const delLocalOnly = await monitor.deleteDoneRecord({
    taskId: "d-t-local-only",
    deleteSessions: false,
  });
  check(
    "deleteDoneRecord(deleteSessions=false) 仅删本地记录且不请求删除原对话",
    delLocalOnly.ok &&
      !taskStore.getTask("d-t-local-only") &&
      deletedSessionCalls.length === 0 &&
      delLocalOnly.deletedSessionIds.length === 0,
    JSON.stringify({ delLocalOnly, deletedSessionCalls }),
  );

  /* ---- 8. 429 熔断立即停轮询 ---- */
  forceAuthStatus = 429;
  monitor.start();
  await monitor.pollOnce();
  check("429 鉴权失败后立即熔断并停止轮询", client.isAuthCircuitOpen() && !monitor.isPolling());
  monitor.dispose();
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}

if (failed) process.exit(1);
console.log("PLAN-06 WorkerMonitor 回归检查通过");
