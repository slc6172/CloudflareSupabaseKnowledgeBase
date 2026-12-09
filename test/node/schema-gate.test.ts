import { describe, expect, it } from "vitest";
import { checkSchemaVersion } from "../../src/smoke/schema-gate.ts";

const URL_BASE = "https://abcdefgh.supabase.co";
const KEY = "sb_publishable_TESTKEY_should_never_be_printed";

function fakeFetch(respond: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const impl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    return respond(String(input), init);
  }) as typeof fetch;
  return { impl, calls };
}
const rpcReturns = (value: unknown, status = 200) => () =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

describe("checkSchemaVersion(部署前的資料庫版本閘門)", () => {
  it("資料庫版本等於所需版本 → 通過;以 POST 呼叫 schema_version RPC,帶 apikey 與 Bearer 標頭", async () => {
    const f = fakeFetch(rpcReturns(3));

    const result = await checkSchemaVersion({ supabaseUrl: URL_BASE, publishableKey: KEY, required: 3, fetch: f.impl });

    expect(result).toMatchObject({ ok: true, actual: 3 });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.url).toBe(`${URL_BASE}/rest/v1/rpc/schema_version`);
    expect(f.calls[0]!.init.method).toBe("POST");
    const headers = new Headers(f.calls[0]!.init.headers);
    expect(headers.get("apikey")).toBe(KEY);
    expect(headers.get("authorization")).toBe(`Bearer ${KEY}`);
  });

  it("資料庫版本低於所需 → 失敗,訊息要指出雙方版本與該去哪裡拿 bundle", async () => {
    const result = await checkSchemaVersion({ supabaseUrl: URL_BASE, publishableKey: KEY, required: 3, fetch: fakeFetch(rpcReturns(2)).impl });

    expect(result.ok).toBe(false);
    expect(result.message).toContain("2");
    expect(result.message).toContain("3");
    expect(result.message).toMatch(/schema-bundle/);
    expect(result.message).toMatch(/SQL Editor/);
  });

  it("資料庫版本比所需更新(例如重新部署舊標籤) → 通過,但訊息註明資料庫較新", async () => {
    const result = await checkSchemaVersion({ supabaseUrl: URL_BASE, publishableKey: KEY, required: 2, fetch: fakeFetch(rpcReturns(3)).impl });

    expect(result.ok).toBe(true);
    expect(result.message).toMatch(/較新|新於|高於/);
  });

  it("RPC 不存在(404,代表第一份 bundle 還沒貼) → 失敗,並提示先貼第一份 bundle", async () => {
    const result = await checkSchemaVersion({
      supabaseUrl: URL_BASE,
      publishableKey: KEY,
      required: 1,
      fetch: fakeFetch(rpcReturns({ code: "PGRST202", message: "Could not find the function" }, 404)).impl,
    });

    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/第一份|尚未|還沒/);
  });

  it("回應不是整數 / 連線例外 / 設定缺漏 → 都是失敗,不會崩潰", async () => {
    const bad = await checkSchemaVersion({ supabaseUrl: URL_BASE, publishableKey: KEY, required: 1, fetch: fakeFetch(rpcReturns({ x: 1 })).impl });
    expect(bad.ok).toBe(false);

    const down = await checkSchemaVersion({
      supabaseUrl: URL_BASE,
      publishableKey: KEY,
      required: 1,
      fetch: (async () => {
        throw new TypeError("fetch failed");
      }) as typeof fetch,
    });
    expect(down.ok).toBe(false);

    const noUrl = await checkSchemaVersion({ supabaseUrl: "", publishableKey: KEY, required: 1, fetch: fakeFetch(rpcReturns(1)).impl });
    expect(noUrl.ok).toBe(false);
    expect(noUrl.message).toMatch(/SUPABASE_URL/);

    const noKey = await checkSchemaVersion({ supabaseUrl: URL_BASE, publishableKey: "", required: 1, fetch: fakeFetch(rpcReturns(1)).impl });
    expect(noKey.ok).toBe(false);
    expect(noKey.message).toMatch(/SUPABASE_PUBLISHABLE_KEY/);
  });

  it("任何情況下訊息都不含金鑰(日誌會公開在 Actions)", async () => {
    const outcomes = await Promise.all([
      checkSchemaVersion({ supabaseUrl: URL_BASE, publishableKey: KEY, required: 3, fetch: fakeFetch(rpcReturns(2)).impl }),
      checkSchemaVersion({ supabaseUrl: URL_BASE, publishableKey: KEY, required: 1, fetch: fakeFetch(rpcReturns({}, 401)).impl }),
      checkSchemaVersion({
        supabaseUrl: URL_BASE,
        publishableKey: KEY,
        required: 1,
        fetch: (async () => {
          throw new Error(`boom ${KEY}`);
        }) as typeof fetch,
      }),
    ]);

    for (const o of outcomes) expect(o.message).not.toContain(KEY);
  });
});
