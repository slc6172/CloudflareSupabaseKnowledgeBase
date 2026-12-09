import type { Limiter } from "./limiter.ts";

// 登入失敗計數:每個 IP(雜湊)一個獨立的 Limiter 實例,範圍鍵 login:<ipKey>。
// 呼叫端必須把「丟例外」當成 Limiter 不可用處理:登入維持可用,但要求 Turnstile(防護 fail closed,不鎖死擁有者)。
export interface LoginThrottle {
  /** 這個 IP 在視窗內已失敗幾次(只讀) */
  failures(ipKey: string): Promise<number>;
  /** 記一次失敗,回傳目前次數 */
  recordFailure(ipKey: string): Promise<number>;
  reset(ipKey: string): Promise<void>;
}

const COUNTER = "failures";
const KEY_RE = /^[A-Za-z0-9_:.-]{1,128}$/;

export function createLimiterLoginThrottle(options: {
  namespace: DurableObjectNamespace<Limiter>;
  windowSeconds: number;
}): LoginThrottle {
  const stubFor = (ipKey: string) => {
    if (!KEY_RE.test(ipKey)) throw new RangeError("不合法的 IP 鍵");
    return options.namespace.get(options.namespace.idFromName(`login:${ipKey}`));
  };
  return {
    // 一律 async:不合法的鍵要變成被拒絕的 Promise,不能是同步丟錯(呼叫端統一以 try/await 處理)
    async failures(ipKey) {
      return stubFor(ipKey).peek(COUNTER);
    },
    async recordFailure(ipKey) {
      return (await stubFor(ipKey).hit(COUNTER, options.windowSeconds)).count;
    },
    async reset(ipKey) {
      return stubFor(ipKey).reset(COUNTER);
    },
  };
}
