import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { readTar } from "../test/support/tar-reader.ts";
import { E2E } from "./constants.ts";
import { seedOrphan, storedObjects, uploadAttachment } from "./helpers.ts";

// 瀏覽器層級(真實 DOM、CSP、Trusted Types、真的下載):用量頁的「清理孤立檔案」與「匯出附件」。
// Worker → Edge Function 的「真正的 handler」(跑在假 Supabase 伺服器裡);前端把每份 tar 以 Blob 存成檔案。
// 需要用 `SUPABASE_URL=http://127.0.0.1:54321 npm run build` 建置(見 README)。
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 42, 2, 3, 4, 5, 6, 7, 8]);
const headers = { "X-KB-CSRF": "1", Origin: E2E.workerUrl };
const ARTICLE = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"; // 不存在的文章:只用來放孤立物件
const OBJ = (n: number) => `ffffffff-ffff-4fff-8fff-${String(n).padStart(12, "0")}`;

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

test("清理孤立檔案:掃描不刪 → 二次確認(取消不刪)→ 確認後刪除;有資料列的附件與寬限內的物件都保留", async ({ page }) => {
  const problems = await login(page);
  const articleId = ((await (await page.request.post("/api/articles", { headers, data: { title: "e2e 清理(瀏覽器)" } })).json()) as { id: string }).id;
  const real = await uploadAttachment(page.request, headers, articleId, "real.png", PNG);
  const old1 = `${ARTICLE}/${OBJ(101)}.png`;
  const old2 = `${ARTICLE}/${OBJ(102)}.png`;
  const fresh = `${ARTICLE}/${OBJ(103)}.png`;
  await seedOrphan(old1, E2E.orphanGraceMinutes + 60);
  await seedOrphan(old2, E2E.orphanGraceMinutes + 60);
  await seedOrphan(fresh, 5);

  await page.goto("/admin");
  await expect(page.locator("#admin-sweep")).toBeVisible();
  await expect(page.locator("#admin-sweep-delete")).toBeHidden();

  // 掃描:只回報,什麼都不刪
  const before = await storedObjects();
  await page.locator("#admin-sweep").click();
  await expect(page.locator("#admin-sweep-status")).toContainText("掃描完成");
  await expect(page.locator("#admin-sweep-status")).toContainText("尚未刪除任何東西");
  await expect(page.locator("#admin-sweep-delete")).toBeVisible();
  await expect(page.locator("#admin-sweep-delete")).toContainText(/刪除 \d+ 個孤立檔案/);
  expect(await storedObjects()).toEqual(before);

  // 二次確認:取消 → 不送出、不刪
  page.once("dialog", (dialog) => {
    expect(dialog.message()).toContain("無法復原");
    void dialog.dismiss();
  });
  await page.locator("#admin-sweep-delete").click();
  await expect(page.locator("#admin-sweep-delete")).toBeVisible();
  expect(await storedObjects()).toEqual(before);

  // 確認 → 刪除
  page.once("dialog", (dialog) => void dialog.accept());
  await page.locator("#admin-sweep-delete").click();
  await expect(page.locator("#admin-sweep-status")).toContainText("已刪除");
  await expect(page.locator("#admin-sweep-delete")).toBeHidden();
  const after = await storedObjects();
  expect(after).not.toContain(old1);
  expect(after).not.toContain(old2);
  expect(after).toContain(fresh); // 寬限內
  expect(after).toContain(real.path); // 有資料列

  expect(await violations(page)).toEqual([]);
  expect(problems).toEqual([]);

  await page.request.delete(`/api/attachments/${real.id}`, { headers });
  await page.request.delete(`/api/articles/${articleId}`, { headers });
  await fetch(`${E2E.supabaseUrl}/storage/v1/object/attachments`, { method: "DELETE", headers: { apikey: E2E.maintenanceSecretKey, "content-type": "application/json" }, body: JSON.stringify({ prefixes: [fresh] }) });
});

test("匯出附件:瀏覽器真的下載 kb-attachments-001.tar,內容是合法的 tar(含附件原始位元組與 manifest);零 CSP 違規", async ({ page }) => {
  const problems = await login(page);
  const articleId = ((await (await page.request.post("/api/articles", { headers, data: { title: "e2e 匯出(瀏覽器)" } })).json()) as { id: string }).id;
  const real = await uploadAttachment(page.request, headers, articleId, "報告 final.png", PNG);

  await page.goto("/admin");
  await expect(page.locator("#admin-export")).toBeVisible();
  const downloading = page.waitForEvent("download");
  await page.locator("#admin-export").click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe("kb-attachments-001.tar");
  await expect(page.locator("#admin-export-status")).toContainText("匯出完成");
  await expect(page.locator("#admin-export-status")).toContainText("1 份");

  const files = readTar(new Uint8Array(await readFile((await download.path())!)));
  const mine = files.find((f) => f.path === `${articleId}/${real.id}__報告_final.png`);
  expect(mine, files.map((f) => f.path).join(", ")).toBeTruthy();
  expect(Buffer.from(mine!.data)).toEqual(PNG);
  expect(files[files.length - 1]!.path).toBe("manifest.json");

  expect(await violations(page)).toEqual([]);
  expect(problems).toEqual([]);

  await page.request.delete(`/api/attachments/${real.id}`, { headers });
  await page.request.delete(`/api/articles/${articleId}`, { headers });
});
