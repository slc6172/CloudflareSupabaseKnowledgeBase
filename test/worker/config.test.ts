import { describe, expect, it } from "vitest";
import { parseConfig } from "../../src/worker/config.ts";

const OWNER = "11111111-1111-4111-8111-111111111111";
const base = {
  SUPABASE_URL: "https://abcdefgh.supabase.co",
  SUPABASE_PUBLISHABLE_KEY: "sb_publishable_abc123",
  OWNER_USER_ID: OWNER,
  TURNSTILE_SITE_KEY: "0x4AAAAAAA-site_key",
  TURNSTILE_SECRET_KEY: "turnstile-secret-0123456789",
  LIMITER_SALT: "limiter-salt-0123456789",
};

describe("parseConfig", () => {
  it("最小設定 → ok,工作階段時效取預設(7 天 / 30 分鐘),網址正規化為 origin", () => {
    const result = parseConfig({ ...base, SUPABASE_URL: "https://abcdefgh.supabase.co/" });

    expect(result).toEqual({
      ok: true,
      config: {
        supabaseUrl: "https://abcdefgh.supabase.co",
        publishableKey: "sb_publishable_abc123",
        ownerUserId: OWNER,
        sessionDefaultDays: 7,
        sessionShortMinutes: 30,
        turnstileSiteKey: "0x4AAAAAAA-site_key",
        turnstileSecretKey: "turnstile-secret-0123456789",
        limiterSalt: "limiter-salt-0123456789",
        loginTurnstileAfterFailures: 3,
        loginFailureWindowMinutes: 15,
        publicCacheTtlSeconds: 45,
        queryMaxChars: 200,
        anonIpEmbedPerMinute: 5,
        anonEmbedDailyCap: 800,
        turnstileAfterIpEmbedsPerMinute: 3,
        turnstilePassMinutes: 10,
        queryVectorCacheTtlSeconds: 60,
        ownerEmbedDailySoftLimit: 2000,
        geminiModel: "gemini-3.5-flash-lite",
        ragMatchCount: 8,
        ragExcerptMaxChars: 1500,
        ragHistoryMaxChars: 20000,
        keepaliveIntervalDays: 3,
        dbQuotaMb: 500,
        storageQuotaMb: 1024,
      },
    });
  });

  it("KEEPALIVE_INTERVAL_DAYS 可由 vars 覆寫(數字或數字字串)", () => {
    for (const [raw, expected] of [["1", 1], [6, 6], [" 2 ", 2]] as const) {
      const r = parseConfig({ ...base, KEEPALIVE_INTERVAL_DAYS: raw });
      expect(r.ok && r.config.keepaliveIntervalDays).toBe(expected);
    }
  });

  it("容量總量預設是免費方案(資料庫 500 MB、Storage 1024 MB),可由 vars 覆寫(數字或數字字串)", () => {
    const r = parseConfig({ ...base, DB_QUOTA_MB: "8192", STORAGE_QUOTA_MB: 102400 });
    expect(r.ok && r.config).toMatchObject({ dbQuotaMb: 8192, storageQuotaMb: 102400 });
  });

  it("AI 問答的變數可由 vars 覆寫(數字或數字字串);模型名稱修剪空白", () => {
    const r = parseConfig({ ...base, GEMINI_MODEL: "  gemini-3.8-flash ", RAG_MATCH_COUNT: "5", RAG_EXCERPT_MAX_CHARS: 800, RAG_HISTORY_MAX_CHARS: "9000" });
    expect(r.ok && r.config).toMatchObject({ geminiModel: "gemini-3.8-flash", ragMatchCount: 5, ragExcerptMaxChars: 800, ragHistoryMaxChars: 9000 });
  });

  it("公開快取秒數可由 vars 覆寫;0 代表停用快取", () => {
    expect(parseConfig({ ...base, PUBLIC_CACHE_TTL_SECONDS: "120" }).ok && (parseConfig({ ...base, PUBLIC_CACHE_TTL_SECONDS: "120" }) as { config: { publicCacheTtlSeconds: number } }).config.publicCacheTtlSeconds).toBe(120);
    expect((parseConfig({ ...base, PUBLIC_CACHE_TTL_SECONDS: 0 }) as { config: { publicCacheTtlSeconds: number } }).config.publicCacheTtlSeconds).toBe(0);
  });

  it("搜尋與嵌入額度的變數可由 vars 覆寫(數字或數字字串);0 秒的查詢向量快取 = 停用", () => {
    const r = parseConfig({
      ...base,
      QUERY_MAX_CHARS: "300", ANON_IP_EMBED_PER_MINUTE: 8, ANON_EMBED_DAILY_CAP: "1500", TURNSTILE_AFTER_IP_EMBEDS_PER_MINUTE: 2,
      TURNSTILE_PASS_MINUTES: 30, QUERY_VECTOR_CACHE_TTL_SECONDS: 0, OWNER_EMBED_DAILY_SOFT_LIMIT: 5000,
    });
    expect(r.ok && r.config).toMatchObject({
      queryMaxChars: 300, anonIpEmbedPerMinute: 8, anonEmbedDailyCap: 1500, turnstileAfterIpEmbedsPerMinute: 2,
      turnstilePassMinutes: 30, queryVectorCacheTtlSeconds: 0, ownerEmbedDailySoftLimit: 5000,
    });
  });

  it("登入防護的門檻與視窗可由 vars 覆寫(數字或數字字串)", () => {
    const r = parseConfig({ ...base, LOGIN_TURNSTILE_AFTER_FAILURES: "5", LOGIN_FAILURE_WINDOW_MINUTES: 30 });

    expect(r.ok && r.config).toMatchObject({ loginTurnstileAfterFailures: 5, loginFailureWindowMinutes: 30 });
  });

  it("時效可由 vars 覆寫(數字或數字字串;wrangler --var 傳進來的是字串)", () => {
    const r = parseConfig({ ...base, SESSION_DEFAULT_DAYS: "14", SESSION_SHORT_MINUTES: 15 });

    expect(r.ok && r.config).toMatchObject({ sessionDefaultDays: 14, sessionShortMinutes: 15 });
  });

  it("本機開發允許 http://127.0.0.1 或 localhost;其他 http 一律拒絕", () => {
    expect(parseConfig({ ...base, SUPABASE_URL: "http://127.0.0.1:54321" }).ok).toBe(true);
    expect(parseConfig({ ...base, SUPABASE_URL: "http://localhost:54321" }).ok).toBe(true);
    expect(parseConfig({ ...base, SUPABASE_URL: "http://abcdefgh.supabase.co" }).ok).toBe(false);
  });

  it.each([
    ["缺 SUPABASE_URL", { SUPABASE_URL: undefined }, "SUPABASE_URL"],
    ["網址夾帶帳密", { SUPABASE_URL: "https://user:pw@abcdefgh.supabase.co" }, "SUPABASE_URL"],
    ["網址不是網址", { SUPABASE_URL: "not a url" }, "SUPABASE_URL"],
    ["缺 publishable key", { SUPABASE_PUBLISHABLE_KEY: "" }, "SUPABASE_PUBLISHABLE_KEY"],
    ["OWNER_USER_ID 不是 UUID", { OWNER_USER_ID: "owner" }, "OWNER_USER_ID"],
    ["缺 OWNER_USER_ID", { OWNER_USER_ID: undefined }, "OWNER_USER_ID"],
    ["缺 Turnstile site key", { TURNSTILE_SITE_KEY: "" }, "TURNSTILE_SITE_KEY"],
    ["Turnstile site key 含不合法字元", { TURNSTILE_SITE_KEY: "key with spaces<script>" }, "TURNSTILE_SITE_KEY"],
    ["缺 Turnstile secret(登入失敗達門檻後就無法驗證,所以不能上線)", { TURNSTILE_SECRET_KEY: undefined }, "TURNSTILE_SECRET_KEY"],
    ["Turnstile secret 太短", { TURNSTILE_SECRET_KEY: "short" }, "TURNSTILE_SECRET_KEY"],
    ["缺 LIMITER_SALT(沒有鹽的 IP 雜湊等於明文)", { LIMITER_SALT: undefined }, "LIMITER_SALT"],
    ["LIMITER_SALT 太短", { LIMITER_SALT: "short" }, "LIMITER_SALT"],
    ["失敗門檻為 0", { LOGIN_TURNSTILE_AFTER_FAILURES: 0 }, "LOGIN_TURNSTILE_AFTER_FAILURES"],
    ["失敗門檻過大", { LOGIN_TURNSTILE_AFTER_FAILURES: 21 }, "LOGIN_TURNSTILE_AFTER_FAILURES"],
    ["失敗視窗不是整數", { LOGIN_FAILURE_WINDOW_MINUTES: "abc" }, "LOGIN_FAILURE_WINDOW_MINUTES"],
    ["失敗視窗超過一天", { LOGIN_FAILURE_WINDOW_MINUTES: 1441 }, "LOGIN_FAILURE_WINDOW_MINUTES"],
    ["查詢長度上限超過 RPC 的硬上限 500", { QUERY_MAX_CHARS: 501 }, "QUERY_MAX_CHARS"],
    ["查詢長度上限太小", { QUERY_MAX_CHARS: 5 }, "QUERY_MAX_CHARS"],
    ["每 IP 每分鐘上限為 0", { ANON_IP_EMBED_PER_MINUTE: 0 }, "ANON_IP_EMBED_PER_MINUTE"],
    ["每 IP 每分鐘上限不是整數", { ANON_IP_EMBED_PER_MINUTE: "abc" }, "ANON_IP_EMBED_PER_MINUTE"],
    ["全站每日上限為 0", { ANON_EMBED_DAILY_CAP: 0 }, "ANON_EMBED_DAILY_CAP"],
    ["通行證時間為 0", { TURNSTILE_PASS_MINUTES: 0 }, "TURNSTILE_PASS_MINUTES"],
    ["通行證時間超過一天", { TURNSTILE_PASS_MINUTES: 1441 }, "TURNSTILE_PASS_MINUTES"],
    ["查詢向量快取秒數超過一小時", { QUERY_VECTOR_CACHE_TTL_SECONDS: 3601 }, "QUERY_VECTOR_CACHE_TTL_SECONDS"],
    ["擁有者每日上限為 0", { OWNER_EMBED_DAILY_SOFT_LIMIT: 0 }, "OWNER_EMBED_DAILY_SOFT_LIMIT"],
    ["模型名稱含路徑字元(會被放進請求網址)", { GEMINI_MODEL: "../models/x" }, "GEMINI_MODEL"],
    ["模型名稱含冒號(可改寫成別的 API 方法)", { GEMINI_MODEL: "gemini-3.5-flash:streamGenerateContent" }, "GEMINI_MODEL"],
    ["模型名稱含空白", { GEMINI_MODEL: "gemini 3" }, "GEMINI_MODEL"],
    ["模型名稱含大寫", { GEMINI_MODEL: "Gemini-3.5" }, "GEMINI_MODEL"],
    ["模型名稱超過 64 字", { GEMINI_MODEL: "g" + "a".repeat(64) }, "GEMINI_MODEL"],
    ["資料庫總量為 0", { DB_QUOTA_MB: 0 }, "DB_QUOTA_MB"],
    ["資料庫總量不是整數", { DB_QUOTA_MB: "500.5" }, "DB_QUOTA_MB"],
    ["資料庫總量不是數字", { DB_QUOTA_MB: "500MB" }, "DB_QUOTA_MB"],
    ["資料庫總量大得離譜", { DB_QUOTA_MB: 10_000_001 }, "DB_QUOTA_MB"],
    ["Storage 總量為負數", { STORAGE_QUOTA_MB: -1 }, "STORAGE_QUOTA_MB"],
    ["Storage 總量不是數字", { STORAGE_QUOTA_MB: "1GB" }, "STORAGE_QUOTA_MB"],
    ["保活間隔為 0", { KEEPALIVE_INTERVAL_DAYS: 0 }, "KEEPALIVE_INTERVAL_DAYS"],
    ["保活間隔 7 天以上(Supabase 免費專案閒置一週會暫停,失去保活意義)", { KEEPALIVE_INTERVAL_DAYS: 7 }, "KEEPALIVE_INTERVAL_DAYS"],
    ["保活間隔不是整數", { KEEPALIVE_INTERVAL_DAYS: "1.5" }, "KEEPALIVE_INTERVAL_DAYS"],
    ["保活間隔不是數字", { KEEPALIVE_INTERVAL_DAYS: "abc" }, "KEEPALIVE_INTERVAL_DAYS"],
    ["節錄篇數為 0", { RAG_MATCH_COUNT: 0 }, "RAG_MATCH_COUNT"],
    ["節錄篇數超過 20", { RAG_MATCH_COUNT: 21 }, "RAG_MATCH_COUNT"],
    ["節錄篇數不是整數", { RAG_MATCH_COUNT: "abc" }, "RAG_MATCH_COUNT"],
    ["每篇節錄字數太小", { RAG_EXCERPT_MAX_CHARS: 199 }, "RAG_EXCERPT_MAX_CHARS"],
    ["每篇節錄字數超過 5000", { RAG_EXCERPT_MAX_CHARS: 5001 }, "RAG_EXCERPT_MAX_CHARS"],
    ["歷史字數上限太小", { RAG_HISTORY_MAX_CHARS: 999 }, "RAG_HISTORY_MAX_CHARS"],
    ["歷史字數上限超過 100000", { RAG_HISTORY_MAX_CHARS: 100001 }, "RAG_HISTORY_MAX_CHARS"],
    ["要求驗證的門檻高於硬上限(驗證永遠不會被觸發)", { TURNSTILE_AFTER_IP_EMBEDS_PER_MINUTE: 6, ANON_IP_EMBED_PER_MINUTE: 5 }, "TURNSTILE_AFTER_IP_EMBEDS_PER_MINUTE"],
    ["快取秒數為負數", { PUBLIC_CACHE_TTL_SECONDS: -1 }, "PUBLIC_CACHE_TTL_SECONDS"],
    ["快取秒數超過一小時", { PUBLIC_CACHE_TTL_SECONDS: 3601 }, "PUBLIC_CACHE_TTL_SECONDS"],
    ["快取秒數不是整數", { PUBLIC_CACHE_TTL_SECONDS: "abc" }, "PUBLIC_CACHE_TTL_SECONDS"],
    ["工作階段天數超出範圍", { SESSION_DEFAULT_DAYS: 365 }, "SESSION_DEFAULT_DAYS"],
    ["短時效分鐘不是整數", { SESSION_SHORT_MINUTES: "abc" }, "SESSION_SHORT_MINUTES"],
  ])("%s → 失敗,並指出是哪個變數", (_name, overrides, variable) => {
    const result = parseConfig({ ...base, ...overrides });

    expect(result.ok).toBe(false);
    expect(!result.ok && result.problems.join("\n")).toContain(variable);
  });

  it("把 secret key 放進公開設定 → 拒絕(sb_secret_ 只能在 Supabase 內部使用),且錯誤訊息不回顯金鑰", () => {
    const leaked = ["sb", "secret", "SHOULD_NEVER_BE_ECHOED_1234567890"].join("_");

    const result = parseConfig({ ...base, SUPABASE_PUBLISHABLE_KEY: leaked });

    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("SHOULD_NEVER_BE_ECHOED");
  });

  it("機密(Turnstile secret、LIMITER_SALT)不合法時,錯誤訊息只提變數名稱,絕不回顯值", () => {
    const result = parseConfig({ ...base, TURNSTILE_SECRET_KEY: "tiny-SECRET-VALUE", LIMITER_SALT: "tiny-SALT-VALUE" });

    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("SECRET-VALUE");
    expect(JSON.stringify(result)).not.toContain("SALT-VALUE");
  });
});
