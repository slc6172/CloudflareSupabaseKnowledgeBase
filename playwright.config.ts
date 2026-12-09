import { defineConfig } from "@playwright/test";
import { E2E } from "./e2e/constants.ts";
import { MOCK_SUPABASE_COMMAND, wranglerDevCommand } from "./e2e/servers.ts";
import { deriveLocalWranglerConfig } from "./scripts/lib/local-wrangler-config.ts";

// wrangler dev 用派生設定檔(去掉需要 Cloudflare 帳號的 ai binding);原因見 scripts/lib/local-wrangler-config.ts
// 另放寬粗略限流(每 IP 每分鐘 120 次):wrangler dev 下整套 e2e 共用一個 IP 計數,跑得快會被擋下(429),結果隨速度波動。
deriveLocalWranglerConfig("./wrangler.jsonc", "./wrangler.e2e.jsonc", { enforceRoot: true, apiRateLimitPerMinute: E2E.apiRateLimitPerMinute });

// 對本機 wrangler dev(同一份 wrangler.jsonc:靜態資產 + Worker)跑端對端;Supabase 由本機的假伺服器取代,
// 公開設定以 --var 注入。CI 先 npm run build,所以這裡不重建。
export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  // 所有 spec 共用同一個假 Supabase(含種子資料的計數斷言),一定要序列執行。
  // fullyParallel: false 只代表「同一個檔案內」依序跑;Playwright 預設仍會開多個 worker 同時跑不同檔案
  // (CI 的 4 核心機器預設 2 個),manage.spec 建立的暫時分類就會被同時進行的 read-api / articles 讀到。
  workers: 1,
  retries: 0,
  // CI 的整體時限:比 test.yml 裡 e2e step 的 timeout-minutes(15)短,超時時 Playwright 會收尾並產出報告(失敗時會上傳),
  // 而不是被 step 的逾時強制中斷。本機不設限。
  globalTimeout: process.env.CI ? 12 * 60_000 : undefined,
  reporter: [["list"], ["html", { open: "never" }]],
  use: { baseURL: E2E.workerUrl },
  webServer: [
    {
      command: MOCK_SUPABASE_COMMAND,
      url: `${E2E.supabaseUrl}/auth/v1/.well-known/jwks.json`,
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
    },
    {
      command: wranglerDevCommand(),
      url: `${E2E.workerUrl}/api/health`,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  ],
});
