import { TAR_END, entryPath, paddingFor, tarHeader } from "../export/tar.ts";
import { readJsonBody } from "../http/body.ts";
import { logStorageError } from "../http/log.ts";
import { errorResponse } from "../http/response.ts";
import type { RequestContext, Route } from "../http/router.ts";
import type { DataAuth } from "../supabase/data.ts";
import { MAX_ATTACHMENT_BYTES } from "./attachments.ts";
import { UUID, isObj, ownerAuth } from "./common.ts";

// 匯出全部檔案附件:擁有者的備份/搬家用。tar 串流,分批。
// 為什麼是 tar:zip 要對每個位元組算 CRC-32,Workers 免費方案每個請求只有 10 毫秒 CPU(等網路不算,2026-11-22 官方文件);
// tar 資料區不需任何雜湊,透傳幾乎不耗 CPU。
// 為什麼分批:免費方案單次請求最多 50 個子請求(每個檔案 1 次 Storage)→ 每份最多 40 個檔案(+ 1 次查詢 = 41);
// 另限制單份的宣告大小合計 ≤ 64 MiB,讓瀏覽器端(逐份下載成 Blob 再存檔)不必在記憶體裡放超過這個量。
// 惰性串流(highWaterMark 0):有人讀才去拿下一個檔案;客戶端中途取消 → 上游物件的串流也一併取消。
// 以呼叫者(擁有者)自己的身分讀資料與 Storage:RLS 與 Storage policy 是第二道防線,Worker 不持有任何特權金鑰。
// manifest.json 放在最後,記錄「實際匯出了什麼、略過了什麼與原因」(寫標頭之前就能判斷的問題才會略過;
// 串流中途才發現的不一致無法補救,只能中止串流讓下載失敗,而不是悄悄產生損壞的封存檔)。
const MAX_FILES = 40;
const MAX_PART_BYTES = 64 * 1024 * 1024;
const MAX_BODY_BYTES = 1024;
const ROUTE = "POST /api/admin/export-attachments";
const COLUMNS = "id,article_id,type,file_name,file_size,storage_path,created_at";
// 與資料表 attachments.storage_path 的檢查約束相同
const OBJECT_PATH = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\.[a-z0-9]{1,10})?$/;

const encoder = new TextEncoder();

function parseInput(value: unknown): { after: string | null } | null {
  if (!isObj(value)) return null;
  if (Object.keys(value).some((k) => k !== "after")) return null;
  if (!("after" in value) || value.after === null) return { after: null };
  return typeof value.after === "string" && UUID.test(value.after) ? { after: value.after.toLowerCase() } : null;
}

interface ExportRow {
  id: string;
  articleId: string;
  type: string;
  fileName: string;
  fileSize: number;
  storagePath: string;
  createdAt: string;
}
function parseRow(value: unknown): ExportRow | null {
  if (!isObj(value)) return null;
  const { id, article_id, type, file_name, file_size, storage_path, created_at } = value;
  if (typeof id !== "string" || !UUID.test(id) || typeof article_id !== "string" || !UUID.test(article_id)) return null;
  if (typeof type !== "string" || typeof file_name !== "string" || file_name === "" || typeof created_at !== "string") return null;
  if (typeof file_size !== "number" || !Number.isSafeInteger(file_size) || file_size < 0 || file_size > MAX_ATTACHMENT_BYTES) return null;
  if (typeof storage_path !== "string" || !OBJECT_PATH.test(storage_path)) return null;
  return { id: id.toLowerCase(), articleId: article_id.toLowerCase(), type, fileName: file_name, fileSize: file_size, storagePath: storage_path, createdAt: created_at };
}
// 選批只看「宣告的大小」(資料列不合法也要算進游標,否則會卡在同一列)
const declaredSize = (value: unknown): number => (isObj(value) && typeof value.file_size === "number" && Number.isSafeInteger(value.file_size) && value.file_size > 0 ? value.file_size : 0);
const rawId = (value: unknown): string | null => (isObj(value) && typeof value.id === "string" && UUID.test(value.id) ? value.id.toLowerCase() : null);

const exportAttachments: Route = {
  method: "POST",
  path: "/api/admin/export-attachments",
  async handler(request, ctx) {
    const services = ctx.services;
    if (!services) return errorResponse(503, "server_misconfigured", "服務尚未設定完成");
    const body = await readJsonBody(request, MAX_BODY_BYTES);
    if (!body.ok) return body.response;
    const input = parseInput(body.value);
    if (!input) return errorResponse(400, "bad_request", "請求內容不正確");
    const auth = ownerAuth(ctx);

    const params: Record<string, string> = { select: COLUMNS, status: "eq.ready", type: "neq.url", order: "id.asc", limit: String(MAX_FILES + 1) };
    if (input.after !== null) params.id = `gt.${input.after}`;
    const listed = await services.data.select<unknown>("attachments", params, auth);
    if (!listed.ok || !Array.isArray(listed.data)) return errorResponse(502, "data_unavailable", "資料服務暫時無法使用");
    const rows = listed.data as unknown[];

    // 選這一份要包含哪些列:最多 40 個、宣告大小合計 ≤ 64 MiB(第一個一定收,保證有進展)
    const taken: unknown[] = [];
    let bytes = 0;
    for (const raw of rows) {
      const size = declaredSize(raw);
      if (taken.length >= MAX_FILES || (taken.length > 0 && bytes + size > MAX_PART_BYTES)) break;
      taken.push(raw);
      bytes += size;
    }
    const next = taken.length < rows.length ? rawId(taken[taken.length - 1]) : null;
    const now = services.now();

    const iterator = produce(taken, { services, auth, requestId: ctx.requestId, now });
    const stream = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          try {
            const step = await iterator.next();
            if (step.done) controller.close();
            else controller.enqueue(step.value);
          } catch (error) {
            controller.error(error);
          }
        },
        async cancel() {
          await iterator.return(undefined); // 客戶端中途取消:讓 produce 的 finally 取消上游串流
        },
      },
      { highWaterMark: 0 },
    );

    const day = new Date(now).toISOString().slice(0, 10).replaceAll("-", "");
    const firstId = taken.length > 0 ? (rawId(taken[0]) ?? "00000000").slice(0, 8) : "00000000";
    const headers: Record<string, string> = {
      "content-type": "application/x-tar",
      "content-disposition": `attachment; filename="kb-attachments-${day}-${firstId}.tar"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-export-count": String(taken.length),
    };
    if (next !== null) headers["x-export-next"] = next;
    return new Response(stream, { status: 200, headers });
  },
};

async function* produce(
  taken: unknown[],
  env: { services: NonNullable<RequestContext["services"]>; auth: DataAuth; requestId: string; now: number },
): AsyncGenerator<Uint8Array, void, undefined> {
  const exported: Array<Record<string, unknown>> = [];
  const skipped: Array<{ id: string | null; reason: string }> = [];
  const nowSeconds = Math.floor(env.now / 1000);

  for (const raw of taken) {
    const row = parseRow(raw);
    if (!row) {
      skipped.push({ id: rawId(raw), reason: "bad_row" });
      continue;
    }
    const got = await env.services.storage.get(row.storagePath, env.auth);
    if (!got.ok) {
      logStorageError({ requestId: env.requestId, route: ROUTE, reason: got.reason });
      skipped.push({ id: row.id, reason: got.reason });
      continue;
    }
    // Content-Length 與資料列不符:在寫標頭之前就略過,不產生損壞的項目
    if (got.data.size !== null && got.data.size !== row.fileSize) {
      void got.data.body.cancel().catch(() => undefined);
      skipped.push({ id: row.id, reason: "size_mismatch" });
      continue;
    }

    const path = entryPath(row.articleId, row.id, row.fileName);
    const parsed = Date.parse(row.createdAt);
    yield tarHeader({ path, size: row.fileSize, mtime: Number.isNaN(parsed) ? nowSeconds : Math.max(0, Math.floor(parsed / 1000)) });

    const reader = got.data.body.getReader();
    let seen = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        // 超過宣告的大小:在送出之前就中止(絕不多送位元組,否則後面的項目會全部錯位)
        if (seen + value.length > row.fileSize) throw new Error("export_size_mismatch");
        seen += value.length;
        yield value;
      }
      if (seen !== row.fileSize) throw new Error("export_size_mismatch");
    } catch (error) {
      // 標頭已送出,無法補救:中止串流,讓下載失敗(而不是悄悄產生損壞的封存檔)
      logStorageError({ requestId: env.requestId, route: ROUTE, reason: error instanceof Error && error.message === "export_size_mismatch" ? "export_size_mismatch" : "export_stream_failed" });
      throw error;
    } finally {
      await reader.cancel().catch(() => undefined); // 正常讀完時是無害的;中途取消 / 出錯時才真正取消上游
    }
    const pad = paddingFor(row.fileSize);
    if (pad > 0) yield new Uint8Array(pad);
    exported.push({ id: row.id, articleId: row.articleId, fileName: row.fileName, type: row.type, size: row.fileSize, createdAt: row.createdAt, path });
  }

  const manifest = encoder.encode(JSON.stringify({ version: 1, exportedAt: new Date(env.now).toISOString(), files: exported, skipped }));
  yield tarHeader({ path: "manifest.json", size: manifest.length, mtime: nowSeconds });
  yield manifest;
  const pad = paddingFor(manifest.length);
  if (pad > 0) yield new Uint8Array(pad);
  yield TAR_END;
}

export const exportRoutes: readonly Route[] = [exportAttachments];
