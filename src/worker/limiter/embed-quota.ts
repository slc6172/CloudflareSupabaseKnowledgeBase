import type { Limiter } from "./limiter.ts";

// 查詢嵌入的額度(只在「快取未命中、真的要呼叫 Workers AI 之前」計數)。全部以 Limiter Durable Object 為後端:
// - ip:  每個 IP(雜湊)一個 DO(embed-ip:<ipKey>),內含「每分鐘計數」與「Turnstile 通行證」兩個計數器——一個 IP 的用量不影響其他 IP。
// - 全站:匿名每日計數與擁有者每日計數放在同一個 DO(embed-daily),計數器名稱含 UTC 日期,所以每個 UTC 日是新的計數器,
//   對齊 Workers AI 免費額度的 00:00 UTC 重置。舊日期的列由 DO 自己的 alarm 清除。
// 呼叫端必須把「丟例外」當成 Limiter 不可用處理:匿名語意搜尋降級為關鍵字(額度型資源 fail closed)。
export interface EmbedQuota {
  /** 這個 IP 的每分鐘嵌入計數 +1,回傳目前次數 */
  hitIp(ipKey: string): Promise<number>;
  hasPass(ipKey: string): Promise<boolean>;
  /** Turnstile 驗證通過:在通行證時間內放寬軟門檻(硬上限不放寬) */
  grantPass(ipKey: string): Promise<void>;
  /** 匿名全站當日(UTC)嵌入計數 +1,回傳目前次數 */
  hitDaily(): Promise<number>;
  /** 擁有者當日(UTC)嵌入計數 += amount(段數),回傳目前次數 */
  hitOwnerDaily(amount: number): Promise<number>;
}

const KEY_RE = /^[A-Za-z0-9_:.-]{1,128}$/;
const DAY_SECONDS = 86_400;
const utcDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function createLimiterEmbedQuota(options: {
  namespace: DurableObjectNamespace<Limiter>;
  now: () => number;
  ipWindowSeconds: number;
  passSeconds: number;
}): EmbedQuota {
  const ipStub = (ipKey: string) => {
    if (!KEY_RE.test(ipKey)) throw new RangeError("不合法的 IP 鍵");
    return options.namespace.get(options.namespace.idFromName(`embed-ip:${ipKey}`));
  };
  const dailyStub = () => options.namespace.get(options.namespace.idFromName("embed-daily"));
  return {
    // 一律 async:不合法的鍵要變成被拒絕的 Promise,不能是同步丟錯
    async hitIp(ipKey) {
      return (await ipStub(ipKey).hit("minute", options.ipWindowSeconds)).count;
    },
    async hasPass(ipKey) {
      return (await ipStub(ipKey).peek("pass")) > 0;
    },
    async grantPass(ipKey) {
      await ipStub(ipKey).hit("pass", options.passSeconds);
    },
    async hitDaily() {
      return (await dailyStub().hit(`anon:${utcDate(options.now())}`, DAY_SECONDS)).count;
    },
    async hitOwnerDaily(amount) {
      return (await dailyStub().hit(`owner:${utcDate(options.now())}`, DAY_SECONDS, amount)).count;
    },
  };
}
