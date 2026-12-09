// 前端對 Worker API 的唯一出口。
// - 自動帶 CSRF 標頭(X-KB-CSRF: 1)與同源 credentials;瀏覽器看不到任何 token(cookie 是 HttpOnly)。
// - 只允許 /api/ 開頭的同源路徑,CSRF 標頭不可能被送去別的主機。
// - 錯誤一律轉成 ApiError(固定的 status / code / 使用者可讀訊息);不把底層錯誤文字或 HTML 錯誤頁秀給使用者。
import { invalidateTagNames } from "./tag-names.ts";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

export interface RequestOptions {
  /** 這個請求的 401 是預期結果(例如登入失敗),不要觸發「導向登入」 */
  unauthorizedIsExpected?: boolean;
  /** 人機驗證令牌(搜尋被要求驗證時):以 X-Turnstile-Token 標頭送出;格式不合法直接拒絕 */
  turnstileToken?: string;
}

export interface Api {
  get<T>(path: string, options?: RequestOptions): Promise<T>;
  post<T>(path: string, body?: unknown, options?: RequestOptions): Promise<T>;
  patch<T>(path: string, body: unknown, options?: RequestOptions): Promise<T>;
  delete<T>(path: string, options?: RequestOptions): Promise<T>;
  /** POST 並取回二進位檔案(匯出附件的 tar):回傳 Blob 與回應標頭。錯誤與其他方法一致(ApiError) */
  postForBlob(path: string, body?: unknown, options?: RequestOptions): Promise<{ blob: Blob; headers: Headers }>;
}

// 路徑只能是 /api/ 開頭的同源路徑;可帶查詢字串,但只允許安全字元(不含空白、<、#、引號)
const SAFE_PATH = /^\/api\/[A-Za-z0-9_\-/]*(\?[A-Za-z0-9_\-.,=&%]*)?$/;

// 會改動標籤的請求(新增 / 改名 / 合併 / 刪除):成功後要讓標籤名稱快取失效
const TAG_MUTATION_PATH = /^\/api\/tags(\/|$)/;

const TURNSTILE_TOKEN = /^[A-Za-z0-9._-]{1,2048}$/;

export function createApi(deps: { fetch: typeof fetch; onUnauthorized: () => void }): Api {
  // 送出請求並把「不成功」統一轉成 ApiError;成功時回傳尚未讀本文的 Response
  async function send(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body: unknown, options: RequestOptions): Promise<Response> {
    if (!SAFE_PATH.test(path)) throw new Error(`不允許的 API 路徑:${path}`);

    const headers: Record<string, string> = {};
    if (method !== "GET") headers["X-KB-CSRF"] = "1";
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (options.turnstileToken !== undefined) {
      if (!TURNSTILE_TOKEN.test(options.turnstileToken)) throw new Error("不合法的人機驗證令牌");
      headers["X-Turnstile-Token"] = options.turnstileToken;
    }

    let response: Response;
    try {
      response = await deps.fetch(path, {
        method,
        headers,
        credentials: "same-origin",
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new ApiError(0, "network_error", "網路連線失敗,請檢查連線後再試");
    }

    if (response.ok) return response;

    const data: unknown = await response.json().catch(() => undefined);
    if (response.status === 401 && !options.unauthorizedIsExpected) deps.onUnauthorized();
    const known = data as { code?: unknown; message?: unknown } | undefined;
    if (typeof known?.code === "string" && typeof known.message === "string") {
      throw new ApiError(response.status, known.code, known.message);
    }
    throw new ApiError(response.status, "bad_response", "伺服器回應異常,請稍後再試");
  }

  async function request<T>(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body: unknown, options: RequestOptions): Promise<T> {
    const response = await send(method, path, body, options);
    if (method !== "GET" && TAG_MUTATION_PATH.test(path)) invalidateTagNames(api); // send 成功才會走到這裡
    return (await response.json().catch(() => undefined)) as T;
  }

  const api: Api = {
    get: (path, options = {}) => request("GET", path, undefined, options),
    post: (path, body, options = {}) => request("POST", path, body, options),
    patch: (path, body, options = {}) => request("PATCH", path, body, options),
    delete: (path, options = {}) => request("DELETE", path, undefined, options),
    async postForBlob(path, body, options = {}) {
      const response = await send("POST", path, body, options);
      try {
        return { blob: await response.blob(), headers: response.headers };
      } catch {
        // 下載到一半斷線(讀本文失敗)
        throw new ApiError(0, "network_error", "網路連線失敗,請檢查連線後再試");
      }
    },
  };
  return api;
}
