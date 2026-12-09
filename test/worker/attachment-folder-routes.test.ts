import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeAuthHarness } from "./helpers/app.ts";

type Harness = Awaited<ReturnType<typeof makeAuthHarness>>;
beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

const ART = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const FOLDER = "f0000000-0000-4000-8000-000000000001";
const CREATED = "2026-11-17T00:00:00+00:00";
type Obj = Record<string, unknown>;
const folderRow = (over: Obj = {}) => ({ id: FOLDER, article_id: ART, name: "講義", created_at: CREATED, ...over });
const writesOf = (h: Harness) => h.data.calls.filter((c) => c.kind !== "select");

describe("POST /api/articles/:id/folders(建立資料夾,擁有者)", () => {
  const post = async (h: Harness, body: unknown, id = ART) => h.call("POST", `/api/articles/${id}/folders`, { cookies: await h.loginCookies(), body });
  const ok = (h: Harness, inserted: Obj = folderRow()) => {
    h.data.on("articles", [{ id: ART }]);
    h.data.on("attachment_folders", []);
    h.data.on("insert:attachment_folders", [inserted]);
  };

  it("沒登入 → 401,資料庫完全沒被碰", async () => {
    const h = await makeAuthHarness();
    const res = await h.call("POST", `/api/articles/${ART}/folders`, { body: { name: "講義" } });
    expect(res.status).toBe(401);
    expect(h.data.calls).toEqual([]);
  });

  it("先確認文章存在與資料夾數,再以使用者 JWT 新增;回 201 與 camelCase", async () => {
    const h = await makeAuthHarness();
    ok(h);

    const res = await post(h, { name: "  講義  " });

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ id: FOLDER, articleId: ART, name: "講義", createdAt: CREATED });
    expect(h.data.calls.map((c) => `${c.kind}:${c.name}`)).toEqual(["select:articles", "select:attachment_folders", "insert:insert:attachment_folders"]);
    expect(h.data.calls.every((c) => c.auth.kind === "user")).toBe(true);
    expect(h.data.calls.find((c) => c.kind === "insert")!.args).toEqual({ article_id: ART, name: "講義" });
  });

  it.each([
    ["未知欄位", { name: "x", articleId: ART }],
    ["夾帶 id", { name: "x", id: FOLDER }],
    ["沒有 name", {}],
    ["name 不是字串", { name: 5 }],
    ["name 全是空白", { name: "   " }],
    ["name 含換行", { name: "a\nb" }],
    ["name 超過 100 字", { name: "a".repeat(101) }],
    ["body 不是物件", ["x"]],
  ])("請求不合法(%s)→ 400,沒有任何資料庫呼叫", async (_label, body) => {
    const h = await makeAuthHarness();
    const res = await post(h, body);
    expect(res.status).toBe(400);
    expect(h.data.calls).toEqual([]);
  });

  it("文章 id 不是 UUID → 404,不碰資料庫;大寫會正規化成小寫", async () => {
    const h = await makeAuthHarness();
    ok(h);
    expect((await post(h, { name: "x" }, "zzz")).status).toBe(404);
    expect(h.data.calls).toEqual([]);
    await post(h, { name: "x" }, ART.toUpperCase());
    expect(h.data.calls[0]!.args).toMatchObject({ id: `eq.${ART}` });
    expect(h.data.calls.find((c) => c.kind === "insert")!.args).toMatchObject({ article_id: ART });
  });

  it("文章不存在 → 404 article_not_found,沒有任何寫入", async () => {
    const h = await makeAuthHarness();
    h.data.on("articles", []);
    const res = await post(h, { name: "x" });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: "article_not_found" });
    expect(writesOf(h)).toEqual([]);
  });

  it("這篇文章已經有 20 個資料夾 → 409 folder_limit,沒有任何寫入;19 個還可以", async () => {
    const h = await makeAuthHarness();
    ok(h);
    const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `f0000000-0000-4000-8000-${String(i).padStart(12, "0")}` }));
    h.data.on("attachment_folders", rows(20));
    const res = await post(h, { name: "x" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "folder_limit" });
    expect(writesOf(h)).toEqual([]);
    h.data.on("attachment_folders", rows(19));
    expect((await post(h, { name: "x" })).status).toBe(201);
  });

  it("同名(資料庫唯一索引 23505)→ 409 folder_exists;其他資料庫拒絕 → 400 且不外洩原因", async () => {
    const h = await makeAuthHarness();
    ok(h);
    h.data.fail("insert:attachment_folders", "conflict");
    const dup = await post(h, { name: "x" });
    expect(dup.status).toBe(409);
    expect(await dup.json()).toMatchObject({ code: "folder_exists" });
    h.data.fail("insert:attachment_folders", "bad_request");
    const bad = await post(h, { name: "x" });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ code: "bad_request", message: "請求內容不正確" });
  });

  it("回傳形狀不對 / 上游故障 → 502,不外洩上游內容", async () => {
    const h = await makeAuthHarness();
    ok(h, { id: FOLDER, secret: "UPSTREAM-SECRET" });
    const bad = await post(h, { name: "x" });
    expect(bad.status).toBe(502);
    expect(await bad.text()).not.toContain("UPSTREAM-SECRET");
    h.data.fail("select:attachment_folders", "upstream_error");
    ok(h);
    h.data.fail("attachment_folders", "upstream_error");
    expect((await post(h, { name: "x" })).status).toBe(502);
  });
});

describe("PATCH /api/folders/:id(改名,擁有者)", () => {
  const patch = async (h: Harness, body: unknown, id = FOLDER) => h.call("PATCH", `/api/folders/${id}`, { cookies: await h.loginCookies(), body });
  const ok = (h: Harness) => {
    h.data.on("attachment_folders", [folderRow()]);
    h.data.on("update:attachment_folders", [folderRow({ name: "新名稱" })]);
  };

  it("沒登入 → 401,資料庫完全沒被碰", async () => {
    const h = await makeAuthHarness();
    const res = await h.call("PATCH", `/api/folders/${FOLDER}`, { body: { name: "x" } });
    expect(res.status).toBe(401);
    expect(h.data.calls).toEqual([]);
  });

  it("先確認資料夾存在,再以使用者 JWT 只更新 name(帶篩選條件);回 200 與 camelCase", async () => {
    const h = await makeAuthHarness();
    ok(h);

    const res = await patch(h, { name: "  新名稱 " });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: FOLDER, articleId: ART, name: "新名稱", createdAt: CREATED });
    expect(h.data.calls.map((c) => `${c.kind}:${c.name}`)).toEqual(["select:attachment_folders", "update:update:attachment_folders"]);
    expect(h.data.calls.every((c) => c.auth.kind === "user")).toBe(true);
    expect(h.data.calls[1]!.args).toEqual({ params: { id: `eq.${FOLDER}` }, fields: { name: "新名稱" } });
  });

  it.each([
    ["未知欄位", { name: "x", articleId: ART }],
    ["想改所屬文章", { article_id: ART }],
    ["沒有 name", {}],
    ["name 不是字串", { name: 5 }],
    ["name 含控制字元", { name: "a\u0001b" }],
    ["name 超過 100 字", { name: "a".repeat(101) }],
    ["body 不是物件", ["x"]],
  ])("請求不合法(%s)→ 400,沒有任何資料庫呼叫", async (_label, body) => {
    const h = await makeAuthHarness();
    const res = await patch(h, body);
    expect(res.status).toBe(400);
    expect(h.data.calls).toEqual([]);
  });

  it("id 不是 UUID → 404,不碰資料庫;大寫會正規化", async () => {
    const h = await makeAuthHarness();
    ok(h);
    expect((await patch(h, { name: "x" }, "zzz")).status).toBe(404);
    expect(h.data.calls).toEqual([]);
    await patch(h, { name: "x" }, FOLDER.toUpperCase());
    expect(h.data.calls[0]!.args).toMatchObject({ id: `eq.${FOLDER}` });
  });

  it("資料夾不存在 → 404 folder_not_found,沒有任何寫入", async () => {
    const h = await makeAuthHarness();
    h.data.on("attachment_folders", []);
    const res = await patch(h, { name: "x" });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: "folder_not_found" });
    expect(writesOf(h)).toEqual([]);
  });

  it("更新時列不見了(並行刪除)→ 404;同名 → 409 folder_exists;其他拒絕 → 400;形狀不對 → 502", async () => {
    const h = await makeAuthHarness();
    ok(h);
    h.data.on("update:attachment_folders", []);
    expect((await patch(h, { name: "x" })).status).toBe(404);
    h.data.fail("update:attachment_folders", "conflict");
    const dup = await patch(h, { name: "x" });
    expect(dup.status).toBe(409);
    expect(await dup.json()).toMatchObject({ code: "folder_exists" });
    h.data.fail("update:attachment_folders", "bad_request");
    expect((await patch(h, { name: "x" })).status).toBe(400);
    h.data.on("update:attachment_folders", [{ id: FOLDER, secret: "UPSTREAM-SECRET" }]);
    const bad = await patch(h, { name: "x" });
    expect(bad.status).toBe(502);
    expect(await bad.text()).not.toContain("UPSTREAM-SECRET");
  });
});

describe("DELETE /api/folders/:id(刪除資料夾,擁有者;附件保留、回到未分類)", () => {
  const del = async (h: Harness, id = FOLDER) => h.call("DELETE", `/api/folders/${id}`, { cookies: await h.loginCookies() });

  it("沒登入 → 401,資料庫完全沒被碰", async () => {
    const h = await makeAuthHarness();
    const res = await h.call("DELETE", `/api/folders/${FOLDER}`);
    expect(res.status).toBe(401);
    expect(h.data.calls).toEqual([]);
  });

  it("以使用者 JWT 只刪這一列(帶篩選條件),不碰 attachments 表(解除分組由資料庫的 on delete set null 負責);回 { deleted: true }", async () => {
    const h = await makeAuthHarness();
    h.data.on("delete:attachment_folders", [folderRow()]);

    const res = await del(h);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true });
    expect(h.data.calls.map((c) => `${c.kind}:${c.name}`)).toEqual(["remove:delete:attachment_folders"]);
    expect(h.data.calls[0]!.auth.kind).toBe("user");
    expect(h.data.calls[0]!.args).toEqual({ id: `eq.${FOLDER}` });
  });

  it("id 不是 UUID → 404,不碰資料庫;大寫會正規化", async () => {
    const h = await makeAuthHarness();
    h.data.on("delete:attachment_folders", [folderRow()]);
    expect((await del(h, "zzz")).status).toBe(404);
    expect(h.data.calls).toEqual([]);
    await del(h, FOLDER.toUpperCase());
    expect(h.data.calls[0]!.args).toEqual({ id: `eq.${FOLDER}` });
  });

  it("沒有符合的列(不存在或 RLS 擋下)→ 404 folder_not_found;資料庫錯誤 → 502;回傳形狀不對 → 502", async () => {
    const h = await makeAuthHarness();
    h.data.on("delete:attachment_folders", []);
    const none = await del(h);
    expect(none.status).toBe(404);
    expect(await none.json()).toMatchObject({ code: "folder_not_found" });
    h.data.fail("delete:attachment_folders", "upstream_error");
    expect((await del(h)).status).toBe(502);
    h.data.on("delete:attachment_folders", "oops" as never);
    expect((await del(h)).status).toBe(502);
  });
});

describe("PATCH /api/attachments/:id(指派資料夾,擁有者;只收 folderId)", () => {
  const ATT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const OTHER_ART = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const patch = async (h: Harness, body: unknown, id = ATT) => h.call("PATCH", `/api/attachments/${id}`, { cookies: await h.loginCookies(), body });
  const ok = (h: Harness) => {
    h.data.on("attachments", [{ id: ATT, article_id: ART }]);
    h.data.on("attachment_folders", [{ id: FOLDER, article_id: ART }]);
    h.data.on("update:attachments", [{ id: ATT, folder_id: FOLDER }]);
  };

  it("沒登入 → 401,資料庫完全沒被碰", async () => {
    const h = await makeAuthHarness();
    const res = await h.call("PATCH", `/api/attachments/${ATT}`, { body: { folderId: FOLDER } });
    expect(res.status).toBe(401);
    expect(h.data.calls).toEqual([]);
  });

  it("指派:確認附件與資料夾都存在且同一篇文章,再以使用者 JWT 只更新 folder_id(帶篩選條件);回 { id, folderId }", async () => {
    const h = await makeAuthHarness();
    ok(h);

    const res = await patch(h, { folderId: FOLDER.toUpperCase() });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: ATT, folderId: FOLDER });
    expect(h.data.calls.map((c) => `${c.kind}:${c.name}`)).toEqual(["select:attachments", "select:attachment_folders", "update:update:attachments"]);
    expect(h.data.calls.every((c) => c.auth.kind === "user")).toBe(true);
    expect(h.data.calls[0]!.args).toMatchObject({ id: `eq.${ATT}` });
    expect(h.data.calls[1]!.args).toMatchObject({ id: `eq.${FOLDER}` });
    expect(h.data.calls[2]!.args).toEqual({ params: { id: `eq.${ATT}` }, fields: { folder_id: FOLDER } });
  });

  it("移出資料夾(folderId: null):不查資料夾,更新為 null", async () => {
    const h = await makeAuthHarness();
    ok(h);
    h.data.on("update:attachments", [{ id: ATT, folder_id: null }]);

    const res = await patch(h, { folderId: null });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: ATT, folderId: null });
    expect(h.data.calls.map((c) => `${c.kind}:${c.name}`)).toEqual(["select:attachments", "update:update:attachments"]);
    expect(h.data.calls[1]!.args).toEqual({ params: { id: `eq.${ATT}` }, fields: { folder_id: null } });
  });

  it.each([
    ["未知欄位(想改檔名)", { folderId: FOLDER, fileName: "x" }],
    ["想改 status", { folderId: FOLDER, status: "ready" }],
    ["想改 article_id", { article_id: OTHER_ART }],
    ["沒有 folderId", {}],
    ["folderId 不是字串也不是 null", { folderId: 5 }],
    ["folderId 不是 UUID", { folderId: "zzz" }],
    ["folderId 是空字串", { folderId: "" }],
    ["body 不是物件", ["x"]],
  ])("請求不合法(%s)→ 400,沒有任何資料庫呼叫", async (_label, body) => {
    const h = await makeAuthHarness();
    const res = await patch(h, body);
    expect(res.status).toBe(400);
    expect(h.data.calls).toEqual([]);
  });

  it("附件 id 不是 UUID → 404,不碰資料庫;附件不存在 → 404 attachment_not_found,沒有任何寫入", async () => {
    const h = await makeAuthHarness();
    ok(h);
    expect((await patch(h, { folderId: null }, "zzz")).status).toBe(404);
    expect(h.data.calls).toEqual([]);
    h.data.on("attachments", []);
    const res = await patch(h, { folderId: FOLDER });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: "attachment_not_found" });
    expect(writesOf(h)).toEqual([]);
  });

  it("資料夾不存在 → 404 folder_not_found;資料夾屬於別篇文章 → 400 folder_mismatch;兩者都沒有任何寫入", async () => {
    const h = await makeAuthHarness();
    ok(h);
    h.data.on("attachment_folders", []);
    const missing = await patch(h, { folderId: FOLDER });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ code: "folder_not_found" });
    h.data.on("attachment_folders", [{ id: FOLDER, article_id: OTHER_ART }]);
    const mismatch = await patch(h, { folderId: FOLDER });
    expect(mismatch.status).toBe(400);
    expect(await mismatch.json()).toMatchObject({ code: "folder_mismatch" });
    expect(writesOf(h)).toEqual([]);
  });

  it("更新時附件不見了(並行刪除)→ 404;資料庫拒絕 → 400 且不外洩原因;形狀不對 → 502", async () => {
    const h = await makeAuthHarness();
    ok(h);
    h.data.on("update:attachments", []);
    expect((await patch(h, { folderId: FOLDER })).status).toBe(404);
    h.data.fail("update:attachments", "bad_request");
    const bad = await patch(h, { folderId: FOLDER });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ code: "bad_request", message: "請求內容不正確" });
    h.data.on("update:attachments", [{ id: ATT, folder_id: 5, secret: "UPSTREAM-SECRET" }]);
    const shape = await patch(h, { folderId: FOLDER });
    expect(shape.status).toBe(502);
    expect(await shape.text()).not.toContain("UPSTREAM-SECRET");
  });
});

describe("所有擁有者資料夾路由:偽造 / 無效的 session cookie → 401;缺 CSRF → 403;資料庫完全沒被碰", () => {
  const ATT_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const ROUTES: Array<[string, string, unknown]> = [
    ["POST", `/api/articles/${ART}/folders`, { name: "x" }],
    ["PATCH", `/api/folders/${FOLDER}`, { name: "x" }],
    ["DELETE", `/api/folders/${FOLDER}`, undefined],
    ["PATCH", `/api/attachments/${ATT_ID}`, { folderId: null }],
  ];

  it.each(ROUTES)("%s %s:偽造 cookie → 401", async (method, path, body) => {
    const h = await makeAuthHarness();
    const real = await h.loginCookies();
    // 結構像 JWT、但簽章不是我們的金鑰;執行時拼接,避免被密鑰掃描器當成洩漏
    const forged = Object.fromEntries(Object.keys(real).map((k) => [k, ["eyJ" + "hbGciOiJFUzI1NiJ9", "eyJ" + "zdWIiOiJ4In0", "forged-signature"].join(".")]));
    h.data.calls.length = 0;
    const res = await h.call(method, path, { cookies: forged, body });
    expect(res.status).toBe(401);
    expect(h.data.calls).toEqual([]);
  });

  it.each(ROUTES)("%s %s:沒有 cookie → 401", async (method, path, body) => {
    const h = await makeAuthHarness();
    const res = await h.call(method, path, { body });
    expect(res.status).toBe(401);
    expect(h.data.calls).toEqual([]);
  });

  it.each(ROUTES)("%s %s:缺 CSRF 標頭 → 403", async (method, path, body) => {
    const h = await makeAuthHarness();
    const cookies = await h.loginCookies();
    h.data.calls.length = 0;
    const res = await h.call(method, path, { cookies, body, headers: { "X-KB-CSRF": "" } });
    expect(res.status).toBe(403);
    expect(h.data.calls).toEqual([]);
  });
});
