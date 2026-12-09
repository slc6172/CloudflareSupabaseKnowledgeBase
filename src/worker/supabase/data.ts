// 對 Supabase Data API(PostgREST)的唯一出口(讀資料用)。fetch 以參數注入。
// 標頭(依 Supabase 官方文件):apikey 一律放 publishable key;Authorization 匿名時也放同一把,
// 已登入時改放使用者的 access token,PostgREST 才會以該使用者的角色與 RLS 執行。
// 已登入(使用者 JWT)的組合(Supabase 官方文件 auth/jwts):apikey 放 publishable key、Authorization: Bearer <使用者 JWT>;
// publishable key 不是 JWT,只能放 apikey(不可放 Authorization 當 Bearer 以外的用途)。
// 不信任上游:回應形狀不對視為上游錯誤;對外只回「類別」,絕不帶上游文字(可能夾帶內部細節)。
export type DataAuth = { kind: "anon" } | { kind: "user"; accessToken: string };
export type DataFailure = "bad_request" | "conflict" | "stale" | "upstream_error" | "network_error";
export type DataResult<T> = { ok: true; data: T } | { ok: false; reason: DataFailure };

export interface DataClient {
  rpc<T>(name: string, args: Record<string, unknown>, auth: DataAuth): Promise<DataResult<T>>;
  select<T>(table: string, params: Record<string, string>, auth: DataAuth): Promise<DataResult<T>>;
  /** 刪除符合條件的列並回傳被刪除的列(空陣列 = 沒有符合的列,RLS 擋下與不存在無法區分,這是刻意的) */
  /** 新增一列並回傳新建的列(陣列) */
  insert<T>(table: string, row: Record<string, unknown>, auth: DataAuth): Promise<DataResult<T>>;
  /** 更新符合篩選條件的列並回傳被改的列(空陣列 = 沒有符合的列;篩選條件不可為空) */
  update<T>(table: string, params: Record<string, string>, fields: Record<string, unknown>, auth: DataAuth): Promise<DataResult<T>>;
  remove<T>(table: string, params: Record<string, string>, auth: DataAuth): Promise<DataResult<T>>;
}

// 函式 / 資料表名稱只可能來自程式碼,不是使用者輸入;格式不對就是程式錯誤,直接丟錯,不送出。
const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

export function createDataClient(options: {
  url: string;
  publishableKey: string;
  fetch: typeof fetch;
  timeoutMs?: number;
}): DataClient {
  const timeoutMs = options.timeoutMs ?? 8000;

  async function send<T>(url: string, init: { method: "GET" | "POST" | "PATCH" | "DELETE"; body?: string; returnRepresentation?: boolean }, auth: DataAuth): Promise<DataResult<T>> {
    const headers: Record<string, string> = {
      apikey: options.publishableKey,
      authorization: `Bearer ${auth.kind === "user" ? auth.accessToken : options.publishableKey}`,
      accept: "application/json",
    };
    if (init.body !== undefined) headers["content-type"] = "application/json";
    if (init.method === "DELETE" || init.returnRepresentation) headers["prefer"] = "return=representation";

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await options.fetch(url, { method: init.method, headers, body: init.body, signal: controller.signal });
      // 400(格式不對)與 409(外鍵 / 唯一性衝突,例如標籤不存在)都是呼叫端可以修正的問題,不是上游故障
      // 409 + SQLSTATE 23505(唯一性違反)獨立成 conflict、409 + PT409 獨立成 stale;只讀 body 的 code,絕不讀 message / details(可能夾帶內部細節)。
      if (response.status === 409) {
        const body: unknown = await response.json().catch(() => null);
        const code = typeof body === "object" && body !== null ? (body as { code?: unknown }).code : undefined;
        // PT409 = save_article 的樂觀並行控制(資料庫自訂錯誤碼,PostgREST 把 PTxyz 轉成對應的 HTTP 狀態碼):文章在讀取之後被改過。
        return { ok: false, reason: code === "23505" ? "conflict" : code === "PT409" ? "stale" : "bad_request" };
      }
      if (response.status === 400) return { ok: false, reason: "bad_request" };
      if (!response.ok) return { ok: false, reason: "upstream_error" };
      const data: unknown = await response.json().catch(() => null);
      // 物件 / 陣列,或標量數字、布林(回傳 integer / boolean 的 RPC,PostgREST 回裸 JSON 標量);null、字串一律不信任。
      const isScalar = (typeof data === "number" && Number.isFinite(data)) || typeof data === "boolean";
      if (!isScalar && (typeof data !== "object" || data === null)) return { ok: false, reason: "upstream_error" };
      return { ok: true, data: data as T };
    } catch {
      return { ok: false, reason: "network_error" };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async rpc(name, args, auth) {
      if (!IDENTIFIER.test(name)) throw new RangeError("不合法的 RPC 名稱");
      return send(new URL(`/rest/v1/rpc/${name}`, options.url).toString(), { method: "POST", body: JSON.stringify(args) }, auth);
    },
    async select(table, params, auth) {
      if (!IDENTIFIER.test(table)) throw new RangeError("不合法的資料表名稱");
      const url = new URL(`/rest/v1/${table}`, options.url);
      for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
      return send(url.toString(), { method: "GET" }, auth);
    },
    async insert(table, row, auth) {
      if (!IDENTIFIER.test(table)) throw new RangeError("不合法的資料表名稱");
      return send(new URL(`/rest/v1/${table}`, options.url).toString(), { method: "POST", body: JSON.stringify(row), returnRepresentation: true }, auth);
    },
    async update(table, params, fields, auth) {
      if (!IDENTIFIER.test(table)) throw new RangeError("不合法的資料表名稱");
      const entries = Object.entries(params);
      if (entries.length === 0) throw new RangeError("更新必須有篩選條件");
      const url = new URL(`/rest/v1/${table}`, options.url);
      for (const [key, value] of entries) url.searchParams.set(key, value);
      return send(url.toString(), { method: "PATCH", body: JSON.stringify(fields), returnRepresentation: true }, auth);
    },
    async remove(table, params, auth) {
      if (!IDENTIFIER.test(table)) throw new RangeError("不合法的資料表名稱");
      // 與 update 相同:沒有篩選條件的 DELETE 會刪光整張表(PostgREST 是否拒絕取決於伺服器設定,不能指望它)
      const entries = Object.entries(params);
      if (entries.length === 0) throw new RangeError("刪除必須有篩選條件");
      const url = new URL(`/rest/v1/${table}`, options.url);
      for (const [key, value] of entries) url.searchParams.set(key, value);
      return send(url.toString(), { method: "DELETE" }, auth);
    },
  };
}
