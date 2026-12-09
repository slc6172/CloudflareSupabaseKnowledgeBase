import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { E2E } from "../../e2e/constants.ts";
import { MOCK_SUPABASE_COMMAND, wranglerDevCommand } from "../../e2e/servers.ts";

// e2e 與 Lighthouse 共用同一組「假環境」啟動指令:兩邊各抄一份遲早漂移,所以只定義一次。
const root = resolve(import.meta.dirname, "../..");

describe("共用的假環境啟動指令", () => {
  it("wrangler dev:用派生的 e2e 設定、固定埠與 IP、支援排程測試;注入全部 e2e 變數(公開值與假密鑰)", () => {
    const cmd = wranglerDevCommand();
    expect(cmd).toContain("--config wrangler.e2e.jsonc");
    expect(cmd).toContain(`--port ${E2E.workerPort}`);
    expect(cmd).toContain("--ip 127.0.0.1");
    expect(cmd).toContain("--test-scheduled");
    for (const [name, value] of Object.entries({
      SUPABASE_URL: E2E.supabaseUrl,
      SUPABASE_PUBLISHABLE_KEY: E2E.publishableKey,
      OWNER_USER_ID: E2E.ownerId,
      TURNSTILE_SITE_KEY: E2E.turnstileSiteKey,
      TURNSTILE_SECRET_KEY: E2E.turnstileSecretKey,
      LIMITER_SALT: E2E.limiterSalt,
      GEMINI_API_KEY: E2E.geminiApiKey,
    })) {
      expect(cmd, name).toContain(`--var ${name}:${value}`);
    }
  });
  it("假 Supabase 的啟動指令固定", () => {
    expect(MOCK_SUPABASE_COMMAND).toBe("node e2e/mock-supabase-server.ts");
  });
  it("playwright.config.ts 用的就是這份(不再內嵌第二份指令字串)", () => {
    const config = readFileSync(resolve(root, "playwright.config.ts"), "utf8");
    expect(config).toContain("wranglerDevCommand()");
    expect(config).toContain("MOCK_SUPABASE_COMMAND");
    expect(config).not.toContain("npx wrangler dev");
  });
});
