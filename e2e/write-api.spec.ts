import { expect, test, type APIResponse } from "@playwright/test";
import { SEED } from "../test/support/mock-data.ts";
import { E2E } from "./constants.ts";

// API 層級的端對端(真實 workerd + 假 Supabase):擁有者的寫入流程。
// 本機設定(wrangler.e2e.jsonc)沒有 AI binding,所以「發布」會回 502 embedding_unavailable——正好驗證「嵌入失敗時完全不寫入」。
const uniqueIp = () => `2001:db8:${Math.floor(Math.random() * 0xffff).toString(16)}:${Math.floor(Math.random() * 0xffff).toString(16)}::1`;
const cookieHeader = (res: APIResponse) =>
  res.headersArray().filter((h) => h.name.toLowerCase() === "set-cookie" && !/Max-Age=0/i.test(h.value)).map((h) => h.value.split(";")[0]).join("; ");

test("擁有者寫入流程:建立草稿 → 只有擁有者看得到 → 修改 → 發布因沒有 AI 而被拒且沒有部分寫入 → 刪除", async ({ request, playwright }) => {
  const ip = uniqueIp();
  const login = await request.post("/api/auth/login", {
    headers: { "X-KB-CSRF": "1", Origin: E2E.workerUrl, "CF-Connecting-IP": ip },
    data: { email: E2E.ownerEmail, password: E2E.ownerPassword },
  });
  expect(login.status()).toBe(200);
  const base = { "X-KB-CSRF": "1", Origin: E2E.workerUrl, "CF-Connecting-IP": ip, Cookie: cookieHeader(login) };
  const anonymous = await playwright.request.newContext({ baseURL: E2E.workerUrl, extraHTTPHeaders: { "CF-Connecting-IP": ip } });
  try {
    const created = await request.post("/api/articles", { headers: base, data: { title: "e2e 草稿", contentMd: "# 內文", tagIds: [SEED.tag.react] } });
    expect(created.status()).toBe(201);
    const { id, status } = (await created.json()) as { id: string; status: string };
    expect(status).toBe("draft");

    expect((await anonymous.get(`/api/articles/${id}`)).status()).toBe(404); // 草稿對匿名不存在
    const asOwner = await request.get(`/api/articles/${id}`, { headers: base });
    expect(asOwner.status()).toBe(200);
    expect(await asOwner.json()).toMatchObject({ title: "e2e 草稿", status: "draft" });

    const patched = await request.patch(`/api/articles/${id}`, { headers: base, data: { title: "e2e 改過", tagIds: [SEED.tag.react, SEED.tag.vue] } });
    expect(patched.status()).toBe(200);
    expect(await patched.json()).toMatchObject({ id, title: "e2e 改過", status: "draft" });

    const publish = await request.patch(`/api/articles/${id}`, { headers: base, data: { status: "published" } });
    expect(publish.status()).toBe(502);
    expect(await publish.json()).toMatchObject({ code: "embedding_unavailable" });
    const stillDraft = await request.get(`/api/articles/${id}`, { headers: base });
    expect(await stillDraft.json()).toMatchObject({ status: "draft" }); // 沒有任何部分寫入

    expect((await request.delete(`/api/articles/${id}`, { headers: base })).status()).toBe(200);
    expect((await request.delete(`/api/articles/${id}`, { headers: base })).status()).toBe(404);
    expect((await request.get(`/api/articles/${id}`, { headers: base })).status()).toBe(404);
  } finally {
    await anonymous.dispose();
  }
});

test("匿名與缺 CSRF 的寫入請求都被擋下;未知欄位 400", async ({ request, playwright }) => {
  const ip = uniqueIp();
  const anonymous = await playwright.request.newContext({ baseURL: E2E.workerUrl, extraHTTPHeaders: { "CF-Connecting-IP": ip, "X-KB-CSRF": "1", Origin: E2E.workerUrl } });
  try {
    expect((await anonymous.post("/api/articles", { data: { title: "x" } })).status()).toBe(401);
    expect((await anonymous.patch(`/api/articles/${SEED.article.one}`, { data: { title: "x" } })).status()).toBe(401);
    expect((await anonymous.delete(`/api/articles/${SEED.article.one}`)).status()).toBe(401);
  } finally {
    await anonymous.dispose();
  }
  const login = await request.post("/api/auth/login", {
    headers: { "X-KB-CSRF": "1", Origin: E2E.workerUrl, "CF-Connecting-IP": ip },
    data: { email: E2E.ownerEmail, password: E2E.ownerPassword },
  });
  const cookies = cookieHeader(login);
  const noCsrf = await request.post("/api/articles", { headers: { Origin: E2E.workerUrl, "CF-Connecting-IP": ip, Cookie: cookies }, data: { title: "x" } });
  expect(noCsrf.status()).toBe(403);
  const unknown = await request.post("/api/articles", { headers: { "X-KB-CSRF": "1", Origin: E2E.workerUrl, "CF-Connecting-IP": ip, Cookie: cookies }, data: { title: "x", id: SEED.article.one } });
  expect(unknown.status()).toBe(400);
});

// 樂觀並行控制(遷移 0014):真實 workerd + 假 Supabase(假貨的 save_article 與資料庫行為一致,見 mock-supabase-save-article.test.ts)。
test("並行控制:帶『目前的』updatedAt 的 PATCH 成功;之後再拿同一個(已經舊了)的 → 409 article_stale 且內容不變", async ({ request }) => {
  const ip = uniqueIp();
  const login = await request.post("/api/auth/login", {
    headers: { "X-KB-CSRF": "1", Origin: E2E.workerUrl, "CF-Connecting-IP": ip },
    data: { email: E2E.ownerEmail, password: E2E.ownerPassword },
  });
  const base = { "X-KB-CSRF": "1", Origin: E2E.workerUrl, "CF-Connecting-IP": ip, Cookie: cookieHeader(login) };
  const created = await request.post("/api/articles", { headers: base, data: { title: "並行控制 e2e", contentMd: "v1" } });
  const { id } = (await created.json()) as { id: string };
  try {
    const loaded = (await (await request.get(`/api/articles/${id}`, { headers: base })).json()) as { updatedAt: string };
    expect(typeof loaded.updatedAt).toBe("string");
    await new Promise((r) => setTimeout(r, 20)); // 假 Supabase 的時間戳記是毫秒
    const first = await request.patch(`/api/articles/${id}`, { headers: base, data: { title: "第一個分頁", updatedAt: loaded.updatedAt } });
    expect(first.status()).toBe(200);
    // 第二個分頁還拿著舊的 updatedAt
    const second = await request.patch(`/api/articles/${id}`, { headers: base, data: { title: "第二個分頁(不該寫入)", updatedAt: loaded.updatedAt } });
    expect(second.status()).toBe(409);
    expect(await second.json()).toMatchObject({ code: "article_stale" });
    const now = (await (await request.get(`/api/articles/${id}`, { headers: base })).json()) as { title: string };
    expect(now.title).toBe("第一個分頁");
  } finally {
    await request.delete(`/api/articles/${id}`, { headers: base });
  }
});
