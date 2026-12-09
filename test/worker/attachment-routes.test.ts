import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeAuthHarness } from "./helpers/app.ts";

type Harness = Awaited<ReturnType<typeof makeAuthHarness>>;
let warnings: string[];
let errors: string[];
beforeEach(() => {
  warnings = [];
  errors = [];
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation((line: unknown) => void warnings.push(String(line)));
  vi.spyOn(console, "error").mockImplementation((line: unknown) => void errors.push(String(line)));
});
afterEach(() => vi.restoreAllMocks());

const ART = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OBJ = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ATT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const CREATED = "2026-11-11T00:00:00+00:00";
const FOLDER = "f0000000-0000-4000-8000-000000000001";

type Obj = Record<string, unknown>;
const urlRow = (over: Obj = {}) => ({ id: ATT, article_id: ART, type: "url", file_name: "example.com", file_size: null, url: "https://example.com/doc", status: "ready", created_at: CREATED, ...over });
const fileRow = (over: Obj = {}) => ({ id: ATT, article_id: ART, type: "photo", file_name: "圖.png", file_size: 1234, url: null, status: "ready", storage_path: `${ART}/${OBJ}.png`, created_at: CREATED, ...over });
const inserts = (h: Harness) => h.data.calls.filter((c) => c.kind === "insert");
const writesOf = (h: Harness) => h.data.calls.filter((c) => c.kind !== "select");

describe("POST /api/attachments(外部連結)", () => {
  const post = async (h: Harness, body: unknown) => h.call("POST", "/api/attachments", { cookies: await h.loginCookies(), body });
  const ok = (h: Harness, insertedRow: Obj = urlRow()) => {
    h.data.on("articles", [{ id: ART }]);
    h.data.on("attachments", []);
    h.data.on("insert:attachments", [insertedRow]);
  };

  it("沒登入 → 401,資料庫完全沒被碰", async () => {
    const h = await makeAuthHarness();
    const res = await h.call("POST", "/api/attachments", { body: { articleId: ART, url: "https://example.com/" } });
    expect(res.status).toBe(401);
    expect(h.data.calls).toEqual([]);
  });

  it("先確認文章存在與附件數,再以使用者 JWT 新增(type url、狀態由資料庫預設 ready);回 201 與 camelCase", async () => {
    const h = await makeAuthHarness();
    ok(h);

    const res = await post(h, { articleId: ART, url: "https://example.com/doc", name: "  官網  " });

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ id: ATT, type: "url", fileName: "example.com", fileSize: null, url: "https://example.com/doc", status: "ready", createdAt: CREATED });
    expect(h.data.calls.map((c) => `${c.kind}:${c.name}`)).toEqual(["select:articles", "select:attachments", "insert:insert:attachments"]);
    expect(h.data.calls.every((c) => c.auth.kind === "user")).toBe(true);
    expect(inserts(h)[0]!.args).toEqual({ article_id: ART, type: "url", file_name: "官網", url: "https://example.com/doc" });
  });

  it("沒給名稱 → 用網址的主機名稱;文章 id 大寫會正規化成小寫(資料庫的物件鍵檢查要求小寫)", async () => {
    const h = await makeAuthHarness();
    ok(h);
    await post(h, { articleId: ART.toUpperCase(), url: "https://Docs.Example.com/a?b=1" });

    expect(inserts(h)[0]!.args).toEqual({ article_id: ART, type: "url", file_name: "docs.example.com", url: "https://Docs.Example.com/a?b=1" });
    expect(h.data.calls[0]!.args).toMatchObject({ id: `eq.${ART}` });
  });

  it.each([
    ["未知欄位", { articleId: ART, url: "https://example.com/", status: "ready" }],
    ["夾帶 type", { articleId: ART, url: "https://example.com/", type: "photo" }],
    ["沒有 articleId", { url: "https://example.com/" }],
    ["articleId 不是 UUID", { articleId: "zzz", url: "https://example.com/" }],
    ["沒有 url", { articleId: ART }],
    ["url 不是字串", { articleId: ART, url: 5 }],
    ["body 不是物件", ["x"]],
  ])("請求不合法(%s)→ 400,沒有任何資料庫呼叫", async (_label, body) => {
    const h = await makeAuthHarness();
    const res = await post(h, body);
    expect(res.status).toBe(400);
    expect(h.data.calls).toEqual([]);
  });

  it.each([
    ["javascript:", "javascript:alert(1)"], ["data:", "data:text/html,x"], ["ftp:", "ftp://example.com/"], ["相對路徑", "/a/b"], ["協定相對", "//evil.com"],
    ["內嵌帳密", "https://user:pass@example.com/"], ["含空白", "https://exa mple.com/"], ["含換行", "https://example.com/\nx"], ["太長", `https://example.com/${"a".repeat(2048)}`],
  ])("網址不合法(%s)→ 400 invalid_url,沒有任何資料庫呼叫", async (_label, url) => {
    const h = await makeAuthHarness();
    const res = await post(h, { articleId: ART, url });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "invalid_url" });
    expect(h.data.calls).toEqual([]);
  });

  it.each([["空白", "   "], ["含換行", "a\nb"], ["超過 255 字", "a".repeat(256)], ["不是字串", 5]])("名稱不合法(%s)→ 400 invalid_name,沒有任何資料庫呼叫", async (_label, name) => {
    const h = await makeAuthHarness();
    const res = await post(h, { articleId: ART, url: "https://example.com/", name });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "invalid_name" });
    expect(h.data.calls).toEqual([]);
  });

  it("文章不存在 → 404 article_not_found,沒有任何寫入", async () => {
    const h = await makeAuthHarness();
    h.data.on("articles", []);
    const res = await post(h, { articleId: ART, url: "https://example.com/" });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: "article_not_found" });
    expect(writesOf(h)).toEqual([]);
  });

  it("這篇文章已經有 50 個附件 → 409 attachment_limit,沒有任何寫入;49 個還可以", async () => {
    const h = await makeAuthHarness();
    ok(h);
    h.data.on("attachments", Array.from({ length: 50 }, (_, i) => ({ id: `d0000000-0000-4000-8000-${String(i).padStart(12, "0")}` })));
    const res = await post(h, { articleId: ART, url: "https://example.com/" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "attachment_limit" });
    expect(writesOf(h)).toEqual([]);

    h.data.on("attachments", Array.from({ length: 49 }, (_, i) => ({ id: `d0000000-0000-4000-8000-${String(i).padStart(12, "0")}` })));
    expect((await post(h, { articleId: ART, url: "https://example.com/" })).status).toBe(201);
  });

  it("資料庫拒絕 → 400 且不外洩原因;回傳形狀不對 / 上游故障 → 502", async () => {
    const h = await makeAuthHarness();
    ok(h);
    h.data.fail("insert:attachments", "bad_request");
    const a = await post(h, { articleId: ART, url: "https://example.com/" });
    expect(a.status).toBe(400);
    expect(await a.json()).toEqual({ code: "bad_request", message: "請求內容不正確" });
    h.data.on("insert:attachments", [{ nope: 1 }]);
    expect((await post(h, { articleId: ART, url: "https://example.com/" })).status).toBe(502);
    h.data.fail("insert:attachments", "upstream_error");
    expect((await post(h, { articleId: ART, url: "https://example.com/" })).status).toBe(502);
    h.data.fail("articles", "network_error");
    expect((await post(h, { articleId: ART, url: "https://example.com/" })).status).toBe(502);
  });
});

describe("GET /api/articles/:id/attachments(公開;可見性由 RLS 決定)", () => {
  const list = async (h: Harness, id = ART, withLogin = false) => h.call("GET", `/api/articles/${id}/attachments`, withLogin ? { cookies: await h.loginCookies() } : {});

  it("匿名:以匿名身分讀取(只選公開欄位、依建立時間排序),回 camelCase 清單;絕不含 storage_path", async () => {
    const h = await makeAuthHarness();
    h.data.on("attachments", [fileRow({ folder_id: FOLDER }), urlRow({ id: "d0000000-0000-4000-8000-000000000001" })]);
    h.data.on("attachment_folders", [{ id: FOLDER, name: "講義" }]);

    const res = await list(h);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      folders: [{ id: FOLDER, name: "講義" }],
      attachments: [
        { id: ATT, type: "photo", fileName: "圖.png", fileSize: 1234, url: null, status: "ready", createdAt: CREATED, folderId: FOLDER },
        { id: "d0000000-0000-4000-8000-000000000001", type: "url", fileName: "example.com", fileSize: null, url: "https://example.com/doc", status: "ready", createdAt: CREATED, folderId: null },
      ],
    });
    expect(h.data.calls).toHaveLength(2);
    expect(h.data.calls[0]).toMatchObject({ kind: "select", name: "attachments", auth: { kind: "anon" } });
    expect(h.data.calls[0]!.args).toEqual({ select: "id,type,file_name,file_size,url,status,created_at,folder_id", article_id: `eq.${ART}`, order: "created_at.asc", limit: "100" });
    expect(h.data.calls[1]).toMatchObject({ kind: "select", name: "attachment_folders", auth: { kind: "anon" } });
    expect(h.data.calls[1]!.args).toEqual({ select: "id,name", article_id: `eq.${ART}`, order: "name.asc", limit: "20" });
    expect(JSON.stringify(await (await list(h)).json())).not.toContain(OBJ);
  });

  it("擁有者:以使用者 JWT 讀取(RLS 讓他看到 pending 與草稿文章的附件)", async () => {
    const h = await makeAuthHarness();
    h.data.on("attachments", [fileRow({ status: "pending" })]);
    const res = await list(h, ART, true);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { attachments: Obj[] }).attachments[0]).toMatchObject({ status: "pending", folderId: null });
    expect(h.data.calls[0]).toMatchObject({ auth: { kind: "user" } });
  });

  it("沒有附件(或文章不存在 / 看不到)→ 空清單,不洩漏文章是否存在", async () => {
    const h = await makeAuthHarness();
    h.data.on("attachments", []);
    h.data.on("attachment_folders", []);
    expect(await (await list(h)).json()).toEqual({ folders: [], attachments: [] });
  });

  it("文章 id 大寫會正規化;不是 UUID → 404,不碰資料庫", async () => {
    const h = await makeAuthHarness();
    h.data.on("attachments", []);
    await list(h, ART.toUpperCase());
    expect(h.data.calls[0]!.args).toMatchObject({ article_id: `eq.${ART}` });
    h.data.calls.length = 0;
    expect((await list(h, "zzz")).status).toBe(404);
    expect(h.data.calls).toEqual([]);
  });

  it.each([["負數", -1], ["小數", 1.5], ["字串", "5"], ["undefined", undefined]])("目錄列的 file_size 是%s → 502(不信任上游形狀)", async (_label, bad) => {
    const h = await makeAuthHarness();
    h.data.on("attachments", [fileRow({ file_size: bad })]);
    expect((await list(h)).status).toBe(502);
  });

  it("回傳形狀不對 / 上游故障 → 502,不外洩上游內容", async () => {
    const h = await makeAuthHarness();
    h.data.on("attachments", [{ id: ATT, type: "photo", file_name: "x", secret: "UPSTREAM-SECRET" }]);
    const bad = await list(h);
    expect(bad.status).toBe(502);
    expect(await bad.text()).not.toContain("UPSTREAM-SECRET");
    h.data.fail("attachments", "upstream_error");
    expect((await list(h)).status).toBe(502);
  });

  it("匿名只看到「含至少一個可見附件」的資料夾:空資料夾與沒有可見附件的資料夾不外露", async () => {
    const h = await makeAuthHarness();
    const EMPTY = "f0000000-0000-4000-8000-000000000002";
    h.data.on("attachments", [fileRow({ folder_id: FOLDER }), urlRow({ id: "d0000000-0000-4000-8000-000000000001" })]);
    h.data.on("attachment_folders", [{ id: FOLDER, name: "講義" }, { id: EMPTY, name: "空的" }]);
    const body = (await (await list(h)).json()) as { folders: Obj[] };
    expect(body.folders).toEqual([{ id: FOLDER, name: "講義" }]);
  });

  it("擁有者看得到全部資料夾(含空的:編輯頁需要把附件指派進去)", async () => {
    const h = await makeAuthHarness();
    const EMPTY = "f0000000-0000-4000-8000-000000000002";
    h.data.on("attachments", []);
    h.data.on("attachment_folders", [{ id: FOLDER, name: "講義" }, { id: EMPTY, name: "空的" }]);
    const body = (await (await list(h, ART, true)).json()) as { folders: Obj[] };
    expect(body.folders).toEqual([{ id: FOLDER, name: "講義" }, { id: EMPTY, name: "空的" }]);
    expect(h.data.calls[1]).toMatchObject({ name: "attachment_folders", auth: { kind: "user" } });
  });

  it("附件的 folder_id 指到清單中沒有的資料夾 → 該附件算未分類(folderId: null),資料夾 id 不外露", async () => {
    const h = await makeAuthHarness();
    const GHOST = "f0000000-0000-4000-8000-000000000099";
    h.data.on("attachments", [fileRow({ folder_id: GHOST })]);
    h.data.on("attachment_folders", []);
    const body = (await (await list(h)).json()) as { attachments: Obj[] };
    expect(body.attachments[0]).toMatchObject({ folderId: null });
    expect(JSON.stringify(body)).not.toContain(GHOST);
  });

  it.each([[`數字`, 5], [`物件`, {}]])("目錄列的 folder_id 是%s → 502(不信任上游形狀)", async (_label, bad) => {
    const h = await makeAuthHarness();
    h.data.on("attachments", [fileRow({ folder_id: bad })]);
    h.data.on("attachment_folders", []);
    expect((await list(h)).status).toBe(502);
  });

  it("資料夾列形狀不對 / 讀取資料夾失敗 → 502,不外洩上游內容", async () => {
    const h = await makeAuthHarness();
    h.data.on("attachments", [fileRow()]);
    h.data.on("attachment_folders", [{ id: FOLDER, name: 5, secret: "UPSTREAM-SECRET" }]);
    const bad = await list(h);
    expect(bad.status).toBe(502);
    expect(await bad.text()).not.toContain("UPSTREAM-SECRET");
    h.data.on("attachment_folders", []);
    h.data.fail("attachment_folders", "upstream_error");
    expect((await list(h)).status).toBe(502);
  });

  it("回應預設 no-store(附件清單不進邊緣快取:新上傳的檔案要馬上看得到)", async () => {
    const h = await makeAuthHarness();
    h.data.on("attachments", []);
    expect((await list(h)).headers.get("cache-control")).toBe("no-store");
  });
});

describe("POST /api/attachments/upload-url(簽發簽名上傳 URL)", () => {
  const MAX = 20 * 1024 * 1024;
  const body = (over: Obj = {}) => ({ articleId: ART, fileName: "圖.png", size: 1234, ...over });
  const request = async (h: Harness, data: unknown) => h.call("POST", "/api/attachments/upload-url", { cookies: await h.loginCookies(), body: data });
  const ok = (h: Harness) => {
    h.data.on("articles", [{ id: ART }]);
    h.data.on("attachments", []);
    h.data.onCall("insert:attachments", (row) => [{ id: ATT, article_id: ART, type: row.type, file_name: row.file_name, file_size: row.file_size, url: null, status: "pending", created_at: CREATED, storage_path: row.storage_path }]);
    h.storage.onCall("createSignedUploadUrl", (args) => ({ ok: true, data: { uploadUrl: `https://storage.example/sign/${String(args.path)}?token=T` } }));
  };
  const nothingCalled = (h: Harness) => {
    expect(h.data.calls).toEqual([]);
    expect(h.storage.calls).toEqual([]);
  };

  it("沒登入 → 401,資料庫與 Storage 都沒被碰", async () => {
    const h = await makeAuthHarness();
    const res = await h.call("POST", "/api/attachments/upload-url", { body: body() });
    expect(res.status).toBe(401);
    nothingCalled(h);
  });

  it("預檢 → 以 pending 建立目錄列(物件鍵 = 文章 id / 新 uuid.副檔名)→ 以使用者 JWT 簽發 → 回 201;物件鍵不外洩", async () => {
    const h = await makeAuthHarness();
    ok(h);

    const res = await request(h, body());

    expect(res.status).toBe(201);
    const json = (await res.json()) as Obj;
    expect(json).toEqual({ id: ATT, type: "photo", fileName: "圖.png", uploadUrl: expect.stringMatching(/^https:\/\/storage\.example\/sign\//), apikey: h.config.publishableKey });
    expect(h.data.calls.map((c) => `${c.kind}:${c.name}`)).toEqual(["select:articles", "select:attachments", "insert:insert:attachments"]);
    const row = inserts(h)[0]!.args as Obj;
    expect(row).toEqual({ article_id: ART, type: "photo", file_name: "圖.png", storage_path: expect.stringMatching(new RegExp(`^${ART}/[0-9a-f-]{36}\\.png$`)), file_size: 1234, status: "pending" });
    expect(h.storage.of("createSignedUploadUrl")).toHaveLength(1);
    expect(h.storage.of("createSignedUploadUrl")[0]).toMatchObject({ args: { path: row.storage_path }, auth: { kind: "user" } });
    // 簽名 URL 本身必然含物件路徑;但回應不另外提供 storagePath 欄位(物件鍵是內部細節,前端不需要)
    expect(Object.keys(json).sort()).toEqual(["apikey", "fileName", "id", "type", "uploadUrl"]);
    expect(inserts(h)[0]!.auth.kind).toBe("user");
  });

  it("副檔名正規化成小寫(物件鍵);顯示名稱保留使用者輸入(修掉前後空白)", async () => {
    const h = await makeAuthHarness();
    ok(h);
    await request(h, body({ fileName: "  PHOTO.PNG ", size: 10 }));
    const row = inserts(h)[0]!.args as Obj;
    expect(row.file_name).toBe("PHOTO.PNG");
    expect(String(row.storage_path)).toMatch(/\.png$/);
  });

  it("文章 id 大寫會正規化成小寫:查詢、目錄列與物件鍵都是小寫(資料庫的物件鍵檢查要求小寫)", async () => {
    const h = await makeAuthHarness();
    ok(h);
    await request(h, body({ articleId: ART.toUpperCase() }));
    expect(h.data.calls[0]!.args).toMatchObject({ id: `eq.${ART}` });
    const row = inserts(h)[0]!.args as Obj;
    expect(row.article_id).toBe(ART);
    expect(String(row.storage_path).startsWith(`${ART}/`)).toBe(true);
  });

  it.each([["pdf", "pdf"], ["docx", "office_doc"], ["zip", "zip"], ["py", "code"], ["md", "md_file"], ["odt", "odf_doc"]])("%s → type %s", async (ext, type) => {
    const h = await makeAuthHarness();
    ok(h);
    expect(((await (await request(h, body({ fileName: `x.${ext}` }))).json()) as Obj).type).toBe(type);
    expect((inserts(h)[0]!.args as Obj).type).toBe(type);
  });

  it("每次簽發都用新的物件 uuid(兩次不會撞到同一個物件鍵)", async () => {
    const h = await makeAuthHarness();
    ok(h);
    await request(h, body());
    await request(h, body());
    const paths = inserts(h).map((c) => (c.args as Obj).storage_path);
    expect(new Set(paths).size).toBe(2);
  });

  it.each([
    ["未知欄位", body({ status: "ready" }), "bad_request"],
    ["夾帶 type", body({ type: "photo" }), "bad_request"],
    ["沒有 articleId", { fileName: "a.png", size: 1 }, "bad_request"],
    ["articleId 不是 UUID", body({ articleId: "zzz" }), "bad_request"],
    ["沒有 fileName", { articleId: ART, size: 1 }, "bad_request"],
    ["沒有 size", { articleId: ART, fileName: "a.png" }, "bad_request"],
    ["body 不是物件", ["x"], "bad_request"],
    ["檔名含換行", body({ fileName: "a\nb.png" }), "invalid_name"],
    ["檔名空白", body({ fileName: "  " }), "invalid_name"],
    ["檔名超過 255 字", body({ fileName: `${"a".repeat(252)}.png` }), "invalid_name"],
    ["svg", body({ fileName: "x.svg" }), "forbidden_type"],
    ["html", body({ fileName: "x.HTML" }), "forbidden_type"],
    ["js", body({ fileName: "x.js" }), "forbidden_type"],
    ["xml", body({ fileName: "x.xml" }), "forbidden_type"],
    ["未知副檔名", body({ fileName: "x.exe" }), "unsupported_type"],
    ["沒有副檔名", body({ fileName: "Makefile" }), "unsupported_type"],
    ["size 是 0", body({ size: 0 }), "invalid_size"],
    ["size 是負數", body({ size: -1 }), "invalid_size"],
    ["size 是小數", body({ size: 1.5 }), "invalid_size"],
    ["size 是字串", body({ size: "5" }), "invalid_size"],
    ["size 是 null", body({ size: null }), "invalid_size"],
  ])("請求不合法(%s)→ 400 %s,資料庫與 Storage 都沒被碰", async (_label, data, code) => {
    const h = await makeAuthHarness();
    const res = await request(h, data);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code });
    nothingCalled(h);
  });

  it("剛好 20 MiB 可以;多 1 位元組 → 413 file_too_large,資料庫與 Storage 都沒被碰", async () => {
    const h = await makeAuthHarness();
    ok(h);
    expect((await request(h, body({ size: MAX }))).status).toBe(201);
    const h2 = await makeAuthHarness();
    const res = await request(h2, body({ size: MAX + 1 }));
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: "file_too_large" });
    nothingCalled(h2);
  });

  it("文章不存在 → 404 article_not_found;已有 50 個附件 → 409 attachment_limit;都沒有任何寫入、沒有簽發", async () => {
    const h = await makeAuthHarness();
    ok(h);
    h.data.on("articles", []);
    const a = await request(h, body());
    expect(a.status).toBe(404);
    expect(await a.json()).toMatchObject({ code: "article_not_found" });
    h.data.on("articles", [{ id: ART }]);
    h.data.on("attachments", Array.from({ length: 50 }, (_, i) => ({ id: `d0000000-0000-4000-8000-${String(i).padStart(12, "0")}` })));
    const b = await request(h, body());
    expect(b.status).toBe(409);
    expect(await b.json()).toMatchObject({ code: "attachment_limit" });
    expect(writesOf(h)).toEqual([]);
    expect(h.storage.calls).toEqual([]);
  });

  it("簽發失敗 → 把剛建立的 pending 列刪掉(不留孤兒目錄列),回 502 storage_unavailable;刪除失敗也不改變回應", async () => {
    const h = await makeAuthHarness();
    ok(h);
    h.storage.fail("createSignedUploadUrl", "upstream_error");
    h.data.on("delete:attachments", [{ id: ATT }]);

    const res = await request(h, body());

    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ code: "storage_unavailable" });
    const removes = h.data.calls.filter((c) => c.kind === "remove");
    expect(removes).toHaveLength(1);
    expect(removes[0]).toMatchObject({ name: "delete:attachments", args: { id: `eq.${ATT}` }, auth: { kind: "user" } });

    h.data.fail("delete:attachments", "network_error");
    h.storage.fail("createSignedUploadUrl", "network_error");
    expect((await request(h, body())).status).toBe(502);
  });

  it("建立目錄列失敗:資料庫拒絕 → 400(不外洩原因)、上游故障 / 形狀不對 → 502;都不簽發", async () => {
    const h = await makeAuthHarness();
    ok(h);
    h.data.fail("insert:attachments", "bad_request");
    expect((await request(h, body())).status).toBe(400);
    h.data.fail("insert:attachments", "upstream_error");
    expect((await request(h, body())).status).toBe(502);
    h.data.on("insert:attachments", [{ nope: 1 }]);
    expect((await request(h, body())).status).toBe(502);
    expect(h.storage.calls).toEqual([]);
  });

  it("預檢讀取失敗 → 502,不寫入、不簽發", async () => {
    const h = await makeAuthHarness();
    ok(h);
    h.data.fail("articles", "upstream_error");
    expect((await request(h, body())).status).toBe(502);
    expect(writesOf(h)).toEqual([]);
    expect(h.storage.calls).toEqual([]);
  });

  it("上游給的 uploadUrl 不是字串 → 502(視為失敗並清掉列)", async () => {
    const h = await makeAuthHarness();
    ok(h);
    h.storage.on("createSignedUploadUrl", { uploadUrl: 5 });
    expect((await request(h, body())).status).toBe(502);
    expect(h.data.calls.filter((c) => c.kind === "remove")).toHaveLength(1);
  });
});

describe("POST /api/attachments/:id/confirm(確認上傳)", () => {
  const MAX = 20 * 1024 * 1024;
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);
  const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1]);
  const HTML = new TextEncoder().encode("<html><script>x</script>");
  const PATH = `${ART}/${OBJ}.png`;
  const pending = (over: Obj = {}) => fileRow({ status: "pending", file_size: 1234, storage_path: PATH, ...over });
  const confirm = async (h: Harness, id = ATT) => h.call("POST", `/api/attachments/${id}/confirm`, { cookies: await h.loginCookies() });
  const setup = (h: Harness, row: Obj = pending(), probe: unknown = { size: 5000, head: PNG }) => {
    h.data.on("attachments", [row]);
    h.data.onCall("update:attachments", (args) => [{ ...row, ...((args as { fields: Obj }).fields as Obj) }]);
    h.storage.on("probe", probe);
    h.data.on("delete:attachments", [{ id: ATT }]);
  };
  const events = (lines: string[]) => lines.map((l) => JSON.parse(l) as Obj);

  it("沒登入 → 401,資料庫與 Storage 都沒被碰", async () => {
    const h = await makeAuthHarness();
    const res = await h.call("POST", `/api/attachments/${ATT}/confirm`);
    expect(res.status).toBe(401);
    expect(h.data.calls).toEqual([]);
    expect(h.storage.calls).toEqual([]);
  });

  it("讀列 → 探測物件(16 位元組)→ 通過 → 以實際大小改成 ready;回 200", async () => {
    const h = await makeAuthHarness();
    setup(h);

    const res = await confirm(h);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: ATT, type: "photo", fileName: "圖.png", fileSize: 5000, url: null, status: "ready", createdAt: CREATED });
    expect(h.data.calls[0]).toMatchObject({ kind: "select", name: "attachments", auth: { kind: "user" } });
    expect(h.data.calls[0]!.args).toMatchObject({ id: `eq.${ATT}`, limit: "1" });
    expect(String((h.data.calls[0]!.args as Obj).select)).toContain("storage_path");
    expect(h.storage.of("probe")).toHaveLength(1);
    expect(h.storage.of("probe")[0]).toMatchObject({ args: { path: PATH, bytes: 16 }, auth: { kind: "user" } });
    const update = h.data.calls.find((c) => c.kind === "update")!;
    expect(update).toMatchObject({ name: "update:attachments", args: { params: { id: `eq.${ATT}` }, fields: { status: "ready", file_size: 5000 } }, auth: { kind: "user" } });
    expect(h.storage.of("remove")).toEqual([]);
  });

  it("冪等:已經是 ready(含連結)→ 直接 200,不探測、不更新", async () => {
    const h = await makeAuthHarness();
    setup(h, fileRow({ status: "ready" }));
    const res = await confirm(h);
    expect(res.status).toBe(200);
    expect(((await res.json()) as Obj).status).toBe("ready");
    expect(h.storage.calls).toEqual([]);
    expect(h.data.calls.filter((c) => c.kind === "update")).toEqual([]);

    h.data.on("attachments", [urlRow()]);
    expect((await confirm(h)).status).toBe(200);
    expect(h.storage.calls).toEqual([]);
  });

  it("附件不存在 → 404 attachment_not_found;id 不是 UUID → 404 且不碰資料庫", async () => {
    const h = await makeAuthHarness();
    h.data.on("attachments", []);
    const res = await confirm(h);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: "attachment_not_found" });
    h.data.calls.length = 0;
    expect((await confirm(h, "zzz")).status).toBe(404);
    expect(h.data.calls).toEqual([]);
  });

  it("瀏覽器還沒上傳完(物件不存在)→ 409 upload_incomplete;列保留(可以重試),不刪、不改", async () => {
    const h = await makeAuthHarness();
    setup(h);
    h.storage.fail("probe", "not_found");
    const res = await confirm(h);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "upload_incomplete" });
    expect(h.data.calls.filter((c) => c.kind === "update" || c.kind === "remove")).toEqual([]);
    expect(h.storage.of("remove")).toEqual([]);
  });

  it.each([["upstream_error"], ["network_error"], ["bad_request"]] as const)("Storage 故障(%s)→ 502 storage_unavailable;列保留(可以重試),不當成拒絕", async (reason) => {
    const h = await makeAuthHarness();
    setup(h);
    h.storage.fail("probe", reason);
    const res = await confirm(h);
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ code: "storage_unavailable" });
    expect(h.data.calls.filter((c) => c.kind === "update" || c.kind === "remove")).toEqual([]);
    expect(h.storage.of("remove")).toEqual([]);
    // 記 storage_upstream_error:只有類別,不含物件路徑
    const logged = errors.map((l) => JSON.parse(l) as Obj).find((e) => e.event === "storage_upstream_error")!;
    expect(logged).toMatchObject({ level: "error", route: "POST /api/attachments/:id/confirm", reason });
    expect(JSON.stringify(logged)).not.toContain(OBJ);
  });

  it.each([
    ["超過 20 MiB", { size: MAX + 1, head: PNG }, "too_large", "png"],
    ["空檔案", { size: 0, head: new Uint8Array(0) }, "empty", "png"],
    ["png 副檔名但內容是 jpg", { size: 100, head: JPG }, "bad_content", "png"],
    ["png 副檔名但內容是 HTML", { size: 100, head: HTML }, "bad_content", "png"],
    ["pdf 副檔名但內容是 HTML", { size: 100, head: HTML }, "bad_content", "pdf"],
    ["gif 副檔名但內容是 png", { size: 100, head: PNG }, "bad_content", "gif"],
  ])("驗證不通過(%s)→ 422 upload_rejected(%s):刪物件、刪列、記 upload_rejected 事件(不含檔名),不改成 ready", async (_label, probe, reason, ext) => {
    const h = await makeAuthHarness();
    const path = `${ART}/${OBJ}.${ext}`;
    setup(h, pending({ storage_path: path, file_name: "機密檔名.png" }), probe);

    const res = await confirm(h);

    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: "upload_rejected", reason });
    expect(h.storage.of("remove")).toHaveLength(1);
    expect(h.storage.of("remove")[0]).toMatchObject({ args: { paths: [path] }, auth: { kind: "user" } });
    expect(h.data.calls.filter((c) => c.kind === "remove")[0]).toMatchObject({ name: "delete:attachments", args: { id: `eq.${ATT}` }, auth: { kind: "user" } });
    expect(h.data.calls.filter((c) => c.kind === "update")).toEqual([]);
    const rejected = events(warnings).find((e) => e.event === "upload_rejected")!;
    expect(rejected).toMatchObject({ level: "warn", event: "upload_rejected", route: "POST /api/attachments/:id/confirm", reason });
    expect(rejected.requestId).toBeTruthy();
    expect(JSON.stringify(rejected)).not.toContain("機密檔名");
  });

  it("zip / office 等不檢查魔術數字的類型:內容是什麼都通過(只檢查圖片與 PDF);大小仍受上限限制", async () => {
    const h = await makeAuthHarness();
    setup(h, pending({ type: "zip", storage_path: `${ART}/${OBJ}.zip` }), { size: 100, head: HTML });
    expect((await confirm(h)).status).toBe(200);
    setup(h, pending({ type: "zip", storage_path: `${ART}/${OBJ}.zip` }), { size: MAX + 1, head: HTML });
    expect((await confirm(h)).status).toBe(422);
  });

  it("剛好 20 MiB 可以通過", async () => {
    const h = await makeAuthHarness();
    setup(h, pending(), { size: MAX, head: PNG });
    expect((await confirm(h)).status).toBe(200);
  });

  it("拒絕時清理失敗(Storage 刪不掉 / 列刪不掉)→ 仍回 422,並記 attachment_cleanup_failed(只有數量)", async () => {
    const h = await makeAuthHarness();
    setup(h, pending(), { size: 100, head: JPG });
    h.storage.fail("remove", "upstream_error");
    const res = await confirm(h);
    expect(res.status).toBe(422);
    expect(events(warnings).find((e) => e.event === "attachment_cleanup_failed")).toMatchObject({ level: "warn", route: "POST /api/attachments/:id/confirm", orphaned: 1 });

    warnings.length = 0;
    h.storage.on("remove");
    h.data.fail("delete:attachments", "upstream_error");
    expect((await confirm(h)).status).toBe(422);
    expect(events(warnings).find((e) => e.event === "attachment_cleanup_failed")).toMatchObject({ orphaned: 1 });
  });

  it("更新失敗:沒有符合的列 → 404;資料庫拒絕 → 400;上游故障 / 形狀不對 → 502", async () => {
    const h = await makeAuthHarness();
    setup(h);
    h.data.on("update:attachments", []);
    expect((await confirm(h)).status).toBe(404);
    h.data.fail("update:attachments", "bad_request");
    expect((await confirm(h)).status).toBe(400);
    h.data.fail("update:attachments", "upstream_error");
    expect((await confirm(h)).status).toBe(502);
    h.data.on("update:attachments", [{ nope: 1 }]);
    expect((await confirm(h)).status).toBe(502);
  });

  it("目錄列壞掉(檔案列沒有 storage_path)/ 讀列故障 / 形狀不對 → 502,不探測", async () => {
    const h = await makeAuthHarness();
    setup(h, pending({ storage_path: null }));
    expect((await confirm(h)).status).toBe(502);
    h.data.on("attachments", [{ nope: 1 }]);
    expect((await confirm(h)).status).toBe(502);
    h.data.fail("attachments", "upstream_error");
    expect((await confirm(h)).status).toBe(502);
    expect(h.storage.calls).toEqual([]);
  });
});

describe("GET /api/attachments/:id/content(串流下載)", () => {
  const PATH = `${ART}/${OBJ}.png`;
  const BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5, 6]);
  const stream = (bytes: Uint8Array = BYTES) => new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bytes); c.close(); } });
  const download = async (h: Harness, query = "", withLogin = false, id = ATT) => h.call("GET", `/api/attachments/${id}/content${query}`, withLogin ? { cookies: await h.loginCookies() } : {});
  const setup = (h: Harness, row: Obj = fileRow({ storage_path: PATH })) => {
    h.data.on("attachments", [row]);
    h.storage.onCall("get", () => ({ ok: true, data: { body: stream(), size: BYTES.byteLength } }));
  };

  it("匿名:以匿名身分讀目錄列與物件,位元組原樣串流;標頭完全由我們決定(含不被頁面 CSP 蓋掉的 sandbox)", async () => {
    const h = await makeAuthHarness();
    setup(h);

    const res = await download(h);

    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(BYTES);
    expect(h.data.calls[0]).toMatchObject({ kind: "select", name: "attachments", auth: { kind: "anon" } });
    expect(h.data.calls[0]!.args).toMatchObject({ id: `eq.${ATT}`, limit: "1" });
    expect(h.storage.of("get")[0]).toMatchObject({ args: { path: PATH }, auth: { kind: "anon" } });
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="_\.png"; filename\*=UTF-8''%E5%9C%96\.png$/);
    expect(res.headers.get("content-length")).toBe(String(BYTES.byteLength));
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(res.headers.get("x-request-id")).toBeTruthy();
    expect(res.headers.get("strict-transport-security")).toMatch(/max-age/); // 其餘安全標頭照常補上
  });

  it("?inline=1:圖片 / PDF 才會 inline;其他類型(zip、程式碼)仍強制下載;沒有 ?inline 一律下載", async () => {
    const h = await makeAuthHarness();
    setup(h);
    expect((await download(h, "?inline=1")).headers.get("content-disposition")).toMatch(/^inline;/);
    expect((await download(h, "?inline=0")).headers.get("content-disposition")).toMatch(/^attachment;/);
    expect((await download(h, "?inline=true")).headers.get("content-disposition")).toMatch(/^attachment;/);
    expect((await download(h)).headers.get("content-disposition")).toMatch(/^attachment;/);
    setup(h, fileRow({ type: "zip", storage_path: `${ART}/${OBJ}.zip` }));
    expect((await download(h, "?inline=1")).headers.get("content-disposition")).toMatch(/^attachment;/);
    expect((await download(h, "?inline=1")).headers.get("content-type")).toBe("application/zip");
    setup(h, fileRow({ type: "code", storage_path: `${ART}/${OBJ}.py`, file_name: "x.py" }));
    const code = await download(h, "?inline=1");
    expect(code.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(code.headers.get("content-type")).toBe("application/octet-stream");
  });

  it("擁有者:以使用者 JWT 讀取", async () => {
    const h = await makeAuthHarness();
    setup(h);
    expect((await download(h, "", true)).status).toBe(200);
    expect(h.data.calls[0]).toMatchObject({ auth: { kind: "user" } });
    expect(h.storage.of("get")[0]).toMatchObject({ auth: { kind: "user" } });
  });

  it("資料庫的類型欄說 pdf,但物件鍵的副檔名是 png:Content-Type 以物件鍵的副檔名為準(image/png),不是 application/pdf", async () => {
    const h = await makeAuthHarness();
    setup(h, fileRow({ type: "pdf", storage_path: `${ART}/${OBJ}.png`, file_name: "a.pdf" }));
    expect((await download(h)).headers.get("content-type")).toBe("image/png");
  });

  it("Content-Type 由物件鍵的副檔名決定,不採用資料庫的其他欄位;沒有 Content-Length 時不帶", async () => {
    const h = await makeAuthHarness();
    setup(h, fileRow({ type: "pdf", storage_path: `${ART}/${OBJ}.pdf`, file_name: "a.pdf" }));
    h.storage.onCall("get", () => ({ ok: true, data: { body: stream(), size: null } }));
    const res = await download(h);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("content-length")).toBeNull();
  });

  it.each([
    ["附件不存在(或匿名看不到)", () => [] as Obj[]],
    ["還是 pending(連擁有者也不能下載未確認的檔案)", () => [fileRow({ status: "pending", storage_path: PATH })]],
    ["外部連結(沒有檔案可下載)", () => [urlRow()]],
  ])("%s → 404,Storage 沒被碰", async (_label, rows) => {
    const h = await makeAuthHarness();
    h.data.on("attachments", rows());
    h.storage.on("get", { body: stream(), size: 1 });
    const res = await download(h);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: "attachment_not_found" });
    expect(h.storage.calls).toEqual([]);
  });

  it("id 不是 UUID → 404,不碰資料庫與 Storage", async () => {
    const h = await makeAuthHarness();
    expect((await download(h, "", false, "zzz")).status).toBe(404);
    expect(h.data.calls).toEqual([]);
    expect(h.storage.calls).toEqual([]);
  });

  it("目錄列有、物件卻不見了 → 404(並記 storage_upstream_error 方便對帳);Storage 故障 → 502 storage_unavailable;都只記類別", async () => {
    const h = await makeAuthHarness();
    setup(h);
    h.storage.fail("get", "not_found");
    const missing = await download(h);
    expect(missing.status).toBe(404);
    expect(errors.map((l) => JSON.parse(l) as Obj).find((e) => e.event === "storage_upstream_error")).toMatchObject({ level: "error", route: "GET /api/attachments/:id/content", reason: "not_found" });

    errors.length = 0;
    h.storage.fail("get", "upstream_error");
    const failed = await download(h);
    expect(failed.status).toBe(502);
    expect(await failed.json()).toMatchObject({ code: "storage_unavailable" });
    const logged = errors.map((l) => JSON.parse(l) as Obj).find((e) => e.event === "storage_upstream_error")!;
    expect(logged.reason).toBe("upstream_error");
    expect(JSON.stringify(logged)).not.toContain(OBJ);
  });

  it("目錄列壞掉(檔案列沒有 storage_path)/ 讀列故障 / 形狀不對 → 502", async () => {
    const h = await makeAuthHarness();
    setup(h, fileRow({ storage_path: null }));
    expect((await download(h)).status).toBe(502);
    h.data.on("attachments", [{ nope: 1 }]);
    expect((await download(h)).status).toBe(502);
    h.data.fail("attachments", "upstream_error");
    expect((await download(h)).status).toBe(502);
  });
});

describe("DELETE /api/attachments/:id", () => {
  const PATH = `${ART}/${OBJ}.png`;
  const del = async (h: Harness, id = ATT) => h.call("DELETE", `/api/attachments/${id}`, { cookies: await h.loginCookies() });
  const setup = (h: Harness, row: Obj = fileRow({ storage_path: PATH })) => {
    h.data.on("attachments", [row]);
    h.data.on("delete:attachments", [{ id: ATT }]);
  };

  it("沒登入 → 401,資料庫與 Storage 都沒被碰", async () => {
    const h = await makeAuthHarness();
    const res = await h.call("DELETE", `/api/attachments/${ATT}`);
    expect(res.status).toBe(401);
    expect(h.data.calls).toEqual([]);
    expect(h.storage.calls).toEqual([]);
  });

  it("先刪目錄列(立刻對所有人不可見),再盡力刪 Storage 物件;回 { deleted: true }", async () => {
    const h = await makeAuthHarness();
    setup(h);

    const res = await del(h);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true });
    expect(h.data.calls.map((c) => `${c.kind}:${c.name}`)).toEqual(["select:attachments", "remove:delete:attachments"]);
    expect(h.data.calls[1]).toMatchObject({ args: { id: `eq.${ATT}` }, auth: { kind: "user" } });
    expect(h.storage.of("remove")).toHaveLength(1);
    expect(h.storage.of("remove")[0]).toMatchObject({ args: { paths: [PATH] }, auth: { kind: "user" } });
  });

  it("pending 的檔案列也會連物件一起刪;外部連結沒有物件 → 不呼叫 Storage", async () => {
    const h = await makeAuthHarness();
    setup(h, fileRow({ status: "pending", storage_path: PATH }));
    expect((await del(h)).status).toBe(200);
    expect(h.storage.of("remove")).toHaveLength(1);

    h.storage.calls.length = 0;
    setup(h, urlRow());
    expect((await del(h)).status).toBe(200);
    expect(h.storage.calls).toEqual([]);
  });

  it("附件不存在 → 404 attachment_not_found;id 不是 UUID → 404 且不碰資料庫", async () => {
    const h = await makeAuthHarness();
    h.data.on("attachments", []);
    const res = await del(h);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: "attachment_not_found" });
    expect(writesOf(h)).toEqual([]);
    h.data.calls.length = 0;
    expect((await del(h, "zzz")).status).toBe(404);
    expect(h.data.calls).toEqual([]);
  });

  it("刪列時沒有符合的列(預檢後被刪掉)→ 404,且不刪物件;資料庫拒絕 / 故障 → 400 / 502,不刪物件", async () => {
    const h = await makeAuthHarness();
    setup(h);
    h.data.on("delete:attachments", []);
    expect((await del(h)).status).toBe(404);
    h.data.fail("delete:attachments", "bad_request");
    expect((await del(h)).status).toBe(400);
    h.data.fail("delete:attachments", "upstream_error");
    expect((await del(h)).status).toBe(502);
    expect(h.storage.calls).toEqual([]);
  });

  it("Storage 刪不掉 → 仍回 200(列已經刪了,訪客看不到),記 attachment_cleanup_failed(只有數量),殘留物件交給維運對帳", async () => {
    const h = await makeAuthHarness();
    setup(h);
    h.storage.fail("remove", "upstream_error");
    const res = await del(h);
    expect(res.status).toBe(200);
    const logged = warnings.map((l) => JSON.parse(l) as Obj).find((e) => e.event === "attachment_cleanup_failed")!;
    expect(logged).toMatchObject({ level: "warn", route: "DELETE /api/attachments/:id", orphaned: 1 });
    expect(JSON.stringify(logged)).not.toContain(OBJ);
  });

  it("目錄列壞掉(檔案列沒有 storage_path)→ 502,不刪;讀列故障 / 形狀不對 → 502", async () => {
    const h = await makeAuthHarness();
    setup(h, fileRow({ storage_path: null }));
    expect((await del(h)).status).toBe(502);
    h.data.on("attachments", [{ nope: 1 }]);
    expect((await del(h)).status).toBe(502);
    h.data.fail("attachments", "upstream_error");
    expect((await del(h)).status).toBe(502);
    expect(writesOf(h)).toEqual([]);
    expect(h.storage.calls).toEqual([]);
  });
});

describe("所有擁有者附件路由:偽造 / 無效的 session cookie → 401;缺 CSRF → 403;資料庫與 Storage 完全沒被碰", () => {
  const ROUTES: Array<[string, string, unknown]> = [
    ["POST", "/api/attachments", { articleId: ART, url: "https://example.com/" }],
    ["POST", "/api/attachments/upload-url", { articleId: ART, fileName: "a.png", size: 10 }],
    ["POST", `/api/attachments/${ATT}/confirm`, undefined],
    ["DELETE", `/api/attachments/${ATT}`, undefined],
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
    expect(h.storage.calls).toEqual([]);
  });

  it.each(ROUTES)("%s %s:缺 CSRF 標頭 → 403", async (method, path, body) => {
    const h = await makeAuthHarness();
    const cookies = await h.loginCookies();
    h.data.calls.length = 0;
    const res = await h.call(method, path, { cookies, body, headers: { "X-KB-CSRF": "" } });
    expect(res.status).toBe(403);
    expect(h.data.calls).toEqual([]);
    expect(h.storage.calls).toEqual([]);
  });
});
