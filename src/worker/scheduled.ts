import { runKeepalive } from "./keepalive.ts";
import type { ServicesResult } from "./services.ts";

// Cron 入口(wrangler.jsonc 的 triggers.crons;目前只有每日的保活)。
// 時間用 Cron 的排定時間(controller.scheduledTime),不用 Date.now():測試可控,也不受啟動延遲影響。
// 設定不合法時 getServices 已經記過 config_invalid,這裡直接結束(不丟出:丟出只會讓 Cron 顯示失敗而沒有更多資訊)。
export function createScheduled(getServices: (env: unknown) => ServicesResult) {
  return async function scheduled(controller: { scheduledTime: number; cron?: string }, env: unknown): Promise<void> {
    const result = getServices(env);
    if (!result.ok) return;
    await runKeepalive(result.services, controller.scheduledTime);
  };
}
