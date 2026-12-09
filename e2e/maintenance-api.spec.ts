import { expect, test } from "@playwright/test";
import { readTar } from "../test/support/tar-reader.ts";
import { E2E } from "./constants.ts";
import { ownerLogin, seedOrphan, storedObjects, uploadAttachment } from "./helpers.ts";

// API 層級的端對端:孤立檔案清理與附件匯出。
// 清理:Worker(真實 workerd)→ Edge Function 的「真正的 handler」(跑在假 Supabase 伺服器裡:真的驗 JWKS、用 sb_secret_ 的 apikey 身分
// 列舉 Storage / 比對資料表 / 刪除)。匯出:Worker 以擁有者身分讀資料表與 Storage,串流 tar。
const PNG = (seed: number) => Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, seed, 2, 3, 4, 5, 6, 7, 8]);
const ARTICLE = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"; // 不存在的文章:只用來放孤立物件
const OBJ = (n: number) => `ffffffff-ffff-4fff-8fff-${String(n).padStart(12, "0")}`;
const FUNCTION_URL = `${E2E.supabaseUrl}/functions/v1/kb-maintenance`;

interface Sweep {
  dryRun: boolean;
  scanned: number;
  orphans: number;
  deleted: number;
  inGrace: number;
  unexpected: number;
  next: string | null;
}

test("匿名:兩個維運端點都是 401;請求驗證 400", async ({ request }) => {
  expect((await request.post("/api/admin/sweep-orphans", { headers: { "X-KB-CSRF": "1", Origin: E2E.workerUrl }, data: {} })).status()).toBe(401);
  expect((await request.post("/api/admin/export-attachments", { headers: { "X-KB-CSRF": "1", Origin: E2E.workerUrl }, data: {} })).status()).toBe(401);

  const { headers } = await ownerLogin(request);
  expect((await request.post("/api/admin/sweep-orphans", { headers, data: { bucket: "other" } })).status()).toBe(400);
  expect((await request.post("/api/admin/sweep-orphans", { headers, data: { confirm: "yes" } })).status()).toBe(400);
  expect((await request.post("/api/admin/export-attachments", { headers, data: { after: "../x" } })).status()).toBe(400);
});

test("Edge Function 自己驗證:publishable key 當 Bearer、亂碼、alg none 都是 401(平台的 verify_jwt 在新金鑰下擋不住前兩種)", async () => {
  const call = (authorization: string | null) => fetch(FUNCTION_URL, { method: "POST", headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) }, body: "{}" });
  expect((await call(null)).status).toBe(401);
  expect((await call(`Bearer ${E2E.publishableKey}`)).status).toBe(401);
  expect((await call("Bearer garbage.token.value")).status).toBe(401);
  const none = `${btoa(JSON.stringify({ alg: "none", typ: "JWT" })).replace(/=+$/, "")}.${btoa(JSON.stringify({ sub: E2E.ownerId, role: "authenticated", aud: "authenticated" })).replace(/=+$/, "")}.`;
  expect((await call(`Bearer ${none}`)).status).toBe(401);
  expect((await fetch(FUNCTION_URL, { method: "GET" })).status).toBe(405);
});

test("清理孤立檔案:預設只掃描;confirm 才刪「無資料列 + 超過寬限 + 形狀正確」的;其餘全部保留;刪完再掃是 0", async ({ request }) => {
  const { headers } = await ownerLogin(request);
  const sweep = async (data: unknown) => {
    const res = await request.post("/api/admin/sweep-orphans", { headers, data });
    expect(res.status()).toBe(200);
    return (await res.json()) as Sweep;
  };
  // 一個有資料列的真實附件(不能被刪)
  const draft = ((await (await request.post("/api/articles", { headers, data: { title: "e2e 清理測試" } })).json()) as { id: string }).id;
  const real = await uploadAttachment(request, headers, draft, "real.png", PNG(1));

  const before = await sweep({});
  expect(before.dryRun).toBe(true);

  const oldA = `${ARTICLE}/${OBJ(1)}.png`;
  const oldB = `${ARTICLE}/${OBJ(2)}`;
  const fresh = `${ARTICLE}/${OBJ(3)}.png`;
  const odd = `${ARTICLE}/readme.txt`;
  await seedOrphan(oldA, E2E.orphanGraceMinutes + 60);
  await seedOrphan(oldB, E2E.orphanGraceMinutes + 60);
  await seedOrphan(fresh, 5);
  await seedOrphan(odd, E2E.orphanGraceMinutes + 60);

  const objectsBefore = await storedObjects();
  const scan = await sweep({});
  expect(scan).toMatchObject({ dryRun: true, deleted: 0, orphans: before.orphans + 2, inGrace: before.inGrace + 1, unexpected: before.unexpected + 1, next: null });
  expect(await storedObjects()).toEqual(objectsBefore); // dry-run 一個都沒刪

  const done = await sweep({ confirm: true });
  expect(done).toMatchObject({ dryRun: false, orphans: before.orphans + 2, deleted: before.orphans + 2, next: null });
  const after = await storedObjects();
  expect(after).not.toContain(oldA);
  expect(after).not.toContain(oldB);
  expect(after).toContain(fresh); // 寬限內
  expect(after).toContain(odd); // 形狀不對:絕不刪
  expect(after).toContain(real.path); // 有資料列
  expect((await sweep({})).orphans).toBe(0);

  // 清理自己建立的東西
  await request.delete(`/api/attachments/${real.id}`, { headers });
  await request.delete(`/api/articles/${draft}`, { headers });
  for (const p of [fresh, odd]) await fetch(`${E2E.supabaseUrl}/storage/v1/object/attachments`, { method: "DELETE", headers: { apikey: E2E.maintenanceSecretKey, "content-type": "application/json" }, body: JSON.stringify({ prefixes: [p] }) });
});

test("匯出附件:合法的 tar,內容逐位元組相同、檔名已淨化、最後是 manifest;沒有的 after 之後是空的", async ({ request }) => {
  const { headers } = await ownerLogin(request);
  const draft = ((await (await request.post("/api/articles", { headers, data: { title: "e2e 匯出測試" } })).json()) as { id: string }).id;
  const a = await uploadAttachment(request, headers, draft, "報告 a.png", PNG(10));
  const b = await uploadAttachment(request, headers, draft, "b.png", PNG(20));

  const res = await request.post("/api/admin/export-attachments", { headers, data: {} });
  expect(res.status()).toBe(200);
  expect(res.headers()["content-type"]).toBe("application/x-tar");
  expect(res.headers()["cache-control"]).toBe("no-store");
  const files = readTar(new Uint8Array(await res.body()));
  const mine = files.filter((f) => f.path.startsWith(`${draft}/`));
  expect(mine.map((f) => f.path).sort()).toEqual([`${draft}/${a.id}__報告_a.png`, `${draft}/${b.id}__b.png`].sort());
  expect(mine.find((f) => f.path.endsWith("__b.png"))!.data).toEqual(PNG(20));
  expect(mine.find((f) => f.path.endsWith("__報告_a.png"))!.data).toEqual(PNG(10));
  expect(files[files.length - 1]!.path).toBe("manifest.json");
  const manifest = JSON.parse(new TextDecoder().decode(files[files.length - 1]!.data)) as { files: Array<{ id: string }>; skipped: unknown[] };
  expect(manifest.files.map((f) => f.id)).toEqual(expect.arrayContaining([a.id, b.id]));
  expect(manifest.skipped).toEqual([]);

  const beyond = await request.post("/api/admin/export-attachments", { headers, data: { after: "ffffffff-ffff-4fff-8fff-ffffffffffff" } });
  expect(beyond.status()).toBe(200);
  expect(beyond.headers()["x-export-count"]).toBe("0");

  await request.delete(`/api/attachments/${a.id}`, { headers });
  await request.delete(`/api/attachments/${b.id}`, { headers });
  await request.delete(`/api/articles/${draft}`, { headers });
});
