import { noteUsage } from "./usage-notes.ts";
// 結構化請求日誌:一個請求一行 JSON。欄位固定(白名單),
// 不含查詢字串、原始路徑、憑證、Cookie、User-Agent、IP;之後要加欄位必須先改測試。
export interface RequestLog {
  ts: string;
  requestId: string;
  route: string;
  method: string;
  status: number;
  latencyMs: number;
  authenticated: boolean;
  cache: "hit" | "miss" | "bypass";
  /** none = 沒有檢查(沒有服務 / 沒比對到路由);ok / limited = 檢查結果;unavailable = binding 故障(放行) */
  rateLimit: "none" | "ok" | "limited" | "unavailable";
}

export function logRequest(entry: RequestLog): void {
  console.log(JSON.stringify(entry));
}

// 未預期例外:只記錯誤「類別」(例如 TypeError),不記 message / stack ——
// 它們可能夾帶連線字串、金鑰或使用者輸入。排查靠 requestId + route + 類別。
export function logUnhandledError(entry: { requestId: string; route: string; error: unknown }): void {
  const errorName = entry.error instanceof Error ? entry.error.name : "NonError";
  console.error(
    JSON.stringify({
      level: "error",
      event: "unhandled_error",
      requestId: entry.requestId,
      route: entry.route,
      errorName,
    }),
  );
}

// 安全事件:欄位固定(event、requestId、route,以及可選的 reason),reason 只能是固定字串,
// 絕不放令牌、帳號、IP、請求內容。排查靠 requestId + route + 事件類別。
// 安全事件的單一來源(型別與用量頁的計數都由它推導)
export const SECURITY_EVENTS = ["csrf_rejected", "jwt_invalid", "login_failed", "login_locked", "auth_upstream_error", "rate_limited", "quota_exhausted", "challenge_required", "turnstile_failed", "upload_rejected"] as const;
export type SecurityEvent = (typeof SECURITY_EVENTS)[number];

export function logSecurityEvent(entry: { event: SecurityEvent; requestId: string; route: string; reason?: string }): void {
  noteUsage(entry.requestId, entry.event); // 用量頁的計數(沒有開始收集的請求會被忽略)
  console.warn(
    JSON.stringify({
      level: "warn",
      event: entry.event,
      requestId: entry.requestId,
      route: entry.route,
      ...(entry.reason === undefined ? {} : { reason: entry.reason }),
    }),
  );
}

// 資料來源(Supabase Data API)失敗:欄位固定,reason 只是類別。絕不記令牌、查詢參數或上游回應內容。
export function logDataError(entry: { requestId: string; route: string; reason: string }): void {
  console.error(
    JSON.stringify({ level: "error", event: "data_upstream_error", requestId: entry.requestId, route: entry.route, reason: entry.reason }),
  );
}

// 限流 binding 故障(放行):固定欄位,不含錯誤內容。
export function logRateLimitUnavailable(entry: { requestId: string; route: string }): void {
  console.error(JSON.stringify({ level: "error", event: "rate_limit_unavailable", requestId: entry.requestId, route: entry.route }));
}

// 嵌入失敗:只記類別(unavailable / invalid_response),絕不記文章內容、標題、向量或上游訊息。
export function logEmbeddingError(entry: { requestId: string; route: string; reason: string }): void {
  console.error(
    JSON.stringify({ level: "error", event: "embedding_error", requestId: entry.requestId, route: entry.route, reason: entry.reason }),
  );
}

// 查詢向量快取是否命中:只有 hit 布林,絕不含查詢文字。用來在 workers.dev 上觀察 Cache API 是否真的有效
// (官方只說明自訂網域的 Worker 有可用的 Cache API;workers.dev 文件未說明)。
export function logQueryVectorCache(entry: { requestId: string; route: string; hit: boolean }): void {
  console.log(JSON.stringify({ level: "info", event: "query_vector_cache", requestId: entry.requestId, route: entry.route, hit: entry.hit }));
}

// 保活(Cron)的結果:欄位固定,reason 只是資料層的失敗類別。絕不記網址、金鑰或上游回應內容。
export function logKeepalive(entry: { result: "ok" | "skipped" } | { result: "failed"; reason: string }): void {
  if (entry.result === "failed") console.warn(JSON.stringify({ level: "warn", event: "keepalive", result: "failed", reason: entry.reason }));
  else console.log(JSON.stringify({ level: "info", event: "keepalive", result: entry.result }));
}

// AI 問答的 Gemini 呼叫失敗:reason 只是類別(quota / timeout / upstream / empty),status 是上游的 HTTP 狀態碼(有的話)。
// 絕不記問題、節錄、答案、金鑰或上游回應內容。
export function logAiError(entry: { requestId: string; route: string; reason: string; status?: number }): void {
  console.error(
    JSON.stringify({ level: "error", event: "ai_error", requestId: entry.requestId, route: entry.route, reason: entry.reason, ...(entry.status === undefined ? {} : { status: entry.status }) }),
  );
}

// Storage(附件)失敗:欄位固定,reason 只是類別。絕不記令牌、物件路徑、檔名或上游回應內容。
export function logStorageError(entry: { requestId: string; route: string; reason: string }): void {
  console.error(JSON.stringify({ level: "error", event: "storage_upstream_error", requestId: entry.requestId, route: entry.route, reason: entry.reason }));
}

// 附件清理沒做乾淨(Storage 物件 / 目錄列刪不掉):只記數量,絕不記路徑或檔名。殘留的物件由維運函式對帳清理。
export function logAttachmentCleanupFailed(entry: { requestId: string; route: string; orphaned: number }): void {
  console.warn(JSON.stringify({ level: "warn", event: "attachment_cleanup_failed", requestId: entry.requestId, route: entry.route, orphaned: entry.orphaned }));
}

