import { expect, test } from "@playwright/test";
import { E2E } from "./constants.ts";

// 瀏覽器層級:真實的 DOM、CSP、HttpOnly cookie。(需要 npx playwright install chromium)
test("登入 → 首頁顯示已登入 → JavaScript 讀不到任何 token → 登出回到登入頁", async ({ page }) => {
  await page.goto("/login");
  await page.getByLabel("電子郵件").fill(E2E.ownerEmail);
  await page.getByLabel("密碼").fill(E2E.ownerPassword);
  await page.getByRole("button", { name: "登入" }).click();

  await expect(page).toHaveURL("/");
  await expect(page.locator("#auth")).toContainText("已登入");

  // HttpOnly:前端 JavaScript 完全看不到 cookie,更別說 token
  expect(await page.evaluate(() => document.cookie)).toBe("");
  // 瀏覽器端的確有帶著 HttpOnly cookie
  const cookies = await page.context().cookies();
  expect(cookies.map((c) => c.name).sort()).toEqual(["__Host-kb_at", "__Host-kb_mode", "__Host-kb_rt"]);
  for (const c of cookies) {
    expect(c).toMatchObject({ httpOnly: true, sameSite: "Strict", path: "/" });
  }

  await page.getByRole("button", { name: "登出" }).click();
  await expect(page).toHaveURL("/login");
  expect(await page.context().cookies()).toEqual([]);
});

test("錯誤密碼 → 顯示通用錯誤訊息,密碼欄被清空並取得焦點", async ({ page }) => {
  await page.goto("/login");
  await page.getByLabel("電子郵件").fill(E2E.ownerEmail);
  await page.getByLabel("密碼").fill("wrong-password");
  await page.getByRole("button", { name: "登入" }).click();

  await expect(page.getByRole("alert")).toHaveText("電子郵件或密碼錯誤");
  await expect(page.getByLabel("密碼")).toHaveValue("");
  await expect(page.getByLabel("密碼")).toBeFocused();
});

test("公用電腦:勾選後登入,工作階段 cookie 沒有 refresh token", async ({ page }) => {
  await page.goto("/login");
  await page.getByLabel("電子郵件").fill(E2E.ownerEmail);
  await page.getByLabel("密碼").fill(E2E.ownerPassword);
  await page.getByLabel("這是公用或不安全的電腦").check();
  await page.getByRole("button", { name: "登入" }).click();

  await expect(page.locator("#auth")).toContainText("公用電腦模式");
  expect((await page.context().cookies()).map((c) => c.name).sort()).toEqual(["__Host-kb_at", "__Host-kb_mode"]);
});
