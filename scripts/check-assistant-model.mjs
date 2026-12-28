#!/usr/bin/env node
/**
 * PLAN-05 Phase 1 助手底座回归检查：
 *  - types.ts：默认设置、旧配置兼容、非法枚举回落、maxAutoTurns 钳制、model: null 清除、
 *              环境变量禁用、APPEND_SYSTEM.md < 1024 UTF-8 字节与三档权限文案；
 *  - stores.ts：assistant-state.json 原子写、坏 JSON 容错、patch 合并；
 *  - pi-web-client.ts：Cookie 优先、Basic Auth 固定用户名 "pi"、无 Origin/Sec-Fetch-Site、
 *                      401/429 立即熔断停请求与 resetAuthCircuit 恢复；
 *  - assistant-service.ts：确定性三步初始化顺序（落盘 → ensure_session → project-trust）、
 *                          404 重建、忙态延迟热同步、401 降级、环境变量禁用零副作用。
 *
 *   npm run check:assistant-model
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ASSISTANT_CALLBACK_MARKER,
  DEFAULT_ASSISTANT_DISPLAY_NAME,
  DEFAULT_ASSISTANT_SETTINGS,
  L1_MEMORY_MAX_BYTES,
  ToolApprovalRegistry,
  assistantControlFilePath,
  assistantExcludedRoots,
  assistantTasksGeneralDir,
  assistantWorkspaceDir,
  buildAppendSystemPrompt,
  buildAssistantPiSettings,
  buildL1MemoryInjection,
  classifyShellCommandRisk,
  evaluateToolCallGuard,
  hashCanonicalArgs,
  hashPromptText,
  isAssistantDisabledByEnv,
  isAssistantMemoryPath,
  isProtectedPiPath,
  normalizeAssistantDisplayName,
  normalizeAssistantSettings,
  resolveWorkerDirectory,
  searchMemoryDocuments,
  truncateUtf8ByLineBoundary,
} from "../src/main/assistant/types.ts";
import { ASSISTANT_EXTENSION_FILENAME, buildAssistantExtensionSource } from "../src/main/assistant/extension-template.ts";
import { AssistantStateStore } from "../src/main/assistant/stores.ts";
import { PiWebClient } from "../src/main/assistant/pi-web-client.ts";
import { AssistantService } from "../src/main/assistant/assistant-service.ts";

let failed = 0;
function check(label, ok, detail = "") {
  console.log(`${ok ? "✓" : "✗"} ${label}${ok || !detail ? "" : ` → ${detail}`}`);
  if (!ok) failed += 1;
}

/* ------------------------- 1. 配置规范化与提示词 ------------------------- */
check("默认助手关闭且权限为 smart", DEFAULT_ASSISTANT_SETTINGS.enabled === false && DEFAULT_ASSISTANT_SETTINGS.permissionMode === "smart");
check("默认称呼为「助手」", DEFAULT_ASSISTANT_SETTINGS.displayName === DEFAULT_ASSISTANT_DISPLAY_NAME);

const fromOld = normalizeAssistantSettings(undefined);
check("旧配置缺失 assistant 字段时合并默认值", fromOld.enabled === false && fromOld.maxAutoTurns === 5 && fromOld.hideAssistantInNormalTabs === true && fromOld.builtinMemoryEnabled === true);

const invalid = normalizeAssistantSettings({
  displayName: "   \n\t  ",
  permissionMode: "danger",
  workerNotifyMode: "loud",
  maxAutoTurns: 999,
  model: { provider: "openai", modelId: "" },
});
check(
  "非法值安全回落且 maxAutoTurns 钳制到 [1,20]",
  invalid.displayName === "助手" &&
    invalid.permissionMode === "smart" &&
    invalid.workerNotifyMode === "alerts-only" &&
    invalid.maxAutoTurns === 20 &&
    invalid.model === null,
  JSON.stringify(invalid),
);

const withModel = normalizeAssistantSettings({
  model: { provider: "anthropic", modelId: "claude-sonnet-4", thinkingLevel: "high" },
  maxAutoTurns: 0,
});
check(
  "自定义模型保留且 maxAutoTurns 下界钳制到 1",
  withModel.model?.provider === "anthropic" &&
    withModel.model?.modelId === "claude-sonnet-4" &&
    withModel.model?.thinkingLevel === "high" &&
    withModel.maxAutoTurns === 1,
);

const cleared = normalizeAssistantSettings({ model: null }, withModel);
check("model: null 显式清除为跟随默认", cleared.model === null);
const kept = normalizeAssistantSettings({ displayName: "小管家" }, withModel);
check("model: undefined 保留已有自定义模型", kept.model?.modelId === "claude-sonnet-4" && kept.displayName === "小管家");

const longName = normalizeAssistantDisplayName("一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳");
check("自定义称呼截断至 24 字", Array.from(longName).length === 24);

check("环境变量 PI_WEB_DESKTOP_DISABLE_ASSISTANT=1 检测", isAssistantDisabledByEnv({ PI_WEB_DESKTOP_DISABLE_ASSISTANT: "1" }) && !isAssistantDisabledByEnv({ PI_WEB_DESKTOP_DISABLE_ASSISTANT: "0" }));

for (const mode of ["auto", "smart", "ask"]) {
  const md = buildAppendSystemPrompt({
    ...DEFAULT_ASSISTANT_SETTINGS,
    displayName: "一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯",
    permissionMode: mode,
  });
  const bytes = Buffer.byteLength(md, "utf8");
  check(
    `APPEND_SYSTEM.md (${mode}) 包含权限标识、核心工具引导且 < 1024 UTF-8 字节`,
    bytes < 1024 &&
      md.includes(`权限模式(${mode})`) &&
      md.includes("worker_create") &&
      md.includes("worker_open_tab"),
    `bytes=${bytes}`,
  );
}

check(
  "buildAssistantPiSettings：跟随默认为空对象，指定模型写出字段",
  Object.keys(buildAssistantPiSettings(DEFAULT_ASSISTANT_SETTINGS)).length === 0 &&
    buildAssistantPiSettings(withModel).defaultProvider === "anthropic" &&
    buildAssistantPiSettings(withModel).defaultModel === "claude-sonnet-4" &&
    buildAssistantPiSettings(withModel).defaultThinkingLevel === "high",
);

const excl = assistantExcludedRoots("D:\\data");
check(
  "excludedRoots 精确包含 assistant-workspace 与 assistant-tasks/general",
  excl.length === 2 &&
    excl[0] === assistantWorkspaceDir("D:\\data") &&
    excl[1] === assistantTasksGeneralDir("D:\\data"),
);

/* ------------------------- 2. AssistantStateStore 原子持久化 ------------------------- */
const tempRoot = mkdtempSync(join(tmpdir(), "pi-web-desktop-assistant-"));
try {
  const store = new AssistantStateStore(tempRoot);
  check("初始缺失文件时安全返回默认状态", store.load().version === 1 && store.load().mainSessionId === null && store.load().workspaceTrusted === false);
  store.save({ version: 1, mainSessionId: "s-123", workspaceTrusted: true });
  const reloaded = store.load();
  check("原子写落盘后可完整恢复", reloaded.mainSessionId === "s-123" && reloaded.workspaceTrusted === true && !existsSync(`${store.filePath}.tmp`));
  store.patch({ workspaceTrusted: false });
  check("patch 保留 mainSessionId 并更新字段", store.load().mainSessionId === "s-123" && store.load().workspaceTrusted === false);
  writeFileSync(store.filePath, "{bad json", "utf8");
  check("损坏 JSON 安全回落默认状态", store.load().mainSessionId === null && store.load().workspaceTrusted === false);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}

/* ------------------------- 3. PiWebClient 鉴权与 401/429 熔断 ------------------------- */
{
  const seen = [];
  const client = new PiWebClient({
    getBaseUrl: () => "http://127.0.0.1:30141",
    getSessionCookie: async () => "cookie-token-xyz",
    getPassword: () => "secret-pass",
    fetchImpl: async (url, init) => {
      seen.push({ url, headers: init?.headers ?? {} });
      return Response.json({
        modelList: [{ id: "m1", name: "Model 1", provider: "openai", providerName: "OpenAI" }],
        defaultModel: { provider: "openai", modelId: "m1" },
        defaultThinkingLevel: "medium",
        thinkingLevels: { "openai:m1": ["low", "medium", "high"] },
      });
    },
  });
  const modelsRes = await client.listModels();
  check(
    "Cookie 优先于 Basic Auth 且不发送 Origin / Sec-Fetch-Site",
    modelsRes.ok &&
      modelsRes.data?.models.length === 1 &&
      modelsRes.data?.models[0].thinkingLevels.join(",") === "low,medium,high" &&
      seen[0].headers.Cookie === "pi_web_session=cookie-token-xyz" &&
      !seen[0].headers.Authorization &&
      !seen[0].headers.Origin &&
      !seen[0].headers["Sec-Fetch-Site"],
    JSON.stringify({ headers: seen[0]?.headers, data: modelsRes.data }),
  );
}

{
  const seen = [];
  let tripped = 0;
  let statusCode = 401;
  const client = new PiWebClient({
    getBaseUrl: () => "http://127.0.0.1:30141",
    getSessionCookie: async () => null,
    getPassword: () => "pw123456",
    onAuthCircuitOpen: () => { tripped += 1; },
    fetchImpl: async (url, init) => {
      seen.push({ url, headers: init?.headers ?? {} });
      return Response.json({ error: "unauthorized" }, { status: statusCode });
    },
  });
  const first = await client.listModels();
  const second = await client.listModels();
  const expectedAuth = `Basic ${Buffer.from("pi:pw123456", "utf8").toString("base64")}`;
  check(
    "无 Cookie 时回退 Basic Auth 且用户名固定为 pi",
    seen[0].headers.Authorization === expectedAuth,
    JSON.stringify(seen[0].headers),
  );
  check(
    "收到 401 立即熔断，后续请求不再发网络",
    !first.ok && first.circuitOpen === true && !second.ok && second.circuitOpen === true && seen.length === 1 && tripped === 1,
    `calls=${seen.length} tripped=${tripped}`,
  );
  client.resetAuthCircuit();
  statusCode = 429;
  const third = await client.getProjectTrust("D:\\ws");
  const fourth = await client.getProjectTrust("D:\\ws");
  check(
    "resetAuthCircuit 后恢复，收到 429 再次立即熔断",
    !third.ok && third.status === 429 && !fourth.ok && fourth.circuitOpen === true && seen.length === 2 && tripped === 2,
    `calls=${seen.length} tripped=${tripped}`,
  );
}

/* ------------------------- 4. AssistantService 三步初始化与热同步 ------------------------- */
{
  const dir = mkdtempSync(join(tmpdir(), "pi-web-desktop-asvc-"));
  try {
    // 4a. 环境变量禁用：零目录创建、零请求
    let envCalls = 0;
    const disabledSvc = new AssistantService({
      dataDir: dir,
      client: new PiWebClient({
        getBaseUrl: () => "http://127.0.0.1:30141",
        fetchImpl: async () => { envCalls += 1; return Response.json({}); },
      }),
      getSettings: () => ({ ...DEFAULT_ASSISTANT_SETTINGS, enabled: true }),
      env: { PI_WEB_DESKTOP_DISABLE_ASSISTANT: "1" },
    });
    const dst = await disabledSvc.ensureReady();
    check(
      "PI_WEB_DESKTOP_DISABLE_ASSISTANT=1 时零目录创建、零网络请求",
      !dst.enabled && dst.disabledByEnv && envCalls === 0 && !existsSync(assistantWorkspaceDir(dir)),
    );
    disabledSvc.dispose();

    // 4b. 正常三步初始化时序（落盘 → validateCwd → get_trust → post_trust，无未落盘 ID）
    const order = [];
    let settings = { ...DEFAULT_ASSISTANT_SETTINGS, enabled: true, displayName: "星辰" };
    let trusted = false;
    let busy = false;
    const diskSessions = new Map();
    let modelsAllowed = false;
    const client = new PiWebClient({
      getBaseUrl: () => "http://127.0.0.1:30141",
      fetchImpl: async (url, init) => {
        const u = new URL(url);
        const method = (init?.method || "GET").toUpperCase();
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (method === "POST" && u.pathname === "/api/cwd/validate") {
          order.push({
            step: "validate_cwd",
            hasPromptFile: existsSync(join(assistantWorkspaceDir(dir), ".pi", "APPEND_SYSTEM.md")),
            hasSettingsFile: existsSync(join(assistantWorkspaceDir(dir), ".pi", "settings.json")),
          });
          modelsAllowed = true;
          return Response.json({
            success: true,
            cwd: body?.cwd,
            projectRoot: body?.cwd,
            projectKey: body?.cwd,
          });
        }
        if (method === "GET" && u.pathname === "/api/models") {
          order.push({ step: "get_models", hasCwd: Boolean(u.searchParams.get("cwd")), allowed: modelsAllowed });
          if (!modelsAllowed || !u.searchParams.get("cwd")) {
            return Response.json({ error: "Access denied" }, { status: 403 });
          }
          return Response.json({
            modelList: [{ id: "gpt-5", name: "GPT-5", provider: "openai", providerName: "OpenAI" }],
            defaultModel: { provider: "openai", modelId: "gpt-5" },
            defaultThinkingLevel: "medium",
            thinkingLevels: { "openai:gpt-5": ["low", "medium", "high"] },
          });
        }
        if (method === "GET" && u.pathname.startsWith("/api/sessions/")) {
          const sid = decodeURIComponent(u.pathname.slice("/api/sessions/".length));
          const info = diskSessions.get(sid);
          order.push({ step: `check_session:${sid}`, exists: Boolean(info) });
          if (!info) {
            return Response.json({ error: "Not found" }, { status: 404 });
          }
          return Response.json({ id: sid, info });
        }
        if (method === "GET" && u.pathname === "/api/project-trust") {
          order.push({ step: "get_trust" });
          return Response.json({ requiresTrust: true, trusted });
        }
        if (method === "POST" && u.pathname === "/api/project-trust") {
          order.push({ step: "post_trust" });
          trusted = true;
          return Response.json({ trusted: true });
        }
        if (method === "GET" && u.pathname.startsWith("/api/agent/")) {
          order.push({ step: "get_agent", busy });
          return Response.json({ running: true, state: { isStreaming: busy, isPromptRunning: false, messageCount: 0 } });
        }
        if (method === "POST" && u.pathname.startsWith("/api/agent/")) {
          const sid = decodeURIComponent(u.pathname.slice("/api/agent/".length));
          if (sid === "stale-id") {
            order.push({ step: "cmd_404" });
            return Response.json({ error: "Session not found" }, { status: 404 });
          }
          order.push({ step: `cmd:${body?.type}:${sid}` });
          return Response.json({ success: true, data: { isStreaming: false } });
        }
        return Response.json({});
      },
    });
    const svc = new AssistantService({
      dataDir: dir,
      client,
      getSettings: () => settings,
      env: {},
      busyRetryMs: 40,
    });
    const st = await svc.ensureReady();
    const steps = order.map((o) => o.step);
    check(
      "三步初始化严格按 落盘 → validateCwd → get_trust → post_trust 执行（无幽灵会话）",
      st.ready &&
        st.workspaceTrusted &&
        st.mainSessionId === null &&
        order[0].step === "validate_cwd" &&
        order[0].hasPromptFile &&
        order[0].hasSettingsFile &&
        steps.indexOf("get_trust") > steps.indexOf("validate_cwd") &&
        steps.indexOf("post_trust") > steps.indexOf("get_trust"),
      JSON.stringify(order),
    );
    check(
      "APPEND_SYSTEM.md 已写入自定义称呼",
      readFileSync(join(assistantWorkspaceDir(dir), ".pi", "APPEND_SYSTEM.md"), "utf8").includes("星辰"),
    );
    check(
      "Phase 2：Step 1 同步生成 .pi/extensions/assistant-core.ts 与工作区外 assistant-control.json",
      existsSync(join(assistantWorkspaceDir(dir), ".pi", "extensions", ASSISTANT_EXTENSION_FILENAME)) &&
        existsSync(assistantControlFilePath(dir)) &&
        !existsSync(join(assistantWorkspaceDir(dir), "assistant-control.json")),
    );

    // 4b-2. listModels 遇 403 Access denied 自动 validateCwd 后重试成功
    order.length = 0;
    modelsAllowed = false;
    const catalog = await svc.listModels();
    check(
      "listModels() 携带 cwd，遇 403 自动 validateCwd 并重试返回模型列表",
      catalog.models.length === 1 &&
        catalog.models[0].modelId === "gpt-5" &&
        order.some((o) => o.step === "validate_cwd") &&
        order.filter((o) => o.step === "get_models").every((o) => o.hasCwd),
      JSON.stringify({ catalog, order }),
    );

    // 4b-3. bindMainSession 拒绝跨目录(starter)、旁聊(side)与未落盘(transient)，仅绑定 assistant-workspace 主会话
    order.length = 0;
    const wsDir = assistantWorkspaceDir(dir);
    diskSessions.set("sess-starter", { cwd: "C:\\Users\\demo\\pi-cwd\\starter", projectRoot: "C:\\Users\\demo\\pi-cwd\\starter", transient: false });
    diskSessions.set("sess-side-early", { cwd: wsDir, projectRoot: wsDir, transient: false, relation: { kind: "side" } });
    diskSessions.set("sess-transient", { cwd: wsDir, projectRoot: wsDir, transient: true });
    diskSessions.set("sess-main-1", { cwd: wsDir, projectRoot: wsDir, transient: false });
    await svc.bindMainSession("sess-starter");
    await svc.bindMainSession("sess-side-early");
    await svc.bindMainSession("sess-transient");
    check(
      "bindMainSession 拒绝跨目录/旁聊/transient 会话",
      svc.status().mainSessionId === null && svc.store.load().mainSessionId === null,
      JSON.stringify({ st: svc.status(), order }),
    );
    await svc.bindMainSession("sess-main-1");
    await svc.bindMainSession("sess-side-2");
    check(
      "bindMainSession 首次绑定并开启自动压缩，后续旁聊不覆盖 mainSessionId",
      svc.status().mainSessionId === "sess-main-1" &&
        svc.store.load().mainSessionId === "sess-main-1" &&
        order.some((o) => o.step === "cmd:set_auto_compaction:sess-main-1") &&
        !order.some((o) => String(o.step).includes("sess-side-2")),
      JSON.stringify({ st: svc.status(), order }),
    );

    // 4b-4. sidebarScopeForSession 返回托管 Worker 所在任务组文件夹 scope
    svc.taskStore.upsert({
      id: "task-scope-1",
      title: "通用任务",
      goal: "g",
      sessionId: "sess-worker-1",
      cwd: svc.tasksGeneralDir,
      groupKind: "general",
      groupRoot: svc.tasksGeneralDir,
      groupLabel: "助手任务 · 通用",
      status: "running",
      autoTurns: 0,
      maxAutoTurns: 5,
      lastKnownLeafId: null,
      assistantPromptHashes: [],
      adoptedFromManual: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const wScope = svc.sidebarScopeForSession("sess-worker-1");
    check(
      "sidebarScopeForSession 为托管 Worker 返回 folder scope，对未知会话返回 null",
      wScope?.mode === "folder" &&
        wScope.folderRoot === svc.tasksGeneralDir &&
        wScope.folderName === "助手任务 · 通用" &&
        svc.sidebarScopeForSession("unknown-sess") === null,
      JSON.stringify(wScope),
    );

    // 4c. 忙态下变更设置 → 挂起热同步，待空闲后执行 reload + set_session_name + set_model
    order.length = 0;
    busy = true;
    const prev = { ...settings };
    settings = {
      ...settings,
      displayName: "领航",
      permissionMode: "ask",
      model: { provider: "openai", modelId: "gpt-5", thinkingLevel: "high" },
    };
    await svc.onSettingsChanged(settings, prev);
    check(
      "主对话正忙时不立即 reload，避免打断当前轮次",
      !order.some((o) => String(o.step).startsWith("cmd:reload")),
      JSON.stringify(order),
    );
    busy = false;
    await new Promise((r) => setTimeout(r, 120));
    const afterSteps = order.map((o) => o.step);
    check(
      "主对话空闲后自动补执行 reload / set_session_name / set_model / set_thinking_level",
      afterSteps.includes("cmd:reload:sess-main-1") &&
        afterSteps.includes("cmd:set_session_name:sess-main-1") &&
        afterSteps.includes("cmd:set_model:sess-main-1") &&
        afterSteps.includes("cmd:set_thinking_level:sess-main-1"),
      JSON.stringify(afterSteps),
    );

    // 4d. 落盘状态里残留未落盘/已删除/transient/跨目录会话 → 清空为 null，等首轮对话重新绑定
    order.length = 0;
    svc.store.patch({ mainSessionId: "stale-id" });
    const stCleared = await svc.ensureReady();
    check(
      "残留的未落盘/已删除 mainSessionId (404) 自动清空为 null 且助手保持 ready",
      stCleared.ready &&
        stCleared.mainSessionId === null &&
        svc.store.load().mainSessionId === null &&
        order.some((o) => o.step === "check_session:stale-id"),
      JSON.stringify({ stCleared, order }),
    );
    svc.store.patch({ mainSessionId: "sess-transient" });
    const stTransient = await svc.ensureReady();
    check(
      "info.transient === true 视为未落盘并自动清空 mainSessionId",
      stTransient.ready && stTransient.mainSessionId === null && svc.store.load().mainSessionId === null,
      JSON.stringify(stTransient),
    );
    svc.store.patch({ mainSessionId: "sess-starter" });
    const stStarter = await svc.ensureReady();
    check(
      "残留跨目录(starter) mainSessionId 自动清空为 null",
      stStarter.ready && stStarter.mainSessionId === null && svc.store.load().mainSessionId === null,
      JSON.stringify(stStarter),
    );
    svc.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/* ------------------------- 5. 401 鉴权失败安全降级 ------------------------- */
{
  const dir = mkdtempSync(join(tmpdir(), "pi-web-desktop-asvc-401-"));
  try {
    const verdicts = [];
    const client = new PiWebClient({
      getBaseUrl: () => "http://127.0.0.1:30141",
      fetchImpl: async () => Response.json({ error: "unauthorized" }, { status: 401 }),
    });
    const svc = new AssistantService({
      dataDir: dir,
      client,
      getSettings: () => ({ ...DEFAULT_ASSISTANT_SETTINGS, enabled: true }),
      env: {},
      onCompat: (v) => verdicts.push(v),
    });
    const st = await svc.ensureReady();
    check(
      "401 时安全降级并上报 compat degraded",
      st.degraded && !st.ready && verdicts.at(-1)?.level === "degraded",
      JSON.stringify({ st, last: verdicts.at(-1) }),
    );
    svc.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/* ------------------------- 6. Phase 2 权限护栏、跨轮次确认、L1 记忆与目录归属 ------------------------- */
{
  const ws = join(tmpdir(), "pi-guard-ws");

  // 6a. .pi/** 全模式写拦截（含相对路径与 memory/../.pi 穿越）
  for (const mode of ["auto", "smart", "ask"]) {
    const absDeny = evaluateToolCallGuard({
      permissionMode: mode,
      toolName: "write",
      input: { path: join(ws, ".pi", "extensions", "assistant-core.ts") },
      workspaceDir: ws,
    });
    const relDeny = evaluateToolCallGuard({
      permissionMode: mode,
      toolName: "edit",
      input: { path: "memory/../.pi/APPEND_SYSTEM.md" },
      workspaceDir: ws,
      cwd: ws,
    });
    check(
      `模式 ${mode} 下禁止 write/edit .pi/**（含路径穿越）`,
      absDeny.action === "deny" && relDeny.action === "deny",
      JSON.stringify({ absDeny, relDeny }),
    );
  }

  // 6b. auto / smart 保留全量内置工具
  for (const mode of ["auto", "smart"]) {
    const allowBash = evaluateToolCallGuard({
      permissionMode: mode,
      toolName: "bash",
      input: { command: "echo hi" },
      workspaceDir: ws,
    });
    const allowWrite = evaluateToolCallGuard({
      permissionMode: mode,
      toolName: "write",
      input: { path: join(tmpdir(), "outside.txt") },
      workspaceDir: ws,
    });
    const allowWorker = evaluateToolCallGuard({
      permissionMode: mode,
      toolName: "worker_create",
      input: { title: "t" },
      workspaceDir: ws,
    });
    check(
      `模式 ${mode} 保留内置工具与自定义工具灵活性`,
      allowBash.action === "allow" && allowWrite.action === "allow" && allowWorker.action === "allow",
    );
  }

  // 6b-2. Phase 4A smart 模式高危破坏性命令硬升级为 require_approval（auto 仍直接放行）
  const destructiveCmds = [
    "git push origin main --force",
    "git push -f origin feat",
    "git push origin +main",
    "git push origin +HEAD:main",
    "git push --force-with-lease=refs/heads/main origin main",
    "git push --mirror",
    "git push --all",
    "git -C E:\\repo push --force origin main",
    "git -C E:\\repo reset --hard HEAD~1",
    "git reset --hard HEAD~1",
    "git checkout .",
    "git clean -fd",
    "git branch -D release",
    "git stash drop",
    "find . -name '*.tmp' -delete",
    "rm -rf ./dist",
    "rm -Rf ./dist",
    "rm -f *",
    "rm -Recurse -Force ./dist",
    "del -Recurse -Force ./dist",
    "Remove-Item -Path ./build -Recurse -Force",
    "del /s /q temp.log",
    "rmdir /s /q out",
    "echo hacked > .pi/settings.json",
    "npm publish",
    "reg delete HKCU\\Software\\Test /f",
  ];
  check(
    "Phase 4A：smart 模式将高危破坏性 Shell 命令升级为 require_approval（含 git -C 与 PowerShell 别名），且跨段不误判",
    destructiveCmds.every(
      (command) =>
        classifyShellCommandRisk(command).risk === "destructive" &&
        evaluateToolCallGuard({
          permissionMode: "smart",
          toolName: "bash",
          input: { command },
          workspaceDir: ws,
        }).action === "require_approval",
    ) &&
      evaluateToolCallGuard({
        permissionMode: "smart",
        toolName: "bash",
        input: { command: "npm test && git commit -m 'ok'" },
        workspaceDir: ws,
      }).action === "allow" &&
      evaluateToolCallGuard({
        permissionMode: "smart",
        toolName: "bash",
        input: { command: "git push origin main && tail -f app.log" },
        workspaceDir: ws,
      }).action === "allow" &&
      evaluateToolCallGuard({
        permissionMode: "auto",
        toolName: "bash",
        input: { command: "rm -rf ./dist" },
        workspaceDir: ws,
      }).action === "allow",
  );

  // 6c. ask 严格拦截受控工具、非只读/带拼接/子表达式的 shell 工具与 memory/ 外写操作，免批放行单条纯只读探测命令
  const readonlyCmds = [
    "ls",
    "ls -la src",
    "dir",
    "git status",
    "git -P status",
    "git --no-pager log -n 3",
    "git -C E:\\repo status",
    "git log -n 5 --oneline",
    "git diff HEAD~1",
    "git branch -a",
    "Get-ChildItem src/main",
    "rg classifyShellCommandRisk src/main",
    "node -v",
    "pi --version",
  ];
  const nonReadonlyInAsk = [
    "npm test",
    "git commit -m 'msg'",
    "git branch new-feature",
    "ls && rm a.txt",
    "git status; whoami",
    "ls | sh",
    "git diff > out.patch",
    "echo $(whoami)",
    "dir (node -e 'process.exit(0)')",
    "Get-ChildItem @(Set-Content a.txt 1)",
    "git status (Remove-Item a.txt)",
    "rg --pre sh pattern src",
    "rg --hostname-bin sh pattern src",
    "git diff --ext-diff",
    "git -c core.pager=sh status",
  ];
  check(
    "ask 模式拦截受控工具、常规/拼接 Shell 命令与工作区外 write，免批放行单条纯只读探测命令",
    evaluateToolCallGuard({ permissionMode: "ask", toolName: "worker_create", input: {}, workspaceDir: ws }).action === "require_approval" &&
      evaluateToolCallGuard({ permissionMode: "ask", toolName: "worker_complete", input: { taskId: "t1" }, workspaceDir: ws }).action === "require_approval" &&
      evaluateToolCallGuard({ permissionMode: "ask", toolName: "schedule_upsert", input: {}, workspaceDir: ws }).action === "require_approval" &&
      evaluateToolCallGuard({ permissionMode: "ask", toolName: "write", input: { path: join(tmpdir(), "out.txt") }, workspaceDir: ws }).action === "require_approval" &&
      readonlyCmds.every(
        (command) =>
          classifyShellCommandRisk(command).risk === "readonly" &&
          evaluateToolCallGuard({
            permissionMode: "ask",
            toolName: "bash",
            input: { command },
            workspaceDir: ws,
          }).action === "allow",
      ) &&
      nonReadonlyInAsk.every(
        (command) =>
          evaluateToolCallGuard({
            permissionMode: "ask",
            toolName: "bash",
            input: { command },
            workspaceDir: ws,
          }).action === "require_approval",
      ),
  );
  check(
    "ask 模式放行 memory/ 内写入与只读工具",
    evaluateToolCallGuard({ permissionMode: "ask", toolName: "write", input: { path: join(ws, "memory", "notes", "a.md") }, workspaceDir: ws }).action === "allow" &&
      evaluateToolCallGuard({ permissionMode: "ask", toolName: "memory_write", input: { path: "MEMORY.md" }, workspaceDir: ws }).action === "allow" &&
      evaluateToolCallGuard({ permissionMode: "ask", toolName: "read", input: { path: "a.txt" }, workspaceDir: ws }).action === "allow" &&
      evaluateToolCallGuard({ permissionMode: "ask", toolName: "worker_open_tab", input: { sessionId: "s1" }, workspaceDir: ws }).action === "allow",
  );

  // 6d. ToolApprovalRegistry：防同轮自批、忽略回调轮次、防参数篡改、一次性核销、TTL 过期
  const reg = new ToolApprovalRegistry({ ttlMs: 5_000 });
  const now = 1_000_000;
  reg.recordUserTurn("s1", "帮我跑测试");
  const argsHash = hashCanonicalArgs("bash", { command: "npm test", timeout: 10 });
  const reorderedHash = hashCanonicalArgs("bash", { timeout: 10, command: "npm test" });
  check("canonicalArgsHash 忽略对象键顺序", argsHash === reorderedHash);

  const firstTry = reg.checkOrIssue({ sessionId: "s1", toolName: "bash", canonicalArgsHash: argsHash, now });
  const sameTurnRetry = reg.checkOrIssue({ sessionId: "s1", toolName: "bash", canonicalArgsHash: argsHash, now: now + 100 });
  check(
    "ask 首次调用被拦，同轮次重试仍被拒绝（防自问自批）",
    !firstTry.allowed && !firstTry.sameTurnBlocked && !sameTurnRetry.allowed && sameTurnRetry.sameTurnBlocked,
  );
  reg.recordUserTurn("s1", `${ASSISTANT_CALLBACK_MARKER} 后台回调`);
  const afterCallback = reg.checkOrIssue({ sessionId: "s1", toolName: "bash", canonicalArgsHash: argsHash, now: now + 200 });
  check("后台回调消息不递增 userTurnSeq，不能核销待确认项", !afterCallback.allowed && afterCallback.sameTurnBlocked);

  reg.recordUserTurn("s1", "同意执行");
  const tamperedHash = hashCanonicalArgs("bash", { command: "rm -rf /" });
  const tampered = reg.checkOrIssue({ sessionId: "s1", toolName: "bash", canonicalArgsHash: tamperedHash, now: now + 300 });
  check("参数被篡改时重新进入待确认，不误放行", !tampered.allowed && !tampered.sameTurnBlocked);

  const approved = reg.checkOrIssue({ sessionId: "s1", toolName: "bash", canonicalArgsHash: argsHash, now: now + 400 });
  const reused = reg.checkOrIssue({ sessionId: "s1", toolName: "bash", canonicalArgsHash: argsHash, now: now + 500 });
  check("下一轮真实用户消息 + 原参数一次性核销，再次调用重新要求确认", approved.allowed && !reused.allowed);

  const expHash = hashCanonicalArgs("worker_create", { title: "expire" });
  reg.checkOrIssue({ sessionId: "s1", toolName: "worker_create", canonicalArgsHash: expHash, now });
  reg.recordUserTurn("s1", "太晚了才同意");
  const expired = reg.checkOrIssue({ sessionId: "s1", toolName: "worker_create", canonicalArgsHash: expHash, now: now + 6_000 });
  check("超过 TTL 的待确认项自动失效", !expired.allowed && !expired.sameTurnBlocked);

  // 6e. L1 记忆 2048 UTF-8 字节整行截断 + 过滤已完成待办 + 无中文乱码
  const longMem = Array.from({ length: 80 }, (_, i) => `长期偏好第${i + 1}条：喜欢简洁中文汇报与清晰结论`).join("\n");
  const scratch = "# 待办\n- [x] 已完成事项不要注入\n- [ ] 待跟进登录超时";
  const injected1 = buildL1MemoryInjection(longMem, scratch);
  const injected2 = buildL1MemoryInjection(longMem, scratch);
  const byteLen = Buffer.byteLength(injected1, "utf8");
  check(
    "L1 记忆 ≤ 2048 UTF-8 字节、无 replacement char 乱码且输出恒定",
    byteLen <= L1_MEMORY_MAX_BYTES && !injected1.includes("\uFFFD") && injected1 === injected2,
    `bytes=${byteLen}`,
  );
  const shortInjected = buildL1MemoryInjection("偏好简洁", scratch);
  check(
    "L1 记忆过滤掉已勾选的 - [x] SCRATCHPAD 行",
    !shortInjected.includes("已完成事项") && shortInjected.includes("待跟进登录超时"),
    shortInjected,
  );
  const singleLongLine = truncateUtf8ByLineBoundary("中文".repeat(500), 64, "...");
  check(
    "单行超限时按码点裁剪且不超字节预算、无乱码",
    singleLongLine.truncated &&
      Buffer.byteLength(singleLongLine.text, "utf8") <= 64 &&
      !singleLongLine.text.includes("\uFFFD"),
    `bytes=${singleLongLine.byteLength}`,
  );

  // 6f. 三级目录归属
  const nowDate = new Date(2026, 11, 26);
  const repoDir = resolveWorkerDirectory({ dataDir: "D:\\data", groupKind: "repo", repoPath: "D:\\repo\\app" });
  const genDir = resolveWorkerDirectory({ dataDir: "D:\\data", groupKind: "general" });
  const grpDir = resolveWorkerDirectory({
    dataDir: "D:\\data",
    groupKind: "task-group",
    groupSlug: "../重构:支付?",
    title: "重构支付模块",
    now: nowDate,
  });
  check(
    "三级目录归属正确（repo / general / YYYYMMDD-slug 防穿越）",
    repoDir.groupKind === "repo" &&
      repoDir.cwd.endsWith("app") &&
      genDir.cwd === assistantTasksGeneralDir("D:\\data") &&
      genDir.groupLabel === "助手任务 · 通用" &&
      grpDir.groupKind === "task-group" &&
      grpDir.cwd.includes("20261226-") &&
      !grpDir.cwd.includes("?"),
    JSON.stringify({ repoDir, genDir, grpDir }),
  );

  // 6f-2. 展开型提示词指纹归一化（#session: 与 /skill: 展开前后哈希一致）
  const rawSessionRefPrompt = "请参考 [登录重构](#session:1111-2222) 继续补齐单测";
  const expandedSessionRefPrompt =
    '请参考 \n\n<session-reference id="1111-2222" title="登录重构" messages="6">\nUser: hi\n\nAssistant: ok\n</session-reference>\n\n 继续补齐单测';
  const rawSkillPrompt = "/skill:jira 查询我名下未关闭问题";
  const expandedSkillPrompt =
    '<skill name="jira" location="C:/Users/demo/.pi/skills/jira/SKILL.md">\nReferences are relative to C:/Users/demo/.pi/skills/jira.\n\n# Jira Skill\n</skill>\n\n查询我名下未关闭问题';
  check(
    "hashPromptText 对 #session: 与 /skill: 上游展开前后的文本生成相同指纹",
    hashPromptText(rawSessionRefPrompt) === hashPromptText(expandedSessionRefPrompt) &&
      hashPromptText(rawSkillPrompt) === hashPromptText(expandedSkillPrompt) &&
      hashPromptText(rawSessionRefPrompt) !== hashPromptText("完全不同的用户插话"),
  );

  // 6f-3. 软链接 / Windows Junction 防越界（memory/ 指向外部或 .pi 均拦截）
  const symDir = mkdtempSync(join(tmpdir(), "pi-web-desktop-symlink-"));
  try {
    const symWs = assistantWorkspaceDir(symDir);
    const outsideDir = join(symDir, "outside-secret");
    mkdirSync(join(symWs, ".pi", "extensions"), { recursive: true });
    mkdirSync(join(symWs, "memory"), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    let junctionSupported = true;
    try {
      const linkType = process.platform === "win32" ? "junction" : "dir";
      symlinkSync(join(symWs, ".pi"), join(symWs, "memory", "link-to-pi"), linkType);
      symlinkSync(outsideDir, join(symWs, "memory", "link-outside"), linkType);
    } catch {
      junctionSupported = false;
    }
    if (junctionSupported) {
      const viaLinkToPi = join(symWs, "memory", "link-to-pi", "APPEND_SYSTEM.md");
      const viaLinkOutside = join(symWs, "memory", "link-outside", "secret.md");
      check(
        "软链接 / Junction 防越界：memory/ 内指向 .pi 被识别为受保护路径，指向外部目录拒绝 memory 白名单放行",
        isProtectedPiPath(viaLinkToPi, symWs) === true &&
          isAssistantMemoryPath(viaLinkOutside, symWs) === false &&
          evaluateToolCallGuard({
            permissionMode: "auto",
            toolName: "write",
            input: { path: viaLinkToPi },
            workspaceDir: symWs,
          }).action === "deny" &&
          evaluateToolCallGuard({
            permissionMode: "ask",
            toolName: "write",
            input: { path: viaLinkOutside },
            workspaceDir: symWs,
          }).action === "require_approval",
      );
    }
  } finally {
    rmSync(symDir, { recursive: true, force: true });
  }

  // 6g. 内置扩展模板检查（绝不调用 setActiveTools）
  const extSrc = buildAssistantExtensionSource({
    controlFilePath: assistantControlFilePath("D:\\data"),
    workspaceDir: assistantWorkspaceDir("D:\\data"),
  });
  const requiredTools = [
    "memory_read", "memory_search", "memory_write", "scratchpad",
    "worker_list", "worker_search", "worker_read", "worker_create",
    "worker_send", "worker_complete", "worker_adopt", "worker_open_tab", "worker_archive_group",
    "schedule_list", "schedule_upsert", "schedule_delete", "schedule_run_now",
  ];
  const snippetMatches = extSrc.match(/promptSnippet,/g) ?? [];
  const idxCreate = extSrc.indexOf('registerControlTool(\n    "worker_create"');
  const idxOpen = extSrc.indexOf('registerControlTool(\n    "worker_open_tab"');
  const idxMemRead = extSrc.indexOf('registerControlTool(\n    "memory_read"');
  check(
    "内置扩展模板注册全部工具、提供 promptSnippet、对话编排优先且支持 SSE display:false 无气泡回调",
    requiredTools.every((name) => extSrc.includes(`"${name}"`)) &&
      snippetMatches.length >= 1 &&
      extSrc.includes('provider: Type.Optional(Type.String(') &&
      extSrc.includes('modelId: Type.Optional(Type.String(') &&
      extSrc.includes('thinkingLevel: Type.Optional(Type.String(') &&
      extSrc.includes('ephemeral: Type.Optional(') &&
      extSrc.includes('delaySeconds: Type.Optional(') &&
      extSrc.includes("Type.Union([Type.String(), Type.Number()]") &&
      extSrc.includes('notifyOn: Type.Optional(') &&
      extSrc.includes('customType: "assistant-monitor-callback"') &&
      extSrc.includes("display: false") &&
      !extSrc.includes("maxAutoTurns:") &&
      (extSrc.match(/registerControlTool\(\n\s+"[a-z_]+",\n\s+"[^"]+",\n\s+"[^"]+",\n\s+"[^"]+",/g) ?? []).length === 17 &&
      idxCreate > 0 &&
      idxOpen > 0 &&
      idxMemRead > 0 &&
      idxCreate < idxMemRead &&
      idxOpen < idxMemRead &&
      extSrc.includes('pi.on("context"') &&
      extSrc.includes('pi.on("session_before_compact"') &&
      extSrc.includes('pi.on("session_compact"') &&
      extSrc.includes('pi.on("tool_call"') &&
      !extSrc.includes("setActiveTools("),
    JSON.stringify({ idxCreate, idxOpen, idxMemRead }),
  );

  // 6h. Phase 4A 多词相关性记忆检索（同行多词 > 邻近段落多词 > 单词；近期 daily > 陈旧 daily）
  const fixedNow = Date.UTC(2026, 11, 27);
  const memHits = searchMemoryDocuments(
    [
      { file: "daily/2025-01-01.md", content: "- 历史记录：旧版登录请求偶尔超时" },
      { file: "daily/2026-12-27.md", content: "- 今日修复：修复了登录接口在高并发下的超时问题" },
      { file: "notes/arch.md", content: "### 登录模块\n- 连接池满载时会出现 504 超时" },
      { file: "notes/noise.md", content: "- 普通登录页面样式调整" },
    ],
    '"登录" 超时',
    { nowMs: fixedNow },
  );
  check(
    "searchMemoryDocuments 支持带引号短语/多词相关性排序、同文件相邻行去重与近期 daily 加权",
    memHits.length === 4 &&
      memHits[0].file === "daily/2026-12-27.md" &&
      memHits[0].matchedTerms === 2 &&
      memHits.filter((h) => h.file === "notes/arch.md").length === 1 &&
      memHits[memHits.length - 1].file === "notes/noise.md" &&
      memHits[memHits.length - 1].matchedTerms === 1,
    JSON.stringify(memHits),
  );

  // 6i. Phase 4A 默认轻量无头压缩前抽取器（含首拍空文本启动宽限期防 200ms 早退、general 目录 + toolNames=[]、自动归档）
  const compactDir = mkdtempSync(join(tmpdir(), "pi-web-desktop-precompact-"));
  try {
    const createdPreCompact = [];
    const archivedPreCompact = [];
    const abortedPreCompact = [];
    let getTextCalls = 0;
    const pcClient = new PiWebClient({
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
          createdPreCompact.push(body);
          return Response.json({ success: true, sessionId: "precompact-temp-1" });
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
          if (body?.type === "abort") {
            abortedPreCompact.push(u.pathname);
            return Response.json({ success: true });
          }
          if (body?.type === "get_last_assistant_text") {
            getTextCalls += 1;
            // 模拟首轮 200ms 服务端刚建会话尚未产出 assistant 回复文本，第 2 轮才产出
            const text =
              getTextCalls === 1
                ? ""
                : "- 架构决定：采用纯内存多词相关性检索替代 SQLite";
            return Response.json({ success: true, data: { text } });
          }
          return Response.json({ success: true });
        }
        if (method === "POST" && u.pathname === "/api/sessions/ui-state") {
          archivedPreCompact.push(body);
          return Response.json({ state: {} });
        }
        return Response.json({});
      },
    });
    const pcSvc = new AssistantService({
      dataDir: compactDir,
      client: pcClient,
      getSettings: () => ({ ...DEFAULT_ASSISTANT_SETTINGS, enabled: true, builtinMemoryEnabled: true }),
      env: {},
      startScheduler: false,
    });
    await pcSvc.ensureReady();
    const ctrl = pcSvc.getControlServerInfo();
    const longConversation = `${"用户与助手深入讨论了记忆检索方案的权衡细节。\n".repeat(12)}最终结论见上。`;
    const bcRes = await (
      await fetch(`http://127.0.0.1:${ctrl.port}/hooks/before-compact`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${ctrl.token}` },
        body: JSON.stringify({ sessionId: "main-pc", text: longConversation }),
      })
    ).json();
    const d = new Date();
    const pcDaily = readFileSync(
      join(
        pcSvc.workspaceDir,
        "memory",
        "daily",
        `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}.md`,
      ),
      "utf8",
    );
    check(
      "AssistantService 默认无头 preCompactExtractor 度过首拍空输出启动间隙、使用 toolNames:[] 提炼增量并自动归档",
      bcRes.ok === true &&
        bcRes.archived === true &&
        getTextCalls >= 2 &&
        abortedPreCompact.length === 0 &&
        createdPreCompact.length === 1 &&
        createdPreCompact[0].cwd === pcSvc.tasksGeneralDir &&
        Array.isArray(createdPreCompact[0].toolNames) &&
        createdPreCompact[0].toolNames.length === 0 &&
        archivedPreCompact.some((c) => c.archived === true && c.ids.includes("precompact-temp-1")) &&
        pcDaily.includes("纯内存多词相关性检索替代 SQLite"),
      JSON.stringify({ bcRes, getTextCalls, abortedPreCompact, createdPreCompact, archivedPreCompact, pcDaily }),
    );
    pcSvc.dispose();
  } finally {
    rmSync(compactDir, { recursive: true, force: true });
  }
}

/* ------------------------- 7. 审阅修复回归：Cookie 401 回退 Basic、git -p、control 文件保护、审批清理与重启对账 ------------------------- */
{
  // 7a. 过期 Cookie 遇 401 时单次切换 Basic Auth 重试成功且后续跳过已失效 Cookie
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
    "过期 Cookie 401 自动单次切换 Basic Auth 重试成功，后续请求直接跳过失效 Cookie",
    r1.ok && r2.ok && !client.isAuthCircuitOpen() && calls.length === 3 &&
      calls[0].Cookie === "pi_web_session=stale-cookie" &&
      Boolean(calls[1].Authorization) && !calls[1].Cookie &&
      Boolean(calls[2].Authorization) && !calls[2].Cookie,
    JSON.stringify({ r1: r1.ok, r2: r2.ok, calls }),
  );

  // 7b. 过期 Cookie 401 + 错误密码 → 2 次请求后熔断；无密码 → 1 次请求即熔断
  let badCalls = 0;
  const badBasicClient = new PiWebClient({
    getBaseUrl: () => "http://127.0.0.1:30141",
    getSessionCookie: async () => "stale-cookie",
    getPassword: () => "pw-wrong",
    fetchImpl: async () => {
      badCalls += 1;
      return Response.json({ error: "unauthorized" }, { status: 401 });
    },
  });
  const b1 = await badBasicClient.getRunningSnapshot();
  const b2 = await badBasicClient.getRunningSnapshot();
  check(
    "过期 Cookie 401 且 Basic 密码错误时最多重试 1 次后熔断",
    !b1.ok && b1.circuitOpen === true && !b2.ok && b2.circuitOpen === true && badCalls === 2,
    `badCalls=${badCalls}`,
  );

  let noPwCalls = 0;
  const noPwClient = new PiWebClient({
    getBaseUrl: () => "http://127.0.0.1:30141",
    getSessionCookie: async () => "stale-cookie",
    getPassword: () => null,
    fetchImpl: async () => {
      noPwCalls += 1;
      return Response.json({ error: "unauthorized" }, { status: 401 });
    },
  });
  const n1 = await noPwClient.getRunningSnapshot();
  check(
    "过期 Cookie 401 且无密码时立即熔断不重试",
    !n1.ok && n1.circuitOpen === true && noPwCalls === 1,
    `noPwCalls=${noPwCalls}`,
  );

  // 7c. classifyShellCommandRisk: git -p 不可判 readonly；git -P / --no-pager 仍为 readonly；禁止免批读取 assistant-control.json / 通配符
  check(
    "classifyShellCommandRisk 区分 git -p 与 git -P/--no-pager 并拦截读取 assistant-control.json 与通配符",
    classifyShellCommandRisk("git -p log").risk === "normal" &&
      classifyShellCommandRisk("git -P log").risk === "readonly" &&
      classifyShellCommandRisk("git --no-pager log").risk === "readonly" &&
      classifyShellCommandRisk("cat assistant-control.json").risk === "normal" &&
      classifyShellCommandRisk("Get-Content C:\\data\\assistant-control.json").risk === "normal" &&
      classifyShellCommandRisk("Get-Content assistant-control.*").risk === "normal" &&
      classifyShellCommandRisk("Get-Content assistant-control.j?on").risk === "normal",
    JSON.stringify({
      gp: classifyShellCommandRisk("git -p log"),
      gP: classifyShellCommandRisk("git -P log"),
      catCtrl: classifyShellCommandRisk("cat assistant-control.json"),
      globCtrl: classifyShellCommandRisk("Get-Content assistant-control.*"),
    }),
  );

  // 7d. evaluateToolCallGuard: 全模式 deny read/grep/write assistant-control.json 及 grep dataDir 根目录（不误伤 workspace）
  const secDataDir = mkdtempSync(join(tmpdir(), "pi-web-desktop-sec-"));
  try {
    const ctrlFile = assistantControlFilePath(secDataDir);
    const wsDir = assistantWorkspaceDir(secDataDir);
    const deniedModes = ["auto", "smart", "ask"].every(
      (mode) =>
        evaluateToolCallGuard({
          permissionMode: mode,
          toolName: "read",
          input: { path: ctrlFile },
          workspaceDir: wsDir,
          cwd: wsDir,
          dataDir: secDataDir,
        }).action === "deny" &&
        evaluateToolCallGuard({
          permissionMode: mode,
          toolName: "grep",
          input: { pattern: "Bearer", path: ctrlFile },
          workspaceDir: wsDir,
          cwd: wsDir,
          dataDir: secDataDir,
        }).action === "deny" &&
        evaluateToolCallGuard({
          permissionMode: mode,
          toolName: "grep",
          input: { pattern: "Bearer", path: secDataDir },
          workspaceDir: wsDir,
          cwd: wsDir,
          dataDir: secDataDir,
        }).action === "deny" &&
        evaluateToolCallGuard({
          permissionMode: mode,
          toolName: "grep",
          input: { pattern: "Bearer", path: dirname(secDataDir) },
          workspaceDir: wsDir,
          cwd: wsDir,
          dataDir: secDataDir,
        }).action === "deny" &&
        evaluateToolCallGuard({
          permissionMode: mode,
          toolName: "bash",
          input: { command: `cat "${ctrlFile}"` },
          workspaceDir: wsDir,
          cwd: wsDir,
          dataDir: secDataDir,
        }).action === "deny" &&
        evaluateToolCallGuard({
          permissionMode: mode,
          toolName: "powershell",
          input: { command: "Get-Content assistant-control.*" },
          workspaceDir: wsDir,
          cwd: wsDir,
          dataDir: secDataDir,
        }).action === "deny" &&
        evaluateToolCallGuard({
          permissionMode: mode,
          toolName: "grep",
          input: { pattern: "TODO", path: wsDir },
          workspaceDir: wsDir,
          cwd: wsDir,
          dataDir: secDataDir,
        }).action === "allow" &&
        evaluateToolCallGuard({
          permissionMode: mode,
          toolName: "write",
          input: { path: ctrlFile, content: "x" },
          workspaceDir: wsDir,
          cwd: wsDir,
          dataDir: secDataDir,
        }).action === "deny",
    );
    check("evaluateToolCallGuard 全模式禁止 read/grep(含祖先目录)/write/shell 访问 assistant-control.json", deniedModes);

    // 7e. onSettingsChanged 切换 permissionMode 清空 approvals；onServerRestarted 重置熔断、bootReconciled 并触发 scheduler missed-fire 复查
    let runningSnapshotCalls = 0;
    const missedFiredIds = [];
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
          missedFiredIds.push(body.message);
          return Response.json({ success: true, sessionId: `missed-s-${missedFiredIds.length}` });
        }
        if (method === "GET" && u.pathname === "/api/agent/running") {
          runningSnapshotCalls += 1;
          return Response.json({
            runningSessionIds: [],
            awaitingInputSessionIds: [],
            completionNotificationSuppressedSessionIds: [],
            subagentsActiveSessionIds: [],
          });
        }
        if (method === "GET" && u.pathname.startsWith("/api/agent/missed-s-")) {
          return Response.json({ running: false });
        }
        if (method === "POST" && u.pathname.startsWith("/api/agent/missed-s-") && body?.type === "get_last_assistant_text") {
          return Response.json({ success: true, data: { text: "补跑完成" } });
        }
        return Response.json({});
      },
    });
    let currentSettings = { ...DEFAULT_ASSISTANT_SETTINGS, enabled: true, permissionMode: "ask" };
    const svc = new AssistantService({
      dataDir: secDataDir,
      client: svcClient,
      getSettings: () => currentSettings,
      env: {},
      startScheduler: true,
      schedulerPollIntervalMs: 15,
    });
    await svc.ensureReady();
    // 放入一条运行中任务 + 一条已漏跑的 run-once 一次性任务，确认托管重启后均得到对账/补跑
    svc.taskStore.upsert({
      id: "recon-task-1",
      title: "重启对账测试任务",
      goal: "g",
      sessionId: "recon-s1",
      cwd: secDataDir,
      groupKind: "general",
      groupRoot: secDataDir,
      status: "running",
      autoTurns: 0,
      maxAutoTurns: 5,
      lastKnownLeafId: null,
      assistantPromptHashes: [],
      adoptedFromManual: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    svc.scheduleStore.upsert({
      id: "missed-after-restart",
      name: "重启后复查漏跑",
      kind: "once",
      cron: "",
      runAt: Date.now() - 5_000,
      prompt: "run-after-restart",
      enabled: true,
      timeoutMs: 5_000,
      missedPolicy: "run-once",
    });
    const issued = svc.controlServer.approvals.checkOrIssue({
      sessionId: "s-mode",
      toolName: "worker_create",
      canonicalArgsHash: hashCanonicalArgs("worker_create", { title: "a" }),
    });
    const nextSettings = { ...currentSettings, permissionMode: "smart" };
    currentSettings = nextSettings;
    await svc.onSettingsChanged(nextSettings, { ...DEFAULT_ASSISTANT_SETTINGS, enabled: true, permissionMode: "ask" });
    svc.controlServer.approvals.recordUserTurn("s-mode", "同意");
    const afterSwitch = svc.controlServer.approvals.checkOrIssue({
      sessionId: "s-mode",
      toolName: "worker_create",
      canonicalArgsHash: hashCanonicalArgs("worker_create", { title: "a" }),
    });
    check(
      "切换 permissionMode 清空旧审批记录",
      !issued.allowed && !afterSwitch.allowed && afterSwitch.sameTurnBlocked === false,
      JSON.stringify({ issued, afterSwitch }),
    );

    const callsBeforeRestart = runningSnapshotCalls;
    svc.onServerRestarted({ managed: true });
    await svc.ensureReady();
    await new Promise((r) => setTimeout(r, 150));
    const afterMissed = svc.scheduleStore.get("missed-after-restart");
    check(
      "onServerRestarted({ managed: true }) 重置 bootReconciled 并通过 recheckMissed 补跑遗漏定时任务",
      runningSnapshotCalls > callsBeforeRestart &&
        missedFiredIds.includes("run-after-restart") &&
        afterMissed?.lastStatus === "ok" &&
        afterMissed?.enabled === false,
      JSON.stringify({ callsBeforeRestart, runningSnapshotCalls, missedFiredIds, afterMissed }),
    );
    svc.dispose();
  } finally {
    rmSync(secDataDir, { recursive: true, force: true });
  }
}

if (failed) process.exit(1);
console.log("助手模型与服务检查通过");
