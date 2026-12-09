// EmbedQuota 的記憶體假實作(測試用):計數、通行證都在記憶體;可模擬 Limiter 不可用。
import type { EmbedQuota } from "../../src/worker/limiter/embed-quota.ts";

export class FakeEmbedQuota implements EmbedQuota {
  ip = new Map<string, number>();
  passes = new Set<string>();
  daily = 0;
  ownerDaily = 0;
  /** 設成 true:所有操作都丟例外(模擬 Limiter 不可用) */
  down = false;
  calls: string[] = [];

  private check(name: string) {
    this.calls.push(name);
    if (this.down) throw new Error("limiter down");
  }
  async hitIp(ipKey: string) {
    this.check("hitIp");
    const n = (this.ip.get(ipKey) ?? 0) + 1;
    this.ip.set(ipKey, n);
    return n;
  }
  async hasPass(ipKey: string) {
    this.check("hasPass");
    return this.passes.has(ipKey);
  }
  async grantPass(ipKey: string) {
    this.check("grantPass");
    this.passes.add(ipKey);
  }
  async hitDaily() {
    this.check("hitDaily");
    return ++this.daily;
  }
  async hitOwnerDaily(amount: number) {
    this.check("hitOwnerDaily");
    this.ownerDaily += amount;
    return this.ownerDaily;
  }
}
