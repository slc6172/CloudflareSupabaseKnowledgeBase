import type { DataAuth } from "./data.ts";

// 對 Supabase Storage(附件 bucket)的唯一出口。fetch 以參數注入。
// 端點與傳輸格式的依據(2026-11-11):Supabase 官方文件 + @supabase/storage-js 2.119.0 原始碼——
//   簽發 POST /object/upload/sign/{bucket}/{path}(回 { url: "/object/upload/sign/...?token=" })、
//   讀取 GET /object/authenticated/{bucket}/{path}、刪除 DELETE /object/{bucket} + { prefixes }、缺檔 = 404 或錯誤碼 NoSuchKey。
// 文件未說明(防禦式處理 + 擁有者待辦):authenticated 路徑是否支援 Range(不支援就只讀開頭並取消串流)、
//   publishable key 能否當 Bearer 讀 Storage、瀏覽器直傳的 CORS 與 apikey 需求。
// 不信任上游:回應形狀不對一律視為上游錯誤;對外只回「類別」,絕不帶上游文字。
export type StorageFailure = "not_found" | "bad_request" | "upstream_error" | "network_error";
export type StorageResult<T> = { ok: true; data: T } | { ok: false; reason: StorageFailure };

export const ATTACHMENT_BUCKET = "attachments";
const REMOVE_BATCH = 100;
const MAX_PROBE_BYTES = 1024;
const MAX_ERROR_BODY_BYTES = 4096;

export interface StorageClient {
  /** 簽發簽名上傳 URL(需使用者 JWT 的 INSERT 權限);回傳完整的、含 token 的 URL,瀏覽器直接 PUT */
  createSignedUploadUrl(path: string, auth: DataAuth): Promise<StorageResult<{ uploadUrl: string }>>;
  /** 一個請求取得「存在、實際大小、檔頭」:優先用 Range;上游忽略 Range 時只讀開頭並取消串流 */
  probe(path: string, bytes: number, auth: DataAuth): Promise<StorageResult<{ size: number; head: Uint8Array }>>;
  /** 串流整個物件;size 是 Content-Length(沒有就是 null)。逾時只管「等回應標頭」 */
  get(path: string, auth: DataAuth): Promise<StorageResult<{ body: ReadableStream<Uint8Array>; size: number | null }>>;
  /** 盡力刪除多個物件(每 100 個一批,某批失敗仍會送完其餘批次;回報第一個失敗) */
  remove(paths: readonly string[], auth: DataAuth): Promise<{ ok: true } | { ok: false; reason: StorageFailure }>;
}

// 物件鍵只能是「文章 ID / 物件 ID(.副檔名)」(與 buildStoragePath 相同);任何其他形狀都不會被拿來組 URL
const OBJECT_PATH = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(\.[a-z0-9]{1,10})?$/;
const assertPath = (path: string) => {
  if (!OBJECT_PATH.test(path)) throw new RangeError("不合法的物件路徑");
};

export function createStorageClient(options: { url: string; publishableKey: string; fetch: typeof fetch; timeoutMs?: number }): StorageClient {
  const timeoutMs = options.timeoutMs ?? 8000;
  const base = `${options.url.replace(/\/+$/, "")}/storage/v1`;
  const headersFor = (auth: DataAuth, extra: Record<string, string> = {}): Record<string, string> => ({
    apikey: options.publishableKey,
    authorization: `Bearer ${auth.kind === "user" ? auth.accessToken : options.publishableKey}`,
    ...extra,
  });

  /** 取消(丟棄)未讀的 body,避免留著未消耗的串流 */
  const discard = (response: Response) => void response.body?.cancel().catch(() => undefined);

  /** 最多讀 limit 位元組(之後取消);用於錯誤回應與探測 */
  async function readUpTo(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array> {
    if (!body) return new Uint8Array(0);
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (total < limit) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        total += value.byteLength;
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    const out = new Uint8Array(Math.min(total, limit));
    let offset = 0;
    for (const chunk of chunks) {
      const take = Math.min(chunk.byteLength, out.byteLength - offset);
      out.set(chunk.subarray(0, take), offset);
      offset += take;
      if (offset >= out.byteLength) break;
    }
    return out;
  }

  /** 把非 2xx 回應分類。只讀 4xx 的小型 JSON 判斷「缺檔」(404、錯誤碼 NoSuchKey、舊格式 statusCode "404");絕不回傳上游文字 */
  async function classify(response: Response): Promise<StorageFailure> {
    if (response.status === 404) {
      discard(response);
      return "not_found";
    }
    if (response.status >= 500 || response.status < 400) {
      discard(response);
      return "upstream_error";
    }
    let code: unknown;
    let statusCode: unknown;
    try {
      const body: unknown = JSON.parse(new TextDecoder().decode(await readUpTo(response.body, MAX_ERROR_BODY_BYTES)));
      if (typeof body === "object" && body !== null) ({ code, statusCode } = body as { code?: unknown; statusCode?: unknown });
    } catch {
      // 不是 JSON:照狀態碼處理
    }
    if (code === "NoSuchKey" || statusCode === "404") return "not_found";
    return response.status === 400 || response.status === 409 || response.status === 422 ? "bad_request" : "upstream_error";
  }

  /** 整個操作(含讀完小型 body)都受逾時保護;用於簽發 / 探測 / 刪除 */
  async function bounded<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T | { network: true }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await work(controller.signal);
    } catch {
      return { network: true };
    } finally {
      clearTimeout(timer);
    }
  }
  const isNetwork = (value: unknown): value is { network: true } => typeof value === "object" && value !== null && "network" in value;

  const parseContentRangeTotal = (value: string | null) => {
    const match = value === null ? null : /^bytes (?:\d+-\d+|\*)\/(\d+)$/.exec(value);
    const total = match ? Number(match[1]) : NaN;
    return Number.isSafeInteger(total) ? total : null;
  };
  const parseLength = (value: string | null): number | null | "invalid" => {
    if (value === null) return null;
    if (!/^\d+$/.test(value)) return "invalid";
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : "invalid";
  };

  return {
    async createSignedUploadUrl(path, auth) {
      assertPath(path);
      const prefix = `/object/upload/sign/${ATTACHMENT_BUCKET}/${path}`;
      const outcome = await bounded<StorageResult<{ uploadUrl: string }>>(async (signal) => {
        const response = await options.fetch(`${base}${prefix}`, { method: "POST", headers: headersFor(auth, { "content-type": "application/json" }), body: "{}", signal });
        if (!response.ok) return { ok: false, reason: await classify(response) };
        const body: unknown = await response.json().catch(() => null);
        const url = typeof body === "object" && body !== null ? (body as { url?: unknown }).url : undefined;
        // 只接受「相對的、指向這個物件、只帶一個 token 參數」的 URL;絕對 URL / 別的路徑 / 多餘參數一律不信任
        const match = typeof url === "string" && url.startsWith(prefix) ? /^\?token=([A-Za-z0-9._-]+)$/.exec(url.slice(prefix.length)) : null;
        return match ? { ok: true, data: { uploadUrl: `${base}${url as string}` } } : { ok: false, reason: "upstream_error" };
      });
      return isNetwork(outcome) ? { ok: false, reason: "network_error" } : outcome;
    },

    async probe(path, bytes, auth) {
      assertPath(path);
      if (!Number.isInteger(bytes) || bytes < 1 || bytes > MAX_PROBE_BYTES) throw new RangeError("不合法的探測長度");
      const outcome = await bounded<StorageResult<{ size: number; head: Uint8Array }>>(async (signal) => {
        const response = await options.fetch(`${base}/object/authenticated/${ATTACHMENT_BUCKET}/${path}`, { method: "GET", headers: headersFor(auth, { range: `bytes=0-${bytes - 1}` }), signal });
        if (response.status === 416) {
          // 空檔案:Range 不可滿足,Content-Range: bytes */總數
          const total = parseContentRangeTotal(response.headers.get("content-range"));
          discard(response);
          return total === 0 ? { ok: true, data: { size: 0, head: new Uint8Array(0) } } : { ok: false, reason: "upstream_error" };
        }
        if (response.status !== 200 && response.status !== 206) return { ok: false, reason: await classify(response) };
        const size = response.status === 206 ? parseContentRangeTotal(response.headers.get("content-range")) : parseLength(response.headers.get("content-length"));
        if (size === null || size === "invalid" || !response.body) {
          discard(response);
          return { ok: false, reason: "upstream_error" };
        }
        return { ok: true, data: { size, head: await readUpTo(response.body, bytes) } };
      });
      return isNetwork(outcome) ? { ok: false, reason: "network_error" } : outcome;
    },

    async get(path, auth) {
      assertPath(path);
      // 逾時只管「等回應標頭」:標頭到了就解除,大檔的 body 要傳多久都行
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let response: Response;
      try {
        response = await options.fetch(`${base}/object/authenticated/${ATTACHMENT_BUCKET}/${path}`, { method: "GET", headers: headersFor(auth), signal: controller.signal });
      } catch {
        return { ok: false, reason: "network_error" };
      } finally {
        clearTimeout(timer);
      }
      if (!response.ok) return { ok: false, reason: await classify(response) };
      const size = parseLength(response.headers.get("content-length"));
      if (size === "invalid" || !response.body) {
        discard(response);
        return { ok: false, reason: "upstream_error" };
      }
      return { ok: true, data: { body: response.body, size } };
    },

    async remove(paths, auth) {
      for (const path of paths) assertPath(path);
      let failure: StorageFailure | null = null;
      for (let i = 0; i < paths.length; i += REMOVE_BATCH) {
        const batch = paths.slice(i, i + REMOVE_BATCH);
        const outcome = await bounded<StorageFailure | null>(async (signal) => {
          const response = await options.fetch(`${base}/object/${ATTACHMENT_BUCKET}`, { method: "DELETE", headers: headersFor(auth, { "content-type": "application/json" }), body: JSON.stringify({ prefixes: batch }), signal });
          if (!response.ok) return classify(response);
          discard(response);
          return null;
        });
        const result = isNetwork(outcome) ? "network_error" : outcome;
        if (result !== null && failure === null) failure = result;
      }
      return failure === null ? { ok: true } : { ok: false, reason: failure };
    },
  };
}
