// DataClient 的假實作(測試用):可程式化的 RPC / select 回應,並記錄每次呼叫(含使用的身分)。
import type { DataAuth, DataClient, DataFailure, DataResult } from "../../src/worker/supabase/data.ts";

export interface DataCall {
  kind: "rpc" | "select" | "insert" | "update" | "remove";
  name: string;
  args: Record<string, unknown>;
  auth: DataAuth;
}

export class FakeData implements DataClient {
  calls: DataCall[] = [];
  private handlers = new Map<string, (args: Record<string, unknown>, auth: DataAuth) => DataResult<unknown>>();

  /** 設定某個 rpc / 資料表的固定回應 */
  on(name: string, value: unknown) {
    this.handlers.set(name, () => ({ ok: true, data: value }));
  }
  /** 依參數與呼叫身分決定回應 */
  onCall(name: string, handler: (args: Record<string, unknown>, auth: DataAuth) => unknown) {
    this.handlers.set(name, (args, auth) => ({ ok: true, data: handler(args, auth) }));
  }
  /** 依參數決定「完整的結果」(成功或失敗):同一個 rpc 要讓某幾次呼叫失敗、其餘成功時用 */
  onResult(name: string, handler: (args: Record<string, unknown>, auth: DataAuth) => DataResult<unknown>) {
    this.handlers.set(name, handler);
  }
  /** 讓某個 rpc / 資料表回失敗 */
  fail(name: string, reason: DataFailure) {
    this.handlers.set(name, () => ({ ok: false, reason }));
  }

  private respond<T>(kind: DataCall["kind"], name: string, args: Record<string, unknown>, auth: DataAuth): Promise<DataResult<T>> {
    this.calls.push({ kind, name, args, auth });
    const handler = this.handlers.get(name);
    return Promise.resolve((handler ? handler(args, auth) : { ok: true, data: [] }) as DataResult<T>);
  }
  rpc<T>(name: string, args: Record<string, unknown>, auth: DataAuth) {
    return this.respond<T>("rpc", name, args, auth);
  }
  select<T>(table: string, params: Record<string, string>, auth: DataAuth) {
    return this.respond<T>("select", table, params, auth);
  }
  /** 處理器名稱是 `insert:<資料表>`;args 是要新增的列 */
  insert<T>(table: string, row: Record<string, unknown>, auth: DataAuth) {
    return this.respond<T>("insert", `insert:${table}`, row, auth);
  }
  /** 處理器名稱是 `update:<資料表>`;args 是 `{ params, fields }` */
  update<T>(table: string, params: Record<string, string>, fields: Record<string, unknown>, auth: DataAuth) {
    return this.respond<T>("update", `update:${table}`, { params, fields }, auth);
  }
  remove<T>(table: string, params: Record<string, string>, auth: DataAuth) {
    return this.respond<T>("remove", `delete:${table}`, params, auth);
  }
}
