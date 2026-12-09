// 用法:node scripts/smoke-cli.ts https://<你的>.workers.dev
// 由 deploy.yml 在部署後呼叫;失敗時以非零狀態碼結束,讓部署流程失敗。
import { resolve } from "node:path";
import { runSmokeWithRetry } from "../src/smoke/retry.ts";
import { runSmoke } from "../src/smoke/smoke.ts";
import { fetchWithTimeout } from "./lib/fetch-timeout.ts";
import { resolveSupabaseOrigin } from "./lib/supabase-origin.ts";

const baseUrl = process.argv[2];
if (!baseUrl) {
  console.error("缺少網址參數");
  process.exit(2);
}

// 預期的 CSP 要和線上一致:connect-src 的 Supabase origin 來源與建置、Worker 相同(環境變數 > wrangler.jsonc 的 vars)
const { origin, problem } = resolveSupabaseOrigin({ wranglerPath: resolve(import.meta.dirname, "../wrangler.jsonc"), env: process.env });
if (problem) console.error(`警告:${problem}`);

// 剛部署完時線上可能新舊版本短暫並存:失敗後等一下重試(預設最多 3 次、間隔 20 秒);一直失敗仍然失敗。
// 可用環境變數調整:SMOKE_ATTEMPTS(1–10)、SMOKE_RETRY_DELAY_MS(0–120000)、SMOKE_REQUEST_TIMEOUT_MS(100–120000,每個請求的逾時,預設 15 秒)。
// 不合法就停下,不默默用預設值。
const intEnv = (name: string, fallback: number, min: number, max: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(value) || value < min || value > max) {
    console.error(`${name} 必須是 ${min} 到 ${max} 的整數`);
    process.exit(2);
  }
  return value;
};
const attempts = intEnv("SMOKE_ATTEMPTS", 3, 1, 10);
const delayMs = intEnv("SMOKE_RETRY_DELAY_MS", 20_000, 0, 120_000);
const requestTimeoutMs = intEnv("SMOKE_REQUEST_TIMEOUT_MS", 15_000, 100, 120_000);

const result = await runSmokeWithRetry({
  run: () => runSmoke({ baseUrl, fetch: fetchWithTimeout(requestTimeoutMs), supabaseOrigin: origin }),
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
  attempts,
  delayMs,
  log: (line) => console.error(line),
});
if (result.ok) {
  console.log(result.attempts > 1 ? `煙霧測試通過(第 ${result.attempts} 次;前面失敗的原因見上方,可能是剛部署完時新舊版本並存)` : "煙霧測試通過");
} else {
  for (const failure of result.failures) console.error(`✗ ${failure}`);
  process.exit(1);
}
