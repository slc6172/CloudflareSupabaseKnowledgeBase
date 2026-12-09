import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/worker/app.ts";
import { ACCESS_LIST } from "../../src/worker/access-list.ts";
import { routes } from "../../src/worker/routes.ts";
import { makeAuthHarness } from "./helpers/app.ts";

type Harness = Awaited<ReturnType<typeof makeAuthHarness>>;
let logs: string[];
beforeEach(() => {
  logs = [];
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((l: unknown) => void logs.push(String(l)));
});
afterEach(() => vi.restoreAllMocks());

const U1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const U2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CAT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const ART = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const rpcRow = (over: Record<string, unknown> = {}) => ({
  id: ART,
  title: "Hello",
  excerpt: "Hello world",
  category_id: CAT,
  category_name: "Programming",
  tags: [{ id: U1, name: "react" }],
  created_at: "2026-10-01T00:00:00+00:00",
  updated_at: "2026-10-02T00:00:00+00:00",
  total_count: 42,
  ...over,
});
const events = () => logs.map((l) => JSON.parse(l)).filter((e) => typeof e.event === "string");
const anon = { kind: "anon" };

describe("GET /api/articles", () => {
  it("預設:以匿名身分呼叫 list_articles(limit 20、offset 0、無篩選),回應是 camelCase、total 取自 total_count、列內沒有 total_count", async () => {
    const h = await makeAuthHarness();
    h.data.on("list_articles", [rpcRow()]);

    const res = await h.call("GET", "/api/articles");

    expect(res.status).toBe(200);
    expect(h.data.calls).toEqual([{ kind: "rpc", name: "list_articles", args: { p_limit: 20, p_offset: 0, p_category_id: null, p_tag_ids: null }, auth: anon }]);
    expect(await res.json()).toEqual({
      items: [
        {
          id: ART,
          title: "Hello",
          excerpt: "Hello world",
          categoryId: CAT,
          categoryName: "Programming",
          tags: [{ id: U1, name: "react" }],
          createdAt: "2026-10-01T00:00:00+00:00",
          updatedAt: "2026-10-02T00:00:00+00:00",
        },
      ],
      page: 1,
      pageSize: 20,
      total: 42,
    });
  });

  it("page / pageSize 換算成 offset / limit;category 與 tags(逗號分隔、去重)對應成 RPC 參數", async () => {
    const h = await makeAuthHarness();

    await h.call("GET", `/api/articles?page=3&pageSize=10&category=${CAT}&tags=${U1},${U2},${U1}`);

    expect(h.data.calls[0]!.args).toEqual({ p_limit: 10, p_offset: 20, p_category_id: CAT, p_tag_ids: [U1, U2] });
  });

  it("沒有結果時 total 為 0;items 為空陣列", async () => {
    const h = await makeAuthHarness();
    h.data.on("list_articles", []);

    expect(await (await h.call("GET", "/api/articles")).json()).toEqual({ items: [], page: 1, pageSize: 20, total: 0 });
  });

  it.each([
    ["page=0", "page=0"],
    ["page=-1", "page=-1"],
    ["page 不是數字", "page=abc"],
    ["page 過大(> 500)", "page=501"],
    ["page 帶小數", "page=1.5"],
    ["pageSize=0", "pageSize=0"],
    ["pageSize 過大(> 50)", "pageSize=51"],
    ["pageSize 不是數字", "pageSize=abc"],
    ["category 不是 UUID", "category=not-a-uuid"],
    ["tags 含非 UUID", `tags=${U1},nope`],
    ["tags 含空段落", `tags=${U1},,${U2}`],
    ["tags 超過 10 個", `tags=${Array.from({ length: 11 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`).join(",")}`],
  ])("參數不合法(%s)→ 400 bad_request,而且不呼叫資料庫", async (_name, query) => {
    const h = await makeAuthHarness();

    const res = await h.call("GET", `/api/articles?${query}`);

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ code: "bad_request", message: expect.any(String) });
    expect(h.data.calls).toEqual([]);
  });

  it("不認得的查詢參數被忽略(不會傳給資料庫)", async () => {
    const h = await makeAuthHarness();

    const res = await h.call("GET", "/api/articles?evil=1&p_limit=100000&status=draft");

    expect(res.status).toBe(200);
    expect(h.data.calls[0]!.args).toEqual({ p_limit: 20, p_offset: 0, p_category_id: null, p_tag_ids: null });
  });

  it("已登入的擁有者:以使用者身分呼叫(帶該 access token),所以 RLS 讓擁有者看得到草稿", async () => {
    const h = await makeAuthHarness();
    const cookies = await h.loginCookies();

    await h.call("GET", "/api/articles", { cookies });

    expect(h.data.calls[0]!.auth).toEqual({ kind: "user", accessToken: cookies["__Host-kb_at"] });
  });

  it("上游回 400 → 400 bad_request;上游故障 / 連線失敗 → 502 data_unavailable(通用訊息)", async () => {
    const h = await makeAuthHarness();
    h.data.fail("list_articles", "bad_request");
    expect((await h.call("GET", "/api/articles")).status).toBe(400);

    for (const reason of ["upstream_error", "network_error"] as const) {
      h.data.fail("list_articles", reason);
      const res = await h.call("GET", "/api/articles");
      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ code: "data_unavailable", message: expect.any(String) });
    }
  });

  it("上游回傳的形狀不對(不是陣列、列缺欄位、型別錯誤)→ 502,不把怪資料轉給前端", async () => {
    const h = await makeAuthHarness();
    for (const bad of [{ not: "array" }, [{ id: 1, title: "x" }], [rpcRow({ title: null })], [rpcRow({ tags: "react" })], [rpcRow({ total_count: "many" })]]) {
      h.data.on("list_articles", bad);
      expect((await h.call("GET", "/api/articles")).status).toBe(502);
    }
  });

  it("上游失敗記 data_upstream_error(固定欄位、reason 為類別),日誌不含令牌、參數內容", async () => {
    const h = await makeAuthHarness();
    const cookies = await h.loginCookies();
    logs.length = 0;
    h.data.fail("list_articles", "upstream_error");

    await h.call("GET", `/api/articles?category=${CAT}`, { cookies });

    const event = events().find((e) => e.event === "data_upstream_error");
    expect(event).toMatchObject({ level: "error", route: "GET /api/articles", reason: "upstream_error" });
    expect(Object.keys(event).sort()).toEqual(["event", "level", "reason", "requestId", "route"]);
    expect(logs.join("\n")).not.toContain(cookies["__Host-kb_at"]!);
    expect(logs.join("\n")).not.toContain(CAT);
  });

  it("設定不合法 → 503", async () => {
    const app = createApp(routes, ACCESS_LIST, () => ({ ok: false }));

    expect((await app(new Request("https://kb.example/api/articles"))).status).toBe(503);
  });
});

describe("GET /api/articles/:id", () => {
  const detailRow = {
    id: ART,
    title: "Hello",
    content_md: "# Hi",
    status: "published",
    category: { id: CAT, name: "Programming", parent_id: null },
    tags: [{ id: U1, name: "react" }],
    created_at: "2026-10-01T00:00:00+00:00",
    updated_at: "2026-10-02T00:00:00+00:00",
  };

  it("已發布 → 200,camelCase 的單篇(含 contentMd、category、tags)", async () => {
    const h = await makeAuthHarness();
    h.data.on("get_article", [detailRow]);

    const res = await h.call("GET", `/api/articles/${ART}`);

    expect(res.status).toBe(200);
    expect(h.data.calls[0]).toMatchObject({ name: "get_article", args: { p_id: ART }, auth: anon });
    expect(await res.json()).toEqual({
      id: ART,
      title: "Hello",
      contentMd: "# Hi",
      status: "published",
      category: { id: CAT, name: "Programming", parentId: null },
      tags: [{ id: U1, name: "react" }],
      createdAt: "2026-10-01T00:00:00+00:00",
      updatedAt: "2026-10-02T00:00:00+00:00",
    });
  });

  it("沒有分類的文章 → category 為 null", async () => {
    const h = await makeAuthHarness();
    h.data.on("get_article", [{ ...detailRow, category: null }]);

    expect(((await (await h.call("GET", `/api/articles/${ART}`)).json()) as { category: unknown }).category).toBeNull();
  });

  it("草稿(對匿名 RPC 回零列)、不存在、id 格式不對 → 完全相同的 404(不洩漏草稿是否存在);格式不對根本不呼叫資料庫", async () => {
    const h = await makeAuthHarness();
    h.data.on("get_article", []);

    const draftOrMissing = await h.call("GET", `/api/articles/${ART}`);
    const callsAfterFirst = h.data.calls.length;
    const malformed = await h.call("GET", "/api/articles/not-a-uuid");

    expect(draftOrMissing.status).toBe(404);
    expect(malformed.status).toBe(404);
    expect(await draftOrMissing.text()).toBe(await malformed.text());
    expect(h.data.calls.length).toBe(callsAfterFirst);
  });

  it("擁有者:以使用者身分呼叫,RLS 讓他看得到草稿", async () => {
    const h = await makeAuthHarness();
    const cookies = await h.loginCookies();
    h.data.onCall("get_article", (_args, auth) => (auth.kind === "user" ? [{ ...detailRow, status: "draft" }] : []));

    const res = await h.call("GET", `/api/articles/${ART}`, { cookies });

    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe("draft");
  });

  it("上游故障 → 502;形狀不對 → 502", async () => {
    const h = await makeAuthHarness();
    h.data.fail("get_article", "network_error");
    expect((await h.call("GET", `/api/articles/${ART}`)).status).toBe(502);

    h.data.on("get_article", [{ ...detailRow, content_md: 5 }]);
    expect((await h.call("GET", `/api/articles/${ART}`)).status).toBe(502);
  });

  it("日誌的 route 是樣板,實際的文章 id 不進日誌", async () => {
    const h = await makeAuthHarness();
    h.data.on("get_article", []);

    await h.call("GET", `/api/articles/${ART}`);

    expect(logs.join("\n")).not.toContain(ART);
    expect(logs.map((l) => JSON.parse(l)).find((e) => e.route)?.route).toBe("GET /api/articles/:id");
  });
});

describe("GET /api/categories、/api/tags、/api/tags/usage", () => {
  it("categories:讀資料表(以 name 排序、有上限),回 { categories: [{ id, name, parentId }] }", async () => {
    const h = await makeAuthHarness();
    h.data.on("categories", [{ id: CAT, name: "Programming", parent_id: null }, { id: U1, name: "Frontend", parent_id: CAT }]);

    const res = await h.call("GET", "/api/categories");

    expect(h.data.calls[0]).toMatchObject({ kind: "select", name: "categories", args: { select: "id,name,parent_id", order: "name.asc", limit: "500" }, auth: anon });
    expect(await res.json()).toEqual({
      categories: [
        { id: CAT, name: "Programming", parentId: null },
        { id: U1, name: "Frontend", parentId: CAT },
      ],
    });
  });

  it("tags:讀資料表,回 { tags: [{ id, name }] }", async () => {
    const h = await makeAuthHarness();
    h.data.on("tags", [{ id: U1, name: "react" }]);

    const res = await h.call("GET", "/api/tags");

    expect(h.data.calls[0]).toMatchObject({ kind: "select", name: "tags", args: { select: "id,name", order: "name.asc", limit: "1000" } });
    expect(await res.json()).toEqual({ tags: [{ id: U1, name: "react" }] });
  });

  it("categories/usage:呼叫 category_usage,回 { categories: [{ id, name, parentId, articleCount }] };/api/categories 的格式不變", async () => {
    const h = await makeAuthHarness();
    h.data.on("category_usage", [
      { category_id: CAT, name: "Programming", parent_id: null, article_count: 125 },
      { category_id: U1, name: "Frontend", parent_id: CAT, article_count: 48 },
    ]);

    const res = await h.call("GET", "/api/categories/usage");

    expect(h.data.calls).toHaveLength(1);
    expect(h.data.calls[0]).toMatchObject({ kind: "rpc", name: "category_usage", auth: anon });
    expect(await res.json()).toEqual({
      categories: [
        { id: CAT, name: "Programming", parentId: null, articleCount: 125 },
        { id: U1, name: "Frontend", parentId: CAT, articleCount: 48 },
      ],
    });
  });

  it("categories/usage:匿名重複請求走邊緣快取;已登入以擁有者身分呼叫且不快取", async () => {
    const h = await makeAuthHarness();
    h.data.on("category_usage", [{ category_id: CAT, name: "Programming", parent_id: null, article_count: 1 }]);

    await h.call("GET", "/api/categories/usage");
    await h.call("GET", "/api/categories/usage");
    expect(h.data.calls).toHaveLength(1);

    const cookies = await h.loginCookies();
    await h.call("GET", "/api/categories/usage", { cookies });
    await h.call("GET", "/api/categories/usage", { cookies });
    expect(h.data.calls).toHaveLength(3);
    expect(h.data.calls[1]!.auth).not.toEqual(anon);
  });

  it("tags/usage:呼叫 tag_usage,回 { tags: [{ id, name, articleCount }] }(靜態路徑優先於 /api/tags/:id 之類的參數路由)", async () => {
    const h = await makeAuthHarness();
    h.data.on("tag_usage", [{ tag_id: U1, name: "react", article_count: 3 }]);

    const res = await h.call("GET", "/api/tags/usage");

    expect(h.data.calls[0]).toMatchObject({ kind: "rpc", name: "tag_usage" });
    expect(await res.json()).toEqual({ tags: [{ id: U1, name: "react", articleCount: 3 }] });
  });

  it.each([
    ["/api/categories", "categories"],
    ["/api/categories/usage", "category_usage"],
    ["/api/tags", "tags"],
    ["/api/tags/usage", "tag_usage"],
  ])("%s:上游失敗 → 502;形狀不對 → 502", async (path, name) => {
    const h = await makeAuthHarness();
    h.data.fail(name, "upstream_error");
    expect((await h.call("GET", path)).status).toBe(502);

    h.data.on(name, [{ unexpected: true }]);
    expect((await h.call("GET", path)).status).toBe(502);
  });
});

describe("匿名 GET 的邊緣快取(整合)", () => {
  it("匿名重複請求同一個網址:只打一次資料庫,第一次 miss、第二次 hit(請求日誌的 cache 欄位)", async () => {
    const h = await makeAuthHarness();
    h.data.on("list_articles", [rpcRow()]);

    await h.call("GET", "/api/articles?page=1");
    const firstCache = logs.map((l) => JSON.parse(l)).find((e) => e.route === "GET /api/articles")?.cache;
    logs.length = 0;
    const second = await h.call("GET", "/api/articles?page=1");

    expect(h.data.calls).toHaveLength(1);
    expect(((await second.json()) as { total: number }).total).toBe(42);
    expect(logs.map((l) => JSON.parse(l)).find((e) => e.route === "GET /api/articles")?.cache).toBe("hit");
    expect(firstCache).toBe("miss");
  });

  it("已登入的請求不經快取:每次都打資料庫,而且不會把擁有者的(含草稿)結果存進共用快取", async () => {
    const h = await makeAuthHarness();
    const cookies = await h.loginCookies();
    h.cacheLog.length = 0;

    await h.call("GET", "/api/articles", { cookies });
    await h.call("GET", "/api/articles", { cookies });

    expect(h.data.calls).toHaveLength(2);
    expect(h.cacheLog).toEqual([]);
  });

  it("404 與 502 不會被快取", async () => {
    const h = await makeAuthHarness();
    h.data.on("get_article", []);
    await h.call("GET", `/api/articles/${ART}`);
    await h.call("GET", `/api/articles/${ART}`);
    expect(h.data.calls.filter((c) => c.name === "get_article")).toHaveLength(2);

    h.data.fail("tag_usage", "upstream_error");
    await h.call("GET", "/api/tags/usage");
    await h.call("GET", "/api/tags/usage");
    expect(h.data.calls.filter((c) => c.name === "tag_usage")).toHaveLength(2);
  });

  it("PUBLIC_CACHE_TTL_SECONDS = 0 → 停用快取", async () => {
    const h = await makeAuthHarness({ publicCacheTtlSeconds: 0 });

    await h.call("GET", "/api/articles");
    await h.call("GET", "/api/articles");

    expect(h.data.calls).toHaveLength(2);
  });

  it("回給瀏覽器的永遠是 no-store", async () => {
    const h = await makeAuthHarness();

    expect((await h.call("GET", "/api/articles")).headers.get("cache-control")).toBe("no-store");
    expect((await h.call("GET", "/api/articles")).headers.get("cache-control")).toBe("no-store");
  });
});
