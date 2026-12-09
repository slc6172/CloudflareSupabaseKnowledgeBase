import { expect, test, type APIResponse } from "@playwright/test";
import { E2E } from "./constants.ts";

// API 層級的端對端(真實 workerd + 假 Supabase):AI 問答。
// 本機設定(wrangler.e2e.jsonc)沒有 Workers AI binding,所以取不到查詢向量:真實 workerd 下走得到的是
// 「路由已註冊、只有擁有者、CSRF、驗證、取不到向量時 503 且不降級」。成功路徑由 worker 專案的整合測試守住,
// 真實的 Gemini 呼叫只能在部署後以 smoke 驗證(HITL)。
const uniqueIp = () => `2001:db8:${Math.floor(Math.random() * 0xffff).toString(16)}:${Math.floor(Math.random() * 0xffff).toString(16)}::1`;
const cookieHeader = (res: APIResponse) =>
  res.headersArray().filter((h) => h.name.toLowerCase() === "set-cookie" && !/Max-Age=0/i.test(h.value)).map((h) => h.value.split(";")[0]).join("; ");

test("AI 問答:匿名 401、缺 CSRF 403、驗證 400;擁有者在取不到查詢向量時 503(不降級、不洩漏細節)", async ({ request }) => {
  const ip = uniqueIp();
  const headers = { "X-KB-CSRF": "1", Origin: E2E.workerUrl, "CF-Connecting-IP": ip };
  const body = { question: "什麼是 RAG?", history: [] };

  expect((await request.post("/api/ask", { headers, data: body })).status()).toBe(401);

  const login = await request.post("/api/auth/login", { headers, data: { email: E2E.ownerEmail, password: E2E.ownerPassword } });
  expect(login.status()).toBe(200);
  const owner = { ...headers, Cookie: cookieHeader(login) };

  expect((await request.post("/api/ask", { headers: { ...owner, "X-KB-CSRF": "" }, data: body })).status()).toBe(403);
  const unknownField = await request.post("/api/ask", { headers: owner, data: { ...body, onlyPublished: false } });
  expect(unknownField.status()).toBe(400);

  const res = await request.post("/api/ask", { headers: owner, data: body });
  expect(res.status()).toBe(503);
  expect(await res.json()).toEqual({ code: "ai_retrieval_unavailable", message: "目前無法檢索文章(額度用完或服務忙碌),請稍後再試" });
  expect(await res.text()).not.toContain(E2E.geminiApiKey);
});
