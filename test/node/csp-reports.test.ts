import { describe, expect, it } from "vitest";
import { HANDLER_REPORT, splitHandlerReports } from "../../e2e/csp-reports.ts";

// e2e 的「零違規閘門」對故意餵 XSS 載荷的頁面,改成「恰好 N 筆 script-src-attr 回報、其餘為零」。這個輔助函式分類要夠嚴:
// 只有「script-src-attr inline」與對應的那種 console 錯誤算預期內,其他任何違規或錯誤都必須落到 other*(讓測試失敗)。
const HANDLER_CONSOLE =
  "console: Executing inline event handler violates the following Content Security Policy directive 'script-src 'self' https://challenges.cloudflare.com'. Either the 'unsafe-inline' keyword, a hash ('sha256-...'), or a nonce ('nonce-...') is required to enable inline execution.";

describe("splitHandlerReports", () => {
  it("把事件處理器載荷造成的回報(違規與對應的 console 錯誤)與其他的分開", () => {
    const r = splitHandlerReports([HANDLER_REPORT, "script-src-elem https://evil.example/x.js", HANDLER_REPORT], [HANDLER_CONSOLE, "pageerror: boom", HANDLER_CONSOLE, "console: Failed to load resource"]);
    expect(r.handlerViolations).toEqual([HANDLER_REPORT, HANDLER_REPORT]);
    expect(r.otherViolations).toEqual(["script-src-elem https://evil.example/x.js"]);
    expect(r.handlerConsole).toEqual([HANDLER_CONSOLE, HANDLER_CONSOLE]);
    expect(r.otherProblems).toEqual(["pageerror: boom", "console: Failed to load resource"]);
  });

  it.each([
    ["別的指令的違規", "script-src-elem inline"],
    ["同指令但被擋的是 URL", "script-src-attr https://evil.example/x"],
    ["img-src 違規", "img-src https://evil.example/x.png"],
  ])("不會把「%s」誤當成預期內的回報", (_label, violation) => {
    const r = splitHandlerReports([violation], []);
    expect(r.handlerViolations).toEqual([]);
    expect(r.otherViolations).toEqual([violation]);
  });

  it("相似但不同的 console 錯誤、以及 pageerror,都不算預期內", () => {
    const r = splitHandlerReports([], ["console: Refused to load the script 'https://evil.example/x.js' because it violates the following Content Security Policy directive", `pageerror: ${HANDLER_CONSOLE}`]);
    expect(r.handlerConsole).toEqual([]);
    expect(r.otherProblems).toHaveLength(2);
  });

  it("沒有任何回報 → 全部為空", () => {
    expect(splitHandlerReports([], [])).toEqual({ handlerViolations: [], otherViolations: [], handlerConsole: [], otherProblems: [] });
  });
});
