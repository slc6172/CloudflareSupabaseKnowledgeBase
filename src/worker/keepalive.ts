import { logKeepalive } from "./http/log.ts";
import type { KeepaliveState } from "./limiter/usage.ts";
import type { Services } from "./services.ts";

// 保活:Supabase 免費專案閒置一週會暫停,而這個站台的公開讀取可能一週都沒有人來。
// Cron 每天跑一次;距離上次「成功」不到 KEEPALIVE_INTERVAL_DAYS 就略過,到期才以匿名身分讀一筆公開資料(最輕量的讀取)。
// 狀態存在 Limiter DO 的 state,用量頁讀得到。保活比節流重要:狀態讀不到(或沒有 LIMITER)就照樣讀一次。
export type KeepaliveOutcome = "ok" | "failed" | "skipped";

const DAY_MS = 86_400_000;
// cron 的實際觸發時間會有抖動(例如早了幾十秒);沒有容差的話「剛好滿 N 天」會變成每次都晚一天才跑
const TOLERANCE_MS = 3_600_000;

export async function runKeepalive(services: Services, now: number): Promise<KeepaliveOutcome> {
  const usage = services.usage;
  let previous: KeepaliveState | null = null;
  if (usage) {
    try {
      previous = await usage.getKeepalive();
    } catch {
      previous = null; // Limiter 讀不到 → 當成不知道,照樣保活
    }
  }

  const intervalMs = services.config.keepaliveIntervalDays * DAY_MS;
  const lastSuccessAt = previous?.lastSuccessAt ?? null;
  if (lastSuccessAt !== null && now - lastSuccessAt < intervalMs - TOLERANCE_MS) {
    logKeepalive({ result: "skipped" });
    return "skipped";
  }

  let reason: string | null;
  try {
    const result = await services.data.select<unknown>("categories", { select: "id", limit: "1" }, { kind: "anon" });
    reason = result.ok ? null : result.reason;
  } catch {
    reason = "network_error";
  }

  const next: KeepaliveState = {
    lastAttemptAt: now,
    lastSuccessAt: reason === null ? now : (previous?.lastSuccessAt ?? null),
    ok: reason === null,
    reason,
  };
  if (usage) {
    try {
      await usage.setKeepalive(next);
    } catch {
      // 狀態寫不進去不影響保活本身;用量頁會顯示 Limiter 不可用
    }
  }
  logKeepalive(reason === null ? { result: "ok" } : { result: "failed", reason });
  return reason === null ? "ok" : "failed";
}
