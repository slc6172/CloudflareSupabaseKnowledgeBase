import { describe, expect, it, vi } from "vitest";
import { runSmokeWithRetry } from "../../src/smoke/retry.ts";

// 煙霧測試的重試:剛部署完的幾十秒內,線上可能新舊版本並存,同一輪測試裡有的請求打到舊版本而失敗。
// 重試只是等它收斂:連續幾次都失敗仍然失敗(結束碼 1),不吞掉真正的問題。
type Result = { ok: boolean; failures: string[] };
const fail = (...failures: string[]): Result => ({ ok: false, failures });
const pass = (): Result => ({ ok: true, failures: [] });
const sequence = (...results: Result[]) => {
  const queue = [...results];
  return vi.fn(async () => queue.shift() ?? fail("跑了超過預期的次數"));
};

describe("runSmokeWithRetry", () => {
  it("第一次就通過 → 只跑一次、不等待", async () => {
    const run = sequence(pass());
    const sleep = vi.fn(async () => undefined);
    const r = await runSmokeWithRetry({ run, sleep, attempts: 3, delayMs: 20_000 });
    expect(r).toMatchObject({ ok: true, attempts: 1, failures: [] });
    expect(run).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("第一次失敗、第二次通過 → ok;只等了一次,間隔是 delayMs", async () => {
    const run = sequence(fail("a"), pass());
    const sleep = vi.fn(async () => undefined);
    const r = await runSmokeWithRetry({ run, sleep, attempts: 3, delayMs: 20_000 });
    expect(r).toMatchObject({ ok: true, attempts: 2, failures: [] });
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(20_000);
  });

  it("每次都失敗 → 跑滿 attempts 次、等待 attempts − 1 次,回傳最後一次的失敗(不是第一次的)", async () => {
    const run = sequence(fail("第一次"), fail("第二次"), fail("第三次"));
    const sleep = vi.fn(async () => undefined);
    const r = await runSmokeWithRetry({ run, sleep, attempts: 3, delayMs: 5 });
    expect(r).toEqual({ ok: false, attempts: 3, failures: ["第三次"], history: [["第一次"], ["第二次"], ["第三次"]] });
    expect(run).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("attempts = 1 → 不重試、不等待", async () => {
    const run = sequence(fail("x"));
    const sleep = vi.fn(async () => undefined);
    const r = await runSmokeWithRetry({ run, sleep, attempts: 1, delayMs: 20_000 });
    expect(r).toMatchObject({ ok: false, attempts: 1, failures: ["x"] });
    expect(sleep).not.toHaveBeenCalled();
    const log = vi.fn();
    await runSmokeWithRetry({ run: sequence(fail("x")), sleep, attempts: 1, delayMs: 0, log });
    expect(log).not.toHaveBeenCalled(); // 沒有重試就不需要「第 1/1 次」這種訊息
  });

  it("每次失敗都記錄一行(第幾次、共幾次、幾秒後重試);最後一次失敗不說「重試」", async () => {
    const log = vi.fn();
    await runSmokeWithRetry({ run: sequence(fail("a", "b"), fail("c")), sleep: async () => undefined, attempts: 2, delayMs: 20_000, log });
    const lines = log.mock.calls.map((c) => String(c[0]));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/第 1\/2 次/);
    expect(lines[0]).toMatch(/20 秒後重試/);
    expect(lines[0]).toContain("a");
    expect(lines[1]).toMatch(/第 2\/2 次/);
    expect(lines[1]).not.toMatch(/後重試/);
  });

  it("通過前的失敗也留在 history,讓人事後看得到曾經不穩", async () => {
    const r = await runSmokeWithRetry({ run: sequence(fail("舊版本"), pass()), sleep: async () => undefined, attempts: 3, delayMs: 0 });
    expect(r.history).toEqual([["舊版本"], []]);
  });

  it.each([0, -1, 1.5, Number.NaN, 11])("attempts = %s 不合法 → 丟出錯誤(不會無限重試)", async (attempts) => {
    await expect(runSmokeWithRetry({ run: sequence(pass()), sleep: async () => undefined, attempts, delayMs: 0 })).rejects.toThrow(/attempts/);
  });

  it.each([-1, 1.5, Number.NaN, 120_001])("delayMs = %s 不合法 → 丟出錯誤", async (delayMs) => {
    await expect(runSmokeWithRetry({ run: sequence(pass()), sleep: async () => undefined, attempts: 2, delayMs })).rejects.toThrow(/delayMs/);
  });

  it("run 自己丟出例外 → 照樣丟出(不當成「失敗然後重試」:那是程式錯誤,不是部署時間差)", async () => {
    const run = vi.fn(async () => {
      throw new Error("boom");
    });
    await expect(runSmokeWithRetry({ run, sleep: async () => undefined, attempts: 3, delayMs: 0 })).rejects.toThrow("boom");
    expect(run).toHaveBeenCalledTimes(1);
  });
});
