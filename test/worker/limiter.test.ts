import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { LimiterStore } from "../../src/worker/limiter/store.ts";
import { makeClock } from "./helpers/auth.ts";

const stubFor = (name: string) => env.LIMITER.get(env.LIMITER.idFromName(name));
const uniqueName = (prefix: string) => `${prefix}:${crypto.randomUUID()}`;

/** 在真實的 DO 內(真實的 SqlStorage)建立一個使用假時鐘的 LimiterStore。 */
async function withStore<T>(run: (store: LimiterStore, clock: ReturnType<typeof makeClock>) => T | Promise<T>): Promise<T> {
  const clock = makeClock();
  return runInDurableObject(stubFor(uniqueName("store")), async (_instance, state) =>
    run(new LimiterStore(state.storage.sql, clock.now), clock),
  );
}

describe("LimiterStore(固定視窗計數)", () => {
  it("同一視窗內累加,回傳目前計數與視窗結束時間;視窗不會因為後續的 hit 而延長", async () => {
    await withStore((store, clock) => {
      const first = store.hit("failures", 900);
      clock.advance(300);
      const second = store.hit("failures", 900);
      const third = store.hit("failures", 900);

      expect(first).toEqual({ count: 1, resetAt: clock.now() - 300_000 + 900_000 });
      expect(second.count).toBe(2);
      expect(third.count).toBe(3);
      expect(second.resetAt).toBe(first.resetAt);
    });
  });

  it("視窗是固定的:中途的 hit 不會延長它——原視窗結束後計數歸零(攻擊者不能靠持續嘗試讓視窗永遠不結束,使用者也不會被無限期要求驗證)", async () => {
    await withStore((store, clock) => {
      store.hit("failures", 900);
      clock.advance(500);
      store.hit("failures", 900); // 第 500 秒再 hit 一次
      clock.advance(401); // 距離第一次 hit 共 901 秒:原視窗已結束

      expect(store.peek("failures")).toBe(0);
      expect(store.nextExpiry()).toBeLessThan(clock.now()); // 儲存的到期時間仍是原視窗結束的時間
      expect(store.hit("failures", 900).count).toBe(1);
    });
  });

  it("amount:一次 hit 可以加好幾(擁有者一次嵌入 N 段就計 N);新視窗從 amount 起算;預設是 1", async () => {
    await withStore((store, clock) => {
      expect(store.hit("embed", 3600, 5)).toEqual({ count: 5, resetAt: clock.now() + 3_600_000 });
      expect(store.hit("embed", 3600, 3).count).toBe(8);
      expect(store.hit("embed", 3600).count).toBe(9);
      expect(store.peek("embed")).toBe(9);
      clock.advance(3601);
      expect(store.hit("embed", 3600, 4).count).toBe(4); // 視窗過了:從 amount 重新計
    });
  });

  it.each([0, -1, 1.5, Number.NaN, 100_001])("amount %s 不合法 → RangeError,而且不改變計數", async (amount) => {
    await withStore((store) => {
      store.hit("embed", 60, 2);
      expect(() => store.hit("embed", 60, amount)).toThrow(RangeError);
      expect(store.peek("embed")).toBe(2);
    });
  });

  it("視窗過了 → 從 1 重新計數(新視窗)", async () => {
    await withStore((store, clock) => {
      store.hit("failures", 900);
      store.hit("failures", 900);
      clock.advance(901);

      expect(store.hit("failures", 900).count).toBe(1);
    });
  });

  it("peek:不改變計數;沒有紀錄或視窗已過 → 0", async () => {
    await withStore((store, clock) => {
      expect(store.peek("failures")).toBe(0);
      store.hit("failures", 900);
      store.hit("failures", 900);
      expect(store.peek("failures")).toBe(2);
      expect(store.peek("failures")).toBe(2);
      clock.advance(901);
      expect(store.peek("failures")).toBe(0);
    });
  });

  it("reset 清掉該名稱;不同名稱互不影響", async () => {
    await withStore((store) => {
      store.hit("a", 60);
      store.hit("a", 60);
      store.hit("b", 60);
      store.reset("a");

      expect(store.peek("a")).toBe(0);
      expect(store.peek("b")).toBe(1);
    });
  });

  it("purgeExpired 只刪已過期的列並回傳筆數;nextExpiry 回傳最早的到期時間(沒有列則 null)", async () => {
    await withStore((store, clock) => {
      expect(store.nextExpiry()).toBeNull();
      store.hit("short", 60);
      store.hit("long", 3600);
      const start = clock.now();
      expect(store.nextExpiry()).toBe(start + 60_000);

      clock.advance(61);
      expect(store.purgeExpired()).toBe(1);
      expect(store.peek("long")).toBe(1);
      expect(store.nextExpiry()).toBe(start + 3_600_000);
      clock.advance(3600);
      expect(store.purgeExpired()).toBe(1);
      expect(store.nextExpiry()).toBeNull();
    });
  });

  it.each([0, -1, 1.5, 86_401, Number.NaN])("視窗秒數 %s 不合法 → 丟錯(不讓呼叫端傳出永不過期或無意義的視窗)", async (seconds) => {
    await withStore((store) => {
      expect(() => store.hit("x", seconds)).toThrow();
    });
  });

  it("名稱必須是非空且長度合理的字串", async () => {
    await withStore((store) => {
      expect(() => store.hit("", 60)).toThrow();
      expect(() => store.hit("x".repeat(129), 60)).toThrow();
    });
  });
});

describe("Limiter Durable Object", () => {
  it("透過 RPC 使用;不同 DO(範圍鍵)的計數互相獨立", async () => {
    const a = stubFor(uniqueName("login"));
    const b = stubFor(uniqueName("login"));

    expect((await a.hit("failures", 900)).count).toBe(1);
    expect((await a.hit("failures", 900)).count).toBe(2);
    expect(await a.peek("failures")).toBe(2);
    expect(await b.peek("failures")).toBe(0);
    await a.reset("failures");
    expect(await a.peek("failures")).toBe(0);
  });

  it("RPC 的 hit 也支援 amount", async () => {
    const stub = stubFor(uniqueName("amount"));
    expect((await stub.hit("n", 60, 7)).count).toBe(7);
    expect((await stub.hit("n", 60)).count).toBe(8);
  });

  it("hit 之後會排一個 alarm 在最早到期時間;alarm 觸發時清除過期的列,沒有剩餘就不再排程", async () => {
    const stub = stubFor(uniqueName("alarm"));
    await stub.hit("failures", 900);

    await runInDurableObject(stub, async (_instance, state) => {
      const alarm = await state.storage.getAlarm();
      expect(alarm).not.toBeNull();
      expect(alarm!).toBeGreaterThan(Date.now() + 800_000);
      // 模擬時間已過:把該列改成已過期,再手動觸發 alarm
      state.storage.sql.exec("update counters set expires_at = ?", Date.now() - 1000);
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    await runInDurableObject(stub, async (_instance, state) => {
      expect(state.storage.sql.exec("select count(*) as n from counters").one().n).toBe(0);
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("alarm 觸發時若還有未過期的列,會重新排程到下一個到期時間(不會漏掉清除)", async () => {
    const stub = stubFor(uniqueName("alarm2"));
    await stub.hit("short", 60);
    await stub.hit("long", 3600);

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec("update counters set expires_at = ? where name = 'short'", Date.now() - 1000);
    });
    await runDurableObjectAlarm(stub);

    await runInDurableObject(stub, async (_instance, state) => {
      expect(state.storage.sql.exec("select name from counters").toArray().map((r) => r.name)).toEqual(["long"]);
      const alarm = await state.storage.getAlarm();
      expect(alarm).not.toBeNull();
      expect(alarm!).toBeGreaterThan(Date.now() + 3_000_000);
    });
  });
});

describe("LimiterStore 的 state(任意小型狀態,例如保活的上次成功時間)", () => {
  it("沒有 → null;寫入後讀得回來;再寫會覆蓋;不同鍵互不影響", async () => {
    await withStore((store) => {
      expect(store.getState("keepalive")).toBeNull();
      store.setState("keepalive", '{"ok":true}');
      store.setState("other", "x");
      expect(store.getState("keepalive")).toBe('{"ok":true}');
      store.setState("keepalive", '{"ok":false}');
      expect(store.getState("keepalive")).toBe('{"ok":false}');
      expect(store.getState("other")).toBe("x");
    });
  });

  it("不會過期:計數器的視窗過了、purgeExpired 之後 state 仍在;與同名計數器互不影響", async () => {
    await withStore((store, clock) => {
      store.hit("same", 60);
      store.setState("same", "kept");
      clock.advance(3600);
      store.purgeExpired();
      expect(store.peek("same")).toBe(0);
      expect(store.getState("same")).toBe("kept");
      store.reset("same"); // reset 只清計數器
      expect(store.getState("same")).toBe("kept");
    });
  });

  it("鍵與值有界:不合法的鍵、超過 4096 字元的值 → RangeError,而且不改變既有的值", async () => {
    await withStore((store) => {
      store.setState("k", "v");
      expect(() => store.setState("", "x")).toThrow(RangeError);
      expect(() => store.setState("a".repeat(129), "x")).toThrow(RangeError);
      expect(() => store.getState("")).toThrow(RangeError);
      expect(() => store.setState("k", "x".repeat(4097))).toThrow(RangeError);
      expect(store.getState("k")).toBe("v");
      store.setState("k", "x".repeat(4096)); // 剛好等於上限
      expect(store.getState("k")).toBe("x".repeat(4096));
    });
  });
});

describe("Limiter DO 的 state RPC", () => {
  it("setState / getState 經由 DO stub 讀寫(真實的 DO)", async () => {
    const stub = stubFor(uniqueName("state"));
    expect(await stub.getState("keepalive")).toBeNull();
    await stub.setState("keepalive", "v1");
    expect(await stub.getState("keepalive")).toBe("v1");
  });
});

describe("LimiterStore.peekMany(一次讀多個計數器,唯讀)", () => {
  it("回傳每個名稱目前的計數;沒有或已過期的是 0;不改變任何計數", async () => {
    await withStore((store, clock) => {
      store.hit("a", 60, 3);
      store.hit("b", 600);
      clock.advance(61); // a 已過期
      expect(store.peekMany(["a", "b", "never"])).toEqual({ a: 0, b: 1, never: 0 });
      expect(store.peekMany(["b"])).toEqual({ b: 1 });
      expect(store.peek("b")).toBe(1);
    });
  });

  it("名稱不合法或超過 32 個 → RangeError", async () => {
    await withStore((store) => {
      expect(() => store.peekMany([""])).toThrow(RangeError);
      expect(() => store.peekMany(Array.from({ length: 33 }, (_, i) => `n${i}`))).toThrow(RangeError);
      expect(store.peekMany(Array.from({ length: 32 }, (_, i) => `n${i}`))).toHaveProperty("n31", 0);
    });
  });

  it("經由 DO stub(真實的 DO)", async () => {
    const stub = stubFor(uniqueName("many"));
    await stub.hit("x", 60, 2);
    expect(await stub.peekMany(["x", "y"])).toEqual({ x: 2, y: 0 });
  });
});

