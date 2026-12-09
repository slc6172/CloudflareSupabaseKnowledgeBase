import { describe, expect, it } from "vitest";
import { createStorageClient } from "../../src/worker/supabase/storage.ts";

// Storage 的唯一出口(附件 bucket)。端點與傳輸格式的依據(2026-11-11):Supabase 官方文件 + @supabase/storage-js 2.119.0 原始碼——
//   簽發 POST /object/upload/sign/{bucket}/{path}(回 { url: "/object/upload/sign/...?token=" });
//   讀取 GET /object/authenticated/{bucket}/{path};刪除 DELETE /object/{bucket} + { prefixes };缺檔 = 404 或錯誤碼 NoSuchKey。
// authenticated 路徑是否支援 Range、publishable key 能否當 Bearer 讀 Storage:文件未說明 → 以防禦式實作 + 擁有者待辦。
const URL_BASE = "https://abcdefgh.supabase.co";
const KEY = "sb_publishable_TESTKEY_never_leak";
const USER_TOKEN = "user.jwt.token-never-leak";
const ART = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OBJ = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PATH = `${ART}/${OBJ}.png`;
const user = { kind: "user", accessToken: USER_TOKEN } as const;
const anon = { kind: "anon" } as const;

function setup(respond: (init: RequestInit, url: string) => Response | Promise<Response>, timeoutMs?: number) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const impl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    return respond(init, String(input));
  }) as typeof fetch;
  return { calls, client: createStorageClient({ url: URL_BASE, publishableKey: KEY, fetch: impl, timeoutMs }) };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const headersOf = (init: RequestInit) => new Headers(init.headers);
const bytesOf = (n: number, fill = 7) => new Uint8Array(n).fill(fill);
const SIGN = `${URL_BASE}/storage/v1/object/upload/sign/attachments/${PATH}`;

describe("createSignedUploadUrl", () => {
  it("POST /storage/v1/object/upload/sign/attachments/<路徑>,以使用者 JWT;回傳完整的、含 token 的上傳 URL", async () => {
    const { calls, client } = setup(() => json({ url: `/object/upload/sign/attachments/${PATH}?token=TOK123` }));

    const result = await client.createSignedUploadUrl(PATH, user);

    expect(result).toEqual({ ok: true, data: { uploadUrl: `${SIGN}?token=TOK123` } });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(SIGN);
    expect(calls[0]!.init.method).toBe("POST");
    const h = headersOf(calls[0]!.init);
    expect(h.get("apikey")).toBe(KEY);
    expect(h.get("authorization")).toBe(`Bearer ${USER_TOKEN}`);
    expect(h.get("content-type")).toBe("application/json");
    expect(h.get("x-upsert")).toBeNull(); // 絕不覆寫既有物件
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({});
  });

  it.each([
    ["不是字串", { url: 5 }], ["缺少 url", {}], ["不是物件", "x"], ["絕對 URL(指向別的主機)", { url: `https://evil.example/object/upload/sign/attachments/${PATH}?token=T` }],
    ["路徑不是我們要的 bucket / 物件", { url: `/object/upload/sign/other/${PATH}?token=T` }], ["路徑不是我們要的物件", { url: `/object/upload/sign/attachments/${ART}/other.png?token=T` }],
    ["精心構造:長度剛好、尾端是 ?token= 的絕對 URL", { url: `https://evil.example/${"x".repeat(`/object/upload/sign/attachments/${PATH}`.length - "https://evil.example/".length)}?token=T` }],
    ["沒有 token", { url: `/object/upload/sign/attachments/${PATH}` }], ["token 是空的", { url: `/object/upload/sign/attachments/${PATH}?token=` }],
    ["夾帶別的查詢參數", { url: `/object/upload/sign/attachments/${PATH}?token=T&redirect=evil` }], ["token 含不安全字元", { url: `/object/upload/sign/attachments/${PATH}?token=a b` }],
  ])("上游回傳不合格(%s)→ upstream_error,不把任何東西交給瀏覽器", async (_label, body) => {
    const { client } = setup(() => json(body));
    expect(await client.createSignedUploadUrl(PATH, user)).toEqual({ ok: false, reason: "upstream_error" });
  });

  it.each([[400, "bad_request"], [409, "bad_request"], [422, "bad_request"], [401, "upstream_error"], [403, "upstream_error"], [500, "upstream_error"], [503, "upstream_error"]])("上游 %d → %s;結果不帶上游文字", async (status, reason) => {
    const { client } = setup(() => json({ message: "SECRET-DETAIL", error: "x" }, status));
    const result = await client.createSignedUploadUrl(PATH, user);
    expect(result).toEqual({ ok: false, reason });
    expect(JSON.stringify(result)).not.toContain("SECRET");
  });

  it("fetch 丟錯 → network_error;逾時 → network_error", async () => {
    expect(await setup(() => { throw new Error("boom"); }).client.createSignedUploadUrl(PATH, user)).toEqual({ ok: false, reason: "network_error" });
    const slow = setup((init) => new Promise((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted")))), 20);
    expect(await slow.client.createSignedUploadUrl(PATH, user)).toEqual({ ok: false, reason: "network_error" });
  });

  it.each(["../x", `${ART}/../x`, `${ART}/${OBJ}.PNG`, `${ART}/${OBJ}.p/ng`, `${ART}/x.png`, "", `${ART}/${OBJ}.png/extra`])("路徑不合法(%j)→ 丟 RangeError,不送出任何請求", async (path) => {
    const { calls, client } = setup(() => json({}));
    await expect(client.createSignedUploadUrl(path, user)).rejects.toThrow(RangeError);
    expect(calls).toEqual([]);
  });
});

describe("probe:一個請求取得「存在、實際大小、檔頭」", () => {
  const GET = `${URL_BASE}/storage/v1/object/authenticated/attachments/${PATH}`;

  it("送出 Range: bytes=0-15;206 + Content-Range → 總大小取自 /總數,檔頭是回傳的位元組", async () => {
    const { calls, client } = setup(() => new Response(bytesOf(16), { status: 206, headers: { "content-range": "bytes 0-15/5000" } }));

    const result = await client.probe(PATH, 16, user);

    expect(result).toEqual({ ok: true, data: { size: 5000, head: bytesOf(16) } });
    expect(calls[0]!.url).toBe(GET);
    expect(calls[0]!.init.method).toBe("GET");
    const h = headersOf(calls[0]!.init);
    expect(h.get("range")).toBe("bytes=0-15");
    expect(h.get("apikey")).toBe(KEY);
    expect(h.get("authorization")).toBe(`Bearer ${USER_TOKEN}`);
  });

  it("匿名身分:Authorization 也放 publishable key(與 DataClient 一致)", async () => {
    const { calls, client } = setup(() => new Response(bytesOf(4), { status: 206, headers: { "content-range": "bytes 0-3/4" } }));
    await client.probe(PATH, 16, anon);
    expect(headersOf(calls[0]!.init).get("authorization")).toBe(`Bearer ${KEY}`);
  });

  it("檔案比探測長度短:Content-Range bytes 0-3/4 → 大小 4、檔頭只有 4 位元組", async () => {
    const { client } = setup(() => new Response(bytesOf(4), { status: 206, headers: { "content-range": "bytes 0-3/4" } }));
    expect(await client.probe(PATH, 16, user)).toEqual({ ok: true, data: { size: 4, head: bytesOf(4) } });
  });

  it("上游忽略 Range 回 200:大小取自 Content-Length,只讀前 16 位元組,然後取消串流(不下載整個檔案)", async () => {
    let cancelled = false;
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1024;
        controller.enqueue(bytesOf(1024, 9));
      },
      cancel() {
        cancelled = true;
      },
    });
    const { client } = setup(() => new Response(body, { status: 200, headers: { "content-length": "20000000" } }));

    const result = await client.probe(PATH, 16, user);

    expect(result).toEqual({ ok: true, data: { size: 20_000_000, head: bytesOf(16, 9) } });
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(64 * 1024);
  });

  it("上游 206 卻回傳比要求更多的位元組:檔頭仍只取要求的長度", async () => {
    const { client } = setup(() => new Response(bytesOf(100), { status: 206, headers: { "content-range": "bytes 0-99/100" } }));
    const result = await client.probe(PATH, 16, user);
    expect(result).toEqual({ ok: true, data: { size: 100, head: bytesOf(16) } });
  });

  it("空檔案:416 + Content-Range: bytes */0 → 大小 0、檔頭空", async () => {
    const { client } = setup(() => new Response("", { status: 416, headers: { "content-range": "bytes */0" } }));
    expect(await client.probe(PATH, 16, user)).toEqual({ ok: true, data: { size: 0, head: new Uint8Array(0) } });
  });

  it.each([
    ["404", () => new Response("", { status: 404 })],
    ["錯誤碼 NoSuchKey(狀態碼不限)", () => json({ code: "NoSuchKey", message: "x" }, 400)],
    ["舊格式 statusCode 404", () => json({ statusCode: "404", error: "not_found" }, 400)],
  ])("物件不存在:%s → not_found", async (_label, respond) => {
    const { client } = setup(respond);
    expect(await client.probe(PATH, 16, user)).toEqual({ ok: false, reason: "not_found" });
  });

  it.each([
    ["其他 400", () => json({ message: "SECRET" }, 400), "bad_request"],
    ["500", () => json({ message: "SECRET" }, 500), "upstream_error"],
    ["200 但沒有 Content-Length(大小未知)", () => new Response(bytesOf(32), { status: 200 }), "upstream_error"],
    ["206 但沒有 Content-Range", () => new Response(bytesOf(16), { status: 206 }), "upstream_error"],
    ["Content-Range 總數是 *", () => new Response(bytesOf(16), { status: 206, headers: { "content-range": "bytes 0-15/*" } }), "upstream_error"],
    ["Content-Range 是亂碼", () => new Response(bytesOf(16), { status: 206, headers: { "content-range": "garbage" } }), "upstream_error"],
    ["Content-Length 不是數字", () => new Response(bytesOf(16), { status: 200, headers: { "content-length": "abc" } }), "upstream_error"],
    ["200 沒有 body", () => new Response(null, { status: 200, headers: { "content-length": "5" } }), "upstream_error"],
  ])("%s → %s;結果不帶上游文字", async (_label, respond, reason) => {
    const { client } = setup(respond);
    const result = await client.probe(PATH, 16, user);
    expect(result).toEqual({ ok: false, reason });
    expect(JSON.stringify(result)).not.toContain("SECRET");
  });

  it("fetch 丟錯 → network_error", async () => {
    expect(await setup(() => { throw new Error("boom"); }).client.probe(PATH, 16, user)).toEqual({ ok: false, reason: "network_error" });
  });

  it.each([0, -1, 1.5, 1025, Number.NaN])("探測長度 %s 不合法 → RangeError,不送出請求", async (n) => {
    const { calls, client } = setup(() => json({}));
    await expect(client.probe(PATH, n, user)).rejects.toThrow(RangeError);
    expect(calls).toEqual([]);
  });

  it("路徑不合法 → RangeError", async () => {
    await expect(setup(() => json({})).client.probe("../x", 16, user)).rejects.toThrow(RangeError);
  });
});

describe("get:串流整個物件", () => {
  const GET = `${URL_BASE}/storage/v1/object/authenticated/attachments/${PATH}`;

  it("GET(不帶 Range)→ 回傳原本的串流與 Content-Length;位元組原樣通過", async () => {
    const { calls, client } = setup(() => new Response(bytesOf(10, 3), { status: 200, headers: { "content-length": "10" } }));

    const result = await client.get(PATH, anon);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.size).toBe(10);
    expect(new Uint8Array(await new Response(result.data.body).arrayBuffer())).toEqual(bytesOf(10, 3));
    expect(calls[0]!.url).toBe(GET);
    expect(headersOf(calls[0]!.init).get("range")).toBeNull();
    expect(headersOf(calls[0]!.init).get("authorization")).toBe(`Bearer ${KEY}`);
  });

  it("沒有 Content-Length → size 是 null(不是 0)", async () => {
    const { client } = setup(() => new Response(bytesOf(3), { status: 200 }));
    const result = await client.get(PATH, user);
    expect(result.ok && result.data.size).toBeNull();
  });

  it("逾時只管「等回應標頭」:標頭到了之後,慢速的 body 不會被中斷(大檔下載要花多久都行)", async () => {
    // 假 fetch 要「理會 abort signal」:真正的 fetch 在 signal 被中止時會讓還在傳的 body 出錯。
    // 如果逾時計時器沒有在標頭到達後解除,20ms 後 signal 就會中止 → body 在 80ms 時讀不到資料。
    const { client } = setup((init) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init.signal!.addEventListener("abort", () => controller.error(new Error("aborted")));
          setTimeout(() => {
            if (init.signal!.aborted) return;
            controller.enqueue(bytesOf(5, 1));
            controller.close();
          }, 80);
        },
      });
      return new Response(body, { status: 200, headers: { "content-length": "5" } });
    }, 20);
    const result = await client.get(PATH, user);
    expect(result.ok).toBe(true);
    if (result.ok) expect(new Uint8Array(await new Response(result.data.body).arrayBuffer())).toEqual(bytesOf(5, 1));
  });

  it.each([
    ["404", () => new Response("", { status: 404 }), "not_found"],
    ["NoSuchKey", () => json({ code: "NoSuchKey" }, 400), "not_found"],
    ["其他 400", () => json({ message: "SECRET" }, 400), "bad_request"],
    ["500", () => json({ message: "SECRET" }, 500), "upstream_error"],
    ["200 沒有 body", () => new Response(null, { status: 200 }), "upstream_error"],
    ["Content-Length 是亂碼", () => new Response(bytesOf(2), { status: 200, headers: { "content-length": "x" } }), "upstream_error"],
  ])("%s → %s", async (_label, respond, reason) => {
    const { client } = setup(respond);
    const result = await client.get(PATH, user);
    expect(result).toEqual({ ok: false, reason });
    expect(JSON.stringify(result)).not.toContain("SECRET");
  });

  it("失敗時上游的 body 被取消(不留著未讀的串流)", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
    const { client } = setup(() => new Response(body, { status: 500 }));
    await client.get(PATH, user);
    expect(cancelled).toBe(true);
  });

  it("fetch 丟錯 → network_error", async () => {
    expect(await setup(() => { throw new Error("boom"); }).client.get(PATH, user)).toEqual({ ok: false, reason: "network_error" });
  });
});

describe("remove:批次刪除物件(盡力而為)", () => {
  const DEL = `${URL_BASE}/storage/v1/object/attachments`;
  const paths = (n: number) => Array.from({ length: n }, (_, i) => `${ART}/${OBJ.slice(0, -4)}${String(i).padStart(4, "0")}.png`);

  it("DELETE /storage/v1/object/attachments,主體 { prefixes },以使用者 JWT", async () => {
    const { calls, client } = setup(() => json([]));
    expect(await client.remove(paths(2), user)).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(DEL);
    expect(calls[0]!.init.method).toBe("DELETE");
    expect(headersOf(calls[0]!.init).get("authorization")).toBe(`Bearer ${USER_TOKEN}`);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ prefixes: paths(2) });
  });

  it("空清單 → 不送請求", async () => {
    const { calls, client } = setup(() => json([]));
    expect(await client.remove([], user)).toEqual({ ok: true });
    expect(calls).toEqual([]);
  });

  it("每 100 個一批:250 個 → 3 次請求;某一批失敗仍會送完其餘批次,最後回報失敗", async () => {
    let n = 0;
    const { calls, client } = setup(() => (++n === 2 ? json({ message: "SECRET" }, 500) : json([])));
    const result = await client.remove(paths(250), user);
    expect(result).toEqual({ ok: false, reason: "upstream_error" });
    expect(calls).toHaveLength(3);
    expect((JSON.parse(String(calls[0]!.init.body)) as { prefixes: string[] }).prefixes).toHaveLength(100);
    expect((JSON.parse(String(calls[2]!.init.body)) as { prefixes: string[] }).prefixes).toHaveLength(50);
    expect(JSON.stringify(result)).not.toContain("SECRET");
  });

  it("任何一個路徑不合法 → 丟 RangeError,整批都不送", async () => {
    const { calls, client } = setup(() => json([]));
    await expect(client.remove([...paths(2), "../evil"], user)).rejects.toThrow(RangeError);
    expect(calls).toEqual([]);
  });

  it("fetch 丟錯 → network_error", async () => {
    expect(await setup(() => { throw new Error("boom"); }).client.remove(paths(1), user)).toEqual({ ok: false, reason: "network_error" });
  });
});
