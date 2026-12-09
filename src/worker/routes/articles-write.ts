import { readJsonBody } from "../http/body.ts";
import { logDataError, logEmbeddingError, logSecurityEvent } from "../http/log.ts";
import { errorResponse, json } from "../http/response.ts";
import type { RequestContext, Route } from "../http/router.ts";
import { buildChunkEmbeddingText, exceedsChunkLimit, splitIntoChunks } from "../embedding/chunking.ts";
import { EMBEDDING_MODEL } from "../embedding/constants.ts";
import { EmbeddingError } from "../embedding/workers-ai.ts";
import type { DataAuth, DataResult } from "../supabase/data.ts";
import { collectAttachmentPaths, removeObjectsBestEffort } from "../attachments/cleanup.ts";
import { type Obj, UUID, isObj, isStr, ownerAuth, MISCONFIGURED, DATA_UNAVAILABLE, BAD_REQUEST } from "./common.ts";

// 擁有者專用的寫入路由(存取等級 owner 由 app 在進入 handler 之前強制;這裡只做驗證與編排)。
// 順序:驗證請求 → (需要時)讀目前狀態 → 切段與嵌入 → 單一次 save_article(文章、標籤、段落同一個交易)。
// 嵌入一定發生在任何寫入之前:嵌入失敗,資料庫完全沒被動到。
// 40 段 × 1,500 字,中文以 UTF-8 每字 3 bytes 估約 180 KB,另留餘裕。內文是否超長由「段數 > 40」判定(只在發布時)。
export const MAX_WRITE_BODY_BYTES = 256 * 1024;
const MAX_TITLE_CHARS = 200;
const MAX_TAGS = 50;
const MAX_UPDATED_AT_CHARS = 64; // PostgreSQL timestamptz 的 ISO 字串約 32 字元,留餘裕
const ALLOWED_KEYS = new Set(["title", "contentMd", "categoryId", "tagIds", "status", "updatedAt"]);


const NOT_FOUND = () => errorResponse(404, "not_found", "找不到這篇文章");
const STALE = () => errorResponse(409, "article_stale", "這篇文章在別處已被修改,請重新載入後再編輯");
const EMBEDDING_UNAVAILABLE = () => errorResponse(502, "embedding_unavailable", "AI 向量服務暫時無法使用,草稿可以儲存,稍後再發布");
const EMBEDDING_QUOTA_EXCEEDED = () => errorResponse(429, "embedding_quota_exceeded", "今日的向量額度已用完,草稿可以儲存,明天再發布");
const CONTENT_TOO_LONG = () => errorResponse(422, "content_too_long", "內容太長,超過可發布的上限(40 段 × 1,500 字);請縮短或拆成多篇");

interface WriteInput {
  title?: string;
  contentMd?: string;
  /** undefined = 沒給;null = 清除分類 */
  categoryId?: string | null;
  tagIds?: string[];
  status?: "draft" | "published";
  /** 只在更新時可帶:呼叫端讀到的 updated_at(原樣字串,不經 Date 解析,微秒不能掉)。與目前的不同 = 別處已改過 → 409。沒帶 = 不檢查。 */
  updatedAt?: string;
}

// 只接受白名單欄位:未知欄位一律 400(不默默忽略,避免呼叫端以為 id、created_at 之類的欄位有效)。
function parseWriteInput(value: unknown, mode: "create" | "update"): WriteInput | null {
  if (!isObj(value)) return null;
  const keys = Object.keys(value);
  if (keys.some((k) => !ALLOWED_KEYS.has(k))) return null;
  if (mode === "update" && keys.filter((k) => k !== "updatedAt").length === 0) return null; // 至少要有一個要改的欄位
  if (mode === "create" && "updatedAt" in value) return null; // 新文章沒有舊版本可比
  const out: WriteInput = {};
  if ("title" in value) {
    if (!isStr(value.title)) return null;
    const title = value.title.trim();
    if (title === "" || title.length > MAX_TITLE_CHARS) return null;
    out.title = title;
  } else if (mode === "create") {
    return null;
  }
  if ("contentMd" in value) {
    if (!isStr(value.contentMd)) return null;
    out.contentMd = value.contentMd;
  }
  if ("categoryId" in value) {
    if (value.categoryId !== null && !(isStr(value.categoryId) && UUID.test(value.categoryId))) return null;
    out.categoryId = value.categoryId as string | null;
  }
  if ("tagIds" in value) {
    const tags = value.tagIds;
    if (!Array.isArray(tags) || tags.length > MAX_TAGS || !tags.every((t) => isStr(t) && UUID.test(t))) return null;
    out.tagIds = [...new Set(tags as string[])];
  }
  if ("status" in value) {
    if (value.status !== "draft" && value.status !== "published") return null;
    out.status = value.status;
  }
  if ("updatedAt" in value) {
    if (!isStr(value.updatedAt) || value.updatedAt === "" || value.updatedAt.length > MAX_UPDATED_AT_CHARS) return null;
    out.updatedAt = value.updatedAt;
  }
  return out;
}


// 刻意不用 common.ts 的 failure:文章寫入的 conflict 目前沿用 502(行為不變);stale(樂觀並行控制)是 409。
function failure(ctx: RequestContext, route: string, result: Extract<DataResult<unknown>, { ok: false }>): Response {
  if (result.reason === "bad_request") return BAD_REQUEST();
  if (result.reason === "stale") return STALE();
  logDataError({ requestId: ctx.requestId, route, reason: result.reason });
  return DATA_UNAVAILABLE();
}

type Chunks = { chunks: Array<{ content: string; embedding: string }>; model: string };
/** 切段 + 嵌入。成功回 Chunks;失敗回要給使用者的 Response(沒有任何寫入發生) */
async function buildChunks(ctx: RequestContext, route: string, title: string, contentMd: string): Promise<Chunks | Response> {
  const texts = splitIntoChunks(contentMd);
  if (exceedsChunkLimit(texts)) return CONTENT_TOO_LONG();
  // 擁有者每日額度(以段數計):在呼叫 AI 之前計數;Limiter 不可用 → fail closed(發布被擋、草稿照常能存)
  try {
    if ((await ctx.services!.embedQuota.hitOwnerDaily(texts.length)) > ctx.services!.config.ownerEmbedDailySoftLimit) {
      logSecurityEvent({ event: "quota_exhausted", requestId: ctx.requestId, route, reason: "owner_daily" });
      return EMBEDDING_QUOTA_EXCEEDED();
    }
  } catch {
    logEmbeddingError({ requestId: ctx.requestId, route, reason: "limiter_unavailable" });
    return EMBEDDING_UNAVAILABLE();
  }
  const embedder = ctx.services?.embedder;
  if (!embedder) {
    logEmbeddingError({ requestId: ctx.requestId, route, reason: "not_configured" });
    return EMBEDDING_UNAVAILABLE();
  }
  try {
    const vectors = await embedder.embed(texts.map((t) => buildChunkEmbeddingText(title, t)));
    if (vectors.length !== texts.length) throw new EmbeddingError("invalid_response");
    return { chunks: texts.map((content, i) => ({ content, embedding: JSON.stringify(vectors[i]) })), model: EMBEDDING_MODEL };
  } catch (error) {
    logEmbeddingError({ requestId: ctx.requestId, route, reason: error instanceof EmbeddingError ? error.kind : "unknown" });
    return EMBEDDING_UNAVAILABLE();
  }
}

function toWriteResponse(row: unknown, status: number): Response {
  if (!isObj(row) || !isStr(row.id) || !isStr(row.title) || !isStr(row.status) || !isStr(row.created_at) || !isStr(row.updated_at)) return DATA_UNAVAILABLE();
  return json(
    { id: row.id, title: row.title, status: row.status, categoryId: isStr(row.category_id) ? row.category_id : null, createdAt: row.created_at, updatedAt: row.updated_at },
    status,
  );
}

const fieldsOf = (input: WriteInput): Obj => ({
  ...(input.title === undefined ? {} : { title: input.title }),
  ...(input.contentMd === undefined ? {} : { content_md: input.contentMd }),
  ...(input.categoryId === undefined ? {} : { category_id: input.categoryId }),
  ...(input.status === undefined ? {} : { status: input.status }),
});

const create: Route = {
  method: "POST",
  path: "/api/articles",
  async handler(request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    const body = await readJsonBody(request, MAX_WRITE_BODY_BYTES);
    if (!body.ok) return body.response;
    const input = parseWriteInput(body.value, "create");
    if (!input) return BAD_REQUEST();

    const status = input.status ?? "draft";
    const contentMd = input.contentMd ?? "";
    let built: Chunks | null = null;
    if (status === "published") {
      const result = await buildChunks(ctx, "POST /api/articles", input.title!, contentMd);
      if (result instanceof Response) return result;
      built = result;
    }
    const saved = await services.data.rpc<unknown>(
      "save_article",
      {
        p_id: null,
        p_fields: fieldsOf({ ...input, contentMd, status }),
        p_tag_ids: input.tagIds ?? null,
        p_chunks: built?.chunks ?? null,
        p_embedding_model: built?.model ?? null,
      },
      ownerAuth(ctx),
    );
    if (!saved.ok) return failure(ctx, "POST /api/articles", saved);
    return toWriteResponse(saved.data, 201);
  },
};

const update: Route = {
  method: "PATCH",
  path: "/api/articles/:id",
  async handler(request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    const id = ctx.params.id ?? "";
    if (!UUID.test(id)) return NOT_FOUND();
    const body = await readJsonBody(request, MAX_WRITE_BODY_BYTES);
    if (!body.ok) return body.response;
    const input = parseWriteInput(body.value, "update");
    if (!input) return BAD_REQUEST();
    const route = "PATCH /api/articles/:id";

    // 目前狀態:決定要不要重新嵌入,以及嵌入用的標題(只改內文時請求裡沒有標題)。
    const current = await services.data.select<unknown>("articles", { id: `eq.${id}`, select: "title,content_md,status,updated_at" }, ownerAuth(ctx));
    if (!current.ok) return failure(ctx, route, current);
    const row = Array.isArray(current.data) ? current.data[0] : undefined;
    if (row === undefined) return NOT_FOUND();
    if (!isObj(row) || !isStr(row.title) || !isStr(row.content_md) || !isStr(row.status)) return DATA_UNAVAILABLE();

    // 並行控制:呼叫端帶了 updatedAt 就必須能比對(目前狀態的 updated_at 讀不到 → 502,不放行);不同 → 在嵌入(要花 AI 額度)與寫入之前就回 409。
    if (input.updatedAt !== undefined) {
      if (!isStr(row.updated_at)) return DATA_UNAVAILABLE();
      if (row.updated_at !== input.updatedAt) return STALE();
    }
    const title = input.title ?? row.title;
    const contentMd = input.contentMd ?? row.content_md;
    const status = input.status ?? row.status;
    // 發布時整批重算;已發布的文章只有標題或內文真的變了才重算;草稿不嵌入(也不動既有段落);只改標籤 / 分類不嵌入。
    const reembed =
      status === "published" && (row.status !== "published" || (input.title !== undefined && input.title !== row.title) || (input.contentMd !== undefined && input.contentMd !== row.content_md));
    let built: Chunks | null = null;
    if (reembed) {
      const result = await buildChunks(ctx, route, title, contentMd);
      if (result instanceof Response) return result;
      built = result;
    }
    const fields = fieldsOf(input);
    const saved = await services.data.rpc<unknown>(
      "save_article",
      {
        p_id: id,
        p_fields: Object.keys(fields).length > 0 ? fields : null,
        p_tag_ids: input.tagIds ?? null,
        p_chunks: built?.chunks ?? null,
        p_embedding_model: built?.model ?? null,
        // 資料庫在同一個交易內再比對一次(列鎖),涵蓋「預檢之後、寫入之前」的競態
        ...(input.updatedAt !== undefined ? { p_expected_updated_at: input.updatedAt } : {}),
      },
      ownerAuth(ctx),
    );
    if (!saved.ok) return failure(ctx, route, saved);
    return toWriteResponse(saved.data, 200);
  },
};

const remove: Route = {
  method: "DELETE",
  path: "/api/articles/:id",
  async handler(_request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    const id = ctx.params.id ?? "";
    if (!UUID.test(id)) return NOT_FOUND();
    const route = "DELETE /api/articles/:id";
    const auth = ownerAuth(ctx);
    // 附件的 Storage 物件不會隨 on delete cascade 消失:先讀物件鍵(失敗就不刪文章,免得留下找不到的孤兒物件),刪成功後才盡力清物件
    const attachments = await collectAttachmentPaths(services, auth, [id.toLowerCase()]);
    if (!attachments.ok) return failure(ctx, route, attachments);
    const result = await services.data.remove<unknown>("articles", { id: `eq.${id}` }, auth);
    if (!result.ok) return failure(ctx, route, result);
    if (!Array.isArray(result.data) || result.data.length === 0) return NOT_FOUND();
    await removeObjectsBestEffort(services, auth, attachments.paths, { requestId: ctx.requestId, route });
    return json({ deleted: true });
  },
};

export const articleWriteRoutes: readonly Route[] = [create, update, remove];
