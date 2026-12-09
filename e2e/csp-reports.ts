// 解析「含內嵌事件處理器」的 HTML(例如 <img onerror=…>、<p onclick=…>),Chromium 會對每一次解析回報一筆 CSP 違規
// (violatedDirective 為 script-src-attr、blockedURI 為 inline),同時在 console 記一筆錯誤——即使文件是惰性的(DOMParser)、
// 處理器從頭到尾都沒有執行。DOMPurify 消毒帶有這種載荷的內容時就是這樣(用最小實驗驗證過:DOMParser、createHTMLDocument、
// template 都會;不含處理器的 HTML 不會)。所以「故意餵 XSS 載荷」的頁面,零違規閘門要改成「恰好 N 筆這種回報、其他一律為零」,
// 並另外斷言載荷沒有執行(window.__pwned 保持 undefined)。
export const HANDLER_REPORT = "script-src-attr inline";
const HANDLER_CONSOLE = /^console: Executing inline event handler violates the following Content Security Policy directive/;

export function splitHandlerReports(violations: string[], problems: string[]) {
  return {
    handlerViolations: violations.filter((v) => v === HANDLER_REPORT),
    otherViolations: violations.filter((v) => v !== HANDLER_REPORT),
    handlerConsole: problems.filter((p) => HANDLER_CONSOLE.test(p)),
    otherProblems: problems.filter((p) => !HANDLER_CONSOLE.test(p)),
  };
}
