import { logDataError } from "../http/log.ts";
import { errorResponse, json } from "../http/response.ts";
import type { RequestContext, Route } from "../http/router.ts";
import { FULL_TEXT_MIN_SIMILARITY, SEARCH_MATCH_COUNT, SEMANTIC_MAX_DISTANCE } from "../search/constants.ts";
import { resolveQueryVector } from "../search/query-vector.ts";
import type { DataAuth } from "../supabase/data.ts";
import { toSummary } from "./articles.ts";
import { UUID, authFor, BAD_REQUEST, isObj, isStr } from "./common.ts";

// 公開的混合搜尋(關鍵字 + 語意)。只認 q 與 tags 兩個參數與 X-Turnstile-Token 標頭:
// 門檻、筆數、向量、降級旗標都是伺服器端固定值,請求夾帶的一律無效。
// 降級時(額度、限流、AI 失敗)仍回關鍵字結果,並以 degraded 告訴前端原因。
const MAX_TAGS = 10;
const DEBUG_NEAREST = 15;

// 擁有者的檢索診斷(?debug=1):看得到「真實的語意距離」,才能用自己的資料決定 SEMANTIC_MAX_DISTANCE(校準方法見 docs/retrieval-eval.md)。
// 只有擁有者(有 session)才會處理這個參數;訪客帶了完全忽略(不多發 RPC、回應也沒有 debug),所以距離與全部文章的排名不會外洩給公開。
// 作法:用同一個查詢向量,再呼叫一次「距離門檻全開」(p_max_distance = 2、關鍵字相似度門檻 = 1 → 只剩子字串命中)的 RPC,取有語意距離的文章由近到遠。
interface Diagnostics {
  semantic: boolean;
  degraded?: string;
  semanticMaxDistance: number;
  fullTextMinSimilarity: number;
  nearest: Array<{ id: string; title: string; distance: number; passes: boolean }>;
  error?: "unavailable";
}
const ROUTE = "GET /api/search";


async function diagnose(args: { services: NonNullable<RequestContext["services"]>; ctx: RequestContext; vector: Awaited<ReturnType<typeof resolveQueryVector>>; query: string; tagIds: string[] }): Promise<Diagnostics> {
  const { services, ctx, vector, query, tagIds } = args;
  const base = { semanticMaxDistance: SEMANTIC_MAX_DISTANCE, fullTextMinSimilarity: FULL_TEXT_MIN_SIMILARITY };
  if (!vector.ok) return { semantic: false, degraded: vector.degraded, ...base, nearest: [] };
  try {
    const wide = await services.data.rpc<unknown>(
      "hybrid_search_articles",
      { p_query: query, p_embedding: JSON.stringify(vector.vector), p_match_count: 30, p_tag_ids: tagIds.length > 0 ? tagIds : null, p_max_distance: 2, p_min_similarity: 1 },
      authFor(ctx),
    );
    if (!wide.ok || !Array.isArray(wide.data)) return { semantic: true, ...base, nearest: [], error: "unavailable" };
    const nearest = wide.data
      .filter((r): r is Record<string, unknown> => isObj(r) && isStr(r.id) && isStr(r.title) && typeof r.semantic_distance === "number")
      .map((r) => ({ id: r.id as string, title: r.title as string, distance: r.semantic_distance as number }))
      .sort((a, b) => a.distance - b.distance)
      .slice(0, DEBUG_NEAREST)
      .map((r) => ({ ...r, passes: r.distance < SEMANTIC_MAX_DISTANCE })); // 與資料庫相同:小於才算
    return { semantic: true, ...base, nearest };
  } catch {
    return { semantic: true, ...base, nearest: [], error: "unavailable" }; // 診斷失敗不影響正常搜尋;只給固定的類別,不帶上游訊息
  }
}

const search: Route = {
  method: "GET",
  path: "/api/search",
  async handler(request, ctx) {
    const services = ctx.services;
    if (!services) return errorResponse(503, "server_misconfigured", "服務尚未設定完成");
    const url = new URL(request.url);

    const query = (url.searchParams.get("q") ?? "").trim();
    if (query === "") return BAD_REQUEST();
    if ([...query].length > services.config.queryMaxChars) return errorResponse(400, "query_too_long", `查詢最多 ${services.config.queryMaxChars} 字`);

    const rawTags = (url.searchParams.get("tags") ?? "").split(",").map((t) => t.trim()).filter((t) => t !== "");
    if (rawTags.length > MAX_TAGS || !rawTags.every((t) => UUID.test(t))) return BAD_REQUEST();
    const tagIds = [...new Set(rawTags)];

    const vector = await resolveQueryVector({ ctx, services, request, route: ROUTE, query });
    const wantsDebug = ctx.session !== null && url.searchParams.get("debug") === "1";

    const result = await services.data.rpc<unknown>(
      "hybrid_search_articles",
      {
        p_query: query,
        p_embedding: vector.ok ? JSON.stringify(vector.vector) : null,
        p_match_count: SEARCH_MATCH_COUNT,
        p_tag_ids: tagIds.length > 0 ? tagIds : null,
        p_max_distance: SEMANTIC_MAX_DISTANCE,
        p_min_similarity: FULL_TEXT_MIN_SIMILARITY,
      },
      authFor(ctx),
    );
    if (!result.ok) {
      if (result.reason === "bad_request") return BAD_REQUEST();
      logDataError({ requestId: ctx.requestId, route: ROUTE, reason: result.reason });
      return errorResponse(502, "data_unavailable", "資料服務暫時無法使用");
    }
    if (!Array.isArray(result.data)) return errorResponse(502, "data_unavailable", "資料服務暫時無法使用");
    // 公開回應只有摘要欄位:最接近的段落與距離(best_chunk_*、semantic_distance)不外露
    const items = result.data.map(toSummary);
    if (items.some((item) => item === null)) return errorResponse(502, "data_unavailable", "資料服務暫時無法使用");
    const debug = wantsDebug ? await diagnose({ services, ctx, vector, query, tagIds }) : null;
    const extra = debug ? { debug } : {};
    if (vector.ok) return json({ items, semantic: true, ...extra });
    // challenge:附上 Turnstile 的 site key(公開值),前端才知道怎麼顯示小工具
    return json(vector.degraded === "challenge" ? { items, semantic: false, degraded: "challenge", siteKey: services.config.turnstileSiteKey, ...extra } : { items, semantic: false, degraded: vector.degraded, ...extra });
  },
};

export const searchRoutes: readonly Route[] = [search];
