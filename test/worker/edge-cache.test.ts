import { describe, expect, it, vi } from "vitest";
import { cachedAnonymousGet } from "../../src/worker/http/cache.ts";
import type { RequestContext } from "../../src/worker/http/router.ts";
import type { EdgeCache } from "../../src/worker/services.ts";

function memoryCache() {
  const store = new Map<string, Response>();
  const log: string[] = [];
  const cache: EdgeCache = {
    async match(request) {
      log.push(`match ${request.url}`);
      return store.get(request.url)?.clone();
    },
    async put(request, response) {
      log.push(`put ${request.url}`);
      store.set(request.url, response.clone());
    },
  };
  return { cache, store, log };
}

function makeCtx(options: { cache: EdgeCache | null; session?: boolean }) {
  const ctx = {
    requestId: "r",
    session: options.session ? { userId: "u", expiresAt: 0, mode: "default", accessToken: "t" } : null,
    services: { cache: options.cache },
    params: {},
    cache: "bypass",
    setCookie: () => {},
  } as unknown as RequestContext;
  return ctx;
}
const get = (path: string) => new Request(`https://kb.example${path}`);
const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });

describe("cachedAnonymousGet", () => {
  it("第一次 miss 呼叫 produce 並存入快取;第二次 hit 不再呼叫 produce,ctx.cache:miss → hit,內容相同", async () => {
    const { cache } = memoryCache();
    const produce = vi.fn(async () => jsonResponse({ n: 1 }));

    const ctx1 = makeCtx({ cache });
    const first = await cachedAnonymousGet({ request: get("/api/articles"), ctx: ctx1, ttlSeconds: 45, produce });
    const ctx2 = makeCtx({ cache });
    const second = await cachedAnonymousGet({ request: get("/api/articles"), ctx: ctx2, ttlSeconds: 45, produce });

    expect(produce).toHaveBeenCalledTimes(1);
    expect(await first.json()).toEqual({ n: 1 });
    expect(await second.json()).toEqual({ n: 1 });
    expect(ctx1.cache).toBe("miss");
    expect(ctx2.cache).toBe("hit");
  });

  it("ctx.cache = bypass:已登入、快取秒數為 0、沒有快取後端、非 GET 都不走快取(日誌用它區分「沒命中」與「根本沒用快取」)", async () => {
    const { cache } = memoryCache();
    const produce = async () => jsonResponse({ n: 1 });
    const cases: Array<[string, RequestContext, number, string]> = [
      ["已登入", makeCtx({ cache, session: true }), 45, "GET"],
      ["秒數為 0", makeCtx({ cache }), 0, "GET"],
      ["沒有快取後端", makeCtx({ cache: null }), 45, "GET"],
      ["POST", makeCtx({ cache }), 45, "POST"],
    ];
    for (const [name, ctx, ttl, method] of cases) {
      await cachedAnonymousGet({ request: new Request("https://x.test/api/y", { method }), ctx, ttlSeconds: ttl, produce });
      expect(ctx.cache, name).toBe("bypass");
    }
  });

  it("回給瀏覽器的永遠是 no-store(瀏覽器不能留著匿名版本,否則登入後會看到過期內容);存進邊緣快取的那份才是 public + max-age", async () => {
    const { cache, store } = memoryCache();
    const produce = async () => jsonResponse({ n: 1 });

    const miss = await cachedAnonymousGet({ request: get("/api/x"), ctx: makeCtx({ cache }), ttlSeconds: 45, produce });
    const hit = await cachedAnonymousGet({ request: get("/api/x"), ctx: makeCtx({ cache }), ttlSeconds: 45, produce });

    expect(miss.headers.get("cache-control")).toBe("no-store");
    expect(hit.headers.get("cache-control")).toBe("no-store");
    expect([...store.values()][0]!.headers.get("cache-control")).toBe("public, max-age=45");
  });

  it("查詢參數順序不同視為同一個快取鍵;不同的查詢各自快取", async () => {
    const { cache } = memoryCache();
    const produce = vi.fn(async () => jsonResponse({ ok: true }));
    const call = (path: string) => cachedAnonymousGet({ request: get(path), ctx: makeCtx({ cache }), ttlSeconds: 45, produce });

    await call("/api/articles?b=2&a=1");
    await call("/api/articles?a=1&b=2");
    expect(produce).toHaveBeenCalledTimes(1);

    await call("/api/articles?a=1&b=3");
    expect(produce).toHaveBeenCalledTimes(2);
  });

  it("已登入(有 session)→ 完全繞過快取:不讀、不寫,每次都呼叫 produce(擁有者看得到草稿,不能拿到匿名版本)", async () => {
    const { cache, log } = memoryCache();
    const produce = vi.fn(async () => jsonResponse({ n: 1 }));
    const call = () => cachedAnonymousGet({ request: get("/api/articles"), ctx: makeCtx({ cache, session: true }), ttlSeconds: 45, produce });

    await call();
    await call();

    expect(produce).toHaveBeenCalledTimes(2);
    expect(log).toEqual([]);
  });

  it("匿名請求夾帶任何 Cookie 都不影響快取鍵(Cookie 不是鍵的一部分)", async () => {
    const { cache } = memoryCache();
    const produce = vi.fn(async () => jsonResponse({ ok: true }));
    const withCookie = new Request("https://kb.example/api/articles", { headers: { Cookie: "tracking=abc" } });

    await cachedAnonymousGet({ request: get("/api/articles"), ctx: makeCtx({ cache }), ttlSeconds: 45, produce });
    await cachedAnonymousGet({ request: withCookie, ctx: makeCtx({ cache }), ttlSeconds: 45, produce });

    expect(produce).toHaveBeenCalledTimes(1);
  });

  it("只快取 200:404 / 400 / 5xx 不存入;帶 Set-Cookie 的回應也不存", async () => {
    const { cache, store } = memoryCache();
    for (const status of [400, 404, 500, 502]) {
      await cachedAnonymousGet({ request: get(`/api/s${status}`), ctx: makeCtx({ cache }), ttlSeconds: 45, produce: async () => jsonResponse({}, status) });
    }
    await cachedAnonymousGet({ request: get("/api/cookie"), ctx: makeCtx({ cache }), ttlSeconds: 45, produce: async () => jsonResponse({}, 200, { "set-cookie": "a=b" }) });

    expect(store.size).toBe(0);
  });

  it("ttl 為 0(停用)或沒有可用的快取 → 直接 produce,不碰快取", async () => {
    const { cache, log } = memoryCache();
    const produce = vi.fn(async () => jsonResponse({ n: 1 }));

    await cachedAnonymousGet({ request: get("/api/a"), ctx: makeCtx({ cache }), ttlSeconds: 0, produce });
    await cachedAnonymousGet({ request: get("/api/a"), ctx: makeCtx({ cache: null }), ttlSeconds: 45, produce });

    expect(produce).toHaveBeenCalledTimes(2);
    expect(log).toEqual([]);
  });

  it("非 GET 不快取", async () => {
    const { cache, log } = memoryCache();
    const produce = vi.fn(async () => jsonResponse({ n: 1 }));

    await cachedAnonymousGet({ request: new Request("https://kb.example/api/a", { method: "POST" }), ctx: makeCtx({ cache }), ttlSeconds: 45, produce });

    expect(log).toEqual([]);
  });

  it("快取讀取丟例外 → 退回 produce;快取寫入丟例外 → 回應仍正常回傳(快取故障絕不影響可用性)", async () => {
    const broken: EdgeCache = {
      async match() {
        throw new Error("cache down");
      },
      async put() {
        throw new Error("cache down");
      },
    };
    const produce = vi.fn(async () => jsonResponse({ n: 1 }));

    const res = await cachedAnonymousGet({ request: get("/api/a"), ctx: makeCtx({ cache: broken }), ttlSeconds: 45, produce });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ n: 1 });
  });
});
