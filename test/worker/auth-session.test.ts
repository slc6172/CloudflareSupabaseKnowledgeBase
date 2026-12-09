import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/worker/app.ts";
import { json } from "../../src/worker/http/response.ts";
import type { Route } from "../../src/worker/http/router.ts";
import { OTHER_ID, OWNER_ID, hs256ForgedWithPublicKey, mintToken, unsignedToken } from "./helpers/auth.ts";
import { OWNER_EMAIL, OWNER_PASSWORD, cookieAttrs, cookieValue, makeAuthHarness, setCookies } from "./helpers/app.ts";

type Harness = Awaited<ReturnType<typeof makeAuthHarness>>;
let logs: string[];
beforeEach(() => {
  logs = [];
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((l: unknown) => void logs.push(String(l)));
  }
});
afterEach(() => vi.restoreAllMocks());

const AT = "__Host-kb_at";
const RT = "__Host-kb_rt";
const MODE = "__Host-kb_mode";
type Jar = Record<string, string>;

async function loginJar(h: Harness, publicComputer = false): Promise<Jar> {
  const res = await h.call("POST", "/api/auth/login", { body: { email: OWNER_EMAIL, password: OWNER_PASSWORD, publicComputer } });
  expect(res.status).toBe(200);
  return Object.fromEntries(Object.entries(setCookies(res)).filter(([, v]) => !cookieAttrs(v).includes("Max-Age=0")).map(([k, v]) => [k, cookieValue(v)]));
}
const session = (h: Harness, jar: Jar) => h.call("GET", "/api/session", { cookies: jar });
const isCleared = (res: Response) => {
  const c = setCookies(res);
  return [AT, RT, MODE].every((n) => c[n] && cookieAttrs(c[n]!).includes("Max-Age=0"));
};
const events = () => logs.map((l) => JSON.parse(l)).filter((e) => typeof e.event === "string");

describe("GET /api/session", () => {
  it("沒有 cookie → { authenticated: false },不設任何 cookie", async () => {
    const h = await makeAuthHarness();

    const res = await h.call("GET", "/api/session");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ authenticated: false });
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it("登入後 → { authenticated, expiresAt, mode },不含任何 token;請求日誌的 authenticated 為 true", async () => {
    const h = await makeAuthHarness();
    const jar = await loginJar(h);
    logs.length = 0;

    const res = await session(h, jar);

    expect(await res.json()).toEqual({ authenticated: true, expiresAt: new Date((h.clock.seconds() + 3600) * 1000).toISOString(), mode: "default" });
    expect(res.headers.getSetCookie()).toEqual([]); // access token 還有效,不需要刷新
    const requestLog = logs.map((l) => JSON.parse(l)).find((e) => e.route === "GET /api/session");
    expect(requestLog.authenticated).toBe(true);
    expect(logs.join("\n")).not.toContain(jar[AT]);
  });

  it("設定不合法 → 503 server_misconfigured(而不是假裝未登入)", async () => {
    const app = createApp([...(await import("../../src/worker/routes.ts")).routes], (await import("../../src/worker/access-list.ts")).ACCESS_LIST, () => ({ ok: false }));

    const res = await app(new Request("https://kb.example/api/session"));

    expect(res.status).toBe(503);
  });
});

describe("透明刷新", () => {
  it("access token 過期、refresh cookie 還在 → 同一個請求內刷新:已登入,並換發新的 at / rt / mode cookie(refresh token 已輪替)", async () => {
    const h = await makeAuthHarness();
    const jar = await loginJar(h);
    h.clock.advance(3601);

    const res = await session(h, jar);

    expect(((await res.json()) as { authenticated: boolean }).authenticated).toBe(true);
    const cookies = setCookies(res);
    expect(Object.keys(cookies).sort()).toEqual([AT, MODE, RT]);
    expect(cookieValue(cookies[RT]!)).not.toBe(jar[RT]);
    expect(cookieValue(cookies[AT]!)).not.toBe(jar[AT]);
    expect(h.supabase.calls.filter((c) => c.op === "refresh")).toHaveLength(1);
  });

  it("瀏覽器已丟掉過期的 access cookie、只剩 refresh cookie → 同樣刷新成功", async () => {
    const h = await makeAuthHarness();
    const jar = await loginJar(h);
    h.clock.advance(3601);

    const res = await session(h, { [RT]: jar[RT]!, [MODE]: "default" });

    expect(((await res.json()) as { authenticated: boolean }).authenticated).toBe(true);
    expect(setCookies(res)[AT]).toBeDefined();
  });

  it("並行競態:兩個請求帶著同一組過期 token 同時刷新 → 兩個都成功(Supabase 的重用容忍窗內允許重用舊 refresh token)", async () => {
    const h = await makeAuthHarness();
    const jar = await loginJar(h);
    h.clock.advance(3601);

    const [a, b] = await Promise.all([session(h, jar), session(h, jar)]);

    for (const res of [a, b]) {
      expect(((await res.json()) as { authenticated: boolean }).authenticated).toBe(true);
      expect(setCookies(res)[RT]).toBeDefined();
    }
  });

  describe("並行刷新合併", () => {
    const gated = (h: Awaited<ReturnType<typeof makeAuthHarness>>) => {
      let release!: () => void;
      h.supabase.refreshGate = new Promise<void>((resolve) => (release = resolve));
      return release;
    };
    const settleTicks = () => new Promise((resolve) => setTimeout(resolve, 25));

    it("同一個 refresh token 的並行請求(頁面載入時同時送出 session 與列表)→ 只向 Supabase 刷新一次;兩個回應換發的是同一組新 cookie", async () => {
      const h = await makeAuthHarness();
      const jar = await loginJar(h);
      h.clock.advance(3601);
      const release = gated(h);

      const pending = [session(h, jar), session(h, jar), session(h, jar)];
      await settleTicks(); // 三個請求都已經走到刷新那一步
      release();
      const responses = await Promise.all(pending);

      expect(h.supabase.calls.filter((c) => c.op === "refresh")).toHaveLength(1);
      const issued = responses.map((r) => setCookies(r));
      for (const res of responses) expect(((await res.json()) as { authenticated: boolean }).authenticated).toBe(true);
      for (const cookies of issued) {
        expect(cookieValue(cookies[AT]!)).toBe(cookieValue(issued[0]![AT]!));
        expect(cookieValue(cookies[RT]!)).toBe(cookieValue(issued[0]![RT]!));
      }
    });

    it("不同的 refresh token 各自刷新(只合併「同一個」令牌)", async () => {
      const h = await makeAuthHarness();
      const jarA = await loginJar(h);
      const jarB = await loginJar(h);
      h.clock.advance(3601);
      const release = gated(h);

      const pending = [session(h, jarA), session(h, jarB)];
      await settleTicks();
      release();
      await Promise.all(pending);

      expect(h.supabase.calls.filter((c) => c.op === "refresh")).toHaveLength(2);
    });

    it("上游拒絕時也合併:只送一次,兩個請求都被當成未登入並清除 cookie", async () => {
      const h = await makeAuthHarness();
      const jar = await loginJar(h);
      h.clock.advance(3601);
      const revoked = { ...jar, [RT]: "rt-revoked-or-unknown" }; // 上游不認得這個 refresh token
      const release = gated(h);

      const pending = [session(h, revoked), session(h, revoked)];
      await settleTicks();
      release();
      const responses = await Promise.all(pending);

      expect(h.supabase.calls.filter((c) => c.op === "refresh")).toHaveLength(1);
      for (const res of responses) {
        expect(await res.json()).toEqual({ authenticated: false });
        expect(isCleared(res)).toBe(true);
      }
    });

    it("合併只涵蓋「正在進行中」的刷新:完成之後的請求不會拿到快取結果(之後再用舊令牌 = 照常被上游判定)", async () => {
      const h = await makeAuthHarness();
      const jar = await loginJar(h);
      h.clock.advance(3601);
      await session(h, jar); // 第一次刷新完成
      h.clock.advance(11); // 超過重用容忍窗
      const res = await session(h, jar);
      expect(h.supabase.calls.filter((c) => c.op === "refresh")).toHaveLength(2);
      expect(await res.json()).toEqual({ authenticated: false });
    });

    it("上游暫時故障後,進行中的登記已被清掉:下一個請求能重新刷新並成功(不會卡在上一次失敗的結果)", async () => {
      const h = await makeAuthHarness();
      const jar = await loginJar(h);
      h.clock.advance(3601);
      h.supabase.failMode = "network";
      const failed = await session(h, jar);
      expect(await failed.json()).toEqual({ authenticated: false });
      h.supabase.failMode = null;
      const recovered = await session(h, jar);
      expect(((await recovered.json()) as { authenticated: boolean }).authenticated).toBe(true);
    });
  });

  it("超過重用容忍窗後再用舊 refresh token → 未登入並清除全部 cookie,不崩潰", async () => {
    const h = await makeAuthHarness();
    const jar = await loginJar(h);
    h.clock.advance(3601);
    await session(h, jar); // 第一次刷新,舊 refresh token 作廢
    h.clock.advance(11);

    const res = await session(h, jar);

    expect(await res.json()).toEqual({ authenticated: false });
    expect(isCleared(res)).toBe(true);
  });

  it("Supabase 暫時故障(網路 / 5xx)→ 這次請求視為未登入,但「不」清 cookie(故障排除後使用者仍在登入狀態)", async () => {
    const h = await makeAuthHarness();
    const jar = await loginJar(h);
    h.clock.advance(3601);
    h.supabase.failMode = "upstream";

    const res = await session(h, jar);

    expect(await res.json()).toEqual({ authenticated: false });
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(events().some((e) => e.event === "auth_upstream_error")).toBe(true);
  });

  it("refresh token 被上游拒絕(已撤銷 / 不存在)→ 清除全部 cookie", async () => {
    const h = await makeAuthHarness();
    const jar = await loginJar(h);
    h.clock.advance(3601);

    const res = await session(h, { ...jar, [RT]: "rt-does-not-exist" });

    expect(isCleared(res)).toBe(true);
  });
});

describe("公用電腦(短時效)模式", () => {
  it("登入後在 SESSION_SHORT_MINUTES 內有效;超過 30 分鐘即使 JWT 還沒過期也失效,並清除 cookie", async () => {
    const h = await makeAuthHarness();
    const jar = await loginJar(h, true);

    h.clock.advance(29 * 60);
    expect(((await (await session(h, jar)).json()) as { authenticated: boolean }).authenticated).toBe(true);

    h.clock.advance(2 * 60); // 共 31 分鐘;JWT 有效期是 60 分鐘
    const res = await session(h, jar);
    expect(await res.json()).toEqual({ authenticated: false });
    expect(isCleared(res)).toBe(true);
  });

  it("短時效模式從不刷新:即使請求帶著 refresh cookie,access token 一過期就是未登入", async () => {
    const h = await makeAuthHarness();
    const jar = await loginJar(h, true);
    h.clock.advance(3601);

    const res = await session(h, { ...jar, [RT]: "rt-1" });

    expect(await res.json()).toEqual({ authenticated: false });
    expect(h.supabase.calls.some((c) => c.op === "refresh")).toBe(false);
  });

  it("竄改 mode cookie 能繞過 30 分鐘限制,但無論如何超不過 JWT 本身的到期(誠實的上限:最多 1 小時)", async () => {
    const h = await makeAuthHarness();
    const jar = await loginJar(h, true);
    const tampered = { ...jar, [MODE]: "default" };

    h.clock.advance(45 * 60);
    expect(((await (await session(h, tampered)).json()) as { authenticated: boolean }).authenticated).toBe(true);

    h.clock.advance(20 * 60); // 共 65 分鐘 > JWT 的 60 分鐘,且沒有 refresh token 可救
    expect(((await (await session(h, tampered)).json()) as { authenticated: boolean }).authenticated).toBe(false);
  });
});

describe("偽造、錯誤、非擁有者的令牌", () => {
  it("簽章有效但 sub 不是擁有者 → 未登入、清 cookie,記 jwt_invalid(reason: not_owner)", async () => {
    const h = await makeAuthHarness();
    const token = await mintToken({ key: h.key, nowSeconds: h.clock.seconds(), sub: OTHER_ID });

    const res = await session(h, { [AT]: token, [MODE]: "default" });

    expect(await res.json()).toEqual({ authenticated: false });
    expect(isCleared(res)).toBe(true);
    expect(events().find((e) => e.event === "jwt_invalid")).toMatchObject({ reason: "not_owner" });
  });

  it.each([
    ["alg: none 無簽章", (h: Harness) => unsignedToken(h.clock.seconds(), OWNER_ID)],
    ["演算法混淆(HS256 + 公鑰當密鑰)", (h: Harness) => hs256ForgedWithPublicKey(h.key, h.clock.seconds(), OWNER_ID)],
    ["issuer 不對", (h: Harness) => mintToken({ key: h.key, nowSeconds: h.clock.seconds(), iss: "https://evil.example/auth/v1" })],
    ["亂碼", () => "garbage.token.value"],
  ])("%s → 未登入、清 cookie、記 jwt_invalid(reason: invalid)", async (_name, make) => {
    const h = await makeAuthHarness();

    const res = await session(h, { [AT]: await make(h), [MODE]: "default" });

    expect(await res.json()).toEqual({ authenticated: false });
    expect(isCleared(res)).toBe(true);
    expect(events().find((e) => e.event === "jwt_invalid")).toMatchObject({ reason: "invalid" });
  });

  it("JWKS 暫時抓不到(從沒有快取)→ 未登入但不清 cookie(上游問題,不是令牌的問題),記 auth_upstream_error", async () => {
    const h = await makeAuthHarness();
    const jar = await loginJar(h); // 登入時 JWKS 正常,已快取
    h.jwks.state.fail = true;
    const fresh = await makeAuthHarness(); // 另一個沒有快取的實例
    fresh.jwks.state.fail = true;

    const res = await session(fresh, jar);

    expect(await res.json()).toEqual({ authenticated: false });
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(events().some((e) => e.event === "auth_upstream_error")).toBe(true);
  });
});

describe("access = owner 的路由", () => {
  async function ownerApp(h: Harness) {
    let seen: string | null = null;
    const secret: Route = {
      method: "GET",
      path: "/api/secret",
      handler: (_req, ctx) => {
        seen = ctx.session?.userId ?? null;
        return json({ secret: true });
      },
    };
    const app = createApp([secret], { "GET /api/secret": "owner" }, () => ({ ok: true, services: h.services }));
    return { app, seen: () => seen };
  }
  const get = (app: Awaited<ReturnType<typeof ownerApp>>["app"], jar: Jar = {}) =>
    app(new Request("https://kb.example/api/secret", { headers: { Cookie: Object.entries(jar).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ") } }));

  it("未登入 → 401 unauthorized,handler 完全不會執行", async () => {
    const h = await makeAuthHarness();
    const { app, seen } = await ownerApp(h);

    const res = await get(app);

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: "unauthorized", message: expect.any(String) });
    expect(seen()).toBeNull();
  });

  it("已登入的擁有者 → handler 執行,ctx.session.userId 是擁有者", async () => {
    const h = await makeAuthHarness();
    const jar = await loginJar(h);
    const { app, seen } = await ownerApp(h);

    const res = await get(app, jar);

    expect(res.status).toBe(200);
    expect(seen()).toBe(OWNER_ID);
  });

  it("access token 過期但可刷新 → 仍可進入,且新 cookie 一併回給瀏覽器", async () => {
    const h = await makeAuthHarness();
    const jar = await loginJar(h);
    h.clock.advance(3601);
    const { app } = await ownerApp(h);

    const res = await get(app, jar);

    expect(res.status).toBe(200);
    expect(setCookies(res)[AT]).toBeDefined();
  });

  it("非擁有者的有效令牌 → 401", async () => {
    const h = await makeAuthHarness();
    const { app } = await ownerApp(h);
    const token = await mintToken({ key: h.key, nowSeconds: h.clock.seconds(), sub: OTHER_ID });

    expect((await get(app, { [AT]: token, [MODE]: "default" })).status).toBe(401);
  });

  it("設定不合法 → 503(沒有任何人能通過驗證)", async () => {
    const h = await makeAuthHarness();
    const secret: Route = { method: "GET", path: "/api/secret", handler: () => json({ secret: true }) };
    const app = createApp([secret], { "GET /api/secret": "owner" }, () => ({ ok: false }));

    expect((await app(new Request("https://kb.example/api/secret"))).status).toBe(503);
    expect(h).toBeDefined();
  });
});

describe("日誌不洩漏令牌", () => {
  it("整個登入 → 刷新 → 偽造流程的所有日誌,不含任何 access / refresh token", async () => {
    const h = await makeAuthHarness();
    const jar = await loginJar(h);
    h.clock.advance(3601);
    const res = await session(h, jar);
    await session(h, { [AT]: unsignedToken(h.clock.seconds()), [MODE]: "default" });

    const all = logs.join("\n");
    for (const secret of [jar[AT]!, jar[RT]!, cookieValue(setCookies(res)[AT]!), cookieValue(setCookies(res)[RT]!)]) {
      expect(all).not.toContain(secret);
    }
  });
});
