import { cachedAnonymousGet } from "../http/cache.ts";
import { logDataError } from "../http/log.ts";
import { errorResponse, json } from "../http/response.ts";
import type { RequestContext, Route } from "../http/router.ts";
import type { DataAuth, DataResult } from "../supabase/data.ts";
import { type Obj, UUID, isObj, isStr, authFor } from "./common.ts";

// 公開讀取路由。可見性完全由資料庫的 RLS 決定(以匿名或擁有者的身分呼叫 RPC / 讀資料表),Worker 不自己判斷「誰看得到什麼」。
// 對上游的回應一律驗證形狀,不信任;失敗只對外說類別。
const MAX_PAGE = 500;
const MAX_PAGE_SIZE = 50;
const MAX_TAGS = 10;

const BAD_REQUEST = () => errorResponse(400, "bad_request", "請求參數不正確");
const NOT_FOUND = () => errorResponse(404, "not_found", "找不到這篇文章");
const DATA_UNAVAILABLE = () => errorResponse(502, "data_unavailable", "資料暫時無法讀取,請稍後再試");
const MISCONFIGURED = () => errorResponse(503, "server_misconfigured", "伺服器設定不完整,請聯絡管理員");


const strOrNull = (v: unknown): v is string | null => v === null || typeof v === "string";
const asCount = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};
const tagList = (v: unknown): Array<{ id: string; name: string }> | null => {
  if (!Array.isArray(v)) return null;
  const out: Array<{ id: string; name: string }> = [];
  for (const t of v) {
    if (!isObj(t) || !isStr(t.id) || !isStr(t.name)) return null;
    out.push({ id: t.id, name: t.name });
  }
  return out;
};

export function toSummary(row: unknown) {
  if (!isObj(row)) return null;
  const tags = tagList(row.tags);
  if (!isStr(row.id) || !isStr(row.title) || !isStr(row.excerpt) || !strOrNull(row.category_id) || !strOrNull(row.category_name)) return null;
  if (!tags || !isStr(row.created_at) || !isStr(row.updated_at)) return null;
  return {
    id: row.id,
    title: row.title,
    excerpt: row.excerpt,
    categoryId: row.category_id,
    categoryName: row.category_name,
    tags,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toDetail(row: unknown) {
  if (!isObj(row)) return null;
  const tags = tagList(row.tags);
  let category: { id: string; name: string; parentId: string | null } | null = null;
  if (row.category !== null) {
    const c = row.category;
    if (!isObj(c) || !isStr(c.id) || !isStr(c.name) || !strOrNull(c.parent_id)) return null;
    category = { id: c.id, name: c.name, parentId: c.parent_id };
  }
  if (!isStr(row.id) || !isStr(row.title) || !isStr(row.content_md) || (row.status !== "draft" && row.status !== "published")) return null;
  if (!tags || !isStr(row.created_at) || !isStr(row.updated_at)) return null;
  return { id: row.id, title: row.title, contentMd: row.content_md, status: row.status, category, tags, createdAt: row.created_at, updatedAt: row.updated_at };
}

function parseListQuery(url: URL) {
  const intParam = (name: string, fallback: number, max: number): number | null => {
    const raw = url.searchParams.get(name);
    if (raw === null || raw === "") return fallback;
    if (!/^\d+$/.test(raw)) return null;
    const n = Number(raw);
    return n >= 1 && n <= max ? n : null;
  };
  const page = intParam("page", 1, MAX_PAGE);
  const pageSize = intParam("pageSize", 20, MAX_PAGE_SIZE);
  if (page === null || pageSize === null) return null;

  const category = url.searchParams.get("category");
  if (category !== null && category !== "" && !UUID.test(category)) return null;

  const rawTags = url.searchParams.get("tags");
  let tags: string[] = [];
  if (rawTags !== null && rawTags !== "") {
    const parts = rawTags.split(",");
    if (parts.length > MAX_TAGS || !parts.every((p) => UUID.test(p))) return null;
    tags = [...new Set(parts)];
  }
  return { page, pageSize, category: category ? category : null, tags };
}

/** 資料來源失敗 → 對應的回應(400 / 502);502 會記一筆 data_upstream_error(只有類別) */
// 刻意不用 common.ts 的 failure:這裡的 BAD_REQUEST 文案是「請求參數不正確」(讀取情境),而且讀取路由不會有 409。
function failure(ctx: RequestContext, route: string, result: Extract<DataResult<unknown>, { ok: false }>): Response {
  if (result.reason === "bad_request") return BAD_REQUEST();
  logDataError({ requestId: ctx.requestId, route, reason: result.reason });
  return DATA_UNAVAILABLE();
}

const cached = (request: Request, ctx: RequestContext, produce: () => Promise<Response>) =>
  cachedAnonymousGet({ request, ctx, ttlSeconds: ctx.services?.config.publicCacheTtlSeconds ?? 0, produce });

const list: Route = {
  method: "GET",
  path: "/api/articles",
  handler(request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    const query = parseListQuery(new URL(request.url));
    if (!query) return BAD_REQUEST();
    return cached(request, ctx, async () => {
      const result = await services.data.rpc<unknown>(
        "list_articles",
        {
          p_limit: query.pageSize,
          p_offset: (query.page - 1) * query.pageSize,
          p_category_id: query.category,
          p_tag_ids: query.tags.length > 0 ? query.tags : null,
        },
        authFor(ctx),
      );
      if (!result.ok) return failure(ctx, "GET /api/articles", result);
      if (!Array.isArray(result.data)) return DATA_UNAVAILABLE();
      const items = result.data.map(toSummary);
      const total = result.data.length === 0 ? 0 : asCount((result.data[0] as Obj | null)?.total_count);
      if (items.some((i) => i === null) || total === null) return DATA_UNAVAILABLE();
      return json({ items, page: query.page, pageSize: query.pageSize, total });
    });
  },
};

const detail: Route = {
  method: "GET",
  path: "/api/articles/:id",
  handler(request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    const id = ctx.params.id ?? "";
    // 格式不對與不存在、草稿看不到,三者回應完全相同:不洩漏草稿是否存在
    if (!UUID.test(id)) return NOT_FOUND();
    return cached(request, ctx, async () => {
      const result = await services.data.rpc<unknown>("get_article", { p_id: id }, authFor(ctx));
      if (!result.ok) return failure(ctx, "GET /api/articles/:id", result);
      if (!Array.isArray(result.data)) return DATA_UNAVAILABLE();
      if (result.data.length === 0) return NOT_FOUND();
      const article = toDetail(result.data[0]);
      return article ? json(article) : DATA_UNAVAILABLE();
    });
  },
};

const categories: Route = {
  method: "GET",
  path: "/api/categories",
  handler(request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    return cached(request, ctx, async () => {
      const result = await services.data.select<unknown>("categories", { select: "id,name,parent_id", order: "name.asc", limit: "500" }, authFor(ctx));
      if (!result.ok) return failure(ctx, "GET /api/categories", result);
      if (!Array.isArray(result.data)) return DATA_UNAVAILABLE();
      const out: Array<{ id: string; name: string; parentId: string | null }> = [];
      for (const row of result.data) {
        if (!isObj(row) || !isStr(row.id) || !isStr(row.name) || !strOrNull(row.parent_id)) return DATA_UNAVAILABLE();
        out.push({ id: row.id, name: row.name, parentId: row.parent_id });
      }
      return json({ categories: out });
    });
  },
};

const categoryUsage: Route = {
  method: "GET",
  path: "/api/categories/usage",
  handler(request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    return cached(request, ctx, async () => {
      const result = await services.data.rpc<unknown>("category_usage", {}, authFor(ctx));
      if (!result.ok) return failure(ctx, "GET /api/categories/usage", result);
      if (!Array.isArray(result.data)) return DATA_UNAVAILABLE();
      const out: Array<{ id: string; name: string; parentId: string | null; articleCount: number }> = [];
      for (const row of result.data) {
        const count = isObj(row) ? asCount(row.article_count) : null;
        if (!isObj(row) || !isStr(row.category_id) || !isStr(row.name) || !strOrNull(row.parent_id) || count === null) return DATA_UNAVAILABLE();
        out.push({ id: row.category_id, name: row.name, parentId: row.parent_id, articleCount: count });
      }
      return json({ categories: out });
    });
  },
};

const tags: Route = {
  method: "GET",
  path: "/api/tags",
  handler(request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    return cached(request, ctx, async () => {
      const result = await services.data.select<unknown>("tags", { select: "id,name", order: "name.asc", limit: "1000" }, authFor(ctx));
      if (!result.ok) return failure(ctx, "GET /api/tags", result);
      const list = tagList(result.data);
      return list ? json({ tags: list }) : DATA_UNAVAILABLE();
    });
  },
};

const tagUsage: Route = {
  method: "GET",
  path: "/api/tags/usage",
  handler(request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    return cached(request, ctx, async () => {
      const result = await services.data.rpc<unknown>("tag_usage", {}, authFor(ctx));
      if (!result.ok) return failure(ctx, "GET /api/tags/usage", result);
      if (!Array.isArray(result.data)) return DATA_UNAVAILABLE();
      const out: Array<{ id: string; name: string; articleCount: number }> = [];
      for (const row of result.data) {
        const count = isObj(row) ? asCount(row.article_count) : null;
        if (!isObj(row) || !isStr(row.tag_id) || !isStr(row.name) || count === null) return DATA_UNAVAILABLE();
        out.push({ id: row.tag_id, name: row.name, articleCount: count });
      }
      return json({ tags: out });
    });
  },
};

export const articleRoutes: readonly Route[] = [list, detail, categories, categoryUsage, tags, tagUsage];
