import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RELATED_MATCH_COUNT, RELATED_MAX_DISTANCE } from "../../src/worker/search/constants.ts";
import { makeAuthHarness } from "./helpers/app.ts";

type Harness = Awaited<ReturnType<typeof makeAuthHarness>>;
let logs: string[];
beforeEach(() => {
  logs = [];
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((l: unknown) => void logs.push(String(l)));
});
afterEach(() => vi.restoreAllMocks());

const ART = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const REL = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const row = (id = REL) => ({
  id, title: "相關文章", excerpt: "摘要", category_id: null, category_name: null, tags: [],
  created_at: "2026-11-01T00:00:00+00:00", updated_at: "2026-11-02T00:00:00+00:00", semantic_distance: 0.12,
});
const rpcs = (h: Harness) => h.data.calls.filter((c) => c.kind === "rpc" && c.name === "related_articles");

describe("GET /api/articles/:id/related", () => {
  it("以固定參數呼叫 RPC,回傳摘要;公開回應不含距離", async () => {
    const h = await makeAuthHarness();
    h.data.on("related_articles", [row()]);
    const res = await h.call("GET", `/api/articles/${ART}/related`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      items: [{ id: REL, title: "相關文章", excerpt: "摘要", categoryId: null, categoryName: null, tags: [], createdAt: "2026-11-01T00:00:00+00:00", updatedAt: "2026-11-02T00:00:00+00:00" }],
    });
    expect(rpcs(h)[0]).toMatchObject({ auth: { kind: "anon" }, args: { p_article_id: ART, p_match_count: RELATED_MATCH_COUNT, p_max_distance: RELATED_MAX_DISTANCE } });
  });

  it("請求夾帶的筆數、門檻一律無效", async () => {
    const h = await makeAuthHarness();
    h.data.on("related_articles", []);
    await h.call("GET", `/api/articles/${ART}/related?limit=99&maxDistance=2&p_match_count=10&p_max_distance=2`);
    expect(rpcs(h)[0]!.args).toEqual({ p_article_id: ART, p_match_count: RELATED_MATCH_COUNT, p_max_distance: RELATED_MAX_DISTANCE });
  });

  it("沒有相關文章 → 200 與空陣列(不洩漏文章是否存在或是否為草稿)", async () => {
    const h = await makeAuthHarness();
    h.data.on("related_articles", []);
    const res = await h.call("GET", `/api/articles/${ART}/related`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ items: [] });
  });

  it("id 不是 UUID → 404,資料庫完全沒被碰", async () => {
    const h = await makeAuthHarness();
    const res = await h.call("GET", "/api/articles/not-a-uuid/related");
    expect(res.status).toBe(404);
    expect(h.data.calls).toEqual([]);
  });

  it("匿名走邊緣快取(第二次只命中、不打資料庫);已登入(擁有者)繞過快取並以擁有者身分呼叫", async () => {
    const h = await makeAuthHarness();
    h.data.on("related_articles", [row()]);
    await h.call("GET", `/api/articles/${ART}/related`);
    logs.length = 0;
    await h.call("GET", `/api/articles/${ART}/related`);
    expect(rpcs(h)).toHaveLength(1);
    expect(logs.map((l) => JSON.parse(l)).find((e) => e.route === "GET /api/articles/:id/related")?.cache).toBe("hit");

    const cookies = await h.loginCookies();
    await h.call("GET", `/api/articles/${ART}/related`, { cookies });
    await h.call("GET", `/api/articles/${ART}/related`, { cookies });
    expect(rpcs(h)).toHaveLength(3);
    expect(rpcs(h)[2]!.auth).toMatchObject({ kind: "user" });
  });

  it("上游失敗 → 502;形狀不對 → 502", async () => {
    const h = await makeAuthHarness();
    h.data.fail("related_articles", "upstream_error");
    expect((await h.call("GET", `/api/articles/${ART}/related`)).status).toBe(502);
    const h2 = await makeAuthHarness();
    h2.data.on("related_articles", [{ unexpected: true }]);
    expect((await h2.call("GET", `/api/articles/${ART}/related`)).status).toBe(502);
  });
});
