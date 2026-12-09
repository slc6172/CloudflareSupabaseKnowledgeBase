import { describe, expect, it } from "vitest";
import { createMaintenanceClient } from "../../src/worker/supabase/maintenance.ts";

// Worker → Edge Function(kb-maintenance)的唯一出口。呼叫者的身分是「擁有者的 access token」(函式自己驗證),
// 回應不信任:形狀不對就當作失敗;上游的錯誤文字絕不外流(只回「不可用」這個類別)。
const URL_BASE = "https://abcdefgh.supabase.co";
const PUBLISHABLE = "sb_publishable_test_key_for_unit_tests";
const goodBody = { dryRun: true, scanned: 4, orphans: 1, deleted: 0, inGrace: 1, unexpected: 1, next: null };

interface Seen {
  url: string;
  method: string;
  headers: Headers;
  body: string;
  signal: AbortSignal | null | undefined;
}
function fakeFetch(respond: () => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    seen.push({ url: request.url, method: request.method, headers: request.headers, body: await request.text(), signal: init?.signal });
    return respond();
  }) as typeof fetch;
  return { impl, seen };
}
const ok = (body: unknown = goodBody, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const client = (f: typeof fetch, extra: { url?: string; timeoutMs?: number } = {}) => createMaintenanceClient({ url: extra.url ?? URL_BASE, publishableKey: PUBLISHABLE, fetch: f, timeoutMs: extra.timeoutMs });

describe("sweep:請求", () => {
  it("POST /functions/v1/kb-maintenance;以擁有者的 access token 當 Bearer,apikey 是 publishable key;只送 confirm(沒有游標就不送 cursor)", async () => {
    const f = fakeFetch(() => ok());
    await client(f.impl).sweep({ confirm: false, cursor: null }, "owner.jwt.token");
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0]!.url).toBe(`${URL_BASE}/functions/v1/kb-maintenance`);
    expect(f.seen[0]!.method).toBe("POST");
    expect(f.seen[0]!.headers.get("authorization")).toBe("Bearer owner.jwt.token");
    expect(f.seen[0]!.headers.get("apikey")).toBe(PUBLISHABLE);
    expect(f.seen[0]!.headers.get("content-type")).toMatch(/^application\/json/);
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ confirm: false });
  });

  it("confirm 與游標原樣傳給函式", async () => {
    const f = fakeFetch(() => ok());
    await client(f.impl).sweep({ confirm: true, cursor: "12" }, "t");
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ confirm: true, cursor: "12" });
  });

  it("網址尾端的斜線不會變成雙斜線", async () => {
    const f = fakeFetch(() => ok());
    await client(f.impl, { url: `${URL_BASE}/` }).sweep({ confirm: false, cursor: null }, "t");
    expect(f.seen[0]!.url).toBe(`${URL_BASE}/functions/v1/kb-maintenance`);
  });

  it("有逾時訊號;函式一直不回應 → 逾時後回「不可用」", async () => {
    const f = fakeFetch(() => new Promise<Response>(() => undefined));
    const impl = ((input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        void f.impl(input, init);
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      })) as typeof fetch;
    const result = await client(impl, { timeoutMs: 20 }).sweep({ confirm: false, cursor: null }, "t");
    expect(result).toEqual({ ok: false, reason: "unavailable" });
    expect(f.seen[0]!.signal).toBeTruthy();
  });
});

describe("sweep:回應", () => {
  it("成功 → 回函式的結果", async () => {
    const result = await client(fakeFetch(() => ok()).impl).sweep({ confirm: false, cursor: null }, "t");
    expect(result).toEqual({ ok: true, data: goodBody });
  });

  it("next 可以是數字字串", async () => {
    const result = await client(fakeFetch(() => ok({ ...goodBody, next: "17" })).impl).sweep({ confirm: false, cursor: null }, "t");
    expect(result).toMatchObject({ ok: true, data: { next: "17" } });
  });

  it.each([400, 401, 403, 404, 429, 500, 502, 503, 504])("上游回 %s → 「不可用」,而且不外流上游文字", async (status) => {
    const result = await client(fakeFetch(() => new Response("internal secret detail", { status })).impl).sweep({ confirm: false, cursor: null }, "t");
    expect(result).toEqual({ ok: false, reason: "unavailable" });
    expect(JSON.stringify(result)).not.toMatch(/secret detail/);
  });

  it("fetch 丟例外(網路錯誤)→ 「不可用」", async () => {
    const result = await client((async () => Promise.reject(new TypeError("network down"))) as typeof fetch).sweep({ confirm: false, cursor: null }, "t");
    expect(result).toEqual({ ok: false, reason: "unavailable" });
  });

  it.each([
    ["不是 JSON", new Response("<html>", { status: 200 })],
    ["不是物件", ok([])],
    ["字串", ok("done")],
    ["缺 orphans", ok({ dryRun: true, scanned: 1, deleted: 0, inGrace: 0, unexpected: 0, next: null })],
    ["缺 next", ok({ dryRun: true, scanned: 1, orphans: 0, deleted: 0, inGrace: 0, unexpected: 0 })],
    ["dryRun 不是布林值", ok({ ...goodBody, dryRun: "true" })],
    ["scanned 是負數", ok({ ...goodBody, scanned: -1 })],
    ["deleted 是小數", ok({ ...goodBody, deleted: 1.5 })],
    ["inGrace 是字串", ok({ ...goodBody, inGrace: "1" })],
    ["unexpected 是 null", ok({ ...goodBody, unexpected: null })],
    ["next 是數字", ok({ ...goodBody, next: 5 })],
    ["next 不是數字字串", ok({ ...goodBody, next: "abc" })],
    ["next 是空字串", ok({ ...goodBody, next: "" })],
  ])("回應形狀不合(%s)→ bad_response", async (_label, response) => {
    const result = await client(fakeFetch(() => response).impl).sweep({ confirm: false, cursor: null }, "t");
    expect(result).toEqual({ ok: false, reason: "bad_response" });
  });

  it("多餘的欄位被丟掉(只回已驗證的欄位)", async () => {
    const result = await client(fakeFetch(() => ok({ ...goodBody, extra: "<script>", secretPath: "a/b" })).impl).sweep({ confirm: false, cursor: null }, "t");
    expect(result).toEqual({ ok: true, data: goodBody });
  });
});
