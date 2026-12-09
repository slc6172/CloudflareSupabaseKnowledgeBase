import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMBEDDING_MODEL } from "../../src/worker/embedding/constants.ts";
import { SECURITY_EVENTS } from "../../src/worker/http/log.ts";
import { hs256ForgedWithPublicKey, mintToken, OTHER_ID, OWNER_ID, unsignedToken } from "./helpers/auth.ts";
import { makeAuthHarness } from "./helpers/app.ts";

// GET /api/admin/usage:用量與健康頁的資料(僅擁有者)。
beforeEach(() => {
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

type Harness = Awaited<ReturnType<typeof makeAuthHarness>>;
type Obj = Record<string, unknown>;
const DAY = 86_400_000;
const getUsage = async (h: Harness) => h.call("GET", "/api/admin/usage", { cookies: await h.loginCookies() });
const body = async (res: Response) => (await res.json()) as Obj & { warnings: string[]; events: Obj; embed: Obj; neurons: Obj; ai: Obj; keepalive: Obj; limits: Obj; limiter: Obj; reindex: Obj };
const seed = (h: Harness, o: { events?: Array<(typeof SECURITY_EVENTS)[number]>; asks?: number; anon?: number; owner?: number }) => {
  h.usage.events.push(...(o.events ?? []));
  h.usage.asks = o.asks ?? 0;
  h.usage.anonEmbeds = o.anon ?? 0;
  h.usage.ownerEmbeds = o.owner ?? 0;
};

describe("存取", () => {
  it("沒登入 → 401;資料庫與用量都沒被碰", async () => {
    const h = await makeAuthHarness();
    const res = await h.call("GET", "/api/admin/usage");
    expect(res.status).toBe(401);
    expect(h.data.calls).toEqual([]);
  });

  it.each([
    ["非擁有者的有效令牌", (h: Harness) => mintToken({ key: h.key, nowSeconds: h.clock.seconds(), sub: OTHER_ID })],
    ["alg: none 無簽章", (h: Harness) => unsignedToken(h.clock.seconds(), OWNER_ID)],
    ["演算法混淆", (h: Harness) => hs256ForgedWithPublicKey(h.key, h.clock.seconds(), OWNER_ID)],
    ["亂碼", () => "garbage.token.value"],
  ])("%s → 401,沒有任何用量資料洩漏", async (_label, make) => {
    const h = await makeAuthHarness();
    seed(h, { asks: 9 });
    const res = await h.call("GET", "/api/admin/usage", { cookies: { "__Host-kb_at": await make(h), "__Host-kb_mode": "default" } });
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain("asksToday");
  });
});

describe("內容", () => {
  it("今日用量、估計 neurons、事件計數、AI 問答、保活、生效限額;沒有警示時 warnings 是空陣列;不快取", async () => {
    const h = await makeAuthHarness();
    seed(h, { events: ["login_failed", "login_failed", "login_failed", "csrf_rejected"], asks: 5, anon: 100, owner: 400 });
    h.usage.keepalive = { lastAttemptAt: h.clock.now() - DAY, lastSuccessAt: h.clock.now() - DAY, ok: true, reason: null };
    h.data.on("count_articles_needing_reindex", 4);

    const res = await getUsage(h);
    const b = await body(res);

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(b.day).toBe(new Date(h.clock.now()).toISOString().slice(0, 10));
    expect(b.limiter).toEqual({ available: true });
    expect(b.embed).toEqual({ anonToday: 100, anonCap: h.config.anonEmbedDailyCap, ownerToday: 400, ownerSoftLimit: 2000, ownerNearLimit: false });
    // (匿名 100 × 200 + 擁有者 400 × 1500)token × 1075 neurons / 百萬 token = 666.5;佔免費額度 10,000 的 7%
    expect(b.neurons).toEqual({ estimated: 666.5, freeAllocation: 10_000, percent: 7 });
    expect(b.events).toEqual({ ...Object.fromEntries(SECURITY_EVENTS.map((e) => [e, 0])), login_failed: 3, csrf_rejected: 1 });
    expect(b.ai).toEqual({ model: "gemini-3.5-flash-lite", asksToday: 5 });
    expect(b.keepalive).toEqual({
      intervalDays: 3,
      lastAttemptAt: new Date(h.clock.now() - DAY).toISOString(),
      lastSuccessAt: new Date(h.clock.now() - DAY).toISOString(),
      ok: true,
      reason: null,
      nextDueAt: new Date(h.clock.now() - DAY + 3 * DAY).toISOString(),
    });
    expect(b.reindex).toEqual({ pending: 4 }); // 待重建向量的文章數
    expect(b.warnings).toEqual([]);
  });

  it("從未保活過 → 各欄位是 null(不是警示:剛部署時 cron 還沒跑)", async () => {
    const h = await makeAuthHarness();
    const b = await body(await getUsage(h));
    expect(b.keepalive).toEqual({ intervalDays: 3, lastAttemptAt: null, lastSuccessAt: null, ok: null, reason: null, nextDueAt: null });
    expect(b.warnings).toEqual([]);
  });

  it("limits 只有非機密的生效值(取自設定);回應裡沒有任何機密", async () => {
    const h = await makeAuthHarness();
    const res = await getUsage(h);
    const text = await res.clone().text();
    const b = await body(res);
    expect(Object.keys(b.limits).sort()).toEqual(
      [
        "anonEmbedDailyCap", "anonIpEmbedPerMinute", "geminiModel", "keepaliveIntervalDays", "loginFailureWindowMinutes", "loginTurnstileAfterFailures", "ownerEmbedDailySoftLimit",
        "publicCacheTtlSeconds", "queryMaxChars", "queryVectorCacheTtlSeconds", "ragExcerptMaxChars", "ragHistoryMaxChars", "ragMatchCount", "sessionDefaultDays", "sessionShortMinutes",
        "turnstileAfterIpEmbedsPerMinute", "turnstilePassMinutes",
      ].sort(),
    );
    expect(b.limits).toMatchObject({ ownerEmbedDailySoftLimit: 2000, geminiModel: "gemini-3.5-flash-lite", keepaliveIntervalDays: 3, ragMatchCount: 8 });
    for (const secret of [h.config.turnstileSecretKey, h.config.limiterSalt, h.config.publishableKey, h.config.ownerUserId]) expect(text).not.toContain(secret);
  });
});

describe("警示", () => {
  it("擁有者今日嵌入達到軟上限的 80% → owner_embed_near_limit(1600 會、1599 不會)", async () => {
    const near = await makeAuthHarness();
    seed(near, { owner: 1600 });
    const b1 = await body(await getUsage(near));
    expect(b1.embed.ownerNearLimit).toBe(true);
    expect(b1.warnings).toContain("owner_embed_near_limit");

    const below = await makeAuthHarness();
    seed(below, { owner: 1599 });
    const b2 = await body(await getUsage(below));
    expect(b2.embed.ownerNearLimit).toBe(false);
    expect(b2.warnings).not.toContain("owner_embed_near_limit");
  });

  it("估計 neurons 達到免費額度的 80% → neurons_near_limit(8001.2 會、7999.6 不會)", async () => {
    const near = await makeAuthHarness();
    seed(near, { owner: 4962 });
    expect((await body(await getUsage(near))).warnings).toContain("neurons_near_limit");

    const below = await makeAuthHarness();
    seed(below, { owner: 4961 });
    expect((await body(await getUsage(below))).warnings).not.toContain("neurons_near_limit");
  });

  it("上次保活失敗 → keepalive_failed(帶失敗類別,不帶上游內容)", async () => {
    const h = await makeAuthHarness();
    h.usage.keepalive = { lastAttemptAt: h.clock.now(), lastSuccessAt: h.clock.now() - 2 * DAY, ok: false, reason: "upstream_error" };
    const b = await body(await getUsage(h));
    expect(b.warnings).toContain("keepalive_failed");
    expect(b.keepalive).toMatchObject({ ok: false, reason: "upstream_error" });
  });

  it("上次成功距今超過「間隔 + 1 天」→ keepalive_overdue(剛好 4 天不算,超過才算);從沒成功過但試過 → 也算 overdue", async () => {
    const edge = await makeAuthHarness();
    edge.usage.keepalive = { lastAttemptAt: edge.clock.now(), lastSuccessAt: edge.clock.now() - 4 * DAY, ok: true, reason: null };
    expect((await body(await getUsage(edge))).warnings).not.toContain("keepalive_overdue");

    const over = await makeAuthHarness();
    over.usage.keepalive = { lastAttemptAt: over.clock.now(), lastSuccessAt: over.clock.now() - 4 * DAY - 1, ok: true, reason: null };
    expect((await body(await getUsage(over))).warnings).toContain("keepalive_overdue");

    const never = await makeAuthHarness();
    never.usage.keepalive = { lastAttemptAt: never.clock.now() - 5 * DAY, lastSuccessAt: null, ok: false, reason: "upstream_error" };
    const b = await body(await getUsage(never));
    expect(b.warnings).toEqual(expect.arrayContaining(["keepalive_failed", "keepalive_overdue"]));
  });
});

describe("Limiter 不可用", () => {
  it.each([
    ["沒有用量計數(沒有 LIMITER binding)", (h: Harness) => { (h.services as { usage: unknown }).usage = null; }],
    ["讀取丟出例外", (h: Harness) => { h.usage.down = true; }],
  ])("%s → 200(不是 500),limiter.available 為 false、計數為 null、warnings 含 limiter_unavailable;生效限額照常顯示", async (_label, setup) => {
    const h = await makeAuthHarness();
    setup(h);
    const res = await getUsage(h);
    const b = await body(res);

    expect(res.status).toBe(200);
    expect(b.limiter).toEqual({ available: false });
    expect(b.embed).toEqual({ anonToday: null, anonCap: h.config.anonEmbedDailyCap, ownerToday: null, ownerSoftLimit: 2000, ownerNearLimit: false });
    expect(b.neurons).toEqual({ estimated: null, freeAllocation: 10_000, percent: null });
    expect(Object.values(b.events).every((v) => v === null)).toBe(true);
    expect(Object.keys(b.events).sort()).toEqual([...SECURITY_EVENTS].sort());
    expect(b.ai).toEqual({ model: "gemini-3.5-flash-lite", asksToday: null });
    expect(b.keepalive).toEqual({ intervalDays: 3, lastAttemptAt: null, lastSuccessAt: null, ok: null, reason: null, nextDueAt: null });
    expect(b.warnings).toEqual(["limiter_unavailable"]);
    expect(b.limits).toMatchObject({ ownerEmbedDailySoftLimit: 2000 });
  });
});

describe("待重建向量筆數", () => {
  it("以擁有者的身分、目前的嵌入模型呼叫 count_articles_needing_reindex", async () => {
    const h = await makeAuthHarness();
    h.data.on("count_articles_needing_reindex", 12);
    const b = await body(await getUsage(h));
    expect(b.reindex).toEqual({ pending: 12 });
    const calls = h.data.calls.filter((c) => c.name === "count_articles_needing_reindex");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual({ p_model: EMBEDDING_MODEL });
    expect(calls[0]!.auth.kind).toBe("user");
  });

  it("資料層丟出例外(不是回失敗結果)→ 頁面仍是 200,pending 是 null", async () => {
    const h = await makeAuthHarness();
    seed(h, { asks: 3 });
    h.data.rpc = () => Promise.reject(new Error("boom")) as never;
    const res = await getUsage(h);
    expect(res.status).toBe(200);
    expect((await body(res)).reindex).toEqual({ pending: null });
  });

  it.each([
    ["資料服務失敗", () => ({ ok: false as const, reason: "upstream_error" as const })],
    ["回傳不是數字", () => ({ ok: true as const, data: "12" })],
    ["回傳負數", () => ({ ok: true as const, data: -1 })],
    ["回傳小數", () => ({ ok: true as const, data: 1.5 })],
  ])("%s → 頁面仍是 200,pending 是 null(前端顯示「—」),其餘資料照常", async (_label, result) => {
    const h = await makeAuthHarness();
    seed(h, { asks: 3 });
    h.data.onResult("count_articles_needing_reindex", result);
    const res = await getUsage(h);
    expect(res.status).toBe(200);
    const b = await body(res);
    expect(b.reindex).toEqual({ pending: null });
    expect(b.ai).toMatchObject({ asksToday: 3 });
  });
});
