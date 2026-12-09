import { expect, test, type Page } from "@playwright/test";
import { E2E } from "./constants.ts";

// 瀏覽器層級(真實 DOM、CSP、Trusted Types):分類與標籤管理頁、列表頁批次工具列。
// 需要 Chromium:CI 用 `npx playwright install --with-deps chromium`;本機請先執行一次 `npx playwright install chromium`。
// 只動自己建立的分類 / 標籤 / 文章,結束時清掉,不污染共用的種子資料(其他 spec 共用同一個假 Supabase)。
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
const suffix = () => Math.random().toString(36).slice(2, 8);
const catRow = (page: Page, name: string) => page.locator("li.category-node > .category-node__row", { hasText: name });
const tagRow = (page: Page, name: string) => page.locator("li.tag-node > .tag-node__row", { hasText: name });
const message = (page: Page) => page.locator("#manage-message");

test("管理頁:新增 / 改名 / 搬移 / 刪除分類,新增 / 改名 / 合併 / 刪除標籤;全程 CSP / Trusted Types 零違規", async ({ page }) => {
  const problems = await login(page);
  const id = suffix();
  const top = `e2e大分類${id}`;
  const sub = `e2e子分類${id}`;
  const tagA = `e2e-a-${id}`;
  const tagB = `e2e-b-${id}`;

  await page.getByRole("link", { name: "管理" }).click();
  await expect(page).toHaveURL("/manage");
  await expect(page.getByRole("heading", { name: "分類與標籤管理" })).toBeVisible();

  // 新增大分類與子分類
  await page.locator("#new-category-name").fill(top);
  await page.locator("#add-category-form").getByRole("button", { name: "新增分類" }).click();
  await expect(message(page)).toHaveText(`已新增分類「${top}」`);
  await page.locator("#new-category-name").fill(sub);
  await page.locator("#new-category-parent").selectOption({ label: top });
  await page.locator("#add-category-form").getByRole("button", { name: "新增分類" }).click();
  await expect(message(page)).toHaveText(`已新增分類「${sub}」`);
  await expect(page.locator(`li.category-node:has(> .category-node__row:has-text("${top}")) ul.category-children`)).toContainText(sub);

  // 太深:不能把子分類當父分類(選單只列大分類,所以直接用 API 驗證後端規則已在 taxonomy-api.spec.ts;這裡驗證 UI 不提供)
  await expect(page.locator("#new-category-parent option", { hasText: sub })).toHaveCount(0);

  // 改名(Escape 取消不送出;儲存才送出)
  await catRow(page, sub).getByRole("button", { name: "改名" }).click();
  await page.locator(".rename-input").press("Escape");
  await expect(page.locator(".rename-form")).toHaveCount(0);
  await catRow(page, sub).getByRole("button", { name: "改名" }).click();
  await page.locator(".rename-input").fill(`${sub}改`);
  await page.getByRole("button", { name: "儲存" }).click();
  await expect(message(page)).toHaveText(`已將分類「${sub}」改名為「${sub}改」`);

  // 有子分類的大分類:沒有「搬移」,刪除被擋(不出現確認框)
  await expect(catRow(page, top).getByRole("button", { name: "搬移" })).toHaveCount(0);
  await catRow(page, top).getByRole("button", { name: "刪除" }).click();
  await expect(message(page)).toContainText("底下還有子分類");

  // 子分類搬到最上層,再刪除(二次確認)
  await catRow(page, `${sub}改`).getByRole("button", { name: "搬移" }).click();
  await page.locator(".move-target").selectOption({ label: "(最上層)" });
  await page.getByRole("button", { name: "確定" }).click();
  await expect(message(page)).toHaveText(`已將分類「${sub}改」移到最上層`);
  page.once("dialog", (dialog) => dialog.accept());
  await catRow(page, `${sub}改`).getByRole("button", { name: "刪除" }).click();
  await expect(message(page)).toHaveText(`已刪除分類「${sub}改」`);
  page.once("dialog", (dialog) => dialog.accept());
  await catRow(page, top).getByRole("button", { name: "刪除" }).click();
  await expect(message(page)).toHaveText(`已刪除分類「${top}」`);

  // 標籤:新增、重名被拒、改名、合併(確認框)、刪除
  await page.locator("#new-tag-name").fill(tagA);
  await page.locator("#add-tag-form").getByRole("button", { name: "新增標籤" }).click();
  await expect(message(page)).toHaveText(`已新增標籤「${tagA}」`);
  await page.locator("#new-tag-name").fill(tagA.toUpperCase());
  await page.locator("#add-tag-form").getByRole("button", { name: "新增標籤" }).click();
  await expect(message(page)).toContainText("已經有同名的標籤");
  await page.locator("#new-tag-name").fill(tagB);
  await page.locator("#add-tag-form").getByRole("button", { name: "新增標籤" }).click();
  await expect(message(page)).toHaveText(`已新增標籤「${tagB}」`);

  await tagRow(page, tagB).getByRole("button", { name: "合併" }).click();
  await page.locator(".merge-target").selectOption({ label: tagA });
  page.once("dialog", (dialog) => {
    expect(dialog.message()).toContain(tagB);
    expect(dialog.message()).toContain(tagA);
    void dialog.accept();
  });
  await tagRow(page, tagB).locator("form.merge-form").getByRole("button", { name: "合併" }).click();
  await expect(message(page)).toHaveText(`已將標籤「${tagB}」合併到「${tagA}」`);
  await expect(tagRow(page, tagB)).toHaveCount(0);

  page.once("dialog", (dialog) => dialog.accept());
  await tagRow(page, tagA).getByRole("button", { name: "刪除" }).click();
  await expect(message(page)).toHaveText(`已刪除標籤「${tagA}」`);

  expect(await violations(page)).toEqual([]);
  // 只有一筆預期內的 console 錯誤:上面故意用大寫重複建立同名標籤,伺服器回 409,Chromium 會把任何失敗的請求記成 console error。
  // 要求「恰好一筆」,其他任何 console / 頁面錯誤都仍然讓測試失敗。
  expect(problems).toEqual(["console: Failed to load resource: the server responded with a status of 409 (Conflict)"]);
});

test("列表頁批次工具列:全選 / 改分類 / 加標籤 / 批次刪除(二次確認);匿名看不到", async ({ page }) => {
  const problems = await login(page);
  const id = suffix();
  const headers = { "X-KB-CSRF": "1", Origin: E2E.workerUrl };
  const make = async (title: string) => ((await (await page.request.post("/api/articles", { headers, data: { title } })).json()) as { id: string }).id;
  const titleA = `e2e批次A${id}`;
  const titleB = `e2e批次B${id}`;
  await make(titleA);
  await make(titleB);
  const category = (await (await page.request.post("/api/categories", { headers, data: { name: `e2e批次分類${id}` } })).json()) as { id: string; name: string };
  const tag = (await (await page.request.post("/api/tags", { headers, data: { name: `e2e批次標籤${id}` } })).json()) as { id: string; name: string };

  await page.goto("/");
  const toolbar = page.getByRole("toolbar", { name: "批次操作" });
  await expect(toolbar).toBeVisible();
  await expect(toolbar.getByRole("button", { name: "刪除" })).toBeDisabled();

  await page.getByLabel(`選取「${titleA}」`).check();
  await page.getByLabel(`選取「${titleB}」`).check();
  await expect(toolbar).toContainText(/已選 \d+ 篇/);

  // 改分類
  await toolbar.getByRole("button", { name: "改分類" }).click();
  await page.locator("#batch-panel select").selectOption({ label: category.name });
  await page.locator("#batch-panel").getByRole("button", { name: "套用" }).click();
  await expect(page.locator("#batch-flash")).toHaveText(`已將 2 篇文章改為「${category.name}」`);
  await expect(page.locator("#article-list li", { hasText: titleA }).locator(".category")).toHaveText(category.name);

  // 加標籤(整個列表已重新載入,選取清空)
  await expect(page.getByLabel(`選取「${titleA}」`)).not.toBeChecked();
  await page.getByLabel(`選取「${titleA}」`).check();
  await page.getByLabel(`選取「${titleB}」`).check();
  await toolbar.getByRole("button", { name: "加標籤" }).click();
  await page.locator("#batch-panel").getByLabel(tag.name).check();
  await page.locator("#batch-panel").getByRole("button", { name: "套用" }).click();
  await expect(page.locator("#batch-flash")).toHaveText("已為 2 篇文章加上 1 個標籤");
  await expect(page.locator("#article-list li", { hasText: titleB }).locator(`button[data-tag-id="${tag.id}"]`)).toBeVisible();

  // 批次刪除:確認框列出標題
  await page.getByLabel(`選取「${titleA}」`).check();
  await page.getByLabel(`選取「${titleB}」`).check();
  page.once("dialog", (dialog) => {
    expect(dialog.message()).toContain(titleA);
    expect(dialog.message()).toContain("無法復原");
    void dialog.accept();
  });
  await toolbar.getByRole("button", { name: "刪除" }).click();
  await expect(page.locator("#batch-flash")).toHaveText("已刪除 2 篇文章");
  await expect(page.getByText(titleA)).toHaveCount(0);

  // 清理
  await page.request.delete(`/api/categories/${category.id}`, { headers });
  await page.request.delete(`/api/tags/${tag.id}`, { headers });

  expect(await violations(page)).toEqual([]);
  expect(problems).toEqual([]);

  // 匿名(另一個沒有 cookie 的 context)看不到工具列
  const anonymous = await page.context().browser()!.newContext({ baseURL: E2E.workerUrl });
  try {
    const anonPage = await anonymous.newPage();
    await anonPage.goto("/");
    await expect(anonPage.locator("#article-list li").first()).toBeVisible();
    await expect(anonPage.locator("#batch-toolbar")).toHaveCount(0);
    await expect(anonPage.locator("input.batch-select")).toHaveCount(0);
  } finally {
    await anonymous.close();
  }
});

test("編輯頁新增標籤:輸入 → 建立 → 已勾選;輸入既有名稱(不分大小寫)只勾選不重複建立", async ({ page }) => {
  const problems = await login(page);
  const name = `e2e-new-${suffix()}`;
  await page.getByRole("link", { name: "新增文章" }).click();
  await page.locator("#editor-new-tag").fill(name);
  await page.getByRole("button", { name: "新增標籤" }).click();
  await expect(page.locator("#editor-status")).toHaveText(`已新增標籤「${name}」`);
  const chip = page.locator(".tag-picker label", { hasText: name }).locator("input");
  await expect(chip).toBeChecked();

  await chip.uncheck();
  await page.locator("#editor-new-tag").fill(name.toUpperCase());
  await page.getByRole("button", { name: "新增標籤" }).click();
  await expect(page.locator("#editor-status")).toHaveText(`標籤「${name}」已存在,已為你勾選`);
  await expect(chip).toBeChecked();
  await expect(page.locator(".tag-picker label", { hasText: name })).toHaveCount(1);

  // 清理:在管理頁刪掉這個測試標籤
  await page.goto("/manage");
  page.once("dialog", (dialog) => dialog.accept());
  await page.locator("li.tag-node > .tag-node__row", { hasText: name }).getByRole("button", { name: "刪除" }).click();
  await expect(page.locator("#manage-message")).toHaveText(`已刪除標籤「${name}」`);
  expect(problems).toEqual([]);
});

test("沒登入開 /manage → 導向登入頁", async ({ page }) => {
  await page.goto("/manage");
  await expect(page).toHaveURL("/login");
});
