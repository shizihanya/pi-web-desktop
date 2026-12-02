/**
 * 交给系统默认程序打开的外部链接白名单。
 *
 * pi-web 页面里渲染的是 Agent 输出，里面的链接内容不可信。直接把任意 URL 交给
 * shell.openExternal 会放行 file:、ms-msdt: 这类能唤起本机程序的协议
 * （Electron 官方安全清单也建议只放行明确需要的协议）。
 *
 * 返回的是 URL 解析后的规范化 href，而不是原始字符串：WHATWG 解析会吞掉首尾空白以及
 * 内部的制表符 / 换行（"htt\tps://x" 会被当成 https），如果检查用解析结果、打开却用原串，
 * 系统那边另一套解析规则可能得出不同结论。检查什么就打开什么，两边才一致。
 *
 * 纯函数、不依赖 electron，便于用 check:external-url 直接回归。
 */
const ALLOWED_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:", "mailto:"]);

/** 协议在白名单内时返回规范化后的 href，否则返回 null */
export function toSafeExternalUrl(input: unknown): string | null {
  if (typeof input !== "string" || input.length === 0) return null;
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return null;
  }
  // 解析后协议已统一为小写，HTTP://、JaVaScRiPt: 之类的大小写花样绕不过
  return ALLOWED_PROTOCOLS.has(parsed.protocol) ? parsed.href : null;
}
