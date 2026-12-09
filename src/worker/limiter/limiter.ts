import { DurableObject } from "cloudflare:workers";
import { LimiterStore } from "./store.ts";

// 以「範圍鍵」定址的計數器(SQLite 後端;免費方案只能用這種)。每個範圍(例如 login:<IP 雜湊>)是獨立的 DO 實例,
// 所以一個 IP 的失敗不會影響其他 IP,也沒有全站共用的鎖。
// 過期的列由 DO 自己的 alarm 清除(不佔用帳號層級的 Cron Trigger 額度:免費層每個帳號只有 5 個)。
export class Limiter extends DurableObject {
  private readonly store: LimiterStore;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.store = new LimiterStore(ctx.storage.sql, () => Date.now());
  }

  async hit(name: string, windowSeconds: number, amount = 1) {
    const result = this.store.hit(name, windowSeconds, amount);
    await this.scheduleAlarm();
    return result;
  }

  async peek(name: string): Promise<number> {
    return this.store.peek(name);
  }

  async reset(name: string): Promise<void> {
    this.store.reset(name);
  }

  async peekMany(names: string[]): Promise<Record<string, number>> {
    return this.store.peekMany(names);
  }

  async getState(key: string): Promise<string | null> {
    return this.store.getState(key);
  }

  async setState(key: string, value: string): Promise<void> {
    this.store.setState(key, value);
  }

  override async alarm(): Promise<void> {
    this.store.purgeExpired();
    await this.scheduleAlarm();
  }

  // 一個 DO 同時只能有一個 alarm:排在「最早到期」的時間;只會提前,不會往後延。
  private async scheduleAlarm(): Promise<void> {
    const next = this.store.nextExpiry();
    if (next === null) return;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || next < current) await this.ctx.storage.setAlarm(next);
  }
}
