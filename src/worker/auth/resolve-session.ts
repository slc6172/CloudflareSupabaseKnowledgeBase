import { COOKIE_NAMES, parseCookies } from "../http/cookies.ts";
import type { SecurityEvent } from "../http/log.ts";
import type { Services } from "../services.ts";
import { clearSessionCookies, issueSessionCookies } from "./session-cookies.ts";
import type { Session, SessionMode } from "./session.ts";
import type { AuthResult, SupabaseClient } from "../supabase/client.ts";

// 同一個 isolate 內,「同一個 refresh token」正在進行中的刷新只送一次,其餘並行請求共用結果。
// 為什麼:頁面載入時瀏覽器會並行送出 /api/session 與列表等請求,access token 一過期它們會同時帶著同一個 refresh token 來刷新;
// 每個各自向 Supabase 刷新會依賴它的「refresh token 重用容忍窗」(預設值未查證),窗外就會被判定重用 → 整個工作階段被撤銷 → 無端登出。
// 範圍刻意很窄:只合併「正在進行中」的(結果在刷新完成那一刻就丟棄,不快取),也只在同一個 supabase 用戶端(同一個 isolate)內有效;
// 跨 isolate 的並行仍靠 Supabase 的容忍窗,那是平台的事。以 refresh token 為鍵,值只在記憶體內、不進日誌。
const inflightRefresh = new WeakMap<object, Map<string, Promise<AuthResult>>>();
function refreshOnce(supabase: SupabaseClient, refreshToken: string): Promise<AuthResult> {
  let byToken = inflightRefresh.get(supabase);
  if (!byToken) {
    byToken = new Map();
    inflightRefresh.set(supabase, byToken);
  }
  const existing = byToken.get(refreshToken);
  if (existing) return existing;
  const pending = supabase.refreshSession(refreshToken).finally(() => byToken.delete(refreshToken));
  byToken.set(refreshToken, pending);
  return pending;
}

// 由請求的 cookie 解析出工作階段;必要時透明刷新(換發新 cookie)。規則:
// - 令牌「無效」(偽造 / 簽章或 issuer 不對 / 不是擁有者)→ 清除全部 cookie,記 jwt_invalid。
// - 令牌「過期」且有 refresh cookie(預設模式)→ 向 Supabase 刷新;被拒絕才清 cookie,上游暫時故障則保留 cookie。
// - 公用電腦(short)模式:從不刷新,而且超過 SESSION_SHORT_MINUTES 即失效(以令牌的 iat 判斷)。
//   mode cookie 可被竄改,竄改只能繞過 30 分鐘限制,仍受 JWT 本身到期約束(最多 1 小時)。
// - JWKS 抓不到 → 視為未登入但不清 cookie(上游問題,不是令牌的問題)。
export async function resolveSession(args: {
  request: Request;
  services: Services;
  setCookie: (name: string, header: string) => void;
  report: (event: SecurityEvent, reason: string) => void;
}): Promise<Session | null> {
  const { request, services, setCookie, report } = args;
  const { config, verifier, supabase, now } = services;
  const cookies = parseCookies(request.headers.get("cookie"));
  const accessToken = cookies[COOKIE_NAMES.access];
  const refreshToken = cookies[COOKIE_NAMES.refresh];
  if (!accessToken && !refreshToken) return null;

  const mode: SessionMode = cookies[COOKIE_NAMES.mode] === "short" ? "short" : "default";
  const clear = () => clearSessionCookies(setCookie);

  if (accessToken) {
    const verified = await verifier.verify(accessToken);
    if (verified.ok) {
      if (verified.claims.sub !== config.ownerUserId) {
        report("jwt_invalid", "not_owner");
        clear();
        return null;
      }
      if (mode === "short" && now() / 1000 - verified.claims.iat > config.sessionShortMinutes * 60) {
        clear();
        return null;
      }
      return { userId: verified.claims.sub, expiresAt: verified.claims.exp, mode, accessToken };
    }
    if (verified.reason === "invalid") {
      report("jwt_invalid", "invalid");
      clear();
      return null;
    }
    if (verified.reason === "jwks_unavailable") {
      report("auth_upstream_error", "jwks_unavailable");
      return null;
    }
    // expired → 往下走刷新
  }

  if (mode === "short" || !refreshToken) {
    clear();
    return null;
  }

  const refreshed = await refreshOnce(supabase, refreshToken);
  if (!refreshed.ok) {
    if (refreshed.reason === "invalid_credentials") {
      clear();
    } else {
      report("auth_upstream_error", `refresh_${refreshed.reason}`);
    }
    return null;
  }
  const verified = await verifier.verify(refreshed.session.accessToken);
  if (!verified.ok && verified.reason === "jwks_unavailable") {
    report("auth_upstream_error", "jwks_unavailable");
    return null;
  }
  if (!verified.ok || verified.claims.sub !== config.ownerUserId) {
    report("jwt_invalid", verified.ok ? "not_owner" : "invalid");
    clear();
    return null;
  }
  issueSessionCookies(setCookie, refreshed.session, "default", config);
  return { userId: verified.claims.sub, expiresAt: verified.claims.exp, mode: "default", accessToken: refreshed.session.accessToken };
}
