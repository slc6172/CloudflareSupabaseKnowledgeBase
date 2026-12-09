import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { ACCESS_LIST } from "../../src/worker/access-list.ts";
import { COOKIE_NAMES } from "../../src/worker/http/cookies.ts";
import { routes } from "../../src/worker/routes.ts";
import { OTHER_ID, hs256ForgedWithPublicKey, mintToken, unsignedToken } from "./helpers/auth.ts";
import { makeAuthHarness } from "./helpers/app.ts";

// 通用守門:ACCESS_LIST 裡「每一條」owner 路由,對三種不該通過的身分都必須在進入 handler 之前回 401,
// 而且 handler 完全沒被執行(資料庫、Storage、維運、嵌入、Gemini 都沒有任何呼叫)。
// 新增 owner 路由時不用再寫這種測試:只要登記在 ACCESS_LIST,這裡就會自動涵蓋;誤登記成 public 或網關被改壞,這裡就會變紅。
// 路由專屬的負面測試(缺 CSRF、夾帶內部欄位、未知欄位…)仍在各自的測試檔,這份只管「誰能進來」。
type Harness = Awaited<ReturnType<typeof makeAuthHarness>>;
beforeEach(() => {
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const UUID = "11111111-aaaa-4aaa-8aaa-111111111111";

// 公開路由白名單:**刻意手寫**,不從 ACCESS_LIST 推導(推導 = 自己驗自己:把某條 owner 路由改成 public,清單跟著縮小,測試照樣綠)。
// 新增公開路由時必須在這裡登記——這是刻意的摩擦:路由預設就是 owner,要公開就要有人明確同意。
const PUBLIC_ROUTES = [
  "GET /api/health",
  "GET /api/session",
  "GET /api/auth/challenge",
  "POST /api/auth/login",
  "POST /api/auth/logout",
  "GET /api/articles",
  "GET /api/search",
  "GET /api/articles/:id/related",
  "GET /api/articles/:id",
  "GET /api/categories",
  "GET /api/categories/usage",
  "GET /api/tags",
  "GET /api/tags/usage",
  "GET /api/attachments/:id/content",
  "GET /api/attachments/:id/text",
  "GET /api/articles/:id/attachments",
];
const actualKeys = routes.map((r) => `${r.method} ${r.path}`);
// 其餘「實際存在的路由」都視為 owner
const ownerRoutes = actualKeys
  .filter((key) => !PUBLIC_ROUTES.includes(key))
  .map((key) => {
    const [method, path] = key.split(" ") as [string, string];
    return { key, method, path: path.replace(/:[A-Za-z]+/g, UUID) };
  });

const AT = "__Host-kb_at"; // access token cookie
const request = (h: Harness, r: { method: string; path: string }, cookies?: Record<string, string>) =>
  h.call(r.method, r.path, { cookies, ...(r.method === "GET" ? {} : { body: {} }) });

/** handler 沒被執行的證據:所有假服務都沒有收到呼叫。 */
const untouched = (h: Harness) => ({
  data: h.data.calls.length,
  storage: (h.storage as unknown as { calls?: unknown[] }).calls?.length ?? 0,
  maintenance: (h.maintenance as unknown as { calls?: unknown[] }).calls?.length ?? 0,
  embedder: (h.embedder as unknown as { calls?: unknown[] }).calls?.length ?? 0,
  gemini: (h.gemini as unknown as { calls?: unknown[] }).calls?.length ?? 0,
});
const NOTHING = { data: 0, storage: 0, maintenance: 0, embedder: 0, gemini: 0 };

describe("所有 owner 路由:不該通過的身分一律 401,且 handler 沒被執行", () => {
  it("分類被釘住:白名單裡的每一條真的存在且在 ACCESS_LIST 是 public;其餘每一條實際路由在 ACCESS_LIST 都是 owner", () => {
    for (const key of PUBLIC_ROUTES) {
      expect(actualKeys, `白名單有不存在的路由:${key}`).toContain(key);
      expect(ACCESS_LIST[key], key).toBe("public");
    }
    for (const r of ownerRoutes) expect(ACCESS_LIST[r.key], `${r.key} 不在白名單,必須是 owner`).toBe("owner");
    expect(new Set(actualKeys).size).toBe(actualKeys.length); // 沒有重複登記
  });

  it("涵蓋範圍:不是空迴圈,且包含已知的各類(寫入 / 管理 / AI)", () => {
    expect(ownerRoutes.length).toBe(actualKeys.length - PUBLIC_ROUTES.length);
    expect(ownerRoutes.length).toBeGreaterThanOrEqual(25);
    for (const must of ["POST /api/articles", "DELETE /api/attachments/:id", "POST /api/tags/:id/merge", "POST /api/admin/reindex", "POST /api/ask", "GET /api/admin/usage"]) {
      expect(ownerRoutes.map((r) => r.key), must).toContain(must);
    }
  });

  it("沒有任何憑證 → 401 unauthorized", async () => {
    for (const r of ownerRoutes) {
      const h = await makeAuthHarness();
      const res = await request(h, r);
      expect(res.status, r.key).toBe(401);
      expect((await res.json()) as { code?: string }, r.key).toMatchObject({ code: "unauthorized" });
      expect(untouched(h), r.key).toEqual(NOTHING);
    }
  });

  it("偽造的 JWT(alg: none、拿公鑰當 HS256 密鑰、亂碼)→ 401", async () => {
    for (const r of ownerRoutes) {
      const h = await makeAuthHarness();
      const nowSeconds = h.clock.seconds();
      // 偽造的令牌一律「冒充擁有者」(sub 是 OWNER_ID):最危險的情況
      const forged: Record<string, string> = {
        "alg none": unsignedToken(nowSeconds),
        "HS256 以公鑰簽": await hs256ForgedWithPublicKey(h.key, nowSeconds),
        "issuer 不對": await mintToken({ key: h.key, nowSeconds, iss: "https://evil.example/auth/v1" }),
        "已過期": await mintToken({ key: h.key, nowSeconds, iatSeconds: nowSeconds - 7200 }),
        "亂碼": "not-a-jwt",
      };
      for (const [label, token] of Object.entries(forged)) {
        const res = await request(h, r, { [AT]: token });
        expect(res.status, `${r.key} / ${label}`).toBe(401);
      }
      expect(untouched(h), r.key).toEqual(NOTHING);
    }
  });

  it("有效、簽章正確但不是擁有者的 JWT → 401(不是 403:不透露「這個帳號存在但權限不足」)", async () => {
    for (const r of ownerRoutes) {
      const h = await makeAuthHarness();
      const token = await mintToken({ key: h.key, nowSeconds: h.clock.seconds(), sub: OTHER_ID });
      const res = await request(h, r, { [AT]: token });
      expect(res.status, r.key).toBe(401);
      expect(untouched(h), r.key).toEqual(NOTHING);
    }
  });

  it("非擁有者持有「有效的 refresh token」(沒有 access token,或 access token 已過期)→ 401,且不下發任何 session cookie", async () => {
    for (const r of ownerRoutes) {
      for (const withExpiredAccess of [false, true]) {
        const h = await makeAuthHarness();
        const other = await h.supabase.issue(OTHER_ID);
        if (!other.ok) throw new Error("測試用 session 發放失敗");
        const cookies: Record<string, string> = { [COOKIE_NAMES.refresh]: other.session.refreshToken };
        if (withExpiredAccess) cookies[AT] = await mintToken({ key: h.key, nowSeconds: h.clock.seconds(), sub: OTHER_ID, iatSeconds: h.clock.seconds() - 7200 });
        const res = await request(h, r, cookies);
        expect(res.status, `${r.key} / expiredAccess=${withExpiredAccess}`).toBe(401);
        const issued = res.headers.getSetCookie().filter((c) => !/Max-Age=0/.test(c));
        expect(issued, r.key).toEqual([]);
        expect(untouched(h), r.key).toEqual(NOTHING);
      }
    }
  });

  it("對照組:擁有者的有效工作階段不會被這道網關擋下(證明上面的 401 來自身分檢查,不是路徑或 CSRF 打錯)", async () => {
    for (const r of ownerRoutes) {
      const h = await makeAuthHarness();
      const cookies = await h.loginCookies();
      const res = await request(h, r, cookies);
      // handler 可能因空請求而回 400 / 404 / 502 等,但絕不是「未登入」或 CSRF / 方法錯誤
      expect([401, 405], `${r.key} → ${res.status}`).not.toContain(res.status);
      if (res.status === 403) expect(((await res.json()) as { code?: string }).code, r.key).not.toBe("csrf_rejected");
    }
  });
});
