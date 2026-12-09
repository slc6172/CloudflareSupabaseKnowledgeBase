import { describe, expect, it } from "vitest";
import { createDataClient } from "../../src/worker/supabase/data.ts";

const URL_BASE = "https://abcdefgh.supabase.co";
const KEY = "sb_publishable_TESTKEY_never_leak";
const USER_TOKEN = "user.jwt.token-never-leak";

function setup(respond: (init: RequestInit) => Response | Promise<Response>, timeoutMs?: number) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const impl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    return respond(init);
  }) as typeof fetch;
  return { calls, client: createDataClient({ url: URL_BASE, publishableKey: KEY, fetch: impl, timeoutMs }) };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const headersOf = (init: RequestInit) => new Headers(init.headers);

describe("rpc", () => {
  it("匿名:POST /rest/v1/rpc/<名稱>,apikey 與 Authorization 都是 publishable key,主體是 JSON 參數", async () => {
    const { calls, client } = setup(() => json([{ id: 1 }]));

    const result = await client.rpc("list_articles", { p_limit: 20 }, { kind: "anon" });

    expect(result).toEqual({ ok: true, data: [{ id: 1 }] });
    expect(calls[0]!.url).toBe(`${URL_BASE}/rest/v1/rpc/list_articles`);
    expect(calls[0]!.init.method).toBe("POST");
    const h = headersOf(calls[0]!.init);
    expect(h.get("apikey")).toBe(KEY);
    expect(h.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(h.get("content-type")).toBe("application/json");
    expect(h.get("accept")).toBe("application/json");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ p_limit: 20 });
  });

  it("已登入:apikey 仍是 publishable key,Authorization 改放使用者的 access token(PostgREST 才會以該使用者的角色與 RLS 執行)", async () => {
    const { calls, client } = setup(() => json([]));

    await client.rpc("get_article", { p_id: "x" }, { kind: "user", accessToken: USER_TOKEN });

    const h = headersOf(calls[0]!.init);
    expect(h.get("apikey")).toBe(KEY);
    expect(h.get("authorization")).toBe(`Bearer ${USER_TOKEN}`);
  });

  it.each(["list-articles", "List", "a b", "", "a;drop", "../x", "1abc"])("不合法的函式名稱 %j → 丟錯(程式錯誤,不會被送出)", async (name) => {
    const { calls, client } = setup(() => json([]));

    await expect(client.rpc(name, {}, { kind: "anon" })).rejects.toThrow();
    expect(calls).toEqual([]);
  });
});

describe("select", () => {
  it("GET /rest/v1/<資料表>?<查詢>:查詢參數會編碼;標頭與 rpc 相同", async () => {
    const { calls, client } = setup(() => json([{ id: "c1" }]));

    const result = await client.select("categories", { select: "id,name,parent_id", order: "name.asc", limit: "500" }, { kind: "anon" });

    expect(result).toEqual({ ok: true, data: [{ id: "c1" }] });
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/rest/v1/categories");
    expect(url.searchParams.get("select")).toBe("id,name,parent_id");
    expect(url.searchParams.get("order")).toBe("name.asc");
    expect(url.searchParams.get("limit")).toBe("500");
    expect(calls[0]!.init.method).toBe("GET");
    expect(headersOf(calls[0]!.init).get("authorization")).toBe(`Bearer ${KEY}`);
  });

  it("不合法的資料表名稱 → 丟錯", async () => {
    const { client } = setup(() => json([]));

    await expect(client.select("a/b", {}, { kind: "anon" })).rejects.toThrow();
  });
});

describe("錯誤對應(對外只有類別,不帶任何上游文字)", () => {
  it("400(例如標籤超過上限、參數不合法)→ bad_request", async () => {
    const { client } = setup(() => json({ code: "22023", message: "標籤篩選最多 10 個 SECRET-DETAIL" }, 400));

    const result = await client.rpc("list_articles", {}, { kind: "anon" });

    expect(result).toEqual({ ok: false, reason: "bad_request" });
    expect(JSON.stringify(result)).not.toContain("SECRET-DETAIL");
  });

  it.each([401, 403, 404, 406, 429, 500, 502, 503])("上游 %i → upstream_error(401 / 403 是金鑰或 JWT 問題、404 是函式不存在:都不是使用者的錯)", async (status) => {
    const { client } = setup(() => json({ message: "boom" }, status));

    expect(await client.rpc("x", {}, { kind: "anon" })).toEqual({ ok: false, reason: "upstream_error" });
  });

  it("上游 409(外鍵或唯一性衝突,例如指定了不存在的標籤)→ bad_request:呼叫端可以修正,不是上游故障", async () => {
    const { client } = setup(() => json({ message: "violates foreign key", details: "SECRET-DETAIL" }, 409));

    const result = await client.rpc("save_article", {}, { kind: "user", accessToken: USER_TOKEN });

    expect(result).toEqual({ ok: false, reason: "bad_request" });
    expect(JSON.stringify(result)).not.toContain("SECRET-DETAIL");
  });

  it("成功但回應不是 JSON 物件 / 陣列 / 數字 / 布林 → upstream_error(不信任上游形狀;數字與布林只為回傳標量的 RPC,見下方「標量回應」)", async () => {
    for (const body of ["not json", "null", '"text"']) {
      const { client } = setup(() => new Response(body, { status: 200 }));
      expect(await client.rpc("x", {}, { kind: "anon" })).toEqual({ ok: false, reason: "upstream_error" });
    }
  });

  it("連線例外 → network_error;逾時 → network_error(不會讓請求無限等待)", async () => {
    const down = createDataClient({ url: URL_BASE, publishableKey: KEY, fetch: (async () => { throw new TypeError(`boom ${KEY}`); }) as typeof fetch });
    expect(await down.rpc("x", {}, { kind: "anon" })).toEqual({ ok: false, reason: "network_error" });

    const { client } = setup(
      (init) => new Promise<Response>((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))),
      20,
    );
    expect(await client.rpc("x", {}, { kind: "anon" })).toEqual({ ok: false, reason: "network_error" });
  });

  it("任何結果都不含金鑰或使用者令牌", async () => {
    const results = [
      await setup(() => json({}, 500)).client.rpc("x", {}, { kind: "user", accessToken: USER_TOKEN }),
      await createDataClient({ url: URL_BASE, publishableKey: KEY, fetch: (async () => { throw new Error(`${KEY} ${USER_TOKEN}`); }) as typeof fetch }).rpc("x", {}, { kind: "user", accessToken: USER_TOKEN }),
    ];

    const all = JSON.stringify(results);
    expect(all).not.toContain(KEY);
    expect(all).not.toContain(USER_TOKEN);
  });
});

describe("remove", () => {
  it("DELETE /rest/v1/<資料表>?<條件>,要求回傳被刪除的列(Prefer: return=representation),身分標頭與 select 相同", async () => {
    const { calls, client } = setup(() => json([{ id: "x" }]));

    const result = await client.remove("articles", { id: "eq.abc" }, { kind: "user", accessToken: USER_TOKEN });

    expect(result).toEqual({ ok: true, data: [{ id: "x" }] });
    expect(calls[0]!.url).toBe(`${URL_BASE}/rest/v1/articles?id=eq.abc`);
    expect(calls[0]!.init.method).toBe("DELETE");
    expect(calls[0]!.init.body).toBeUndefined();
    const h = headersOf(calls[0]!.init);
    expect(h.get("prefer")).toBe("return=representation");
    expect(h.get("apikey")).toBe(KEY);
    expect(h.get("authorization")).toBe(`Bearer ${USER_TOKEN}`);
  });

  it("沒有符合的列 → 成功且是空陣列(由呼叫端決定是不是 404);其他方法不會帶 Prefer 標頭", async () => {
    const { calls, client } = setup(() => json([]));
    expect(await client.remove("articles", { id: "eq.none" }, { kind: "anon" })).toEqual({ ok: true, data: [] });
    await client.select("articles", {}, { kind: "anon" });
    expect(headersOf(calls[1]!.init).get("prefer")).toBeNull();
  });

  it("不合法的資料表名稱直接丟錯(只可能來自程式碼);上游錯誤只回類別", async () => {
    const { client } = setup(() => json({ message: "SECRET-DETAIL" }, 500));
    await expect(client.remove("articles;drop", {}, { kind: "anon" })).rejects.toThrow(RangeError);
    const result = await client.remove("articles", { id: "eq.abc" }, { kind: "anon" });
    expect(result).toEqual({ ok: false, reason: "upstream_error" });
  });
});

describe("remove 的篩選條件守衛(與 update 一致)", () => {
  it("沒有篩選條件 → 丟 RangeError 且不送出任何請求(避免整表刪除)", async () => {
    const { calls, client } = setup(() => json([]));

    await expect(client.remove("articles", {}, { kind: "user", accessToken: USER_TOKEN })).rejects.toThrow(RangeError);
    expect(calls).toEqual([]);
  });
});

describe("insert", () => {
  it("POST /rest/v1/<資料表>,主體是 JSON 列,Prefer: return=representation,回傳新建的列(陣列);已登入用使用者 token", async () => {
    const { calls, client } = setup(() => json([{ id: "c1", name: "新分類" }], 201));

    const result = await client.insert("categories", { name: "新分類", parent_id: null }, { kind: "user", accessToken: USER_TOKEN });

    expect(result).toEqual({ ok: true, data: [{ id: "c1", name: "新分類" }] });
    expect(calls[0]!.url).toBe(`${URL_BASE}/rest/v1/categories`);
    expect(calls[0]!.init.method).toBe("POST");
    const h = headersOf(calls[0]!.init);
    expect(h.get("apikey")).toBe(KEY);
    expect(h.get("authorization")).toBe(`Bearer ${USER_TOKEN}`);
    expect(h.get("content-type")).toBe("application/json");
    expect(h.get("prefer")).toBe("return=representation");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ name: "新分類", parent_id: null });
  });
});

describe("update", () => {
  it("PATCH /rest/v1/<資料表>?<篩選>,主體是要改的欄位,Prefer: return=representation,回傳被改的列(空陣列 = 沒有符合的列)", async () => {
    const { calls, client } = setup(() => json([{ id: "t1", name: "新名" }]));

    const result = await client.update("tags", { id: "eq.t1" }, { name: "新名" }, { kind: "user", accessToken: USER_TOKEN });

    expect(result).toEqual({ ok: true, data: [{ id: "t1", name: "新名" }] });
    expect(calls[0]!.url).toBe(`${URL_BASE}/rest/v1/tags?id=eq.t1`);
    expect(calls[0]!.init.method).toBe("PATCH");
    const h = headersOf(calls[0]!.init);
    expect(h.get("authorization")).toBe(`Bearer ${USER_TOKEN}`);
    expect(h.get("content-type")).toBe("application/json");
    expect(h.get("prefer")).toBe("return=representation");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ name: "新名" });
  });

  it("不合法的資料表名稱 → 丟錯,不送出;沒有篩選條件也丟錯(避免整表更新)", async () => {
    const { calls, client } = setup(() => json([]));

    await expect(client.update("tags;drop", { id: "eq.x" }, { name: "a" }, { kind: "anon" })).rejects.toThrow(RangeError);
    await expect(client.update("tags", {}, { name: "a" }, { kind: "anon" })).rejects.toThrow(RangeError);
    expect(calls).toEqual([]);
  });
});

describe("stale(樂觀並行控制)", () => {
  it("上游 409 且 body 的 code 是 PT409(save_article 的自訂錯誤碼)→ stale;結果不帶上游文字", async () => {
    const { client } = setup(() => json({ code: "PT409", message: "save_article: stale SECRET-DETAIL" }, 409));
    const result = await client.rpc("save_article", { p_id: "x" }, { kind: "user", accessToken: USER_TOKEN });
    expect(result).toEqual({ ok: false, reason: "stale" });
    expect(JSON.stringify(result)).not.toContain("SECRET");
  });
  it("PT409 但狀態碼不是 409 → 不採信(upstream_error)", async () => {
    const { client } = setup(() => json({ code: "PT409" }, 500));
    expect(await client.rpc("save_article", {}, { kind: "anon" })).toEqual({ ok: false, reason: "upstream_error" });
  });
  it("23505 仍是 conflict、外鍵違反仍是 bad_request(新分支不影響舊的)", async () => {
    expect(await setup(() => json({ code: "23505" }, 409)).client.rpc("save_article", {}, { kind: "anon" })).toEqual({ ok: false, reason: "conflict" });
    expect(await setup(() => json({ code: "23503" }, 409)).client.rpc("save_article", {}, { kind: "anon" })).toEqual({ ok: false, reason: "bad_request" });
  });
});

describe("conflict(唯一性衝突)", () => {
  it("上游 409 且 body 的 code 是 23505(唯一性違反)→ conflict;結果不帶上游文字", async () => {
    const { client } = setup(() => json({ code: "23505", message: "duplicate key SECRET-DETAIL", details: "Key (name)=(x) SECRET-DETAIL" }, 409));

    const result = await client.insert("tags", { name: "x" }, { kind: "user", accessToken: USER_TOKEN });

    expect(result).toEqual({ ok: false, reason: "conflict" });
    expect(JSON.stringify(result)).not.toContain("SECRET");
  });

  it.each([
    ["外鍵違反 23503", json({ code: "23503", message: "fk" }, 409)],
    ["沒有 code", json({ message: "x" }, 409)],
    ["body 不是 JSON", new Response("conflict", { status: 409 })],
  ])("上游 409 但不是 23505(%s)→ 仍是 bad_request", async (_name, response) => {
    const { client } = setup(() => response.clone());

    expect(await client.update("tags", { id: "eq.a" }, { name: "x" }, { kind: "anon" })).toEqual({ ok: false, reason: "bad_request" });
  });

  it("23505 但狀態碼不是 409 → 不採信(upstream_error)", async () => {
    const { client } = setup(() => json({ code: "23505" }, 500));

    expect(await client.insert("tags", { name: "x" }, { kind: "anon" })).toEqual({ ok: false, reason: "upstream_error" });
  });
});

describe("標量回應(回傳 integer 的 RPC,例如批次操作的筆數)", () => {
  it("PostgREST 對標量回傳裸 JSON 數字 → 原樣交給呼叫端", async () => {
    const { client } = setup(() => json(3));
    expect(await client.rpc("batch_delete_articles", { p_ids: [] }, { kind: "anon" })).toEqual({ ok: true, data: 3 });
  });

  it.each([["true", true], ["false", false]])("PostgREST 對 boolean 回傳裸 JSON %s → 原樣交給呼叫端(例如 replace_article_chunks)", async (_label, body) => {
    const { client } = setup(() => json(body));
    expect(await client.rpc("replace_article_chunks", { p_article_id: "a" }, { kind: "anon" })).toEqual({ ok: true, data: body });
  });

  it.each([["null", null], ["字串", "x"]])("標量只接受數字與布林:%s → upstream_error(仍不信任上游)", async (_label, body) => {
    const { client } = setup(() => json(body));
    expect(await client.rpc("batch_delete_articles", { p_ids: [] }, { kind: "anon" })).toEqual({ ok: false, reason: "upstream_error" });
  });
});
