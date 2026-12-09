// 請求內的用量註記:安全事件(由 logSecurityEvent 留下)與 AI 問答次數。
// 記錄點只有 requestId、拿不到 ExecutionContext,所以先依 requestId 暫存,由 app 在請求結束時一次取走、
// 以 waitUntil 寫進 Limiter DO(不阻塞回應,失敗不影響請求)。requestId 是每個請求唯一的 UUID,所以請求之間互不干擾。
import type { SecurityEvent } from "./log.ts";

export type UsageItem = SecurityEvent | "ask";

const MAX_PER_REQUEST = 20;
const pending = new Map<string, UsageItem[]>();

/** app 在請求開始時呼叫;沒有呼叫的 requestId 之後的註記一律忽略(不累積、不洩漏記憶體)。 */
export function beginUsageNotes(requestId: string): void {
  pending.set(requestId, []);
}

export function noteUsage(requestId: string, item: UsageItem): void {
  const list = pending.get(requestId);
  if (list && list.length < MAX_PER_REQUEST) list.push(item);
}

/** 取走並清除這個請求的註記。app 必須在 finally 呼叫,否則該請求的暫存不會釋放。 */
export function endUsageNotes(requestId: string): UsageItem[] {
  const list = pending.get(requestId) ?? [];
  pending.delete(requestId);
  return list;
}
