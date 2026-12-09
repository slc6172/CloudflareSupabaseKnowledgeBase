import { expect, test, type APIResponse } from "@playwright/test";
import { E2E } from "./constants.ts";

// API 層級的端對端(不需要瀏覽器):真實的 workerd + 靜態資產 + 假 Supabase。
// cookie 由測試手動管理(解析 Set-Cookie),因為要逐項驗證屬性。
const H = { "X-KB-CSRF": "1", Origin: E2E.workerUrl };
// 每個測試用自己的隨機 IPv6 /64(wrangler dev 的 Durable Object 狀態會跨次執行保留,共用 IP 會互相污染失敗計數)
const uniqueIp = () => `2001:db8:${Math.floor(Math.random() * 0xffff).toString(16)}:${Math.floor(Math.random() * 0xffff).toString(16)}::1`;
const from = (ip: string) => ({ ...H, "CF-Connecting-IP": ip });
type Jar = Record<string, string>;
const jarFrom = (res: APIResponse): Jar =>
  Object.fromEntries(
    res.headersArray().filter((h) => h.name.toLowerCase() === "set-cookie" && !/Max-Age=0/i.test(h.value)).map((h) => [h.value.split("=")[0]!, h.value.slice(h.value.indexOf("=") + 1, h.value.indexOf(";"))]),
  );
const cookieHeader = (jar: Jar) => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
const setCookies = (res: APIResponse) => res.headersArray().filter((h) => h.name.toLowerCase() === "set-cookie").map((h) => h.value);

type Req = Parameters<Parameters<typeof test>[2]>[0]["request"];
const login = (request: Req, extra: Record<string, unknown> = {}, ip = uniqueIp()) =>
  request.post("/api/auth/login", { headers: from(ip), data: { email: E2E.ownerEmail, password: E2E.ownerPassword, ...extra } });

test("未登入:/api/session 回 { authenticated: false }", async ({ request }) => {
  const res = await request.get("/api/session");
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ authenticated: false });
});

test("登入 → 真實的 Set-Cookie 屬性、回應沒有 token → 工作階段 → 登出 → 回到未登入", async ({ request }) => {
  const res = await login(request);
  expect(res.status()).toBe(200);
  const body = await res.json();
  expect(body).toMatchObject({ authenticated: true, mode: "default" });
  const jar = jarFrom(res);
  expect(Object.keys(jar).sort()).toEqual(["__Host-kb_at", "__Host-kb_mode", "__Host-kb_rt"]);
  expect(JSON.stringify(body)).not.toContain(jar["__Host-kb_at"]!);
  for (const header of setCookies(res)) {
    for (const attr of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/"]) expect(header).toContain(attr);
    expect(header.toLowerCase()).not.toContain("domain");
  }

  const session = await request.get("/api/session", { headers: { Cookie: cookieHeader(jar) } });
  expect(await session.json()).toMatchObject({ authenticated: true });

  const logout = await request.post("/api/auth/logout", { headers: { ...H, Cookie: cookieHeader(jar) } });
  expect(logout.status()).toBe(200);
  expect(setCookies(logout).filter((h) => /Max-Age=0/.test(h))).toHaveLength(3);
});

test("公用電腦模式:不下發 refresh token,工作階段為 short", async ({ request }) => {
  const res = await login(request, { publicComputer: true });
  const jar = jarFrom(res);
  expect(Object.keys(jar).sort()).toEqual(["__Host-kb_at", "__Host-kb_mode"]);
  const session = await request.get("/api/session", { headers: { Cookie: cookieHeader(jar) } });
  expect(await session.json()).toMatchObject({ authenticated: true, mode: "short" });
});

test("錯誤密碼 → 401 通用訊息、沒有 cookie;格式錯誤 → 400", async ({ request }) => {
  const wrong = await request.post("/api/auth/login", { headers: from(uniqueIp()), data: { email: E2E.ownerEmail, password: "nope" } });
  expect(wrong.status()).toBe(401);
  expect(await wrong.json()).toEqual({ code: "invalid_credentials", message: expect.any(String) });
  expect(setCookies(wrong)).toEqual([]);

  const bad = await request.post("/api/auth/login", { headers: from(uniqueIp()), data: { email: 123 } });
  expect(bad.status()).toBe(400);
});

test("CSRF:缺標頭 / 跨站 Origin → 403;任何回應都沒有 CORS 許可標頭", async ({ request }) => {
  const noHeader = await request.post("/api/auth/login", { headers: { Origin: E2E.workerUrl }, data: { email: "a@b.c", password: "x" } });
  expect(noHeader.status()).toBe(403);
  const foreign = await request.post("/api/auth/login", { headers: { "X-KB-CSRF": "1", Origin: "https://evil.example" }, data: { email: "a@b.c", password: "x" } });
  expect(foreign.status()).toBe(403);
  for (const res of [noHeader, foreign, await request.get("/api/session", { headers: { Origin: "https://evil.example" } })]) {
    expect(res.headersArray().filter((h) => h.name.toLowerCase().startsWith("access-control-"))).toEqual([]);
  }
});

test("偽造的 access token(alg: none)→ 未登入並清除 cookie", async ({ request }) => {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const forged = `${b64({ alg: "none", typ: "JWT" })}.${b64({ sub: E2E.ownerId, role: "authenticated", exp: 4_000_000_000, iat: 1 })}.`;

  const res = await request.get("/api/session", { headers: { Cookie: `__Host-kb_at=${forged}; __Host-kb_mode=default` } });

  expect(await res.json()).toEqual({ authenticated: false });
  expect(setCookies(res).filter((h) => /Max-Age=0/.test(h))).toHaveLength(3);
});

test("登入防護:同一個 IP 失敗達門檻 → 要求人機驗證;沒有令牌時完全不碰密碼;別的 IP 不受影響", async ({ request }) => {
  const attacker = uniqueIp();
  const wrong = () => request.post("/api/auth/login", { headers: from(attacker), data: { email: E2E.ownerEmail, password: "nope" } });
  const challenge = async (ip: string) => (await request.get("/api/auth/challenge", { headers: { "CF-Connecting-IP": ip } })).json();

  expect(await challenge(attacker)).toEqual({ required: false });
  for (let i = 0; i < 3; i++) expect((await wrong()).status()).toBe(401);

  expect(await challenge(attacker)).toEqual({ required: true, siteKey: E2E.turnstileSiteKey });
  // 即使帳密是正確的,沒有令牌也被擋下,而且沒有任何 cookie
  const blocked = await login(request, {}, attacker);
  expect(blocked.status()).toBe(401);
  expect(await blocked.json()).toEqual({ code: "challenge_required", message: expect.any(String) });
  expect(setCookies(blocked)).toEqual([]);

  // 擁有者從另一個 IP 照常登入,不需要令牌
  const owner = uniqueIp();
  expect(await challenge(owner)).toEqual({ required: false });
  expect((await login(request, {}, owner)).status()).toBe(200);
});

test("登入防護:帶了令牌但驗證服務拒絕或無法使用(secret 是假的 / 沒有網路)→ 502 challenge_unavailable,不放行", async ({ request }) => {
  const attacker = uniqueIp();
  for (let i = 0; i < 3; i++) {
    await request.post("/api/auth/login", { headers: from(attacker), data: { email: E2E.ownerEmail, password: "nope" } });
  }

  const res = await login(request, { turnstileToken: "forged-token" }, attacker);

  expect(res.status()).toBe(502);
  expect(await res.json()).toEqual({ code: "challenge_unavailable", message: expect.any(String) });
  expect(setCookies(res)).toEqual([]);
});
