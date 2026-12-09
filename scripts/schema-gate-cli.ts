// 用法(由 deploy.yml 呼叫):SUPABASE_URL=... SUPABASE_PUBLISHABLE_KEY=... node scripts/schema-gate-cli.ts
// 兩個都是公開值(放 GitHub repo Variables,不是 Secrets)。資料庫版本低於此標籤需要的版本 → 以非零狀態結束,擋下部署。
import { resolve } from "node:path";
import { checkSchemaVersion } from "../src/smoke/schema-gate.ts";
import { fetchWithTimeout } from "./lib/fetch-timeout.ts";
import { listMigrations, requiredSchemaVersion } from "./lib/migrations.ts";

// 每個請求的逾時(毫秒,100–120000,預設 15 秒):Supabase 暫停或網路黑洞時,閘門要失敗,不是等 Node 預設的 5 分鐘。
// 環境變數不合法就停下(結束碼 2),不默默用預設值。
const rawTimeout = process.env.SCHEMA_GATE_REQUEST_TIMEOUT_MS;
const requestTimeoutMs = rawTimeout === undefined || rawTimeout === "" ? 15_000 : Number(rawTimeout);
if (!/^\d*$/.test(rawTimeout ?? "") || !Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 100 || requestTimeoutMs > 120_000) {
  console.error("SCHEMA_GATE_REQUEST_TIMEOUT_MS 必須是 100 到 120000 的整數");
  process.exit(2);
}

const required = requiredSchemaVersion(listMigrations(resolve(process.cwd(), "supabase/migrations")));
const result = await checkSchemaVersion({
  supabaseUrl: process.env.SUPABASE_URL ?? "",
  publishableKey: process.env.SUPABASE_PUBLISHABLE_KEY ?? "",
  required,
  fetch: fetchWithTimeout(requestTimeoutMs),
});

if (result.ok) {
  console.log(`✓ ${result.message}`);
} else {
  console.error(`✗ ${result.message}`);
  process.exit(1);
}
