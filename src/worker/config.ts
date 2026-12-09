// 執行期設定(來自 wrangler.jsonc 的 vars,全部是公開值)。fail closed:任何一項不合法,
// 需要它的功能就不啟用(回 503),而不是帶著不合法的設定繼續跑。
export interface AppConfig {
  supabaseUrl: string;
  publishableKey: string;
  ownerUserId: string;
  sessionDefaultDays: number;
  sessionShortMinutes: number;
  /** Turnstile 小工具的 site key(公開值) */
  turnstileSiteKey: string;
  /** 機密:wrangler secret put TURNSTILE_SECRET_KEY */
  turnstileSecretKey: string;
  /** 機密:wrangler secret put LIMITER_SALT(IP 雜湊的鹽) */
  limiterSalt: string;
  /** 同一個 IP 在視窗內失敗幾次後,登入要求 Turnstile */
  loginTurnstileAfterFailures: number;
  loginFailureWindowMinutes: number;
  /** 匿名 GET 的邊緣快取秒數;0 = 停用 */
  publicCacheTtlSeconds: number;
  /** 搜尋查詢長度上限(RPC 另有 500 字的硬上限);超過 → 400 */
  queryMaxChars: number;
  /** 每個 IP 每分鐘最多幾次「需要呼叫 Workers AI」的查詢(硬上限,通行證也不放寬) */
  anonIpEmbedPerMinute: number;
  /** 匿名全站每日(UTC)查詢嵌入上限 */
  anonEmbedDailyCap: number;
  /** 同一個 IP 每分鐘超過幾次嵌入,就要求 Turnstile(軟門檻;必須 ≤ anonIpEmbedPerMinute) */
  turnstileAfterIpEmbedsPerMinute: number;
  /** Turnstile 通過後,軟門檻放寬多久 */
  turnstilePassMinutes: number;
  /** 查詢向量快取秒數;0 = 停用 */
  queryVectorCacheTtlSeconds: number;
  /** 擁有者每日(UTC)寫入嵌入上限(段數);用完後發布被擋、草稿照常能存 */
  ownerEmbedDailySoftLimit: number;
  /** AI 問答的生成模型(Gemini 模型代碼;會放進請求網址,所以只接受小寫英數、點、連字號) */
  geminiModel: string;
  /** AI 問答最多取幾篇文章的節錄 */
  ragMatchCount: number;
  /** 每篇節錄的字數上限(以字元計,不切斷代理對) */
  ragExcerptMaxChars: number;
  /** 多輪歷史的總字數上限(問 + 答) */
  ragHistoryMaxChars: number;
  /** 保活:距離上次成功超過幾天就讀一次 Supabase(1–6;Supabase 免費專案閒置一週會暫停) */
  keepaliveIntervalDays: number;
  /** 容量總量:資料庫方案上限,單位 MB(1 MB = 1024 × 1024 位元組);預設是免費方案的 500。升級方案時改 wrangler.jsonc 的 vars */
  dbQuotaMb: number;
  /** 容量總量:Storage 方案上限,單位 MB;預設是免費方案的 1 GB(以 1024 MB 計) */
  storageQuotaMb: number;
}
export type ConfigResult = { ok: true; config: AppConfig } | { ok: false; problems: string[] };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// 拼接以免本檔被密鑰掃描器當成洩漏
const SECRET_KEY_PREFIX = ["sb", "secret", ""].join("_");

function intInRange(raw: unknown, fallback: number, min: number, max: number): number | null {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw) : NaN;
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

export function parseConfig(env: Record<string, unknown>): ConfigResult {
  const problems: string[] = [];

  let supabaseUrl = "";
  try {
    const url = new URL(String(env.SUPABASE_URL ?? ""));
    const local = url.hostname === "127.0.0.1" || url.hostname === "localhost";
    if (url.username || url.password) problems.push("SUPABASE_URL 不可夾帶帳密");
    else if (url.protocol !== "https:" && !(local && url.protocol === "http:")) problems.push("SUPABASE_URL 必須是 https(僅本機開發允許 http)");
    else supabaseUrl = url.origin;
  } catch {
    problems.push("SUPABASE_URL 未設定或不是合法網址");
  }

  const publishableKey = typeof env.SUPABASE_PUBLISHABLE_KEY === "string" ? env.SUPABASE_PUBLISHABLE_KEY.trim() : "";
  if (publishableKey === "") problems.push("SUPABASE_PUBLISHABLE_KEY 未設定");
  else if (publishableKey.startsWith(SECRET_KEY_PREFIX)) {
    problems.push("SUPABASE_PUBLISHABLE_KEY 看起來是 secret key;secret key 不得放進公開設定");
  }

  const ownerUserId = typeof env.OWNER_USER_ID === "string" ? env.OWNER_USER_ID.trim() : "";
  if (!UUID_RE.test(ownerUserId)) problems.push("OWNER_USER_ID 未設定或不是 UUID");

  const sessionDefaultDays = intInRange(env.SESSION_DEFAULT_DAYS, 7, 1, 30);
  if (sessionDefaultDays === null) problems.push("SESSION_DEFAULT_DAYS 必須是 1 到 30 的整數");
  const sessionShortMinutes = intInRange(env.SESSION_SHORT_MINUTES, 30, 5, 240);
  if (sessionShortMinutes === null) problems.push("SESSION_SHORT_MINUTES 必須是 5 到 240 的整數");

  const turnstileSiteKey = typeof env.TURNSTILE_SITE_KEY === "string" ? env.TURNSTILE_SITE_KEY.trim() : "";
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(turnstileSiteKey)) problems.push("TURNSTILE_SITE_KEY 未設定或含不合法字元");

  // 機密只檢查長度,錯誤訊息絕不回顯值。缺 Turnstile secret 時,登入失敗達門檻後就無法驗證,所以不能上線。
  const turnstileSecretKey = typeof env.TURNSTILE_SECRET_KEY === "string" ? env.TURNSTILE_SECRET_KEY.trim() : "";
  if (turnstileSecretKey.length < 16) problems.push("TURNSTILE_SECRET_KEY 未設定或太短(wrangler secret put TURNSTILE_SECRET_KEY)");
  const limiterSalt = typeof env.LIMITER_SALT === "string" ? env.LIMITER_SALT.trim() : "";
  if (limiterSalt.length < 16) problems.push("LIMITER_SALT 未設定或太短,至少 16 字元(wrangler secret put LIMITER_SALT)");

  const loginTurnstileAfterFailures = intInRange(env.LOGIN_TURNSTILE_AFTER_FAILURES, 3, 1, 20);
  if (loginTurnstileAfterFailures === null) problems.push("LOGIN_TURNSTILE_AFTER_FAILURES 必須是 1 到 20 的整數");
  const loginFailureWindowMinutes = intInRange(env.LOGIN_FAILURE_WINDOW_MINUTES, 15, 1, 1440);
  if (loginFailureWindowMinutes === null) problems.push("LOGIN_FAILURE_WINDOW_MINUTES 必須是 1 到 1440 的整數");

  const publicCacheTtlSeconds = intInRange(env.PUBLIC_CACHE_TTL_SECONDS, 45, 0, 3600);
  if (publicCacheTtlSeconds === null) problems.push("PUBLIC_CACHE_TTL_SECONDS 必須是 0 到 3600 的整數(0 = 停用快取)");

  const queryMaxChars = intInRange(env.QUERY_MAX_CHARS, 200, 10, 500);
  if (queryMaxChars === null) problems.push("QUERY_MAX_CHARS 必須是 10 到 500 的整數(資料庫另有 500 字的硬上限)");
  const anonIpEmbedPerMinute = intInRange(env.ANON_IP_EMBED_PER_MINUTE, 5, 1, 1000);
  if (anonIpEmbedPerMinute === null) problems.push("ANON_IP_EMBED_PER_MINUTE 必須是 1 到 1000 的整數");
  const anonEmbedDailyCap = intInRange(env.ANON_EMBED_DAILY_CAP, 800, 1, 1_000_000);
  if (anonEmbedDailyCap === null) problems.push("ANON_EMBED_DAILY_CAP 必須是 1 到 1,000,000 的整數");
  const turnstileAfterIpEmbedsPerMinute = intInRange(env.TURNSTILE_AFTER_IP_EMBEDS_PER_MINUTE, 3, 1, 1000);
  if (turnstileAfterIpEmbedsPerMinute === null) problems.push("TURNSTILE_AFTER_IP_EMBEDS_PER_MINUTE 必須是 1 到 1000 的整數");
  if (anonIpEmbedPerMinute !== null && turnstileAfterIpEmbedsPerMinute !== null && turnstileAfterIpEmbedsPerMinute > anonIpEmbedPerMinute) {
    problems.push("TURNSTILE_AFTER_IP_EMBEDS_PER_MINUTE 不能大於 ANON_IP_EMBED_PER_MINUTE(否則永遠不會要求驗證)");
  }
  const turnstilePassMinutes = intInRange(env.TURNSTILE_PASS_MINUTES, 10, 1, 1440);
  if (turnstilePassMinutes === null) problems.push("TURNSTILE_PASS_MINUTES 必須是 1 到 1440 的整數");
  const queryVectorCacheTtlSeconds = intInRange(env.QUERY_VECTOR_CACHE_TTL_SECONDS, 60, 0, 3600);
  if (queryVectorCacheTtlSeconds === null) problems.push("QUERY_VECTOR_CACHE_TTL_SECONDS 必須是 0 到 3600 的整數(0 = 停用快取)");
  const ownerEmbedDailySoftLimit = intInRange(env.OWNER_EMBED_DAILY_SOFT_LIMIT, 2000, 1, 1_000_000);
  if (ownerEmbedDailySoftLimit === null) problems.push("OWNER_EMBED_DAILY_SOFT_LIMIT 必須是 1 到 1,000,000 的整數");

  // 查證(2026-11-19):gemini-3.8-flash / 3.6-flash / 3.5-flash-lite 為目前的模型;預設選免費層每日額度較大的 flash-lite(額度數字官方文件未取得,見 HITL)
  const rawModel = typeof env.GEMINI_MODEL === "string" ? env.GEMINI_MODEL.trim() : "";
  const geminiModel = rawModel === "" ? "gemini-3.5-flash-lite" : rawModel;
  if (!/^[a-z0-9][a-z0-9.-]{0,63}$/.test(geminiModel)) problems.push("GEMINI_MODEL 只能是小寫英數、點與連字號(最多 64 字)");
  const ragMatchCount = intInRange(env.RAG_MATCH_COUNT, 8, 1, 20);
  if (ragMatchCount === null) problems.push("RAG_MATCH_COUNT 必須是 1 到 20 的整數");
  const ragExcerptMaxChars = intInRange(env.RAG_EXCERPT_MAX_CHARS, 1500, 200, 5000);
  if (ragExcerptMaxChars === null) problems.push("RAG_EXCERPT_MAX_CHARS 必須是 200 到 5000 的整數");
  const ragHistoryMaxChars = intInRange(env.RAG_HISTORY_MAX_CHARS, 20000, 1000, 100_000);
  if (ragHistoryMaxChars === null) problems.push("RAG_HISTORY_MAX_CHARS 必須是 1000 到 100000 的整數");
  const keepaliveIntervalDays = intInRange(env.KEEPALIVE_INTERVAL_DAYS, 3, 1, 6);
  if (keepaliveIntervalDays === null) problems.push("KEEPALIVE_INTERVAL_DAYS 必須是 1 到 6 的整數");
  const dbQuotaMb = intInRange(env.DB_QUOTA_MB, 500, 1, 10_000_000);
  if (dbQuotaMb === null) problems.push("DB_QUOTA_MB 必須是 1 到 10000000 的整數(MB)");
  const storageQuotaMb = intInRange(env.STORAGE_QUOTA_MB, 1024, 1, 10_000_000);
  if (storageQuotaMb === null) problems.push("STORAGE_QUOTA_MB 必須是 1 到 10000000 的整數(MB)");

  if (
    problems.length > 0 ||
    ragMatchCount === null ||
    ragExcerptMaxChars === null ||
    ragHistoryMaxChars === null ||
    keepaliveIntervalDays === null ||
    dbQuotaMb === null ||
    storageQuotaMb === null ||
    queryMaxChars === null ||
    anonIpEmbedPerMinute === null ||
    anonEmbedDailyCap === null ||
    turnstileAfterIpEmbedsPerMinute === null ||
    turnstilePassMinutes === null ||
    queryVectorCacheTtlSeconds === null ||
    ownerEmbedDailySoftLimit === null ||
    sessionDefaultDays === null ||
    sessionShortMinutes === null ||
    loginTurnstileAfterFailures === null ||
    loginFailureWindowMinutes === null ||
    publicCacheTtlSeconds === null
  ) {
    return { ok: false, problems };
  }
  return {
    ok: true,
    config: {
      supabaseUrl,
      publishableKey,
      ownerUserId,
      sessionDefaultDays,
      sessionShortMinutes,
      turnstileSiteKey,
      turnstileSecretKey,
      limiterSalt,
      loginTurnstileAfterFailures,
      loginFailureWindowMinutes,
      publicCacheTtlSeconds,
      queryMaxChars,
      anonIpEmbedPerMinute,
      anonEmbedDailyCap,
      turnstileAfterIpEmbedsPerMinute,
      turnstilePassMinutes,
      queryVectorCacheTtlSeconds,
      ownerEmbedDailySoftLimit,
      geminiModel,
      ragMatchCount,
      ragExcerptMaxChars,
      ragHistoryMaxChars,
      keepaliveIntervalDays,
      dbQuotaMb,
      storageQuotaMb,
    },
  };
}
