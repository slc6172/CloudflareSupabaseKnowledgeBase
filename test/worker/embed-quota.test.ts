import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createLimiterEmbedQuota } from "../../src/worker/limiter/embed-quota.ts";

// 在真實的 Durable Object 內驗證(視窗本身的語意由 limiter.test.ts 的假時鐘測試保證)。
// 每日計數以 UTC 日期命名,所以這裡以注入的「現在」切換日期,每個測試用不同年份避免共用的全站 DO 殘留狀態。
let year = 2100;
const nextDay = () => Date.UTC(year++, 10, 3, 12, 0, 0);
const ip = () => `ip_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
const make = (now: () => number = () => nextDay(), passSeconds = 600) => createLimiterEmbedQuota({ namespace: env.LIMITER, now, ipWindowSeconds: 60, passSeconds });

describe("每 IP 每分鐘計數", () => {
  it("每次 +1 並回傳目前次數;不同 IP 互相獨立", async () => {
    const quota = make();
    const a = ip();
    const b = ip();
    expect(await quota.hitIp(a)).toBe(1);
    expect(await quota.hitIp(a)).toBe(2);
    expect(await quota.hitIp(a)).toBe(3);
    expect(await quota.hitIp(b)).toBe(1);
  });

  it("不合法的 IP 鍵 → 被拒絕的 Promise(呼叫端統一以 try/await 處理成「限流元件不可用」)", async () => {
    const quota = make();
    await expect(quota.hitIp("bad key with spaces")).rejects.toThrow();
    await expect(quota.hasPass("")).rejects.toThrow();
  });
});

describe("Turnstile 通行證", () => {
  it("沒通過驗證前沒有;grantPass 之後有;只對那個 IP 有效;通行證不影響每分鐘計數", async () => {
    const quota = make();
    const a = ip();
    const b = ip();
    expect(await quota.hasPass(a)).toBe(false);
    await quota.grantPass(a);
    expect(await quota.hasPass(a)).toBe(true);
    expect(await quota.hasPass(b)).toBe(false);
    expect(await quota.hitIp(a)).toBe(1);
  });
});

describe("每日計數(UTC 日期命名,對齊 Workers AI 的 00:00 UTC 重置)", () => {
  it("匿名全站:當天累加;跨過 UTC 午夜就是新的一天(從 1 重新計)", async () => {
    let now = Date.UTC(2200, 5, 1, 23, 59, 58);
    const quota = make(() => now);
    expect(await quota.hitDaily()).toBe(1);
    expect(await quota.hitDaily()).toBe(2);
    now = Date.UTC(2200, 5, 2, 0, 0, 1);
    expect(await quota.hitDaily()).toBe(1);
    now = Date.UTC(2200, 5, 1, 23, 59, 59); // 回到前一天(時鐘不會倒退,但名稱決定了計數歸屬)
    expect(await quota.hitDaily()).toBe(3);
  });

  it("擁有者每日:一次加 amount(段數);與匿名每日分開計", async () => {
    const day = nextDay();
    const quota = make(() => day);
    expect(await quota.hitOwnerDaily(5)).toBe(5);
    expect(await quota.hitOwnerDaily(3)).toBe(8);
    expect(await quota.hitDaily()).toBe(1); // 匿名計數不受擁有者影響
  });
});
