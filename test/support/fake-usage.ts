// UsageStore 的假實作(測試用):記錄寫入、可模擬故障。
import { SECURITY_EVENTS, type SecurityEvent } from "../../src/worker/http/log.ts";
import type { KeepaliveState, UsageSnapshot, UsageStore } from "../../src/worker/limiter/usage.ts";

export class FakeUsage implements UsageStore {
  events: SecurityEvent[] = [];
  asks = 0;
  anonEmbeds = 0;
  ownerEmbeds = 0;
  keepalive: KeepaliveState | null = null;
  /** 設成 true:所有操作都丟出例外(模擬 Limiter 不可用) */
  down = false;

  private check(): void {
    if (this.down) throw new Error("usage store down");
  }
  async recordEvent(event: SecurityEvent): Promise<void> {
    this.check();
    this.events.push(event);
  }
  async recordAsk(): Promise<void> {
    this.check();
    this.asks++;
  }
  async snapshot(): Promise<UsageSnapshot> {
    this.check();
    const events = Object.fromEntries(SECURITY_EVENTS.map((e) => [e, this.events.filter((x) => x === e).length])) as Record<SecurityEvent, number>;
    return { events, asks: this.asks, anonEmbeds: this.anonEmbeds, ownerEmbeds: this.ownerEmbeds };
  }
  async getKeepalive(): Promise<KeepaliveState | null> {
    this.check();
    return this.keepalive;
  }
  async setKeepalive(state: KeepaliveState): Promise<void> {
    this.check();
    this.keepalive = state;
  }
}
