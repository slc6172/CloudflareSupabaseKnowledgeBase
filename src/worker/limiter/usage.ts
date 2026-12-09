// 用量與健康頁的資料。計數放在 Limiter DO:
// - 安全事件與 AI 問答次數:DO「usage」,計數器名稱含 UTC 日期(每個 UTC 日是新的計數器,同 embed-quota 的做法);
// - 匿名 / 擁有者的當日嵌入計數:唯讀地讀 DO「embed-daily」(由 embed-quota 寫入);
// - 保活狀態:DO「usage」的 state(不會過期)。
// 計數都是盡力而為的觀測資料,不是安全判斷的依據:呼叫端對寫入失敗要吞掉,不能影響請求。
import { SECURITY_EVENTS, type SecurityEvent } from "../http/log.ts";
import type { Limiter } from "./limiter.ts";

export interface KeepaliveState {
  lastAttemptAt: number;
  lastSuccessAt: number | null;
  ok: boolean;
  /** 失敗類別(只有類別,沒有上游內容);成功為 null */
  reason: string | null;
}
export interface UsageSnapshot {
  events: Record<SecurityEvent, number>;
  asks: number;
  anonEmbeds: number;
  ownerEmbeds: number;
}
export interface UsageStore {
  recordEvent(event: SecurityEvent): Promise<void>;
  recordAsk(): Promise<void>;
  snapshot(): Promise<UsageSnapshot>;
  getKeepalive(): Promise<KeepaliveState | null>;
  setKeepalive(state: KeepaliveState): Promise<void>;
}
const DAY_SECONDS = 86_400;
const utcDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const KEEPALIVE_KEY = "keepalive";

function parseKeepalive(raw: string | null): KeepaliveState | null {
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as Record<string, unknown>;
    if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
    if (typeof v.lastAttemptAt !== "number" || typeof v.ok !== "boolean") return null;
    if (v.lastSuccessAt !== null && typeof v.lastSuccessAt !== "number") return null;
    if (v.reason !== null && typeof v.reason !== "string") return null;
    return { lastAttemptAt: v.lastAttemptAt, lastSuccessAt: v.lastSuccessAt, ok: v.ok, reason: v.reason };
  } catch {
    return null;
  }
}

export function createLimiterUsage(options: { namespace: DurableObjectNamespace<Limiter>; now: () => number; /** DO 名稱(測試用來隔離狀態) */ scope?: string }): UsageStore {
  const usageStub = () => options.namespace.get(options.namespace.idFromName(options.scope ?? "usage"));
  const dailyStub = () => options.namespace.get(options.namespace.idFromName("embed-daily"));
  return {
    async recordEvent(event) {
      if (!(SECURITY_EVENTS as readonly string[]).includes(event)) throw new RangeError("未知的安全事件");
      await usageStub().hit(`ev:${event}:${utcDate(options.now())}`, DAY_SECONDS);
    },
    async recordAsk() {
      await usageStub().hit(`ask:${utcDate(options.now())}`, DAY_SECONDS);
    },
    async snapshot() {
      const day = utcDate(options.now());
      // 兩次 DO 請求(各一次批次讀取),不論有幾種事件
      const [mine, daily] = await Promise.all([
        usageStub().peekMany([...SECURITY_EVENTS.map((e) => `ev:${e}:${day}`), `ask:${day}`]),
        dailyStub().peekMany([`anon:${day}`, `owner:${day}`]),
      ]);
      return {
        events: Object.fromEntries(SECURITY_EVENTS.map((e) => [e, mine[`ev:${e}:${day}`] ?? 0])) as Record<SecurityEvent, number>,
        asks: mine[`ask:${day}`] ?? 0,
        anonEmbeds: daily[`anon:${day}`] ?? 0,
        ownerEmbeds: daily[`owner:${day}`] ?? 0,
      };
    },
    async getKeepalive() {
      return parseKeepalive(await usageStub().getState(KEEPALIVE_KEY));
    },
    async setKeepalive(state) {
      await usageStub().setState(KEEPALIVE_KEY, JSON.stringify(state));
    },
  };
}
