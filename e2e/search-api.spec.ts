import { expect, test, type APIResponse } from "@playwright/test";
import { SEED } from "../test/support/mock-data.ts";
import { E2E } from "./constants.ts";

// API 層級的端對端(真實 workerd + 真實 Limiter DO + 假 Supabase)。本機設定沒有 AI binding,所以語意搜尋一律降級成關鍵字
// (degraded: "quota"),正好驗證降級路徑與「公開回應不含段落 / 距離」;語意本身由 SQL 測試與單元測試覆蓋。
const uniqueIp = () => `2001:db8:${Math.floor(Math.random() * 0xffff).toString(16)}:${Math.floor(Math.random() * 0xffff).toString(16)}::1`;
type Req = Parameters<Parameters<typeof test>[2]>[0]["request"];
const get = (request: Req, path: string, headers: Record<string, string> = {}) => request.get(path, { headers: { "CF-Connecting-IP": uniqueIp(), ...headers } });
const titles = async (res: APIResponse) => ((await res.json()) as { items: Array<{ title: string }> }).items.map((i) => i.title);
const cookieHeader = (res: APIResponse) => res.headersArray().filter((h) => h.name.toLowerCase() === "set-cookie" && !/Max-Age=0/i.test(h.value)).map((h) => h.value.split(";")[0]).join("; ");

test("匿名:只搜得到已發布文章;沒有 AI 時降級成關鍵字並說明原因;回應不含段落與距離", async ({ request }) => {
  const res = await get(request, `/api/search?q=${encodeURIComponent("第二篇")}`);
  expect(res.status()).toBe(200);
  expect(res.headers()["cache-control"]).toBe("no-store");
  expect(await titles(res)).toEqual(["已發布文章二"]);
  const body = await res.json();
  expect(body).toMatchObject({ semantic: false, degraded: "quota" });
  expect(JSON.stringify(body)).not.toMatch(/best_chunk|semantic_distance|bestChunk/);

  expect(await titles(await get(request, `/api/search?q=${encodeURIComponent("草稿")}`))).toEqual([]); // 草稿對匿名不存在
});

test("標籤 AND 篩選;驗證失敗一律 400", async ({ request }) => {
  const q = encodeURIComponent("文章");
  expect((await titles(await get(request, `/api/search?q=${q}&tags=${SEED.tag.react}`))).sort()).toEqual(["已發布文章一", "已發布文章二"]);
  expect(await titles(await get(request, `/api/search?q=${q}&tags=${SEED.tag.react},${SEED.tag.vue}`))).toEqual(["已發布文章一"]);
  expect((await get(request, "/api/search")).status()).toBe(400);
  const tooLong = await get(request, `/api/search?q=${"字".repeat(201)}`);
  expect(tooLong.status()).toBe(400);
  expect(await tooLong.json()).toMatchObject({ code: "query_too_long" });
  expect((await get(request, `/api/search?q=x&tags=not-a-uuid`)).status()).toBe(400);
});

test("擁有者的搜尋包含草稿(帶有效工作階段)", async ({ request }) => {
  const ip = uniqueIp();
  const login = await request.post("/api/auth/login", {
    headers: { "X-KB-CSRF": "1", Origin: E2E.workerUrl, "CF-Connecting-IP": ip },
    data: { email: E2E.ownerEmail, password: E2E.ownerPassword },
  });
  expect(login.status()).toBe(200);
  const res = await request.get(`/api/search?q=${encodeURIComponent("草稿")}`, { headers: { "CF-Connecting-IP": ip, Cookie: cookieHeader(login) } });
  expect(await titles(res)).toEqual(["草稿文章"]);
});

test("相關文章:匿名拿得到(不含距離),草稿來源對匿名是空陣列", async ({ request }) => {
  const res = await get(request, `/api/articles/${SEED.article.one}/related`);
  expect(res.status()).toBe(200);
  expect(await titles(res)).toEqual(["已發布文章二"]);
  expect(JSON.stringify(await res.json())).not.toMatch(/semantic_distance|distance/i);
  expect(await titles(await get(request, `/api/articles/${SEED.article.draft}/related`))).toEqual([]);
  expect((await get(request, "/api/articles/not-a-uuid/related")).status()).toBe(404);
});
