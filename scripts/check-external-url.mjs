#!/usr/bin/env node
/**
 * 外部链接协议白名单回归（不启动 Electron）。
 *
 * pi-web 页面里的链接来自 Agent 输出，不可信：只有 http / https / mailto 允许交给系统打开，
 * file:、javascript:、ms-msdt: 之类能唤起本机程序的协议一律拒绝。
 *
 *   npm run check:external-url
 */
import fs from "node:fs";
import { toSafeExternalUrl } from "../src/main/external-url.ts";

let failed = 0;
function check(label, ok) {
  console.log(`${ok ? "✓" : "✗"} ${label}`);
  if (!ok) failed += 1;
}

const allowed = [
  "http://example.com",
  "https://example.com/a?b=1#c",
  "HTTPS://EXAMPLE.COM",
  "mailto:someone@example.com",
];
const blocked = [
  "file:///C:/Windows/System32/calc.exe",
  "javascript:alert(1)",
  "JaVaScRiPt:alert(1)",
  "ms-msdt:/id PCWDiagnostic",
  "vscode://file/C:/secret",
  "data:text/html,<script>alert(1)</script>",
  "ftp://example.com/file",
  "smb://attacker/share",
  "\\\\attacker\\share\\x.exe",
  "calc.exe",
  "example.com",
  "",
];
for (const url of allowed) check(`放行 ${JSON.stringify(url)}`, typeof toSafeExternalUrl(url) === "string");
for (const url of blocked) check(`拦截 ${JSON.stringify(url)}`, toSafeExternalUrl(url) === null);
for (const value of [undefined, null, 123, {}, []]) {
  check(`拦截非字符串 ${JSON.stringify(value)}`, toSafeExternalUrl(value) === null);
}

// 解析差异：返回值必须是规范化 href，而不是原始字符串
const normalized = [
  ["  https://example.com", "https://example.com/"],
  ["htt\tps://example.com/a", "https://example.com/a"],
  ["https://exa\nmple.com", "https://example.com/"],
  ["HTTPS://EXAMPLE.COM", "https://example.com/"],
];
for (const [input, expected] of normalized) {
  check(`规范化 ${JSON.stringify(input)} → ${expected}`, toSafeExternalUrl(input) === expected);
}
// 即便夹带空白，也不能借此混进非白名单协议
check("夹带空白的危险协议仍被拦截", toSafeExternalUrl("  file:///C:/x") === null && toSafeExternalUrl("java\tscript:alert(1)") === null);

// 契约：tab-manager 里不允许再出现未经白名单的 shell.openExternal
const src = fs.readFileSync(new URL("../src/main/tabs/tab-manager.ts", import.meta.url), "utf8");
const calls = src.match(/shell\.openExternal\(/g) ?? [];
check("tab-manager 里 shell.openExternal 只有一处调用（统一走白名单入口）", calls.length === 1);
check(
  "该调用位于 toSafeExternalUrl 判断之后，且传入的是规范化后的值",
  /const safe = toSafeExternalUrl\(target\);\s*if \(safe\) \{[\s\S]*?void shell\.openExternal\(safe\)/.test(src),
);

if (failed) process.exit(1);
console.log("外部链接协议白名单检查通过");
