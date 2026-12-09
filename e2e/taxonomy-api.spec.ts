import { expect, test, type APIRequestContext, type APIResponse } from "@playwright/test";
import { SEED } from "../test/support/mock-data.ts";
import { E2E } from "./constants.ts";

// API 層級的端對端(真實 workerd + 假 Supabase):分類與標籤管理、批次操作。
// 只動自己建立的分類 / 標籤 / 文章,結束時清掉,不污染共用的種子資料(其他 spec 共用同一個假 Supabase)。
const uniqueIp = () => `2001:db8:${Math.floor(Math.random() * 0xffff).toString(16)}:${Math.floor(Math.random() * 0xffff).toString(16)}::1`;
const cookieHeader = (res: APIResponse) =>
  res.headersArray().filter((h) => h.name.toLowerCase() === "set-cookie" && !/Max-Age=0/i.test(h.value)).map((h) => h.value.split(";")[0]).join("; ");

async function ownerHeaders(request: APIRequestContext) {
  const ip = uniqueIp();
  const login = await request.post("/api/auth/login", {
    headers: { "X-KB-CSRF": "1", Origin: E2E.workerUrl, "CF-Connecting-IP": ip },
    data: { email: E2E.ownerEmail, password: E2E.ownerPassword },
  });
  expect(login.status()).toBe(200);
  return { "X-KB-CSRF": "1", Origin: E2E.workerUrl, "CF-Connecting-IP": ip, Cookie: cookieHeader(login) };
}

type Taxonomy = { categories: Array<{ id: string; name: string; parentId: string | null; articleCount: number }>; tags: Array<{ id: string; name: string; articleCount: number }> };

test("管理頁清單:擁有者看得到分類與標籤的文章數(含草稿)", async ({ request }) => {
  const headers = await ownerHeaders(request);
  const res = await request.get("/api/admin/taxonomy", { headers });
  expect(res.status()).toBe(200);
  const t = (await res.json()) as Taxonomy;
  const cat = (id: string) => t.categories.find((c) => c.id === id);
  const tag = (id: string) => t.tags.find((x) => x.id === id);
  expect(cat(SEED.cat.frontend)).toMatchObject({ name: "Frontend", parentId: SEED.cat.programming, articleCount: 2 }); // 文章一 + 草稿
  expect(cat(SEED.cat.programming)).toMatchObject({ parentId: null });
  expect(tag(SEED.tag.react)).toMatchObject({ articleCount: 2 });
  expect(tag(SEED.tag.secret)).toMatchObject({ articleCount: 1 }); // 只掛在草稿上,仍計入
});

test("分類:新增 / 預檢錯誤碼 / 搬移 / 刪除(有文章時文章變未分類)", async ({ request }) => {
  const h = await ownerHeaders(request);
  const make = async (name: string, parentId?: string) => request.post("/api/categories", { headers: h, data: parentId ? { name, parentId } : { name } });

  const top = (await (await make("  e2e 大分類 ")).json()) as { id: string; name: string; parentId: null };
  expect(top).toMatchObject({ name: "e2e 大分類", parentId: null });
  const childRes = await make("e2e 子分類", top.id);
  expect(childRes.status()).toBe(201);
  const child = (await childRes.json()) as { id: string };

  // 預檢錯誤碼
  const tooDeep = await make("太深", child.id);
  expect(tooDeep.status()).toBe(409);
  expect(await tooDeep.json()).toMatchObject({ code: "category_depth" });
  const cycle = await request.patch(`/api/categories/${top.id}`, { headers: h, data: { parentId: child.id } });
  expect(await cycle.json()).toMatchObject({ code: "category_cycle" });
  const hasChildren = await request.patch(`/api/categories/${top.id}`, { headers: h, data: { parentId: SEED.cat.programming } });
  expect(await hasChildren.json()).toMatchObject({ code: "category_has_children" });
  const delParent = await request.delete(`/api/categories/${top.id}`, { headers: h });
  expect(delParent.status()).toBe(409);
  expect(await delParent.json()).toMatchObject({ code: "category_has_children" });
  expect((await make("孤兒", "c9999999-9999-4999-8999-999999999999")).status()).toBe(404);

  // 改名、搬到另一個大分類
  const renamed = await request.patch(`/api/categories/${child.id}`, { headers: h, data: { name: "改過的子分類" } });
  expect(await renamed.json()).toEqual({ id: child.id, name: "改過的子分類", parentId: top.id });
  const moved = await request.patch(`/api/categories/${child.id}`, { headers: h, data: { parentId: SEED.cat.programming } });
  expect(await moved.json()).toEqual({ id: child.id, name: "改過的子分類", parentId: SEED.cat.programming });

  // 刪除:有文章 → 允許,文章變未分類
  const article = (await (await request.post("/api/articles", { headers: h, data: { title: "e2e 分類測試文章", categoryId: child.id } })).json()) as { id: string };
  const before = (await (await request.get("/api/admin/taxonomy", { headers: h })).json()) as Taxonomy;
  expect(before.categories.find((c) => c.id === child.id)?.articleCount).toBe(1);
  expect((await request.delete(`/api/categories/${child.id}`, { headers: h })).status()).toBe(200);
  expect(await (await request.get(`/api/articles/${article.id}`, { headers: h })).json()).toMatchObject({ category: null });
  expect((await request.delete(`/api/categories/${child.id}`, { headers: h })).status()).toBe(404);
  expect((await request.delete(`/api/categories/${top.id}`, { headers: h })).status()).toBe(200);
  expect((await request.delete(`/api/articles/${article.id}`, { headers: h })).status()).toBe(200);
});

test("標籤與批次:新增 / 重名 / 改名 / 批次加標籤 / 合併 / 批次改分類 / 批次刪除(整批回滾)", async ({ request }) => {
  const h = await ownerHeaders(request);
  const newTag = async (name: string) => request.post("/api/tags", { headers: h, data: { name } });
  const a = (await (await newTag("e2e-alpha")).json()) as { id: string; name: string };
  expect(a.name).toBe("e2e-alpha");
  const dup = await newTag("E2E-ALPHA");
  expect(dup.status()).toBe(409);
  expect(await dup.json()).toMatchObject({ code: "tag_exists" });
  const b = (await (await newTag("e2e-beta")).json()) as { id: string };
  const renamed = await request.patch(`/api/tags/${b.id}`, { headers: h, data: { name: "e2e-beta-2" } });
  expect(await renamed.json()).toEqual({ id: b.id, name: "e2e-beta-2" });
  expect((await request.patch(`/api/tags/${b.id}`, { headers: h, data: { name: "E2E-ALPHA" } })).status()).toBe(409);

  const mk = async (title: string) => ((await (await request.post("/api/articles", { headers: h, data: { title } })).json()) as { id: string }).id;
  const [x, y] = [await mk("e2e 批次一"), await mk("e2e 批次二")];

  // 批次加標籤;重複加不會出錯
  const added = await request.post("/api/articles/batch/tags", { headers: h, data: { ids: [x, y], tagIds: [a.id] } });
  expect(await added.json()).toEqual({ count: 2 });
  expect((await request.post("/api/articles/batch/tags", { headers: h, data: { ids: [x], tagIds: [a.id, b.id] } })).status()).toBe(200);
  const tagNames = async (id: string) => ((await (await request.get(`/api/articles/${id}`, { headers: h })).json()) as { tags: Array<{ name: string }> }).tags.map((t) => t.name).sort();
  expect(await tagNames(x)).toEqual(["e2e-alpha", "e2e-beta-2"]);

  // 合併 alpha → beta:關聯去重(x 原本兩個都有)
  const merged = await request.post(`/api/tags/${a.id}/merge`, { headers: h, data: { targetId: b.id } });
  expect(await merged.json()).toEqual({ id: b.id, name: "e2e-beta-2" });
  expect(await tagNames(x)).toEqual(["e2e-beta-2"]);
  expect(await tagNames(y)).toEqual(["e2e-beta-2"]);
  expect((await request.post(`/api/tags/${a.id}/merge`, { headers: h, data: { targetId: b.id } })).status()).toBe(404); // 來源已不存在
  expect((await request.post(`/api/tags/${b.id}/merge`, { headers: h, data: { targetId: b.id } })).status()).toBe(400);

  // 批次改分類(含「未分類」)
  const cat = (await (await request.post("/api/categories", { headers: h, data: { name: "e2e 批次分類" } })).json()) as { id: string };
  expect(await (await request.post("/api/articles/batch/category", { headers: h, data: { ids: [x, y], categoryId: cat.id } })).json()).toEqual({ count: 2 });
  expect(await (await request.get(`/api/articles/${x}`, { headers: h })).json()).toMatchObject({ category: { id: cat.id } });
  expect(await (await request.post("/api/articles/batch/category", { headers: h, data: { ids: [x, y], categoryId: null } })).json()).toEqual({ count: 2 });

  // 批次刪除:其中一個 id 不存在 → 整批回滾(x、y 都還在)
  const ghost = "d9999999-9999-4999-8999-999999999999";
  expect((await request.post("/api/articles/batch/delete", { headers: h, data: { ids: [x, y, ghost] } })).status()).toBe(400);
  expect((await request.get(`/api/articles/${x}`, { headers: h })).status()).toBe(200);
  expect(await (await request.post("/api/articles/batch/delete", { headers: h, data: { ids: [x, y] } })).json()).toEqual({ count: 2 });
  expect((await request.get(`/api/articles/${y}`, { headers: h })).status()).toBe(404);

  expect((await request.delete(`/api/tags/${b.id}`, { headers: h })).status()).toBe(200);
  expect((await request.delete(`/api/tags/${b.id}`, { headers: h })).status()).toBe(404);
  expect((await request.delete(`/api/categories/${cat.id}`, { headers: h })).status()).toBe(200);
});

test("匿名、缺 CSRF 與夾帶內部欄位的請求都被擋下", async ({ request, playwright }) => {
  const ip = uniqueIp();
  const anonymous = await playwright.request.newContext({ baseURL: E2E.workerUrl, extraHTTPHeaders: { "CF-Connecting-IP": ip, "X-KB-CSRF": "1", Origin: E2E.workerUrl } });
  try {
    const id = SEED.cat.programming;
    expect((await anonymous.get("/api/admin/taxonomy")).status()).toBe(401);
    for (const [method, path, data] of [
      ["post", "/api/categories", { name: "x" }],
      ["patch", `/api/categories/${id}`, { name: "x" }],
      ["delete", `/api/categories/${id}`, undefined],
      ["post", "/api/tags", { name: "x" }],
      ["patch", `/api/tags/${SEED.tag.react}`, { name: "x" }],
      ["delete", `/api/tags/${SEED.tag.react}`, undefined],
      ["post", `/api/tags/${SEED.tag.react}/merge`, { targetId: SEED.tag.vue }],
      ["post", "/api/articles/batch/delete", { ids: [SEED.article.one] }],
      ["post", "/api/articles/batch/category", { ids: [SEED.article.one], categoryId: null }],
      ["post", "/api/articles/batch/tags", { ids: [SEED.article.one], tagIds: [SEED.tag.react] }],
    ] as const) {
      expect((await anonymous[method](path, { data })).status(), `${method} ${path}`).toBe(401);
    }
  } finally {
    await anonymous.dispose();
  }
  const h = await ownerHeaders(request);
  const { "X-KB-CSRF": _csrf, ...noCsrf } = h;
  expect((await request.post("/api/tags", { headers: noCsrf, data: { name: "x" } })).status()).toBe(403);
  expect((await request.post("/api/articles/batch/delete", { headers: noCsrf, data: { ids: [SEED.article.one] } })).status()).toBe(403);
  // 夾帶內部欄位 → 400
  expect((await request.post("/api/articles/batch/category", { headers: h, data: { ids: [SEED.article.one], categoryId: null, status: "published" } })).status()).toBe(400);
  expect((await request.post("/api/categories", { headers: h, data: { name: "x", id: SEED.cat.programming } })).status()).toBe(400);
  // 種子資料沒被動到
  expect((await request.get(`/api/articles/${SEED.article.one}`, { headers: h })).status()).toBe(200);
});
