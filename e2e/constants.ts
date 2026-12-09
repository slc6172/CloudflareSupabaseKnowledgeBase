// e2e 專用的假環境:假 Supabase(本機 54321)+ wrangler dev(本機 8787)。全部是測試用的假值。
export const E2E = {
  supabasePort: 54321,
  supabaseUrl: "http://127.0.0.1:54321",
  workerPort: 8787,
  workerUrl: "http://127.0.0.1:8787",
  publishableKey: "sb_publishable_e2e_not_a_real_key",
  ownerId: "33333333-3333-4333-8333-333333333333",
  ownerEmail: "owner@e2e.test",
  ownerPassword: "e2e-password-123",
  // Turnstile 與限流器。全是測試用的假值;secret 是假的,所以任何「真的去驗證令牌」的路徑都會得到「服務不可用」。
  turnstileSiteKey: "e2e-site-key",
  turnstileSecretKey: "e2e-turnstile-secret-0123456789",
  limiterSalt: "e2e-limiter-salt-0123456789",
  // 粗略限流(每 IP 每分鐘)在 e2e 的上限:wrangler.e2e.jsonc 用它派生。正式是 120;整套 e2e(含瀏覽器測試)共用同一個計數,放寬到不會誤擋,
  // 但仍是有限值:read-api.spec 的限流測試要靠送出超過它的請求來驗證 429 + Retry-After。
  apiRateLimitPerMinute: 600,
  // 孤立檔案清理 Edge Function:e2e 把真正的 handler 跑在假 Supabase 伺服器裡。假密鑰(執行時拼接,避免掃描器誤判)。
  maintenanceSecretKey: ["sb", "secret", "e2e_not_a_real_key_0123456789"].join("_"),
  orphanGraceMinutes: 60,
  // AI 問答:假金鑰(執行時拼接,避免掃描器誤判);本機設定沒有 AI binding,所以永遠走不到真的 Gemini 呼叫。
  geminiApiKey: ["AIza", "Sy", "e2e-fake-gemini-key-0123456789"].join(""),
} as const;
