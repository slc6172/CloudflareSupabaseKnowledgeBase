// LoginThrottle 的記憶體實作(測試用):行為與以 Durable Object 實作的版本一致(同一組契約測試),
// 但時鐘可注入、可模擬「Limiter 不可用」。
import type { LoginThrottle } from "../../src/worker/limiter/login-throttle.ts";

export function createMemoryLoginThrottle(options: { windowSeconds: number; now: () => number }) {
  const rows = new Map<string, { count: number; expiresAt: number }>();
  const state = { unavailable: false };
  const guard = () => {
    if (state.unavailable) throw new Error("limiter unavailable");
  };
  const live = (key: string) => {
    const row = rows.get(key);
    return row && row.expiresAt > options.now() ? row : undefined;
  };
  const throttle: LoginThrottle = {
    async failures(ipKey) {
      guard();
      return live(ipKey)?.count ?? 0;
    },
    async recordFailure(ipKey) {
      guard();
      const row = live(ipKey);
      if (row) return ++row.count;
      rows.set(ipKey, { count: 1, expiresAt: options.now() + options.windowSeconds * 1000 });
      return 1;
    },
    async reset(ipKey) {
      guard();
      rows.delete(ipKey);
    },
  };
  return { throttle, state, rows };
}
