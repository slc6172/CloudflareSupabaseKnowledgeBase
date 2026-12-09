import { expect, test, type Page } from "@playwright/test";
import { E2E } from "./constants.ts";

// 瀏覽器層級(真實 DOM、CSP、Trusted Types、跨來源 PUT):編輯頁的附件區。
// 需要 Chromium:CI 用 `npx playwright install --with-deps chromium`;本機請先執行一次 `npx playwright install chromium`。
// 重點:頁面 CSP 的 connect-src 在建置時放行了假 Supabase(CI 的 e2e 建置帶 SUPABASE_URL),所以瀏覽器直傳 Storage 不會被擋;
// 本機要跑請用 `SUPABASE_URL=http://127.0.0.1:54321 npm run build` 建置。
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4, 5, 6, 7, 8]);
const headers = { "X-KB-CSRF": "1", Origin: E2E.workerUrl };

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
const makeDraft = async (page: Page, title: string) => ((await (await page.request.post("/api/articles", { headers, data: { title } })).json()) as { id: string }).id;

test("上傳圖片:瀏覽器直傳 Storage(CSP 放行)→ 確認 → 出現在清單,有下載連結;全程零 CSP 違規", async ({ page }) => {
  const problems = await login(page);
  const articleId = await makeDraft(page, `e2e 附件 ${suffix()}`);

  await page.goto(`/edit/${articleId}`);
  await expect(page.locator("#attachments")).toBeVisible();
  await expect(page.locator("#attachment-list")).toContainText("還沒有附件");

  await page.locator("#attachment-files").setInputFiles({ name: "pic.png", mimeType: "image/png", buffer: PNG });
  await expect(page.locator("#upload-status li")).toHaveText("pic.png:完成");
  const item = page.locator("li.attachment-item", { hasText: "pic.png" });
  await expect(item.locator(".attachment-meta")).toHaveText(`圖片 · ${PNG.byteLength} B`);
  const href = await item.locator("a.attachment-download").getAttribute("href");
  expect(href).toMatch(/^\/api\/attachments\/[0-9a-f-]{36}\/content$/);

  // 位元組真的在 Storage 裡,而且下載的內容與上傳的一致
  const download = await page.request.get(href!);
  expect(download.status()).toBe(200);
  expect(Buffer.from(await download.body()).equals(PNG)).toBe(true);
  expect(download.headers()["content-disposition"]).toMatch(/^attachment;/);

  // 重新整理後仍在(是真的存進資料庫,不是前端狀態)
  await page.reload();
  await expect(page.locator("li.attachment-item", { hasText: "pic.png" })).toBeVisible();

  expect(await violations(page)).toEqual([]); // 沒有任何 CSP 違規(含對 Supabase 的直傳)
  expect(problems).toEqual([]);
  await page.request.delete(`/api/articles/${articleId}`, { headers });
});

test("不能上傳的檔案:預檢擋下(svg / 未知副檔名 / 超過 20 MiB);內容與副檔名不符被伺服器擋下,不留在清單", async ({ page }) => {
  const problems = await login(page);
  const articleId = await makeDraft(page, `e2e 附件驗證 ${suffix()}`);
  await page.goto(`/edit/${articleId}`);
  const files = page.locator("#attachment-files");

  await files.setInputFiles({ name: "evil.svg", mimeType: "image/svg+xml", buffer: Buffer.from("<svg/>") });
  await expect(page.locator("#upload-status li")).toHaveText("evil.svg:失敗(這種檔案類型不能上傳)");
  await files.setInputFiles({ name: "tool.exe", mimeType: "application/octet-stream", buffer: Buffer.from("MZ") });
  await expect(page.locator("#upload-status li")).toHaveText("tool.exe:失敗(不支援這種副檔名)");
  await files.setInputFiles({ name: "empty.png", mimeType: "image/png", buffer: Buffer.alloc(0) });
  await expect(page.locator("#upload-status li")).toHaveText("empty.png:失敗(檔案是空的)");

  await files.setInputFiles({ name: "big.zip", mimeType: "application/zip", buffer: Buffer.alloc(20 * 1024 * 1024 + 1) });
  await expect(page.locator("#upload-status li")).toHaveText("big.zip:失敗(超過 20 MiB 上限)");

  // 副檔名是 png,內容其實是 HTML:通過前端預檢,但 confirm 時被魔術數字擋下(422)
  await files.setInputFiles({ name: "fake.png", mimeType: "image/png", buffer: Buffer.from("<html><script>alert(1)</script></html>") });
  await expect(page.locator("#upload-status li")).toHaveText("fake.png:失敗(檔案內容與副檔名不符)");
  await expect(page.locator("li.attachment-item")).toHaveCount(0);
  await expect(page.locator("#attachment-list")).toContainText("還沒有附件");

  expect(await violations(page)).toEqual([]);
  // 只有一筆預期內的 console 錯誤:上面故意上傳「副檔名 png、內容是 HTML」,confirm 時伺服器回 422,Chromium 會把失敗的請求記成 console error。
  // 要求「恰好一筆」,其他任何 console / 頁面錯誤都仍然讓測試失敗。
  expect(problems).toEqual(["console: Failed to load resource: the server responded with a status of 422 (Unprocessable Entity)"]);
  await page.request.delete(`/api/articles/${articleId}`, { headers });
});

test("多檔依序上傳;刪除附件(二次確認);加入外部連結(javascript: 被擋)", async ({ page }) => {
  const problems = await login(page);
  const articleId = await makeDraft(page, `e2e 附件多檔 ${suffix()}`);
  await page.goto(`/edit/${articleId}`);

  await page.locator("#attachment-files").setInputFiles([
    { name: "a.png", mimeType: "image/png", buffer: PNG },
    { name: "b.png", mimeType: "image/png", buffer: PNG },
  ]);
  await expect(page.locator("#upload-status li")).toHaveText(["a.png:完成", "b.png:完成"]);
  await expect(page.locator("li.attachment-item")).toHaveCount(2);

  // 加外部連結
  await page.locator("#new-link-url").fill("javascript:alert(1)");
  await page.getByRole("button", { name: "加入連結" }).click();
  await expect(page.locator("#attachments-message")).toHaveText("連結只接受 http(s) 網址,且不可含帳號密碼或空白");
  await page.locator("#new-link-url").fill("https://example.com/docs");
  await page.locator("#new-link-name").fill("官網文件");
  await page.getByRole("button", { name: "加入連結" }).click();
  await expect(page.locator("#attachments-message")).toHaveText("已加入連結「官網文件」");
  const link = page.locator("li.attachment-item", { hasText: "官網文件" }).locator("a.attachment-open");
  await expect(link).toHaveAttribute("href", "https://example.com/docs");
  await expect(link).toHaveAttribute("rel", "noopener noreferrer");

  // 刪除:確認框寫明名稱;同意後消失
  page.once("dialog", (dialog) => {
    expect(dialog.message()).toContain("a.png");
    void dialog.accept();
  });
  await page.locator("li.attachment-item", { hasText: "a.png" }).getByRole("button", { name: "刪除" }).click();
  await expect(page.locator("#attachments-message")).toHaveText("已刪除附件「a.png」");
  await expect(page.locator("li.attachment-item")).toHaveCount(2);

  expect(await violations(page)).toEqual([]);
  expect(problems).toEqual([]);
  await page.request.delete(`/api/articles/${articleId}`, { headers });
});

test("新增文章頁沒有附件區,只有提示;沒登入開編輯頁 → 導向登入", async ({ page }) => {
  await login(page);
  await page.goto("/new");
  await expect(page.locator("#attachments-hint")).toHaveText("先儲存草稿,才能加附件");
  await expect(page.locator("#attachments")).toHaveCount(0);

  const anonymous = await page.context().browser()!.newContext({ baseURL: E2E.workerUrl });
  try {
    const anonPage = await anonymous.newPage();
    await anonPage.goto("/edit/d9999999-9999-4999-8999-999999999999");
    await expect(anonPage).toHaveURL("/login");
  } finally {
    await anonymous.close();
  }
});
