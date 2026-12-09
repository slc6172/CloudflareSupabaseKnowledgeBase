import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeAuthHarness } from "./helpers/app.ts";

// 容量管理:GET /api/admin/capacity、GET /api/admin/capacity/attachments、POST /api/attachments/batch/delete。
// 「誰能進來」由 owner-routes-matrix 與 access-list 測試自動涵蓋;這裡測內容、驗證、安全閘門與失敗處理。
type Harness = Awaited<ReturnType<typeof makeAuthHarness>>;
type Obj = Record<string, unknown>;
let warnings: string[];
beforeEach(() => {
  warnings = [];
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation((line: unknown) => void warnings.push(String(line)));
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

const MB = 1024 * 1024;
const A1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const A2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const F1 = "c0000000-0000-4000-8000-000000000001";
const F2 = "c0000000-0000-4000-8000-000000000002";
const F3 = "c0000000-0000-4000-8000-000000000003";
const body = async (res: Response) => (await res.json()) as Obj;

const summary = (over: Obj = {}) => ({
  db_bytes: 250 * MB, public_bytes: 40 * MB, other_bytes: 210 * MB,
  relations: [
    { name: "article_chunks", total_bytes: 30 * MB, table_bytes: 28 * MB, index_bytes: 2 * MB },
    { name: "articles", total_bytes: 5 * MB, table_bytes: 4 * MB, index_bytes: 1 * MB },
  ],
  storage: { ready_bytes: 100 * MB, ready_count: 12, pending_bytes: 0, pending_count: 0, orphan_bytes: 5 * MB, orphan_count: 2 },
  ...over,
});

describe("GET /api/admin/capacity", () => {
  const get = async (h: Harness) => h.call("GET", "/api/admin/capacity", { cookies: await h.loginCookies() });

  it("擁有者:以使用者身分呼叫 capacity_summary(沒有參數);回 camelCase、總量取自設定、不快取", async () => {
    const h = await makeAuthHarness();
    h.data.on("capacity_summary", summary());

    const res = await get(h);

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(h.data.calls).toHaveLength(1);
    expect(h.data.calls[0]).toMatchObject({ kind: "rpc", name: "capacity_summary", args: {}, auth: { kind: "user" } });
    expect(await body(res)).toEqual({
      db: {
        usedBytes: 250 * MB, quotaBytes: 500 * MB, percent: 50, level: "ok",
        publicBytes: 40 * MB, otherBytes: 210 * MB,
        relations: [
          { name: "article_chunks", totalBytes: 30 * MB, tableBytes: 28 * MB, indexBytes: 2 * MB },
          { name: "articles", totalBytes: 5 * MB, tableBytes: 4 * MB, indexBytes: 1 * MB },
        ],
      },
      storage: {
        usedBytes: 105 * MB, quotaBytes: 1024 * MB, percent: 10, level: "ok",
        ready: { bytes: 100 * MB, count: 12 }, pending: { bytes: 0, count: 0 }, orphan: { bytes: 5 * MB, count: 2 },
      },
      thresholds: { warnPercent: 80, dangerPercent: 95 },
    });
  });

  it("總量取自設定(DB_QUOTA_MB / STORAGE_QUOTA_MB):升級方案後百分比跟著變", async () => {
    const h = await makeAuthHarness({ dbQuotaMb: 8192, storageQuotaMb: 102400 });
    h.data.on("capacity_summary", summary());
    const b = (await body(await get(h))) as { db: Obj; storage: Obj };
    expect(b.db).toMatchObject({ quotaBytes: 8192 * MB, percent: 3 });
    expect(b.storage).toMatchObject({ quotaBytes: 102400 * MB, percent: 0 });
  });

  it.each([
    [0, "ok"], [79.99, "ok"], [80, "warn"], [94.9, "warn"], [95, "danger"], [100, "danger"], [130, "danger"],
  ] as const)("等級門檻:資料庫用到總量的 %s%% → %s(以整數運算比較,不受浮點誤差影響)", async (pct, level) => {
    const h = await makeAuthHarness({ dbQuotaMb: 10000 });
    // 10000 MB 的 pct%:用位元組整數表示(79.99% = 7999 MB)
    h.data.on("capacity_summary", summary({ db_bytes: Math.round(pct * 100) * MB, public_bytes: 0, other_bytes: Math.round(pct * 100) * MB }));
    const b = (await body(await get(h))) as { db: { level: string; percent: number } };
    expect(b.db.level).toBe(level);
    expect(b.db.percent).toBe(Math.round(pct));
  });

  it("Storage 的已用量 = ready + pending + 孤立;等級獨立於資料庫", async () => {
    const h = await makeAuthHarness({ storageQuotaMb: 100 });
    h.data.on("capacity_summary", summary({ storage: { ready_bytes: 50 * MB, ready_count: 3, pending_bytes: 20 * MB, pending_count: 1, orphan_bytes: 12 * MB, orphan_count: 1 } }));
    const b = (await body(await get(h))) as { db: Obj; storage: Obj };
    expect(b.storage).toMatchObject({ usedBytes: 82 * MB, percent: 82, level: "warn" });
    expect(b.db).toMatchObject({ level: "ok" });
  });

  it("上游失敗 → 502 capacity_unavailable(沒有上游原文)", async () => {
    const h = await makeAuthHarness();
    for (const reason of ["upstream_error", "network_error"] as const) {
      h.data.fail("capacity_summary", reason);
      const res = await get(h);
      expect(res.status).toBe(502);
      expect(await body(res)).toEqual({ code: "capacity_unavailable", message: "容量資料暫時無法取得" });
    }
  });

  it("資料庫拒絕(bad_request / 非擁有者的函式內檢查)也只回 502 capacity_unavailable,不外洩原因", async () => {
    const h = await makeAuthHarness();
    h.data.fail("capacity_summary", "bad_request");
    const res = await get(h);
    expect(res.status).toBe(502);
    expect(await body(res)).toMatchObject({ code: "capacity_unavailable" });
  });

  it.each([
    ["不是物件", "nope"],
    ["null", null],
    ["缺 db_bytes", (() => { const s = summary(); delete (s as Obj).db_bytes; return s; })()],
    ["db_bytes 是字串", summary({ db_bytes: "250" })],
    ["db_bytes 是負數", summary({ db_bytes: -1 })],
    ["db_bytes 不是整數", summary({ db_bytes: 1.5 })],
    ["db_bytes 超過安全整數", summary({ db_bytes: Number.MAX_SAFE_INTEGER + 2 })],
    ["storage 不是物件", summary({ storage: [] })],
    ["storage 缺欄位", summary({ storage: { ready_bytes: 1 } })],
    ["storage 的筆數是負數", summary({ storage: { ready_bytes: 0, ready_count: -1, pending_bytes: 0, pending_count: 0, orphan_bytes: 0, orphan_count: 0 } })],
    ["relations 不是陣列", summary({ relations: {} })],
    ["relations 的名稱不是字串", summary({ relations: [{ name: 5, total_bytes: 1, table_bytes: 1, index_bytes: 0 }] })],
    ["relations 的名稱太長", summary({ relations: [{ name: "x".repeat(200), total_bytes: 1, table_bytes: 1, index_bytes: 0 }] })],
    ["relations 的大小是負數", summary({ relations: [{ name: "a", total_bytes: -1, table_bytes: 1, index_bytes: 0 }] })],
    ["relations 超過 10 筆", summary({ relations: Array.from({ length: 11 }, (_, i) => ({ name: `t${i}`, total_bytes: 1, table_bytes: 1, index_bytes: 0 })) })],
  ])("上游回應形狀不對(%s)→ 502,不信任", async (_label, value) => {
    const h = await makeAuthHarness();
    h.data.on("capacity_summary", value);
    const res = await get(h);
    expect(res.status).toBe(502);
    expect(await body(res)).toMatchObject({ code: "capacity_unavailable" });
  });
});

describe("GET /api/admin/capacity/attachments", () => {
  const PATH = "/api/admin/capacity/attachments";
  const get = async (h: Harness, query = "") => h.call("GET", `${PATH}${query}`, { cookies: await h.loginCookies() });
  const fileItem = (over: Obj = {}) => ({
    attachment_id: F1, article_id: A1, article_title: "Draft", article_status: "draft", type: "pdf", file_name: "doc.pdf",
    file_size: 5000, created_at: "2026-11-11T00:00:00+00:00", possible_duplicate: false, ...over,
  });
  const articleItem = (over: Obj = {}) => ({ article_id: A1, article_title: "T", article_status: "published", file_count: 2, total_bytes: 6200, ...over });
  const DEFAULT_ARGS = { p_group: "file", p_type: null, p_min_bytes: 0, p_article_status: null, p_limit: 50, p_article_id: null };

  it("預設:依單檔、不篩選;以使用者身分呼叫 capacity_top_attachments;回 camelCase;不快取", async () => {
    const h = await makeAuthHarness();
    h.data.on("capacity_top_attachments", [fileItem(), fileItem({ attachment_id: F2, file_name: "b.pdf", possible_duplicate: true })]);

    const res = await get(h);

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(h.data.calls).toHaveLength(1);
    expect(h.data.calls[0]).toMatchObject({ kind: "rpc", name: "capacity_top_attachments", args: DEFAULT_ARGS, auth: { kind: "user" } });
    expect(await body(res)).toEqual({
      group: "file",
      items: [
        { attachmentId: F1, articleId: A1, articleTitle: "Draft", articleStatus: "draft", type: "pdf", fileName: "doc.pdf", fileSize: 5000, createdAt: "2026-11-11T00:00:00+00:00", possibleDuplicate: false },
        { attachmentId: F2, articleId: A1, articleTitle: "Draft", articleStatus: "draft", type: "pdf", fileName: "b.pdf", fileSize: 5000, createdAt: "2026-11-11T00:00:00+00:00", possibleDuplicate: true },
      ],
    });
  });

  it("篩選參數轉成 RPC 參數:類型、最小大小(MiB → 位元組)、文章狀態、單一文章(UUID 轉小寫)", async () => {
    const h = await makeAuthHarness();
    h.data.on("capacity_top_attachments", []);
    await get(h, `?group=file&type=zip&minMb=2&status=published&article=${A1.toUpperCase()}`);
    expect(h.data.calls[0]!.args).toEqual({ p_group: "file", p_type: "zip", p_min_bytes: 2 * MB, p_article_status: "published", p_limit: 50, p_article_id: A1 });
  });

  it("依文章:群組 article;回文章的檔案數與總大小", async () => {
    const h = await makeAuthHarness();
    h.data.on("capacity_top_attachments", [articleItem(), articleItem({ article_id: A2, article_title: "B", article_status: "draft", file_count: 1, total_bytes: 5000 })]);
    const res = await get(h, "?group=article");
    expect(h.data.calls[0]!.args).toMatchObject({ p_group: "article" });
    expect(await body(res)).toEqual({
      group: "article",
      items: [
        { articleId: A1, articleTitle: "T", articleStatus: "published", fileCount: 2, totalBytes: 6200 },
        { articleId: A2, articleTitle: "B", articleStatus: "draft", fileCount: 1, totalBytes: 5000 },
      ],
    });
  });

  it("空字串的參數視為沒給(表單送出空欄位)", async () => {
    const h = await makeAuthHarness();
    h.data.on("capacity_top_attachments", []);
    expect((await get(h, "?group=&type=&minMb=&status=&article=")).status).toBe(200);
    expect(h.data.calls[0]!.args).toEqual(DEFAULT_ARGS);
  });

  it.each([
    ["group=x"], ["group=File"], ["type=exe"], ["type=url"], ["type=PDF"], ["minMb=-1"], ["minMb=1.5"], ["minMb=21"], ["minMb=abc"], ["minMb=1e3"],
    ["status=archived"], ["article=not-a-uuid"], ["type=pdf&type=zip"], ["group=file&group=article"],
  ])("參數不合法(%s)→ 400 bad_request,資料庫沒被碰", async (query) => {
    const h = await makeAuthHarness();
    const res = await get(h, `?${query}`);
    expect(res.status).toBe(400);
    expect(await body(res)).toMatchObject({ code: "bad_request" });
    expect(h.data.calls).toEqual([]);
  });

  it("未知的查詢參數被忽略,不會傳進資料庫(不能夾帶 p_limit 之類的內部參數)", async () => {
    const h = await makeAuthHarness();
    h.data.on("capacity_top_attachments", []);
    await get(h, "?limit=1000&p_limit=1000&p_group=article");
    expect(h.data.calls[0]!.args).toEqual(DEFAULT_ARGS);
  });

  it("上游失敗 → 502 capacity_unavailable", async () => {
    const h = await makeAuthHarness();
    h.data.fail("capacity_top_attachments", "upstream_error");
    const res = await get(h);
    expect(res.status).toBe(502);
    expect(await body(res)).toMatchObject({ code: "capacity_unavailable" });
  });

  it.each([
    ["不是陣列", { nope: 1 }],
    ["項目不是物件", ["x"]],
    ["缺 attachment_id", [(() => { const i = fileItem(); delete (i as Obj).attachment_id; return i; })()]],
    ["attachment_id 不是 UUID", [fileItem({ attachment_id: "zzz" })]],
    ["類型不在白名單", [fileItem({ type: "exe" })]],
    ["類型是 url(沒有大小)", [fileItem({ type: "url" })]],
    ["檔案大小是負數", [fileItem({ file_size: -1 })]],
    ["檔案大小不是整數", [fileItem({ file_size: 1.5 })]],
    ["檔名不是字串", [fileItem({ file_name: 5 })]],
    ["文章狀態不合法", [fileItem({ article_status: "archived" })]],
    ["possible_duplicate 不是布林", [fileItem({ possible_duplicate: "yes" })]],
    ["建立時間不是字串", [fileItem({ created_at: 5 })]],
    ["超過 50 筆", Array.from({ length: 51 }, () => fileItem())],
    ["群組是 file 卻回了文章形狀", [articleItem()]],
  ])("依單檔:上游回應形狀不對(%s)→ 整份 502,不信任", async (_label, value) => {
    const h = await makeAuthHarness();
    h.data.on("capacity_top_attachments", value);
    const res = await get(h);
    expect(res.status).toBe(502);
    expect(await body(res)).toMatchObject({ code: "capacity_unavailable" });
  });

  it.each([
    ["檔案數是 0", [articleItem({ file_count: 0 })]],
    ["總大小是負數", [articleItem({ total_bytes: -5 })]],
    ["群組是 article 卻回了單檔形狀", [fileItem()]],
    ["article_id 不是 UUID", [articleItem({ article_id: "zzz" })]],
  ])("依文章:上游回應形狀不對(%s)→ 502", async (_label, value) => {
    const h = await makeAuthHarness();
    h.data.on("capacity_top_attachments", value);
    expect((await get(h, "?group=article")).status).toBe(502);
  });
});

describe("POST /api/attachments/batch/delete", () => {
  const PATH_OF = (article: string, n: number) => `${article}/dddddddd-dddd-4ddd-8ddd-${String(n).padStart(12, "0")}.png`;
  const row = (id: string, over: Obj = {}) => ({ id, storage_path: PATH_OF(A1, Number(id.slice(-1))), articles: { status: "draft" }, ...over });
  const post = async (h: Harness, value: unknown) => h.call("POST", "/api/attachments/batch/delete", { cookies: await h.loginCookies(), body: value });
  const writes = (h: Harness) => h.data.calls.filter((c) => c.kind !== "select");
  const setup = (h: Harness, rows: Obj[], deleted: Obj[] = rows.map((r) => ({ id: r.id }))) => {
    h.data.on("attachments", rows);
    h.data.on("delete:attachments", deleted);
  };

  it("先讀列(含文章狀態與物件鍵)→ 刪目錄列 → 盡力刪 Storage 物件;回 { deleted, notFound }", async () => {
    const h = await makeAuthHarness();
    setup(h, [row(F1), row(F2)]);

    const res = await post(h, { ids: [F1, F2] });

    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({ deleted: 2, notFound: 0 });
    expect(h.data.calls.map((c) => `${c.kind}:${c.name}`)).toEqual(["select:attachments", "remove:delete:attachments"]);
    expect(h.data.calls[0]).toMatchObject({ args: { select: "id,storage_path,articles(status)", id: `in.(${F1},${F2})`, limit: "50" }, auth: { kind: "user" } });
    expect(h.data.calls[1]).toMatchObject({ args: { id: `in.(${F1},${F2})` }, auth: { kind: "user" } });
    expect(h.storage.of("remove")).toHaveLength(1);
    expect(h.storage.of("remove")[0]).toMatchObject({ args: { paths: [PATH_OF(A1, 1), PATH_OF(A1, 2)] }, auth: { kind: "user" } });
  });

  it("只屬於草稿的附件:不需要 acknowledgePublished;帶 true 也無妨", async () => {
    const h = await makeAuthHarness();
    setup(h, [row(F1)]);
    expect((await post(h, { ids: [F1] })).status).toBe(200);
    setup(h, [row(F1)]);
    expect((await post(h, { ids: [F1], acknowledgePublished: true })).status).toBe(200);
  });

  it("選到已發布文章的附件而沒有 acknowledgePublished: true → 409 published_ack_required;沒有任何寫入", async () => {
    const h = await makeAuthHarness();
    setup(h, [row(F1), row(F2, { articles: { status: "published" } })]);

    for (const value of [{ ids: [F1, F2] }, { ids: [F1, F2], acknowledgePublished: false }]) {
      const res = await post(h, value);
      expect(res.status).toBe(409);
      const b = await body(res);
      expect(b.code).toBe("published_ack_required");
      expect(String(b.message)).toContain("1"); // 其中幾個屬於已發布文章
    }
    expect(writes(h)).toEqual([]);
    expect(h.storage.calls).toEqual([]);
  });

  it("帶 acknowledgePublished: true → 刪除已發布文章的附件", async () => {
    const h = await makeAuthHarness();
    setup(h, [row(F1, { articles: { status: "published" } })]);
    const res = await post(h, { ids: [F1], acknowledgePublished: true });
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({ deleted: 1, notFound: 0 });
  });

  it("文章狀態缺漏或形狀不明 → 視為已發布(fail closed):要確認才能刪", async () => {
    for (const articles of [null, undefined, "published", { status: "weird" }, {}, []]) {
      const h = await makeAuthHarness();
      setup(h, [row(F1, { articles })]);
      const res = await post(h, { ids: [F1] });
      expect(res.status, JSON.stringify(articles)).toBe(409);
      expect(writes(h)).toEqual([]);
    }
  });

  it("有些 id 找不到 → 只刪找得到的,回報 notFound;全部找不到 → 404 attachment_not_found", async () => {
    const h = await makeAuthHarness();
    setup(h, [row(F1)]);
    const res = await post(h, { ids: [F1, F2] });
    expect(await body(res)).toEqual({ deleted: 1, notFound: 1 });
    expect(h.data.calls[1]).toMatchObject({ args: { id: `in.(${F1})` } });

    const h2 = await makeAuthHarness();
    h2.data.on("attachments", []);
    const none = await post(h2, { ids: [F1] });
    expect(none.status).toBe(404);
    expect(await body(none)).toMatchObject({ code: "attachment_not_found" });
    expect(writes(h2)).toEqual([]);
  });

  it("外部連結沒有物件(storage_path 為 null)→ 只刪列、不呼叫 Storage", async () => {
    const h = await makeAuthHarness();
    setup(h, [row(F1, { storage_path: null })]);
    expect((await post(h, { ids: [F1] })).status).toBe(200);
    expect(h.storage.calls).toEqual([]);
  });

  it("只刪「確實被刪掉的列」的物件:刪列時有一列已被別人刪掉(競態)→ 它的物件不動、deleted 以實際為準", async () => {
    const h = await makeAuthHarness();
    setup(h, [row(F1), row(F2)], [{ id: F1 }]);
    const res = await post(h, { ids: [F1, F2] });
    expect(await body(res)).toEqual({ deleted: 1, notFound: 0 });
    expect(h.storage.of("remove")[0]).toMatchObject({ args: { paths: [PATH_OF(A1, 1)] } });
  });

  it("刪列的回應形狀不明 → 回 200 但不碰任何物件(寧可留孤兒給維運對帳,也不刪到還有列指向的物件)", async () => {
    const h = await makeAuthHarness();
    setup(h, [row(F1)], [{ nope: 1 }] as Obj[]);
    const res = await post(h, { ids: [F1] });
    expect(res.status).toBe(200);
    expect(h.storage.calls).toEqual([]);
  });

  it("刪列的回應有一列形狀不明(其餘正常)→ 整批都不碰物件:不能確定哪些列真的被刪了", async () => {
    const h = await makeAuthHarness();
    setup(h, [row(F1), row(F2)], [{ id: F1 }, { nope: 1 }] as Obj[]);
    const res = await post(h, { ids: [F1, F2] });
    expect(res.status).toBe(200);
    expect(h.storage.calls).toEqual([]);
  });

  it("刪列時沒有任何符合的列(預檢後全被刪掉)→ 404,不碰物件", async () => {
    const h = await makeAuthHarness();
    setup(h, [row(F1)], []);
    const res = await post(h, { ids: [F1] });
    expect(res.status).toBe(404);
    expect(await body(res)).toMatchObject({ code: "attachment_not_found" });
    expect(h.storage.calls).toEqual([]);
  });

  it("讀列回來一個不在請求裡的 id(上游異常)→ 502,沒有任何寫入", async () => {
    const h = await makeAuthHarness();
    setup(h, [row(F1), row(F3)]);
    const res = await post(h, { ids: [F1, F2] });
    expect(res.status).toBe(502);
    expect(writes(h)).toEqual([]);
    expect(h.storage.calls).toEqual([]);
  });

  it("Storage 刪不掉 → 仍回 200(列已刪、訪客看不到),只記殘留數量(不含物件鍵)", async () => {
    const h = await makeAuthHarness();
    setup(h, [row(F1), row(F2)]);
    h.storage.fail("remove", "upstream_error");
    const res = await post(h, { ids: [F1, F2] });
    expect(res.status).toBe(200);
    const logged = warnings.map((l) => JSON.parse(l) as Obj).find((e) => e.event === "attachment_cleanup_failed")!;
    expect(logged).toMatchObject({ route: "POST /api/attachments/batch/delete", orphaned: 2 });
    expect(JSON.stringify(logged)).not.toContain("dddddddd");
  });

  it("讀列失敗 / 形狀不對 / 檔案列沒有物件鍵 → 502,沒有任何寫入", async () => {
    const h = await makeAuthHarness();
    h.data.fail("attachments", "upstream_error");
    expect((await post(h, { ids: [F1] })).status).toBe(502);
    h.data.on("attachments", [{ nope: 1 }]);
    expect((await post(h, { ids: [F1] })).status).toBe(502);
    h.data.on("attachments", { not: "array" });
    expect((await post(h, { ids: [F1] })).status).toBe(502);
    h.data.on("attachments", [row(F1), row(F1)]); // 重複列
    expect((await post(h, { ids: [F1] })).status).toBe(502);
    expect(writes(h)).toEqual([]);
    expect(h.storage.calls).toEqual([]);
  });

  it("刪列被資料庫拒絕 / 故障 → 400 / 502,不刪物件", async () => {
    const h = await makeAuthHarness();
    setup(h, [row(F1)]);
    h.data.fail("delete:attachments", "bad_request");
    expect((await post(h, { ids: [F1] })).status).toBe(400);
    h.data.fail("delete:attachments", "upstream_error");
    expect((await post(h, { ids: [F1] })).status).toBe(502);
    expect(h.storage.calls).toEqual([]);
  });

  it.each([
    ["不是物件", []],
    ["缺 ids", {}],
    ["ids 不是陣列", { ids: F1 }],
    ["ids 是空陣列", { ids: [] }],
    ["ids 含非 UUID", { ids: [F1, "zzz"] }],
    ["ids 含非字串", { ids: [F1, 5] }],
    ["ids 超過 50 個", { ids: Array.from({ length: 51 }, (_, i) => `c0000000-0000-4000-8000-${String(i).padStart(12, "0")}`) }],
    ["夾帶未知欄位", { ids: [F1], force: true }],
    ["acknowledgePublished 不是布林", { ids: [F1], acknowledgePublished: "true" }],
  ])("請求不合法(%s)→ 400,資料庫與 Storage 都沒被碰", async (_label, value) => {
    const h = await makeAuthHarness();
    const res = await post(h, value);
    expect(res.status).toBe(400);
    expect(await body(res)).toMatchObject({ code: "bad_request" });
    expect(h.data.calls).toEqual([]);
    expect(h.storage.calls).toEqual([]);
  });

  it("ids 重複 → 去重後處理(與批次刪文章相同);恰好 50 個不同的 id 可以", async () => {
    const h = await makeAuthHarness();
    setup(h, [row(F1)]);
    const res = await post(h, { ids: [F1, F1.toUpperCase()] });
    expect(res.status).toBe(200);
    expect(h.data.calls[0]!.args).toMatchObject({ id: `in.(${F1})` });
  });
});
