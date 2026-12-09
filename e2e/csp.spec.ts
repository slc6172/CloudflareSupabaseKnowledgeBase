import { expect, test } from "@playwright/test";
import { SEED } from "../test/support/mock-data.ts";
import { splitHandlerReports } from "./csp-reports.ts";

// CSP 零違規閘門:任何 securitypolicyviolation 事件、console 錯誤、頁面例外,測試即失敗。
// 唯一的例外:頁面內容「故意」含內嵌事件處理器載荷時,解析它會讓 Chromium 回報 script-src-attr(見 csp-reports.ts)——
// 該頁必須「恰好」有 handlerReports 筆這種回報,其餘為零,而且載荷不得執行。
// 之後每一張票放寬 CSP 時,這個測試必須仍然通過(新增頁面就把網址加進清單)。
// ready:該頁渲染完成的指標(證明 JavaScript 真的跑起來了,而不是被 CSP 擋掉後留下空白頁)
const PAGES: Array<{ path: string; handlerReports?: number; ready: (page: import("@playwright/test").Page) => Promise<void> }> = [
  { path: "/", ready: (page) => expect(page.locator("#article-list li").first()).toBeVisible() },
  // 文章詳情會動態載入 markdown 區塊(marked + DOMPurify):必須在 CSP 與 Trusted Types 下零違規
  // 假資料的這篇文章故意含 <p onclick=…>(以及 <script>):消毒時解析 onclick 會有 1 筆回報
  { path: `/a/${SEED.article.one}`, handlerReports: 1, ready: (page) => expect(page.locator(".article-body h1")).toHaveText("大標題") },
  // 編輯頁(擁有者專用)沒登入會導向 /login:這裡只驗證導向後的登入頁零違規;登入後的編輯頁由 editor.spec.ts 驗證
  { path: "/login", ready: (page) => expect(page.getByRole("button", { name: "登入" })).toBeVisible() },
];

for (const { path, ready, handlerReports = 0 } of PAGES) {
  test(`${path}:CSP 零違規、無 console 錯誤、無頁面例外`, async ({ page }) => {
    const problems: string[] = [];
    await page.addInitScript(() => {
      document.addEventListener("securitypolicyviolation", (e) => {
        (window as unknown as { __cspViolations: string[] }).__cspViolations ??= [];
        (window as unknown as { __cspViolations: string[] }).__cspViolations.push(
          `${e.violatedDirective} ${e.blockedURI}`,
        );
      });
    });
    page.on("console", (msg) => {
      if (msg.type() === "error") problems.push(`console: ${msg.text()}`);
    });
    page.on("pageerror", (err) => problems.push(`pageerror: ${err.message}`));

    const response = await page.goto(path);
    await ready(page); // 證明靜態資產 → JavaScript →(首頁)Worker 整條路徑通

    const violations = await page.evaluate(
      () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
    );
    const reports = splitHandlerReports(violations, problems);
    expect(reports.otherViolations).toEqual([]);
    expect(reports.otherProblems).toEqual([]);
    expect(reports.handlerViolations).toHaveLength(handlerReports);
    expect(reports.handlerConsole).toHaveLength(handlerReports);
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined(); // 載荷沒有執行
    expect(response?.headers()["content-security-policy"]).toContain("default-src 'none'");
  });
}

test("API 回應同源 only:帶跨站 Origin 的請求不會得到任何 CORS 許可標頭", async ({ request }) => {
  const res = await request.get("/api/health", { headers: { Origin: "https://evil.example" } });
  expect(res.status()).toBe(200);
  expect(Object.keys(res.headers()).filter((h) => h.startsWith("access-control-"))).toEqual([]);
});
