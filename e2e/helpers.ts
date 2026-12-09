// e2e(API 層級)共用的小工具。
import { expect, type APIRequestContext, type APIResponse } from "@playwright/test";
import { E2E } from "./constants.ts";

export const uniqueIp = () => `2001:db8:${Math.floor(Math.random() * 0xffff).toString(16)}:${Math.floor(Math.random() * 0xffff).toString(16)}::1`;
export const cookieHeader = (res: APIResponse) => res.headersArray().filter((h) => h.name.toLowerCase() === "set-cookie" && !/Max-Age=0/i.test(h.value)).map((h) => h.value.split(";")[0]).join("; ");

export async function ownerLogin(request: APIRequestContext) {
  const ip = uniqueIp();
  const login = await request.post("/api/auth/login", { headers: { "X-KB-CSRF": "1", Origin: E2E.workerUrl, "CF-Connecting-IP": ip }, data: { email: E2E.ownerEmail, password: E2E.ownerPassword } });
  expect(login.status()).toBe(200);
  return { headers: { "X-KB-CSRF": "1", Origin: E2E.workerUrl, "CF-Connecting-IP": ip, Cookie: cookieHeader(login) }, cookies: cookieHeader(login) };
}

export const objectPathOf = (uploadUrl: string) => new URL(uploadUrl).pathname.replace("/storage/v1/object/upload/sign/attachments/", "");
export const storedObjects = async () => (await (await fetch(`${E2E.supabaseUrl}/__test/objects`, { headers: { apikey: E2E.publishableKey } })).json()) as string[];

/** 模擬瀏覽器:拿到簽名 URL 後直接 PUT 到 Storage(FormData,與 storage-js 相同的格式),不經過 Worker */
export async function putToStorage(upload: { uploadUrl: string; apikey: string }, bytes: Uint8Array) {
  const form = new FormData();
  form.append("cacheControl", "3600");
  form.append("", new Blob([bytes as BlobPart]));
  return fetch(upload.uploadUrl, { method: "PUT", headers: { apikey: upload.apikey, "x-upsert": "false" }, body: form });
}

export async function seedOrphan(path: string, ageMinutes: number) {
  const res = await fetch(`${E2E.supabaseUrl}/__test/orphans`, { method: "POST", headers: { "content-type": "application/json", apikey: E2E.publishableKey }, body: JSON.stringify({ path, ageMinutes }) });
  expect(res.status).toBe(204);
}

export interface UploadedAttachment {
  id: string;
  path: string;
}
/** 建立附件:簽發 → 直傳 → 確認(對 draft 文章) */
export async function uploadAttachment(request: APIRequestContext, headers: Record<string, string>, articleId: string, fileName: string, bytes: Uint8Array): Promise<UploadedAttachment> {
  const issued = await request.post("/api/attachments/upload-url", { headers, data: { articleId, fileName, size: bytes.byteLength } });
  expect(issued.status()).toBe(201);
  const upload = (await issued.json()) as { id: string; uploadUrl: string; apikey: string };
  expect((await putToStorage(upload, bytes)).status).toBe(200);
  expect((await request.post(`/api/attachments/${upload.id}/confirm`, { headers })).status()).toBe(200);
  return { id: upload.id, path: objectPathOf(upload.uploadUrl) };
}

/** 測試專用:把文章直接設成已發布(經 API 發布在 e2e 一律 502:Worker 沒有 AI binding) */
export async function forcePublish(articleId: string) {
  const res = await fetch(`${E2E.supabaseUrl}/__test/publish`, { method: "POST", headers: { "content-type": "application/json", apikey: E2E.publishableKey }, body: JSON.stringify({ id: articleId }) });
  expect(res.status).toBe(204);
}
