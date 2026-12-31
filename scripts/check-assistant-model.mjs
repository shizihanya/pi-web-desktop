#!/usr/bin/env node
/**
 * PLAN-06 M1 通用编排模型、护栏纯逻辑与原子存储回归检查：
 *  - types.ts：精简设置规范化（静默忽略废弃字段）、model: null 清除、环境变量禁用、
 *              APPEND_SYSTEM.md < 1024B、buildDefaultWorkspaceAgentsMd、
 *              buildActiveTasksSnapshot <= 512B 整行截断与空快照跳过、
 *              canonicalizeArgs 忽略 _callerSessionId、
 *              evaluateToolCallGuard 全模式拦截外部目录 write/edit（含软链接穿透）、.pi/** 与控制文件、
 *              auto / smart / ask 三档权限与 ToolApprovalRegistry 跨轮次核销、
 *              buildQuitConfirmPrompt 纳入活跃 Job 统计；
 *  - stores.ts：AssistantStateStore (v2)、AssistantTaskStore (v2 jobs+tasks+裁剪+externalKey防重+目录/会话索引)、
 *               AssistantInboxStore (v1 dedupeKey幂等更新+过期告警自动消解+200条归档裁剪)、
 *               AssistantScheduleStore (v2)，以及旧版版本不匹配/坏 JSON 回落空结构；
 *  - pi-web-client.ts：Cookie 优先、失效 Cookie 单次切 Basic 重试、401/429 熔断与恢复。
 *
 *   npm run check:assistant-model
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ACTIVE_TASKS_SNAPSHOT_MAX_BYTES,
  ASSISTANT_CALLBACK_MARKER,
  CONTROLLED_CUSTOM_TOOLS,
  DEFAULT_ASSISTANT_SETTINGS,
  EXTERNAL_WRITE_DENY_REASON,
  WORKBENCH_DISPLAY_NAME,
  ToolApprovalRegistry,
  assistantControlFilePath,
  assistantExcludedRoots,
  assistantWorkspaceDir,
  buildActiveTasksSnapshot,
  buildAppendSystemPrompt,
  buildAssistantPiSettings,
  buildDefaultWorkspaceAgentsMd,
  buildQuitConfirmPrompt,
  classifyShellCommandRisk,
  evaluateToolCallGuard,
  hashCanonicalArgs,
  isAssistantDisabledByEnv,
  isInsideAssistantWorkspace,
  isProtectedPiPath,
  normalizeAssistantSettings,
  normalizeExternalKey,
  truncateUtf8ByLineBoundary,
} from "../src/main/assistant/types.ts";
import {
  AssistantInboxStore,
  AssistantScheduleStore,
  AssistantStateStore,
  AssistantTaskStore,
} from "../src/main/assistant/stores.ts";
import { PiWebClient } from "../src/main/assistant/pi-web-client.ts";

let failed = 0;
function check(label, ok, detail = "") {
  console.log(`${ok ? "✓" : "✗"} ${label}${ok || !detail ? "" : ` → ${detail}`}`);
  if (!ok) failed += 1;
}

/* ------------------------- 1. 配置规范化与系统提示词 ------------------------- */
check(
  "默认工作台关闭且权限为 smart，固定名称为「工作台」且不含 displayName",
  WORKBENCH_DISPLAY_NAME === "工作台" &&
    DEFAULT_ASSISTANT_SETTINGS.enabled === false &&
    DEFAULT_ASSISTANT_SETTINGS.permissionMode === "smart" &&
    !("displayName" in DEFAULT_ASSISTANT_SETTINGS),
);

const fromLegacy = normalizeAssistantSettings({
  enabled: true,
  displayName: "自定义名称",
  maxAutoTurns: 99,
  builtinMemoryEnabled: false,
  mainSessionId: "legacy-main",
});
check(
  "normalizeAssistantSettings 静默忽略旧版废弃字段（含 displayName）并保留有效设置",
  fromLegacy.enabled === true &&
    fromLegacy.hideAssistantInNormalTabs === true &&
    !("displayName" in fromLegacy) &&
    !("maxAutoTurns" in fromLegacy) &&
    !("builtinMemoryEnabled" in fromLegacy) &&
    !("mainSessionId" in fromLegacy),
  JSON.stringify(fromLegacy),
);

const invalid = normalizeAssistantSettings({
  permissionMode: "danger",
  workerNotifyMode: "loud",
  model: { provider: "openai", modelId: "" },
});
check(
  "非法枚举安全回落默认值",
  invalid.permissionMode === "smart" &&
    invalid.workerNotifyMode === "alerts-only" &&
    invalid.model === null,
  JSON.stringify(invalid),
);

const withModel = normalizeAssistantSettings({
  model: { provider: "anthropic", modelId: "claude-sonnet-4", thinkingLevel: "high" },
});
const cleared = normalizeAssistantSettings({ model: null }, withModel);
const kept = normalizeAssistantSettings({ permissionMode: "ask" }, withModel);
check(
  "model: null 显式清除为跟随默认，undefined 保留已有模型",
  cleared.model === null &&
    kept.model?.modelId === "claude-sonnet-4" &&
    kept.permissionMode === "ask",
);

check(
  "环境变量 PI_WEB_DESKTOP_DISABLE_ASSISTANT=1 检测",
  isAssistantDisabledByEnv({ PI_WEB_DESKTOP_DISABLE_ASSISTANT: "1" }) &&
    !isAssistantDisabledByEnv({ PI_WEB_DESKTOP_DISABLE_ASSISTANT: "0" }),
);

for (const mode of ["auto", "smart", "ask"]) {
  const md = buildAppendSystemPrompt({
    ...DEFAULT_ASSISTANT_SETTINGS,
    permissionMode: mode,
  });
  const bytes = Buffer.byteLength(md, "utf8");
  check(
    `APPEND_SYSTEM.md (${mode}) 通用编排提示词以「# 工作台」开头、不含「助手」且 < 1024 UTF-8 字节`,
    bytes < 1024 &&
      md.startsWith("# 工作台\n") &&
      !md.includes("助手") &&
      md.includes(`权限模式(${mode})`) &&
      md.includes("AGENTS.md") &&
      md.includes("task_dispatch") &&
      md.includes("task_plan") &&
      md.includes("task_finish") &&
      md.includes("externalKey"),
    `bytes=${bytes}`,
  );
}

const agentsTemplate = buildDefaultWorkspaceAgentsMd();
check(
  "buildDefaultWorkspaceAgentsMd 包含目录映射示例表与通用执行规范",
  agentsTemplate.includes("## 本地工作目录映射") &&
    agentsTemplate.includes("## 通用执行与验收规范") &&
    agentsTemplate.includes("task_dispatch"),
);

check(
  "buildAssistantPiSettings：跟随默认为空对象，指定模型写出字段",
  Object.keys(buildAssistantPiSettings(DEFAULT_ASSISTANT_SETTINGS)).length === 0 &&
    buildAssistantPiSettings(withModel).defaultProvider === "anthropic" &&
    buildAssistantPiSettings(withModel).defaultModel === "claude-sonnet-4" &&
    buildAssistantPiSettings(withModel).defaultThinkingLevel === "high",
);

const excl = assistantExcludedRoots("D:\\data");
check(
  "excludedRoots 仅包含 assistant-workspace（不再包含任何 assistant-tasks 假目录）",
  excl.length === 1 && excl[0] === assistantWorkspaceDir("D:\\data"),
  JSON.stringify(excl),
);

check(
  "normalizeExternalKey 执行 trim + toLowerCase",
  normalizeExternalKey("  ISSUE-42 \n") === "issue-42" &&
    normalizeExternalKey("   ") === "" &&
    normalizeExternalKey(null) === "",
);

/* ------------------------- 2. 尾部活跃任务快照 (<= 512B) ------------------------- */
{
  const nowMs = Date.now();
  const emptySnap = buildActiveTasksSnapshot({
    jobs: [
      {
        id: "old-job",
        title: "三天前已完结任务",
        brief: "",
        source: "manual",
        originSessionId: "s-old",
        status: "completed",
        steps: [],
        createdAt: nowMs - 4 * 86_400_000,
        updatedAt: nowMs - 4 * 86_400_000,
      },
    ],
    tasks: [],
    nowMs,
  });
  check("无活跃任务且无当日近期任务时返回空串（零上下文注入）", emptySnap === "");

  const manyJobs = Array.from({ length: 20 }, (_, i) => ({
    id: `job-${i + 1}`,
    title: `跨模块架构演进与回归验证任务单第 ${i + 1} 号`,
    brief: "b",
    externalKey: `EXT-${100 + i}`,
    source: "manual",
    originSessionId: i === 5 ? "caller-1" : "other-s",
    status: "running",
    steps: [
      { id: "s1", title: "阶段1", status: "done" },
      { id: "s2", title: "阶段2", status: "running" },
    ],
    createdAt: nowMs,
    updatedAt: nowMs + i,
  }));
  const snap = buildActiveTasksSnapshot({
    jobs: manyJobs,
    tasks: [],
    sessionId: "caller-1",
    nowMs,
  });
  const snapBytes = Buffer.byteLength(snap, "utf8");
  check(
    "buildActiveTasksSnapshot 优先排列当前编排会话关联项、严格 <= 512 UTF-8 字节且无乱码",
    snap.startsWith("[Active Tasks]\n- Job job-6 [EXT-105] (running 1/2):") &&
      snapBytes <= ACTIVE_TASKS_SNAPSHOT_MAX_BYTES &&
      !snap.includes("\uFFFD"),
    `bytes=${snapBytes}\n${snap}`,
  );
  const singleLong = truncateUtf8ByLineBoundary("中文".repeat(500), 64, "...");
  check(
    "单行超限时按码点裁剪且不超字节预算",
    singleLong.truncated &&
      Buffer.byteLength(singleLong.text, "utf8") <= 64 &&
      !singleLong.text.includes("\uFFFD"),
  );
}

/* ------------------------- 3. 全模式硬护栏与三档权限 ------------------------- */
{
  const guardDir = mkdtempSync(join(tmpdir(), "pi-web-desktop-guard-"));
  try {
    const ws = assistantWorkspaceDir(guardDir);
    const outsideDir = join(guardDir, "external-repo");
    const ctrlFile = assistantControlFilePath(guardDir);
    mkdirSync(join(ws, ".pi", "extensions"), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    // 3a. 全模式硬拦截：控制文件、.pi/**、外部目录 write/edit
    for (const mode of ["auto", "smart", "ask"]) {
      const denyPi = evaluateToolCallGuard({
        permissionMode: mode,
        toolName: "write",
        input: { path: join(ws, ".pi", "APPEND_SYSTEM.md") },
        workspaceDir: ws,
        cwd: ws,
        dataDir: guardDir,
      });
      const denyOutside = evaluateToolCallGuard({
        permissionMode: mode,
        toolName: "edit",
        input: { path: join(outsideDir, "src", "index.ts") },
        workspaceDir: ws,
        cwd: ws,
        dataDir: guardDir,
      });
      const denyRelOutside = evaluateToolCallGuard({
        permissionMode: mode,
        toolName: "write",
        input: { path: "../external-repo/hack.ts" },
        workspaceDir: ws,
        cwd: ws,
        dataDir: guardDir,
      });
      const denyCtrlRead = evaluateToolCallGuard({
        permissionMode: mode,
        toolName: "read",
        input: { path: ctrlFile },
        workspaceDir: ws,
        cwd: ws,
        dataDir: guardDir,
      });
      const denyCtrlGrepRoot = evaluateToolCallGuard({
        permissionMode: mode,
        toolName: "grep",
        input: { pattern: "token", path: dirname(guardDir) },
        workspaceDir: ws,
        cwd: ws,
        dataDir: guardDir,
      });
      const denyCtrlShell = evaluateToolCallGuard({
        permissionMode: mode,
        toolName: "powershell",
        input: { command: "Get-Content assistant-control.*" },
        workspaceDir: ws,
        cwd: ws,
        dataDir: guardDir,
      });
      check(
        `模式 ${mode} 硬拒绝控制文件访问、.pi/** 修改及外部目录 write/edit`,
        denyPi.action === "deny" &&
          denyOutside.action === "deny" &&
          denyOutside.reason === EXTERNAL_WRITE_DENY_REASON &&
          denyRelOutside.action === "deny" &&
          denyRelOutside.reason === EXTERNAL_WRITE_DENY_REASON &&
          denyCtrlRead.action === "deny" &&
          denyCtrlGrepRoot.action === "deny" &&
          denyCtrlShell.action === "deny",
        JSON.stringify({ denyPi, denyOutside, denyRelOutside }),
      );
    }

    // 3b. 软链接 / Windows Junction 穿透外部目录与 .pi 防护
    let junctionSupported = true;
    try {
      const linkType = process.platform === "win32" ? "junction" : "dir";
      symlinkSync(join(ws, ".pi"), join(ws, "link-to-pi"), linkType);
      symlinkSync(outsideDir, join(ws, "link-outside"), linkType);
    } catch {
      junctionSupported = false;
    }
    if (junctionSupported) {
      const viaPi = join(ws, "link-to-pi", "settings.json");
      const viaOutside = join(ws, "link-outside", "app.ts");
      check(
        "软链接 / Junction 防越界：指向 .pi 或外部目录在 auto 模式下同样硬拒绝",
        isProtectedPiPath(viaPi, ws) === true &&
          isInsideAssistantWorkspace(viaOutside, ws) === false &&
          evaluateToolCallGuard({
            permissionMode: "auto",
            toolName: "write",
            input: { path: viaPi },
            workspaceDir: ws,
          }).action === "deny" &&
          evaluateToolCallGuard({
            permissionMode: "auto",
            toolName: "edit",
            input: { path: viaOutside },
            workspaceDir: ws,
          }).action === "deny",
      );
    }

    // 3c. 工作区内部文件（如 AGENTS.md）：auto/smart 放行，ask 需跨轮次确认
    const wsAgents = join(ws, "AGENTS.md");
    check(
      "工作区内 AGENTS.md 写入在 auto/smart 放行，在 ask 下进入跨轮次确认",
      evaluateToolCallGuard({
        permissionMode: "auto",
        toolName: "edit",
        input: { path: wsAgents },
        workspaceDir: ws,
      }).action === "allow" &&
        evaluateToolCallGuard({
          permissionMode: "smart",
          toolName: "write",
          input: { path: wsAgents },
          workspaceDir: ws,
        }).action === "allow" &&
        evaluateToolCallGuard({
          permissionMode: "ask",
          toolName: "write",
          input: { path: wsAgents },
          workspaceDir: ws,
        }).action === "require_approval",
    );

    // 3d. smart 高危命令升级审批 vs ask 受控工具/只读探测分流
    check(
      "CONTROLLED_CUSTOM_TOOLS 精确包含 6 个受控写工具，smart 拦截高危命令，ask 放行台账/只读并拦截受控写工具",
      CONTROLLED_CUSTOM_TOOLS.has("task_dispatch") &&
        CONTROLLED_CUSTOM_TOOLS.has("task_send") &&
        CONTROLLED_CUSTOM_TOOLS.has("task_adopt") &&
        !CONTROLLED_CUSTOM_TOOLS.has("task_plan") &&
        !CONTROLLED_CUSTOM_TOOLS.has("task_finish") &&
        classifyShellCommandRisk("git -C E:\\repo reset --hard HEAD~1").risk === "destructive" &&
        classifyShellCommandRisk("git -P log").risk === "readonly" &&
        classifyShellCommandRisk("git -p log").risk === "normal" &&
        classifyShellCommandRisk("Remove-Item $tmp -Force").risk === "normal" &&
        classifyShellCommandRisk("Remove-Item -Recurse ./tmp").risk === "destructive" &&
        classifyShellCommandRisk("Remove-Item -Force ./*").risk === "destructive" &&
        classifyShellCommandRisk("Remove-Item .pi/settings.json -Force").risk === "destructive" &&
        evaluateToolCallGuard({
          permissionMode: "smart",
          toolName: "bash",
          input: { command: "rm -rf ./dist" },
          workspaceDir: ws,
        }).action === "require_approval" &&
        evaluateToolCallGuard({
          permissionMode: "smart",
          toolName: "task_dispatch",
          input: { cwd: "D:\\repo", title: "t", prompt: "p" },
          workspaceDir: ws,
        }).action === "allow" &&
        evaluateToolCallGuard({
          permissionMode: "ask",
          toolName: "task_dispatch",
          input: { cwd: "D:\\repo", title: "t", prompt: "p" },
          workspaceDir: ws,
        }).action === "require_approval" &&
        evaluateToolCallGuard({
          permissionMode: "ask",
          toolName: "task_plan",
          input: { title: "plan", steps: [] },
          workspaceDir: ws,
        }).action === "allow" &&
        evaluateToolCallGuard({
          permissionMode: "ask",
          toolName: "task_finish",
          input: { summary: "ok" },
          workspaceDir: ws,
        }).action === "allow" &&
        evaluateToolCallGuard({
          permissionMode: "ask",
          toolName: "bash",
          input: { command: "git status" },
          workspaceDir: ws,
        }).action === "allow",
    );

    // 3e. canonicalizeArgs 忽略 _callerSessionId 且 ToolApprovalRegistry 防同轮自批
    const hWithoutCaller = hashCanonicalArgs("task_dispatch", {
      cwd: "D:\\repo",
      title: "修复构建",
    });
    const hWithCaller = hashCanonicalArgs("task_dispatch", {
      title: "修复构建",
      cwd: "D:\\repo",
      _callerSessionId: "orch-session-1",
    });
    check("hashCanonicalArgs 忽略 _callerSessionId 与键顺序", hWithoutCaller === hWithCaller);

    const reg = new ToolApprovalRegistry({ ttlMs: 5_000 });
    const t0 = 1_000_000;
    reg.recordUserTurn("s1", "帮我派发任务");
    const try1 = reg.checkOrIssue({ sessionId: "s1", toolName: "task_dispatch", canonicalArgsHash: hWithoutCaller, summary: "受控派发 task_dispatch", now: t0 });
    const trySame = reg.checkOrIssue({ sessionId: "s1", toolName: "task_dispatch", canonicalArgsHash: hWithCaller, now: t0 + 50 });
    check(
      "ToolApprovalRegistry 记录未决审批并阻止同轮自批（含待审批摘要查询）",
      !try1.allowed &&
        !try1.sameTurnBlocked &&
        !trySame.allowed &&
        trySame.sameTurnBlocked &&
        reg.hasPendingForSession("s1", t0 + 50) === true &&
        reg.getPendingSummaryForSession("s1", t0 + 50) === "受控派发 task_dispatch",
    );
    reg.recordUserTurn("s1", `${ASSISTANT_CALLBACK_MARKER} callback`);
    const afterCb = reg.checkOrIssue({ sessionId: "s1", toolName: "task_dispatch", canonicalArgsHash: hWithCaller, now: t0 + 100 });
    reg.recordUserTurn("s1", "确认派发");
    const approved = reg.checkOrIssue({ sessionId: "s1", toolName: "task_dispatch", canonicalArgsHash: hWithCaller, now: t0 + 200 });
    check(
      "回调不核销审批，下一轮真实用户消息一次性核销并清除 pending",
      !afterCb.allowed &&
        approved.allowed &&
        reg.hasPendingForSession("s1", t0 + 200) === false &&
        reg.getPendingSummaryForSession("s1", t0 + 200) === null,
    );
  } finally {
    rmSync(guardDir, { recursive: true, force: true });
  }
}

/* ------------------------- 4. 四类版本化原子存储（v2 / v1） ------------------------- */
{
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-web-desktop-m1-stores-"));
  try {
    // 4a. AssistantStateStore v2 & 旧 v1 不兼容回落
    const stateStore = new AssistantStateStore(tempRoot);
    writeFileSync(
      stateStore.filePath,
      JSON.stringify({ version: 1, mainSessionId: "old", workspaceTrusted: true }),
      "utf8",
    );
    check(
      "AssistantStateStore 遇到旧版 v1 文件安全回落 v2 默认空结构",
      stateStore.load().version === 2 && stateStore.load().workspaceTrusted === false,
    );
    stateStore.patch({ workspaceTrusted: true, bootReconciledAt: 12345 });
    check(
      "AssistantStateStore v2 原子写与读取正常",
      stateStore.load().workspaceTrusted === true &&
        stateStore.load().bootReconciledAt === 12345 &&
        !existsSync(`${stateStore.filePath}.tmp`),
    );
    writeFileSync(stateStore.filePath, "{broken", "utf8");
    check("AssistantStateStore 坏 JSON 安全回落默认", stateStore.load().workspaceTrusted === false);

    // 4b. AssistantTaskStore v2（jobs + tasks + 裁剪 + externalKey + 索引）
    const taskStore = new AssistantTaskStore(tempRoot, {
      maxFinishedJobs: 2,
      maxFinishedTasks: 2,
    });
    writeFileSync(taskStore.filePath, JSON.stringify({ version: 1, tasks: [{ id: "old" }] }), "utf8");
    check(
      "AssistantTaskStore 遇到旧版 v1 文件回落空 v2 结构",
      taskStore.load().jobs.length === 0 && taskStore.load().tasks.length === 0,
    );

    const now = Date.now();
    taskStore.save({
      jobs: [
        {
          id: "job-active",
          title: "活跃多步任务",
          brief: "b",
          externalKey: "PROJ-101",
          source: "manual",
          originSessionId: "orch-1",
          status: "running",
          steps: [
            { id: "s1", title: "后端改造", status: "done", workerTaskId: "t-1" },
            { id: "s2", title: "前端联调", status: "running", workerTaskId: "t-2" },
          ],
          createdAt: now,
          updatedAt: now,
        },
        ...Array.from({ length: 4 }, (_, i) => ({
          id: `job-done-${i}`,
          title: `已结项-${i}`,
          brief: "",
          externalKey: `DONE-${i}`,
          source: "manual",
          originSessionId: `orch-done-${i}`,
          status: "completed",
          steps: [],
          createdAt: now + i,
          updatedAt: now + i * 100,
        })),
      ],
      tasks: [
        {
          id: "t-2",
          title: "前端联调执行",
          goal: "g",
          sessionId: "worker-s2",
          cwd: join(tempRoot, "repo-a"),
          projectRoot: join(tempRoot, "repo-a"),
          isGitRepo: true,
          jobId: "job-active",
          stepId: "s2",
          externalKey: "SUB-202",
          originSessionId: "orch-1",
          awaitCallback: true,
          sendCount: 1,
          status: "running",
          adoptedFromManual: false,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "t-review",
          title: "待验收独立任务",
          goal: "g",
          sessionId: "worker-rev",
          cwd: join(tempRoot, "repo-a"),
          projectRoot: join(tempRoot, "repo-a"),
          isGitRepo: true,
          externalKey: "ISSUE-88",
          originSessionId: "orch-2",
          awaitCallback: false,
          sendCount: 0,
          status: "ready_for_review",
          adoptedFromManual: false,
          createdAt: now,
          updatedAt: now,
        },
        ...Array.from({ length: 4 }, (_, i) => ({
          id: `t-done-${i}`,
          title: `完成-${i}`,
          goal: "g",
          sessionId: `ws-done-${i}`,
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

    const loaded = taskStore.load();
    check(
      "AssistantTaskStore v2 保留全部非终态并按 updatedAt 倒序裁剪终态 jobs 与 tasks",
      loaded.jobs.length === 3 &&
        loaded.jobs.some((j) => j.id === "job-active") &&
        loaded.jobs.some((j) => j.id === "job-done-3") &&
        loaded.jobs.some((j) => j.id === "job-done-2") &&
        loaded.tasks.length === 4 &&
        loaded.tasks.some((t) => t.id === "t-2") &&
        loaded.tasks.some((t) => t.id === "t-review") &&
        loaded.tasks.some((t) => t.id === "t-done-3") &&
        loaded.tasks.some((t) => t.id === "t-done-2"),
      JSON.stringify({ jobs: loaded.jobs.map((j) => j.id), tasks: loaded.tasks.map((t) => t.id) }),
    );
    check(
      "externalKey 大小写无关防重：未终态（含 ready_for_review）命中占用，已终态（completed）自动释放",
      taskStore.findActiveByExternalKey("  proj-101 ")?.job?.id === "job-active" &&
        taskStore.findActiveByExternalKey("issue-88")?.task?.id === "t-review" &&
        taskStore.findActiveByExternalKey("done-3") === null,
    );
    check(
      "listActiveByProjectRoot(onlyRunning) 仅返回 running/waiting_input，不误把 ready_for_review 算作写冲突",
      taskStore.listActiveByProjectRoot(join(tempRoot, "repo-a")).length === 2 &&
        taskStore.listActiveByProjectRoot(join(tempRoot, "repo-a"), { onlyRunning: true }).length === 1 &&
        taskStore.listActiveByProjectRoot(join(tempRoot, "repo-a"), { onlyRunning: true })[0].id === "t-2",
    );
    check(
      "isOrchestratorSession / hasAwaitingCallbackChildren / listActiveByOriginSession 索引准确",
      taskStore.isOrchestratorSession("orch-1") === true &&
        taskStore.isOrchestratorSession("orch-done-3") === false &&
        taskStore.hasAwaitingCallbackChildren("orch-1") === true &&
        taskStore.hasAwaitingCallbackChildren("orch-2") === false &&
        taskStore.listActiveByOriginSession("orch-1", { onlyRunning: true }).length === 1,
    );

    // 4c. AssistantInboxStore v1（dedupeKey 原地更新、告警自动消解、200 条归档裁剪）
    const inboxStore = new AssistantInboxStore(tempRoot, { maxArchivedItems: 2 });
    const firstAlert = inboxStore.upsertByDedupeKey({
      dedupeKey: "task:t-2:alert",
      kind: "task_attention",
      severity: "warning",
      title: "等待输入确认",
      summary: "第一次阻塞",
      taskId: "t-2",
      jobId: "job-active",
      sessionId: "orch-1",
      workerSessionId: "worker-s2",
    });
    inboxStore.markRead(firstAlert.id);
    inboxStore.setArchived(firstAlert.id, true);
    const updatedAlert = inboxStore.upsertByDedupeKey({
      dedupeKey: "task:t-2:alert",
      kind: "task_attention",
      severity: "error",
      title: "等待输入确认（重试）",
      summary: "第二次阻塞",
      taskId: "t-2",
      jobId: "job-active",
    });
    check(
      "AssistantInboxStore.upsertByDedupeKey 原地复用 ID 更新摘要并重置 unread=true, archived=false",
      updatedAlert.id === firstAlert.id &&
        updatedAlert.unread === true &&
        updatedAlert.archived === false &&
        updatedAlert.severity === "error" &&
        updatedAlert.summary === "第二次阻塞" &&
        inboxStore.list().length === 1,
      JSON.stringify(updatedAlert),
    );

    inboxStore.upsertByDedupeKey({
      dedupeKey: "job:job-active:attention",
      kind: "task_attention",
      severity: "warning",
      title: "任务单阻塞",
      summary: "步骤 s2 阻塞",
      jobId: "job-active",
    });
    const resolvedCount = inboxStore.resolveTaskAlerts("t-2", {
      jobId: "job-active",
      resolveJobAttention: true,
    });
    check(
      "resolveTaskAlerts 自动归档并消解关联 task 与 job 的阻塞卡片",
      resolvedCount === 2 &&
        inboxStore.listActive().length === 0 &&
        inboxStore.listArchived().every((item) => !item.unread && item.archived),
    );

    // 写入多条已归档条目验证裁剪上限
    for (let i = 0; i < 4; i += 1) {
      const it = inboxStore.upsertByDedupeKey({
        dedupeKey: `arch:${i}`,
        kind: "schedule_report",
        severity: "info",
        title: `归档报告 ${i}`,
        summary: "s",
        now: now + 1000 + i * 100,
      });
      inboxStore.setArchived(it.id, true);
    }
    inboxStore.upsertByDedupeKey({
      dedupeKey: "active:keep",
      kind: "task_completed",
      severity: "info",
      title: "待验收卡片",
      summary: "s",
    });
    check(
      "AssistantInboxStore 保留全部未归档项并裁剪超限的已归档项",
      inboxStore.listActive().length === 1 && inboxStore.listArchived().length === 2,
      JSON.stringify({
        active: inboxStore.listActive().map((x) => x.dedupeKey),
        archived: inboxStore.listArchived().map((x) => x.dedupeKey),
      }),
    );

    // 4d. AssistantScheduleStore v2（不兼容旧版 v1、移除 template）
    const scheduleStore = new AssistantScheduleStore(tempRoot);
    writeFileSync(
      scheduleStore.filePath,
      JSON.stringify({ version: 1, schedules: [{ id: "s-old", name: "n", cron: "0 9 * * *", prompt: "p" }] }),
      "utf8",
    );
    check("AssistantScheduleStore 遇到旧版 v1 回落空列表", scheduleStore.list().length === 0);
    scheduleStore.upsert({
      id: "patrol-1",
      name: "定时巡检",
      cron: "*/30 * * * *",
      notifyOn: "alert-only",
      prompt: "巡检构建状态",
      enabled: true,
      timeoutMs: 60_000,
      missedPolicy: "skip",
    });
    check(
      "AssistantScheduleStore v2 正常持久化与删除",
      scheduleStore.get("patrol-1")?.notifyOn === "alert-only" &&
        scheduleStore.delete("patrol-1") &&
        scheduleStore.list().length === 0,
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

/* ------------------------- 5. PiWebClient 鉴权与熔断 ------------------------- */
{
  const calls = [];
  const client = new PiWebClient({
    getBaseUrl: () => "http://127.0.0.1:30141",
    getSessionCookie: async () => "stale-cookie",
    getPassword: () => "pw-good",
    fetchImpl: async (_url, init) => {
      const headers = init?.headers ?? {};
      calls.push(headers);
      if (headers.Cookie) return Response.json({ error: "expired" }, { status: 401 });
      if (headers.Authorization === `Basic ${Buffer.from("pi:pw-good", "utf8").toString("base64")}`) {
        return Response.json({ runningSessionIds: [], awaitingInputSessionIds: [], subagentsActiveSessionIds: [] });
      }
      return Response.json({ error: "unauthorized" }, { status: 401 });
    },
  });
  const r1 = await client.getRunningSnapshot();
  const r2 = await client.getRunningSnapshot();
  check(
    "PiWebClient 过期 Cookie 401 自动单次切 Basic Auth 重试成功，后续跳过失效 Cookie",
    r1.ok && r2.ok && !client.isAuthCircuitOpen() && calls.length === 3,
  );

  let badCalls = 0;
  const badClient = new PiWebClient({
    getBaseUrl: () => "http://127.0.0.1:30141",
    getSessionCookie: async () => null,
    getPassword: () => "pw-wrong",
    fetchImpl: async () => {
      badCalls += 1;
      return Response.json({ error: "too many" }, { status: 429 });
    },
  });
  const b1 = await badClient.listModels();
  const b2 = await badClient.listModels();
  check(
    "PiWebClient 收到 429 立即熔断停请求，resetAuthCircuit 后恢复",
    !b1.ok && b1.circuitOpen === true && !b2.ok && badCalls === 1,
  );
  badClient.resetAuthCircuit();
  check("resetAuthCircuit 恢复熔断状态", !badClient.isAuthCircuitOpen());
}

/* ------------------------- 6. 退出确认文案（含活跃 Job） ------------------------- */
{
  const q0 = buildQuitConfirmPrompt({ activeJobs: 0, activeWorkers: 0, activeSchedules: 0, serverManaged: true });
  const q1 = buildQuitConfirmPrompt({ activeJobs: 1, activeWorkers: 2, activeSchedules: 1, serverManaged: true });
  check(
    "buildQuitConfirmPrompt 统计活跃编排任务单、托管执行会话与定时任务",
    q0 === null &&
      q1?.message.includes("仍有 4 个任务正在运行") &&
      q1?.detail.includes("1 个运行中编排任务单") &&
      q1?.detail.includes("2 个托管执行会话") &&
      q1?.detail.includes("1 个正在执行的定时任务"),
    JSON.stringify(q1),
  );
}

if (failed) process.exit(1);
console.log("M1 通用任务编排数据模型、护栏与存储检查通过");
