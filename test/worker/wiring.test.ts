import { env as workerEnv } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACCESS_LIST } from "../../src/worker/access-list.ts";
import { createApp } from "../../src/worker/app.ts";
import { routes } from "../../src/worker/routes.ts";
import { createServicesFactory } from "../../src/worker/wiring.ts";
import { createMockSupabase } from "../support/mock-supabase.ts";
import { createMemoryLoginThrottle } from "../support/memory-throttle.ts";
import { FakeEmbedQuota } from "../support/fake-embed-quota.ts";
import { OWNER_ID, SUPABASE_URL, makeClock } from "./helpers/auth.ts";
import { OWNER_EMAIL, OWNER_PASSWORD, cookieAttrs, cookieValue, setCookies } from "./helpers/app.ts";
import worker from "../../src/worker/index.ts";

const ORIGIN = "https://kb.example";
const PUBLISHABLE = "sb_publishable_wiring_test";
let logs: string[];
beforeEach(() => {
  logs = [];
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((l: unknown) => void logs.push(String(l)));
});
afterEach(() => vi.restoreAllMocks());

const VALID_ENV = {
  SUPABASE_URL: SUPABASE_URL,
  SUPABASE_PUBLISHABLE_KEY: PUBLISHABLE,
  OWNER_USER_ID: OWNER_ID,
  TURNSTILE_SITE_KEY: "test-site-key",
  TURNSTILE_SECRET_KEY: "test-turnstile-secret-0123456789",
  LIMITER_SALT: "test-limiter-salt-0123456789",
};
const memoryThrottle = () => createMemoryLoginThrottle({ windowSeconds: 900, now: () => Date.now() }).throttle;
const allowAll = () => async () => true;

const fakeQuota = () => new FakeEmbedQuota();

describe("createServicesFactory(env → 設定 → 服務)", () => {
  it("設定合法 → ok;同樣的設定重複取用得到同一組服務(JWKS 快取才能跨請求保留)", () => {
    const factory = createServicesFactory({ fetch: (async () => new Response()) as typeof fetch, now: () => 0, createThrottle: memoryThrottle, createEmbedQuota: fakeQuota, createRateLimit: allowAll });

    const a = factory(VALID_ENV);
    const b = factory({ ...VALID_ENV });

    expect(a.ok && b.ok && a.services === b.services).toBe(true);
  });

  it("storage 以同一個 Supabase 專案與 publishable key 建立(附件的簽發 / 探測 / 串流 / 刪除都走它)", async () => {
    const seen: Array<{ url: string; apikey: string | null }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      seen.push({ url: String(input), apikey: new Headers(init.headers).get("apikey") });
      return new Response(JSON.stringify({ url: "/object/upload/sign/attachments/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.png?token=T" }), { status: 200 });
    }) as typeof fetch;
    const factory = createServicesFactory({ fetch: fetchImpl, now: () => 0, createThrottle: memoryThrottle, createEmbedQuota: fakeQuota, createRateLimit: allowAll });
    const result = factory(VALID_ENV);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const signed = await result.services.storage.createSignedUploadUrl("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.png", { kind: "user", accessToken: "t" });

    expect(signed.ok).toBe(true);
    expect(seen).toEqual([{ url: `${SUPABASE_URL}/storage/v1/object/upload/sign/attachments/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.png`, apikey: PUBLISHABLE }]);
  });

  it("embedQuota 以 Limiter 為後端建立(額度計數器就是 Limiter 的 DO)", () => {
    const factory = createServicesFactory({ fetch: (async () => new Response()) as typeof fetch, now: () => 0, createThrottle: memoryThrottle, createRateLimit: allowAll });
    const result = factory({ ...VALID_ENV, LIMITER: {} });
    expect(result.ok && typeof result.services.embedQuota.hitIp).toBe("function");
    expect(result.ok && typeof result.services.embedQuota.hitOwnerDaily).toBe("function");
    // 沒有 LIMITER 綁定 → 服務不可用(額度計數器沒有後端,不能默默放行)
    const without = factory(VALID_ENV);
    expect(without.ok).toBe(false);
  });

  it("沒有 AI binding:服務照常可用,embedder 是 null(草稿能存,發布才會因為沒有 AI 而失敗);有 AI binding → 以它建立嵌入器", async () => {
    const factory = createServicesFactory({ fetch: (async () => new Response()) as typeof fetch, now: () => 0, createThrottle: memoryThrottle, createEmbedQuota: fakeQuota, createRateLimit: allowAll });
    const without = factory(VALID_ENV);
    expect(without.ok && without.services.embedder).toBe(null);

    const calls: unknown[] = [];
    const ai = { run: async (model: string, input: unknown) => (calls.push([model, input]), { data: [Array.from({ length: 1024 }, () => 0)] }) };
    const withAi = factory({ ...VALID_ENV, AI: ai });
    expect(withAi.ok && withAi.services.embedder).not.toBe(null);
    if (withAi.ok) await withAi.services.embedder!.embed(["x"]);
    expect(calls).toEqual([["@cf/baai/bge-m3", { text: ["x"] }]]);
  });

  it("GEMINI_API_KEY:沒有或太短 → gemini 是 null(其他功能照常,不算設定錯誤);有 → 以設定的模型與標頭呼叫;換金鑰或模型會重建", async () => {
    const seen: Array<{ url: string; key: string | null }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), key: new Headers(init?.headers).get("x-goog-api-key") });
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "嗨" }] } }] }), { status: 200 });
    }) as typeof fetch;
    const factory = createServicesFactory({ fetch: fetchImpl, now: () => 0, createThrottle: memoryThrottle, createEmbedQuota: fakeQuota, createRateLimit: allowAll });
    const KEY = ["AIza", "Sy", "wiring-fake-key-0123456789"].join("");
    const generate = async (r: ReturnType<typeof factory>) => (r.ok && r.services.gemini ? r.services.gemini.generate({ system: "S", turns: [{ role: "user", text: "Q" }] }) : null);

    const without = factory(VALID_ENV);
    expect(without.ok).toBe(true);
    expect(without.ok && without.services.gemini).toBe(null);
    expect(factory({ ...VALID_ENV, GEMINI_API_KEY: "short" }).ok && (factory({ ...VALID_ENV, GEMINI_API_KEY: "short" }) as { services: { gemini: unknown } }).services.gemini).toBe(null);

    expect(await generate(factory({ ...VALID_ENV, GEMINI_API_KEY: KEY }))).toEqual({ ok: true, text: "嗨" });
    expect(seen.at(-1)).toEqual({ url: "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent", key: KEY });

    await generate(factory({ ...VALID_ENV, GEMINI_API_KEY: KEY, GEMINI_MODEL: "gemini-3.8-flash" }));
    expect(seen.at(-1)!.url).toContain("/models/gemini-3.8-flash:generateContent");

    const OTHER = ["AIza", "Sy", "wiring-other-key-9876543210"].join("");
    await generate(factory({ ...VALID_ENV, GEMINI_API_KEY: OTHER, GEMINI_MODEL: "gemini-3.8-flash" }));
    expect(seen.at(-1)!.key).toBe(OTHER);
  });

  it("設定不合法 → ok: false,並只記一次 config_invalid(列出有問題的變數名稱,絕不含變數值)", () => {
    const factory = createServicesFact();
    function createServicesFact() {
      return createServicesFactory({ fetch: (async () => new Response()) as typeof fetch, now: () => 0, createThrottle: memoryThrottle, createEmbedQuota: fakeQuota, createRateLimit: allowAll });
    }
    const bad = { ...VALID_ENV, OWNER_USER_ID: "not-a-uuid", SUPABASE_PUBLISHABLE_KEY: "sb_publishable_VALUE_THAT_MUST_NOT_LEAK" };

    expect(factory(bad)).toEqual({ ok: false });
    expect(factory(bad)).toEqual({ ok: false });

    const events = logs.map((l) => JSON.parse(l)).filter((e) => e.event === "config_invalid");
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0])).toContain("OWNER_USER_ID");
    expect(logs.join("\n")).not.toContain("VALUE_THAT_MUST_NOT_LEAK");
    expect(logs.join("\n")).not.toContain("not-a-uuid");
  });
});

describe("真實接線:登入 → 工作階段 → 透明刷新 → 登出(Worker 與假 Supabase 之間走真實的 HTTP 形狀)", () => {
  it("完整流程", async () => {
    const clock = makeClock();
    const mock = await createMockSupabase({
      baseUrl: SUPABASE_URL,
      publishableKey: PUBLISHABLE,
      ownerId: OWNER_ID,
      ownerEmail: OWNER_EMAIL,
      ownerPassword: OWNER_PASSWORD,
      now: clock.now,
    });
    const app = createApp(routes, ACCESS_LIST, createServicesFactory({ fetch: mock.fetch, now: clock.now, createThrottle: memoryThrottle, createEmbedQuota: fakeQuota, createRateLimit: allowAll }));
    const call = (method: string, path: string, init: { body?: unknown; jar?: Record<string, string> } = {}) =>
      app(
        new Request(`${ORIGIN}${path}`, {
          method,
          headers: {
            ...(method === "GET" ? {} : { "X-KB-CSRF": "1", Origin: ORIGIN, "Content-Type": "application/json" }),
            ...(init.jar ? { Cookie: Object.entries(init.jar).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ") } : {}),
          },
          body: init.body === undefined ? undefined : JSON.stringify(init.body),
        }),
        VALID_ENV,
      );
    const jarOf = (res: Response) =>
      Object.fromEntries(Object.entries(setCookies(res)).filter(([, v]) => !cookieAttrs(v).includes("Max-Age=0")).map(([k, v]) => [k, cookieValue(v)]));

    // 登入
    const loginRes = await call("POST", "/api/auth/login", { body: { email: OWNER_EMAIL, password: OWNER_PASSWORD } });
    expect(loginRes.status).toBe(200);
    let jar = jarOf(loginRes);
    expect(Object.keys(jar).sort()).toEqual(["__Host-kb_at", "__Host-kb_mode", "__Host-kb_rt"]);

    // 工作階段
    expect(await (await call("GET", "/api/session", { jar })).json()).toMatchObject({ authenticated: true, mode: "default" });

    // 過期 → 透明刷新(Worker 用 refresh_token 向假 Supabase 換發)
    clock.advance(3601);
    const refreshed = await call("GET", "/api/session", { jar });
    expect(await refreshed.json()).toMatchObject({ authenticated: true });
    jar = jarOf(refreshed);
    expect(mock.log.filter((e) => e.grantType === "refresh_token")).toHaveLength(1);

    // 登出
    const logoutRes = await call("POST", "/api/auth/logout", { jar });
    expect(logoutRes.status).toBe(200);
    expect(mock.log.find((e) => e.path === "/auth/v1/logout")).toMatchObject({ scope: "local" });
    expect(await (await call("GET", "/api/session", { jar: {} })).json()).toEqual({ authenticated: false });
  });

  it("錯誤的 publishable key 或密碼 → 登入失敗,不設 cookie", async () => {
    const clock = makeClock();
    const mock = await createMockSupabase({
      baseUrl: SUPABASE_URL, publishableKey: PUBLISHABLE, ownerId: OWNER_ID, ownerEmail: OWNER_EMAIL, ownerPassword: OWNER_PASSWORD, now: clock.now,
    });
    const app = createApp(routes, ACCESS_LIST, createServicesFactory({ fetch: mock.fetch, now: clock.now, createThrottle: memoryThrottle, createEmbedQuota: fakeQuota, createRateLimit: allowAll }));
    const login = (env: Record<string, unknown>, password: string) =>
      app(
        new Request(`${ORIGIN}/api/auth/login`, {
          method: "POST",
          headers: { "X-KB-CSRF": "1", Origin: ORIGIN, "Content-Type": "application/json" },
          body: JSON.stringify({ email: OWNER_EMAIL, password }),
        }),
        env,
      );

    const wrongPassword = await login(VALID_ENV, "nope");
    expect(wrongPassword.status).toBe(401);
    expect(wrongPassword.headers.getSetCookie()).toEqual([]);

    const wrongKey = await login({ ...VALID_ENV, SUPABASE_PUBLISHABLE_KEY: "sb_publishable_other" }, OWNER_PASSWORD);
    expect(wrongKey.status).toBe(502); // 上游回 401(金鑰不對)→ 視為服務不可用,而不是「帳密錯誤」
    expect(wrongKey.headers.getSetCookie()).toEqual([]);
  });
});

describe("正式入口(wrangler.jsonc 的 vars 尚未填入時 fail closed)", () => {
  it("auth 相關端點回 503 server_misconfigured,但 /api/health 照常運作", async () => {
    const session = await exports.default.fetch(`${ORIGIN}/api/session`);
    const health = await exports.default.fetch(`${ORIGIN}/api/health`);

    expect(session.status).toBe(503);
    expect(await session.json()).toEqual({ code: "server_misconfigured", message: expect.any(String) });
    expect(health.status).toBe(200);
  });
});

describe("正式入口 index.ts 以 env 組出真實服務(全域 fetch 以假 Supabase 取代)", () => {
  it("傳入合法 env:登入成功並設 cookie;證明 index.ts 真的把 env → 設定 → SupabaseClient / JWT 驗證器接起來", async () => {
    const mock = await createMockSupabase({
      baseUrl: SUPABASE_URL,
      publishableKey: PUBLISHABLE,
      ownerId: OWNER_ID,
      ownerEmail: OWNER_EMAIL,
      ownerPassword: OWNER_PASSWORD,
    });
    vi.stubGlobal("fetch", mock.fetch);
    try {
      const res = await worker.fetch(
        new Request(`${ORIGIN}/api/auth/login`, {
          method: "POST",
          headers: { "X-KB-CSRF": "1", Origin: ORIGIN, "Content-Type": "application/json" },
          body: JSON.stringify({ email: OWNER_EMAIL, password: OWNER_PASSWORD }),
        }),
        { ...VALID_ENV, SESSION_DEFAULT_DAYS: "7", SESSION_SHORT_MINUTES: "30", LIMITER: workerEnv.LIMITER, API_RATE_LIMITER: workerEnv.API_RATE_LIMITER },
      );

      expect(res.status).toBe(200);
      expect(Object.keys(setCookies(res)).sort()).toEqual(["__Host-kb_at", "__Host-kb_mode", "__Host-kb_rt"]);
      expect(mock.log.some((e) => e.grantType === "password")).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("防護相關的服務接線", () => {
  it("沒有 LIMITER 綁定(部署設定漏掉)→ ok: false 並記 config_invalid:不帶著一個沒有限流器的設定上線", () => {
    const factory = createServicesFactory({ fetch: (async () => new Response()) as typeof fetch, now: () => 0, createRateLimit: allowAll });

    expect(factory(VALID_ENV)).toEqual({ ok: false });
    const event = logs.map((l) => JSON.parse(l)).find((e) => e.event === "config_invalid");
    expect(JSON.stringify(event)).toContain("LIMITER");
  });

  it("有 LIMITER 綁定 → 以 Durable Object 實作組出限流器,IP 雜湊使用 LIMITER_SALT", async () => {
    const factory = createServicesFactory({ fetch: (async () => new Response()) as typeof fetch, now: () => 0, createRateLimit: allowAll });

    const result = factory({ ...VALID_ENV, LIMITER: workerEnv.LIMITER });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const key = await result.services.ipHash("203.0.113.7");
    expect(key).toMatch(/^[0-9a-f]{32}$/);
    const unique = `wiring-${crypto.randomUUID()}`;
    expect(await result.services.throttle.failures(unique)).toBe(0);
    expect(await result.services.throttle.recordFailure(unique)).toBe(1);
  });

  it("用量計數:有 LIMITER 綁定 → 以 Limiter DO 實作(寫入後讀得到);沒有 LIMITER(改注入假實作的情況)→ null", async () => {
    const real = createServicesFactory({ fetch: (async () => new Response()) as typeof fetch, now: () => Date.UTC(2301, 0, 1, 12), createRateLimit: allowAll });
    const withDo = real({ ...VALID_ENV, LIMITER: workerEnv.LIMITER });
    if (!withDo.ok || !withDo.services.usage) throw new Error("應該有用量計數");
    await withDo.services.usage.recordEvent("login_failed");
    await withDo.services.usage.recordAsk();
    const snap = await withDo.services.usage.snapshot();
    expect(snap.events.login_failed).toBe(1);
    expect(snap.asks).toBe(1);

    const fakes = createServicesFactory({ fetch: (async () => new Response()) as typeof fetch, now: () => 0, createThrottle: memoryThrottle, createEmbedQuota: fakeQuota, createRateLimit: allowAll });
    const noDo = fakes(VALID_ENV);
    expect(noDo.ok && noDo.services.usage).toBe(null);
  });

  it("Turnstile 驗證器使用注入的 fetch 與設定中的 secret(不走全域 fetch)", async () => {
    const calls: Array<{ url: string; body: string }> = [];
    const factory = createServicesFactory({
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), body: String(init?.body) });
        return Response.json({ success: true, action: "login", hostname: "kb.example" });
      }) as typeof fetch,
      now: () => 0,
      createThrottle: memoryThrottle, createEmbedQuota: fakeQuota,
      createRateLimit: allowAll,
    });
    const result = factory(VALID_ENV);
    if (!result.ok) throw new Error("設定應該合法");

    const verdict = await result.services.turnstile.verify("t", { action: "login", hostname: "kb.example" });

    expect(verdict).toEqual({ ok: true });
    expect(calls[0]!.url).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    expect(new URLSearchParams(calls[0]!.body).get("secret")).toBe("test-turnstile-secret-0123456789");
  });
});

describe("服務接線:資料客戶端、快取、粗略限流", () => {
  it("沒有 API_RATE_LIMITER 綁定 → ok: false 並記 config_invalid(不默默少一層防護)", () => {
    const factory = createServicesFactory({ fetch: (async () => new Response()) as typeof fetch, now: () => 0, createThrottle: memoryThrottle });

    expect(factory(VALID_ENV)).toEqual({ ok: false });
    expect(JSON.stringify(logs.map((l) => JSON.parse(l)).find((e) => e.event === "config_invalid"))).toContain("API_RATE_LIMITER");
  });

  it("有綁定 → 限流函式以 binding 的 limit({ key }) 判斷:success 為 false 即不放行", async () => {
    const keys: string[] = [];
    const binding = { limit: async ({ key }: { key: string }) => (keys.push(key), { success: keys.length <= 2 }) };
    const factory = createServicesFactory({ fetch: (async () => new Response()) as typeof fetch, now: () => 0, createThrottle: memoryThrottle, createEmbedQuota: fakeQuota });
    const result = factory({ ...VALID_ENV, API_RATE_LIMITER: binding });
    if (!result.ok) throw new Error("設定應該合法");

    expect(await result.services.rateLimit("k1")).toBe(true);
    expect(await result.services.rateLimit("k1")).toBe(true);
    expect(await result.services.rateLimit("k1")).toBe(false);
    expect(keys).toEqual(["k1", "k1", "k1"]);
  });

  it("資料客戶端使用注入的 fetch 與設定中的 publishable key", async () => {
    const calls: Array<{ url: string; headers: Headers }> = [];
    const factory = createServicesFactory({
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), headers: new Headers(init?.headers) });
        return Response.json([]);
      }) as typeof fetch,
      now: () => 0,
      createThrottle: memoryThrottle, createEmbedQuota: fakeQuota,
      createRateLimit: allowAll,
    });
    const result = factory(VALID_ENV);
    if (!result.ok) throw new Error("設定應該合法");

    await result.services.data.rpc("tag_usage", {}, { kind: "anon" });

    expect(calls[0]!.url).toBe(`${SUPABASE_URL}/rest/v1/rpc/tag_usage`);
    expect(calls[0]!.headers.get("apikey")).toBe("sb_publishable_wiring_test");
  });

  it("快取:可注入;沒注入時使用 Workers 的 caches.default", () => {
    const factory = createServicesFactory({ fetch: (async () => new Response()) as typeof fetch, now: () => 0, createThrottle: memoryThrottle, createEmbedQuota: fakeQuota, createRateLimit: allowAll });
    const result = factory(VALID_ENV);
    if (!result.ok) throw new Error("設定應該合法");

    expect(result.services.cache).not.toBeNull();
  });
});
