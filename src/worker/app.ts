import { resolveSession } from "./auth/resolve-session.ts";
import { assertRoutesRegistered, type AccessList } from "./http/access.ts";
import { logRateLimitUnavailable, logRequest, logSecurityEvent, logUnhandledError, type RequestLog } from "./http/log.ts";
import { matchRoute, type RequestContext, type Route } from "./http/router.ts";
import { errorResponse } from "./http/response.ts";
import { withSecurityHeaders } from "./http/security-headers.ts";
import { beginUsageNotes, endUsageNotes, type UsageItem } from "./http/usage-notes.ts";
import type { Services, ServicesResult } from "./services.ts";

// 所有非 GET / HEAD 請求都要有 X-KB-CSRF: 1,且 Origin 與部署主機一致(沒有 Origin 也拒絕)。
// API 不送任何 CORS 標頭,所以跨站頁面連預檢都過不了;這裡是第二道防線。
function csrfAccepted(request: Request): boolean {
  if (request.headers.get("x-kb-csrf") !== "1") return false;
  const origin = request.headers.get("origin");
  return origin !== null && origin === new URL(request.url).origin;
}

// 粗略的每 IP 限流(Workers Rate Limiting binding)。鍵是 IP 的加鹽雜湊。
// binding 故障 → 放行並記錄:這只是保護額度與可用性的第一層,不是安全閘門(登入另有精確的失敗計數)。
async function checkRateLimit(services: Services, request: Request, requestId: string, route: string): Promise<RequestLog["rateLimit"]> {
  try {
    const key = await services.ipHash(request.headers.get("cf-connecting-ip")?.trim() || undefined);
    if (await services.rateLimit(key)) return "ok";
    logSecurityEvent({ event: "rate_limited", requestId, route });
    return "limited";
  } catch {
    logRateLimitUnavailable({ requestId, route });
    return "unavailable";
  }
}

// 組裝點:路由比對 → CSRF → 處理 → 請求日誌 → 安全標頭。
// getServices 由外部注入(測試給假實作;正式環境由 index.ts 以 env 組出來)。
/** Workers 的 ExecutionContext 中 app 用得到的部分 */
export interface BackgroundContext {
  waitUntil(promise: Promise<unknown>): void;
}

// 用量計數(用量與健康頁):請求結束後以 waitUntil 寫進 Limiter DO,不阻塞回應。
// 盡力而為的觀測資料:任何失敗都在這裡吞掉,絕不影響請求(也不能讓 waitUntil 的工作 reject)。
function recordUsage(services: Services | null, items: UsageItem[], exec: BackgroundContext | undefined): void {
  const usage = services?.usage;
  if (!usage || !exec || items.length === 0) return;
  const record = async (item: UsageItem): Promise<void> => {
    try {
      if (item === "ask") await usage.recordAsk();
      else await usage.recordEvent(item);
    } catch {
      // 用量頁會以快照的失敗顯示「Limiter 不可用」
    }
  };
  exec.waitUntil(Promise.all(items.map(record)).then(() => undefined));
}

export function createApp(
  routes: readonly Route[],
  accessList: AccessList,
  getServices: (env: unknown) => ServicesResult = () => ({ ok: false }),
) {
  assertRoutesRegistered(routes, accessList);

  return async function fetch(request: Request, env?: unknown, exec?: BackgroundContext): Promise<Response> {
    const startedAt = Date.now();
    const requestId = crypto.randomUUID();
    const cookies = new Map<string, string>();
    const servicesResult = getServices(env);
    const services: Services | null = servicesResult.ok ? servicesResult.services : null;
    beginUsageNotes(requestId);
    try {
      const ctx: RequestContext = {
        requestId,
        session: null,
        services,
        params: {},
        cache: "bypass",
        setCookie: (name, header) => void cookies.set(name, header),
      };

      const match = matchRoute(routes, request);
      let response: Response;
      let error: unknown;
      let rateLimit: RequestLog["rateLimit"] = "none";
      if (match.kind === "not_found") {
        response = errorResponse(404, "not_found", "找不到資源");
      } else if (match.kind === "method_not_allowed") {
        response = errorResponse(405, "method_not_allowed", "不支援的方法", { allow: match.allow });
      } else if (services && (rateLimit = await checkRateLimit(services, request, ctx.requestId, match.routeKey)) === "limited") {
        // 先於 CSRF、工作階段、資料庫:超量的請求不消耗任何下游資源
        response = errorResponse(429, "rate_limited", "請求太頻繁,請稍後再試", { "retry-after": "60" });
      } else if (request.method !== "GET" && request.method !== "HEAD" && !csrfAccepted(request)) {
        logSecurityEvent({ event: "csrf_rejected", requestId, route: match.routeKey });
        response = errorResponse(403, "csrf_rejected", "請求被拒絕");
      } else {
        ctx.params = match.params;
        try {
          if (services) {
            ctx.session = await resolveSession({
              request,
              services,
              setCookie: ctx.setCookie,
              report: (event, reason) => logSecurityEvent({ event, requestId, route: match.routeKey, reason }),
            });
          }
          if (accessList[match.routeKey] === "owner" && ctx.session === null) {
            // 設定不合法時沒有人能通過驗證 → 503,而不是誤導成「請登入」
            response = services
              ? errorResponse(401, "unauthorized", "請先登入")
              : errorResponse(503, "server_misconfigured", "伺服器設定不完整,請聯絡管理員");
          } else {
            response = await match.route.handler(request, ctx);
          }
        } catch (e) {
          error = e;
          response = errorResponse(500, "internal_error", "發生未預期的錯誤,請稍後再試");
        }
      }
      if (error !== undefined) logUnhandledError({ requestId, route: match.routeKey, error });

      // API 回應預設不快取;之後需要快取的匿名 GET 由各自的路由明確覆寫。
      if (!response.headers.has("cache-control")) response.headers.set("cache-control", "no-store");
      response.headers.set("x-request-id", requestId);
      for (const header of cookies.values()) response.headers.append("set-cookie", header);

      logRequest({
        ts: new Date(startedAt).toISOString(),
        requestId,
        route: match.routeKey,
        method: request.method,
        status: response.status,
        latencyMs: Date.now() - startedAt,
        authenticated: ctx.session !== null,
        cache: ctx.cache,
        rateLimit,
      });
      // 設定不合法(services 為 null)時不放行任何額外來源:connect-src 維持只有 'self'
      return withSecurityHeaders(response, { supabaseOrigin: services?.config.supabaseUrl ?? null });
    } finally {
      // 即使處理過程丟出例外也一定清除暫存;事件在請求結束後才寫入
      recordUsage(services, endUsageNotes(requestId), exec);
    }
  };
}
