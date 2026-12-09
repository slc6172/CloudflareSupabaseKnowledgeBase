// e2e 與 Lighthouse 共用的「假環境」啟動指令。Supabase 由本機的假伺服器取代,公開設定以 --var 注入;全部是測試用的假值。
import { E2E } from "./constants.ts";

export const MOCK_SUPABASE_COMMAND = "node e2e/mock-supabase-server.ts";

export function wranglerDevCommand(): string {
  return [
    `npx wrangler dev --config wrangler.e2e.jsonc --port ${E2E.workerPort} --ip 127.0.0.1 --test-scheduled`,
    `--var SUPABASE_URL:${E2E.supabaseUrl}`,
    `--var SUPABASE_PUBLISHABLE_KEY:${E2E.publishableKey}`,
    `--var OWNER_USER_ID:${E2E.ownerId}`,
    `--var TURNSTILE_SITE_KEY:${E2E.turnstileSiteKey}`,
    `--var TURNSTILE_SECRET_KEY:${E2E.turnstileSecretKey}`,
    `--var LIMITER_SALT:${E2E.limiterSalt}`,
    `--var GEMINI_API_KEY:${E2E.geminiApiKey}`,
  ].join(" ");
}
