import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hs256ForgedWithPublicKey, mintToken, OTHER_ID, OWNER_ID, unsignedToken } from "./helpers/auth.ts";
import { makeAuthHarness } from "./helpers/app.ts";
import type { SweepResult } from "../../src/worker/supabase/maintenance.ts";

// POST /api/admin/sweep-orphans:孤立檔案清理(僅擁有者)。Worker 只轉呼叫 Edge Function(kb-maintenance)並轉述結果;
// 預設只掃描回報(dry-run),必須明確帶 confirm: true 才會真的刪除。
let logs: string[];
beforeEach(() => {
  logs = [];
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((l: unknown) => void logs.push(String(l)));
});
afterEach(() => vi.restoreAllMocks());

type Harness = Awaited<ReturnType<typeof makeAuthHarness>>;
const result: SweepResult = { dryRun: true, scanned: 40, orphans: 3, deleted: 0, inGrace: 2, unexpected: 1, next: null };
const sweep = async (h: Harness, body: unknown = {}) => h.call("POST", "/api/admin/sweep-orphans", { body, cookies: await h.loginCookies() });

describe("主流程", () => {
  it("預設是 dry-run:以擁有者的 access token 轉呼叫,並原樣轉述結果", async () => {
    const h = await makeAuthHarness();
    h.maintenance.on({ ok: true, data: result });
    const cookies = await h.loginCookies();
    const res = await h.call("POST", "/api/admin/sweep-orphans", { body: {}, cookies });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual(result);
    expect(h.maintenance.calls).toHaveLength(1);
    expect(h.maintenance.calls[0]!.input).toEqual({ confirm: false, cursor: null });
    expect(h.maintenance.calls[0]!.accessToken).toBe(cookies["__Host-kb_at"]);
  });

  it("confirm: true 與游標原樣傳給函式", async () => {
    const h = await makeAuthHarness();
    await sweep(h, { confirm: true, cursor: "42" });
    expect(h.maintenance.calls[0]!.input).toEqual({ confirm: true, cursor: "42" });
  });

  it("confirm: false 與 cursor: null 也接受(等於沒帶)", async () => {
    const h = await makeAuthHarness();
    expect((await sweep(h, { confirm: false, cursor: null })).status).toBe(200);
    expect(h.maintenance.calls[0]!.input).toEqual({ confirm: false, cursor: null });
  });
});

describe("請求驗證(白名單欄位)", () => {
  it.each([
    ["夾帶未知欄位", { confirm: false, limit: 5 }],
    ["夾帶 bucket", { bucket: "other" }],
    ["夾帶寬限期", { graceMinutes: 0 }],
    ["confirm 是字串", { confirm: "true" }],
    ["confirm 是數字", { confirm: 1 }],
    ["cursor 不是數字字串", { cursor: "abc" }],
    ["cursor 是負數", { cursor: "-1" }],
    ["cursor 太長", { cursor: "1234567" }],
    ["cursor 是數字", { cursor: 3 }],
    ["本文是陣列", [] as unknown],
    ["本文是字串", "x" as unknown],
  ])("%s → 400,函式沒被呼叫", async (_label, body) => {
    const h = await makeAuthHarness();
    const res = await sweep(h, body);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("bad_request");
    expect(h.maintenance.calls).toEqual([]);
  });
});

describe("上游失敗", () => {
  it.each(["unavailable", "bad_response"] as const)("函式回 %s → 502 maintenance_unavailable;訊息固定,日誌只記類別,令牌不進日誌", async (reason) => {
    const h = await makeAuthHarness();
    h.maintenance.on({ ok: false, reason });
    const cookies = await h.loginCookies();
    const res = await h.call("POST", "/api/admin/sweep-orphans", { body: {}, cookies });
    expect(res.status).toBe(502);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe("maintenance_unavailable");
    expect(body.message).not.toMatch(/secret|token|supabase/i);
    expect(logs.join("\n")).toContain(reason);
    expect(logs.join("\n")).not.toContain(cookies["__Host-kb_at"]!);
  });
});

describe("存取:只有擁有者", () => {
  it("沒登入 → 401,函式沒被呼叫", async () => {
    const h = await makeAuthHarness();
    const res = await h.call("POST", "/api/admin/sweep-orphans", { body: { confirm: true } });
    expect(res.status).toBe(401);
    expect(h.maintenance.calls).toEqual([]);
  });

  it.each([
    ["非擁有者的有效令牌", (h: Harness) => mintToken({ key: h.key, nowSeconds: h.clock.seconds(), sub: OTHER_ID })],
    ["alg: none 無簽章", (h: Harness) => unsignedToken(h.clock.seconds(), OWNER_ID)],
    ["演算法混淆", (h: Harness) => hs256ForgedWithPublicKey(h.key, h.clock.seconds(), OWNER_ID)],
    ["亂碼", () => "garbage.token.value"],
  ])("%s → 401;函式沒被呼叫(更不可能刪任何東西)", async (_label, make) => {
    const h = await makeAuthHarness();
    const res = await h.call("POST", "/api/admin/sweep-orphans", { body: { confirm: true }, cookies: { "__Host-kb_at": await make(h), "__Host-kb_mode": "default" } });
    expect(res.status).toBe(401);
    expect(h.maintenance.calls).toEqual([]);
  });

  it("缺 CSRF 標頭 / 來源不符 → 403(在任何處理之前)", async () => {
    const h = await makeAuthHarness();
    const cookies = await h.loginCookies();
    expect((await h.call("POST", "/api/admin/sweep-orphans", { body: { confirm: true }, cookies, headers: { "X-KB-CSRF": "" } })).status).toBe(403);
    expect((await h.call("POST", "/api/admin/sweep-orphans", { body: { confirm: true }, cookies, headers: { Origin: "https://evil.example" } })).status).toBe(403);
    expect(h.maintenance.calls).toEqual([]);
  });

  it("GET 不能觸發清理(404 或 405)", async () => {
    const h = await makeAuthHarness();
    const res = await h.call("GET", "/api/admin/sweep-orphans", { cookies: await h.loginCookies() });
    expect([404, 405]).toContain(res.status);
    expect(h.maintenance.calls).toEqual([]);
  });
});
