import { expect, test } from "@playwright/test";
import { SEED } from "../test/support/mock-data.ts";

// 瀏覽器層級(真實 DOM、CSP、Trusted Types):搜尋與相關文章。
// 需要 Chromium:CI 用 `npx playwright install --with-deps chromium`;本機請先執行一次 `npx playwright install chromium`。
// 本機設定沒有 AI binding,所以語意搜尋一律降級成關鍵字,畫面會顯示固定的降級提示。
test("匿名搜尋:送出 → 網址 /?q= → 關鍵字結果 + 降級提示 → 清除搜尋;全程 CSP / Trusted Types 零違規", async ({ page }) => {
  const problems: string[] = [];
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) => {
      (window as unknown as { __v: string[] }).__v ??= [];
      (window as unknown as { __v: string[] }).__v.push(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
  page.on("console", (m) => m.type() === "error" && problems.push(`console: ${m.text()}`));
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));

  await page.goto("/");
  await page.getByLabel("搜尋").fill("第二篇");
  await page.getByRole("button", { name: "搜尋", exact: true }).click();
  await expect(page).toHaveURL(/\/\?q=/);
  await expect(page.locator("#search-summary")).toHaveText("1 筆結果");
  await expect(page.locator("h2 a")).toHaveText("已發布文章二");
  await expect(page.locator("#search-notice")).toContainText("關鍵字搜尋"); // 沒有 AI binding → 降級提示

  await page.getByRole("link", { name: "清除搜尋" }).click();
  await expect(page).toHaveURL("/");
  await expect(page.locator("ul.articles")).toBeVisible();

  expect(await page.evaluate(() => (window as unknown as { __v?: string[] }).__v ?? [])).toEqual([]);
  expect(problems).toEqual([]);
});

test("文章頁底部顯示相關文章,點擊站內導覽", async ({ page }) => {
  await page.goto(`/a/${SEED.article.one}`);
  await expect(page.locator("#related h2")).toHaveText("相關文章");
  await page.locator("#related li a").first().click();
  await expect(page).toHaveURL(`/a/${SEED.article.two}`);
});
