import { readJsonBody } from "../http/body.ts";
import { logDataError } from "../http/log.ts";
import { errorResponse, json } from "../http/response.ts";
import type { Route } from "../http/router.ts";
import { isObj, BAD_REQUEST } from "./common.ts";

// 孤立檔案清理:Worker 只轉呼叫 Edge Function(kb-maintenance)並轉述結果。
// sb_secret_ 只存在於那個函式的環境;Worker 帶的是擁有者的 access token(函式自己驗證並要求是擁有者)。
// 預設只掃描回報(dry-run);必須明確帶 confirm: true 才會真的刪除。不排程、不自動執行。
const MAX_BODY_BYTES = 1024;
const ROUTE = "POST /api/admin/sweep-orphans";


// 只認白名單欄位 { confirm?: boolean, cursor?: "數字字串" }:bucket、寬限期、批量都不是呼叫端能指定的
function parseInput(value: unknown): { confirm: boolean; cursor: string | null } | null {
  if (!isObj(value)) return null;
  if (Object.keys(value).some((k) => k !== "confirm" && k !== "cursor")) return null;
  if ("confirm" in value && typeof value.confirm !== "boolean") return null;
  let cursor: string | null = null;
  if ("cursor" in value && value.cursor !== null) {
    if (typeof value.cursor !== "string" || !/^\d{1,6}$/.test(value.cursor)) return null;
    cursor = value.cursor;
  }
  return { confirm: value.confirm === true, cursor };
}

const sweepOrphans: Route = {
  method: "POST",
  path: "/api/admin/sweep-orphans",
  async handler(request, ctx) {
    const services = ctx.services;
    if (!services) return errorResponse(503, "server_misconfigured", "服務尚未設定完成");
    const body = await readJsonBody(request, MAX_BODY_BYTES);
    if (!body.ok) return body.response;
    const input = parseInput(body.value);
    if (!input) return BAD_REQUEST();
    if (!ctx.session) return errorResponse(401, "unauthorized", "需要登入"); // 路由已要求擁有者;這裡只是讓型別成立

    const result = await services.maintenance.sweep(input, ctx.session.accessToken);
    if (!result.ok) {
      logDataError({ requestId: ctx.requestId, route: ROUTE, reason: `maintenance_${result.reason}` });
      return errorResponse(502, "maintenance_unavailable", "清理服務暫時無法使用,稍後再試");
    }
    return json(result.data, 200, { "cache-control": "no-store" });
  },
};

export const maintenanceRoutes: readonly Route[] = [sweepOrphans];
