import { describe, expect, it, vi } from "vitest";
import { ApiError, createApi } from "../../src/web/api.ts";

interface Call {
  url: string;
  init: RequestInit;
}
function setup(respond: (call: Call) => Response | Promise<Response>, onUnauthorized = vi.fn()) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call = { url: String(input), init };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { api: createApi({ fetch: fetchImpl, onUnauthorized }), calls, onUnauthorized };
}
const ok = (body: unknown, status = 200) => Response.json(body, { status });

describe("createApi", () => {
  it("GET:不帶 CSRF 標頭、同源 credentials,回傳解析後的 JSON", async () => {
    const { api, calls } = setup(() => ok({ hello: "world" }));

    const result = await api.get<{ hello: string }>("/api/session");

    expect(result).toEqual({ hello: "world" });
    expect(calls[0]!.url).toBe("/api/session");
    expect(calls[0]!.init.method).toBe("GET");
    expect(calls[0]!.init.credentials).toBe("same-origin");
    expect(new Headers(calls[0]!.init.headers).has("x-kb-csrf")).toBe(false);
  });

  it("POST:自動帶 X-KB-CSRF: 1 與 JSON 內容型別,主體是 JSON", async () => {
    const { api, calls } = setup(() => ok({ done: true }));

    await api.post("/api/auth/login", { email: "a@b.c", password: "x" });

    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get("x-kb-csrf")).toBe("1");
    expect(headers.get("content-type")).toBe("application/json");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ email: "a@b.c", password: "x" });
    expect(calls[0]!.init.credentials).toBe("same-origin");
  });

  it.each(["https://evil.example/api/x", "//evil.example/api/x", "/other/path", "api/session", "/apix/session", ""])(
    "只允許 /api/ 開頭的同源路徑(%j 會在送出前被拒絕,CSRF 標頭不會被送去別的主機)",
    async (path) => {
      const { api, calls } = setup(() => ok({}));

      await expect(api.post(path, {})).rejects.toThrow(/路徑/);
      expect(calls).toEqual([]);
    },
  );

  it("允許 /api/ 路徑帶查詢字串(列表篩選用),但查詢字串只能是安全字元", async () => {
    const { api, calls } = setup(() => ok({}));

    await api.get("/api/articles?page=2&pageSize=20&category=abc-123&tags=a,b");

    expect(calls[0]!.url).toBe("/api/articles?page=2&pageSize=20&category=abc-123&tags=a,b");
    await expect(api.get("/api/articles?x=<script>")).rejects.toThrow(/路徑/);
    await expect(api.get("/api/articles?x=1 2")).rejects.toThrow(/路徑/);
    await expect(api.get("/api/articles#frag")).rejects.toThrow(/路徑/);
  });

  it("錯誤回應 { code, message } → 丟 ApiError,帶 status / code / message", async () => {
    const { api } = setup(() => ok({ code: "invalid_credentials", message: "電子郵件或密碼錯誤" }, 401));

    const error = await api.post("/api/auth/login", {}, { unauthorizedIsExpected: true }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 401, code: "invalid_credentials", message: "電子郵件或密碼錯誤" });
  });

  it("一般請求遇到 401 → 呼叫 onUnauthorized 一次(導向登入);登入 / 工作階段探測這類「401 是預期」的請求不會觸發", async () => {
    const { api, onUnauthorized } = setup(() => ok({ code: "unauthorized", message: "請先登入" }, 401));

    await api.get("/api/articles").catch(() => undefined);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);

    await api.post("/api/auth/login", {}, { unauthorizedIsExpected: true }).catch(() => undefined);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("連線失敗 → ApiError(status 0、code network_error、通用訊息,不含底層錯誤文字)", async () => {
    const api = createApi({
      fetch: (async () => {
        throw new TypeError("fetch failed: ECONNREFUSED 10.0.0.1");
      }) as typeof fetch,
      onUnauthorized: () => {},
    });

    const error = (await api.get("/api/session").catch((e: unknown) => e)) as ApiError;

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 0, code: "network_error" });
    expect(error.message).not.toContain("ECONNREFUSED");
  });

  it("回應不是預期的 JSON(例如邊緣節點回 HTML 錯誤頁)→ ApiError code bad_response,通用訊息,不把 HTML 秀給使用者", async () => {
    const { api } = setup(() => new Response("<html>502 Bad Gateway</html>", { status: 502, headers: { "content-type": "text/html" } }));

    const error = (await api.get("/api/session").catch((e: unknown) => e)) as ApiError;

    expect(error).toMatchObject({ status: 502, code: "bad_response" });
    expect(error.message).not.toContain("<html>");
  });
  it("PATCH:帶 CSRF 與 JSON 主體;DELETE:帶 CSRF、沒有主體也沒有 Content-Type;兩者都只允許 /api/ 路徑", async () => {
    const { api, calls } = setup(() => ok({ done: true }));

    await api.patch("/api/articles/abc-1", { title: "新" });
    await api.delete("/api/articles/abc-1");

    expect(calls.map((c) => c.init.method)).toEqual(["PATCH", "DELETE"]);
    const patch = new Headers(calls[0]!.init.headers);
    expect(patch.get("x-kb-csrf")).toBe("1");
    expect(patch.get("content-type")).toBe("application/json");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ title: "新" });
    const del = new Headers(calls[1]!.init.headers);
    expect(del.get("x-kb-csrf")).toBe("1");
    expect(del.has("content-type")).toBe(false);
    expect(calls[1]!.init.body).toBeUndefined();
    expect(calls[1]!.init.credentials).toBe("same-origin");
    await expect(api.patch("https://evil.example/api/x", {})).rejects.toThrow();
    await expect(api.delete("/not-api/x")).rejects.toThrow();
    expect(calls).toHaveLength(2);
  });

  it("PATCH / DELETE 的 401 一樣觸發導向登入;錯誤同樣轉成 ApiError(不外洩上游文字)", async () => {
    const { api, onUnauthorized } = setup(() => ok({ code: "unauthorized", message: "請先登入" }, 401));
    await expect(api.patch("/api/articles/x", { title: "t" })).rejects.toMatchObject({ status: 401, code: "unauthorized" });
    await expect(api.delete("/api/articles/x")).rejects.toBeInstanceOf(ApiError);
    expect(onUnauthorized).toHaveBeenCalledTimes(2);
  });
  it("turnstileToken 選項 → X-Turnstile-Token 標頭(搜尋通過人機驗證用);沒有就不帶;格式不合法的令牌直接拒絕(不送出)", async () => {
    const { api, calls } = setup(() => ok({ items: [] }));
    await api.get("/api/search?q=x", { turnstileToken: "0.abc_DEF-123" });
    await api.get("/api/search?q=y");
    expect(new Headers(calls[0]!.init.headers).get("x-turnstile-token")).toBe("0.abc_DEF-123");
    expect(new Headers(calls[1]!.init.headers).has("x-turnstile-token")).toBe(false);
    for (const bad of ["", "a b", "line\nbreak", "x".repeat(2049), "中文"]) {
      await expect(api.get("/api/search?q=z", { turnstileToken: bad })).rejects.toThrow();
    }
    expect(calls).toHaveLength(2);
  });
});

describe("postForBlob(匯出附件:回應是二進位檔案,不是 JSON)", () => {
  const tar = () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { "content-type": "application/x-tar", "x-export-count": "2", "x-export-next": "abc" } });

  it("POST:帶 CSRF 標頭與 JSON 主體,回傳 Blob 與回應標頭", async () => {
    const { api, calls } = setup(() => tar());
    const result = await api.postForBlob("/api/admin/export-attachments", { after: null });
    expect(await result.blob.arrayBuffer()).toEqual(new Uint8Array([1, 2, 3, 4]).buffer);
    expect(result.headers.get("x-export-count")).toBe("2");
    expect(result.headers.get("x-export-next")).toBe("abc");
    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get("x-kb-csrf")).toBe("1");
    expect(headers.get("content-type")).toBe("application/json");
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.credentials).toBe("same-origin");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ after: null });
  });

  it.each(["https://evil.example/api/x", "//evil.example/api/x", "/other/path", "api/x", ""])("只允許 /api/ 開頭的同源路徑(%j 在送出前被拒絕)", async (path) => {
    const { api, calls } = setup(() => tar());
    await expect(api.postForBlob(path, {})).rejects.toThrow(/路徑/);
    expect(calls).toEqual([]);
  });

  it("伺服器回錯誤(JSON 的 code / message)→ ApiError,訊息原樣", async () => {
    const { api } = setup(() => ok({ code: "data_unavailable", message: "資料服務暫時無法使用" }, 502));
    await expect(api.postForBlob("/api/admin/export-attachments", {})).rejects.toMatchObject({ name: "ApiError", status: 502, code: "data_unavailable", message: "資料服務暫時無法使用" });
  });

  it("401 → 觸發 onUnauthorized,並丟 ApiError", async () => {
    const { api, onUnauthorized } = setup(() => ok({ code: "unauthorized", message: "需要登入" }, 401));
    await expect(api.postForBlob("/api/admin/export-attachments", {})).rejects.toBeInstanceOf(ApiError);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("錯誤回應不是 JSON(例如 HTML 錯誤頁)→ 固定的通用訊息,不顯示原文", async () => {
    const { api } = setup(() => new Response("<html>boom secret</html>", { status: 500 }));
    const error: unknown = await api.postForBlob("/api/admin/export-attachments", {}).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).message).not.toMatch(/secret|html/i);
    expect((error as ApiError).code).toBe("bad_response");
  });

  it("連線失敗 → network_error;下載到一半斷線(讀本文時失敗)也是 network_error", async () => {
    const down = setup(() => Promise.reject(new TypeError("down")));
    await expect(down.api.postForBlob("/api/admin/export-attachments", {})).rejects.toMatchObject({ code: "network_error" });

    const broken = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]));
        controller.error(new TypeError("connection reset"));
      },
    });
    const midway = setup(() => new Response(broken, { status: 200 }));
    await expect(midway.api.postForBlob("/api/admin/export-attachments", {})).rejects.toMatchObject({ code: "network_error" });
  });
});
