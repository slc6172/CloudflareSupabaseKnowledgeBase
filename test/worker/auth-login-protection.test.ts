import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OWNER_EMAIL, OWNER_PASSWORD, OTHER_EMAIL, OTHER_PASSWORD, cookieAttrs, makeAuthHarness, setCookies } from "./helpers/app.ts";

type Harness = Awaited<ReturnType<typeof makeAuthHarness>>;
let logs: string[];
beforeEach(() => {
  logs = [];
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((l: unknown) => void logs.push(String(l)));
});
afterEach(() => vi.restoreAllMocks());

const ATTACKER = "198.51.100.23";
const OWNER_IP = "203.0.113.7";
const GOOD = { email: OWNER_EMAIL, password: OWNER_PASSWORD };
const BAD = { email: OWNER_EMAIL, password: "wrong-password" };

const login = (h: Harness, body: Record<string, unknown>, ip: string | null = ATTACKER) =>
  h.call("POST", "/api/auth/login", { body, ...(ip ? { ip } : {}) });
const events = () => logs.map((l) => JSON.parse(l)).filter((e) => typeof e.event === "string");
const lockAttacker = async (h: Harness, ip = ATTACKER) => {
  for (let i = 0; i < h.config.loginTurnstileAfterFailures; i++) await login(h, BAD, ip);
};

describe("失敗計數(門檻之前)", () => {
  it("帳密錯誤與「帳密正確但不是擁有者」各算一次失敗;失敗期間不需要令牌", async () => {
    const h = await makeAuthHarness();

    expect((await login(h, BAD)).status).toBe(401);
    expect((await login(h, { email: OTHER_EMAIL, password: OTHER_PASSWORD })).status).toBe(401);

    expect(await h.failuresFor(ATTACKER)).toBe(2);
    expect(h.turnstile.calls).toEqual([]);
  });

  it("不算失敗的情況:格式錯誤(400)、Supabase 故障(502)、Turnstile 的各種失敗——都不是「猜密碼」", async () => {
    const h = await makeAuthHarness();

    await h.call("POST", "/api/auth/login", { rawBody: "not json", ip: ATTACKER });
    await login(h, { email: 123, password: "x" });
    h.supabase.failMode = "upstream";
    await login(h, GOOD);
    h.supabase.failMode = null;

    expect(await h.failuresFor(ATTACKER)).toBe(0);
  });

  it("登入成功 → 該 IP 的失敗次數歸零", async () => {
    const h = await makeAuthHarness();
    await login(h, BAD);
    await login(h, BAD);

    const res = await login(h, GOOD);

    expect(res.status).toBe(200);
    expect(await h.failuresFor(ATTACKER)).toBe(0);
  });

  it("門檻低於次數時,令牌欄位完全被忽略(不會多打一次 Turnstile)", async () => {
    const h = await makeAuthHarness();

    await login(h, { ...GOOD, turnstileToken: "whatever" });

    expect(h.turnstile.calls).toEqual([]);
  });
});

describe("達到門檻後要求 Turnstile", () => {
  it("沒有令牌 → 401 challenge_required,而且 Supabase 完全沒被呼叫(不給任何密碼猜測的機會),記 login_locked", async () => {
    const h = await makeAuthHarness();
    await lockAttacker(h);
    h.supabase.calls.length = 0;
    logs.length = 0;

    const res = await login(h, GOOD);

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: "challenge_required", message: expect.any(String) });
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(h.supabase.calls).toEqual([]);
    expect(events().find((e) => e.event === "login_locked")).toMatchObject({ reason: "challenge_required" });
  });

  it("有效令牌 + 正確帳密 → 登入成功並設 cookie,失敗次數歸零(令牌用掉了)", async () => {
    const h = await makeAuthHarness();
    await lockAttacker(h);

    const res = await login(h, { ...GOOD, turnstileToken: h.turnstile.issue() });

    expect(res.status).toBe(200);
    expect(Object.keys(setCookies(res))).toContain("__Host-kb_at");
    expect(await h.failuresFor(ATTACKER)).toBe(0);
  });

  it("有效令牌 + 錯誤密碼 → 一般的 401 invalid_credentials,而且這次失敗仍被記錄", async () => {
    const h = await makeAuthHarness();
    await lockAttacker(h);

    const res = await login(h, { ...BAD, turnstileToken: h.turnstile.issue() });

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: "invalid_credentials", message: expect.any(String) });
    expect(await h.failuresFor(ATTACKER)).toBe(h.config.loginTurnstileAfterFailures + 1);
  });

  it("無效令牌 → 401 challenge_failed;Supabase 沒被呼叫、失敗次數不變,記 login_locked(reason: challenge_failed)", async () => {
    const h = await makeAuthHarness();
    await lockAttacker(h);
    h.supabase.calls.length = 0;
    logs.length = 0;

    const res = await login(h, { ...GOOD, turnstileToken: "forged-token" });

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: "challenge_failed", message: expect.any(String) });
    expect(h.supabase.calls).toEqual([]);
    expect(await h.failuresFor(ATTACKER)).toBe(h.config.loginTurnstileAfterFailures);
    expect(events().find((e) => e.event === "login_locked")).toMatchObject({ reason: "challenge_failed" });
  });

  it("令牌單次使用:同一個令牌第二次使用 → challenge_failed(重放被拒)", async () => {
    const h = await makeAuthHarness();
    await lockAttacker(h);
    const token = h.turnstile.issue();
    await login(h, { ...BAD, turnstileToken: token }); // 第一次用掉

    const replay = await login(h, { ...GOOD, turnstileToken: token });

    expect(replay.status).toBe(401);
    expect(await replay.json()).toMatchObject({ code: "challenge_failed" });
  });

  it("Turnstile 不可用 → 502 challenge_unavailable(不放行、不呼叫 Supabase、不算失敗),記 auth_upstream_error", async () => {
    const h = await makeAuthHarness();
    await lockAttacker(h);
    h.supabase.calls.length = 0;
    h.turnstile.unavailable = true;
    logs.length = 0;

    const res = await login(h, { ...GOOD, turnstileToken: h.turnstile.issue() });

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ code: "challenge_unavailable", message: expect.any(String) });
    expect(h.supabase.calls).toEqual([]);
    expect(await h.failuresFor(ATTACKER)).toBe(h.config.loginTurnstileAfterFailures);
    expect(events().find((e) => e.event === "auth_upstream_error")).toMatchObject({ reason: "turnstile_unavailable" });
  });

  it("驗證時帶 action: login、請求的 hostname 與來源 IP", async () => {
    const h = await makeAuthHarness();
    await lockAttacker(h);

    await login(h, { ...GOOD, turnstileToken: h.turnstile.issue() });

    expect(h.turnstile.calls[0]!.expected).toEqual({ action: "login", hostname: "kb.example", remoteIp: ATTACKER });
  });

  it("門檻可調:LOGIN_TURNSTILE_AFTER_FAILURES = 1 → 一次失敗就要求令牌", async () => {
    const h = await makeAuthHarness({ loginTurnstileAfterFailures: 1 });
    await login(h, BAD);

    expect(((await (await login(h, GOOD)).json()) as { code: string }).code).toBe("challenge_required");
  });

  it("視窗過了 → 失敗次數歸零,不再要求令牌", async () => {
    const h = await makeAuthHarness();
    await lockAttacker(h);
    h.clock.advance(15 * 60 + 1);

    expect((await login(h, GOOD)).status).toBe(200);
  });

  it("turnstileToken 不是字串 → 400(格式錯誤),不呼叫 Turnstile", async () => {
    const h = await makeAuthHarness();
    await lockAttacker(h);

    const res = await login(h, { ...GOOD, turnstileToken: 123 });

    expect(res.status).toBe(400);
    expect(h.turnstile.calls).toEqual([]);
  });
});

describe("沒有全站鎖:一個 IP 的失敗不影響別人", () => {
  it("攻擊者的 IP 被要求令牌時,擁有者從另一個 IP 照常登入,不需要令牌", async () => {
    const h = await makeAuthHarness();
    await lockAttacker(h);

    const res = await login(h, GOOD, OWNER_IP);

    expect(res.status).toBe(200);
    expect(h.turnstile.calls).toEqual([]);
  });

  it("IPv6 以 /64 計:同一個 /64 內換位址躲不掉計數;別的 /64 不受影響", async () => {
    const h = await makeAuthHarness();
    await login(h, BAD, "2001:db8:abcd:12::1");
    await login(h, BAD, "2001:db8:abcd:12:ffff::2");
    await login(h, BAD, "2001:db8:abcd:12:1:2:3:4");

    expect(((await (await login(h, GOOD, "2001:db8:abcd:12::99")).json()) as { code: string }).code).toBe("challenge_required");
    expect((await login(h, GOOD, "2001:db8:abcd:13::1")).status).toBe(200);
  });

  it("沒有 CF-Connecting-IP(本機開發)→ 共用一個保守的 unknown 桶,一樣會被計數", async () => {
    const h = await makeAuthHarness();
    await lockAttacker(h, "");

    expect(((await (await login(h, GOOD, null)).json()) as { code: string }).code).toBe("challenge_required");
  });
});

describe("Limiter 不可用(fail closed 於防護,但不鎖死擁有者)", () => {
  it("讀不到失敗次數 → 視為需要令牌:沒有令牌 → challenge_required;有有效令牌 + 正確帳密 → 仍可登入", async () => {
    const h = await makeAuthHarness();
    h.throttleState.unavailable = true;

    const denied = await login(h, GOOD);
    expect(((await denied.json()) as { code: string }).code).toBe("challenge_required");

    const ok = await login(h, { ...GOOD, turnstileToken: h.turnstile.issue() });
    expect(ok.status).toBe(200);
  });

  it("記錄失敗或歸零失敗時 Limiter 掛了 → 不影響回應(照常回 401 / 200)", async () => {
    const h = await makeAuthHarness();
    h.throttleState.unavailable = true;

    const wrong = await login(h, { ...BAD, turnstileToken: h.turnstile.issue() });
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toMatchObject({ code: "invalid_credentials" });
  });

  it("Limiter 恢復後回到正常(低於門檻不再要求令牌)", async () => {
    const h = await makeAuthHarness();
    h.throttleState.unavailable = true;
    await login(h, GOOD);
    h.throttleState.unavailable = false;

    expect((await login(h, GOOD)).status).toBe(200);
  });
});

describe("GET /api/auth/challenge(登入頁據此決定要不要顯示小工具)", () => {
  const challenge = (h: Harness, ip: string | null = ATTACKER) => h.call("GET", "/api/auth/challenge", ip ? { ip } : {});

  it("門檻之前 → { required: false },不含 site key", async () => {
    const h = await makeAuthHarness();

    expect(await (await challenge(h)).json()).toEqual({ required: false });
  });

  it("達到門檻 → { required: true, siteKey };只影響該 IP", async () => {
    const h = await makeAuthHarness();
    await lockAttacker(h);

    expect(await (await challenge(h)).json()).toEqual({ required: true, siteKey: "test-site-key" });
    expect(await (await challenge(h, OWNER_IP)).json()).toEqual({ required: false });
  });

  it("Limiter 不可用 → required: true(與登入端點的判斷一致)", async () => {
    const h = await makeAuthHarness();
    h.throttleState.unavailable = true;

    expect(await (await challenge(h)).json()).toEqual({ required: true, siteKey: "test-site-key" });
  });

  it("設定不合法 → 503", async () => {
    const { createApp } = await import("../../src/worker/app.ts");
    const { ACCESS_LIST } = await import("../../src/worker/access-list.ts");
    const { routes } = await import("../../src/worker/routes.ts");
    const app = createApp(routes, ACCESS_LIST, () => ({ ok: false }));

    expect((await app(new Request("https://kb.example/api/auth/challenge"))).status).toBe(503);
  });

  it("回應不含 secret、鹽或 IP 雜湊", async () => {
    const h = await makeAuthHarness();
    await lockAttacker(h);

    const text = await (await challenge(h)).text();

    for (const secret of [h.config.turnstileSecretKey, h.config.limiterSalt, await h.ipHash(ATTACKER), ATTACKER]) {
      expect(text).not.toContain(secret);
    }
  });
});

describe("日誌不洩漏", () => {
  it("整個防護流程的日誌不含 IP、IP 雜湊、令牌、secret、鹽", async () => {
    const h = await makeAuthHarness();
    await lockAttacker(h);
    await login(h, GOOD);
    await login(h, { ...GOOD, turnstileToken: "forged-token-VALUE" });
    h.turnstile.unavailable = true;
    await login(h, { ...GOOD, turnstileToken: h.turnstile.issue() });
    await h.call("GET", "/api/auth/challenge", { ip: ATTACKER });

    const all = logs.join("\n");
    for (const secret of [ATTACKER, await h.ipHash(ATTACKER), "forged-token-VALUE", "ts-token-", h.config.turnstileSecretKey, h.config.limiterSalt]) {
      expect(all).not.toContain(secret);
    }
  });
});
