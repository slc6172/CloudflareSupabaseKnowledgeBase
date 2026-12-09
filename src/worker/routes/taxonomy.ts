import { collectAttachmentPaths, removeObjectsBestEffort } from "../attachments/cleanup.ts";
import { readJsonBody } from "../http/body.ts";
import { logDataError } from "../http/log.ts";
import { errorResponse, json } from "../http/response.ts";
import type { RequestContext, Route } from "../http/router.ts";
import type { DataAuth, DataResult } from "../supabase/data.ts";
import { type Obj, UUID, isObj, isStr, ownerAuth, MISCONFIGURED, DATA_UNAVAILABLE, BAD_REQUEST, failure } from "./common.ts";

// 擁有者專用的分類與標籤管理路由(存取等級 owner 由 app 在進入 handler 之前強制;這裡只做驗證與編排)。
// 可見性與規則的最終防線在資料庫(RLS 擁有者政策、categories_guard / tags_guard 觸發器、RPC 內的 is_owner())。
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

const MAX_BODY_BYTES = 16 * 1024;
const MAX_CATEGORY_NAME = 100;
const MAX_TAG_NAME = 50;
const MAX_BATCH_ARTICLES = 100;
const MAX_BATCH_TAGS = 20;



const CATEGORY_NOT_FOUND = () => errorResponse(404, "category_not_found", "找不到這個分類");
const CATEGORY_CYCLE = () => errorResponse(409, "category_cycle", "分類不能搬到自己或自己的子分類底下");
const CATEGORY_HAS_CHILDREN = () => errorResponse(409, "category_has_children", "這個分類底下還有子分類,請先移動或刪除它們");
const CATEGORY_DEPTH = () => errorResponse(409, "category_depth", "分類最多只能有 2 層:父分類必須是大分類");

interface CategoryRow {
  id: string;
  name: string;
  parent_id: string | null;
}
const toCategoryRow = (v: unknown): CategoryRow | null =>
  isObj(v) && isStr(v.id) && isStr(v.name) && (v.parent_id === null || isStr(v.parent_id)) ? { id: v.id, name: v.name, parent_id: v.parent_id } : null;
const categoryBody = (c: CategoryRow) => ({ id: c.id, name: c.name, parentId: c.parent_id });

/** 預檢用:讀全部分類(上限 500,與公開清單相同)。失敗回 Response */
async function loadCategories(ctx: RequestContext, route: string): Promise<CategoryRow[] | Response> {
  const result = await ctx.services!.data.select<unknown>("categories", { select: "id,name,parent_id", limit: "500" }, ownerAuth(ctx));
  if (!result.ok) return failure(ctx, route, result);
  if (!Array.isArray(result.data)) return DATA_UNAVAILABLE();
  const rows: CategoryRow[] = [];
  for (const raw of result.data) {
    const row = toCategoryRow(raw);
    if (!row) return DATA_UNAVAILABLE();
    rows.push(row);
  }
  return rows;
}

const parseName = (v: unknown, max: number): string | null => {
  if (!isStr(v)) return null;
  const name = v.trim();
  return name === "" || name.length > max ? null : name;
};

function parseCategoryCreate(value: unknown): { name: string; parentId: string | null } | null {
  if (!isObj(value) || Object.keys(value).some((k) => k !== "name" && k !== "parentId")) return null;
  const name = parseName(value.name, MAX_CATEGORY_NAME);
  if (name === null) return null;
  if ("parentId" in value && value.parentId !== null && !(isStr(value.parentId) && UUID.test(value.parentId))) return null;
  const parentId = (value.parentId as string | null | undefined) ?? null;
  return { name, parentId: parentId === null ? null : parentId.toLowerCase() }; // UUID 大小寫等價
}

const TAG_NOT_FOUND = () => errorResponse(404, "tag_not_found", "找不到這個標籤");
const TAG_EXISTS = () => errorResponse(409, "tag_exists", "已經有同名的標籤(不分大小寫)");
/** 標籤的唯一性衝突(不分大小寫)獨立成 tag_exists,其餘照一般規則 */
const tagFailure = (ctx: RequestContext, route: string, result: Extract<DataResult<unknown>, { ok: false }>) => (result.reason === "conflict" ? TAG_EXISTS() : failure(ctx, route, result));
const toTagRow = (v: unknown): { id: string; name: string } | null => (isObj(v) && isStr(v.id) && isStr(v.name) ? { id: v.id, name: v.name } : null);

function parseTagName(value: unknown): string | null {
  if (!isObj(value) || Object.keys(value).some((k) => k !== "name")) return null;
  return parseName(value.name, MAX_TAG_NAME);
}

function parseCategoryPatch(value: unknown): { name?: string; parentId?: string | null } | null {
  if (!isObj(value)) return null;
  const keys = Object.keys(value);
  if (keys.length === 0 || keys.some((k) => k !== "name" && k !== "parentId")) return null;
  const out: { name?: string; parentId?: string | null } = {};
  if ("name" in value) {
    const name = parseName(value.name, MAX_CATEGORY_NAME);
    if (name === null) return null;
    out.name = name;
  }
  if ("parentId" in value) {
    if (value.parentId !== null && !(isStr(value.parentId) && UUID.test(value.parentId))) return null;
    out.parentId = value.parentId === null ? null : (value.parentId as string).toLowerCase(); // UUID 大小寫等價:與資料庫回傳的小寫比對
  }
  return out;
}

function toTaxonomy(value: unknown) {
  if (!isObj(value) || !Array.isArray(value.categories) || !Array.isArray(value.tags)) return null;
  const categories: Array<{ id: string; name: string; parentId: string | null; articleCount: number }> = [];
  for (const c of value.categories) {
    if (!isObj(c) || !isStr(c.id) || !isStr(c.name) || !(c.parent_id === null || isStr(c.parent_id)) || !isCount(c.article_count)) return null;
    categories.push({ id: c.id, name: c.name, parentId: c.parent_id, articleCount: c.article_count });
  }
  const tags: Array<{ id: string; name: string; articleCount: number }> = [];
  for (const t of value.tags) {
    if (!isObj(t) || !isStr(t.id) || !isStr(t.name) || !isCount(t.article_count)) return null;
    tags.push({ id: t.id, name: t.name, articleCount: t.article_count });
  }
  return { categories, tags };
}

const adminTaxonomy: Route = {
  method: "GET",
  path: "/api/admin/taxonomy",
  async handler(_request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    const result = await services.data.rpc<unknown>("admin_taxonomy", {}, ownerAuth(ctx));
    if (!result.ok) return failure(ctx, "GET /api/admin/taxonomy", result);
    const taxonomy = toTaxonomy(result.data);
    return taxonomy ? json(taxonomy) : DATA_UNAVAILABLE();
  },
};

const createCategory: Route = {
  method: "POST",
  path: "/api/categories",
  async handler(request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    const body = await readJsonBody(request, MAX_BODY_BYTES);
    if (!body.ok) return body.response;
    const input = parseCategoryCreate(body.value);
    if (!input) return BAD_REQUEST();
    const route = "POST /api/categories";

    if (input.parentId !== null) {
      const all = await loadCategories(ctx, route);
      if (all instanceof Response) return all;
      const parent = all.find((c) => c.id === input.parentId);
      if (!parent) return CATEGORY_NOT_FOUND();
      if (parent.parent_id !== null) return CATEGORY_DEPTH();
    }
    const result = await services.data.insert<unknown>("categories", { name: input.name, parent_id: input.parentId }, ownerAuth(ctx));
    if (!result.ok) return failure(ctx, route, result);
    const row = Array.isArray(result.data) ? toCategoryRow(result.data[0]) : null;
    return row ? json(categoryBody(row), 201) : DATA_UNAVAILABLE();
  },
};

const updateCategory: Route = {
  method: "PATCH",
  path: "/api/categories/:id",
  async handler(request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    const id = (ctx.params.id ?? "").toLowerCase();
    if (!UUID.test(id)) return CATEGORY_NOT_FOUND();
    const body = await readJsonBody(request, MAX_BODY_BYTES);
    if (!body.ok) return body.response;
    const input = parseCategoryPatch(body.value);
    if (!input) return BAD_REQUEST();
    const route = "PATCH /api/categories/:id";

    // 友善預檢(規則的最終防線是資料庫觸發器)。順序固定:自己存在 → 不成環 → 新父分類存在 → 兩層 → 自己沒有子分類
    const all = await loadCategories(ctx, route);
    if (all instanceof Response) return all;
    if (!all.some((c) => c.id === id)) return CATEGORY_NOT_FOUND();
    if (typeof input.parentId === "string") {
      if (input.parentId === id || all.some((c) => c.id === input.parentId && c.parent_id === id)) return CATEGORY_CYCLE();
      const parent = all.find((c) => c.id === input.parentId);
      if (!parent) return CATEGORY_NOT_FOUND();
      if (parent.parent_id !== null) return CATEGORY_DEPTH();
      if (all.some((c) => c.parent_id === id)) return CATEGORY_HAS_CHILDREN();
    }
    const fields: Obj = { ...(input.name === undefined ? {} : { name: input.name }), ...(input.parentId === undefined ? {} : { parent_id: input.parentId }) };
    const result = await services.data.update<unknown>("categories", { id: `eq.${id}` }, fields, ownerAuth(ctx));
    if (!result.ok) return failure(ctx, route, result);
    if (!Array.isArray(result.data)) return DATA_UNAVAILABLE();
    if (result.data.length === 0) return CATEGORY_NOT_FOUND();
    const row = toCategoryRow(result.data[0]);
    return row ? json(categoryBody(row)) : DATA_UNAVAILABLE();
  },
};

const deleteCategory: Route = {
  method: "DELETE",
  path: "/api/categories/:id",
  async handler(_request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    const id = (ctx.params.id ?? "").toLowerCase();
    if (!UUID.test(id)) return CATEGORY_NOT_FOUND();
    const route = "DELETE /api/categories/:id";
    // 有子分類 → 拒絕(資料庫觸發器是最終防線);有文章 → 允許,文章變「未分類」(外鍵 set null)
    const all = await loadCategories(ctx, route);
    if (all instanceof Response) return all;
    if (!all.some((c) => c.id === id)) return CATEGORY_NOT_FOUND();
    if (all.some((c) => c.parent_id === id)) return CATEGORY_HAS_CHILDREN();
    const result = await services.data.remove<unknown>("categories", { id: `eq.${id}` }, ownerAuth(ctx));
    if (!result.ok) return failure(ctx, route, result);
    if (!Array.isArray(result.data) || result.data.length === 0) return CATEGORY_NOT_FOUND();
    return json({ deleted: true });
  },
};

const createTag: Route = {
  method: "POST",
  path: "/api/tags",
  async handler(request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    const body = await readJsonBody(request, MAX_BODY_BYTES);
    if (!body.ok) return body.response;
    const name = parseTagName(body.value);
    if (name === null) return BAD_REQUEST();
    const result = await services.data.insert<unknown>("tags", { name }, ownerAuth(ctx));
    if (!result.ok) return tagFailure(ctx, "POST /api/tags", result);
    const row = Array.isArray(result.data) ? toTagRow(result.data[0]) : null;
    return row ? json(row, 201) : DATA_UNAVAILABLE();
  },
};

const updateTag: Route = {
  method: "PATCH",
  path: "/api/tags/:id",
  async handler(request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    const id = ctx.params.id ?? "";
    if (!UUID.test(id)) return TAG_NOT_FOUND();
    const body = await readJsonBody(request, MAX_BODY_BYTES);
    if (!body.ok) return body.response;
    const name = parseTagName(body.value);
    if (name === null) return BAD_REQUEST();
    const route = "PATCH /api/tags/:id";
    const result = await services.data.update<unknown>("tags", { id: `eq.${id}` }, { name }, ownerAuth(ctx));
    if (!result.ok) return tagFailure(ctx, route, result);
    if (!Array.isArray(result.data)) return DATA_UNAVAILABLE();
    if (result.data.length === 0) return TAG_NOT_FOUND();
    const row = toTagRow(result.data[0]);
    return row ? json(row) : DATA_UNAVAILABLE();
  },
};

const deleteTag: Route = {
  method: "DELETE",
  path: "/api/tags/:id",
  async handler(_request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    const id = ctx.params.id ?? "";
    if (!UUID.test(id)) return TAG_NOT_FOUND();
    const result = await services.data.remove<unknown>("tags", { id: `eq.${id}` }, ownerAuth(ctx));
    if (!result.ok) return failure(ctx, "DELETE /api/tags/:id", result);
    if (!Array.isArray(result.data) || result.data.length === 0) return TAG_NOT_FOUND();
    return json({ deleted: true });
  },
};

const mergeTag: Route = {
  method: "POST",
  path: "/api/tags/:id/merge",
  async handler(request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    const sourceId = (ctx.params.id ?? "").toLowerCase(); // UUID 大小寫等價:先正規化,「來源 = 目標」的判斷才不會被大小寫繞過
    if (!UUID.test(sourceId)) return TAG_NOT_FOUND();
    const body = await readJsonBody(request, MAX_BODY_BYTES);
    if (!body.ok) return body.response;
    const value = body.value;
    if (!isObj(value) || Object.keys(value).some((k) => k !== "targetId") || !isStr(value.targetId) || !UUID.test(value.targetId) || value.targetId.toLowerCase() === sourceId) return BAD_REQUEST();
    const targetId = value.targetId.toLowerCase();
    const route = "POST /api/tags/:id/merge";

    // 友善預檢:資料庫的 merge_tags 對「找不到」也只回 22023(400),Worker 先分出 404。關聯去重與單一交易在 merge_tags 內。
    const found = await services.data.select<unknown>("tags", { select: "id", id: `in.(${sourceId},${targetId})` }, ownerAuth(ctx));
    if (!found.ok) return failure(ctx, route, found);
    const ids = new Set(Array.isArray(found.data) ? found.data.map((r) => (isObj(r) ? r.id : null)) : []);
    if (!ids.has(sourceId) || !ids.has(targetId)) return TAG_NOT_FOUND();

    const merged = await services.data.rpc<unknown>("merge_tags", { p_source: sourceId, p_target: targetId }, ownerAuth(ctx));
    if (!merged.ok) return failure(ctx, route, merged);
    const row = toTagRow(merged.data);
    return row ? json(row) : DATA_UNAVAILABLE();
  },
};

// ---------------- 批次文章操作 ----------------
// 三條路由各對應一個單一交易的 RPC(任一筆失敗整批回滾);Worker 只驗證形狀並去重,不重複實作規則。
// 去重後才計上限(與 RPC 的語意相同);資料庫拒絕(id / 分類 / 標籤不存在、超過上限)一律只回通用的 400,不外洩原因。
const uuidList = (v: unknown, max: number): string[] | null => {
  if (!Array.isArray(v) || !v.every((x) => isStr(x) && UUID.test(x))) return null;
  const unique = [...new Set(v as string[])];
  return unique.length >= 1 && unique.length <= max ? unique : null;
};

function batchRoute(kind: "delete" | "category" | "tags"): Route {
  const rpc = { delete: "batch_delete_articles", category: "batch_set_category", tags: "batch_add_tags" }[kind];
  const extraKey = { delete: null, category: "categoryId", tags: "tagIds" }[kind];
  return {
    method: "POST",
    path: `/api/articles/batch/${kind}`,
    async handler(request, ctx) {
      const services = ctx.services;
      if (!services) return MISCONFIGURED();
      const body = await readJsonBody(request, MAX_BODY_BYTES);
      if (!body.ok) return body.response;
      const value = body.value;
      if (!isObj(value) || Object.keys(value).some((k) => k !== "ids" && k !== extraKey)) return BAD_REQUEST();
      const ids = uuidList(value.ids, MAX_BATCH_ARTICLES);
      if (!ids) return BAD_REQUEST();
      let args: Obj = { p_ids: ids };
      if (kind === "category") {
        if (!("categoryId" in value) || (value.categoryId !== null && !(isStr(value.categoryId) && UUID.test(value.categoryId)))) return BAD_REQUEST();
        args = { ...args, p_category_id: value.categoryId };
      } else if (kind === "tags") {
        const tagIds = uuidList(value.tagIds, MAX_BATCH_TAGS);
        if (!tagIds) return BAD_REQUEST();
        args = { ...args, p_tag_ids: tagIds };
      }
      const route = `POST /api/articles/batch/${kind}`;
      const auth = ownerAuth(ctx);
      // 批次刪除:附件的 Storage 物件不會隨 cascade 消失 → 先讀物件鍵(失敗就不刪),RPC 成功後才盡力清物件
      const attachments = kind === "delete" ? await collectAttachmentPaths(services, auth, ids) : null;
      if (attachments && !attachments.ok) return failure(ctx, route, attachments);
      const result = await services.data.rpc<unknown>(rpc, args, auth);
      if (!result.ok) return failure(ctx, route, result);
      if (!isCount(result.data)) return DATA_UNAVAILABLE();
      if (attachments) await removeObjectsBestEffort(services, auth, attachments.paths, { requestId: ctx.requestId, route });
      return json({ count: result.data });
    },
  };
}

export const taxonomyRoutes: readonly Route[] = [
  adminTaxonomy, createCategory, updateCategory, deleteCategory, createTag, updateTag, deleteTag, mergeTag,
  batchRoute("delete"), batchRoute("category"), batchRoute("tags"),
];
