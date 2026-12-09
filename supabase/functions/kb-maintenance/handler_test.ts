import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { handleRequest } from "./handler.ts";
import { NOW_MS, OTHER_ID, call, goodClaims, hs256ForgedWithPublicKey, makeDeps, makeFetch, makeKey, mintToken, unsignedToken, type TestKey } from "./helpers.ts";

// 孤立檔案清理 Edge Function。只用 Web 標準 API 與 node:*:Node(node --test)與 Deno(deno test)都能跑。
// 平台的 verify_jwt 對新金鑰不能單獨認證呼叫者(publishable / secret key 放在 Authorization 也會通過),所以函式自己驗證。
let key: TestKey;
beforeEach(async () => {
  key = await makeKey("k1");
});

function tamperSignature(token: string): string {
  const [h, p, sig] = token.split(".") as [string, string, string];
  const i = 20;
  return `${h}.${p}.${sig.slice(0, i)}${sig[i] === "A" ? "B" : "A"}${sig.slice(i + 1)}`;
}

const body = async (res: Response) => (await res.json()) as Record<string, unknown>;

describe("方法與認證", () => {
  it("只接受 POST:其他方法 405(不碰上游)", async () => {
    const f = makeFetch({ keys: [key] });
    const res = await call(makeDeps({ fetch: f.impl }), handleRequest, { method: "GET", token: await mintToken(key) });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "POST");
    assert.deepEqual(f.calls, []);
  });

  it("回應一律不快取、是 JSON", async () => {
    const f = makeFetch({ keys: [key] });
    const res = await call(makeDeps({ fetch: f.impl }), handleRequest, { token: null });
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.match(res.headers.get("content-type") ?? "", /^application\/json/);
  });

  it("沒有 Authorization → 401 unauthorized", async () => {
    const f = makeFetch({ keys: [key] });
    const res = await call(makeDeps({ fetch: f.impl }), handleRequest, { token: null });
    assert.equal(res.status, 401);
    assert.equal((await body(res)).code, "unauthorized");
  });

  for (const [label, make] of [
    ["亂碼", async () => "garbage.token.value"],
    ["alg: none 無簽章", async () => unsignedToken()],
    ["演算法混淆(以公鑰當 HMAC 密鑰的 HS256)", async () => hs256ForgedWithPublicKey(key)],
    ["過期", async () => mintToken(key, goodClaims({ exp: 1_800_000_000 - 10 }))],
    ["缺 exp", async () => mintToken(key, { ...goodClaims(), exp: undefined })],
    ["缺 sub", async () => mintToken(key, { ...goodClaims(), sub: undefined })],
    ["發行者不對", async () => mintToken(key, goodClaims({ iss: "https://evil.example/auth/v1" }))],
    ["audience 不對", async () => mintToken(key, goodClaims({ aud: "anon" }))],
    ["role 不是 authenticated(例如 anon)", async () => mintToken(key, goodClaims({ role: "anon" }))],
    ["簽章被竄改(改中間的字元;最後一個字元只有部分位元有效,換掉它有時解碼結果不變)", async () => tamperSignature(await mintToken(key))],
    ["別把金鑰簽的令牌(未知 kid)", async () => mintToken(await makeKey("other"))],
    ["kid 對得上但是別把金鑰簽的", async () => mintToken(await makeKey("k1"))],
  ] as const) {
    it(`偽造 / 無效令牌 → 401,而且不碰 Storage 與資料庫:${label}`, async () => {
      const f = makeFetch({ keys: [key] });
      const res = await call(makeDeps({ fetch: f.impl }), handleRequest, { token: await make() });
      assert.equal(res.status, 401);
      assert.equal((await body(res)).code, "unauthorized");
      assert.deepEqual(
        f.calls.filter((c) => !c.url.endsWith("/.well-known/jwks.json")),
        [],
      );
    });
  }

  it("有效但不是擁有者 → 403 forbidden", async () => {
    const f = makeFetch({ keys: [key] });
    const res = await call(makeDeps({ fetch: f.impl }), handleRequest, { token: await mintToken(key, goodClaims({ sub: OTHER_ID })) });
    assert.equal(res.status, 403);
    assert.equal((await body(res)).code, "forbidden");
    assert.deepEqual(
      f.calls.filter((c) => !c.url.endsWith("/.well-known/jwks.json")),
      [],
    );
  });

  for (const url of ["http://127.0.0.1:54321", "http://localhost:54321", "http://[::1]:54321"]) {
    it(`本機開發 / e2e 的假 Supabase(${url})可以用 http`, async () => {
      const f = makeFetch({ keys: [key], jwks: `${url}/auth/v1/.well-known/jwks.json` });
      const claims = goodClaims({ iss: `${url}/auth/v1` });
      const res = await call(makeDeps({ fetch: f.impl, env: { supabaseUrl: url } }), handleRequest, { token: await mintToken(key, claims) });
      assert.notEqual(res.status, 500);
      assert.notEqual(res.status, 401);
    });
  }

  it("RS256 的有效擁有者令牌也接受(Supabase 可能用 RS256 金鑰)", async () => {
    const rs = await makeKey("rs1", "RS256");
    const f = makeFetch({ keys: [rs] });
    const res = await call(makeDeps({ fetch: f.impl }), handleRequest, { token: await mintToken(rs) });
    assert.notEqual(res.status, 401);
    assert.notEqual(res.status, 403);
  });

  it("JWKS 抓不到(且從沒成功過)→ 503 jwks_unavailable,fail closed", async () => {
    const f = makeFetch({ keys: [key] });
    f.state.jwksDown = true;
    const res = await call(makeDeps({ fetch: f.impl }), handleRequest, { token: await mintToken(key) });
    assert.equal(res.status, 503);
    assert.equal((await body(res)).code, "jwks_unavailable");
  });

  for (const [label, env] of [
    ["沒有密鑰", { secretKey: "" }],
    ["擁有者 id 不是 UUID", { ownerUserId: "owner" }],
    ["Supabase 網址不是 https(非本機)", { supabaseUrl: "http://abcdefgh.supabase.co" }],
    ["Supabase 網址是 http 但主機只是長得像本機", { supabaseUrl: "http://127.0.0.1.evil.example" }],
    ["Supabase 網址帶路徑", { supabaseUrl: "https://abcdefgh.supabase.co/rest/v1" }],
    ["寬限期不是正整數", { graceMinutes: 0 }],
  ] as const) {
    it(`設定不完整 → 500 server_misconfigured,不洩漏細節:${label}`, async () => {
      const f = makeFetch({ keys: [key] });
      const res = await call(makeDeps({ fetch: f.impl, env }), handleRequest, { token: await mintToken(key) });
      assert.equal(res.status, 500);
      const b = await body(res);
      assert.equal(b.code, "server_misconfigured");
      assert.doesNotMatch(JSON.stringify(b), /secret|owner|supabase\.co/i);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// 掃描(dry-run)
import { ARTICLE_A, ARTICLE_B, ARTICLE_C, SECRET_KEY, ago, makeBackend, objectId, type FakeObject } from "./helpers.ts";

const path = (article: string, n: number, ext = ".png") => `${article}/${objectId(n)}${ext}`;

async function sweep(objects: FakeObject[], rows: string[], init: { body?: unknown; env?: Parameters<typeof makeDeps>[0]["env"]; backend?: (b: ReturnType<typeof makeBackend>) => void } = {}) {
  const backend = makeBackend({ objects, rows });
  init.backend?.(backend);
  const f = makeFetch({ keys: [key], routes: backend.routes });
  const logs: Array<Record<string, unknown>> = [];
  const res = await call(makeDeps({ fetch: f.impl, logs, env: init.env }), handleRequest, { token: await mintToken(key), body: init.body });
  return { res, f, backend, logs, json: async () => (await res.clone().json()) as Record<string, unknown> };
}

describe("掃描(預設 dry-run,只回報)", () => {
  const objects: FakeObject[] = [
    { path: path(ARTICLE_A, 1), createdAt: ago(600) }, // 有資料列 → 正常
    { path: path(ARTICLE_A, 2), createdAt: ago(600) }, // 無資料列、超過寬限 → 孤立
    { path: path(ARTICLE_B, 3), createdAt: ago(10) }, // 無資料列、還在寬限內
    { path: `${ARTICLE_B}/readme.txt`, createdAt: ago(600) }, // 路徑形狀不對 → 只計數,絕不刪
  ];
  const rows = [path(ARTICLE_A, 1)];

  it("回報掃描 / 孤立 / 寬限內 / 異常物件的數量,什麼都不刪", async () => {
    const r = await sweep(objects, rows);
    assert.equal(r.res.status, 200);
    assert.deepEqual(await r.json(), { dryRun: true, scanned: 4, orphans: 1, deleted: 0, inGrace: 1, unexpected: 1, next: null });
    assert.deepEqual(r.backend.state.deleted, []);
    assert.equal(r.f.calls.filter((c) => c.method === "DELETE").length, 0);
  });

  it("上游呼叫只帶 apikey(sb_secret_ 不是 JWT,不放 Authorization)", async () => {
    const r = await sweep(objects, rows);
    const upstream = r.f.calls.filter((c) => !c.url.endsWith("/.well-known/jwks.json"));
    assert.ok(upstream.length >= 3);
    for (const c of upstream) {
      assert.equal(c.headers.get("apikey"), SECRET_KEY);
      assert.equal(c.headers.get("authorization"), null);
    }
  });

  it("寬限期是「超過」才算:剛好 60 分鐘還在寬限內,61 分鐘才是孤立", async () => {
    const edge = [
      { path: path(ARTICLE_A, 1), createdAt: ago(60) },
      { path: path(ARTICLE_A, 2), createdAt: ago(61) },
    ];
    const r = await sweep(edge, []);
    assert.deepEqual(await r.json(), { dryRun: true, scanned: 2, orphans: 1, deleted: 0, inGrace: 1, unexpected: 0, next: null });
  });

  it("寬限期可設定(ORPHAN_GRACE_MINUTES):30 分鐘前的物件在寬限 15 分鐘時算孤立", async () => {
    const r = await sweep([{ path: path(ARTICLE_A, 1), createdAt: ago(30) }], [], { env: { graceMinutes: 15 } });
    assert.equal((await r.json()).orphans, 1);
  });

  it("沒有建立時間(或格式不對)的物件一律當作寬限內:不確定就不算孤立", async () => {
    const r = await sweep(
      [
        { path: path(ARTICLE_A, 1), createdAt: null },
        { path: path(ARTICLE_A, 2), createdAt: "not-a-date" },
      ],
      [],
    );
    assert.deepEqual(await r.json(), { dryRun: true, scanned: 2, orphans: 0, deleted: 0, inGrace: 2, unexpected: 0, next: null });
  });

  it("根目錄的散檔、不是 UUID 的資料夾 → 只計為異常,不下去列舉也不比對", async () => {
    const r = await sweep(
      [
        { path: "stray.txt", createdAt: ago(600) },
        { path: `not-a-uuid/${objectId(1)}.png`, createdAt: ago(600) },
      ],
      [],
    );
    assert.deepEqual(await r.json(), { dryRun: true, scanned: 2, orphans: 0, deleted: 0, inGrace: 0, unexpected: 2, next: null });
    assert.equal(r.backend.state.listCalls.filter((c) => c.prefix !== "").length, 0);
  });

  it("分頁:超過一頁(100)的資料夾與檔案都會完整掃描", async () => {
    const many: FakeObject[] = [];
    for (let i = 1; i <= 120; i++) many.push({ path: `${i.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000/${objectId(i)}.png`, createdAt: ago(600) });
    for (let i = 1; i <= 130; i++) many.push({ path: path(ARTICLE_C, 1000 + i), createdAt: ago(600) });
    const r = await sweep(many, [], { env: { maxObjectsPerRun: 10_000 } });
    assert.deepEqual(await r.json(), { dryRun: true, scanned: 250, orphans: 250, deleted: 0, inGrace: 0, unexpected: 0, next: null });
  });

  it("每次執行有物件數上限、可續跑:在資料夾邊界停下,next 是下一個要處理的位置;續跑掃完", async () => {
    const o: FakeObject[] = [
      { path: path(ARTICLE_A, 1), createdAt: ago(600) },
      { path: path(ARTICLE_A, 2), createdAt: ago(600) },
      { path: path(ARTICLE_B, 3), createdAt: ago(600) },
      { path: path(ARTICLE_B, 4), createdAt: ago(600) },
      { path: path(ARTICLE_C, 5), createdAt: ago(600) },
    ];
    const first = await sweep(o, [], { env: { maxObjectsPerRun: 3 } });
    assert.deepEqual(await first.json(), { dryRun: true, scanned: 2, orphans: 2, deleted: 0, inGrace: 0, unexpected: 0, next: "1" });
    const second = await sweep(o, [], { env: { maxObjectsPerRun: 3 }, body: { cursor: "1" } });
    assert.deepEqual(await second.json(), { dryRun: true, scanned: 3, orphans: 3, deleted: 0, inGrace: 0, unexpected: 0, next: null });
  });

  it("單一資料夾就超過上限時仍會處理它(保證每次都有進展,不會卡住)", async () => {
    const o = [1, 2, 3, 4].map((n) => ({ path: path(ARTICLE_A, n), createdAt: ago(600) }));
    const r = await sweep(o, [], { env: { maxObjectsPerRun: 2 } });
    assert.deepEqual(await r.json(), { dryRun: true, scanned: 4, orphans: 4, deleted: 0, inGrace: 0, unexpected: 0, next: null });
  });

  it("稽核日誌:只有數量與路徑的雜湊,絕不含物件路徑、文章 id 或密鑰", async () => {
    const r = await sweep(objects, rows);
    assert.equal(r.logs.length, 1);
    const entry = r.logs[0]!;
    assert.equal(entry.event, "sweep");
    assert.deepEqual({ dryRun: entry.dryRun, scanned: entry.scanned, orphans: entry.orphans, deleted: entry.deleted }, { dryRun: true, scanned: 4, orphans: 1, deleted: 0 });
    const text = JSON.stringify(entry);
    assert.doesNotMatch(text, new RegExp(`${ARTICLE_A}|${ARTICLE_B}|${objectId(2)}|readme|${SECRET_KEY}`));
    assert.ok(Array.isArray(entry.orphanHashes) && (entry.orphanHashes as string[]).every((h) => /^[0-9a-f]{12}$/.test(h)));
    assert.equal((entry.orphanHashes as string[]).length, 1);
  });
});

describe("請求驗證與上游失敗", () => {
  for (const [label, body] of [
    ["夾帶未知欄位", { confirm: false, limit: 5 }],
    ["夾帶 bucket", { bucket: "other" }],
    ["夾帶寬限期", { graceMinutes: 0 }],
    ["confirm 不是布林值", { confirm: "true" }],
    ["confirm 是數字", { confirm: 1 }],
    ["cursor 不是數字字串", { cursor: "abc" }],
    ["cursor 是負數", { cursor: "-1" }],
    ["cursor 不是字串", { cursor: 3 }],
    ["本文是陣列", []],
    ["本文是字串", "x"],
  ] as const) {
    it(`${label} → 400 bad_request,上游完全沒被碰`, async () => {
      const r = await sweep([], [], { body });
      assert.equal(r.res.status, 400);
      assert.equal((await r.json()).code, "bad_request");
      assert.deepEqual(
        r.f.calls.filter((c) => !c.url.endsWith("/.well-known/jwks.json")),
        [],
      );
    });
  }

  it("Storage 列舉失敗 → 502 upstream_error,不洩漏上游文字", async () => {
    const r = await sweep(
      [{ path: path(ARTICLE_A, 1), createdAt: ago(600) }],
      [],
      { backend: (b) => void (b.state.failStorageList = true) },
    );
    assert.equal(r.res.status, 502);
    const b = await r.json();
    assert.equal(b.code, "upstream_error");
    assert.doesNotMatch(JSON.stringify(b), /secret detail/);
  });

  it("資料庫比對失敗 → 502 upstream_error;沒有任何刪除", async () => {
    const r = await sweep(
      [{ path: path(ARTICLE_A, 1), createdAt: ago(600) }],
      [],
      { body: { confirm: true }, backend: (b) => void (b.state.failDb = true) },
    );
    assert.equal(r.res.status, 502);
    assert.deepEqual(r.backend.state.deleted, []);
  });

  it("Storage 回應形狀不對 → 502(不信任上游)", async () => {
    const r = await sweep([], [], { backend: (b) => void (b.state.badListShape = true) });
    assert.equal(r.res.status, 502);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// 刪除(confirm: true)
describe("確認後才刪除", () => {
  const mixed: FakeObject[] = [
    { path: path(ARTICLE_A, 1), createdAt: ago(600) }, // 有資料列 → 留
    { path: path(ARTICLE_A, 2), createdAt: ago(600) }, // 孤立 → 刪
    { path: path(ARTICLE_B, 3), createdAt: ago(10) }, // 寬限內 → 留
    { path: `${ARTICLE_B}/readme.txt`, createdAt: ago(600) }, // 形狀不對 → 留
    { path: path(ARTICLE_C, 4), createdAt: ago(600) }, // 孤立 → 刪
  ];
  const mixedRows = [path(ARTICLE_A, 1)];

  it("只刪「無資料列 且 超過寬限 且 形狀正確」的物件;其他全部保留", async () => {
    const r = await sweep(mixed, mixedRows, { body: { confirm: true } });
    assert.equal(r.res.status, 200);
    assert.deepEqual(await r.json(), { dryRun: false, scanned: 5, orphans: 2, deleted: 2, inGrace: 1, unexpected: 1, next: null });
    assert.deepEqual(r.backend.state.deleted.flat().sort(), [path(ARTICLE_A, 2), path(ARTICLE_C, 4)].sort());
    assert.deepEqual(r.backend.state.objects.map((o) => o.path).sort(), [path(ARTICLE_A, 1), path(ARTICLE_B, 3), `${ARTICLE_B}/readme.txt`].sort());
  });

  it("刪除請求只帶 apikey、目標是 attachments bucket、本文是 { prefixes }", async () => {
    const r = await sweep(mixed, mixedRows, { body: { confirm: true } });
    const del = r.f.calls.filter((c) => c.method === "DELETE");
    assert.equal(del.length, 1);
    assert.equal(del[0]!.url, "https://abcdefgh.supabase.co/storage/v1/object/attachments");
    assert.equal(del[0]!.headers.get("apikey"), SECRET_KEY);
    assert.equal(del[0]!.headers.get("authorization"), null);
    assert.deepEqual(Object.keys(JSON.parse(del[0]!.body ?? "{}")), ["prefixes"]);
  });

  it("dry-run(沒帶 confirm 或 confirm: false)一個物件都不刪;之後 confirm 刪掉的恰好是 dry-run 回報的數量", async () => {
    const dry = await sweep(mixed, mixedRows);
    const dryJson = await dry.json();
    assert.equal(dry.f.calls.filter((c) => c.method === "DELETE").length, 0);
    const explicitFalse = await sweep(mixed, mixedRows, { body: { confirm: false } });
    assert.equal(explicitFalse.f.calls.filter((c) => c.method === "DELETE").length, 0);
    const real = await sweep(mixed, mixedRows, { body: { confirm: true } });
    assert.equal((await real.json()).deleted, dryJson.orphans);
  });

  it("刪過之後再掃一次 → 沒有孤立物件(可重複執行、不會刪到正常檔案)", async () => {
    const backend = makeBackend({ objects: mixed, rows: mixedRows });
    const f = makeFetch({ keys: [key], routes: backend.routes });
    const t = await mintToken(key);
    await call(makeDeps({ fetch: f.impl }), handleRequest, { token: t, body: { confirm: true } });
    const again = await call(makeDeps({ fetch: f.impl }), handleRequest, { token: t, body: { confirm: true } });
    const b = (await again.json()) as Record<string, unknown>;
    assert.deepEqual({ orphans: b.orphans, deleted: b.deleted }, { orphans: 0, deleted: 0 });
  });

  it("刪除每批最多 100 個:250 個孤立 → 3 次 DELETE(100、100、50)", async () => {
    const o: FakeObject[] = [];
    for (let i = 1; i <= 250; i++) o.push({ path: path(ARTICLE_A, i), createdAt: ago(600) });
    const r = await sweep(o, [], { body: { confirm: true }, env: { maxObjectsPerRun: 10_000 } });
    assert.deepEqual(r.backend.state.deleted.map((b) => b.length), [100, 100, 50]);
    assert.equal((await r.json()).deleted, 250);
  });

  it("deleted 以 Storage 實際回報移除的數量為準(有些已經不存在)", async () => {
    const r = await sweep(mixed, mixedRows, { body: { confirm: true }, backend: (b) => void (b.state.deleteReturnsOnly = 1) });
    const j = await r.json();
    assert.equal(j.orphans, 2);
    assert.equal(j.deleted, 1);
  });

  it("續跑時每次只刪這一輪掃到的孤立物件", async () => {
    const o = [
      { path: path(ARTICLE_A, 1), createdAt: ago(600) },
      { path: path(ARTICLE_B, 2), createdAt: ago(600) },
      { path: path(ARTICLE_C, 3), createdAt: ago(600) },
    ];
    const first = await sweep(o, [], { body: { confirm: true }, env: { maxObjectsPerRun: 2 } });
    assert.deepEqual(first.backend.state.deleted.flat().sort(), [path(ARTICLE_A, 1), path(ARTICLE_B, 2)].sort());
    assert.equal((await first.json()).next, "2");
  });

  it("刪除失敗 → 502 upstream_error,不洩漏上游文字;日誌記錄失敗類別", async () => {
    const r = await sweep(mixed, mixedRows, { body: { confirm: true }, backend: (b) => void (b.state.failDelete = true) });
    assert.equal(r.res.status, 502);
    const b = await r.json();
    assert.equal(b.code, "upstream_error");
    assert.doesNotMatch(JSON.stringify(b), /secret detail/);
    assert.ok(r.logs.some((l) => l.event === "sweep_error" && l.reason === "storage_delete_failed"));
  });

  it("刪除回應形狀不對 → 502(不信任上游,不聲稱刪了多少)", async () => {
    const r = await sweep(mixed, mixedRows, { body: { confirm: true }, backend: (b) => void (b.state.badDeleteShape = true) });
    assert.equal(r.res.status, 502);
  });

  it("稽核日誌:confirm 的那筆 dryRun 為 false、有 deleted 數量,仍然沒有任何路徑", async () => {
    const r = await sweep(mixed, mixedRows, { body: { confirm: true } });
    const entry = r.logs.find((l) => l.event === "sweep")!;
    assert.deepEqual({ dryRun: entry.dryRun, orphans: entry.orphans, deleted: entry.deleted }, { dryRun: false, orphans: 2, deleted: 2 });
    assert.doesNotMatch(JSON.stringify(entry), new RegExp(`${ARTICLE_A}|${ARTICLE_C}|${objectId(2)}|${objectId(4)}`));
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// 突變驗證補上的缺口
describe("認證的細節", () => {
  for (const [label, header] of [
    ["Basic 而不是 Bearer", (t: string) => `Basic ${t}`],
    ["裸令牌(沒有 Bearer 前綴)", (t: string) => t],
    ["小寫 bearer", (t: string) => `bearer ${t}`],
    ["Bearer 後面有多餘內容", (t: string) => `Bearer ${t} extra`],
  ] as const) {
    it(`Authorization 格式不對 → 401:${label}`, async () => {
      const f = makeFetch({ keys: [key] });
      const token = await mintToken(key);
      const res = await call(makeDeps({ fetch: f.impl }), handleRequest, { token: null, headers: { authorization: header(token) } });
      assert.equal(res.status, 401);
    });
  }

  it("audience 是陣列且含 authenticated → 接受", async () => {
    const f = makeFetch({ keys: [key] });
    const res = await call(makeDeps({ fetch: f.impl }), handleRequest, { token: await mintToken(key, goodClaims({ aud: ["other", "authenticated"] })) });
    assert.notEqual(res.status, 401); // 通過認證(之後才會碰上游;這個測試沒有設定上游)
    assert.notEqual(res.status, 403);
  });

  it("金鑰輪替:快取了 k1 之後,JWKS 換成 k2,用 k2 簽的令牌在冷卻過後會重抓並成功", async () => {
    const k1 = await makeKey("k1");
    const k2 = await makeKey("k2");
    const f = makeFetch({ keys: [k1] });
    let now = NOW_MS;
    const deps = makeDeps({ fetch: f.impl, now: () => now });
    assert.notEqual((await call(deps, handleRequest, { token: await mintToken(k1) })).status, 401);
    f.state.keys = [k2]; // 輪替
    now += 60_000; // 超過未知 kid 的冷卻(30 秒),但還在快取效期內(10 分鐘)
    const rotated = await call(deps, handleRequest, { token: await mintToken(k2) });
    assert.notEqual(rotated.status, 401);
    assert.notEqual(rotated.status, 403);
  });

  it("未知 kid 的重抓有冷卻:連續亂送不同 kid,30 秒內只會多抓一次 JWKS(攻擊者打不到 Supabase)", async () => {
    const f = makeFetch({ keys: [key] });
    const deps = makeDeps({ fetch: f.impl });
    await call(deps, handleRequest, { token: await mintToken(key) }); // 第一次:抓 JWKS 並快取
    const jwksCalls = () => f.calls.filter((c) => c.url.endsWith("/.well-known/jwks.json")).length;
    const base = jwksCalls();
    for (let i = 0; i < 5; i++) await call(deps, handleRequest, { token: await mintToken(await makeKey(`unknown-${i}`)) });
    assert.ok(jwksCalls() - base <= 1, `多抓了 ${jwksCalls() - base} 次`);
  });
});

describe("掃描的細節", () => {
  it("根目錄的「檔案」就算名稱長得像 UUID,也只計為異常(不當成文章資料夾去列舉)", async () => {
    const r = await sweep([{ path: ARTICLE_A, createdAt: ago(600) }], []); // 根目錄的散檔,名稱是 UUID
    assert.deepEqual(await r.json(), { dryRun: true, scanned: 1, orphans: 0, deleted: 0, inGrace: 0, unexpected: 1, next: null });
    assert.equal(r.backend.state.listCalls.filter((c) => c.prefix !== "").length, 0);
  });

  it("DB 比對分批:每次查詢最多 50 個路徑(網址不會長到被拒絕),120 個物件 → 3 次查詢", async () => {
    const o: FakeObject[] = [];
    for (let i = 1; i <= 120; i++) o.push({ path: path(ARTICLE_A, i), createdAt: ago(600) });
    const r = await sweep(o, [], { env: { maxObjectsPerRun: 10_000 } });
    const queries = r.f.calls.filter((c) => c.method === "GET" && c.url.includes("/rest/v1/attachments"));
    assert.equal(queries.length, 3);
    for (const q of queries) assert.ok([...(new URL(q.url).searchParams.get("storage_path") ?? "").matchAll(/"/g)].length / 2 <= 50);
  });

  it("DB 回應不是陣列 → 502(不信任上游),而且不會因此刪任何東西", async () => {
    const r = await sweep([{ path: path(ARTICLE_A, 1), createdAt: ago(600) }], [], {
      body: { confirm: true },
      backend: (b) => {
        const original = b.routes.find(([p]) => p.startsWith("GET "))!;
        original[1] = () => new Response(JSON.stringify({ not: "an array" }), { status: 200 });
      },
    });
    assert.equal(r.res.status, 502);
    assert.deepEqual(r.backend.state.deleted, []);
  });

  it("本文超過 1 KB → 400(不處理):用合法的 JSON 加空白撐大,確保擋下的是大小上限而不是白名單", async () => {
    const f = makeFetch({ keys: [key], routes: makeBackend({ objects: [], rows: [] }).routes });
    const res = await handleRequest(
      new Request("https://abcdefgh.supabase.co/functions/v1/kb-maintenance", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${await mintToken(key)}` },
        body: `{"confirm":false}${" ".repeat(2000)}`,
      }),
      makeDeps({ fetch: f.impl }),
    );
    assert.equal(res.status, 400);
    const small = await handleRequest(
      new Request("https://abcdefgh.supabase.co/functions/v1/kb-maintenance", { method: "POST", headers: { authorization: `Bearer ${await mintToken(key)}` }, body: `{"confirm":false}${" ".repeat(100)}` }),
      makeDeps({ fetch: f.impl }),
    );
    assert.equal(small.status, 200); // 對照:100 個空白的同一份 JSON 沒問題
  });

  it("錯誤回應的訊息是固定的(不含任何內部類別或上游文字)", async () => {
    const r = await sweep([{ path: path(ARTICLE_A, 1), createdAt: ago(600) }], [], { backend: (b) => void (b.state.failStorageList = true) });
    assert.deepEqual(await r.json(), { code: "upstream_error", message: "後端服務暫時無法使用" });
  });
});
