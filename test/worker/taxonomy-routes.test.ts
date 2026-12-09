import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeAuthHarness } from "./helpers/app.ts";

type Harness = Awaited<ReturnType<typeof makeAuthHarness>>;
beforeEach(() => {
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

const C1 = "c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1";
const C2 = "c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2";
const T1 = "a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1";

describe("GET /api/admin/taxonomy", () => {
  it("沒登入 → 401,資料庫完全沒被碰", async () => {
    const h = await makeAuthHarness();
    const res = await h.call("GET", "/api/admin/taxonomy");
    expect(res.status).toBe(401);
    expect(h.data.calls).toEqual([]);
  });

  it("擁有者:以使用者 JWT 呼叫 admin_taxonomy,回 camelCase 的分類與標籤(含文章數)", async () => {
    const h = await makeAuthHarness();
    h.data.on("admin_taxonomy", {
      categories: [
        { id: C1, name: "技術", parent_id: null, article_count: 3 },
        { id: C2, name: "前端", parent_id: C1, article_count: 0 },
      ],
      tags: [{ id: T1, name: "A", article_count: 2 }],
    });
    const cookies = await h.loginCookies();

    const res = await h.call("GET", "/api/admin/taxonomy", { cookies });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      categories: [
        { id: C1, name: "技術", parentId: null, articleCount: 3 },
        { id: C2, name: "前端", parentId: C1, articleCount: 0 },
      ],
      tags: [{ id: T1, name: "A", articleCount: 2 }],
    });
    expect(h.data.calls).toHaveLength(1);
    expect(h.data.calls[0]).toMatchObject({ kind: "rpc", name: "admin_taxonomy", args: {}, auth: { kind: "user" } });
  });

  it("上游回傳形狀不對 → 502 data_unavailable,不外洩上游內容", async () => {
    const h = await makeAuthHarness();
    h.data.on("admin_taxonomy", { categories: [{ id: C1, name: "技術", secret: "UPSTREAM-SECRET" }], tags: [] });
    const cookies = await h.loginCookies();

    const res = await h.call("GET", "/api/admin/taxonomy", { cookies });

    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain("UPSTREAM-SECRET");
  });
});

const catRow = (over: Record<string, unknown> = {}) => ({ id: C2, name: "新分類", parent_id: null, created_at: "2026-11-10T00:00:00+00:00", ...over });
const inserts = (h: Harness) => h.data.calls.filter((c) => c.kind === "insert");
const writesOf = (h: Harness) => h.data.calls.filter((c) => c.kind !== "select");

describe("POST /api/categories", () => {
  it("沒登入 → 401,資料庫完全沒被碰", async () => {
    const h = await makeAuthHarness();
    const res = await h.call("POST", "/api/categories", { body: { name: "x" } });
    expect(res.status).toBe(401);
    expect(h.data.calls).toEqual([]);
  });

  it("大分類:名稱修空白後新增,以使用者 JWT 寫入,回 201 與 camelCase;沒有父分類就不需要預檢讀取", async () => {
    const h = await makeAuthHarness();
    h.data.on("insert:categories", [catRow({ name: "技術" })]);
    const cookies = await h.loginCookies();

    const res = await h.call("POST", "/api/categories", { cookies, body: { name: "  技術 " } });

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ id: C2, name: "技術", parentId: null });
    expect(h.data.calls).toHaveLength(1);
    expect(inserts(h)[0]).toMatchObject({ name: "insert:categories", args: { name: "技術", parent_id: null }, auth: { kind: "user" } });
  });

  it("子分類:先讀全部分類預檢,父分類存在且是大分類 → 新增", async () => {
    const h = await makeAuthHarness();
    h.data.on("categories", [{ id: C1, name: "技術", parent_id: null }]);
    h.data.on("insert:categories", [catRow({ name: "前端", parent_id: C1 })]);
    const cookies = await h.loginCookies();

    const res = await h.call("POST", "/api/categories", { cookies, body: { name: "前端", parentId: C1 } });

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ id: C2, name: "前端", parentId: C1 });
    expect(inserts(h)[0]!.args).toEqual({ name: "前端", parent_id: C1 });
  });

  it("大寫的 parentId 也找得到父分類,並以小寫寫入資料層", async () => {
    const h = await makeAuthHarness();
    h.data.on("categories", [{ id: C1, name: "技術", parent_id: null }]);
    h.data.on("insert:categories", [catRow({ name: "前端", parent_id: C1 })]);
    const res = await h.call("POST", "/api/categories", { cookies: await h.loginCookies(), body: { name: "前端", parentId: C1.toUpperCase() } });
    expect(res.status).toBe(201);
    expect(inserts(h)[0]!.args).toEqual({ name: "前端", parent_id: C1 });
  });

  it("父分類不存在 → 404 category_not_found,沒有任何寫入", async () => {
    const h = await makeAuthHarness();
    h.data.on("categories", []);
    const cookies = await h.loginCookies();

    const res = await h.call("POST", "/api/categories", { cookies, body: { name: "前端", parentId: C1 } });

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: "category_not_found" });
    expect(writesOf(h)).toEqual([]);
  });

  it("父分類本身是子分類(會變三層)→ 409 category_depth,沒有任何寫入", async () => {
    const h = await makeAuthHarness();
    h.data.on("categories", [{ id: C1, name: "前端", parent_id: C2 }, { id: C2, name: "技術", parent_id: null }]);
    const cookies = await h.loginCookies();

    const res = await h.call("POST", "/api/categories", { cookies, body: { name: "x", parentId: C1 } });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "category_depth" });
    expect(writesOf(h)).toEqual([]);
  });

  it.each([
    ["未知欄位", { name: "x", status: "published" }],
    ["沒有名稱", { parentId: null }],
    ["名稱不是字串", { name: 5 }],
    ["名稱全是空白", { name: "   " }],
    ["名稱超過 100 字", { name: "字".repeat(101) }],
    ["parentId 不是 UUID", { name: "x", parentId: "not-a-uuid" }],
    ["body 不是物件", ["x"]],
  ])("請求不合法(%s)→ 400,沒有任何資料庫呼叫", async (_label, body) => {
    const h = await makeAuthHarness();
    const cookies = await h.loginCookies();

    const res = await h.call("POST", "/api/categories", { cookies, body });

    expect(res.status).toBe(400);
    expect(h.data.calls).toEqual([]);
  });

  it("名稱剛好 100 字可以;資料庫的觸發器拒絕(bad_request)→ 400,不外洩原因", async () => {
    const h = await makeAuthHarness();
    h.data.fail("insert:categories", "bad_request");
    const cookies = await h.loginCookies();

    const res = await h.call("POST", "/api/categories", { cookies, body: { name: "字".repeat(100) } });

    expect(res.status).toBe(400);
    expect(inserts(h)[0]!.args.name).toBe("字".repeat(100));
  });

  it("資料庫回傳形狀不對 / 上游故障 → 502", async () => {
    const h = await makeAuthHarness();
    const cookies = await h.loginCookies();
    h.data.on("insert:categories", [{ nope: true }]);
    expect((await h.call("POST", "/api/categories", { cookies, body: { name: "x" } })).status).toBe(502);
    h.data.fail("insert:categories", "upstream_error");
    expect((await h.call("POST", "/api/categories", { cookies, body: { name: "x" } })).status).toBe(502);
  });
});

const C3 = "c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3";
const updates = (h: Harness) => h.data.calls.filter((c) => c.kind === "update");

describe("PATCH /api/categories/:id", () => {
  // C1 技術(大)、C2 前端(C1 的子)、C3 設計(大,有子分類 C4 不在這裡用;見下方各案例自訂)
  const tree = [
    { id: C1, name: "技術", parent_id: null },
    { id: C2, name: "前端", parent_id: C1 },
    { id: C3, name: "設計", parent_id: null },
  ];
  const patch = async (h: Harness, id: string, body: unknown) => h.call("PATCH", `/api/categories/${id}`, { cookies: await h.loginCookies(), body });

  it("沒登入 → 401,資料庫完全沒被碰", async () => {
    const h = await makeAuthHarness();
    const res = await h.call("PATCH", `/api/categories/${C1}`, { body: { name: "x" } });
    expect(res.status).toBe(401);
    expect(h.data.calls).toEqual([]);
  });

  it("只改名:修空白後以 id 篩選更新(只送 name),回 200 與更新後的分類", async () => {
    const h = await makeAuthHarness();
    h.data.on("categories", tree);
    h.data.on("update:categories", [{ id: C2, name: "新名", parent_id: C1 }]);

    const res = await patch(h, C2, { name: " 新名 " });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: C2, name: "新名", parentId: C1 });
    expect(updates(h)[0]).toMatchObject({ name: "update:categories", args: { params: { id: `eq.${C2}` }, fields: { name: "新名" } }, auth: { kind: "user" } });
  });

  it("搬到另一個大分類 / 搬到最上層(parentId: null)都可以", async () => {
    const h = await makeAuthHarness();
    h.data.on("categories", tree);
    h.data.onCall("update:categories", (args) => [{ id: C2, name: "前端", parent_id: (args.fields as { parent_id: string | null }).parent_id }]);

    const a = await patch(h, C2, { parentId: C3 });
    expect(a.status).toBe(200);
    expect(await a.json()).toEqual({ id: C2, name: "前端", parentId: C3 });
    const b = await patch(h, C2, { parentId: null });
    expect(await b.json()).toEqual({ id: C2, name: "前端", parentId: null });
    expect(updates(h).map((c) => (c.args.fields as Obj).parent_id)).toEqual([C3, null]);
  });

  it("路徑與 parentId 的 UUID 大小寫不影響結果:當成同一個分類處理,並以小寫送給資料層", async () => {
    const h = await makeAuthHarness();
    h.data.on("categories", tree);
    h.data.onCall("update:categories", (args) => [{ id: C2, name: "前端", parent_id: (args.fields as { parent_id: string | null }).parent_id }]);

    const res = await patch(h, C2.toUpperCase(), { parentId: C3.toUpperCase() });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: C2, name: "前端", parentId: C3 });
    expect(updates(h)[0]!.args).toEqual({ params: { id: `eq.${C2}` }, fields: { parent_id: C3 } });
  });

  it("大寫的 parentId 指向自己的子孫:同樣偵測為成環(409),不會因大小寫不符而退成 404", async () => {
    const h = await makeAuthHarness();
    h.data.on("categories", tree);
    const res = await patch(h, C1, { parentId: C2.toUpperCase() });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "category_cycle" });
    expect(updates(h)).toEqual([]);
  });

  it.each([
    ["分類不存在", C3, { name: "x" }, [{ id: C1, name: "技術", parent_id: null }], 404, "category_not_found"],
    ["新父分類不存在", C2, { parentId: C3 }, tree.slice(0, 2), 404, "category_not_found"],
    ["掛在自己底下", C1, { parentId: C1 }, tree, 409, "category_cycle"],
    ["掛在自己的子孫底下", C1, { parentId: C2 }, tree, 409, "category_cycle"],
    ["新父分類是子分類(三層)", C3, { parentId: C2 }, tree, 409, "category_depth"],
    ["自己有子分類卻要掛到別人底下", C1, { parentId: C3 }, tree, 409, "category_has_children"],
  ])("預檢:%s → %d %s,沒有任何寫入", async (_label, id, body, rows, status, code) => {
    const h = await makeAuthHarness();
    h.data.on("categories", rows);

    const res = await patch(h, id, body);

    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ code });
    expect(writesOf(h)).toEqual([]);
  });

  it.each([
    ["沒有任何欄位", {}],
    ["未知欄位", { name: "x", createdAt: "2020-01-01" }],
    ["名稱空白", { name: " " }],
    ["名稱超過 100 字", { name: "字".repeat(101) }],
    ["parentId 不是 UUID", { parentId: "zzz" }],
  ])("請求不合法(%s)→ 400,沒有任何資料庫呼叫", async (_label, body) => {
    const h = await makeAuthHarness();
    expect((await patch(h, C2, body)).status).toBe(400);
    expect(h.data.calls).toEqual([]);
  });

  it("id 不是 UUID → 404,沒有任何資料庫呼叫", async () => {
    const h = await makeAuthHarness();
    expect((await patch(h, "not-a-uuid", { name: "x" })).status).toBe(404);
    expect(h.data.calls).toEqual([]);
  });

  it("更新沒有符合的列(預檢後被刪掉 / RLS 擋下)→ 404;資料庫拒絕 → 400;形狀不對 → 502", async () => {
    const h = await makeAuthHarness();
    h.data.on("categories", tree);
    h.data.on("update:categories", []);
    expect((await patch(h, C2, { name: "x" })).status).toBe(404);
    h.data.fail("update:categories", "bad_request");
    expect((await patch(h, C2, { name: "x" })).status).toBe(400);
    h.data.on("update:categories", [{ nope: 1 }]);
    expect((await patch(h, C2, { name: "x" })).status).toBe(502);
  });
});
type Obj = Record<string, unknown>;

describe("DELETE /api/categories/:id", () => {
  const tree = [
    { id: C1, name: "技術", parent_id: null },
    { id: C2, name: "前端", parent_id: C1 },
    { id: C3, name: "設計", parent_id: null },
  ];
  const del = async (h: Harness, id: string) => h.call("DELETE", `/api/categories/${id}`, { cookies: await h.loginCookies() });
  const removes = (h: Harness) => h.data.calls.filter((c) => c.kind === "remove");

  it("沒登入 → 401,資料庫完全沒被碰", async () => {
    const h = await makeAuthHarness();
    const res = await h.call("DELETE", `/api/categories/${C1}`);
    expect(res.status).toBe(401);
    expect(h.data.calls).toEqual([]);
  });

  it("路徑的 UUID 是大寫也能刪除,並以小寫送給資料層", async () => {
    const h = await makeAuthHarness();
    h.data.on("categories", tree);
    h.data.on("delete:categories", [{ id: C3, name: "設計", parent_id: null }]);
    const res = await del(h, C3.toUpperCase());
    expect(res.status).toBe(200);
    expect(removes(h)[0]!.args).toEqual({ id: `eq.${C3}` });
  });

  it("沒有子分類:以使用者 JWT 刪除,回 { deleted: true }(有文章也允許,文章變未分類由資料庫的外鍵處理)", async () => {
    const h = await makeAuthHarness();
    h.data.on("categories", tree);
    h.data.on("delete:categories", [{ id: C3, name: "設計", parent_id: null }]);

    const res = await del(h, C3);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true });
    expect(removes(h)[0]).toMatchObject({ name: "delete:categories", args: { id: `eq.${C3}` }, auth: { kind: "user" } });
  });

  it("有子分類 → 409 category_has_children,沒有任何寫入", async () => {
    const h = await makeAuthHarness();
    h.data.on("categories", tree);
    const res = await del(h, C1);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "category_has_children" });
    expect(writesOf(h)).toEqual([]);
  });

  it("分類不存在 → 404,沒有任何寫入;id 不是 UUID → 404 且不碰資料庫", async () => {
    const h = await makeAuthHarness();
    h.data.on("categories", [tree[0]]);
    const res = await del(h, C3);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: "category_not_found" });
    expect(writesOf(h)).toEqual([]);
    h.data.calls.length = 0;
    expect((await del(h, "zzz")).status).toBe(404);
    expect(h.data.calls).toEqual([]);
  });

  it("刪除沒有符合的列(預檢後被刪掉)→ 404;資料庫拒絕 → 400;上游故障 → 502", async () => {
    const h = await makeAuthHarness();
    h.data.on("categories", tree);
    h.data.on("delete:categories", []);
    expect((await del(h, C3)).status).toBe(404);
    h.data.fail("delete:categories", "bad_request");
    expect((await del(h, C3)).status).toBe(400);
    h.data.fail("delete:categories", "network_error");
    expect((await del(h, C3)).status).toBe(502);
  });
});

describe("POST /api/tags", () => {
  it("沒登入 → 401,資料庫完全沒被碰", async () => {
    const h = await makeAuthHarness();
    const res = await h.call("POST", "/api/tags", { body: { name: "x" } });
    expect(res.status).toBe(401);
    expect(h.data.calls).toEqual([]);
  });

  it("名稱修空白後新增,以使用者 JWT 寫入,回 201 { id, name }", async () => {
    const h = await makeAuthHarness();
    h.data.on("insert:tags", [{ id: T1, name: "TypeScript", created_at: "2026-11-10T00:00:00+00:00" }]);
    const cookies = await h.loginCookies();

    const res = await h.call("POST", "/api/tags", { cookies, body: { name: "  TypeScript " } });

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ id: T1, name: "TypeScript" });
    expect(inserts(h)[0]).toMatchObject({ name: "insert:tags", args: { name: "TypeScript" }, auth: { kind: "user" } });
  });

  it("重名(不分大小寫,資料庫回 conflict)→ 409 tag_exists", async () => {
    const h = await makeAuthHarness();
    h.data.fail("insert:tags", "conflict");
    const cookies = await h.loginCookies();

    const res = await h.call("POST", "/api/tags", { cookies, body: { name: "typescript" } });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "tag_exists" });
  });

  it.each([
    ["未知欄位", { name: "x", id: T1 }],
    ["沒有名稱", {}],
    ["名稱不是字串", { name: 1 }],
    ["名稱全是空白", { name: "  " }],
    ["名稱超過 50 字", { name: "a".repeat(51) }],
  ])("請求不合法(%s)→ 400,沒有任何資料庫呼叫", async (_label, body) => {
    const h = await makeAuthHarness();
    const res = await h.call("POST", "/api/tags", { cookies: await h.loginCookies(), body });
    expect(res.status).toBe(400);
    expect(h.data.calls).toEqual([]);
  });

  it("名稱剛好 50 字可以;資料庫拒絕 → 400;形狀不對 / 上游故障 → 502", async () => {
    const h = await makeAuthHarness();
    const cookies = await h.loginCookies();
    h.data.on("insert:tags", [{ id: T1, name: "a".repeat(50) }]);
    expect((await h.call("POST", "/api/tags", { cookies, body: { name: "a".repeat(50) } })).status).toBe(201);
    h.data.fail("insert:tags", "bad_request");
    expect((await h.call("POST", "/api/tags", { cookies, body: { name: "x" } })).status).toBe(400);
    h.data.on("insert:tags", [{ nope: 1 }]);
    expect((await h.call("POST", "/api/tags", { cookies, body: { name: "x" } })).status).toBe(502);
    h.data.fail("insert:tags", "upstream_error");
    expect((await h.call("POST", "/api/tags", { cookies, body: { name: "x" } })).status).toBe(502);
  });
});

describe("PATCH /api/tags/:id", () => {
  const patch = async (h: Harness, id: string, body: unknown) => h.call("PATCH", `/api/tags/${id}`, { cookies: await h.loginCookies(), body });

  it("沒登入 → 401,資料庫完全沒被碰", async () => {
    const h = await makeAuthHarness();
    const res = await h.call("PATCH", `/api/tags/${T1}`, { body: { name: "x" } });
    expect(res.status).toBe(401);
    expect(h.data.calls).toEqual([]);
  });

  it("改名:修空白後以 id 篩選更新(只送 name),回 200 { id, name }", async () => {
    const h = await makeAuthHarness();
    h.data.on("update:tags", [{ id: T1, name: "新名" }]);

    const res = await patch(h, T1, { name: " 新名 " });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: T1, name: "新名" });
    expect(updates(h)[0]).toMatchObject({ name: "update:tags", args: { params: { id: `eq.${T1}` }, fields: { name: "新名" } }, auth: { kind: "user" } });
  });

  it("改成別的標籤的名字(不分大小寫)→ 409 tag_exists;沒有符合的列 → 404 tag_not_found", async () => {
    const h = await makeAuthHarness();
    h.data.fail("update:tags", "conflict");
    const a = await patch(h, T1, { name: "dup" });
    expect(a.status).toBe(409);
    expect(await a.json()).toMatchObject({ code: "tag_exists" });
    h.data.on("update:tags", []);
    const b = await patch(h, T1, { name: "x" });
    expect(b.status).toBe(404);
    expect(await b.json()).toMatchObject({ code: "tag_not_found" });
  });

  it.each([
    ["沒有任何欄位", {}],
    ["未知欄位", { name: "x", extra: 1 }],
    ["名稱空白", { name: " " }],
    ["名稱超過 50 字", { name: "a".repeat(51) }],
  ])("請求不合法(%s)→ 400,沒有任何資料庫呼叫", async (_label, body) => {
    const h = await makeAuthHarness();
    expect((await patch(h, T1, body)).status).toBe(400);
    expect(h.data.calls).toEqual([]);
  });

  it("id 不是 UUID → 404 且不碰資料庫;資料庫拒絕 → 400;形狀不對 → 502", async () => {
    const h = await makeAuthHarness();
    expect((await patch(h, "zzz", { name: "x" })).status).toBe(404);
    expect(h.data.calls).toEqual([]);
    h.data.fail("update:tags", "bad_request");
    expect((await patch(h, T1, { name: "x" })).status).toBe(400);
    h.data.on("update:tags", [{ nope: 1 }]);
    expect((await patch(h, T1, { name: "x" })).status).toBe(502);
  });
});

describe("DELETE /api/tags/:id", () => {
  const del = async (h: Harness, id: string) => h.call("DELETE", `/api/tags/${id}`, { cookies: await h.loginCookies() });

  it("沒登入 → 401,資料庫完全沒被碰", async () => {
    const h = await makeAuthHarness();
    const res = await h.call("DELETE", `/api/tags/${T1}`);
    expect(res.status).toBe(401);
    expect(h.data.calls).toEqual([]);
  });

  it("以使用者 JWT 刪除(關聯由資料庫的外鍵連帶刪除),回 { deleted: true }", async () => {
    const h = await makeAuthHarness();
    h.data.on("delete:tags", [{ id: T1, name: "A" }]);
    const res = await del(h, T1);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true });
    expect(h.data.calls.find((c) => c.kind === "remove")).toMatchObject({ name: "delete:tags", args: { id: `eq.${T1}` }, auth: { kind: "user" } });
  });

  it("沒有符合的列 → 404 tag_not_found;id 不是 UUID → 404 且不碰資料庫;上游故障 → 502", async () => {
    const h = await makeAuthHarness();
    h.data.on("delete:tags", []);
    const a = await del(h, T1);
    expect(a.status).toBe(404);
    expect(await a.json()).toMatchObject({ code: "tag_not_found" });
    h.data.calls.length = 0;
    expect((await del(h, "zzz")).status).toBe(404);
    expect(h.data.calls).toEqual([]);
    h.data.fail("delete:tags", "network_error");
    expect((await del(h, T1)).status).toBe(502);
  });
});

describe("POST /api/tags/:id/merge", () => {
  const T2 = "b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2";
  const merge = async (h: Harness, id: string, body: unknown) => h.call("POST", `/api/tags/${id}/merge`, { cookies: await h.loginCookies(), body });
  const rpcs = (h: Harness) => h.data.calls.filter((c) => c.kind === "rpc");

  it("沒登入 → 401,資料庫完全沒被碰", async () => {
    const h = await makeAuthHarness();
    const res = await h.call("POST", `/api/tags/${T1}/merge`, { body: { targetId: T2 } });
    expect(res.status).toBe(401);
    expect(h.data.calls).toEqual([]);
  });

  it("兩個標籤都存在:先讀取確認,再以使用者 JWT 單一次呼叫 merge_tags(來源,目標),回 200 與目標標籤", async () => {
    const h = await makeAuthHarness();
    h.data.on("tags", [{ id: T1 }, { id: T2 }]);
    h.data.on("merge_tags", { id: T2, name: "B", created_at: "2026-11-01T00:00:00+00:00" });

    const res = await merge(h, T1, { targetId: T2 });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: T2, name: "B" });
    expect(rpcs(h)).toHaveLength(1);
    expect(rpcs(h)[0]).toMatchObject({ name: "merge_tags", args: { p_source: T1, p_target: T2 }, auth: { kind: "user" } });
  });

  it("來源與目標的 UUID 是大寫也能合併,並以小寫送給資料層", async () => {
    const h = await makeAuthHarness();
    h.data.on("tags", [{ id: T1 }, { id: T2 }]);
    h.data.on("merge_tags", { id: T2, name: "B", created_at: "2026-11-01T00:00:00+00:00" });
    const res = await merge(h, T1.toUpperCase(), { targetId: T2.toUpperCase() });
    expect(res.status).toBe(200);
    expect(rpcs(h)[0]).toMatchObject({ name: "merge_tags", args: { p_source: T1, p_target: T2 } });
  });

  it("來源或目標不存在 → 404 tag_not_found,沒有任何寫入", async () => {
    const h = await makeAuthHarness();
    h.data.on("tags", [{ id: T1 }]);
    const res = await merge(h, T1, { targetId: T2 });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: "tag_not_found" });
    h.data.on("tags", [{ id: T2 }]);
    expect((await merge(h, T1, { targetId: T2 })).status).toBe(404);
    expect(rpcs(h)).toEqual([]);
  });

  it("來源與目標只差在大小寫(其實是同一個標籤)→ 400,資料庫完全沒被碰", async () => {
    const h = await makeAuthHarness();
    const res = await merge(h, T1.toUpperCase(), { targetId: T1 });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "bad_request" });
    expect(h.data.calls).toEqual([]);
  });

  it.each([
    ["來源等於目標", T1, { targetId: T1 }],
    ["沒有 targetId", T1, {}],
    ["targetId 不是 UUID", T1, { targetId: "zzz" }],
    ["未知欄位", T1, { targetId: T2, extra: 1 }],
    ["body 不是物件", T1, "x"],
  ])("請求不合法(%s)→ 400,沒有任何資料庫呼叫", async (_label, id, body) => {
    const h = await makeAuthHarness();
    expect((await merge(h, id, body)).status).toBe(400);
    expect(h.data.calls).toEqual([]);
  });

  it("來源 id 不是 UUID → 404 且不碰資料庫;merge_tags 被拒絕 → 400;形狀不對 / 上游故障 → 502", async () => {
    const h = await makeAuthHarness();
    expect((await merge(h, "zzz", { targetId: T2 })).status).toBe(404);
    expect(h.data.calls).toEqual([]);
    h.data.on("tags", [{ id: T1 }, { id: T2 }]);
    h.data.fail("merge_tags", "bad_request");
    expect((await merge(h, T1, { targetId: T2 })).status).toBe(400);
    h.data.on("merge_tags", { nope: 1 });
    expect((await merge(h, T1, { targetId: T2 })).status).toBe(502);
    h.data.fail("merge_tags", "upstream_error");
    expect((await merge(h, T1, { targetId: T2 })).status).toBe(502);
  });
});

describe("批次文章操作 POST /api/articles/batch/{delete,category,tags}", () => {
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const A1 = uuid(1);
  const A2 = uuid(2);
  const T2 = "b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2";
  const batch = async (h: Harness, kind: string, body: unknown) => h.call("POST", `/api/articles/batch/${kind}`, { cookies: await h.loginCookies(), body });
  const rpcs = (h: Harness) => h.data.calls.filter((c) => c.kind === "rpc");
  // 每條路由:RPC 名稱、合法請求、預期的 RPC 參數
  const CASES = [
    { kind: "delete", rpc: "batch_delete_articles", body: { ids: [A1, A2] }, args: { p_ids: [A1, A2] } },
    { kind: "category", rpc: "batch_set_category", body: { ids: [A1, A2], categoryId: C1 }, args: { p_ids: [A1, A2], p_category_id: C1 } },
    { kind: "tags", rpc: "batch_add_tags", body: { ids: [A1, A2], tagIds: [T1, T2] }, args: { p_ids: [A1, A2], p_tag_ids: [T1, T2] } },
  ] as const;

  describe.each(CASES)("$kind", ({ kind, rpc, body, args }) => {
    it("沒登入 → 401,資料庫完全沒被碰", async () => {
      const h = await makeAuthHarness();
      const res = await h.call("POST", `/api/articles/batch/${kind}`, { body });
      expect(res.status).toBe(401);
      expect(h.data.calls).toEqual([]);
    });

    it("以使用者 JWT 單一次呼叫 RPC,回 { count }", async () => {
      const h = await makeAuthHarness();
      h.data.on(rpc, 2);
      const res = await batch(h, kind, body);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ count: 2 });
      expect(rpcs(h)).toHaveLength(1);
      expect(rpcs(h)[0]).toMatchObject({ name: rpc, args, auth: { kind: "user" } });
    });

    it("id 去重後才送出與計上限:101 個 id 其中有重複、去重後 100 個 → 可以", async () => {
      const h = await makeAuthHarness();
      h.data.on(rpc, 100);
      const ids = Array.from({ length: 100 }, (_, i) => uuid(i + 1));
      const res = await batch(h, kind, { ...body, ids: [...ids, ids[0]] });
      expect(res.status).toBe(200);
      expect((rpcs(h)[0]!.args.p_ids as string[]).length).toBe(100);
    });

    it.each([
      ["沒有 ids", (b: Obj) => ({ ...b, ids: undefined })],
      ["ids 是空陣列", (b: Obj) => ({ ...b, ids: [] })],
      ["ids 超過 100 個(去重後)", (b: Obj) => ({ ...b, ids: Array.from({ length: 101 }, (_, i) => uuid(i + 1)) })],
      ["ids 有非 UUID", (b: Obj) => ({ ...b, ids: [A1, "zzz"] })],
      ["ids 不是陣列", (b: Obj) => ({ ...b, ids: A1 })],
      ["未知欄位(例如夾帶 status)", (b: Obj) => ({ ...b, status: "published" })],
    ])("請求不合法(%s)→ 400,沒有任何資料庫呼叫", async (_label, mutate) => {
      const h = await makeAuthHarness();
      const res = await batch(h, kind, mutate(body as Obj));
      expect(res.status).toBe(400);
      expect(h.data.calls).toEqual([]);
    });

    it("資料庫拒絕(有 id / 分類 / 標籤不存在,整批回滾)→ 400,不外洩原因;形狀不對 / 上游故障 → 502", async () => {
      const h = await makeAuthHarness();
      h.data.fail(rpc, "bad_request");
      const a = await batch(h, kind, body);
      expect(a.status).toBe(400);
      expect(await a.json()).toEqual({ code: "bad_request", message: "請求內容不正確" });
      h.data.on(rpc, { nope: 1 });
      expect((await batch(h, kind, body)).status).toBe(502);
      h.data.fail(rpc, "network_error");
      expect((await batch(h, kind, body)).status).toBe(502);
    });
  });

  it("category:categoryId 必填;null = 改成未分類;非 UUID → 400", async () => {
    const h = await makeAuthHarness();
    h.data.on("batch_set_category", 2);
    expect((await batch(h, "category", { ids: [A1] })).status).toBe(400);
    expect((await batch(h, "category", { ids: [A1], categoryId: "zzz" })).status).toBe(400);
    expect(h.data.calls).toEqual([]);
    const res = await batch(h, "category", { ids: [A1], categoryId: null });
    expect(res.status).toBe(200);
    expect(rpcs(h)[0]!.args).toEqual({ p_ids: [A1], p_category_id: null });
  });

  it("tags:tagIds 必填、1–20 個(去重後)、都要是 UUID", async () => {
    const h = await makeAuthHarness();
    h.data.on("batch_add_tags", 1);
    for (const tagIds of [undefined, [], ["zzz"], Array.from({ length: 21 }, (_, i) => uuid(i + 1))]) {
      expect((await batch(h, "tags", { ids: [A1], tagIds })).status).toBe(400);
    }
    expect(h.data.calls).toEqual([]);
    const twenty = Array.from({ length: 20 }, (_, i) => uuid(i + 1));
    expect((await batch(h, "tags", { ids: [A1], tagIds: [...twenty, twenty[0]] })).status).toBe(200);
    expect((rpcs(h)[0]!.args.p_tag_ids as string[]).length).toBe(20);
  });
});

describe("所有擁有者路由:偽造 / 無效的 session cookie 一律 401,資料庫完全沒被碰", () => {
  const A1 = "00000000-0000-4000-8000-000000000001";
  const ROUTES: Array<[string, string, unknown]> = [
    ["GET", "/api/admin/taxonomy", undefined],
    ["POST", "/api/categories", { name: "x" }],
    ["PATCH", `/api/categories/${C1}`, { name: "x" }],
    ["DELETE", `/api/categories/${C1}`, undefined],
    ["POST", "/api/tags", { name: "x" }],
    ["PATCH", `/api/tags/${T1}`, { name: "x" }],
    ["DELETE", `/api/tags/${T1}`, undefined],
    ["POST", `/api/tags/${T1}/merge`, { targetId: C2 }],
    ["POST", "/api/articles/batch/delete", { ids: [A1] }],
    ["POST", "/api/articles/batch/category", { ids: [A1], categoryId: null }],
    ["POST", "/api/articles/batch/tags", { ids: [A1], tagIds: [T1] }],
  ];

  it.each(ROUTES)("%s %s", async (method, path, body) => {
    const h = await makeAuthHarness();
    const real = await h.loginCookies();
    // 每個 cookie 的值都換成無法驗證的假值(結構像 JWT,但簽章不是我們的金鑰;執行時拼接,避免被密鑰掃描器當成洩漏)
    const forged = Object.fromEntries(Object.keys(real).map((k) => [k, ["eyJ" + "hbGciOiJFUzI1NiJ9", "eyJ" + "zdWIiOiJ4In0", "forged-signature"].join(".")]));
    h.data.calls.length = 0;

    const res = await h.call(method, path, { cookies: forged, body });

    expect(res.status).toBe(401);
    expect(h.data.calls).toEqual([]);
  });

  it.each(ROUTES.filter(([m]) => m !== "GET"))("%s %s:缺 CSRF 標頭 → 403,資料庫完全沒被碰", async (method, path, body) => {
    const h = await makeAuthHarness();
    const cookies = await h.loginCookies();
    h.data.calls.length = 0;

    const res = await h.call(method, path, { cookies, body, headers: { "X-KB-CSRF": "" } });

    expect(res.status).toBe(403);
    expect(h.data.calls).toEqual([]);
  });
});

describe("GET /api/admin/taxonomy:文章數必須是非負整數(不信任上游形狀)", () => {
  it.each([["負數", -1], ["小數", 1.5], ["字串", "3"], ["null", null]])("分類的 article_count 是%s → 502", async (_label, bad) => {
    const h = await makeAuthHarness();
    h.data.on("admin_taxonomy", { categories: [{ id: C1, name: "技術", parent_id: null, article_count: bad }], tags: [] });
    expect((await h.call("GET", "/api/admin/taxonomy", { cookies: await h.loginCookies() })).status).toBe(502);
  });

  it.each([["負數", -1], ["小數", 1.5], ["字串", "3"], ["null", null]])("標籤的 article_count 是%s → 502", async (_label, bad) => {
    const h = await makeAuthHarness();
    h.data.on("admin_taxonomy", { categories: [], tags: [{ id: T1, name: "A", article_count: bad }] });
    expect((await h.call("GET", "/api/admin/taxonomy", { cookies: await h.loginCookies() })).status).toBe(502);
  });
});

describe("非標籤路由遇到上游唯一性衝突 → 409 conflict(通用,不外洩內容)", () => {
  it("分類新增 / 批次改分類", async () => {
    const h = await makeAuthHarness();
    const cookies = await h.loginCookies();
    h.data.fail("insert:categories", "conflict");
    const a = await h.call("POST", "/api/categories", { cookies, body: { name: "x" } });
    expect(a.status).toBe(409);
    expect((await a.json()) as unknown).toEqual({ code: "conflict", message: "資料衝突,請重新整理後再試" });
    h.data.fail("batch_set_category", "conflict");
    const b = await h.call("POST", "/api/articles/batch/category", { cookies, body: { ids: ["00000000-0000-4000-8000-000000000001"], categoryId: null } });
    expect(b.status).toBe(409);
  });
});

describe("批次刪除文章:連 Storage 裡的附件物件一起清", () => {
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const P1 = `${uuid(1)}/aaaaaaaa-0000-4000-8000-000000000001.png`;
  const P2 = `${uuid(2)}/aaaaaaaa-0000-4000-8000-000000000002.zip`;
  const run = async (h: Harness, ids = [uuid(1), uuid(2)]) => h.call("POST", "/api/articles/batch/delete", { cookies: await h.loginCookies(), body: { ids } });

  it("RPC 前先讀這些文章的附件物件鍵(id 去重後一次讀);RPC 成功後才盡力刪 Storage 物件", async () => {
    const h = await makeAuthHarness();
    h.data.on("attachments", [{ storage_path: P1 }, { storage_path: P2 }]);
    h.data.on("batch_delete_articles", 2);

    const res = await run(h, [uuid(1), uuid(2), uuid(1)]);

    expect(res.status).toBe(200);
    expect(h.data.calls.map((c) => `${c.kind}:${c.name}`)).toEqual(["select:attachments", "rpc:batch_delete_articles"]);
    expect(h.data.calls[0]!.args).toEqual({ select: "storage_path", article_id: `in.(${uuid(1)},${uuid(2)})`, storage_path: "not.is.null", limit: "1000" });
    expect(h.storage.of("remove")[0]).toMatchObject({ args: { paths: [P1, P2] }, auth: { kind: "user" } });
  });

  it("只選一篇 → 用 eq 過濾", async () => {
    const h = await makeAuthHarness();
    h.data.on("batch_delete_articles", 1);
    await run(h, [uuid(1)]);
    expect(h.data.calls[0]!.args).toMatchObject({ article_id: `eq.${uuid(1)}` });
  });

  it("RPC 被拒絕(整批回滾)→ 不刪任何物件;沒有附件 → 不呼叫 Storage", async () => {
    const h = await makeAuthHarness();
    h.data.on("attachments", [{ storage_path: P1 }]);
    h.data.fail("batch_delete_articles", "bad_request");
    expect((await run(h)).status).toBe(400);
    expect(h.storage.calls).toEqual([]);

    h.data.on("attachments", []);
    h.data.on("batch_delete_articles", 2);
    expect((await run(h)).status).toBe(200);
    expect(h.storage.calls).toEqual([]);
  });

  it("讀附件失敗 → 502,不呼叫 RPC(寧可不刪);Storage 刪不掉 → 仍回成功並記 attachment_cleanup_failed", async () => {
    const h = await makeAuthHarness();
    h.data.fail("attachments", "upstream_error");
    expect((await run(h)).status).toBe(502);
    expect(h.data.calls.filter((c) => c.kind === "rpc")).toEqual([]);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    h.data.on("attachments", [{ storage_path: P1 }]);
    h.data.on("batch_delete_articles", 2);
    h.storage.fail("remove", "upstream_error");
    expect((await run(h)).status).toBe(200);
    expect(warn.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>).find((e) => e.event === "attachment_cleanup_failed")).toMatchObject({ route: "POST /api/articles/batch/delete", orphaned: 1 });
  });

  it("其他兩種批次操作(改分類、加標籤)不碰附件", async () => {
    const h = await makeAuthHarness();
    h.data.on("batch_set_category", 1);
    await h.call("POST", "/api/articles/batch/category", { cookies: await h.loginCookies(), body: { ids: [uuid(1)], categoryId: null } });
    expect(h.data.calls.filter((c) => c.name === "attachments")).toEqual([]);
    expect(h.storage.calls).toEqual([]);
  });
});
