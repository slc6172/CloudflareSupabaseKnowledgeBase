import { expect, test } from "@playwright/test";
import { SEED } from "../test/support/mock-data.ts";

// 瀏覽器層級(需要 chromium):真實的 DOM、CSP、History API。
test("首頁列出已發布文章;點標題進入詳情(站內導覽,不整頁重新載入);內容經過消毒", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#article-list li")).toHaveCount(2);
  await expect(page.getByText("草稿文章")).toHaveCount(0);

  await page.getByRole("link", { name: "已發布文章一" }).click();
  await expect(page).toHaveURL(`/a/${SEED.article.one}`);
  await expect(page.locator("article > h1")).toHaveText("已發布文章一");
  await expect(page.locator(".article-body h1")).toHaveText("大標題");

  // 消毒:<script> 沒有執行、事件屬性被移除、外部圖片被移除、連結帶 rel
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  await expect(page.locator(".article-body script")).toHaveCount(0);
  await expect(page.locator(".article-body img")).toHaveCount(0);
  await expect(page.locator(".article-body p[onclick]")).toHaveCount(0);
  await expect(page.locator('.article-body a[href="https://example.com"]')).toHaveAttribute("rel", "noopener noreferrer");

  await page.goBack();
  await expect(page.locator("#article-list li")).toHaveCount(2);
});

test("/a/<id> 可以直接開啟(分享連結);草稿與不存在的文章顯示同一個「找不到」畫面", async ({ page }) => {
  await page.goto(`/a/${SEED.article.two}`);
  await expect(page.locator("article > h1")).toHaveText("已發布文章二");

  for (const id of [SEED.article.draft, "d0000000-0000-4000-8000-0000000000ff", "not-a-uuid"]) {
    await page.goto(`/a/${id}`);
    await expect(page.getByRole("alert")).toContainText("找不到這篇文章");
  }
});

test("導覽抽屜:開啟 → 選分類 → 篩選並關閉;Escape 關閉並還焦點", async ({ page }) => {
  await page.goto("/");
  const toggle = page.getByRole("button", { name: "選單" });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");

  await page.getByRole("link", { name: "Programming" }).click();
  await expect(page).toHaveURL(`/?category=${SEED.cat.programming}`);
  await expect(page.locator("#article-list li")).toHaveCount(1);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");

  await toggle.click();
  await page.keyboard.press("Escape");
  await expect(toggle).toBeFocused();
});

test("點標籤篩選;「清除篩選」回到全部", async ({ page }) => {
  await page.goto("/");
  await page.locator("button[data-tag-id]", { hasText: "vue" }).click();
  await expect(page.locator("#article-list li")).toHaveCount(1);

  await page.getByRole("link", { name: "清除篩選" }).click();
  await expect(page.locator("#article-list li")).toHaveCount(2);
});

test("手機尺寸:抽屜是底部抽屜,內容不橫向溢出", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 700 });
  await page.goto("/");
  await page.getByRole("button", { name: "選單" }).click();

  const box = await page.locator("#nav-drawer").boundingBox();
  expect(box!.y + box!.height).toBeCloseTo(700, -1); // 貼齊視窗底部
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
