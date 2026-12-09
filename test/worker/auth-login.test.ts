import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OTHER_ID } from "./helpers/auth.ts";
import {
  OTHER_EMAIL,
  OTHER_PASSWORD,
  OWNER_EMAIL,
  OWNER_PASSWORD,
  cookieAttrs,
  cookieValue,
  makeAuthHarness,
  setCookies,
} from "./helpers/app.ts";
import { createApp } from "../../src/worker/app.ts";
import { ACCESS_LIST } from "../../src/worker/access-list.ts";
import { routes } from "../../src/worker/routes.ts";

let logs: string[];
beforeEach(() => {
  logs = [];
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((l: unknown) => void logs.push(String(l)));
  }
});
afterEach(() => vi.restoreAllMocks());

const login = (h: Awaited<ReturnType<typeof makeAuthHarness>>, body: unknown, extra = {}) =>
  h.call("POST", "/api/auth/login", { body, ...extra });
const GOOD = { email: OWNER_EMAIL, password: OWNER_PASSWORD };

describe("POST /api/auth/login — 成功", () => {
  it("預設模式:200;回應主體沒有任何 token;設定 at / rt / mode 三個 cookie,屬性完整", async () => {
    const h = await makeAuthHarness();

    const res = await login(h, GOOD);

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ authenticated: true, expiresAt: new Date((h.clock.seconds() + 3600) * 1000).toISOString(), mode: "default" });
    const cookies = setCookies(res);
    expect(Object.keys(cookies).sort()).toEqual(["__Host-kb_at", "__Host-kb_mode", "__Host-kb_rt"]);
    for (const header of Object.values(cookies)) {
      expect(cookieAttrs(header)).toEqual(expect.arrayContaining(["HttpOnly", "Secure", "SameSite=Strict", "Path=/"]));
      expect(header.toLowerCase()).not.toContain("domain");
    }
    expect(cookieAttrs(cookies["__Host-kb_at"]!)).toContain("Max-Age=3600");
    expect(cookieAttrs(cookies["__Host-kb_rt"]!)).toContain(`Max-Age=${7 * 86400}`);
    expect(cookieValue(cookies["__Host-kb_mode"]!)).toBe("default");
    expect(JSON.stringify(body)).not.toContain(cookieValue(cookies["__Host-kb_at"]!));
    expect(JSON.stringify(body)).not.toContain(cookieValue(cookies["__Host-kb_rt"]!));
  });

  it("工作階段天數取自設定(SESSION_DEFAULT_DAYS)", async () => {
    const h = await makeAuthHarness({ sessionDefaultDays: 14 });

    const cookies = setCookies(await login(h, GOOD));

    expect(cookieAttrs(cookies["__Host-kb_rt"]!)).toContain(`Max-Age=${14 * 86400}`);
  });

  it("公用電腦(publicComputer: true):不存 refresh token(並清掉可能殘留的舊 refresh cookie);access 與 mode 都是工作階段 cookie(沒有 Max-Age)", async () => {
    const h = await makeAuthHarness();

    const res = await login(h, { ...GOOD, publicComputer: true });

    const cookies = setCookies(res);
    expect(Object.keys(cookies).sort()).toEqual(["__Host-kb_at", "__Host-kb_mode", "__Host-kb_rt"]);
    expect(cookieValue(cookies["__Host-kb_rt"]!)).toBe(""); // 只是清除指令,沒有任何 refresh token
    expect(cookieAttrs(cookies["__Host-kb_rt"]!)).toContain("Max-Age=0");
    expect(cookieValue(cookies["__Host-kb_mode"]!)).toBe("short");
    expect(cookieAttrs(cookies["__Host-kb_at"]!).some((a) => a.startsWith("Max-Age"))).toBe(false);
    expect(cookieAttrs(cookies["__Host-kb_mode"]!).some((a) => a.startsWith("Max-Age"))).toBe(false);
    expect(((await res.json()) as { mode: string }).mode).toBe("short");
    expect(res.headers.getSetCookie().join("\n")).not.toContain("rt-");
  });
});

describe("POST /api/auth/login — 失敗", () => {
  it("帳號不存在、密碼錯誤、帳密正確但不是擁有者 → 完全相同的 401(不洩漏是哪一種),不設任何 cookie", async () => {
    const h = await makeAuthHarness();

    const responses = [
      await login(h, { email: "nobody@example.com", password: "whatever-123" }),
      await login(h, { email: OWNER_EMAIL, password: "wrong-password" }),
      await login(h, { email: OTHER_EMAIL, password: OTHER_PASSWORD }),
    ];

    const bodies = await Promise.all(responses.map((r) => r.text()));
    for (const r of responses) {
      expect(r.status).toBe(401);
      expect(r.headers.getSetCookie()).toEqual([]);
    }
    expect(new Set(bodies).size).toBe(1);
    expect(JSON.parse(bodies[0]!)).toEqual({ code: "invalid_credentials", message: expect.any(String) });
  });

  it("帳密正確但不是擁有者:立刻向 Supabase 撤銷剛建立的 session(不能留著一個有效但無用的 session)", async () => {
    const h = await makeAuthHarness();

    await login(h, { email: OTHER_EMAIL, password: OTHER_PASSWORD });

    const signOut = h.supabase.calls.find((c) => c.op === "signOut");
    expect(signOut?.arg).toMatch(/^local:/);
  });

  it.each([
    ["不是 JSON", { rawBody: "not json" }, 400],
    ["缺 password", { body: { email: OWNER_EMAIL } }, 400],
    ["email 不是字串", { body: { email: 123, password: "x" } }, 400],
    ["password 太長(> 1024)", { body: { email: OWNER_EMAIL, password: "x".repeat(1025) } }, 400],
    ["email 太長(> 254)", { body: { email: `${"a".repeat(250)}@example.com`, password: "x" } }, 400],
    ["publicComputer 不是布林", { body: { ...GOOD, publicComputer: "yes" } }, 400],
    ["沒有 Content-Type", { rawBody: JSON.stringify(GOOD), contentType: null }, 415],
    ["Content-Type 不是 JSON", { rawBody: "email=a", contentType: "application/x-www-form-urlencoded" }, 415],
    ["主體超過上限(4 KB)", { rawBody: JSON.stringify({ ...GOOD, pad: "x".repeat(5000) }) }, 413],
  ])("輸入驗證:%s → %i,而且不會呼叫 Supabase", async (_name, init, status) => {
    const h = await makeAuthHarness();

    const res = await h.call("POST", "/api/auth/login", init as never);

    expect(res.status).toBe(status);
    expect(h.supabase.calls).toEqual([]);
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it("多餘的欄位被忽略(不能靠夾帶 role / sub / owner 之類的欄位影響結果)", async () => {
    const h = await makeAuthHarness();

    const res = await login(h, { email: OTHER_EMAIL, password: OTHER_PASSWORD, role: "owner", sub: "x", isOwner: true });

    expect(res.status).toBe(401);
  });

  it.each(["network", "upstream"] as const)("Supabase %s 故障 → 502 auth_unavailable(通用訊息),不設 cookie", async (mode) => {
    const h = await makeAuthHarness();
    h.supabase.failMode = mode;

    const res = await login(h, GOOD);

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ code: "auth_unavailable", message: expect.any(String) });
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it("登入後拿到的令牌驗不過(例如 JWKS 抓不到)→ 502,並撤銷剛建立的 session,不設 cookie(fail closed)", async () => {
    const h = await makeAuthHarness();
    h.jwks.state.fail = true;

    const res = await login(h, GOOD);

    expect(res.status).toBe(502);
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(h.supabase.calls.some((c) => c.op === "signOut")).toBe(true);
  });

  it("伺服器設定不合法(例如 OWNER_USER_ID 缺漏)→ 503 server_misconfigured,不呼叫任何外部服務", async () => {
    const app = createApp(routes, ACCESS_LIST, () => ({ ok: false }));

    const res = await app(
      new Request("https://kb.example/api/auth/login", {
        method: "POST",
        headers: { "X-KB-CSRF": "1", Origin: "https://kb.example", "Content-Type": "application/json" },
        body: JSON.stringify(GOOD),
      }),
    );

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ code: "server_misconfigured", message: expect.any(String) });
  });

  it("沒有 CSRF 標頭 → 403(登入也受保護)", async () => {
    const h = await makeAuthHarness();

    const res = await h.call("POST", "/api/auth/login", { body: GOOD, headers: { "X-KB-CSRF": "0" } });

    expect(res.status).toBe(403);
    expect(h.supabase.calls).toEqual([]);
  });
});

describe("登入的日誌", () => {
  it("失敗時記 login_failed 安全事件(reason 固定字串),日誌任何地方都沒有信箱、密碼、令牌", async () => {
    const h = await makeAuthHarness();

    await login(h, { email: OWNER_EMAIL, password: "wrong-password-SECRET" });
    await login(h, { email: OTHER_EMAIL, password: OTHER_PASSWORD });
    await login(h, GOOD);

    const events = logs.map((l) => JSON.parse(l)).filter((e) => e.event === "login_failed");
    expect(events.map((e) => e.reason)).toEqual(["invalid_credentials", "not_owner"]);
    for (const e of events) expect(Object.keys(e).sort()).toEqual(["event", "level", "reason", "requestId", "route"]);
    const all = logs.join("\n");
    for (const secret of [OWNER_EMAIL, OTHER_EMAIL, "wrong-password-SECRET", OWNER_PASSWORD, OTHER_PASSWORD, "rt-", OTHER_ID]) {
      expect(all).not.toContain(secret);
    }
  });

  it("上游故障記 auth_upstream_error", async () => {
    const h = await makeAuthHarness();
    h.supabase.failMode = "upstream";

    await login(h, GOOD);

    expect(logs.map((l) => JSON.parse(l)).some((e) => e.event === "auth_upstream_error")).toBe(true);
  });
});
