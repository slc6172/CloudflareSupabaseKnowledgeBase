import { sanitizeFolderName } from "../../shared/attachment-rules.ts";
import { readJsonBody } from "../http/body.ts";
import { errorResponse, json } from "../http/response.ts";
import type { RequestContext, Route } from "../http/router.ts";
import type { DataAuth } from "../supabase/data.ts";
import { UUID, isObj, ownerAuth, MISCONFIGURED, DATA_UNAVAILABLE, BAD_REQUEST, failure } from "./common.ts";

// 附件資料夾路由。存取等級由 access-list 決定(全部 owner);這裡只做驗證與編排。
// 資料庫(約束、觸發器、RLS)是最終防線,這裡的預檢只為了給友善的錯誤碼。
const MAX_BODY_BYTES = 4 * 1024;

const ARTICLE_NOT_FOUND = () => errorResponse(404, "article_not_found", "找不到這篇文章");
export const MAX_FOLDERS_PER_ARTICLE = 20; // 與遷移 0010 的觸發器一致
const FOLDER_NOT_FOUND = () => errorResponse(404, "folder_not_found", "找不到這個資料夾");
const ATTACHMENT_NOT_FOUND = () => errorResponse(404, "attachment_not_found", "找不到這個附件");
const FOLDER_MISMATCH = () => errorResponse(400, "folder_mismatch", "資料夾與附件不在同一篇文章");
const FOLDER_LIMIT = () => errorResponse(409, "folder_limit", `每篇文章最多 ${MAX_FOLDERS_PER_ARTICLE} 個資料夾`);
const FOLDER_EXISTS = () => errorResponse(409, "folder_exists", "已經有同名的資料夾");


interface FolderRow {
  id: string;
  article_id: string;
  name: string;
  created_at: string;
}
const toFolderRow = (v: unknown): FolderRow | null =>
  isObj(v) && typeof v.id === "string" && typeof v.article_id === "string" && typeof v.name === "string" && typeof v.created_at === "string"
    ? { id: v.id, article_id: v.article_id, name: v.name, created_at: v.created_at }
    : null;
const folderBody = (f: FolderRow) => ({ id: f.id, articleId: f.article_id, name: f.name, createdAt: f.created_at });

const createFolder: Route = {
  method: "POST",
  path: "/api/articles/:id/folders",
  async handler(request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    const body = await readJsonBody(request, MAX_BODY_BYTES);
    if (!body.ok) return body.response;
    const value = body.value;
    if (!isObj(value) || Object.keys(value).some((k) => k !== "name") || typeof value.name !== "string") return BAD_REQUEST();
    const name = sanitizeFolderName(value.name);
    if (name === null) return BAD_REQUEST();
    const articleId = (ctx.params.id ?? "").toLowerCase();
    if (!UUID.test(articleId)) return ARTICLE_NOT_FOUND();
    const route = "POST /api/articles/:id/folders";
    const auth = ownerAuth(ctx);

    const article = await services.data.select<unknown>("articles", { select: "id", id: `eq.${articleId}`, limit: "1" }, auth);
    if (!article.ok) return failure(ctx, route, article);
    if (!Array.isArray(article.data)) return DATA_UNAVAILABLE();
    if (article.data.length === 0) return ARTICLE_NOT_FOUND();
    const existing = await services.data.select<unknown>("attachment_folders", { select: "id", article_id: `eq.${articleId}`, limit: String(MAX_FOLDERS_PER_ARTICLE) }, auth);
    if (!existing.ok) return failure(ctx, route, existing);
    if (!Array.isArray(existing.data)) return DATA_UNAVAILABLE();
    if (existing.data.length >= MAX_FOLDERS_PER_ARTICLE) return FOLDER_LIMIT();

    const created = await services.data.insert<unknown>("attachment_folders", { article_id: articleId, name }, auth);
    if (!created.ok) return created.reason === "conflict" ? FOLDER_EXISTS() : failure(ctx, route, created);
    const row = Array.isArray(created.data) ? toFolderRow(created.data[0]) : null;
    return row ? json(folderBody(row), 201) : DATA_UNAVAILABLE();
  },
};

// 改名:只收 name。先讀一次確認資料夾存在(RLS:擁有者全部可見),再以 id 篩選更新;同名由資料庫的唯一索引擋下(409 folder_exists)。
const renameFolder: Route = {
  method: "PATCH",
  path: "/api/folders/:id",
  async handler(request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    const body = await readJsonBody(request, MAX_BODY_BYTES);
    if (!body.ok) return body.response;
    const value = body.value;
    if (!isObj(value) || Object.keys(value).some((k) => k !== "name") || typeof value.name !== "string") return BAD_REQUEST();
    const name = sanitizeFolderName(value.name);
    if (name === null) return BAD_REQUEST();
    const id = (ctx.params.id ?? "").toLowerCase();
    if (!UUID.test(id)) return FOLDER_NOT_FOUND();
    const route = "PATCH /api/folders/:id";
    const auth = ownerAuth(ctx);

    const found = await services.data.select<unknown>("attachment_folders", { select: "id", id: `eq.${id}`, limit: "1" }, auth);
    if (!found.ok) return failure(ctx, route, found);
    if (!Array.isArray(found.data)) return DATA_UNAVAILABLE();
    if (found.data.length === 0) return FOLDER_NOT_FOUND();

    const updated = await services.data.update<unknown>("attachment_folders", { id: `eq.${id}` }, { name }, auth);
    if (!updated.ok) return updated.reason === "conflict" ? FOLDER_EXISTS() : failure(ctx, route, updated);
    if (!Array.isArray(updated.data)) return DATA_UNAVAILABLE();
    if (updated.data.length === 0) return FOLDER_NOT_FOUND();
    const row = toFolderRow(updated.data[0]);
    return row ? json(folderBody(row)) : DATA_UNAVAILABLE();
  },
};

// 刪除:只刪資料夾這一列。裡面的附件由資料庫的 on delete set null 解除分組(附件與檔案都不動,回到「未分類」)。
const deleteFolder: Route = {
  method: "DELETE",
  path: "/api/folders/:id",
  async handler(_request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    const id = (ctx.params.id ?? "").toLowerCase();
    if (!UUID.test(id)) return FOLDER_NOT_FOUND();
    const route = "DELETE /api/folders/:id";

    const removed = await services.data.remove<unknown>("attachment_folders", { id: `eq.${id}` }, ownerAuth(ctx));
    if (!removed.ok) return failure(ctx, route, removed);
    if (!Array.isArray(removed.data)) return DATA_UNAVAILABLE();
    if (removed.data.length === 0) return FOLDER_NOT_FOUND();
    return json({ deleted: true });
  },
};

// 指派 / 移出資料夾:只收 folderId(UUID 或 null)。其餘欄位(檔名、status、文章)一律不接受。
// 預檢:附件存在、資料夾存在且與附件同一篇文章(資料庫的觸發器是最終防線,這裡只為了友善的錯誤碼)。
const assignFolder: Route = {
  method: "PATCH",
  path: "/api/attachments/:id",
  async handler(request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    const body = await readJsonBody(request, MAX_BODY_BYTES);
    if (!body.ok) return body.response;
    const value = body.value;
    if (!isObj(value) || Object.keys(value).some((k) => k !== "folderId") || !("folderId" in value)) return BAD_REQUEST();
    const raw = value.folderId;
    if (raw !== null && (typeof raw !== "string" || !UUID.test(raw))) return BAD_REQUEST();
    const folderId = raw === null ? null : raw.toLowerCase();
    const id = (ctx.params.id ?? "").toLowerCase();
    if (!UUID.test(id)) return ATTACHMENT_NOT_FOUND();
    const route = "PATCH /api/attachments/:id";
    const auth = ownerAuth(ctx);

    const found = await services.data.select<unknown>("attachments", { select: "id,article_id", id: `eq.${id}`, limit: "1" }, auth);
    if (!found.ok) return failure(ctx, route, found);
    if (!Array.isArray(found.data)) return DATA_UNAVAILABLE();
    if (found.data.length === 0) return ATTACHMENT_NOT_FOUND();
    const attachment = found.data[0];
    if (!isObj(attachment) || typeof attachment.article_id !== "string") return DATA_UNAVAILABLE();

    if (folderId !== null) {
      const folder = await services.data.select<unknown>("attachment_folders", { select: "id,article_id", id: `eq.${folderId}`, limit: "1" }, auth);
      if (!folder.ok) return failure(ctx, route, folder);
      if (!Array.isArray(folder.data)) return DATA_UNAVAILABLE();
      if (folder.data.length === 0) return FOLDER_NOT_FOUND();
      const row = folder.data[0];
      if (!isObj(row) || typeof row.article_id !== "string") return DATA_UNAVAILABLE();
      if (row.article_id.toLowerCase() !== attachment.article_id.toLowerCase()) return FOLDER_MISMATCH();
    }

    const updated = await services.data.update<unknown>("attachments", { id: `eq.${id}` }, { folder_id: folderId }, auth);
    if (!updated.ok) return failure(ctx, route, updated);
    if (!Array.isArray(updated.data)) return DATA_UNAVAILABLE();
    if (updated.data.length === 0) return ATTACHMENT_NOT_FOUND();
    const result = updated.data[0];
    if (!isObj(result) || typeof result.id !== "string" || !(result.folder_id === null || typeof result.folder_id === "string")) return DATA_UNAVAILABLE();
    return json({ id: result.id, folderId: result.folder_id });
  },
};

export const attachmentFolderRoutes: readonly Route[] = [createFolder, renameFolder, deleteFolder, assignFolder];
