// Worker → Edge Function `kb-maintenance`(孤立檔案清理)的唯一出口。
// 呼叫者的身分是「擁有者的 access token」:函式自己以 JWKS 驗證並要求呼叫者是擁有者(平台的 verify_jwt 是關閉的)。
// Worker 本身從不持有 sb_secret_:它只轉呼叫、轉述結果。
// 回應不信任:形狀不對一律當作失敗;上游的錯誤文字絕不外流(只回「不可用」這個類別)。
export interface SweepInput {
  confirm: boolean;
  cursor: string | null;
}
export interface SweepResult {
  dryRun: boolean;
  scanned: number;
  orphans: number;
  deleted: number;
  inGrace: number;
  unexpected: number;
  next: string | null;
}
export type MaintenanceFailure = "unavailable" | "bad_response";
export type MaintenanceResult = { ok: true; data: SweepResult } | { ok: false; reason: MaintenanceFailure };

export interface MaintenanceClient {
  sweep(input: SweepInput, accessToken: string): Promise<MaintenanceResult>;
}

const count = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

function parseSweepResult(value: unknown): SweepResult | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { dryRun, scanned, orphans, deleted, inGrace, unexpected, next } = value as Record<string, unknown>;
  if (typeof dryRun !== "boolean" || !count(scanned) || !count(orphans) || !count(deleted) || !count(inGrace) || !count(unexpected)) return null;
  if (!(next === null || (typeof next === "string" && /^\d{1,6}$/.test(next)))) return null;
  return { dryRun, scanned, orphans, deleted, inGrace, unexpected, next };
}

export function createMaintenanceClient(options: { url: string; publishableKey: string; fetch: typeof fetch; timeoutMs?: number }): MaintenanceClient {
  // Edge Function 的牆鐘上限(免費層)是 150 秒;這裡留一點餘裕
  const timeoutMs = options.timeoutMs ?? 140_000;
  const endpoint = `${options.url.replace(/\/+$/, "")}/functions/v1/kb-maintenance`;
  return {
    async sweep(input, accessToken) {
      let response: Response;
      try {
        response = await options.fetch(endpoint, {
          method: "POST",
          headers: { apikey: options.publishableKey, authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
          body: JSON.stringify(input.cursor === null ? { confirm: input.confirm } : { confirm: input.confirm, cursor: input.cursor }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        return { ok: false, reason: "unavailable" };
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        return { ok: false, reason: "unavailable" };
      }
      const data = parseSweepResult(await response.json().catch(() => null));
      return data ? { ok: true, data } : { ok: false, reason: "bad_response" };
    },
  };
}
