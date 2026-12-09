import { expect, test, type APIRequestContext, type APIResponse } from "@playwright/test";
import { SEED } from "../test/support/mock-data.ts";
import { E2E } from "./constants.ts";

// API 層級的端對端(真實 workerd + 假 Supabase):附件的簽名上傳、確認、串流下載、刪除與清理。
// 只動自己建立的文章 / 附件;對種子的「已發布」文章上傳後一律清掉,不污染其他 spec 共用的假 Supabase。
// 發布在 e2e 做不到(嵌入不可用),所以匿名下載改用種子裡本來就已發布的文章。
const uniqueIp = () => `2001:db8:${Math.floor(Math.random() * 0xffff).toString(16)}:${Math.floor(Math.random() * 0xffff).toString(16)}::1`;
const cookieHeader = (res: APIResponse) => res.headersArray().filter((h) => h.name.toLowerCase() === "set-cookie" && !/Max-Age=0/i.test(h.value)).map((h) => h.value.split(";")[0]).join("; ");
async function ownerHeaders(request: APIRequestContext) {
  const ip = uniqueIp();
  const login = await request.post("/api/auth/login", { headers: { "X-KB-CSRF": "1", Origin: E2E.workerUrl, "CF-Connecting-IP": ip }, data: { email: E2E.ownerEmail, password: E2E.ownerPassword } });
  expect(login.status()).toBe(200);
  return { "X-KB-CSRF": "1", Origin: E2E.workerUrl, "CF-Connecting-IP": ip, Cookie: cookieHeader(login) };
}

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4, 5, 6, 7, 8]);
const HTML = new TextEncoder().encode("<html><script>alert(1)</script></html>");

type Upload = { id: string; type: string; fileName: string; uploadUrl: string; apikey: string };
const objectPath = (uploadUrl: string) => new URL(uploadUrl).pathname.replace("/storage/v1/object/upload/sign/attachments/", "");
const storedObjects = async () => (await (await fetch(`${E2E.supabaseUrl}/__test/objects`, { headers: { apikey: E2E.publishableKey } })).json()) as string[];

/** 模擬瀏覽器:拿到簽名 URL 後直接 PUT 到 Storage(FormData,與 storage-js 相同的格式),不經過 Worker */
async function putToStorage(upload: Upload, bytes: Uint8Array) {
  const form = new FormData();
  form.append("cacheControl", "3600");
  form.append("", new Blob([bytes as BlobPart]));
  return fetch(upload.uploadUrl, { method: "PUT", headers: { apikey: upload.apikey, "x-upsert": "false" }, body: form });
}
async function requestUpload(request: APIRequestContext, h: Record<string, string>, articleId: string, fileName: string, size: number) {
  const res = await request.post("/api/attachments/upload-url", { headers: h, data: { articleId, fileName, size } });
  return { res, upload: res.status() === 201 ? ((await res.json()) as Upload) : null };
}
const makeDraft = async (request: APIRequestContext, h: Record<string, string>, title: string) => ((await (await request.post("/api/articles", { headers: h, data: { title } })).json()) as { id: string }).id;

test("擁有者的完整流程:簽發 → 直傳 → 確認 → 下載 → 刪除;草稿的附件匿名看不到", async ({ request, playwright }) => {
  const h = await ownerHeaders(request);
  const articleId = await makeDraft(request, h, "e2e 附件測試");

  const { upload } = await requestUpload(request, h, articleId, "pic.png", PNG.byteLength);
  expect(upload).toMatchObject({ type: "photo", fileName: "pic.png", apikey: E2E.publishableKey });
  expect(upload!.uploadUrl.startsWith(`${E2E.supabaseUrl}/storage/v1/object/upload/sign/attachments/${articleId}/`)).toBe(true);
  const path = objectPath(upload!.uploadUrl);

  // 還沒上傳就確認 → 409,列保留(pending)
  const early = await request.post(`/api/attachments/${upload!.id}/confirm`, { headers: h });
  expect(early.status()).toBe(409);
  expect(await early.json()).toMatchObject({ code: "upload_incomplete" });
  expect(((await (await request.get(`/api/articles/${articleId}/attachments`, { headers: h })).json()) as { attachments: Array<{ status: string }> }).attachments.map((a) => a.status)).toEqual(["pending"]);
  expect((await request.get(`/api/attachments/${upload!.id}/content`, { headers: h })).status()).toBe(404); // pending 連擁有者也不能下載

  // 上傳後確認 → ready,大小是實際大小
  expect((await putToStorage(upload!, PNG)).status).toBe(200);
  const confirmed = await request.post(`/api/attachments/${upload!.id}/confirm`, { headers: h });
  expect(confirmed.status()).toBe(200);
  expect(await confirmed.json()).toMatchObject({ id: upload!.id, type: "photo", fileName: "pic.png", fileSize: PNG.byteLength, status: "ready" });
  expect((await request.post(`/api/attachments/${upload!.id}/confirm`, { headers: h })).status()).toBe(200); // 冪等

  // 擁有者下載:位元組原樣、標頭由 Worker 決定
  const download = await request.get(`/api/attachments/${upload!.id}/content`, { headers: h });
  expect(download.status()).toBe(200);
  expect(new Uint8Array(await download.body())).toEqual(PNG);
  expect(download.headers()["content-type"]).toBe("image/png");
  expect(download.headers()["content-disposition"]).toMatch(/^attachment; filename="pic\.png"/);
  expect(download.headers()["x-content-type-options"]).toBe("nosniff");
  expect(download.headers()["cache-control"]).toBe("private, no-store");
  expect(download.headers()["content-security-policy"]).toBe("default-src 'none'; sandbox"); // 沒有被頁面 CSP 蓋掉
  expect((await request.get(`/api/attachments/${upload!.id}/content?inline=1`, { headers: h })).headers()["content-disposition"]).toMatch(/^inline;/);

  // 草稿文章的附件:匿名看不到清單、也下載不到
  const anonymous = await playwright.request.newContext({ baseURL: E2E.workerUrl, extraHTTPHeaders: { "CF-Connecting-IP": uniqueIp() } });
  try {
    expect(await (await anonymous.get(`/api/articles/${articleId}/attachments`)).json()).toEqual({ folders: [], attachments: [] });
    expect((await anonymous.get(`/api/attachments/${upload!.id}/content`)).status()).toBe(404);
  } finally {
    await anonymous.dispose();
  }

  // 刪附件:列與物件都消失
  expect(await storedObjects()).toContain(path);
  expect((await request.delete(`/api/attachments/${upload!.id}`, { headers: h })).status()).toBe(200);
  expect(await storedObjects()).not.toContain(path);
  expect(await (await request.get(`/api/articles/${articleId}/attachments`, { headers: h })).json()).toEqual({ folders: [], attachments: [] });
  expect((await request.delete(`/api/attachments/${upload!.id}`, { headers: h })).status()).toBe(404);
  expect((await request.delete(`/api/articles/${articleId}`, { headers: h })).status()).toBe(200);
});

test("驗證:內容與副檔名不符 / 危險類型 / 超大 / 沒有的副檔名都被擋;被拒絕的上傳不留物件也不留列", async ({ request }) => {
  const h = await ownerHeaders(request);
  const articleId = await makeDraft(request, h, "e2e 附件驗證");

  // png 其實是 HTML:confirm 時被魔術數字擋下 → 422,物件與列都清掉
  const { upload } = await requestUpload(request, h, articleId, "fake.png", HTML.byteLength);
  const path = objectPath(upload!.uploadUrl);
  expect((await putToStorage(upload!, HTML)).status).toBe(200);
  expect(await storedObjects()).toContain(path);
  const rejected = await request.post(`/api/attachments/${upload!.id}/confirm`, { headers: h });
  expect(rejected.status()).toBe(422);
  expect(await rejected.json()).toMatchObject({ code: "upload_rejected", reason: "bad_content" });
  expect(await storedObjects()).not.toContain(path);
  expect(await (await request.get(`/api/articles/${articleId}/attachments`, { headers: h })).json()).toEqual({ folders: [], attachments: [] });

  // 簽發前的檢查
  for (const [fileName, size, status, code] of [
    ["evil.svg", 10, 400, "forbidden_type"], ["evil.HTML", 10, 400, "forbidden_type"], ["evil.js", 10, 400, "forbidden_type"],
    ["tool.exe", 10, 400, "unsupported_type"], ["Makefile", 10, 400, "unsupported_type"], ["a.png", 0, 400, "invalid_size"], ["big.zip", 21 * 1024 * 1024, 413, "file_too_large"],
  ] as const) {
    const { res } = await requestUpload(request, h, articleId, fileName, size);
    expect(res.status(), fileName).toBe(status);
    expect(await res.json()).toMatchObject({ code });
  }
  expect(await (await request.get(`/api/articles/${articleId}/attachments`, { headers: h })).json()).toEqual({ folders: [], attachments: [] });
  expect((await request.delete(`/api/articles/${articleId}`, { headers: h })).status()).toBe(200);
});

test("外部連結:新增 / 清單 / 刪除;javascript: 與內嵌帳密被拒;文章不存在 → 404", async ({ request }) => {
  const h = await ownerHeaders(request);
  const articleId = await makeDraft(request, h, "e2e 連結測試");
  const created = await request.post("/api/attachments", { headers: h, data: { articleId, url: "https://example.com/docs", name: "官網文件" } });
  expect(created.status()).toBe(201);
  const link = (await created.json()) as { id: string };
  expect(link).toMatchObject({ type: "url", fileName: "官網文件", url: "https://example.com/docs", status: "ready", fileSize: null });
  expect((await request.get(`/api/attachments/${link.id}/content`, { headers: h })).status()).toBe(404); // 連結沒有檔案可下載

  for (const url of ["javascript:alert(1)", "https://user:pw@example.com/", "ftp://example.com/x", "//evil.example/x"]) {
    const bad = await request.post("/api/attachments", { headers: h, data: { articleId, url } });
    expect(bad.status(), url).toBe(400);
    expect(await bad.json()).toMatchObject({ code: "invalid_url" });
  }
  expect((await request.post("/api/attachments", { headers: h, data: { articleId: "d9999999-9999-4999-8999-999999999999", url: "https://example.com/" } })).status()).toBe(404);
  expect((await request.delete(`/api/attachments/${link.id}`, { headers: h })).status()).toBe(200);
  expect((await request.delete(`/api/articles/${articleId}`, { headers: h })).status()).toBe(200);
});

test("刪文章 / 批次刪文章:Storage 裡的附件物件一起清掉", async ({ request }) => {
  const h = await ownerHeaders(request);
  const upload1 = async (articleId: string, name: string) => {
    const { upload } = await requestUpload(request, h, articleId, name, PNG.byteLength);
    await putToStorage(upload!, PNG);
    expect((await request.post(`/api/attachments/${upload!.id}/confirm`, { headers: h })).status()).toBe(200);
    return objectPath(upload!.uploadUrl);
  };
  const a = await makeDraft(request, h, "e2e 清理 A");
  const b = await makeDraft(request, h, "e2e 清理 B");
  const c = await makeDraft(request, h, "e2e 清理 C");
  const pathA = await upload1(a, "a.png");
  const pathB = await upload1(b, "b.png");
  const pathC = await upload1(c, "c.png");
  expect(await storedObjects()).toEqual(expect.arrayContaining([pathA, pathB, pathC]));

  expect((await request.delete(`/api/articles/${a}`, { headers: h })).status()).toBe(200);
  let objects = await storedObjects();
  expect(objects).not.toContain(pathA);
  expect(objects).toEqual(expect.arrayContaining([pathB, pathC]));

  const batch = await request.post("/api/articles/batch/delete", { headers: h, data: { ids: [b, c] } });
  expect(await batch.json()).toEqual({ count: 2 });
  objects = await storedObjects();
  expect(objects).not.toContain(pathB);
  expect(objects).not.toContain(pathC);
});

test("已發布的文章:匿名看得到 ready 附件並能下載;pending 與刪除後看不到;結束時清掉", async ({ request, playwright }) => {
  const h = await ownerHeaders(request);
  const articleId = SEED.article.one;
  // 匿名也帶 CSRF / Origin(否則寫入會先被 CSRF 檢查擋成 403,而不是驗證出「沒登入」的 401)
  const anonymous = await playwright.request.newContext({ baseURL: E2E.workerUrl, extraHTTPHeaders: { "CF-Connecting-IP": uniqueIp(), "X-KB-CSRF": "1", Origin: E2E.workerUrl } });
  try {
    const { upload } = await requestUpload(request, h, articleId, "公開圖.png", PNG.byteLength);
    // pending:匿名看不到
    expect(await (await anonymous.get(`/api/articles/${articleId}/attachments`)).json()).toEqual({ folders: [], attachments: [] });
    await putToStorage(upload!, PNG);
    expect((await request.post(`/api/attachments/${upload!.id}/confirm`, { headers: h })).status()).toBe(200);

    // ready + 文章已發布:匿名可以列出、下載(以匿名身分讀物件)
    const list = (await (await anonymous.get(`/api/articles/${articleId}/attachments`)).json()) as { attachments: Array<{ id: string; fileName: string; status: string }> };
    expect(list.attachments).toEqual([expect.objectContaining({ id: upload!.id, fileName: "公開圖.png", status: "ready" })]);
    const download = await anonymous.get(`/api/attachments/${upload!.id}/content?inline=1`);
    expect(download.status()).toBe(200);
    expect(new Uint8Array(await download.body())).toEqual(PNG);
    expect(download.headers()["content-disposition"]).toMatch(/^inline; filename="_+\.png"; filename\*=UTF-8''/);
    expect(download.headers()["content-security-policy"]).toBe("default-src 'none'; sandbox");

    // 匿名不能寫
    expect((await anonymous.delete(`/api/attachments/${upload!.id}`)).status()).toBe(401);
    expect((await anonymous.post("/api/attachments/upload-url", { data: { articleId, fileName: "a.png", size: 1 } })).status()).toBe(401);

    // 清掉:匿名立刻看不到、下載 404
    expect((await request.delete(`/api/attachments/${upload!.id}`, { headers: h })).status()).toBe(200);
    expect(await (await anonymous.get(`/api/articles/${articleId}/attachments`)).json()).toEqual({ folders: [], attachments: [] });
    expect((await anonymous.get(`/api/attachments/${upload!.id}/content`)).status()).toBe(404);
  } finally {
    await anonymous.dispose();
  }
  expect((await request.get(`/api/articles/${articleId}`, { headers: h })).status()).toBe(200); // 種子文章沒被動到
});

test("缺 CSRF 標頭的寫入被擋(403)", async ({ request }) => {
  const h = await ownerHeaders(request);
  const { "X-KB-CSRF": _csrf, ...noCsrf } = h;
  expect((await request.post("/api/attachments/upload-url", { headers: noCsrf, data: { articleId: SEED.article.one, fileName: "a.png", size: 1 } })).status()).toBe(403);
  expect((await request.post("/api/attachments", { headers: noCsrf, data: { articleId: SEED.article.one, url: "https://example.com/" } })).status()).toBe(403);
});
