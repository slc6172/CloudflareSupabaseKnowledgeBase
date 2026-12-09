import { ATTACHMENT_FILE_NAME_MAX, ATTACHMENT_TEXT_PREVIEW_MAX_BYTES, MAGIC_PROBE_BYTES, buildStoragePath, classifyFile, hasValidMagic, isTextPreviewable, parseAttachmentUrl, sanitizeFileName, type AttachmentType } from "../../shared/attachment-rules.ts";
import { readJsonBody } from "../http/body.ts";
import { logAttachmentCleanupFailed, logSecurityEvent, logStorageError } from "../http/log.ts";
import { errorResponse, json } from "../http/response.ts";
import type { RequestContext, Route } from "../http/router.ts";
import type { DataAuth } from "../supabase/data.ts";
import { downloadHeaders, textHeaders } from "../attachments/headers.ts";
import { removeObjectsBestEffort } from "../attachments/cleanup.ts";
import { UUID, isObj, authFor, ownerAuth, MISCONFIGURED, DATA_UNAVAILABLE, BAD_REQUEST, failure } from "./common.ts";

// 附件路由。存取等級由 access-list 決定;這裡只做驗證與編排。
// 資料庫(約束、觸發器、RLS)與 Storage policy 是最終防線,這裡的預檢只為了給友善的錯誤碼。
const MAX_BODY_BYTES = 16 * 1024;
export const MAX_ATTACHMENTS_PER_ARTICLE = 50;
/** 單檔上限;與遷移 0009 的 file_size 約束與 bucket 的 file_size_limit 一致 */
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

const ARTICLE_NOT_FOUND = () => errorResponse(404, "article_not_found", "找不到這篇文章");
const ATTACHMENT_LIMIT = () => errorResponse(409, "attachment_limit", `每篇文章最多 ${MAX_ATTACHMENTS_PER_ARTICLE} 個附件`);
const INVALID_URL = () => errorResponse(400, "invalid_url", "連結只接受 http(s) 網址,且不可含帳號密碼或空白");
const INVALID_NAME = () => errorResponse(400, "invalid_name", `名稱必須是 1–${ATTACHMENT_FILE_NAME_MAX} 字,且不可含換行或控制字元`);


const ATTACHMENT_TYPES = new Set<string>(["code", "photo", "zip", "md_file", "office_doc", "pdf", "odf_doc", "url"]);
export interface AttachmentRow {
  id: string;
  type: AttachmentType;
  file_name: string;
  file_size: number | null;
  url: string | null;
  status: "pending" | "ready";
  created_at: string;
  storage_path: string | null;
  /** 所屬資料夾;沒選取這一欄的查詢一律是 null */
  folder_id: string | null;
}
// 不信任上游:任何一欄形狀不對就整列丟掉
export function toAttachmentRow(v: unknown): AttachmentRow | null {
  if (!isObj(v)) return null;
  const { id, type, file_name, file_size, url, status, created_at, storage_path, folder_id } = v;
  if (typeof id !== "string" || typeof type !== "string" || !ATTACHMENT_TYPES.has(type) || typeof file_name !== "string" || typeof created_at !== "string") return null;
  if (!(file_size === null || (typeof file_size === "number" && Number.isInteger(file_size) && file_size >= 0))) return null;
  if (!(url === null || typeof url === "string") || (status !== "pending" && status !== "ready")) return null;
  if (!(storage_path === undefined || storage_path === null || typeof storage_path === "string")) return null;
  if (!(folder_id === undefined || folder_id === null || typeof folder_id === "string")) return null;
  return { id, type: type as AttachmentType, file_name, file_size, url, status, created_at, storage_path: storage_path ?? null, folder_id: folder_id ?? null };
}
export const attachmentBody = (r: AttachmentRow) => ({ id: r.id, type: r.type, fileName: r.file_name, fileSize: r.file_size, url: r.url, status: r.status, createdAt: r.created_at });

/** 預檢:文章存在、附件數未達上限。資料庫的約束與觸發器仍是最終防線(這裡只為了友善的錯誤碼) */
export async function preflightArticle(ctx: RequestContext, articleId: string, route: string): Promise<Response | null> {
  const data = ctx.services!.data;
  const auth = ownerAuth(ctx);
  const article = await data.select<unknown>("articles", { select: "id", id: `eq.${articleId}`, limit: "1" }, auth);
  if (!article.ok) return failure(ctx, route, article);
  if (!Array.isArray(article.data)) return DATA_UNAVAILABLE();
  if (article.data.length === 0) return ARTICLE_NOT_FOUND();
  const existing = await data.select<unknown>("attachments", { select: "id", article_id: `eq.${articleId}`, limit: String(MAX_ATTACHMENTS_PER_ARTICLE) }, auth);
  if (!existing.ok) return failure(ctx, route, existing);
  if (!Array.isArray(existing.data)) return DATA_UNAVAILABLE();
  return existing.data.length >= MAX_ATTACHMENTS_PER_ARTICLE ? ATTACHMENT_LIMIT() : null;
}

const createUrlAttachment: Route = {
  method: "POST",
  path: "/api/attachments",
  async handler(request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    const body = await readJsonBody(request, MAX_BODY_BYTES);
    if (!body.ok) return body.response;
    const value = body.value;
    if (!isObj(value) || Object.keys(value).some((k) => k !== "articleId" && k !== "url" && k !== "name")) return BAD_REQUEST();
    if (typeof value.articleId !== "string" || !UUID.test(value.articleId) || typeof value.url !== "string") return BAD_REQUEST();
    const articleId = value.articleId.toLowerCase();
    const parsed = parseAttachmentUrl(value.url);
    if (!parsed.ok) return INVALID_URL();
    let fileName: string | null;
    if ("name" in value) {
      fileName = sanitizeFileName(value.name as string);
    } else {
      fileName = sanitizeFileName(new URL(parsed.url).hostname);
    }
    if (fileName === null) return INVALID_NAME();
    const route = "POST /api/attachments";

    const blocked = await preflightArticle(ctx, articleId, route);
    if (blocked) return blocked;
    const result = await services.data.insert<unknown>("attachments", { article_id: articleId, type: "url", file_name: fileName, url: parsed.url }, ownerAuth(ctx));
    if (!result.ok) return failure(ctx, route, result);
    const row = Array.isArray(result.data) ? toAttachmentRow(result.data[0]) : null;
    return row ? json(attachmentBody(row), 201) : DATA_UNAVAILABLE();
  },
};

const FORBIDDEN_TYPE = () => errorResponse(400, "forbidden_type", "這種檔案類型不能上傳(可被瀏覽器當文件執行的類型,例如 svg、html、js)");
const UNSUPPORTED_TYPE = () => errorResponse(400, "unsupported_type", "不支援這種副檔名");
const INVALID_SIZE = () => errorResponse(400, "invalid_size", "檔案大小必須是正整數(位元組)");
const FILE_TOO_LARGE = () => errorResponse(413, "file_too_large", `單檔上限 ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MiB`);
const STORAGE_UNAVAILABLE = () => errorResponse(502, "storage_unavailable", "檔案儲存服務暫時無法使用");
const ATTACHMENT_NOT_FOUND = () => errorResponse(404, "attachment_not_found", "找不到這個附件");
const UPLOAD_INCOMPLETE = () => errorResponse(409, "upload_incomplete", "檔案還沒有上傳完成,請稍後再確認");
const REJECT_MESSAGES = { too_large: `檔案超過 ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MiB 上限`, empty: "檔案是空的", bad_content: "檔案內容與副檔名不符" } as const;
const NOT_FOUND = () => errorResponse(404, "not_found", "找不到資源");
const LIST_COLUMNS = "id,type,file_name,file_size,url,status,created_at";
const LIST_COLUMNS_WITH_FOLDER = `${LIST_COLUMNS},folder_id`;
const MAX_FOLDERS_LISTED = 20; // 與遷移 0010 的每篇上限一致

// 公開:誰看得到哪些附件完全由資料庫的 RLS 決定(匿名 / 一般登入者 = ready 且文章已發布;擁有者 = 全部)。
// 這裡不判斷、不洩漏文章是否存在;絕不選取 storage_path(物件鍵是內部細節)。
const listAttachments: Route = {
  method: "GET",
  path: "/api/articles/:id/attachments",
  async handler(_request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    const id = ctx.params.id ?? "";
    if (!UUID.test(id)) return NOT_FOUND();
    const route = "GET /api/articles/:id/attachments";
    const articleId = id.toLowerCase();
    const auth = authFor(ctx);
    const result = await services.data.select<unknown>("attachments", { select: LIST_COLUMNS_WITH_FOLDER, article_id: `eq.${articleId}`, order: "created_at.asc", limit: "100" }, auth);
    if (!result.ok) return failure(ctx, route, result);
    if (!Array.isArray(result.data)) return DATA_UNAVAILABLE();
    const rows: AttachmentRow[] = [];
    for (const raw of result.data) {
      const row = toAttachmentRow(raw);
      if (!row) return DATA_UNAVAILABLE();
      rows.push(row);
    }

    const folderResult = await services.data.select<unknown>("attachment_folders", { select: "id,name", article_id: `eq.${articleId}`, order: "name.asc", limit: String(MAX_FOLDERS_LISTED) }, auth);
    if (!folderResult.ok) return failure(ctx, route, folderResult);
    if (!Array.isArray(folderResult.data)) return DATA_UNAVAILABLE();
    const known: { id: string; name: string }[] = [];
    for (const raw of folderResult.data) {
      if (!isObj(raw) || typeof raw.id !== "string" || typeof raw.name !== "string") return DATA_UNAVAILABLE();
      known.push({ id: raw.id, name: raw.name });
    }
    // 擁有者(有登入)看得到全部資料夾,含空的(編輯頁要把附件指派進去);訪客只看到「含至少一個可見附件」的資料夾。
    const used = new Set(rows.map((r) => r.folder_id).filter((v): v is string => v !== null));
    const folders = ctx.session ? known : known.filter((f) => used.has(f.id));
    const visible = new Set(folders.map((f) => f.id));
    // 指到清單裡沒有的資料夾(例如讀不到)→ 算未分類,不洩漏資料夾 id
    const attachments = rows.map((r) => ({ ...attachmentBody(r), folderId: r.folder_id !== null && visible.has(r.folder_id) ? r.folder_id : null }));
    return json({ folders, attachments });
  },
};

// 簽發簽名上傳 URL:先以 pending 建立目錄列,再簽發;瀏覽器拿到 URL 後直接上傳到 Storage(位元組不經過 Worker,
// 免費方案的 Worker 資源上限不適合代傳大檔),上傳完再呼叫 confirm。簽發失敗就把剛建立的列刪掉,不留孤兒。
const createUploadUrl: Route = {
  method: "POST",
  path: "/api/attachments/upload-url",
  async handler(request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    const body = await readJsonBody(request, MAX_BODY_BYTES);
    if (!body.ok) return body.response;
    const value = body.value;
    if (!isObj(value) || Object.keys(value).some((k) => k !== "articleId" && k !== "fileName" && k !== "size")) return BAD_REQUEST();
    if (typeof value.articleId !== "string" || !UUID.test(value.articleId) || typeof value.fileName !== "string" || !("size" in value)) return BAD_REQUEST();
    const articleId = value.articleId.toLowerCase();
    const fileName = sanitizeFileName(value.fileName);
    if (fileName === null) return INVALID_NAME();
    const classified = classifyFile(fileName);
    if (!classified.ok) return classified.reason === "forbidden_extension" ? FORBIDDEN_TYPE() : UNSUPPORTED_TYPE();
    const size = value.size;
    if (typeof size !== "number" || !Number.isInteger(size) || size < 1) return INVALID_SIZE();
    if (size > MAX_ATTACHMENT_BYTES) return FILE_TOO_LARGE();
    const route = "POST /api/attachments/upload-url";

    const blocked = await preflightArticle(ctx, articleId, route);
    if (blocked) return blocked;

    const auth = ownerAuth(ctx);
    const storagePath = buildStoragePath(articleId, crypto.randomUUID(), classified.ext);
    const created = await services.data.insert<unknown>("attachments", { article_id: articleId, type: classified.type, file_name: fileName, storage_path: storagePath, file_size: size, status: "pending" }, auth);
    if (!created.ok) return failure(ctx, route, created);
    const row = Array.isArray(created.data) ? toAttachmentRow(created.data[0]) : null;
    if (!row) return DATA_UNAVAILABLE();

    const signed = await services.storage.createSignedUploadUrl(storagePath, auth);
    if (!signed.ok || typeof signed.data.uploadUrl !== "string") {
      await services.data.remove<unknown>("attachments", { id: `eq.${row.id}` }, auth); // 盡力而為:刪不掉的 pending 會被 TTL 清理
      return STORAGE_UNAVAILABLE();
    }
    return json({ id: row.id, type: row.type, fileName: row.file_name, uploadUrl: signed.data.uploadUrl, apikey: services.config.publishableKey }, 201);
  },
};

// 確認上傳:一個請求讀物件開頭(存在、實際大小、檔頭),通過才把 pending 改成 ready;
// 不通過(超過上限 / 空檔 / 內容與副檔名不符)就刪物件與目錄列、記 upload_rejected(不含檔名),回 422。
// Storage 故障或物件還沒到(瀏覽器還在傳)不是「拒絕」:列保留,可以重試。
const CONFIRM_COLUMNS = `${LIST_COLUMNS},storage_path`;
const confirmUpload: Route = {
  method: "POST",
  path: "/api/attachments/:id/confirm",
  async handler(_request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    const id = ctx.params.id ?? "";
    if (!UUID.test(id)) return ATTACHMENT_NOT_FOUND();
    const route = "POST /api/attachments/:id/confirm";
    const auth = ownerAuth(ctx);

    const found = await services.data.select<unknown>("attachments", { select: CONFIRM_COLUMNS, id: `eq.${id.toLowerCase()}`, limit: "1" }, auth);
    if (!found.ok) return failure(ctx, route, found);
    if (!Array.isArray(found.data)) return DATA_UNAVAILABLE();
    if (found.data.length === 0) return ATTACHMENT_NOT_FOUND();
    const row = toAttachmentRow(found.data[0]);
    if (!row) return DATA_UNAVAILABLE();
    if (row.status === "ready" || row.type === "url") return json(attachmentBody(row)); // 冪等
    const path = row.storage_path;
    if (path === null) return DATA_UNAVAILABLE();

    const probe = await services.storage.probe(path, MAGIC_PROBE_BYTES, auth);
    if (!probe.ok) {
      if (probe.reason === "not_found") return UPLOAD_INCOMPLETE();
      logStorageError({ requestId: ctx.requestId, route, reason: probe.reason });
      return STORAGE_UNAVAILABLE();
    }
    const dot = path.lastIndexOf(".");
    const ext = dot > path.lastIndexOf("/") ? path.slice(dot + 1) : "";
    const verdict = probe.data.size > MAX_ATTACHMENT_BYTES ? "too_large" : probe.data.size === 0 ? "empty" : !hasValidMagic(ext, probe.data.head) ? "bad_content" : null;
    if (verdict) {
      const [removedObject, removedRow] = await Promise.all([services.storage.remove([path], auth), services.data.remove<unknown>("attachments", { id: `eq.${row.id}` }, auth)]);
      logSecurityEvent({ event: "upload_rejected", requestId: ctx.requestId, route, reason: verdict });
      const orphaned = (removedObject.ok ? 0 : 1) + (removedRow.ok ? 0 : 1);
      if (orphaned > 0) logAttachmentCleanupFailed({ requestId: ctx.requestId, route, orphaned });
      return json({ code: "upload_rejected", message: REJECT_MESSAGES[verdict], reason: verdict }, 422);
    }

    const updated = await services.data.update<unknown>("attachments", { id: `eq.${row.id}` }, { status: "ready", file_size: probe.data.size }, auth);
    if (!updated.ok) return failure(ctx, route, updated);
    if (!Array.isArray(updated.data)) return DATA_UNAVAILABLE();
    if (updated.data.length === 0) return ATTACHMENT_NOT_FOUND();
    const ready = toAttachmentRow(updated.data[0]);
    return ready ? json(attachmentBody(ready)) : DATA_UNAVAILABLE();
  },
};

// 串流下載:瀏覽器永遠不直連 Storage(避開 CORS 與簽名 URL 外流),由 Worker 以呼叫者自己的身分讀物件並原樣串流。
// 誰能下載:ready 的檔案附件,且呼叫者看得到那一列(RLS:匿名 = 文章已發布;擁有者 = 全部);Storage 的 policy 是第二道防線。
// 標頭完全由 downloadHeaders 決定(Content-Type 取自副檔名的安全清單、預設強制下載、nosniff、sandbox CSP)。
// 不透傳客戶端的 Range(整檔串流;pdf.js 的分段讀取日後再做)。
// 依 Cloudflare Workers 官方文件:等待網路的時間不計入 CPU 時間(免費方案 CPU 10 ms、子請求 50 次、記憶體 128 MB),
// 官方建議以 `new Response(upstream.body, …)` 直接串流、不緩衝;免費層傳輸大檔的實際行為(CPU、逾時、客戶端中斷)文件未說明,請自行實測;
// 實測不理想時的退路是改回簽名下載 URL(目前未實作)。
const downloadContent: Route = {
  method: "GET",
  path: "/api/attachments/:id/content",
  async handler(request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    const id = ctx.params.id ?? "";
    if (!UUID.test(id)) return ATTACHMENT_NOT_FOUND();
    const route = "GET /api/attachments/:id/content";
    const auth = authFor(ctx);

    const found = await services.data.select<unknown>("attachments", { select: CONFIRM_COLUMNS, id: `eq.${id.toLowerCase()}`, limit: "1" }, auth);
    if (!found.ok) return failure(ctx, route, found);
    if (!Array.isArray(found.data)) return DATA_UNAVAILABLE();
    if (found.data.length === 0) return ATTACHMENT_NOT_FOUND();
    const row = toAttachmentRow(found.data[0]);
    if (!row) return DATA_UNAVAILABLE();
    if (row.status !== "ready" || row.type === "url") return ATTACHMENT_NOT_FOUND();
    const path = row.storage_path;
    if (path === null) return DATA_UNAVAILABLE();

    const object = await services.storage.get(path, auth);
    if (!object.ok) {
      logStorageError({ requestId: ctx.requestId, route, reason: object.reason });
      return object.reason === "not_found" ? ATTACHMENT_NOT_FOUND() : STORAGE_UNAVAILABLE();
    }
    const dot = path.lastIndexOf(".");
    const ext = dot > path.lastIndexOf("/") ? path.slice(dot + 1) : "";
    const headers = downloadHeaders({ type: row.type, ext, fileName: row.file_name, inline: new URL(request.url).searchParams.get("inline") === "1", contentLength: object.data.size });
    return new Response(object.data.body, { status: 200, headers });
  },
};

// 文字預覽:程式碼與 Markdown,上限 1 MiB。與下載共用同一套可見性(RLS)與標頭安全;
// 超過上限在讀內容之前就拒絕(並取消串流),前端改顯示下載連結。
const textContent: Route = {
  method: "GET",
  path: "/api/attachments/:id/text",
  async handler(_request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    const id = ctx.params.id ?? "";
    if (!UUID.test(id)) return ATTACHMENT_NOT_FOUND();
    const route = "GET /api/attachments/:id/text";
    const auth = authFor(ctx);

    const found = await services.data.select<unknown>("attachments", { select: CONFIRM_COLUMNS, id: `eq.${id.toLowerCase()}`, limit: "1" }, auth);
    if (!found.ok) return failure(ctx, route, found);
    if (!Array.isArray(found.data)) return DATA_UNAVAILABLE();
    if (found.data.length === 0) return ATTACHMENT_NOT_FOUND();
    const row = toAttachmentRow(found.data[0]);
    if (!row) return DATA_UNAVAILABLE();
    if (row.status !== "ready" || row.type === "url") return ATTACHMENT_NOT_FOUND();
    if (!isTextPreviewable(row.type)) return errorResponse(415, "not_previewable", "這種檔案不支援文字預覽");
    const path = row.storage_path;
    if (path === null) return DATA_UNAVAILABLE();

    const object = await services.storage.get(path, auth);
    if (!object.ok) {
      logStorageError({ requestId: ctx.requestId, route, reason: object.reason });
      return object.reason === "not_found" ? ATTACHMENT_NOT_FOUND() : STORAGE_UNAVAILABLE();
    }
    // Storage 沒回報大小就用 confirm 時驗證過的 file_size;兩者都沒有就保守拒絕(不放行大小不明的內容)
    const size = object.data.size ?? row.file_size;
    if (size === null || size > ATTACHMENT_TEXT_PREVIEW_MAX_BYTES) {
      await object.data.body.cancel().catch(() => undefined);
      return errorResponse(413, "too_large", "檔案太大,無法預覽,請下載");
    }
    return new Response(object.data.body, { status: 200, headers: textHeaders({ fileName: row.file_name, contentLength: size }) });
  },
};

// 刪除:先刪目錄列(立刻對所有人不可見,不會留下「看得到卻打不開」的附件),再盡力刪 Storage 物件;
// 刪不掉的物件只記數量(殘留由維運函式對帳)。
const deleteAttachment: Route = {
  method: "DELETE",
  path: "/api/attachments/:id",
  async handler(_request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    const id = ctx.params.id ?? "";
    if (!UUID.test(id)) return ATTACHMENT_NOT_FOUND();
    const route = "DELETE /api/attachments/:id";
    const auth = ownerAuth(ctx);

    const found = await services.data.select<unknown>("attachments", { select: CONFIRM_COLUMNS, id: `eq.${id.toLowerCase()}`, limit: "1" }, auth);
    if (!found.ok) return failure(ctx, route, found);
    if (!Array.isArray(found.data)) return DATA_UNAVAILABLE();
    if (found.data.length === 0) return ATTACHMENT_NOT_FOUND();
    const row = toAttachmentRow(found.data[0]);
    if (!row || (row.type !== "url" && row.storage_path === null)) return DATA_UNAVAILABLE();

    const removed = await services.data.remove<unknown>("attachments", { id: `eq.${row.id}` }, auth);
    if (!removed.ok) return failure(ctx, route, removed);
    if (!Array.isArray(removed.data) || removed.data.length === 0) return ATTACHMENT_NOT_FOUND();
    if (row.storage_path !== null) await removeObjectsBestEffort(services, auth, [row.storage_path], { requestId: ctx.requestId, route });
    return json({ deleted: true });
  },
};

export const attachmentRoutes: readonly Route[] = [createUrlAttachment, listAttachments, createUploadUrl, confirmUpload, downloadContent, textContent, deleteAttachment];
