import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeAuthHarness } from "./helpers/app.ts";

let logs: string[];
beforeEach(() => {
  logs = [];
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((l: unknown) => void logs.push(String(l)));
});
afterEach(() => vi.restoreAllMocks());

const parsed = () => logs.map((l) => JSON.parse(l));
const IP = "203.0.113.50";

describe("粗略的每 IP 限流", () => {
  it("放行時照常處理;限流的鍵是 IP 的加鹽雜湊(32 位十六進位),不是 IP 本身", async () => {
    const h = await makeAuthHarness();

    const res = await h.call("GET", "/api/session", { ip: IP });

    expect(res.status).toBe(200);
    expect(h.rateLimitState.keys).toEqual([await h.ipHash(IP)]);
    expect(h.rateLimitState.keys[0]).toMatch(/^[0-9a-f]{32}$/);
  });

  it("不同 IP 不同的鍵;沒有 IP 時共用 unknown 桶", async () => {
    const h = await makeAuthHarness();

    await h.call("GET", "/api/session", { ip: "203.0.113.1" });
    await h.call("GET", "/api/session", { ip: "203.0.113.2" });
    await h.call("GET", "/api/session");
    await h.call("GET", "/api/session");

    const [a, b, unknown1, unknown2] = h.rateLimitState.keys;
    expect(a).not.toBe(b);
    expect(unknown1).toBe(unknown2);
    expect(unknown1).toBe(await h.ipHash(null));
  });

  it("超量 → 429 rate_limited + Retry-After: 60;handler、工作階段驗證、資料庫、Supabase 全都不會被呼叫", async () => {
    const h = await makeAuthHarness();
    const cookies = await h.loginCookies();
    h.supabase.calls.length = 0;
    h.jwks.state.calls = 0;
    h.rateLimitState.allow = false;

    const res = await h.call("GET", "/api/articles", { ip: IP, cookies });

    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(await res.json()).toEqual({ code: "rate_limited", message: expect.any(String) });
    expect(h.data.calls).toEqual([]);
    expect(h.supabase.calls).toEqual([]);
    expect(h.jwks.state.calls).toBe(0);
  });

  it("套用在所有路由,包含登入(先於 CSRF 與失敗計數:不給暴力嘗試額外的空間)", async () => {
    const h = await makeAuthHarness();
    h.rateLimitState.allow = false;

    for (const [method, path] of [["GET", "/api/session"], ["GET", "/api/articles"], ["GET", "/api/auth/challenge"], ["POST", "/api/auth/login"], ["POST", "/api/auth/logout"]] as const) {
      expect((await h.call(method, path, { ip: IP, body: method === "POST" ? {} : undefined })).status).toBe(429);
    }
    expect(h.throttle).toBeDefined();
    expect(await h.failuresFor(IP)).toBe(0);
  });

  it("記 rate_limited 安全事件(固定欄位),日誌不含 IP 或雜湊", async () => {
    const h = await makeAuthHarness();
    h.rateLimitState.allow = false;

    await h.call("GET", "/api/articles", { ip: IP });

    const event = parsed().find((e) => e.event === "rate_limited");
    expect(event).toMatchObject({ level: "warn", route: "GET /api/articles" });
    expect(Object.keys(event).sort()).toEqual(["event", "level", "requestId", "route"]);
    expect(logs.join("\n")).not.toContain(IP);
    expect(logs.join("\n")).not.toContain(await h.ipHash(IP));
  });

  it("請求日誌的 rateLimit 欄位:放行 → ok;超量 → limited", async () => {
    const h = await makeAuthHarness();

    await h.call("GET", "/api/session", { ip: IP });
    h.rateLimitState.allow = false;
    await h.call("GET", "/api/session", { ip: IP });

    const requests = parsed().filter((e) => e.route === "GET /api/session" && "rateLimit" in e);
    expect(requests.map((e) => e.rateLimit)).toEqual(["ok", "limited"]);
    expect(requests.map((e) => e.status)).toEqual([200, 429]);
  });

  it("binding 故障(丟例外)→ 放行(fail open:這只是保護額度與可用性的粗略第一層,不是安全閘門),並記 rate_limit_unavailable", async () => {
    const h = await makeAuthHarness();
    h.rateLimitState.throws = true;

    const res = await h.call("GET", "/api/session", { ip: IP });

    expect(res.status).toBe(200);
    expect(parsed().find((e) => e.event === "rate_limit_unavailable")).toMatchObject({ level: "error", route: "GET /api/session" });
    expect(parsed().find((e) => e.route === "GET /api/session" && "rateLimit" in e)?.rateLimit).toBe("unavailable");
  });

  it("沒有比對到路由(404 / 405)不消耗限流額度", async () => {
    const h = await makeAuthHarness();

    await h.call("GET", "/api/nope", { ip: IP });
    await h.call("PATCH", "/api/session", { ip: IP });

    expect(h.rateLimitState.keys).toEqual([]);
  });
});
