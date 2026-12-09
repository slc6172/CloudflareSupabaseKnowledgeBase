import type { TurnstileVerifier } from "./auth/turnstile.ts";
import type { AppConfig } from "./config.ts";
import type { EmbedQuota } from "./limiter/embed-quota.ts";
import type { GeminiClient } from "./ai/gemini.ts";
import type { UsageStore } from "./limiter/usage.ts";
import type { EmbeddingProvider } from "./embedding/workers-ai.ts";
import type { LoginThrottle } from "./limiter/login-throttle.ts";
import type { JwtVerifier } from "./supabase/jwt.ts";
import type { SupabaseClient } from "./supabase/client.ts";
import type { DataClient } from "./supabase/data.ts";
import type { MaintenanceClient } from "./supabase/maintenance.ts";
import type { StorageClient } from "./supabase/storage.ts";

// Workers 的 Cache API(caches.default)的最小介面;測試可以注入假實作。
export interface EdgeCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

// 一次請求會用到的外部依賴。全部由外部注入:測試給假實作,正式環境由 index.ts 以 env 組出來。
export interface Services {
  config: AppConfig;
  supabase: SupabaseClient;
  verifier: JwtVerifier;
  /** 毫秒 */
  now: () => number;
  turnstile: TurnstileVerifier;
  throttle: LoginThrottle;
  /** 來源 IP → 加鹽雜湊的鍵(IP 本身絕不進入儲存或日誌) */
  ipHash: (ip: string | null | undefined) => Promise<string>;
  /** 對 Supabase Data API(PostgREST)的唯一出口(讀資料) */
  data: DataClient;
  /** 對 Supabase Storage(附件 bucket)的唯一出口:簽發上傳、探測、串流、刪除 */
  storage: StorageClient;
  /** 對 Edge Function kb-maintenance(孤立檔案清理)的唯一出口;Worker 不持有 sb_secret_ */
  maintenance: MaintenanceClient;
  /** 匿名 GET 的邊緣快取;null = 沒有可用的快取(不快取) */
  cache: EdgeCache | null;
  /** 粗略的每 IP 限流(Workers Rate Limiting binding):true = 放行。丟例外由呼叫端處理 */
  rateLimit: (key: string) => Promise<boolean>;
  /** 文字 → 向量(Workers AI);null = 沒有 AI binding(發布文章會回 502 embedding_unavailable,草稿照常能存) */
  embedder: EmbeddingProvider | null;
  /** 查詢嵌入的額度(Limiter 後端);丟例外 = Limiter 不可用 */
  embedQuota: EmbedQuota;
  /** Gemini(AI 問答的生成);null = 沒有設定 GEMINI_API_KEY(只有 AI 問答回 503,其他功能照常) */
  gemini: GeminiClient | null;
  /** 用量與健康頁的計數(Limiter DO);null = 沒有 LIMITER binding(不計數,頁面顯示降級) */
  usage: UsageStore | null;
}
// fail closed:設定不合法 → 需要服務的功能回 503,health 等不需要的路由照常運作。
export type ServicesResult = { ok: true; services: Services } | { ok: false };
