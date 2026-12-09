import { readJsonBody } from "../http/body.ts";
import { buildExcerpt, buildPrompt, trimHistory, type HistoryTurn, type PromptSource, type Retrieved } from "../ai/rag.ts";
import { logAiError, logDataError } from "../http/log.ts";
import { noteUsage } from "../http/usage-notes.ts";
import { errorResponse, json } from "../http/response.ts";
import type { RequestContext, Route } from "../http/router.ts";
import { FULL_TEXT_MIN_SIMILARITY, SEMANTIC_MAX_DISTANCE } from "../search/constants.ts";
import { resolveQueryVector } from "../search/query-vector.ts";
import type { DataAuth } from "../supabase/data.ts";
import { isObj, ownerAuth, DATA_UNAVAILABLE, BAD_REQUEST } from "./common.ts";

// AI 問答(僅擁有者;存取等級由 access-list.ts 登記,handler 內不自己檢查登入)。
// 請求只認 question 與 history 兩個欄位:檢索範圍(只搜已發布)、篇數、節錄長度、模型都是伺服器端固定值,請求夾帶的一律 400。

const MAX_BODY_BYTES = 256 * 1024;
/** 前端帶回的歷史最多幾輪(伺服器端還會依字數截斷;這裡只是擋掉不合理的請求) */
export const MAX_HISTORY_TURNS = 50;

const ROUTE = "POST /api/ask";
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
function toRetrieved(v: unknown): Retrieved | null {
  if (!isObj(v) || typeof v.id !== "string" || typeof v.title !== "string") return null;
  const index = v.best_chunk_index;
  return {
    id: v.id,
    title: v.title,
    categoryName: str(v.category_name),
    chunkIndex: typeof index === "number" && Number.isInteger(index) && index >= 0 ? index : null,
    chunkContent: str(v.best_chunk_content),
    lead: str(v.lead_content),
  };
}
const GEMINI_FAILURES = {
  quota: () => errorResponse(429, "ai_quota_exhausted", "AI 額度已用完,請稍後再試"),
  timeout: () => errorResponse(504, "ai_timeout", "AI 回應逾時,請再試一次"),
  upstream: () => errorResponse(502, "ai_unavailable", "AI 服務暫時無法使用"),
  empty: () => errorResponse(502, "ai_empty", "AI 沒有產生回答,請換個問法再試"),
} as const;

type Parsed = { ok: true; question: string; history: HistoryTurn[] } | { ok: false; response: Response };

function parseHistory(value: unknown): HistoryTurn[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_HISTORY_TURNS) return null;
  const turns: HistoryTurn[] = [];
  for (const item of value) {
    if (!isObj(item) || Object.keys(item).some((k) => k !== "question" && k !== "answer")) return null;
    if (typeof item.question !== "string" || typeof item.answer !== "string") return null;
    turns.push({ question: item.question, answer: item.answer });
  }
  return turns;
}

function parseBody(value: unknown, queryMaxChars: number): Parsed {
  if (!isObj(value) || Object.keys(value).some((k) => k !== "question" && k !== "history")) return { ok: false, response: BAD_REQUEST() };
  if (typeof value.question !== "string") return { ok: false, response: BAD_REQUEST() };
  const question = value.question.trim();
  if (question === "") return { ok: false, response: BAD_REQUEST() };
  if ([...question].length > queryMaxChars) return { ok: false, response: errorResponse(400, "query_too_long", `問題最多 ${queryMaxChars} 字`) };
  const history = parseHistory(value.history);
  if (history === null) return { ok: false, response: BAD_REQUEST() };
  return { ok: true, question, history };
}

const ask: Route = {
  method: "POST",
  path: "/api/ask",
  async handler(request, ctx) {
    const services = ctx.services;
    if (!services) return errorResponse(503, "server_misconfigured", "服務尚未設定完成");
    if (!services.gemini) return errorResponse(503, "ai_not_configured", "AI 問答尚未設定完成");
    const body = await readJsonBody(request, MAX_BODY_BYTES);
    if (!body.ok) return body.response;
    const parsed = parseBody(body.value, services.config.queryMaxChars);
    if (!parsed.ok) return parsed.response;

    const vector = await resolveQueryVector({ ctx, services, request, route: ROUTE, query: parsed.question });
    // 沒有查詢向量就不回答:不降級成純關鍵字檢索(關鍵字結果缺少語意把關,不該拿去餵 LLM)。原因已由 resolveQueryVector 記錄。
    if (!vector.ok) return errorResponse(503, "ai_retrieval_unavailable", "目前無法檢索文章(額度用完或服務忙碌),請稍後再試");
    const retrieved = await services.data.rpc<unknown>(
      "hybrid_search_articles",
      {
        p_query: parsed.question,
        p_embedding: JSON.stringify(vector.vector),
        p_match_count: services.config.ragMatchCount,
        p_max_distance: SEMANTIC_MAX_DISTANCE,
        p_min_similarity: FULL_TEXT_MIN_SIMILARITY,
        p_only_published: true,
        p_lead_chars: services.config.ragExcerptMaxChars,
      },
      ownerAuth(ctx),
    );
    if (!retrieved.ok) {
      logDataError({ requestId: ctx.requestId, route: ROUTE, reason: retrieved.reason });
      return DATA_UNAVAILABLE();
    }
    const hits = Array.isArray(retrieved.data) ? retrieved.data.map(toRetrieved) : null;
    if (hits === null || hits.some((h) => h === null)) {
      logDataError({ requestId: ctx.requestId, route: ROUTE, reason: "invalid_shape" });
      return DATA_UNAVAILABLE();
    }

    // 只有「有節錄可送」的文章才進提示詞,也只有它們會列為來源
    const used: Array<{ hit: Retrieved; source: PromptSource }> = [];
    for (const hit of hits as Retrieved[]) {
      const excerpt = buildExcerpt(hit, services.config.ragExcerptMaxChars);
      if (excerpt) used.push({ hit, source: { title: hit.title, categoryName: hit.categoryName, excerpt } });
    }
    if (used.length === 0) return json({ answer: null, noRelevantArticles: true, sources: [] });

    const prompt = buildPrompt({ question: parsed.question, history: trimHistory(parsed.history, services.config.ragHistoryMaxChars), sources: used.map((u) => u.source) });
    noteUsage(ctx.requestId, "ask"); // 今日 AI 問答次數(用量頁):只在真的呼叫 Gemini 時計,成功或失敗都算(額度已被消耗)
    const generated = await services.gemini.generate(prompt);
    if (!generated.ok) {
      logAiError({ requestId: ctx.requestId, route: ROUTE, reason: generated.reason, ...(generated.status === undefined ? {} : { status: generated.status }) });
      return GEMINI_FAILURES[generated.reason]();
    }
    return json({ answer: generated.text, sources: used.map(({ hit }) => ({ id: hit.id, title: hit.title, categoryName: hit.categoryName })) });
  },
};

export const askRoutes: readonly Route[] = [ask];
