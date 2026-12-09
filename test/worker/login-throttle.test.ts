import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createLimiterLoginThrottle, type LoginThrottle } from "../../src/worker/limiter/login-throttle.ts";
import { createMemoryLoginThrottle } from "../support/memory-throttle.ts";
import { makeClock } from "./helpers/auth.ts";

// 契約:任何 LoginThrottle 實作都必須滿足。記憶體實作(測試注入用)與 Durable Object 實作跑同一組。
function contract(name: string, make: () => LoginThrottle) {
  describe(`LoginThrottle 契約:${name}`, () => {
    const key = () => `ip-${crypto.randomUUID()}`;

    it("沒有紀錄 → 0 次失敗", async () => {
      expect(await make().failures(key())).toBe(0);
    });

    it("recordFailure 累加並回傳目前次數;failures 反映同一個數字", async () => {
      const t = make();
      const k = key();

      expect(await t.recordFailure(k)).toBe(1);
      expect(await t.recordFailure(k)).toBe(2);
      expect(await t.recordFailure(k)).toBe(3);
      expect(await t.failures(k)).toBe(3);
    });

    it("failures 只讀取,不會改變次數", async () => {
      const t = make();
      const k = key();
      await t.recordFailure(k);

      await t.failures(k);
      await t.failures(k);

      expect(await t.failures(k)).toBe(1);
    });

    it("reset 清掉該 IP 的次數", async () => {
      const t = make();
      const k = key();
      await t.recordFailure(k);
      await t.recordFailure(k);

      await t.reset(k);

      expect(await t.failures(k)).toBe(0);
      expect(await t.recordFailure(k)).toBe(1);
    });

    it("不同 IP 互相獨立:一個 IP 的失敗不影響其他 IP(沒有全站共用的鎖)", async () => {
      const t = make();
      const attacker = key();
      const owner = key();
      for (let i = 0; i < 10; i++) await t.recordFailure(attacker);

      expect(await t.failures(attacker)).toBe(10);
      expect(await t.failures(owner)).toBe(0);
    });
  });
}

const clock = makeClock();
contract("記憶體實作", () => createMemoryLoginThrottle({ windowSeconds: 900, now: clock.now }).throttle);
contract("Durable Object 實作", () => createLimiterLoginThrottle({ namespace: env.LIMITER, windowSeconds: 900 }));

describe("記憶體實作的視窗", () => {
  it("視窗過了就從 0 重新計算", async () => {
    const c = makeClock();
    const { throttle } = createMemoryLoginThrottle({ windowSeconds: 900, now: c.now });
    await throttle.recordFailure("k");
    await throttle.recordFailure("k");

    c.advance(901);

    expect(await throttle.failures("k")).toBe(0);
    expect(await throttle.recordFailure("k")).toBe(1);
  });
});

describe("Durable Object 實作的細節", () => {
  it("IP 鍵含不合法字元或過長 → 丟錯(鍵一律是雜湊,不接受任意字串當 DO 名稱)", async () => {
    const t = createLimiterLoginThrottle({ namespace: env.LIMITER, windowSeconds: 900 });

    await expect(t.failures("")).rejects.toThrow();
    await expect(t.failures("has space")).rejects.toThrow();
    await expect(t.failures("x".repeat(129))).rejects.toThrow();
  });
});
