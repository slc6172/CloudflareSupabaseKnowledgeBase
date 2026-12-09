// 固定視窗計數器,存在 Durable Object 的 SQLite 內。純邏輯:SqlStorage 與時鐘都由外部注入,
// 所以測試可以在真實的 DO 內用假時鐘驗證,不依賴實際等待。
// 視窗在第一次 hit 時開始,之後的 hit 不會延長它;視窗過了才從 1 重新計數。
const MAX_NAME_LENGTH = 128;
const MAX_WINDOW_SECONDS = 86_400;
const MAX_AMOUNT = 100_000;
const MAX_STATE_VALUE_LENGTH = 4096;
const MAX_PEEK_MANY = 32;

export interface HitResult {
  count: number;
  /** 視窗結束時間(epoch 毫秒) */
  resetAt: number;
}

export class LimiterStore {
  constructor(
    private readonly sql: SqlStorage,
    private readonly now: () => number,
  ) {
    sql.exec(
      "create table if not exists counters (name text primary key, count integer not null, window_start integer not null, expires_at integer not null)",
    );
    // 不會過期的小型狀態(例如保活的上次成功時間)。與計數器分開,purgeExpired / reset 都不會動它。
    sql.exec("create table if not exists state (key text primary key, value text not null)");
  }

  /** amount:這次 hit 加多少(預設 1;擁有者一次嵌入 N 段就計 N)。必須是 1 到 MAX_AMOUNT 的整數 */
  hit(name: string, windowSeconds: number, amount = 1): HitResult {
    this.assertName(name);
    if (!Number.isInteger(amount) || amount < 1 || amount > MAX_AMOUNT) {
      throw new RangeError(`amount 必須是 1 到 ${MAX_AMOUNT} 的整數`);
    }
    if (!Number.isInteger(windowSeconds) || windowSeconds < 1 || windowSeconds > MAX_WINDOW_SECONDS) {
      throw new RangeError(`視窗秒數必須是 1 到 ${MAX_WINDOW_SECONDS} 的整數`);
    }
    const now = this.now();
    const row = this.sql.exec("select count, expires_at from counters where name = ?", name).toArray()[0];
    if (row && now < (row.expires_at as number)) {
      const count = (row.count as number) + amount;
      this.sql.exec("update counters set count = ? where name = ?", count, name);
      return { count, resetAt: row.expires_at as number };
    }
    const resetAt = now + windowSeconds * 1000;
    this.sql.exec(
      "insert into counters (name, count, window_start, expires_at) values (?, ?, ?, ?) on conflict(name) do update set count = excluded.count, window_start = excluded.window_start, expires_at = excluded.expires_at",
      name,
      amount,
      now,
      resetAt,
    );
    return { count: amount, resetAt };
  }

  /** 目前視窗內的計數(不改變計數);沒有紀錄或視窗已過 → 0 */
  peek(name: string): number {
    this.assertName(name);
    const row = this.sql.exec("select count from counters where name = ? and expires_at > ?", name, this.now()).toArray()[0];
    return row ? (row.count as number) : 0;
  }

  reset(name: string): void {
    this.assertName(name);
    this.sql.exec("delete from counters where name = ?", name);
  }

  /** 一次讀多個計數器(唯讀;沒有或已過期 → 0)。用量頁用它把多次 DO 請求合成一次。 */
  peekMany(names: string[]): Record<string, number> {
    if (!Array.isArray(names) || names.length > MAX_PEEK_MANY) throw new RangeError(`一次最多讀 ${MAX_PEEK_MANY} 個計數器`);
    const out: Record<string, number> = {};
    for (const name of names) out[name] = this.peek(name);
    return out;
  }

  getState(key: string): string | null {
    this.assertName(key);
    const row = this.sql.exec("select value from state where key = ?", key).toArray()[0];
    return row ? (row.value as string) : null;
  }

  setState(key: string, value: string): void {
    this.assertName(key);
    if (typeof value !== "string" || value.length > MAX_STATE_VALUE_LENGTH) {
      throw new RangeError(`狀態值必須是不超過 ${MAX_STATE_VALUE_LENGTH} 字元的字串`);
    }
    this.sql.exec("insert into state (key, value) values (?, ?) on conflict(key) do update set value = excluded.value", key, value);
  }

  /** 刪除已過期的列,回傳刪除筆數 */
  purgeExpired(): number {
    return this.sql.exec("delete from counters where expires_at <= ?", this.now()).rowsWritten;
  }

  /** 最早的到期時間(epoch 毫秒);沒有任何列 → null */
  nextExpiry(): number | null {
    const row = this.sql.exec("select min(expires_at) as next from counters").toArray()[0];
    return row && typeof row.next === "number" ? row.next : null;
  }

  private assertName(name: string): void {
    if (typeof name !== "string" || name.length === 0 || name.length > MAX_NAME_LENGTH) {
      throw new RangeError("計數器名稱必須是 1 到 128 字元的字串");
    }
  }
}
