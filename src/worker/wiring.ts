import { createGeminiClient, GEMINI_TIMEOUT_MS } from "./ai/gemini.ts";
import { createLimiterUsage, type UsageStore } from "./limiter/usage.ts";
import { createIpHasher } from "./auth/ip.ts";
import { createTurnstileVerifier } from "./auth/turnstile.ts";
import { parseConfig, type AppConfig } from "./config.ts";
import { createLimiterLoginThrottle, type LoginThrottle } from "./limiter/login-throttle.ts";
import { createLimiterEmbedQuota, type EmbedQuota } from "./limiter/embed-quota.ts";
import { createWorkersAiEmbedder, type AiBinding } from "./embedding/workers-ai.ts";
import type { Limiter } from "./limiter/limiter.ts";
import type { EdgeCache, ServicesResult } from "./services.ts";
import { createSupabaseClient } from "./supabase/client.ts";
import { createDataClient } from "./supabase/data.ts";
import { createMaintenanceClient } from "./supabase/maintenance.ts";
import { createStorageClient } from "./supabase/storage.ts";
import { createJwtVerifier } from "./supabase/jwt.ts";

type Vars = Record<string, unknown>;

// 預設以 Durable Object(binding LIMITER)實作失敗計數;沒有這個 binding → null(視為設定不完整)。
const defaultCreateThrottle = (vars: Vars, config: AppConfig): LoginThrottle | null =>
  vars.LIMITER
    ? createLimiterLoginThrottle({
        namespace: vars.LIMITER as DurableObjectNamespace<Limiter>,
        windowSeconds: config.loginFailureWindowMinutes * 60,
      })
    : null;

// 粗略限流用 Workers Rate Limiting binding(API_RATE_LIMITER),不用 Durable Object:
// 免費方案 DO 每天只有 100,000 個請求(含 RPC 與 alarm),正常瀏覽就會燒光;binding 不觸發 DO。
// 它的計數是近似的(2026-11-02 官方文件:限制只在「同一個 Cloudflare 機房內」有效、寬鬆且最終一致,period 只能 10 或 60),
// 所以實際上限是「每機房每 IP」;官方也不建議以 IP 當 key,但這裡只是粗略防濫用,足夠。免費方案能否使用:文件未說明(HITL)。上限在 wrangler.jsonc 的 ratelimits 設定。
const defaultCreateEmbedQuota = (vars: Vars, config: AppConfig, now: () => number): EmbedQuota | null =>
  vars.LIMITER ? createLimiterEmbedQuota({ namespace: vars.LIMITER as DurableObjectNamespace<Limiter>, now, ipWindowSeconds: 60, passSeconds: config.turnstilePassMinutes * 60 }) : null;

const defaultCreateRateLimit = (vars: Vars): ((key: string) => Promise<boolean>) | null => {
  const binding = vars.API_RATE_LIMITER as { limit(options: { key: string }): Promise<{ success: boolean }> } | undefined;
  return binding ? async (key) => (await binding.limit({ key })).success : null;
};

// 由 env(wrangler.jsonc 的 vars、secrets、binding)組出一次請求會用到的服務。
// - 相同設定重複取用回傳同一組服務,JWT 驗證器的 JWKS 快取才能跨請求保留。
// - 設定不合法 → ok: false(需要服務的路由回 503),並且只記一次 config_invalid;
//   日誌只列「有問題的變數名稱」,絕不含變數值。
export function createServicesFactory(deps: {
  fetch: typeof fetch;
  now: () => number;
  /** 測試可注入記憶體實作 */
  createThrottle?: (vars: Vars, config: AppConfig) => LoginThrottle | null;
  /** 測試可注入假的限流 */
  createRateLimit?: (vars: Vars) => ((key: string) => Promise<boolean>) | null;
  /** 測試可注入假的額度計數 */
  createEmbedQuota?: (vars: Vars, config: AppConfig) => EmbedQuota | null;
  /** 測試可注入假的快取;沒注入時使用 caches.default */
  cache?: EdgeCache | null;
}) {
  const createThrottle = deps.createThrottle ?? defaultCreateThrottle;
  const createRateLimit = deps.createRateLimit ?? defaultCreateRateLimit;
  const createEmbedQuota = deps.createEmbedQuota ?? ((vars: Vars, config: AppConfig) => defaultCreateEmbedQuota(vars, config, deps.now));
  let cacheKey: string | null = null;
  let cached: ServicesResult = { ok: false };

  return function getServices(env: unknown): ServicesResult {
    const vars = (env ?? {}) as Vars;
    const key = JSON.stringify([
      vars.SUPABASE_URL,
      vars.SUPABASE_PUBLISHABLE_KEY,
      vars.OWNER_USER_ID,
      vars.SESSION_DEFAULT_DAYS,
      vars.SESSION_SHORT_MINUTES,
      vars.TURNSTILE_SITE_KEY,
      vars.TURNSTILE_SECRET_KEY,
      vars.LIMITER_SALT,
      vars.LOGIN_TURNSTILE_AFTER_FAILURES,
      vars.LOGIN_FAILURE_WINDOW_MINUTES,
      vars.PUBLIC_CACHE_TTL_SECONDS,
      vars.QUERY_MAX_CHARS,
      vars.ANON_IP_EMBED_PER_MINUTE,
      vars.ANON_EMBED_DAILY_CAP,
      vars.TURNSTILE_AFTER_IP_EMBEDS_PER_MINUTE,
      vars.TURNSTILE_PASS_MINUTES,
      vars.QUERY_VECTOR_CACHE_TTL_SECONDS,
      vars.OWNER_EMBED_DAILY_SOFT_LIMIT,
      vars.GEMINI_API_KEY,
      vars.GEMINI_MODEL,
      vars.RAG_MATCH_COUNT,
      vars.RAG_EXCERPT_MAX_CHARS,
      vars.RAG_HISTORY_MAX_CHARS,
      Boolean(vars.LIMITER),
      Boolean(vars.API_RATE_LIMITER),
      Boolean(vars.AI),
    ]);
    if (key === cacheKey) return cached;

    const parsed = parseConfig(vars);
    const throttle = parsed.ok ? createThrottle(vars, parsed.config) : null;
    const embedQuota = parsed.ok ? createEmbedQuota(vars, parsed.config) : null;
    const rateLimit = parsed.ok ? createRateLimit(vars) : null;
    if (!parsed.ok || throttle === null || embedQuota === null || rateLimit === null) {
      const problems = parsed.ok
        ? [
            ...(throttle === null ? ["LIMITER Durable Object 綁定不存在(檢查 wrangler.jsonc 的 durable_objects 與 migrations)"] : []),
            ...(rateLimit === null ? ["API_RATE_LIMITER 綁定不存在(檢查 wrangler.jsonc 的 ratelimits)"] : []),
          ]
        : parsed.problems;
      console.error(JSON.stringify({ level: "error", event: "config_invalid", problems }));
      cached = { ok: false };
    } else {
      const { config } = parsed;
      const geminiKey = typeof vars.GEMINI_API_KEY === "string" ? vars.GEMINI_API_KEY.trim() : "";
      cached = {
        ok: true,
        services: {
          config,
          now: deps.now,
          throttle,
          embedQuota,
          rateLimit,
          // Workers AI binding(AI)。沒有 → null:不算設定錯誤(草稿與其他功能照常運作),發布時才回 embedding_unavailable。
          // GEMINI_API_KEY(機密)。沒有或太短 → null:不算設定錯誤,只有 AI 問答回 503。
          // 用量計數(用量與健康頁):Limiter DO;沒有 LIMITER(測試改注入假實作)→ null,頁面顯示降級
          usage: vars.LIMITER ? createLimiterUsage({ namespace: vars.LIMITER as DurableObjectNamespace<Limiter>, now: deps.now }) : null,
          gemini: geminiKey.length >= 16 ? createGeminiClient({ apiKey: geminiKey, model: config.geminiModel, fetch: deps.fetch, timeoutMs: GEMINI_TIMEOUT_MS }) : null,
          embedder: vars.AI ? createWorkersAiEmbedder({ ai: vars.AI as AiBinding }) : null,
          cache: deps.cache !== undefined ? deps.cache : typeof caches !== "undefined" ? (caches as unknown as { default: EdgeCache }).default : null,
          data: createDataClient({ url: config.supabaseUrl, publishableKey: config.publishableKey, fetch: deps.fetch }),
          storage: createStorageClient({ url: config.supabaseUrl, publishableKey: config.publishableKey, fetch: deps.fetch }),
          maintenance: createMaintenanceClient({ url: config.supabaseUrl, publishableKey: config.publishableKey, fetch: deps.fetch }),
          ipHash: createIpHasher(config.limiterSalt),
          turnstile: createTurnstileVerifier({ secret: config.turnstileSecretKey, fetch: deps.fetch }),
          supabase: createSupabaseClient({ url: config.supabaseUrl, publishableKey: config.publishableKey, fetch: deps.fetch }),
          verifier: createJwtVerifier({
            jwksUrl: `${config.supabaseUrl}/auth/v1/.well-known/jwks.json`,
            issuer: `${config.supabaseUrl}/auth/v1`,
            audience: "authenticated",
            fetch: deps.fetch,
            now: deps.now,
          }),
        },
      };
    }
    cacheKey = key;
    return cached;
  };
}
