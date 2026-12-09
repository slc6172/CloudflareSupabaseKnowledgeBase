import { createExecutionContext, createScheduledController, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLimiterUsage } from "../../src/worker/limiter/usage.ts";
import worker from "../../src/worker/index.ts";
import { createScheduled } from "../../src/worker/scheduled.ts";
import { makeAuthHarness } from "./helpers/app.ts";

// Worker 入口:Cron(scheduled)與 fetch 的 ExecutionContext 轉接。
let logs: string[];
beforeEach(() => {
  logs = [];
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((l: unknown) => void logs.push(String(l)));
});
afterEach(() => vi.restoreAllMocks());

const NOW = Date.UTC(2026, 10, 20, 3, 23, 0);

describe("createScheduled(Cron 處理器)", () => {
  it("服務可用 → 以 Cron 的排定時間(不是 Date.now())執行保活", async () => {
    const h = await makeAuthHarness();
    h.data.on("categories", []);
    const scheduled = createScheduled(() => ({ ok: true, services: h.services }));

    await scheduled({ scheduledTime: NOW, cron: "23 3 * * *" }, {});

    expect(h.usage.keepalive).toEqual({ lastAttemptAt: NOW, lastSuccessAt: NOW, ok: true, reason: null });
  });

  it("設定不合法(服務不可用)→ 不丟出、不讀資料庫(getServices 已經記過 config_invalid)", async () => {
    const h = await makeAuthHarness();
    const scheduled = createScheduled(() => ({ ok: false }));
    await expect(scheduled({ scheduledTime: NOW }, {})).resolves.toBeUndefined();
    expect(h.data.calls).toEqual([]);
  });
});

describe("真實的 Worker 入口", () => {
  it("有 scheduled 處理器;設定不合法的環境(wrangler.jsonc 的 vars 留空)下執行也不丟出", async () => {
    expect(typeof worker.scheduled).toBe("function");
    await worker.scheduled!(createScheduledController({ scheduledTime: new Date(NOW), cron: "23 3 * * *" }), env as never);
  });

  it("fetch 把 ExecutionContext 傳給 app:請求結束後的用量計數真的寫進 Limiter DO(CSRF 被拒 → csrf_rejected)", async () => {
    const validEnv = {
      ...env,
      SUPABASE_URL: "https://entry-test.supabase.co",
      SUPABASE_PUBLISHABLE_KEY: "sb_publishable_entry_test",
      OWNER_USER_ID: "33333333-3333-4333-8333-333333333333",
      TURNSTILE_SITE_KEY: "entry-site-key",
      TURNSTILE_SECRET_KEY: "entry-turnstile-secret-0123456789",
      LIMITER_SALT: "entry-limiter-salt-0123456789",
    };
    const usage = createLimiterUsage({ namespace: env.LIMITER, now: () => Date.now() });
    const before = (await usage.snapshot()).events.csrf_rejected;

    const ctx = createExecutionContext();
    const res = await worker.fetch!(new Request("https://kb.example.com/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }) as never, validEnv as never, ctx);
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(403);
    expect((await usage.snapshot()).events.csrf_rejected).toBe(before + 1);
  });
});
