import { parseConfig } from "../../src/worker/config.ts";

// 部署前檢查 wrangler.jsonc 的 vars。
// 直接用 Worker 啟動時用的 parseConfig:這裡通過,Worker 就不會因為設定不合法而全面 503(config_invalid);
// 這裡不通過,線上一定會壞。機密(TURNSTILE_SECRET_KEY、LIMITER_SALT)不在 wrangler.jsonc,以佔位值補上,只檢查公開值。
// 回傳的訊息只含變數名稱與原因,不含設定值(parseConfig 的訊息本來就不回顯值)。
const PLACEHOLDER_SECRET = "x".repeat(64);

export function checkPublicVars(vars: unknown): string[] {
  const base = typeof vars === "object" && vars !== null && !Array.isArray(vars) ? (vars as Record<string, unknown>) : {};
  const result = parseConfig({ ...base, TURNSTILE_SECRET_KEY: PLACEHOLDER_SECRET, LIMITER_SALT: PLACEHOLDER_SECRET });
  return result.ok ? [] : result.problems;
}
