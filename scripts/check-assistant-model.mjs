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
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_ASSISTANT_DISPLAY_NAME,
  DEFAULT_ASSISTANT_SETTINGS,
  assistantExcludedRoots,
  assistantTasksGeneralDir,
  assistantWorkspaceDir,
  buildAppendSystemPrompt,
  buildAssistantPiSettings,
  isAssistantDisabledByEnv,
  normalizeAssistantDisplayName,
  normalizeAssistantSettings,
} from "../src/main/assistant/types.ts";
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
    `APPEND_SYSTEM.md (${mode}) 包含权限标识且 < 1024 UTF-8 字节`,
    bytes < 1024 && md.includes(`权限模式(${mode})`),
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

if (failed) process.exit(1);
console.log("助手模型与服务检查通过");
