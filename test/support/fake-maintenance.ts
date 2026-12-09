// MaintenanceClient 的假實作(測試用):可程式化的回應,並記錄每次呼叫(含轉送的 access token)。
import type { MaintenanceClient, MaintenanceResult, SweepInput, SweepResult } from "../../src/worker/supabase/maintenance.ts";

export const EMPTY_SWEEP: SweepResult = { dryRun: true, scanned: 0, orphans: 0, deleted: 0, inGrace: 0, unexpected: 0, next: null };

export class FakeMaintenance implements MaintenanceClient {
  calls: Array<{ input: SweepInput; accessToken: string }> = [];
  private handler: (input: SweepInput) => MaintenanceResult = (input) => ({ ok: true, data: { ...EMPTY_SWEEP, dryRun: !input.confirm } });

  /** 固定回應 */
  on(result: MaintenanceResult) {
    this.handler = () => result;
  }
  /** 依輸入決定回應 */
  onCall(handler: (input: SweepInput) => MaintenanceResult) {
    this.handler = handler;
  }
  sweep(input: SweepInput, accessToken: string): Promise<MaintenanceResult> {
    this.calls.push({ input, accessToken });
    return Promise.resolve(this.handler(input));
  }
}
