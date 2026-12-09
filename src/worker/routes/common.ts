// 路由共用的小工具:之前在 9 個路由檔各抄一份。結構由 test/node/routes-structure.test.ts 守住:
// 路由檔不得再自己定義這些,錯誤轉換函式 `failure` 也不再從別的路由檔匯入。
import { logDataError } from "../http/log.ts";
import { errorResponse } from "../http/response.ts";
import type { RequestContext } from "../http/router.ts";
import type { DataAuth, DataResult } from "../supabase/data.ts";

export type Obj = Record<string, unknown>;
export const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
export const isStr = (v: unknown): v is string => typeof v === "string";
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// 共用文案。articles.ts 與 auth.ts 對使用者的措辭不同(讀取情境),保留各自的版本,不合併。
export const MISCONFIGURED = () => errorResponse(503, "server_misconfigured", "服務尚未設定完成");
export const DATA_UNAVAILABLE = () => errorResponse(502, "data_unavailable", "資料服務暫時無法使用");
export const BAD_REQUEST = () => errorResponse(400, "bad_request", "請求內容不正確");

/** 公開路由用:有 session 就用使用者身分,沒有就是匿名(匿名也要能讀已發布內容;可見性由資料庫 RLS 決定)。 */
export const authFor = (ctx: RequestContext): DataAuth => (ctx.session ? { kind: "user", accessToken: ctx.session.accessToken } : { kind: "anon" });

/**
 * owner 路由用:沒有 session 就丟錯,**絕不退回匿名**。app 在進入 handler 之前已經擋下沒有 session 的請求,
 * 所以正常情況到不了這裡;萬一有人新增路由時漏登記存取等級,這裡會讓請求 500(大聲失敗),而不是「以匿名身分繼續執行」。
 */
export function ownerAuth(ctx: RequestContext): DataAuth {
  if (!ctx.session) throw new Error("owner route reached without a session");
  return { kind: "user", accessToken: ctx.session.accessToken };
}

export function failure(ctx: RequestContext, route: string, result: Extract<DataResult<unknown>, { ok: false }>): Response {
  if (result.reason === "bad_request") return BAD_REQUEST();
  if (result.reason === "conflict") return errorResponse(409, "conflict", "資料衝突,請重新整理後再試");
  logDataError({ requestId: ctx.requestId, route, reason: result.reason });
  return DATA_UNAVAILABLE();
}
