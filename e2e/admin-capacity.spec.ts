import { expect, test, type Page } from "@playwright/test";
import { E2E } from "./constants.ts";
import { forcePublish, storedObjects, uploadAttachment } from "./helpers.ts";

// 瀏覽器層級(真實 DOM、CSP、Trusted Types):用量頁的「容量」區塊。
// Worker 是真的(workerd);資料庫與 Storage 是 test/support 的假 Supabase,它鏡像遷移 0016 的兩個函式(子集)。
// 真實 Supabase 上的權限與欄位形狀是擁有者待驗證項。假 Supabase 的狀態在各 spec 之間共用,所以這裡不斷言精確的總數,只認自己建立的檔案。
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 42, 2, 3, 4, 5, 6, 7, 8]);
const headers = { "X-KB-CSRF": "1", Origin: E2E.workerUrl };
const unique = () => Math.random().toString(36).slice(2, 8);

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
// 假 Supabase 的狀態在整個 e2e 之間共用(CI 一次跑完全部 spec):每個測試都要清掉自己建立的文章(不論成功或失敗),
// 否則會污染後面 spec 的精確清單斷言(例如 read-api)。
const created: string[] = [];
test.afterEach(async ({ page }) => {
  for (const id of created.splice(0)) {
    const res = await page.request.delete(`/api/articles/${id}`, { headers });
    expect([200, 404]).toContain(res.status());
  }
});
const violations = (page: Page) => page.evaluate(() => (window as unknown as { __v?: string[] }).__v ?? []);

async function articleWithFiles(page: Page, status: "draft" | "published") {
  const tag = unique();
  // 附件只能加在草稿文章上:先上傳,再(需要時)發布;經 API 發布在 e2e 一律 502(沒有 AI binding),所以用測試專用端點直接改狀態
  const made = (await (await page.request.post("/api/articles", { headers, data: { title: `e2e 容量 ${tag}` } })).json()) as { id: string };
  created.push(made.id);
  const a = await uploadAttachment(page.request, headers, made.id, `cap-a-${tag}.png`, PNG);
  const b = await uploadAttachment(page.request, headers, made.id, `cap-b-${tag}.png`, Buffer.concat([PNG, Buffer.alloc(200)]));
  if (status === "published") await forcePublish(made.id);
  return { tag, articleId: made.id, a, b };
}

test("容量:摘要顯示 → 掃描大檔案 → 勾選 → 取消不刪 → 確認後刪除(Storage 物件與列都消失);草稿不需要額外確認", async ({ page }) => {
  const problems = await login(page);
  const { tag, a, b } = await articleWithFiles(page, "draft");

  await page.goto("/admin");
  await expect(page.locator("#admin-capacity-db-text")).toContainText("約");
  await expect(page.locator("#admin-capacity-storage-text")).toContainText("總量 1.0 GB");
  await expect(page.locator("#admin-capacity-db-text")).toContainText("總量 500.0 MB");
  await expect(page.locator("#admin-capacity-db-level")).toHaveText("正常");

  // 掃描:按了才載入;自己的兩個檔案在清單裡
  await expect(page.locator("#admin-capacity-list li")).toHaveCount(0);
  await page.locator("#admin-capacity-scan").click();
  await expect(page.locator("#admin-capacity-list")).toContainText(`cap-a-${tag}.png`);
  await expect(page.locator("#admin-capacity-list")).toContainText(`cap-b-${tag}.png`);
  await expect(page.locator("#admin-capacity-list-status")).toContainText("最多顯示前 50 筆");
  await expect(page.locator("#admin-capacity-delete")).toBeDisabled();

  // 勾選自己的兩個檔案;草稿 → 沒有「我知道訪客會看不到」
  await page.getByLabel(`選取 cap-a-${tag}.png`).check();
  await page.getByLabel(`選取 cap-b-${tag}.png`).check();
  await expect(page.locator("#admin-capacity-ack-row")).toBeHidden();
  await expect(page.locator("#admin-capacity-delete")).toContainText("刪除選取的 2 個附件");

  // 二次確認:取消 → 不刪
  page.once("dialog", (dialog) => {
    expect(dialog.message()).toContain("無法復原");
    expect(dialog.message()).toContain("不在備份");
    expect(dialog.message()).toContain(`e2e 容量 ${tag}`);
    void dialog.dismiss();
  });
  await page.locator("#admin-capacity-delete").click();
  expect(await storedObjects()).toEqual(expect.arrayContaining([a.path, b.path]));

  // 確認 → 刪除
  page.once("dialog", (dialog) => void dialog.accept());
  await page.locator("#admin-capacity-delete").click();
  await expect(page.locator("#admin-capacity-delete-status")).toContainText("已刪除 2 個附件");
  await expect(page.locator("#admin-capacity-list")).not.toContainText(`cap-a-${tag}.png`);
  await expect(page.locator("#admin-capacity-list")).not.toContainText(`cap-b-${tag}.png`);
  const after = await storedObjects();
  expect(after).not.toContain(a.path);
  expect(after).not.toContain(b.path);

  expect(await violations(page)).toEqual([]);
  expect(problems).toEqual([]);
});

test("容量:已發布文章的附件要多勾「我知道訪客會看不到」才能刪;依文章檢視可以「只看這篇的檔案」", async ({ page }) => {
  const problems = await login(page);
  const { tag, articleId, a } = await articleWithFiles(page, "published");

  await page.goto("/admin");
  await expect(page.locator("#admin-capacity-db-text")).toContainText("約");

  // 依文章:找到自己的文章,按「只看這篇的檔案」
  await page.locator("#admin-capacity-group").selectOption("article");
  await page.locator("#admin-capacity-scan").click();
  const row = page.locator("#admin-capacity-list li", { hasText: `e2e 容量 ${tag}` });
  await expect(row).toContainText("已發布");
  await expect(row).toContainText("2 個檔案");
  await row.getByRole("button", { name: "只看這篇的檔案" }).click();
  await expect(page.locator("#admin-capacity-article-filter")).toContainText(`e2e 容量 ${tag}`);
  await expect(page.locator("#admin-capacity-list li")).toHaveCount(2);

  // 已發布:沒勾確認前不能刪
  await page.getByLabel(`選取 cap-a-${tag}.png`).check();
  await expect(page.locator("#admin-capacity-ack-row")).toBeVisible();
  await expect(page.locator("#admin-capacity-delete")).toBeDisabled();
  await page.locator("#admin-capacity-ack").check();
  await expect(page.locator("#admin-capacity-delete")).toBeEnabled();

  page.once("dialog", (dialog) => {
    expect(dialog.message()).toContain("訪客會看不到");
    void dialog.accept();
  });
  await page.locator("#admin-capacity-delete").click();
  await expect(page.locator("#admin-capacity-delete-status")).toContainText("已刪除 1 個附件");
  expect(await storedObjects()).not.toContain(a.path);
  await expect(page.locator("#admin-capacity-list li")).toHaveCount(1); // 同一篇文章還剩一個

  // 取消「只看這篇」→ 回到全部
  await page.locator("#admin-capacity-article-filter").getByRole("button", { name: "取消" }).click();
  await expect(page.locator("#admin-capacity-article-filter")).toBeHidden();

  // 清理:刪掉這篇文章(連同剩下的附件列)
  expect((await page.request.delete(`/api/articles/${articleId}`, { headers })).status()).toBeLessThan(300);
  expect(await violations(page)).toEqual([]);
  expect(problems).toEqual([]);
});

test("容量 API:沒登入 → 401;GET /api/admin/capacity 與清單回合法形狀;批次刪除的已發布閘門在伺服器端也強制(缺確認 → 409,物件不動)", async ({ page, request }) => {
  for (const path of ["/api/admin/capacity", "/api/admin/capacity/attachments"]) expect((await request.get(path)).status()).toBe(401);
  expect((await request.post("/api/attachments/batch/delete", { headers, data: { ids: ["c0000000-0000-4000-8000-000000000001"] } })).status()).toBe(401);

  await login(page);
  const summary = (await (await page.request.get("/api/admin/capacity")).json()) as { db: { quotaBytes: number }; storage: { quotaBytes: number }; thresholds: unknown };
  expect(summary.db.quotaBytes).toBe(500 * 1024 * 1024);
  expect(summary.storage.quotaBytes).toBe(1024 * 1024 * 1024);
  expect(summary.thresholds).toEqual({ warnPercent: 80, dangerPercent: 95 });
  expect((await page.request.get("/api/admin/capacity/attachments?type=exe")).status()).toBe(400);

  const { articleId, a } = await articleWithFiles(page, "published");
  const refused = await page.request.post("/api/attachments/batch/delete", { headers, data: { ids: [a.id] } });
  expect(refused.status()).toBe(409);
  expect(((await refused.json()) as { code: string }).code).toBe("published_ack_required");
  expect(await storedObjects()).toContain(a.path);
  const done = await page.request.post("/api/attachments/batch/delete", { headers, data: { ids: [a.id], acknowledgePublished: true } });
  expect(done.status()).toBe(200);
  expect(await done.json()).toEqual({ deleted: 1, notFound: 0 });
  expect(await storedObjects()).not.toContain(a.path);
  await page.request.delete(`/api/articles/${articleId}`, { headers });
});
