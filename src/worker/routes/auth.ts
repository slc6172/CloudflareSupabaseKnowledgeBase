import { clearSessionCookies, issueSessionCookies } from "../auth/session-cookies.ts";
import { readJsonBody } from "../http/body.ts";
import { logSecurityEvent } from "../http/log.ts";
import { errorResponse, json } from "../http/response.ts";
import type { Route } from "../http/router.ts";
import type { Services } from "../services.ts";

const MAX_LOGIN_BODY_BYTES = 4096;
const MAX_EMAIL = 254;
const MAX_PASSWORD = 1024;

const INVALID_CREDENTIALS = () => errorResponse(401, "invalid_credentials", "電子郵件或密碼錯誤");
const AUTH_UNAVAILABLE = () => errorResponse(502, "auth_unavailable", "登入服務暫時無法使用,請稍後再試");
const MISCONFIGURED = () => errorResponse(503, "server_misconfigured", "伺服器設定不完整,請聯絡管理員");
const CHALLENGE_REQUIRED = () => errorResponse(401, "challenge_required", "請先完成人機驗證");
const CHALLENGE_FAILED = () => errorResponse(401, "challenge_failed", "人機驗證未通過,請重試");
const CHALLENGE_UNAVAILABLE = () => errorResponse(502, "challenge_unavailable", "驗證服務暫時無法使用,請稍後再試");

// 這個 IP 在視窗內的失敗次數達到門檻 → 要求 Turnstile。
// Limiter 讀不到(丟例外)→ 一律視為需要:防護 fail closed;登入本身仍可進行(帶有效令牌即可),所以不會鎖死擁有者。
async function challengeRequired(services: Services, ipKey: string): Promise<boolean> {
  try {
    return (await services.throttle.failures(ipKey)) >= services.config.loginTurnstileAfterFailures;
  } catch {
    return true;
  }
}

// 計數器的寫入失敗不應該影響登入的回應(Limiter 可能暫時不可用)。
const safely = async (action: () => Promise<unknown>) => {
  try {
    await action();
  } catch {
    // Limiter 不可用:忽略
  }
};

function parseLogin(value: unknown): { email: string; password: string; publicComputer: boolean; turnstileToken?: string } | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { email, password, publicComputer, turnstileToken } = value as Record<string, unknown>;
  if (turnstileToken !== undefined && typeof turnstileToken !== "string") return null;
  if (typeof email !== "string" || email === "" || email.length > MAX_EMAIL) return null;
  if (typeof password !== "string" || password === "" || password.length > MAX_PASSWORD) return null;
  if (publicComputer !== undefined && typeof publicComputer !== "boolean") return null;
  return { email, password, publicComputer: publicComputer === true, ...(turnstileToken === undefined ? {} : { turnstileToken }) };
}

const login: Route = {
  method: "POST",
  path: "/api/auth/login",
  async handler(request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    const route = "POST /api/auth/login";

    const body = await readJsonBody(request, MAX_LOGIN_BODY_BYTES);
    if (!body.ok) return body.response;
    const input = parseLogin(body.value);
    if (!input) return errorResponse(400, "bad_request", "請求格式不正確");

    // 登入防護:同一個 IP(雜湊)在視窗內失敗達門檻後,必須先通過 Turnstile 才會「碰」密碼——
    // 沒通過就完全不呼叫 Supabase,不給任何猜密碼的機會。每個 IP 獨立計數,沒有全站共用的鎖。
    const rawIp = request.headers.get("cf-connecting-ip")?.trim() || undefined;
    const ipKey = await services.ipHash(rawIp);
    if (await challengeRequired(services, ipKey)) {
      if (input.turnstileToken === undefined) {
        logSecurityEvent({ event: "login_locked", requestId: ctx.requestId, route, reason: "challenge_required" });
        return CHALLENGE_REQUIRED();
      }
      const check = await services.turnstile.verify(input.turnstileToken, {
        action: "login",
        hostname: new URL(request.url).hostname,
        remoteIp: rawIp,
      });
      if (!check.ok) {
        if (check.reason === "unavailable") {
          logSecurityEvent({ event: "auth_upstream_error", requestId: ctx.requestId, route, reason: "turnstile_unavailable" });
          return CHALLENGE_UNAVAILABLE();
        }
        logSecurityEvent({ event: "login_locked", requestId: ctx.requestId, route, reason: "challenge_failed" });
        return CHALLENGE_FAILED();
      }
    }

    const result = await services.supabase.signInWithPassword(input.email, input.password);
    if (!result.ok) {
      if (result.reason === "invalid_credentials") {
        await safely(() => services.throttle.recordFailure(ipKey));
        logSecurityEvent({ event: "login_failed", requestId: ctx.requestId, route, reason: "invalid_credentials" });
        return INVALID_CREDENTIALS();
      }
      logSecurityEvent({ event: "auth_upstream_error", requestId: ctx.requestId, route, reason: result.reason });
      return AUTH_UNAVAILABLE();
    }

    // 不信任剛拿到的令牌:自己驗過,而且必須是擁有者。任何一步不過,就撤銷這個剛建立的 session,不設 cookie。
    const revoke = () => services.supabase.signOut(result.session.accessToken, "local").catch(() => undefined);
    const verified = await services.verifier.verify(result.session.accessToken);
    if (!verified.ok) {
      await revoke();
      logSecurityEvent({ event: "auth_upstream_error", requestId: ctx.requestId, route, reason: `token_${verified.reason}` });
      return AUTH_UNAVAILABLE();
    }
    if (verified.claims.sub !== services.config.ownerUserId) {
      await revoke();
      await safely(() => services.throttle.recordFailure(ipKey));
      logSecurityEvent({ event: "login_failed", requestId: ctx.requestId, route, reason: "not_owner" });
      return INVALID_CREDENTIALS();
    }

    await safely(() => services.throttle.reset(ipKey));
    const mode = input.publicComputer ? "short" : "default";
    issueSessionCookies(ctx.setCookie, result.session, mode, services.config);
    return json({ authenticated: true, expiresAt: new Date(verified.claims.exp * 1000).toISOString(), mode });
  },
};

const sessionRoute: Route = {
  method: "GET",
  path: "/api/session",
  handler(_request, ctx) {
    if (!ctx.services) return MISCONFIGURED();
    const session = ctx.session;
    if (!session) return json({ authenticated: false });
    // 絕不回傳 token;前端只需要知道「有沒有登入、何時到期、哪種模式」。
    return json({ authenticated: true, expiresAt: new Date(session.expiresAt * 1000).toISOString(), mode: session.mode });
  },
};

// 登出:session 已由 app 解析好(必要時已透明刷新,所以 refresh token 也能被真正撤銷)。
// 向 Supabase 登出只用 scope=local(只登出這個裝置;global 會把其他裝置也踢掉)。
// 上游失敗也一定清 cookie 並回 200,不能讓使用者卡在登入狀態。
const logout: Route = {
  method: "POST",
  path: "/api/auth/logout",
  async handler(_request, ctx) {
    if (ctx.session && ctx.services) {
      await ctx.services.supabase.signOut(ctx.session.accessToken, "local").catch(() => undefined);
    }
    clearSessionCookies(ctx.setCookie);
    return json({ authenticated: false });
  },
};

// 登入頁據此決定要不要顯示 Turnstile 小工具。只回答「這個 IP 現在需不需要」,不含任何計數或內部資訊。
const challengeRoute: Route = {
  method: "GET",
  path: "/api/auth/challenge",
  async handler(request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    const ipKey = await services.ipHash(request.headers.get("cf-connecting-ip")?.trim() || undefined);
    return (await challengeRequired(services, ipKey))
      ? json({ required: true, siteKey: services.config.turnstileSiteKey })
      : json({ required: false });
  },
};

export const authRoutes: readonly Route[] = [sessionRoute, challengeRoute, login, logout];
