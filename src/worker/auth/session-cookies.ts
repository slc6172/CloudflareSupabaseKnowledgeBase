import { COOKIE_NAMES, clearCookie, serializeCookie } from "../http/cookies.ts";
import type { AppConfig } from "../config.ts";
import type { SessionMode } from "./session.ts";
import type { AuthSession } from "../supabase/client.ts";

type SetCookie = (name: string, header: string) => void;

// 預設模式:access cookie 隨 access token 到期;refresh 與 mode cookie 存活 SESSION_DEFAULT_DAYS 天。
// 公用電腦(short)模式:不存 refresh token;access 與 mode 都是工作階段 cookie(關閉瀏覽器即失效)。
export function issueSessionCookies(setCookie: SetCookie, session: AuthSession, mode: SessionMode, config: AppConfig): void {
  const refreshAge = config.sessionDefaultDays * 86400;
  if (mode === "short") {
    setCookie(COOKIE_NAMES.access, serializeCookie(COOKIE_NAMES.access, session.accessToken));
    setCookie(COOKIE_NAMES.mode, serializeCookie(COOKIE_NAMES.mode, "short"));
    setCookie(COOKIE_NAMES.refresh, clearCookie(COOKIE_NAMES.refresh)); // 確保舊的 refresh cookie 不會殘留
    return;
  }
  setCookie(COOKIE_NAMES.access, serializeCookie(COOKIE_NAMES.access, session.accessToken, { maxAge: session.expiresIn }));
  setCookie(COOKIE_NAMES.refresh, serializeCookie(COOKIE_NAMES.refresh, session.refreshToken, { maxAge: refreshAge }));
  setCookie(COOKIE_NAMES.mode, serializeCookie(COOKIE_NAMES.mode, "default", { maxAge: refreshAge }));
}

export function clearSessionCookies(setCookie: SetCookie): void {
  for (const name of Object.values(COOKIE_NAMES)) setCookie(name, clearCookie(name));
}
