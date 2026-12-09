import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/worker/app.ts";
import { logSecurityEvent } from "../../src/worker/http/log.ts";
import type { Route } from "../../src/worker/http/router.ts";
import { endUsageNotes } from "../../src/worker/http/usage-notes.ts";
import { OWNER_EMAIL, makeAuthHarness } from "./helpers/app.ts";

// 安全事件與用量在請求結束時寫進 Limiter DO(waitUntil,盡力而為):
// 事件由既有的 logSecurityEvent 記錄點產生,所以每一種事件都不必逐一改動記錄點。
let logs: string[];
beforeEach(() => {
  logs = [];
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((l: unknown) => void logs.push(String(l)));
});
afterEach(() => vi.restoreAllMocks());

describe("安全事件計數(由 app 在請求結束時寫入)", () => {
  it("登入失敗 → login_failed;CSRF 被拒 → csrf_rejected;偽造的令牌 → jwt_invalid;粗略限流 → rate_limited", async () => {
    const h = await makeAuthHarness();

    await h.call("POST", "/api/auth/login", { body: { email: OWNER_EMAIL, password: "wrong-password" } });
    expect(h.usage.events).toEqual(["login_failed"]);

    await h.call("POST", "/api/ask", { body: { question: "q" }, headers: { "X-KB-CSRF": "" } });
    expect(h.usage.events).toEqual(["login_failed", "csrf_rejected"]);

    await h.call("GET", "/api/session", { cookies: { "__Host-kb_at": "garbage.token.value", "__Host-kb_mode": "default" } });
    expect(h.usage.events.at(-1)).toBe("jwt_invalid");

    h.rateLimitState.allow = false;
    await h.call("GET", "/api/session");
    expect(h.usage.events.at(-1)).toBe("rate_limited");
  });

  it("一個請求產生多個事件 → 都記錄,順序與日誌一致;事件的日誌輸出不變", async () => {
    const h = await makeAuthHarness();
    h.embedQuota.ownerDaily = h.config.ownerEmbedDailySoftLimit; // 擁有者每日額度用完
    h.data.on("hybrid_search_articles", []);
    const cookies = await h.loginCookies();
    logs.length = 0;
    h.usage.events.length = 0;

    await h.call("POST", "/api/ask", { cookies, body: { question: "q" } });

    expect(h.usage.events).toEqual(["quota_exhausted"]);
    expect(logs.map((l) => JSON.parse(l)).some((e) => e.event === "quota_exhausted" && e.reason === "owner_daily")).toBe(true);
  });

  it("沒有安全事件的請求 → 不寫任何東西", async () => {
    const h = await makeAuthHarness();
    await h.call("GET", "/api/session");
    expect(h.usage.events).toEqual([]);
    expect(h.usage.asks).toBe(0);
  });

  it("寫入失敗(Limiter 不可用)→ 吞掉:回應不變、waitUntil 的工作不 reject、不多一行錯誤日誌", async () => {
    const h = await makeAuthHarness();
    h.usage.down = true;
    // h.call 會 await 所有 waitUntil 的工作(Promise.all):有任何一個 reject,這一行就會丟出例外
    const res = await h.call("POST", "/api/auth/login", { body: { email: OWNER_EMAIL, password: "wrong-password" } });

    expect(res.status).toBe(401);
    expect(logs.map((l) => JSON.parse(l)).filter((e) => e.level === "error")).toEqual([]);
  });

  it("沒有 usage(沒有 LIMITER binding)或沒有 ExecutionContext → 不計數也不出錯", async () => {
    const h = await makeAuthHarness();
    (h.services as { usage: unknown }).usage = null;
    expect((await h.call("POST", "/api/auth/login", { body: { email: OWNER_EMAIL, password: "wrong-password" } })).status).toBe(401);
    expect(h.usage.events).toEqual([]);

    const h2 = await makeAuthHarness();
    const bare = await h2.app(new Request("https://kb.example.com/api/session")); // 不帶 env / ctx
    expect(bare.status).toBe(200);
  });

  it("處理過程丟出例外(500)時:例外前記下的事件仍會計數,且註記被清除不累積", async () => {
    const h = await makeAuthHarness();
    const boom: Route = {
      method: "GET",
      path: "/api/boom",
      handler(_request, ctx) {
        logSecurityEvent({ event: "upload_rejected", requestId: ctx.requestId, route: "GET /api/boom", reason: "test" });
        throw new Error("boom");
      },
    };
    const app = createApp([boom], { "GET /api/boom": "public" }, () => ({ ok: true, services: h.services }));
    const background: Array<Promise<unknown>> = [];
    const res = await app(new Request("https://kb.example.com/api/boom"), undefined, { waitUntil: (p: Promise<unknown>) => void background.push(p) });
    await Promise.all(background);

    expect(res.status).toBe(500);
    expect(h.usage.events).toEqual(["upload_rejected"]);
    expect(endUsageNotes(res.headers.get("x-request-id")!)).toEqual([]);
  });
});

