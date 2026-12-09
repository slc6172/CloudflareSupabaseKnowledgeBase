import { expect, test, type Page } from "@playwright/test";
import { splitHandlerReports } from "./csp-reports.ts";
import { E2E } from "./constants.ts";

// 瀏覽器層級(真實 DOM、CSP、Trusted Types):擁有者編輯流程。
// 需要 Chromium:CI 用 `npx playwright install --with-deps chromium`;本機請先執行一次 `npx playwright install chromium`。
// 本機設定沒有 AI binding,所以「發布」會顯示 embedding_unavailable 的訊息——正好驗證失敗時畫面保留輸入、可以改存草稿。
async function login(page: Page): Promise<string[]> {
  const problems: string[] = [];
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) => {
      (window as unknown as { __v: string[] }).__v ??= [];
      (window as unknown as { __v: string[] }).__v.push(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`console: ${msg.text()}`);
  });
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.message}`));
  await page.goto("/login");
  await page.getByLabel("電子郵件").fill(E2E.ownerEmail);
  await page.getByLabel("密碼").fill(E2E.ownerPassword);
  await page.getByRole("button", { name: "登入" }).click();
  await expect(page.locator("#auth")).toContainText("已登入");
  return problems;
}
const violations = (page: Page) => page.evaluate(() => (window as unknown as { __v?: string[] }).__v ?? []);

test("新增文章:輸入 → 工具列 → 預覽(經 DOMPurify,不執行腳本)→ 儲存草稿 → 文章頁 → 編輯 → 刪除;全程 CSP / Trusted Types 零違規", async ({ page }) => {
  const problems = await login(page);

  await page.getByRole("link", { name: "新增文章" }).click();
  await expect(page).toHaveURL("/new");
  await expect(page.getByRole("heading", { name: "新增文章" })).toBeVisible();

  await page.getByLabel("標題").fill("e2e 編輯器測試");
  const content = page.locator("#editor-content");
  await content.fill("hello");
  await content.selectText();
  await page.getByRole("button", { name: "粗體" }).click();
  await expect(content).toHaveValue("**hello**");

  await content.fill('# 標題\n\n<img src=x onerror="window.__pwned=1"> <script>window.__pwned=2</script>');
  await page.getByRole("button", { name: "預覽", exact: true }).click();
  await expect(page.locator(".md-preview h1")).toHaveText("標題");
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  await expect(page.locator(".md-preview script")).toHaveCount(0);
  await page.getByRole("button", { name: "編輯", exact: true }).click();

  await page.getByRole("button", { name: "發布" }).click(); // 本機沒有 AI binding → 失敗,但輸入要保留
  await expect(page.getByRole("alert")).toContainText("AI 向量服務暫時無法使用");
  await expect(page.getByLabel("標題")).toHaveValue("e2e 編輯器測試");

  await page.getByRole("button", { name: "儲存草稿" }).click();
  await expect(page).toHaveURL(/\/a\/[0-9a-f-]{36}$/);
  await expect(page.locator(".article-body h1")).toHaveText("標題");

  await page.getByRole("link", { name: "編輯" }).click();
  await expect(page).toHaveURL(/\/edit\/[0-9a-f-]{36}$/);
  await expect(page.getByLabel("標題")).toHaveValue("e2e 編輯器測試");

  page.once("dialog", (dialog) => dialog.accept()); // 刪除的二次確認
  await page.getByRole("button", { name: "刪除" }).click();
  await expect(page).toHaveURL("/");

  // 預覽與存檔後的文章頁各解析一次含 onerror 的載荷 → 恰好 2 筆 script-src-attr 回報(見 csp-reports.ts);其餘為零,載荷沒有執行(上面已斷言)
  const reports = splitHandlerReports(await violations(page), problems);
  expect(reports.otherViolations).toEqual([]);
  // 另一筆預期內的 console 錯誤:上面故意點「發布」,本機沒有 AI binding → 502(Chromium 會把失敗的請求記成 console error)。恰好一筆,其餘為零
  expect(reports.otherProblems).toEqual(["console: Failed to load resource: the server responded with a status of 502 (Bad Gateway)"]);
  expect(reports.handlerViolations).toHaveLength(2);
  expect(reports.handlerConsole).toHaveLength(2);
});

test("沒登入開 /new → 導向登入頁", async ({ page }) => {
  await page.goto("/new");
  await expect(page).toHaveURL("/login");
});

// 未存變更的離開確認:jsdom 單元測試只驗證了邏輯,這裡在真實瀏覽器驗證——window.confirm 的對話框、上一頁、儲存後不再詢問、關閉分頁的 beforeunload。
test("離開確認:有未存變更 → 站內導覽 / 上一頁都先問;取消 → 留在原地且輸入還在;確定 → 離開;沒有變更 → 不問;儲存後離開 → 不問", async ({ page }) => {
  const problems = await login(page);
  const dialogs: string[] = [];
  let answer = false;
  page.on("dialog", async (dialog) => {
    dialogs.push(`${dialog.type()}:${dialog.message()}`);
    if (answer) await dialog.accept();
    else await dialog.dismiss();
  });

  await page.getByRole("link", { name: "新增文章" }).click();
  await expect(page).toHaveURL("/new");

  // 1. 還沒有任何輸入:離開不問
  await page.getByRole("link", { name: /知識庫|首頁/ }).first().click();
  await expect(page).toHaveURL("/");
  expect(dialogs).toEqual([]);

  // 2. 有輸入、站內導覽、取消 → 留在原地,輸入還在
  await page.goto("/new");
  await page.getByLabel("標題").fill("還沒存的標題");
  await page.getByRole("link", { name: /知識庫|首頁/ }).first().click();
  await expect.poll(() => dialogs.length).toBe(1);
  expect(dialogs[0]).toMatch(/^confirm:.*尚未儲存/);
  await expect(page).toHaveURL("/new");
  await expect(page.getByLabel("標題")).toHaveValue("還沒存的標題");

  // 3. 瀏覽器的上一頁(popstate):先到另一個站內頁面再回上一頁,有未存變更時被攔下
  answer = false;
  await page.evaluate(() => history.pushState(null, "", "/__elsewhere__")); // 模擬「網址已經被上一頁改掉」
  await page.evaluate(() => window.dispatchEvent(new PopStateEvent("popstate")));
  await expect.poll(() => dialogs.length).toBe(2);
  await expect(page).toHaveURL("/new"); // 被推回去
  await expect(page.getByLabel("標題")).toHaveValue("還沒存的標題");

  // 4. 確定 → 離開
  answer = true;
  await page.getByRole("link", { name: /知識庫|首頁/ }).first().click();
  await expect(page).toHaveURL("/");
  expect(dialogs).toHaveLength(3);

  // 5. 儲存後導向文章頁:不問
  await page.goto("/new");
  await page.getByLabel("標題").fill("存了就不該再問");
  await page.locator("#editor-content").fill("內容");
  await page.getByRole("button", { name: "儲存草稿" }).click();
  await expect(page).toHaveURL(/\/a\/[0-9a-f-]+$/);
  expect(dialogs).toHaveLength(3); // 沒有多出來
  // 清掉測試文章:文章頁 → 編輯 → 刪除(刪除自己的確認對話框由上面的 dialog 處理器接受;刪除成功後也不是「未存變更」,不會多問)
  await page.getByRole("link", { name: "編輯" }).click();
  await page.getByRole("button", { name: "刪除" }).click();
  await expect(page).toHaveURL("/");

  expect(problems).toEqual([]);
  expect(await violations(page)).toEqual([]);
});
