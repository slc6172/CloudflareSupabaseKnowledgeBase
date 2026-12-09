import { cachedAnonymousGet } from "../http/cache.ts";
import { logDataError } from "../http/log.ts";
import { errorResponse, json } from "../http/response.ts";
import type { RequestContext, Route } from "../http/router.ts";
import { RELATED_MATCH_COUNT, RELATED_MAX_DISTANCE } from "../search/constants.ts";
import type { DataAuth } from "../supabase/data.ts";
import { toSummary } from "./articles.ts";
import { UUID, authFor } from "./common.ts";

// 相關文章(詳情頁底部):以兩篇文章所有段落兩兩距離的最小值排序,只推薦已發布文章。
// 公開;匿名走邊緣快取、已登入繞過;筆數與距離門檻是伺服器端固定值(請求夾帶的一律無效);
// 來源文章不存在 / 不可見(草稿)/ 沒有段落 → 空陣列(不洩漏文章是否存在);公開回應不含距離。
const ROUTE = "GET /api/articles/:id/related";

const related: Route = {
  method: "GET",
  path: "/api/articles/:id/related",
  handler(request, ctx) {
    const services = ctx.services;
    if (!services) return errorResponse(503, "server_misconfigured", "服務尚未設定完成");
    const id = ctx.params.id ?? "";
    if (!UUID.test(id)) return errorResponse(404, "not_found", "找不到這篇文章");
    return cachedAnonymousGet({
      request,
      ctx,
      ttlSeconds: services.config.publicCacheTtlSeconds,
      produce: async () => {
        const result = await services.data.rpc<unknown>(
          "related_articles",
          { p_article_id: id, p_match_count: RELATED_MATCH_COUNT, p_max_distance: RELATED_MAX_DISTANCE },
          authFor(ctx),
        );
        if (!result.ok) {
          if (result.reason === "bad_request") return errorResponse(400, "bad_request", "請求內容不正確");
          logDataError({ requestId: ctx.requestId, route: ROUTE, reason: result.reason });
          return errorResponse(502, "data_unavailable", "資料服務暫時無法使用");
        }
        if (!Array.isArray(result.data)) return errorResponse(502, "data_unavailable", "資料服務暫時無法使用");
        const items = result.data.map(toSummary);
        if (items.some((item) => item === null)) return errorResponse(502, "data_unavailable", "資料服務暫時無法使用");
        return json({ items });
      },
    });
  },
};

export const relatedRoutes: readonly Route[] = [related];
