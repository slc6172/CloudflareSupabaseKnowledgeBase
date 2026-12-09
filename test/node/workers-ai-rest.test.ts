import { describe, expect, it, vi } from "vitest";
import { EMBEDDING_BATCH_SIZE } from "../../src/worker/embedding/workers-ai.ts";
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL } from "../../src/worker/embedding/constants.ts";
import { RestEmbeddingError, createRestEmbedder } from "../../scripts/lib/workers-ai-rest.ts";

// 從擁有者本機呼叫 Workers AI(評測工具用):注入假的 fetch,不碰網路。
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const TOKEN = "SECRET-TOKEN-xyz";
const vec = (i: number) => Array.from({ length: EMBEDDING_DIMENSIONS }, (_, k) => (k === i % EMBEDDING_DIMENSIONS ? 1 : 0));
const ok = (data: unknown, wrap = true) => new Response(JSON.stringify(wrap ? { result: { shape: [1, 1], data, pooling: "cls" }, success: true, errors: [], messages: [] } : { data }), { status: 200 });

function setup(handler: (url: string, init: RequestInit) => Response | Promise<Response>, extra: { timeoutMs?: number } = {}) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return handler(String(input), init ?? {});
  }) as unknown as typeof fetch;
  return { calls, embedder: createRestEmbedder({ accountId: ACCOUNT, apiToken: TOKEN, fetch: fetchFn, ...extra }) };
}
const catchError = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as RestEmbeddingError;
  }
  throw new Error("expected rejection");
};

describe("createRestEmbedder", () => {
  it("POST /accounts/<id>/ai/run/<模型>,Bearer 令牌、JSON 主體 { text: [...] };依輸入順序回傳向量", async () => {
    const { embedder, calls } = setup((_u, init) => ok(JSON.parse(String(init.body)).text.map((t: string) => vec(t.length))));
    const result = await embedder.embed(["a", "bb"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/ai/run/${EMBEDDING_MODEL}`);
    expect(calls[0]!.init.method).toBe("POST");
    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(headers.get("content-type")).toBe("application/json");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ text: ["a", "bb"] });
    expect(result).toEqual([vec(1), vec(2)]);
  });

  it("兩種回應外層都接受(官方文件沒說明非批次回應的外層格式):{ result: { data } } 與 { data }", async () => {
    for (const wrap of [true, false]) {
      const { embedder } = setup(() => ok([vec(3)], wrap));
      expect(await embedder.embed(["x"])).toEqual([vec(3)]);
    }
  });

  it("沒有輸入 → 不發請求;超過批次上限就分批,順序保留", async () => {
    const empty = setup(() => ok([]));
    expect(await empty.embedder.embed([])).toEqual([]);
    expect(empty.calls).toEqual([]);
    const { embedder, calls } = setup((_u, init) => ok(JSON.parse(String(init.body)).text.map((t: string) => vec(t.length))));
    const texts = Array.from({ length: EMBEDDING_BATCH_SIZE + 3 }, (_, i) => "x".repeat(i + 1));
    const result = await embedder.embed(texts);
    expect(calls.map((c) => JSON.parse(String(c.init.body)).text.length)).toEqual([EMBEDDING_BATCH_SIZE, 3]);
    expect(result.map((v) => v.indexOf(1))).toEqual(texts.map((t) => t.length));
  });

  it("維度不符、筆數不符、含非數字、沒有 data → invalid_response;訊息不含向量、令牌或回應內容", async () => {
    for (const response of [ok([[1, 2, 3]]), ok([vec(0), vec(1)]), ok([[...vec(0).slice(1), "x"]]), new Response(JSON.stringify({ result: {}, success: true }), { status: 200 }), new Response("not json", { status: 200 })]) {
      const { embedder } = setup(() => response.clone());
      const error = await catchError(embedder.embed(["a"]));
      expect(error).toBeInstanceOf(RestEmbeddingError);
      expect(error.kind).toBe("invalid_response");
      expect(error.message).not.toContain(TOKEN);
    }
  });

  it("401 / 403 → auth(提示檢查令牌權限:Account → Workers AI → Read);令牌不會出現在訊息裡", async () => {
    for (const status of [401, 403]) {
      const { embedder } = setup(() => new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }), { status }));
      const error = await catchError(embedder.embed(["a"]));
      expect(error.kind).toBe("auth");
      expect(error.message).toContain("Workers AI");
      expect(error.message).not.toContain(TOKEN);
    }
  });

  it("其他 HTTP 錯誤 → http(帶狀態碼與 Cloudflare 的數字錯誤碼,不帶回應文字);200 但 success: false 也是 http", async () => {
    const { embedder } = setup(() => new Response(JSON.stringify({ success: false, errors: [{ code: 7003, message: "SECRET-DETAIL" }] }), { status: 500 }));
    const error = await catchError(embedder.embed(["a"]));
    expect(error.kind).toBe("http");
    expect(error.message).toContain("500");
    expect(error.message).toContain("7003");
    expect(error.message).not.toContain("SECRET-DETAIL");
    const soft = setup(() => new Response(JSON.stringify({ success: false, errors: [{ code: 5000 }], result: null }), { status: 200 }));
    expect((await catchError(soft.embedder.embed(["a"]))).kind).toBe("http");
  });

  it("連線失敗 → network;逾時 → timeout;訊息固定,不含底層錯誤文字", async () => {
    const down = setup(() => { throw new TypeError(`fetch failed for ${TOKEN}`); });
    const network = await catchError(down.embedder.embed(["a"]));
    expect(network.kind).toBe("network");
    expect(network.message).not.toContain(TOKEN);
    const slow = setup((_u, init) => new Promise<Response>((_r, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))), { timeoutMs: 20 });
    expect((await catchError(slow.embedder.embed(["a"]))).kind).toBe("timeout");
  });

  it("帳號 ID 格式不合法 → 建立時就丟錯(不會被拼進網址);令牌為空也是", () => {
    const f = vi.fn() as unknown as typeof fetch;
    for (const accountId of ["", "../x", "a/b", "id with space", "x".repeat(65)]) expect(() => createRestEmbedder({ accountId, apiToken: TOKEN, fetch: f })).toThrow(RangeError);
    expect(() => createRestEmbedder({ accountId: ACCOUNT, apiToken: "", fetch: f })).toThrow(RangeError);
  });
});
