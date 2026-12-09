import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { SECURITY_EVENTS } from "../../src/worker/http/log.ts";
import { createLimiterEmbedQuota } from "../../src/worker/limiter/embed-quota.ts";
import { createLimiterUsage, type KeepaliveState } from "../../src/worker/limiter/usage.ts";

// 在真實的 Durable Object 內驗證。每日計數以 UTC 日期命名,所以以注入的「現在」切換日期;
// 全站共用的 embed-daily DO 沒有隔離,每個測試用不同年份;保活狀態用獨立的 scope。
let year = 2200;
const nextDay = () => Date.UTC(year++, 10, 3, 12, 0, 0);
const make = (now: () => number, scope = `usage-${crypto.randomUUID()}`) => createLimiterUsage({ namespace: env.LIMITER, now, scope });
const zeroEvents = Object.fromEntries(SECURITY_EVENTS.map((e) => [e, 0]));

describe("安全事件與問答次數的計數", () => {
  it("沒有任何紀錄 → 全部是 0,而且每一種安全事件都有鍵(頁面不用處理缺值)", async () => {
    const usage = make(() => nextDay());
    expect(await usage.snapshot()).toEqual({ events: zeroEvents, asks: 0, anonEmbeds: 0, ownerEmbeds: 0 });
  });

  it("每個事件各自累加;問答次數另計", async () => {
    const t = nextDay();
    const usage = make(() => t);
    await usage.recordEvent("login_failed");
    await usage.recordEvent("login_failed");
    await usage.recordEvent("csrf_rejected");
    await usage.recordAsk();
    await usage.recordAsk();
    await usage.recordAsk();
    const snap = await usage.snapshot();
    expect(snap.events).toEqual({ ...zeroEvents, login_failed: 2, csrf_rejected: 1 });
    expect(snap.asks).toBe(3);
  });

  it("以 UTC 日期計:跨日後歸零,前一天的計數不會被算進今天", async () => {
    let now = Date.UTC(year, 10, 3, 23, 59, 0);
    const usage = make(() => now);
    await usage.recordEvent("jwt_invalid");
    await usage.recordAsk();
    expect((await usage.snapshot()).events.jwt_invalid).toBe(1);
    now = Date.UTC(year++, 10, 4, 0, 1, 0);
    const next = await usage.snapshot();
    expect(next.events.jwt_invalid).toBe(0);
    expect(next.asks).toBe(0);
  });

  it("未知的事件名稱 → 被拒絕(不能用任意字串建立計數器),而且不影響其他計數", async () => {
    const t = nextDay();
    const usage = make(() => t);
    await usage.recordEvent("rate_limited");
    await expect(usage.recordEvent("evil:name" as never)).rejects.toThrow();
    expect((await usage.snapshot()).events).toEqual({ ...zeroEvents, rate_limited: 1 });
  });

  it("snapshot 是唯讀的:連讀幾次結果不變,不會建立或延長任何計數", async () => {
    const t = nextDay();
    const usage = make(() => t);
    await usage.recordEvent("quota_exhausted");
    const a = await usage.snapshot();
    const b = await usage.snapshot();
    expect(b).toEqual(a);
  });
});

describe("嵌入計數(讀取匿名與擁有者的當日用量)", () => {
  it("讀得到 embed-daily 的匿名與擁有者當日計數(UTC 日期)", async () => {
    const t = nextDay();
    const quota = createLimiterEmbedQuota({ namespace: env.LIMITER, now: () => t, ipWindowSeconds: 60, passSeconds: 600 });
    await quota.hitDaily();
    await quota.hitDaily();
    await quota.hitOwnerDaily(7);
    const snap = await make(() => t).snapshot();
    expect(snap.anonEmbeds).toBe(2);
    expect(snap.ownerEmbeds).toBe(7);
  });
});

describe("保活狀態", () => {
  const state: KeepaliveState = { lastAttemptAt: 1_700_000_000_000, lastSuccessAt: 1_699_000_000_000, ok: false, reason: "upstream_error" };

  it("沒有紀錄 → null;寫入後讀得回來;再寫會覆蓋", async () => {
    const usage = make(() => nextDay());
    expect(await usage.getKeepalive()).toBeNull();
    await usage.setKeepalive(state);
    expect(await usage.getKeepalive()).toEqual(state);
    await usage.setKeepalive({ lastAttemptAt: 2, lastSuccessAt: 2, ok: true, reason: null });
    expect(await usage.getKeepalive()).toEqual({ lastAttemptAt: 2, lastSuccessAt: 2, ok: true, reason: null });
  });

  it("儲存的內容壞掉或形狀不對 → 當成沒有紀錄(null),不丟例外", async () => {
    const scope = `usage-${crypto.randomUUID()}`;
    const usage = make(() => nextDay(), scope);
    const stub = env.LIMITER.get(env.LIMITER.idFromName(scope));
    for (const bad of ["not json", "[]", "null", JSON.stringify({ ...state, ok: "yes" }), JSON.stringify({ ...state, lastAttemptAt: "x" }), JSON.stringify({ ...state, lastSuccessAt: "x" })]) {
      await stub.setState("keepalive", bad);
      expect(await usage.getKeepalive()).toBeNull();
    }
  });

  it("不同 scope 的保活狀態互相獨立", async () => {
    const a = make(() => nextDay());
    const b = make(() => nextDay());
    await a.setKeepalive(state);
    expect(await b.getKeepalive()).toBeNull();
  });
});
