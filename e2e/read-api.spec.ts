import { expect, test, type APIResponse } from "@playwright/test";
import { SEED } from "../test/support/mock-data.ts";
import { E2E } from "./constants.ts";

// API 層級的端對端(不需要瀏覽器):真實的 workerd + 靜態資產 + 假 Supabase(含 PostgREST 讀取端點與 RLS 語意)。
const uniqueIp = () => `2001:db8:${Math.floor(Math.random() * 0xffff).toString(16)}:${Math.floor(Math.random() * 0xffff).toString(16)}::1`;
type Req = Parameters<Parameters<typeof test>[2]>[0]["request"];
const get = (request: Req, path: string, headers: Record<string, string> = {}) =>
  request.get(path, { headers: { "CF-Connecting-IP": uniqueIp(), ...headers } });
const titles = async (res: APIResponse) => ((await res.json()) as { items: Array<{ title: string }> }).items.map((i) => i.title);
const cookieHeader = (res: APIResponse) =>
  res.headersArray().filter((h) => h.name.toLowerCase() === "set-cookie" && !/Max-Age=0/i.test(h.value)).map((h) => h.value.split(";")[0]).join("; ");

test("匿名:列表只有已發布文章(草稿不存在),camelCase、含 total;回應帶安全標頭且不快取給瀏覽器", async ({ request }) => {
  const res = await get(request, "/api/articles");

  expect(res.status()).toBe(200);
  expect(await titles(res)).toEqual(["已發布文章二", "已發布文章一"]);
  const body = await res.json();
  expect(body).toMatchObject({ page: 1, pageSize: 20, total: 2 });
  expect(body.items[1]).toMatchObject({ id: SEED.article.one, categoryName: "Frontend", tags: [{ name: "react" }, { name: "vue" }] });
  expect(res.headers()["cache-control"]).toBe("no-store");
  expect(res.headers()["content-security-policy"]).toContain("default-src 'none'");
  expect(JSON.stringify(body)).not.toContain("草稿");
  expect(JSON.stringify(body)).not.toContain("secret-topic");
});

test("篩選與分頁:父分類包含子分類、標籤 AND、pageSize / page", async ({ request }) => {
  expect(await titles(await get(request, `/api/articles?category=${SEED.cat.programming}`))).toEqual(["已發布文章一"]);
  expect(await titles(await get(request, `/api/articles?tags=${SEED.tag.react},${SEED.tag.vue}`))).toEqual(["已發布文章一"]);
  expect(await titles(await get(request, `/api/articles?tags=${SEED.tag.react}`))).toEqual(["已發布文章二", "已發布文章一"]);

  const second = await (await get(request, "/api/articles?page=2&pageSize=1")).json();
  expect(second.items.map((i: { title: string }) => i.title)).toEqual(["已發布文章一"]);
  expect(second).toMatchObject({ page: 2, pageSize: 1, total: 2 });
});

test("不合法的參數 → 400,而且不會被傳到資料庫", async ({ request }) => {
  for (const query of ["page=0", "pageSize=999", "category=nope", "tags=a,b", "page=1.5"]) {
    const res = await get(request, `/api/articles?${query}`);
    expect(res.status(), query).toBe(400);
    expect(await res.json()).toEqual({ code: "bad_request", message: expect.any(String) });
  }
});

test("單篇:已發布 → 200(含 contentMd);草稿、不存在、id 格式錯誤 → 完全相同的 404", async ({ request }) => {
  const ok = await get(request, `/api/articles/${SEED.article.one}`);
  expect(ok.status()).toBe(200);
  expect(await ok.json()).toMatchObject({ id: SEED.article.one, status: "published", category: { name: "Frontend" } });
  expect(((await (await get(request, `/api/articles/${SEED.article.one}`)).json()) as { contentMd: string }).contentMd).toContain("# 大標題");

  const bodies: string[] = [];
  for (const id of [SEED.article.draft, "d0000000-0000-4000-8000-0000000000ff", "not-a-uuid"]) {
    const res = await get(request, `/api/articles/${id}`);
    expect(res.status(), id).toBe(404);
    bodies.push(await res.text());
  }
  expect(new Set(bodies).size).toBe(1);
});

test("分類、標籤、標籤用量", async ({ request }) => {
  expect(((await (await get(request, "/api/categories")).json()) as { categories: unknown[] }).categories).toEqual([
    { id: SEED.cat.programming, name: "Programming", parentId: null },
    { id: SEED.cat.frontend, name: "Frontend", parentId: SEED.cat.programming },
  ]);
  expect(((await (await get(request, "/api/tags")).json()) as { tags: unknown[] }).tags).toHaveLength(3);
  const usage = ((await (await get(request, "/api/tags/usage")).json()) as { tags: Array<{ name: string; articleCount: number }> }).tags;
  expect(Object.fromEntries(usage.map((t) => [t.name, t.articleCount]))).toEqual({ react: 2, vue: 1, "secret-topic": 0 });
});

test("擁有者看得到草稿(使用者 JWT 一路送到資料庫,由 RLS 決定);而且不會污染匿名的快取", async ({ request, playwright }) => {
  const ip = uniqueIp();
  // 匿名請求必須用「全新、沒有 cookie」的 context:Playwright 的 request 夾具會自動保存登入回應的 cookie,
  // 若共用同一個 context,登入後的「匿名」請求其實帶著擁有者的 cookie。
  const anonymous = await playwright.request.newContext({ baseURL: E2E.workerUrl, extraHTTPHeaders: { "CF-Connecting-IP": ip } });
  try {
    const anonymousBefore = await titles(await anonymous.get("/api/articles"));

    const login = await request.post("/api/auth/login", {
      headers: { "X-KB-CSRF": "1", Origin: E2E.workerUrl, "CF-Connecting-IP": ip },
      data: { email: E2E.ownerEmail, password: E2E.ownerPassword },
    });
    expect(login.status()).toBe(200);
    const cookies = cookieHeader(login);

    const owner = await request.get("/api/articles", { headers: { "CF-Connecting-IP": ip, Cookie: cookies } });
    expect(await titles(owner)).toEqual(["草稿文章", "已發布文章二", "已發布文章一"]);
    const draft = await request.get(`/api/articles/${SEED.article.draft}`, { headers: { "CF-Connecting-IP": ip, Cookie: cookies } });
    expect(draft.status()).toBe(200);
    expect(await draft.json()).toMatchObject({ status: "draft" });

    const anonymousAfter = await titles(await anonymous.get("/api/articles"));
    expect(anonymousBefore).toEqual(["已發布文章二", "已發布文章一"]);
    expect(anonymousAfter).toEqual(anonymousBefore); // 擁有者的結果(含草稿)沒有進共用快取
    expect((await anonymous.get(`/api/articles/${SEED.article.draft}`)).status()).toBe(404);
  } finally {
    await anonymous.dispose();
  }
});

test("粗略限流:同一個 IP 在一分鐘內超過上限 → 429 + Retry-After(本機模擬)", async ({ request }) => {
  const ip = uniqueIp();
  let limited: APIResponse | null = null;
  const attempts = E2E.apiRateLimitPerMinute + 40; // e2e 的上限(wrangler.e2e.jsonc,見 constants.ts)再多一點
  // 本機模擬的計數視窗對齊牆鐘(每整分鐘歸零)。若這一輪剛好跨過整分鐘,計數被歸零而打不到上限,
  // 所以最多跑兩輪:第二輪一定落在同一個新視窗內(一輪只要幾秒)。
  for (let round = 0; round < 2 && !limited; round++) {
    for (let i = 0; i < attempts && !limited; i++) {
      const res = await request.get("/api/health", { headers: { "CF-Connecting-IP": ip } });
      if (res.status() === 429) limited = res;
    }
  }

  expect(limited, `${attempts} 次請求內應該被限流`).not.toBeNull();
  expect(limited!.headers()["retry-after"]).toBe("60");
  expect(await limited!.json()).toEqual({ code: "rate_limited", message: expect.any(String) });
  // 別的 IP 不受影響
  expect((await request.get("/api/health", { headers: { "CF-Connecting-IP": uniqueIp() } })).status()).toBe(200);
});
