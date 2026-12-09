import type { Services } from "../services.ts";
import type { DataAuth, DataFailure } from "../supabase/data.ts";
import { logAttachmentCleanupFailed } from "../http/log.ts";

// 刪文章 / 批次刪文章時的附件物件清理。資料庫的 on delete cascade 只會刪目錄列,不會刪 Storage 裡的物件。
// 順序:先讀物件鍵(失敗 → 呼叫端不刪文章,寧可不刪也不留下找不到的孤兒)→ 刪文章 → 盡力刪物件(失敗只記數量,殘留由維運函式對帳)。
const MAX_PATHS = 1000; // PostgREST 預設單次最多回 1000 列;超過的部分一樣交給對帳清理

export async function collectAttachmentPaths(services: Services, auth: DataAuth, articleIds: readonly string[]): Promise<{ ok: true; paths: string[] } | { ok: false; reason: DataFailure }> {
  const filter = articleIds.length === 1 ? `eq.${articleIds[0]}` : `in.(${articleIds.join(",")})`;
  const result = await services.data.select<unknown>("attachments", { select: "storage_path", article_id: filter, storage_path: "not.is.null", limit: String(MAX_PATHS) }, auth);
  if (!result.ok) return { ok: false, reason: result.reason };
  if (!Array.isArray(result.data)) return { ok: false, reason: "upstream_error" };
  const paths: string[] = [];
  for (const row of result.data) {
    const path = typeof row === "object" && row !== null ? (row as { storage_path?: unknown }).storage_path : undefined;
    if (typeof path !== "string") return { ok: false, reason: "upstream_error" };
    paths.push(path);
  }
  return { ok: true, paths };
}

/** 盡力刪除物件;任何失敗(含例外)都只記「殘留數量」,不影響呼叫端已經成功的主要操作 */
export async function removeObjectsBestEffort(services: Services, auth: DataAuth, paths: readonly string[], context: { requestId: string; route: string }): Promise<void> {
  if (paths.length === 0) return;
  let ok = false;
  try {
    ok = (await services.storage.remove(paths, auth)).ok;
  } catch {
    ok = false;
  }
  if (!ok) logAttachmentCleanupFailed({ requestId: context.requestId, route: context.route, orphaned: paths.length });
}
