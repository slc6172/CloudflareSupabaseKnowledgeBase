// StorageClient 的假實作(測試用):可程式化的各方法回應,並記錄每次呼叫(含使用的身分)。
import type { DataAuth } from "../../src/worker/supabase/data.ts";
import type { StorageClient, StorageFailure, StorageResult } from "../../src/worker/supabase/storage.ts";

export interface StorageCall {
  method: "createSignedUploadUrl" | "probe" | "get" | "remove";
  args: Record<string, unknown>;
  auth: DataAuth;
}
type Method = StorageCall["method"];

export class FakeStorage implements StorageClient {
  calls: StorageCall[] = [];
  private handlers = new Map<Method, (args: Record<string, unknown>, auth: DataAuth) => unknown>();

  /** 設定某個方法的固定成功回應(remove 不需要資料) */
  on(method: Method, data?: unknown) {
    this.handlers.set(method, () => (method === "remove" ? { ok: true } : { ok: true, data }));
  }
  /** 依參數與身分決定完整回應(StorageResult) */
  onCall(method: Method, handler: (args: Record<string, unknown>, auth: DataAuth) => unknown) {
    this.handlers.set(method, handler);
  }
  fail(method: Method, reason: StorageFailure) {
    this.handlers.set(method, () => ({ ok: false, reason }));
  }
  /** 只取某個方法的呼叫 */
  of(method: Method) {
    return this.calls.filter((c) => c.method === method);
  }

  private respond<T>(method: Method, args: Record<string, unknown>, auth: DataAuth, fallback: unknown): Promise<T> {
    this.calls.push({ method, args, auth });
    const handler = this.handlers.get(method);
    return Promise.resolve((handler ? handler(args, auth) : fallback) as T);
  }
  createSignedUploadUrl(path: string, auth: DataAuth) {
    return this.respond<StorageResult<{ uploadUrl: string }>>("createSignedUploadUrl", { path }, auth, { ok: true, data: { uploadUrl: `https://storage.example/upload/${path}?token=T` } });
  }
  probe(path: string, bytes: number, auth: DataAuth) {
    return this.respond<StorageResult<{ size: number; head: Uint8Array }>>("probe", { path, bytes }, auth, { ok: false, reason: "not_found" });
  }
  get(path: string, auth: DataAuth) {
    return this.respond<StorageResult<{ body: ReadableStream<Uint8Array>; size: number | null }>>("get", { path }, auth, { ok: false, reason: "not_found" });
  }
  remove(paths: readonly string[], auth: DataAuth) {
    return this.respond<{ ok: true } | { ok: false; reason: StorageFailure }>("remove", { paths: [...paths] }, auth, { ok: true });
  }
}
