import { readJsonBody } from "../http/body.ts";
import { buildChunkEmbeddingText, exceedsChunkLimit, splitIntoChunks } from "../embedding/chunking.ts";
import { EMBEDDING_MODEL } from "../embedding/constants.ts";
import { EmbeddingError } from "../embedding/workers-ai.ts";
import { logDataError, logEmbeddingError, logSecurityEvent } from "../http/log.ts";
import { errorResponse, json } from "../http/response.ts";
import type { RequestContext, Route } from "../http/router.ts";
import type { DataAuth } from "../supabase/data.ts";
import { UUID, isObj, ownerAuth, BAD_REQUEST } from "./common.ts";

// 重建向量:在 Worker 內分批執行,不是 Edge Function。
// 流程:取一批待重建的文章 → 切段 → 全部段落合併嵌入 → 逐篇以 replace_article_chunks 單一交易寫回。
// 每批上限:20 篇、60 段。免費方案單次請求最多 50 個子請求;最壞情況 = 取清單 1 + 額度 1 + AI ⌈60/20⌉ 3 + 寫回 20 + 計數 1 = 26,
// 其餘留給驗證與限流。60 段同時是 CPU 時間的保守界線(免費方案一般請求的 CPU 上限未查證,見票內 HITL)。
// 一批至少處理 1 篇(單篇最多 40 段,放得下)。
const BATCH_ARTICLES = 20;
const BATCH_CHUNKS = 60;
const MAX_BODY_BYTES = 1024;
const ROUTE = "POST /api/admin/reindex";
const EMBEDDING_UNAVAILABLE = () => errorResponse(502, "embedding_unavailable", "AI 向量服務暫時無法使用,稍後再按「重建向量」會從上次中斷的地方繼續");
const EMBEDDING_QUOTA_EXCEEDED = () => errorResponse(429, "embedding_quota_exceeded", "今日的向量額度已用完,明天再繼續重建");
const SCHEMA_MIGRATION_REQUIRED = () =>
  errorResponse(409, "schema_migration_required", "向量服務回應的形狀或維度不符;若剛換了嵌入模型,需要 schema 遷移(維度不同的模型工具處理不了)");

// 只接受白名單欄位 { after?: uuid }:未知欄位一律 400(模型、批量、狀態都不是呼叫端可以指定的)。
function parseInput(value: unknown): { after: string | null } | null {
  if (!isObj(value)) return null;
  if (Object.keys(value).some((k) => k !== "after")) return null;
  if (!("after" in value) || value.after === null) return { after: null };
  return typeof value.after === "string" && UUID.test(value.after) ? { after: value.after } : null;
}

interface PendingArticle {
  id: string;
  title: string;
  content_md: string;
  updated_at: string;
}

// 不信任資料層的回應形狀:任何一列不合格就整批當作資料服務異常(502),不往下切段 / 嵌入 / 寫回
function isPendingArticle(v: unknown): v is PendingArticle {
  return isObj(v) && typeof v.id === "string" && UUID.test(v.id) && typeof v.title === "string" && typeof v.content_md === "string" && typeof v.updated_at === "string" && v.updated_at !== "";
}

const reindex: Route = {
  method: "POST",
  path: "/api/admin/reindex",
  async handler(request, ctx) {
    const services = ctx.services;
    if (!services) return errorResponse(503, "server_misconfigured", "服務尚未設定完成");
    const body = await readJsonBody(request, MAX_BODY_BYTES);
    if (!body.ok) return body.response;
    const input = parseInput(body.value);
    if (!input) return BAD_REQUEST();
    const auth = ownerAuth(ctx);
    const progress = async (processed: number, skipped: number, failed: number, next: string | null) => {
      const pending = await services.data.rpc<number>("count_articles_needing_reindex", { p_model: EMBEDDING_MODEL }, auth);
      return { processed, skipped, failed, pending: pending.ok && typeof pending.data === "number" ? pending.data : null, next };
    };

    const listed = await services.data.rpc<PendingArticle[]>("articles_needing_reindex", { p_model: EMBEDDING_MODEL, p_limit: BATCH_ARTICLES, p_after: input.after }, auth);
    if (!listed.ok || !Array.isArray(listed.data) || !listed.data.every(isPendingArticle)) return errorResponse(502, "data_unavailable", "資料服務暫時無法使用");
    const fetched = listed.data;

    // 依序收進這批,直到再加一篇會超過段數上限(第一篇一定收)。過長的文章(> 40 段,理論上發布時就被擋下)直接算失敗,不嵌入。
    const articles: PendingArticle[] = [];
    const chunked: string[][] = [];
    let total = 0;
    let failed = 0;
    let handled = 0; // 這批已「處理或判定」的文章數(游標往前推到這裡)
    for (const a of fetched) {
      const parts = splitIntoChunks(a.content_md);
      if (exceedsChunkLimit(parts)) {
        failed += 1;
        logDataError({ requestId: ctx.requestId, route: ROUTE, reason: "content_too_long" });
        handled += 1;
        continue;
      }
      if (articles.length > 0 && total + parts.length > BATCH_CHUNKS) break;
      articles.push(a);
      chunked.push(parts);
      total += parts.length;
      handled += 1;
    }
    const next = handled < fetched.length || fetched.length === BATCH_ARTICLES ? fetched[handled - 1]!.id : null;
    if (articles.length === 0) return json(await progress(0, 0, failed, next));

    const texts = articles.flatMap((a, i) => chunked[i]!.map((c) => buildChunkEmbeddingText(a.title, c)));
    // 沒有 AI binding:沒有東西可嵌入,也就不扣額度
    if (!services.embedder) {
      logEmbeddingError({ requestId: ctx.requestId, route: ROUTE, reason: "not_configured" });
      return EMBEDDING_UNAVAILABLE();
    }
    // 擁有者每日額度(以段數計):在呼叫 AI 之前計數;Limiter 不可用 → fail closed
    try {
      if ((await services.embedQuota.hitOwnerDaily(texts.length)) > services.config.ownerEmbedDailySoftLimit) {
        logSecurityEvent({ event: "quota_exhausted", requestId: ctx.requestId, route: ROUTE, reason: "owner_daily" });
        return EMBEDDING_QUOTA_EXCEEDED();
      }
    } catch {
      logEmbeddingError({ requestId: ctx.requestId, route: ROUTE, reason: "limiter_unavailable" });
      return EMBEDDING_UNAVAILABLE();
    }
    // 嵌入一定發生在任何寫回之前:失敗時資料庫完全沒被動到
    let vectors: number[][];
    try {
      vectors = await services.embedder.embed(texts);
      if (vectors.length !== texts.length) throw new EmbeddingError("invalid_response");
    } catch (error) {
      const kind = error instanceof EmbeddingError ? error.kind : "unknown";
      logEmbeddingError({ requestId: ctx.requestId, route: ROUTE, reason: kind });
      return kind === "invalid_response" ? SCHEMA_MIGRATION_REQUIRED() : EMBEDDING_UNAVAILABLE();
    }

    // 逐篇寫回(各自是單一交易);一篇失敗不影響其他篇,該篇維持原狀、仍在待重建清單裡
    let offset = 0;
    let processed = 0;
    let skipped = 0;
    for (const [i, a] of articles.entries()) {
      const chunks = chunked[i]!.map((content, k) => ({ content, embedding: JSON.stringify(vectors[offset + k]) }));
      offset += chunks.length;
      const written = await services.data.rpc<boolean>("replace_article_chunks", { p_article_id: a.id, p_expected_updated_at: a.updated_at, p_chunks: chunks, p_model: EMBEDDING_MODEL }, auth);
      if (!written.ok) {
        failed += 1;
        logDataError({ requestId: ctx.requestId, route: ROUTE, reason: written.reason });
      } else if (written.data === true) {
        processed += 1;
      } else {
        skipped += 1; // 嵌入期間文章被改過:那次儲存已用新內容重算,不需要也不能用舊內容蓋掉
      }
    }
    return json(await progress(processed, skipped, failed, next));
  },
};

export const reindexRoutes: readonly Route[] = [reindex];
