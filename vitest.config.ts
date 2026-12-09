import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { deriveLocalWranglerConfig } from "./scripts/lib/local-wrangler-config.ts";

// worker 專案用派生設定檔(去掉需要 Cloudflare 帳號的 ai binding);原因見 scripts/lib/local-wrangler-config.ts
deriveLocalWranglerConfig("./wrangler.jsonc", "./wrangler.local.jsonc", { enforceRoot: true });

// 三個專案:worker(在 workerd 內跑)、node(建置產物 / 工作流程 / 腳本的靜態檢查)、
// sql(SQL 整合測試,需要 TEST_DATABASE_URL)。
export default defineConfig({
  test: {
    projects: [
      {
        plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.local.jsonc" } })],
        test: { name: "worker", include: ["test/worker/**/*.test.ts"] },
      },
      {
        test: {
          name: "node",
          include: ["test/node/**/*.test.ts"],
          environment: "node",
          testTimeout: 60_000,
        },
      },
      {
        test: {
          name: "sql",
          include: ["test/sql/**/*.test.ts"],
          environment: "node",
          testTimeout: 60_000,
          hookTimeout: 60_000,
          // 角色(anon 等)與其設定是整個資料庫叢集共用的,序列執行避免互相干擾
          fileParallelism: false,
        },
      },
    ],
  },
});
