import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { entryPath } from "../../src/worker/export/tar.ts";
import { readAll, readTar, type TarFile } from "../support/tar-reader.ts";
import { hs256ForgedWithPublicKey, mintToken, OTHER_ID, OWNER_ID, unsignedToken } from "./helpers/auth.ts";
import { makeAuthHarness } from "./helpers/app.ts";

// POST /api/admin/export-attachments:分批匯出全部檔案附件(tar,僅擁有者)。
// 每份最多 40 個檔案、宣告大小合計 ≤ 64 MiB;下一份的游標放在 X-Export-Next 標頭。串流透傳:Worker 不緩衝整個封存檔。
let logs: string[];
beforeEach(() => {
  logs = [];
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((l: unknown) => void logs.push(String(l)));
});
afterEach(() => vi.restoreAllMocks());

type Harness = Awaited<ReturnType<typeof makeAuthHarness>>;
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const bytes = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + seed) & 0xff);
const streamOf = (data: Uint8Array, chunk = 64) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < data.length; i += chunk) controller.enqueue(data.slice(i, i + chunk));
      controller.close();
    },
  });

interface Row {
  id: string;
  article_id: string;
  type: string;
  file_name: string;
  file_size: number;
  storage_path: string | null;
  created_at: string;
}
const row = (n: number, over: Partial<Row> = {}, size = 100): Row => ({ id: uuid(n), article_id: A, type: "pdf", file_name: `doc${n}.pdf`, file_size: size, storage_path: `${A}/${uuid(1000 + n)}.pdf`, created_at: "2026-11-01T01:02:03+00:00", ...over });

/** 假資料層(依 after / limit 切片)+ 假 Storage(物件依路徑) */
function seed(h: Harness, rows: Row[], objects: Record<string, Uint8Array> = {}) {
  h.data.onCall("attachments", () => undefined); // 佔位:select 走下面的 handler
  const select = h.data.select.bind(h.data);
  h.data.select = (async (table: string, params: Record<string, string>, auth: never) => {
    if (table !== "attachments") return select(table, params, auth);
    await select(table, params, auth); // 記錄呼叫
    const after = params.id?.startsWith("gt.") ? params.id.slice(3) : null;
    const filtered = rows.filter((r) => after === null || r.id > after).slice(0, Number(params.limit));
    return { ok: true, data: filtered };
  }) as never;
  h.storage.onCall("get", (args) => {
    const data = objects[args.path as string];
    return data ? { ok: true, data: { body: streamOf(data), size: data.length } } : { ok: false, reason: "not_found" };
  });
}
const objectsFor = (rows: Row[]) => Object.fromEntries(rows.map((r) => [r.storage_path!, bytes(r.file_size, Number(r.id.slice(-3)))]));

const exportPart = async (h: Harness, body: unknown = {}) => h.call("POST", "/api/admin/export-attachments", { body, cookies: await h.loginCookies() });
const selectCalls = (h: Harness) => h.data.calls.filter((c) => c.kind === "select" && c.name === "attachments");
const readManifest = (files: TarFile[]) => JSON.parse(new TextDecoder().decode(files.find((f) => f.path === "manifest.json")!.data)) as { version: number; exportedAt: string; files: Array<Record<string, unknown>>; skipped: Array<{ id: string; reason: string }> };

describe("主流程", () => {
  it("回傳合法的 tar:每個附件一個項目(路徑 = 文章 id / 附件 id__淨化檔名),內容逐位元組相同;最後是 manifest.json", async () => {
    const h = await makeAuthHarness();
    const rows = [row(1, { file_name: "報告 final.pdf" }, 130), row(2, { article_id: B, storage_path: `${B}/${uuid(1002)}.pdf`, file_name: "../../evil.pdf" }, 700)];
    const objects = objectsFor(rows);
    seed(h, rows, objects);
    const res = await exportPart(h);
    expect(res.status).toBe(200);
    const files = readTar(await readAll(res.body));

    expect(files.map((f) => f.path)).toEqual([entryPath(A, uuid(1), "報告 final.pdf"), entryPath(B, uuid(2), "../../evil.pdf"), "manifest.json"]);
    expect(files[0]!.path).toBe(`${A}/${uuid(1)}__報告_final.pdf`);
    expect(files[1]!.path).toBe(`${B}/${uuid(2)}__evil.pdf`); // 路徑穿越被淨化
    expect(files[0]!.data).toEqual(objects[rows[0]!.storage_path!]);
    expect(files[1]!.data).toEqual(objects[rows[1]!.storage_path!]);
    expect(files[0]!.mtime).toBe(Math.floor(Date.parse("2026-11-01T01:02:03+00:00") / 1000));

    const manifest = readManifest(files);
    expect(manifest.version).toBe(1);
    expect(manifest.skipped).toEqual([]);
    expect(manifest.files).toEqual([
      { id: uuid(1), articleId: A, fileName: "報告 final.pdf", type: "pdf", size: 130, createdAt: "2026-11-01T01:02:03+00:00", path: files[0]!.path },
      { id: uuid(2), articleId: B, fileName: "../../evil.pdf", type: "pdf", size: 700, createdAt: "2026-11-01T01:02:03+00:00", path: files[1]!.path },
    ]);
  });

  it("標頭:x-tar、強制下載、不快取、nosniff;沒有下一份就沒有 X-Export-Next", async () => {
    const h = await makeAuthHarness();
    const rows = [row(1)];
    seed(h, rows, objectsFor(rows));
    const res = await exportPart(h);
    expect(res.headers.get("content-type")).toBe("application/x-tar");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="kb-attachments-[0-9]{8}-[0-9a-f]{8}\.tar"$/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-export-count")).toBe("1");
    expect(res.headers.get("x-export-next")).toBeNull();
    await res.body?.cancel();
  });

  it("查詢條件:只要 ready 的檔案(不含 url)、依 id 排序、多要一筆判斷還有沒有;以擁有者身分;游標是 id 大於", async () => {
    const h = await makeAuthHarness();
    seed(h, [], {});
    await exportPart(h);
    await exportPart(h, { after: uuid(7) });
    expect(selectCalls(h)[0]!.args).toEqual({ select: "id,article_id,type,file_name,file_size,storage_path,created_at", status: "eq.ready", type: "neq.url", order: "id.asc", limit: "41" });
    expect(selectCalls(h)[0]!.auth.kind).toBe("user");
    expect(selectCalls(h)[1]!.args).toMatchObject({ id: `gt.${uuid(7)}` });
  });

  it("沒有任何附件 → 200,只有 manifest;X-Export-Count 是 0", async () => {
    const h = await makeAuthHarness();
    seed(h, []);
    const res = await exportPart(h);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-export-count")).toBe("0");
    const files = readTar(await readAll(res.body));
    expect(files.map((f) => f.path)).toEqual(["manifest.json"]);
    expect(readManifest(files).files).toEqual([]);
  });
});

describe("分批(免費層單次請求 50 個子請求;單份大小上限)", () => {
  it("每份最多 40 個檔案;X-Export-Next 是最後一個的 id;用它續跑拿到其餘;兩份的聯集就是全部,沒有重複", async () => {
    const h = await makeAuthHarness();
    const rows = Array.from({ length: 45 }, (_, i) => row(i + 1));
    seed(h, rows, objectsFor(rows));

    const first = await exportPart(h);
    expect(first.headers.get("x-export-count")).toBe("40");
    expect(first.headers.get("x-export-next")).toBe(uuid(40));
    const a = readTar(await readAll(first.body));
    expect(a).toHaveLength(41); // 40 個檔案 + manifest
    // 子請求:1 次查詢 + 40 次 Storage = 41,遠低於 50
    expect(h.data.calls.length + h.storage.calls.length).toBeLessThanOrEqual(50);

    const second = await exportPart(h, { after: first.headers.get("x-export-next") });
    expect(second.headers.get("x-export-count")).toBe("5");
    expect(second.headers.get("x-export-next")).toBeNull();
    const b = readTar(await readAll(second.body));
    const ids = [...readManifest(a).files, ...readManifest(b).files].map((f) => f.id);
    expect(ids).toEqual(rows.map((r) => r.id));
  });

  it("宣告大小合計超過 64 MiB 就在那之前切開(第一個檔案一定收);只讀標頭就能知道,不必讀本文", async () => {
    const h = await makeAuthHarness();
    const MB = 1024 * 1024;
    const rows = [row(1, {}, 25 * MB), row(2, {}, 25 * MB), row(3, {}, 25 * MB)]; // 25 + 25 = 50 ≤ 64;再加 25 = 75 > 64
    seed(h, rows, {});
    const res = await exportPart(h);
    expect(res.headers.get("x-export-count")).toBe("2");
    expect(res.headers.get("x-export-next")).toBe(uuid(2));
    await res.body?.cancel();
    expect(h.storage.of("get")).toHaveLength(0); // 沒讀本文就沒有去拿檔案
  });

  it("單一檔案就超過上限(理論上不會,單檔上限 20 MB)也要處理它,保證有進展", async () => {
    const h = await makeAuthHarness();
    const rows = [row(1, {}, 70 * 1024 * 1024), row(2)];
    seed(h, rows, {});
    const res = await exportPart(h);
    expect(res.headers.get("x-export-count")).toBe("1");
    expect(res.headers.get("x-export-next")).toBe(uuid(1));
    await res.body?.cancel();
  });
});

describe("串流", () => {
  it("惰性:回應一回來還沒有去拿任何檔案;讀的過程才逐個取得(不緩衝整個封存檔)", async () => {
    const h = await makeAuthHarness();
    const rows = [row(1), row(2), row(3)];
    seed(h, rows, objectsFor(rows));
    const res = await exportPart(h);
    expect(h.storage.of("get")).toHaveLength(0);
    const reader = res.body!.getReader();
    await reader.read(); // 第一個 chunk(第一個檔案的標頭)
    expect(h.storage.of("get").length).toBeLessThanOrEqual(1);
    await reader.cancel();
  });

  it("客戶端中途取消 → 上游物件的串流也被取消(不留著連線)", async () => {
    const h = await makeAuthHarness();
    const rows = [row(1, {}, 100_000)];
    seed(h, rows, {});
    let cancelled = false;
    h.storage.onCall("get", () => ({
      ok: true,
      data: {
        size: 100_000,
        body: new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new Uint8Array(1000));
          },
          cancel() {
            cancelled = true;
          },
        }),
      },
    }));
    const res = await exportPart(h);
    const reader = res.body!.getReader();
    await reader.read();
    await reader.read();
    await reader.cancel();
    await new Promise((r) => setTimeout(r, 20));
    expect(cancelled).toBe(true);
  });
});

describe("單一項目的問題不影響其他項目", () => {
  it.each([
    ["Storage 找不到物件", { ok: false, reason: "not_found" }],
    ["Storage 失敗", { ok: false, reason: "upstream_error" }],
    ["Storage 連線失敗", { ok: false, reason: "network_error" }],
  ] as const)("%s → 略過該項(寫進 manifest 的 skipped),其餘照常,封存檔仍然合法", async (_label, failure) => {
    const h = await makeAuthHarness();
    const rows = [row(1), row(2), row(3)];
    const objects = objectsFor(rows);
    seed(h, rows, objects);
    h.storage.onCall("get", (args) => {
      if (args.path === rows[1]!.storage_path) return failure;
      const data = objects[args.path as string]!;
      return { ok: true, data: { body: streamOf(data), size: data.length } };
    });
    const files = readTar(await readAll((await exportPart(h)).body));
    expect(files.map((f) => f.path)).toEqual([entryPath(A, uuid(1), "doc1.pdf"), entryPath(A, uuid(3), "doc3.pdf"), "manifest.json"]);
    expect(readManifest(files).skipped).toEqual([{ id: uuid(2), reason: failure.reason }]);
  });

  it("Content-Length 與資料列的大小不符 → 在寫標頭之前略過(reason: size_mismatch),不產生損壞的封存檔", async () => {
    const h = await makeAuthHarness();
    const rows = [row(1, {}, 100), row(2, {}, 100)];
    const objects = objectsFor(rows);
    objects[rows[1]!.storage_path!] = bytes(90, 2); // 實際只有 90
    seed(h, rows, objects);
    const files = readTar(await readAll((await exportPart(h)).body));
    expect(files.map((f) => f.path)).toEqual([entryPath(A, uuid(1), "doc1.pdf"), "manifest.json"]);
    expect(readManifest(files).skipped).toEqual([{ id: uuid(2), reason: "size_mismatch" }]);
  });

  it.each([
    ["比宣告的少", 90],
    ["比宣告的多", 110],
  ])("上游沒給 Content-Length 且實際位元組%s → 串流以錯誤中止(下載失敗,不是悄悄損壞),並記日誌", async (_label, actual) => {
    const h = await makeAuthHarness();
    const rows = [row(1, {}, 100)];
    seed(h, rows, {});
    h.storage.onCall("get", () => ({ ok: true, data: { body: streamOf(bytes(actual, 1)), size: null } }));
    const res = await exportPart(h);
    await expect(readAll(res.body)).rejects.toThrow();
    expect(logs.join("\n")).toContain("export_size_mismatch");
  });

  it("上游比宣告的多 → 多出來的位元組「絕不會」被送出(否則後面的項目會全部錯位);只送到宣告的大小為止就中止", async () => {
    const h = await makeAuthHarness();
    const rows = [row(1, {}, 100)];
    seed(h, rows, {});
    h.storage.onCall("get", () => ({ ok: true, data: { body: streamOf(bytes(300, 1), 64), size: null } }));
    const res = await exportPart(h);
    const reader = res.body!.getReader();
    let received = 0;
    await expect(
      (async () => {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          received += value.length;
        }
      })(),
    ).rejects.toThrow();
    expect(received).toBeLessThanOrEqual(512 + 100); // 標頭 + 宣告的 100 位元組;多出來的 200 位元組一個都沒送
  });

  it("資料列的大小超過單檔上限(20 MB)→ 略過(bad_row),不去拿檔案", async () => {
    const h = await makeAuthHarness();
    const rows = [row(1, {}, 20 * 1024 * 1024 + 1), row(2)];
    seed(h, rows, objectsFor([rows[1]!]));
    const files = readTar(await readAll((await exportPart(h)).body));
    expect(files.map((f) => f.path)).toEqual([entryPath(A, uuid(2), "doc2.pdf"), "manifest.json"]);
    expect(readManifest(files).skipped).toEqual([{ id: uuid(1), reason: "bad_row" }]);
    expect(h.storage.of("get")).toHaveLength(1);
  });

  it.each([
    ["缺 storage_path", { storage_path: null }],
    ["storage_path 形狀不對", { storage_path: "../../etc/passwd" }],
    ["附件 id 不是 UUID", { id: "not-a-uuid" }],
    ["file_size 是負數", { file_size: -1 }],
    ["file_name 不是字串", { file_name: 5 as unknown as string }],
  ])("資料列不合法(%s)→ 略過並列入 skipped(bad_row),游標仍會前進", async (_label, over) => {
    const h = await makeAuthHarness();
    const rows = [row(1), row(2, over as Partial<Row>), row(3)];
    seed(h, rows, objectsFor([rows[0]!, rows[2]!]));
    const files = readTar(await readAll((await exportPart(h)).body));
    expect(files.map((f) => f.path)).toEqual([entryPath(A, uuid(1), "doc1.pdf"), entryPath(A, uuid(3), "doc3.pdf"), "manifest.json"]);
    expect(readManifest(files).skipped).toHaveLength(1);
    expect(readManifest(files).skipped[0]!.reason).toBe("bad_row");
  });

  it("日誌不含檔名、路徑或令牌", async () => {
    const h = await makeAuthHarness();
    const rows = [row(1, { file_name: "機密合約.pdf" })];
    seed(h, rows, {});
    const cookies = await h.loginCookies();
    await readAll((await h.call("POST", "/api/admin/export-attachments", { body: {}, cookies })).body);
    const text = logs.join("\n");
    expect(text).not.toMatch(/機密合約/);
    expect(text).not.toContain(rows[0]!.storage_path!);
    expect(text).not.toContain(cookies["__Host-kb_at"]!);
  });
});

describe("請求驗證與失敗", () => {
  it.each([
    ["夾帶未知欄位", { after: null, limit: 5 }],
    ["夾帶 type", { type: "pdf" }],
    ["after 不是 UUID", { after: "not-a-uuid" }],
    ["after 不是字串", { after: 5 }],
    ["本文是陣列", [] as unknown],
    ["本文是字串", "x" as unknown],
  ])("%s → 400;資料與 Storage 都沒被碰", async (_label, body) => {
    const h = await makeAuthHarness();
    seed(h, [row(1)], {});
    h.data.calls.length = 0;
    const res = await exportPart(h, body);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("bad_request");
    expect(selectCalls(h)).toEqual([]);
    expect(h.storage.calls).toEqual([]);
  });

  it("空物件、after: null 都接受", async () => {
    const h = await makeAuthHarness();
    seed(h, []);
    expect((await exportPart(h, {})).status).toBe(200);
    expect((await exportPart(h, { after: null })).status).toBe(200);
  });

  it("查詢失敗 → 502 data_unavailable", async () => {
    const h = await makeAuthHarness();
    h.data.fail("attachments", "upstream_error");
    const res = await exportPart(h);
    expect(res.status).toBe(502);
    expect(((await res.json()) as { code: string }).code).toBe("data_unavailable");
  });

  it("查詢回傳的不是陣列 → 502(不信任上游)", async () => {
    const h = await makeAuthHarness();
    h.data.on("attachments", { not: "an array" });
    expect((await exportPart(h)).status).toBe(502);
  });
});

describe("存取:只有擁有者", () => {
  const untouched = (h: Harness) => {
    expect(selectCalls(h)).toEqual([]);
    expect(h.storage.calls).toEqual([]);
  };
  it("沒登入 → 401;資料與 Storage 都沒被碰", async () => {
    const h = await makeAuthHarness();
    seed(h, [row(1)], {});
    h.data.calls.length = 0;
    expect((await h.call("POST", "/api/admin/export-attachments", { body: {} })).status).toBe(401);
    untouched(h);
  });

  it.each([
    ["非擁有者的有效令牌", (h: Harness) => mintToken({ key: h.key, nowSeconds: h.clock.seconds(), sub: OTHER_ID })],
    ["alg: none 無簽章", (h: Harness) => unsignedToken(h.clock.seconds(), OWNER_ID)],
    ["演算法混淆", (h: Harness) => hs256ForgedWithPublicKey(h.key, h.clock.seconds(), OWNER_ID)],
    ["亂碼", () => "garbage.token.value"],
  ])("%s → 401;沒有任何附件被讀取", async (_label, make) => {
    const h = await makeAuthHarness();
    seed(h, [row(1)], {});
    h.data.calls.length = 0;
    const res = await h.call("POST", "/api/admin/export-attachments", { body: {}, cookies: { "__Host-kb_at": await make(h), "__Host-kb_mode": "default" } });
    expect(res.status).toBe(401);
    untouched(h);
  });

  it("缺 CSRF 標頭 / 來源不符 → 403", async () => {
    const h = await makeAuthHarness();
    seed(h, [row(1)], {});
    const cookies = await h.loginCookies();
    h.data.calls.length = 0;
    expect((await h.call("POST", "/api/admin/export-attachments", { body: {}, cookies, headers: { "X-KB-CSRF": "" } })).status).toBe(403);
    expect((await h.call("POST", "/api/admin/export-attachments", { body: {}, cookies, headers: { Origin: "https://evil.example" } })).status).toBe(403);
    untouched(h);
  });

  it("GET 不能匯出(404 或 405)", async () => {
    const h = await makeAuthHarness();
    seed(h, [row(1)], {});
    const cookies = await h.loginCookies();
    h.data.calls.length = 0;
    expect([404, 405]).toContain((await h.call("GET", "/api/admin/export-attachments", { cookies })).status);
    untouched(h);
  });
});
