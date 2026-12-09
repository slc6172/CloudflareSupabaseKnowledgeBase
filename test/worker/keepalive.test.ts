import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runKeepalive } from "../../src/worker/keepalive.ts";
import { makeAuthHarness } from "./helpers/app.ts";

// 保活:Supabase 免費專案閒置一週會暫停。cron 每天跑一次,距離上次「成功」超過 KEEPALIVE_INTERVAL_DAYS 才真的讀一次公開資料。
let logs: string[];
beforeEach(() => {
  logs = [];
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((l: unknown) => void logs.push(String(l)));
});
afterEach(() => vi.restoreAllMocks());

const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 10, 20, 3, 23, 0);
const reads = (h: Awaited<ReturnType<typeof makeAuthHarness>>) => h.data.calls.filter((c) => c.kind === "select");

describe("runKeepalive", () => {
  it("從沒保活過 → 以匿名身分讀一筆公開分類(最輕量的讀取),記下成功時間", async () => {
    const h = await makeAuthHarness();
    h.data.on("categories", [{ id: "c1" }]);

    expect(await runKeepalive(h.services, NOW)).toBe("ok");

    expect(reads(h)).toEqual([{ kind: "select", name: "categories", args: { select: "id", limit: "1" }, auth: { kind: "anon" } }]);
    expect(h.usage.keepalive).toEqual({ lastAttemptAt: NOW, lastSuccessAt: NOW, ok: true, reason: null });
  });

  it("距離上次成功還沒到間隔 → 略過:不讀資料庫、不改狀態", async () => {
    const h = await makeAuthHarness();
    const state = { lastAttemptAt: NOW - 2 * DAY, lastSuccessAt: NOW - 2 * DAY, ok: true, reason: null };
    h.usage.keepalive = state;

    expect(await runKeepalive(h.services, NOW)).toBe("skipped");

    expect(h.data.calls).toEqual([]);
    expect(h.usage.keepalive).toEqual(state);
  });

  it("到期判斷有 1 小時的容差(cron 的觸發時間會有抖動,否則每次都會晚一天):間隔 − 1 小時 會跑,再少 1 毫秒就略過", async () => {
    const run = async (ago: number) => {
      const h = await makeAuthHarness();
      h.usage.keepalive = { lastAttemptAt: NOW - ago, lastSuccessAt: NOW - ago, ok: true, reason: null };
      return runKeepalive(h.services, NOW);
    };
    expect(await run(3 * DAY)).toBe("ok");
    expect(await run(3 * DAY - HOUR)).toBe("ok");
    expect(await run(3 * DAY - HOUR - 1)).toBe("skipped");
  });

  it("間隔取自設定(KEEPALIVE_INTERVAL_DAYS)", async () => {
    const h = await makeAuthHarness({ keepaliveIntervalDays: 1 });
    h.usage.keepalive = { lastAttemptAt: NOW - 2 * DAY + HOUR, lastSuccessAt: NOW - DAY, ok: true, reason: null };
    expect(await runKeepalive(h.services, NOW)).toBe("ok");
  });

  it.each(["upstream_error", "network_error"] as const)("讀取失敗(%s)→ failed,不丟出;記下失敗類別,並保留上一次成功的時間(之後仍會重試)", async (reason) => {
    const h = await makeAuthHarness();
    h.usage.keepalive = { lastAttemptAt: NOW - 3 * DAY, lastSuccessAt: NOW - 3 * DAY, ok: true, reason: null };
    h.data.fail("categories", reason);

    expect(await runKeepalive(h.services, NOW)).toBe("failed");

    expect(h.usage.keepalive).toEqual({ lastAttemptAt: NOW, lastSuccessAt: NOW - 3 * DAY, ok: false, reason });
    // 隔天:上次成功仍然是 4 天前 → 到期,會再試
    h.data.on("categories", []);
    expect(await runKeepalive(h.services, NOW + DAY)).toBe("ok");
    expect(h.usage.keepalive).toEqual({ lastAttemptAt: NOW + DAY, lastSuccessAt: NOW + DAY, ok: true, reason: null });
  });

  it("從沒成功過又失敗 → lastSuccessAt 維持 null", async () => {
    const h = await makeAuthHarness();
    h.data.fail("categories", "upstream_error");
    await runKeepalive(h.services, NOW);
    expect(h.usage.keepalive).toEqual({ lastAttemptAt: NOW, lastSuccessAt: null, ok: false, reason: "upstream_error" });
  });

  it("Limiter 讀不到狀態 → 照樣讀一次(保活比節流重要);狀態寫不進去也不丟出", async () => {
    const h = await makeAuthHarness();
    h.usage.down = true;
    expect(await runKeepalive(h.services, NOW)).toBe("ok");
    expect(reads(h)).toHaveLength(1);
  });

  it("沒有用量計數(沒有 LIMITER)→ 無法節流,照樣讀一次", async () => {
    const h = await makeAuthHarness();
    (h.services as { usage: unknown }).usage = null;
    expect(await runKeepalive(h.services, NOW)).toBe("ok");
    expect(reads(h)).toHaveLength(1);
  });

  it("日誌只有固定欄位(event、result、reason),沒有網址、金鑰或上游內容", async () => {
    const h = await makeAuthHarness();
    h.data.on("categories", []);
    await runKeepalive(h.services, NOW); // ok
    await runKeepalive(h.services, NOW + HOUR); // skipped
    h.data.fail("categories", "upstream_error");
    await runKeepalive(h.services, NOW + 5 * DAY); // failed

    expect(logs.map((l) => JSON.parse(l))).toEqual([
      { level: "info", event: "keepalive", result: "ok" },
      { level: "info", event: "keepalive", result: "skipped" },
      { level: "warn", event: "keepalive", result: "failed", reason: "upstream_error" },
    ]);
    expect(logs.join("\n")).not.toContain(h.config.supabaseUrl);
    expect(logs.join("\n")).not.toContain(h.config.publishableKey);
  });
});
