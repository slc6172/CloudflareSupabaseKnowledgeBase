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
const OBJ = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ATT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const CREATED = "2026-11-17T00:00:00+00:00";
const MIB = 1024 * 1024;
type Obj = Record<string, unknown>;

const codeRow = (over: Obj = {}) => ({ id: ATT, article_id: ART, type: "code", file_name: "解題.py", file_size: 12, url: null, status: "ready", storage_path: `${ART}/${OBJ}.py`, created_at: CREATED, ...over });
const TEXT = new TextEncoder().encode("print('哈囉')\n");

describe("GET /api/attachments/:id/text(文字預覽:程式碼與 Markdown,上限 1 MiB)", () => {
  let cancelled: boolean;
  // 不關閉的串流才能觀察「被取消」:已關閉的串流不會呼叫 underlying cancel
  const stream = (bytes: Uint8Array = TEXT, keepOpen = false) => new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bytes); if (!keepOpen) c.close(); }, cancel() { cancelled = true; } });
  const setup = (h: Harness, row: Obj = codeRow(), size: number | null = TEXT.byteLength) => {
    cancelled = false;
    h.data.on("attachments", [row]);
    h.storage.onCall("get", () => ({ ok: true, data: { body: stream(TEXT, size === null || size > MIB), size } }));
  };
  const text = async (h: Harness, id = ATT, withLogin = false) => h.call("GET", `/api/attachments/${id}/text`, withLogin ? { cookies: await h.loginCookies() } : {});

  it("匿名:以匿名身分讀目錄列與物件,位元組原樣串流;標頭由我們決定(text/plain、nosniff、no-store、sandbox CSP)", async () => {
    const h = await makeAuthHarness();
    setup(h);

    const res = await text(h);

    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(TEXT);
    expect(h.data.calls[0]).toMatchObject({ kind: "select", name: "attachments", auth: { kind: "anon" } });
    expect(h.data.calls[0]!.args).toMatchObject({ id: `eq.${ATT}`, limit: "1" });
    expect(h.storage.of("get")[0]).toMatchObject({ args: { path: `${ART}/${OBJ}.py` }, auth: { kind: "anon" } });
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; /);
    expect(res.headers.get("content-length")).toBe(String(TEXT.byteLength));
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
  });

  it("Markdown 附件也可以;不論實際副檔名,Content-Type 一律是 text/plain(不會被當成網頁)", async () => {
    const h = await makeAuthHarness();
    setup(h, codeRow({ type: "md_file", file_name: "筆記.md", storage_path: `${ART}/${OBJ}.md` }));
    const res = await text(h);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  });

  it("擁有者:改用使用者 JWT(RLS 讓他讀得到草稿文章的附件)", async () => {
    const h = await makeAuthHarness();
    setup(h);
    expect((await text(h, ATT, true)).status).toBe(200);
    expect(h.data.calls[0]!.auth.kind).toBe("user");
    expect(h.storage.of("get")[0]!.auth.kind).toBe("user");
  });

  it.each(["photo", "pdf", "zip", "office_doc", "odf_doc"])("類型是 %s → 415 not_previewable,完全不碰 Storage", async (type) => {
    const h = await makeAuthHarness();
    setup(h, codeRow({ type, storage_path: `${ART}/${OBJ}.bin` }));
    const res = await text(h);
    expect(res.status).toBe(415);
    expect(await res.json()).toMatchObject({ code: "not_previewable" });
    expect(h.storage.calls).toEqual([]);
  });

  it("外部連結(沒有檔案)→ 404;pending → 404;不存在 → 404;id 不是 UUID → 404 且不碰資料庫", async () => {
    const h = await makeAuthHarness();
    setup(h, codeRow({ type: "url", url: "https://example.com/", storage_path: null }));
    expect((await text(h)).status).toBe(404);
    setup(h, codeRow({ status: "pending" }));
    expect((await text(h)).status).toBe(404);
    h.data.on("attachments", []);
    expect((await text(h)).status).toBe(404);
    expect(h.storage.calls).toEqual([]);
    h.data.calls.length = 0;
    expect((await text(h, "zzz")).status).toBe(404);
    expect(h.data.calls).toEqual([]);
  });

  it("剛好 1 MiB 可以;超過 1 MiB → 413 too_large,而且不讀內容(串流被取消)", async () => {
    const h = await makeAuthHarness();
    setup(h, codeRow(), MIB);
    expect((await text(h)).status).toBe(200);
    setup(h, codeRow(), MIB + 1);
    const res = await text(h);
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: "too_large" });
    expect(cancelled).toBe(true);
  });

  it("Storage 沒回報大小時,改用目錄列記錄的 file_size 判斷;兩者都沒有 → 保守拒絕(413)", async () => {
    const h = await makeAuthHarness();
    setup(h, codeRow({ file_size: 100 }), null);
    expect((await text(h)).status).toBe(200);
    setup(h, codeRow({ file_size: MIB + 1 }), null);
    expect((await text(h)).status).toBe(413);
    expect(cancelled).toBe(true);
    setup(h, codeRow({ file_size: null }), null);
    expect((await text(h)).status).toBe(413);
  });

  it("Storage 沒有這個物件 → 404;Storage 故障 → 502 storage_unavailable", async () => {
    const h = await makeAuthHarness();
    setup(h);
    h.storage.fail("get", "not_found");
    expect((await text(h)).status).toBe(404);
    h.storage.fail("get", "upstream_error");
    const res = await text(h);
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ code: "storage_unavailable" });
  });

  it("目錄列形狀不對 → 502,不外洩上游內容", async () => {
    const h = await makeAuthHarness();
    h.data.on("attachments", [{ id: ATT, type: "code", secret: "UPSTREAM-SECRET" }]);
    const res = await text(h);
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain("UPSTREAM-SECRET");
  });
});
