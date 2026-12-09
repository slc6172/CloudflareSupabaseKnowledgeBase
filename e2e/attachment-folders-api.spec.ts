import { expect, test, type APIRequestContext, type APIResponse } from "@playwright/test";
import { SEED } from "../test/support/mock-data.ts";
import { E2E } from "./constants.ts";

// API 層級的端對端(真實 workerd + 假 Supabase):附件資料夾與文字預覽。
// 只動自己建立的資料;對種子的「已發布」文章做完一律清掉,不污染其他 spec 共用的假 Supabase。
// 發布在 e2e 做不到(嵌入不可用),所以「匿名看得到」改用種子裡本來就已發布的文章。
const uniqueIp = () => `2001:db8:${Math.floor(Math.random() * 0xffff).toString(16)}:${Math.floor(Math.random() * 0xffff).toString(16)}::1`;
const cookieHeader = (res: APIResponse) => res.headersArray().filter((h) => h.name.toLowerCase() === "set-cookie" && !/Max-Age=0/i.test(h.value)).map((h) => h.value.split(";")[0]).join("; ");

async function ownerHeaders(request: APIRequestContext) {
  const ip = uniqueIp();
  const login = await request.post("/api/auth/login", { headers: { "X-KB-CSRF": "1", Origin: E2E.workerUrl, "CF-Connecting-IP": ip }, data: { email: E2E.ownerEmail, password: E2E.ownerPassword } });
  expect(login.status()).toBe(200);
  return { "X-KB-CSRF": "1", Origin: E2E.workerUrl, "CF-Connecting-IP": ip, Cookie: cookieHeader(login) };
}

type Upload = { id: string; uploadUrl: string; apikey: string };
type Headers = Record<string, string>;
const PY = new TextEncoder().encode("def hello():\n    return 42\n");

/** 簽發 → 瀏覽器直傳(FormData,與 storage-js 相同)→ 確認;回傳附件 id */
async function addFile(request: APIRequestContext, h: Headers, articleId: string, fileName: string, bytes: Uint8Array): Promise<string> {
  const issued = await request.post("/api/attachments/upload-url", { headers: h, data: { articleId, fileName, size: bytes.byteLength } });
  expect(issued.status()).toBe(201);
  const upload = (await issued.json()) as Upload;
  const form = new FormData();
  form.append("cacheControl", "3600");
  form.append("", new Blob([bytes as BlobPart]));
  const put = await fetch(upload.uploadUrl, { method: "PUT", headers: { apikey: upload.apikey, "x-upsert": "false" }, body: form });
  expect(put.ok).toBe(true);
  expect((await request.post(`/api/attachments/${upload.id}/confirm`, { headers: h })).status()).toBe(200);
  return upload.id;
}

type Listing = { folders: Array<{ id: string; name: string }>; attachments: Array<{ id: string; fileName: string; status: string; folderId: string | null }> };
const listOf = async (request: APIRequestContext, articleId: string, h?: Headers) => (await (await request.get(`/api/articles/${articleId}/attachments`, { headers: h })).json()) as Listing;
const makeDraft = async (request: APIRequestContext, h: Headers, title: string) => ((await (await request.post("/api/articles", { headers: h, data: { title } })).json()) as { id: string }).id;
const newFolder = async (request: APIRequestContext, h: Headers, articleId: string, name: string) => ((await (await request.post(`/api/articles/${articleId}/folders`, { headers: h, data: { name } })).json()) as { id: string }).id;

test("資料夾完整流程(草稿文章):建立 / 重名 / 改名 / 指派 / 跨文章指派被擋 / 刪除保留附件;草稿對匿名完全不可見", async ({ request, playwright }) => {
  const h = await ownerHeaders(request);
  const a = await makeDraft(request, h, `e2e 資料夾 A ${Math.random().toString(36).slice(2, 8)}`);
  const b = await makeDraft(request, h, `e2e 資料夾 B ${Math.random().toString(36).slice(2, 8)}`);
  const anonymous = await playwright.request.newContext({ baseURL: E2E.workerUrl, extraHTTPHeaders: { "CF-Connecting-IP": uniqueIp(), "X-KB-CSRF": "1", Origin: E2E.workerUrl } });
  try {
    // 建立;名稱修空白;重名(不分大小寫、忽略空白)409;不合法與夾帶欄位 400
    const created = await request.post(`/api/articles/${a}/folders`, { headers: h, data: { name: "  Notes  " } });
    expect(created.status()).toBe(201);
    const folder = (await created.json()) as { id: string; articleId: string; name: string };
    expect(folder).toMatchObject({ articleId: a, name: "Notes" });
    const dup = await request.post(`/api/articles/${a}/folders`, { headers: h, data: { name: "notes" } });
    expect(dup.status()).toBe(409);
    expect(await dup.json()).toMatchObject({ code: "folder_exists" });
    expect((await request.post(`/api/articles/${a}/folders`, { headers: h, data: { name: "   " } })).status()).toBe(400);
    expect((await request.post(`/api/articles/${a}/folders`, { headers: h, data: { name: "x", articleId: b } })).status()).toBe(400);
    expect((await request.post(`/api/articles/${a}/folders`, { headers: h, data: { name: "a".repeat(101) } })).status()).toBe(400);
    expect((await request.post(`/api/articles/${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}/folders`, { headers: h, data: { name: "x" } })).status()).toBe(404);

    // 改名;同名 409
    const other = await newFolder(request, h, a, "參考");
    const renamed = await request.patch(`/api/folders/${folder.id}`, { headers: h, data: { name: "講義" } });
    expect(renamed.status()).toBe(200);
    expect(await renamed.json()).toMatchObject({ id: folder.id, name: "講義" });
    expect((await request.patch(`/api/folders/${other}`, { headers: h, data: { name: " 講義 " } })).status()).toBe(409);

    // 上傳一個程式碼附件並指派;只收 folderId
    const file = await addFile(request, h, a, "hello.py", PY);
    const assigned = await request.patch(`/api/attachments/${file}`, { headers: h, data: { folderId: folder.id } });
    expect(assigned.status()).toBe(200);
    expect(await assigned.json()).toEqual({ id: file, folderId: folder.id });
    expect((await request.patch(`/api/attachments/${file}`, { headers: h, data: { folderId: folder.id, fileName: "x.py" } })).status()).toBe(400);
    expect((await request.patch(`/api/attachments/${file}`, { headers: h, data: { status: "ready" } })).status()).toBe(400);

    // 別篇文章的資料夾不能指派
    const foreign = await newFolder(request, h, b, "別篇");
    const mismatch = await request.patch(`/api/attachments/${file}`, { headers: h, data: { folderId: foreign } });
    expect(mismatch.status()).toBe(400);
    expect(await mismatch.json()).toMatchObject({ code: "folder_mismatch" });

    // 擁有者的清單:全部資料夾(含空的),附件帶 folderId
    const owner = await listOf(request, a, h);
    expect(owner.folders.map((f) => f.name).sort()).toEqual(["參考", "講義"]);
    expect(owner.attachments.map((x) => [x.fileName, x.folderId])).toEqual([["hello.py", folder.id]]);

    // 草稿對匿名完全不可見:清單是空的(不洩漏文章是否存在),內容與文字預覽都是 404
    expect(await listOf(anonymous, a)).toEqual({ folders: [], attachments: [] });
    expect((await anonymous.get(`/api/attachments/${file}/content`)).status()).toBe(404);
    expect((await anonymous.get(`/api/attachments/${file}/text`)).status()).toBe(404);

    // 擁有者的文字預覽:text/plain、位元組原樣、標頭由我們決定
    const text = await request.get(`/api/attachments/${file}/text`, { headers: h });
    expect(text.status()).toBe(200);
    expect(await text.text()).toBe("def hello():\n    return 42\n");
    expect(text.headers()["content-type"]).toBe("text/plain; charset=utf-8");
    expect(text.headers()["content-security-policy"]).toBe("default-src 'none'; sandbox");
    expect(text.headers()["x-content-type-options"]).toBe("nosniff");

    // 移出;刪除資料夾:附件仍在、回到未分類
    expect(await (await request.patch(`/api/attachments/${file}`, { headers: h, data: { folderId: null } })).json()).toEqual({ id: file, folderId: null });
    await request.patch(`/api/attachments/${file}`, { headers: h, data: { folderId: folder.id } });
    const removed = await request.delete(`/api/folders/${folder.id}`, { headers: h });
    expect(removed.status()).toBe(200);
    expect(await removed.json()).toEqual({ deleted: true });
    const after = await listOf(request, a, h);
    expect(after.folders.map((f) => f.name)).toEqual(["參考"]);
    expect(after.attachments).toEqual([expect.objectContaining({ id: file, status: "ready", folderId: null })]);
    expect((await request.delete(`/api/folders/${folder.id}`, { headers: h })).status()).toBe(404);
  } finally {
    await anonymous.dispose();
    await request.delete(`/api/articles/${a}`, { headers: h });
    await request.delete(`/api/articles/${b}`, { headers: h });
  }
});

test("已發布的種子文章:匿名只看到含可見附件的資料夾(空資料夾不外露);文字預覽 1 MiB 為界;結束時清掉", async ({ request, playwright }) => {
  const h = await ownerHeaders(request);
  const articleId = SEED.article.one;
  const anonymous = await playwright.request.newContext({ baseURL: E2E.workerUrl, extraHTTPHeaders: { "CF-Connecting-IP": uniqueIp(), "X-KB-CSRF": "1", Origin: E2E.workerUrl } });
  const created: { attachments: string[]; folders: string[] } = { attachments: [], folders: [] };
  try {
    const used = await newFolder(request, h, articleId, "有檔案");
    const empty = await newFolder(request, h, articleId, "空的");
    created.folders.push(used, empty);
    const small = await addFile(request, h, articleId, "small.py", PY);
    const exactly = await addFile(request, h, articleId, "exactly.py", new Uint8Array(1024 * 1024).fill(97)); // 剛好 1 MiB:可以預覽
    const big = await addFile(request, h, articleId, "big.py", new Uint8Array(1024 * 1024 + 1).fill(97)); // 多 1 位元組:不給預覽
    created.attachments.push(small, exactly, big);
    await request.patch(`/api/attachments/${small}`, { headers: h, data: { folderId: used } });

    // 匿名:只看到「有檔案」,看不到空的;附件都在,folderId 正確
    const visitor = await listOf(anonymous, articleId);
    expect(visitor.folders).toEqual([{ id: used, name: "有檔案" }]);
    expect(Object.fromEntries(visitor.attachments.map((x) => [x.fileName, x.folderId]))).toEqual({ "small.py": used, "exactly.py": null, "big.py": null });
    // 擁有者:全部資料夾
    expect((await listOf(request, articleId, h)).folders.map((f) => f.name).sort()).toEqual(["有檔案", "空的"]);

    // 文字預覽:匿名讀得到小檔與剛好 1 MiB;多 1 位元組 → 413 且給出訊息
    const ok = await anonymous.get(`/api/attachments/${small}/text`);
    expect(ok.status()).toBe(200);
    expect(await ok.text()).toBe("def hello():\n    return 42\n");
    expect((await anonymous.get(`/api/attachments/${exactly}/text`)).status()).toBe(200);
    const tooBig = await anonymous.get(`/api/attachments/${big}/text`);
    expect(tooBig.status()).toBe(413);
    expect(await tooBig.json()).toMatchObject({ code: "too_large" });
    // 匿名不能動資料夾
    expect((await anonymous.post(`/api/articles/${articleId}/folders`, { data: { name: "x" } })).status()).toBe(401);
    expect((await anonymous.patch(`/api/folders/${used}`, { data: { name: "x" } })).status()).toBe(401);
    expect((await anonymous.delete(`/api/folders/${used}`)).status()).toBe(401);
    expect((await anonymous.patch(`/api/attachments/${small}`, { data: { folderId: null } })).status()).toBe(401);
  } finally {
    for (const id of created.attachments) await request.delete(`/api/attachments/${id}`, { headers: h });
    for (const id of created.folders) await request.delete(`/api/folders/${id}`, { headers: h });
    await anonymous.dispose();
  }
  expect(await listOf(request, articleId, h)).toEqual({ folders: [], attachments: [] });
  expect((await request.get(`/api/articles/${articleId}`, { headers: h })).status()).toBe(200); // 種子文章沒被動到
});

test("缺 CSRF 標頭的資料夾寫入被擋(403)", async ({ request }) => {
  const h = await ownerHeaders(request);
  const { "X-KB-CSRF": _omit, ...noCsrf } = h;
  const id = "00000000-0000-4000-8000-000000000001";
  expect((await request.post(`/api/articles/${SEED.article.one}/folders`, { headers: noCsrf, data: { name: "x" } })).status()).toBe(403);
  expect((await request.patch(`/api/folders/${id}`, { headers: noCsrf, data: { name: "x" } })).status()).toBe(403);
  expect((await request.delete(`/api/folders/${id}`, { headers: noCsrf })).status()).toBe(403);
  expect((await request.patch(`/api/attachments/${id}`, { headers: noCsrf, data: { folderId: null } })).status()).toBe(403);
});
