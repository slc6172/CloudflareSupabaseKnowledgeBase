import { expect, test, type APIResponse } from "@playwright/test";
import { E2E } from "./constants.ts";

// API 層級的端對端(真實 workerd + 假 Supabase):用量與健康頁的資料、安全事件計數、Cron 保活。
// 這裡驗證的是「真實的 Durable Object 與 waitUntil」:請求結束後的計數真的寫進去、scheduled 處理器真的跑得動。
const uniqueIp = () => `2001:db8:${Math.floor(Math.random() * 0xffff).toString(16)}:${Math.floor(Math.random() * 0xffff).toString(16)}::2`;
const cookieHeader = (res: APIResponse) =>
  res.headersArray().filter((h) => h.name.toLowerCase() === "set-cookie" && !/Max-Age=0/i.test(h.value)).map((h) => h.value.split(";")[0]).join("; ");

test("用量頁:匿名 401;擁有者 200;安全事件與 Cron 保活的計數真的寫進 Limiter DO", async ({ request }) => {
  const ip = uniqueIp();
  const headers = { "X-KB-CSRF": "1", Origin: E2E.workerUrl, "CF-Connecting-IP": ip };

  expect((await request.get("/api/admin/usage", { headers })).status()).toBe(401);

  const login = await request.post("/api/auth/login", { headers, data: { email: E2E.ownerEmail, password: E2E.ownerPassword } });
  expect(login.status()).toBe(200);
  const owner = { ...headers, Cookie: cookieHeader(login) };

  // 產生一個安全事件(缺 CSRF 標頭 → csrf_rejected),並觸發 Cron(wrangler dev --test-scheduled)
  expect((await request.post("/api/ask", { headers: { ...owner, "X-KB-CSRF": "" }, data: { question: "q" } })).status()).toBe(403);
  const cron = await request.get("/cdn-cgi/handler/scheduled", { headers: { "CF-Connecting-IP": ip } });
  expect(cron.status()).toBe(200);

  // waitUntil / scheduled 的寫入在回應之後才完成:輪詢到出現為止(最多 10 秒)
  let body: Record<string, any> = {};
  await expect
    .poll(
      async () => {
        const res = await request.get("/api/admin/usage", { headers: owner });
        expect(res.status()).toBe(200);
        body = await res.json();
        return [body.events.csrf_rejected >= 1, body.keepalive.ok];
      },
      { timeout: 10_000, intervals: [200, 500, 1000] },
    )
    .toEqual([true, true]);

  expect(body.limiter).toEqual({ available: true });
  expect(body.warnings).not.toContain("limiter_unavailable");
  expect(body.keepalive.lastSuccessAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  expect(body.keepalive.intervalDays).toBe(3);
  expect(body.ai.model).toBe("gemini-3.5-flash-lite");
  expect(body.limits.ragMatchCount).toBe(8);
  expect(JSON.stringify(body)).not.toContain(E2E.limiterSalt);
  expect(JSON.stringify(body)).not.toContain(E2E.turnstileSecretKey);
  expect(JSON.stringify(body)).not.toContain(E2E.geminiApiKey);
});

// 重建向量:本機設定(wrangler.e2e.jsonc)沒有 AI binding,所以真正的嵌入跑不起來。
// 這裡驗證的是「真實 workerd + 真實 Limiter DO + 假 Supabase」能走到的部分:存取、驗證、待重建筆數,
// 以及嵌入失敗時完全不寫入(待重建筆數不變)。
test("重建向量:匿名 401;請求驗證 400;沒有 AI binding → 502 且待重建筆數不變", async ({ request }) => {
  const ip = uniqueIp();
  const headers = { "X-KB-CSRF": "1", Origin: E2E.workerUrl, "CF-Connecting-IP": ip };

  expect((await request.post("/api/admin/reindex", { headers, data: {} })).status()).toBe(401);

  const login = await request.post("/api/auth/login", { headers, data: { email: E2E.ownerEmail, password: E2E.ownerPassword } });
  expect(login.status()).toBe(200);
  const owner = { ...headers, Cookie: cookieHeader(login) };

  const pendingOf = async () => ((await (await request.get("/api/admin/usage", { headers: owner })).json()) as { reindex: { pending: number | null } }).reindex.pending;
  const before = await pendingOf();
  expect(Number.isInteger(before)).toBe(true);
  expect(before).toBeGreaterThan(0); // 種子文章都還沒有段落

  expect((await request.post("/api/admin/reindex", { headers: owner, data: { model: "@cf/other/model" } })).status()).toBe(400);
  expect((await request.post("/api/admin/reindex", { headers: owner, data: { after: "not-a-uuid" } })).status()).toBe(400);

  const res = await request.post("/api/admin/reindex", { headers: owner, data: {} });
  expect(res.status()).toBe(502);
  expect(await res.json()).toMatchObject({ code: "embedding_unavailable" });
  expect(await pendingOf()).toBe(before);
});
