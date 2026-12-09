import type { Session } from "../auth/session.ts";
import type { Services } from "../services.ts";

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface RequestContext {
  requestId: string;
  /** 由 app 在進入 handler 之前解析好;未登入為 null */
  session: Session | null;
  /** 設定不合法時為 null */
  services: Services | null;
  /** 路徑參數(路由樣板中的 :name),已 URL 解碼;handler 必須自己驗證格式 */
  params: Record<string, string>;
  /** 這次請求與邊緣快取的關係(請求日誌的 cache 欄位):hit = 命中;miss = 有查快取但沒命中;bypass = 根本沒走快取(已登入、關閉、非 GET、不是快取路由) */
  cache: "hit" | "miss" | "bypass";
  /** 設定要回給瀏覽器的 cookie(同名後寫的覆蓋先寫的) */
  setCookie(name: string, header: string): void;
}

export interface Route {
  method: Method;
  path: string;
  handler: (request: Request, ctx: RequestContext) => Response | Promise<Response>;
}

export type Match =
  | { kind: "matched"; route: Route; routeKey: string; params: Record<string, string> }
  | { kind: "not_found"; routeKey: "unmatched" }
  // routeKey 取自路由表(靜態路徑),不是使用者輸入,可安全進日誌
  | { kind: "method_not_allowed"; allow: string; routeKey: string };

// 路徑樣板:`/api/articles/:id`。每個 :name 比對恰好一個非空段落(並做 URL 解碼);段落數必須相同。
// 壞掉的 URL 編碼視為不比對(404),不丟例外。
function matchPath(pattern: string, pathname: string): Record<string, string> | null {
  const want = pattern.split("/");
  const got = pathname.split("/");
  if (want.length !== got.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i++) {
    const expected = want[i]!;
    const actual = got[i]!;
    if (expected.startsWith(":")) {
      if (actual === "") return null;
      try {
        params[expected.slice(1)] = decodeURIComponent(actual);
      } catch {
        return null;
      }
    } else if (expected !== actual) {
      return null;
    }
  }
  return params;
}

const staticSegments = (pattern: string) => pattern.split("/").filter((s) => !s.startsWith(":")).length;

// 方法白名單:只有路由表登記過的 (方法, 路徑樣板) 才會被處理;HEAD 只對有 GET 的路徑開放。
// 靜態路徑優先於參數路徑(靜態段落越多越優先)。routeKey 一律用「樣板」,實際的參數值(例如 id)不會進日誌。
// 沒有任何 CORS 處理:API 僅限同源,OPTIONS 一律 405。
export function matchRoute(routes: readonly Route[], request: Request): Match {
  const { pathname } = new URL(request.url);
  const onPath = routes.flatMap((route) => {
    const params = matchPath(route.path, pathname);
    return params ? [{ route, params }] : [];
  });
  if (onPath.length === 0) return { kind: "not_found", routeKey: "unmatched" };

  const effectiveMethod = request.method === "HEAD" ? "GET" : request.method;
  const candidates = onPath
    .filter((c) => c.route.method === effectiveMethod)
    .sort((a, b) => staticSegments(b.route.path) - staticSegments(a.route.path));
  const best = candidates[0];
  if (best) return { kind: "matched", route: best.route, routeKey: `${best.route.method} ${best.route.path}`, params: best.params };

  const allow = [...new Set(onPath.flatMap((c) => (c.route.method === "GET" ? ["GET", "HEAD"] : [c.route.method])))];
  // 405 的標籤也用樣板:同一個樣板下,不同的實際路徑共用一個標籤
  return { kind: "method_not_allowed", allow: allow.join(", "), routeKey: `* ${onPath[0]!.route.path}` };
}
