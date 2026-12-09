// 孤立檔案清理 Edge Function `kb-maintenance`。整個系統唯一持有 sb_secret_ 的程式:密鑰只從環境變數讀,程式碼與倉庫都不含。
// 只用 Web 標準 API 與 node:*(Deno 與 Node 都能跑);所有外部依賴(fetch、時鐘、環境)都由 deps 注入,所以可以完整測試。
import { createVerifier } from "./jwt.ts";

export interface Deps {
  env: {
    supabaseUrl: string;
    ownerUserId: string;
    /** sb_secret_ 金鑰:只存在於 Supabase 的函式密鑰設定 */
    secretKey: string;
    /** 物件建立後超過這麼多分鐘、而且沒有對應資料列,才算孤立 */
    graceMinutes: number;
    /** 每次執行最多掃描多少個物件(預設 500;單一資料夾超過時仍會處理它,保證有進展) */
    maxObjectsPerRun?: number;
  };
  fetch: typeof fetch;
  now: () => number;
  /** 稽核日誌:一次執行一筆,只含數量與路徑雜湊 */
  log: (entry: Record<string, unknown>) => void;
}

const BUCKET = "attachments";
const LIST_PAGE = 100;
const DB_BATCH = 50;
const DELETE_BATCH = 100;
const DEFAULT_MAX_OBJECTS = 500;
const MAX_HASHES_LOGGED = 50;
const MAX_BODY_BYTES = 1024;
// 與資料表 attachments.storage_path 的檢查約束相同:「文章 id / 物件 id(.副檔名)」。其他形狀的物件只計數、絕不刪除。
const OBJECT_PATH = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\.[a-z0-9]{1,10})?$/;

class UpstreamError extends Error {}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function respond(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra } });
}
const error = (status: number, code: string, message: string, extra: Record<string, string> = {}) => respond(status, { code, message }, extra);

// Supabase 網址:一律 https;只有本機開發 / e2e 的假 Supabase 允許 http,而且主機必須「正好」是 loopback
// (不是「看起來像」:127.0.0.1.evil.example 不行)。不得帶路徑、查詢、憑證——函式會自己接上 /auth/v1、/rest/v1、/storage/v1。
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
function supabaseUrlValid(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") return false;
  return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
}

function configValid(env: Deps["env"]): boolean {
  return supabaseUrlValid(env.supabaseUrl) && UUID.test(env.ownerUserId) && env.secretKey.length > 0 && Number.isSafeInteger(env.graceMinutes) && env.graceMinutes > 0;
}

export async function handleRequest(request: Request, deps: Deps): Promise<Response> {
  if (request.method !== "POST") return error(405, "method_not_allowed", "只接受 POST", { allow: "POST" });
  if (!configValid(deps.env)) return error(500, "server_misconfigured", "服務設定不完整");

  const match = /^Bearer ([^\s]+)$/.exec(request.headers.get("authorization") ?? "");
  if (!match) return error(401, "unauthorized", "需要登入");
  const verified = await createVerifier({ supabaseUrl: deps.env.supabaseUrl, fetch: deps.fetch, now: deps.now }).verify(match[1]!);
  if (!verified.ok) return verified.reason === "jwks_unavailable" ? error(503, "jwks_unavailable", "驗證服務暫時無法使用") : error(401, "unauthorized", "需要登入");
  if (verified.claims.sub !== deps.env.ownerUserId) return error(403, "forbidden", "沒有權限");

  const input = await parseInput(request);
  if (!input) return error(400, "bad_request", "請求內容不正確");

  try {
    const result = await sweep(deps, input);
    return respond(200, result);
  } catch (caught) {
    // 上游的錯誤文字可能含內部細節:只記類別,回給呼叫者的是固定訊息
    deps.log({ event: "sweep_error", reason: caught instanceof UpstreamError ? caught.message : "unexpected" });
    return error(502, "upstream_error", "後端服務暫時無法使用");
  }
}

interface Input {
  confirm: boolean;
  cursor: number;
}

// 只認白名單欄位 { confirm?: boolean, cursor?: "數字字串" }:bucket、寬限期、批量都不是呼叫端能指定的
async function parseInput(request: Request): Promise<Input | null> {
  let text: string;
  try {
    text = await request.text();
  } catch {
    return null;
  }
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((k) => k !== "confirm" && k !== "cursor")) return null;
  if ("confirm" in record && typeof record.confirm !== "boolean") return null;
  let cursor = 0;
  if ("cursor" in record && record.cursor !== null) {
    if (typeof record.cursor !== "string" || !/^\d{1,6}$/.test(record.cursor)) return null;
    cursor = Number(record.cursor);
  }
  return { confirm: record.confirm === true, cursor };
}

interface StorageEntry {
  name: string;
  id: string | null;
  created_at: string | null;
}

function headers(deps: Deps, extra: Record<string, string> = {}): Record<string, string> {
  // sb_secret_ 不是 JWT:只放 apikey,不放 Authorization
  return { apikey: deps.env.secretKey, accept: "application/json", ...extra };
}

async function listPrefix(deps: Deps, prefix: string, offset: number): Promise<StorageEntry[]> {
  let response: Response;
  try {
    response = await deps.fetch(`${deps.env.supabaseUrl.replace(/\/+$/, "")}/storage/v1/object/list/${BUCKET}`, {
      method: "POST",
      headers: headers(deps, { "content-type": "application/json" }),
      body: JSON.stringify({ prefix, limit: LIST_PAGE, offset, sortBy: { column: "name", order: "asc" } }),
    });
  } catch {
    throw new UpstreamError("storage_unreachable");
  }
  if (!response.ok) throw new UpstreamError("storage_list_failed");
  const data: unknown = await response.json().catch(() => null);
  if (!Array.isArray(data)) throw new UpstreamError("storage_bad_shape");
  const entries: StorageEntry[] = [];
  for (const item of data) {
    if (typeof item !== "object" || item === null || typeof (item as StorageEntry).name !== "string") throw new UpstreamError("storage_bad_shape");
    const e = item as StorageEntry;
    entries.push({ name: e.name, id: typeof e.id === "string" ? e.id : null, created_at: typeof e.created_at === "string" ? e.created_at : null });
  }
  return entries;
}

async function listAll(deps: Deps, prefix: string): Promise<StorageEntry[]> {
  const all: StorageEntry[] = [];
  for (let offset = 0; ; offset += LIST_PAGE) {
    const page = await listPrefix(deps, prefix, offset);
    all.push(...page);
    if (page.length < LIST_PAGE) return all;
  }
}

/** 哪些路徑在資料表 attachments 有對應的列(以 sb_secret_ 查,繞過 RLS) */
async function knownPaths(deps: Deps, paths: string[]): Promise<Set<string>> {
  const known = new Set<string>();
  for (let i = 0; i < paths.length; i += DB_BATCH) {
    const batch = paths.slice(i, i + DB_BATCH);
    const url = new URL(`${deps.env.supabaseUrl.replace(/\/+$/, "")}/rest/v1/attachments`);
    url.searchParams.set("select", "storage_path");
    url.searchParams.set("storage_path", `in.(${batch.map((p) => `"${p}"`).join(",")})`);
    let response: Response;
    try {
      response = await deps.fetch(url, { headers: headers(deps) });
    } catch {
      throw new UpstreamError("db_unreachable");
    }
    if (!response.ok) throw new UpstreamError("db_query_failed");
    const rows: unknown = await response.json().catch(() => null);
    if (!Array.isArray(rows)) throw new UpstreamError("db_bad_shape");
    for (const row of rows) {
      if (typeof row !== "object" || row === null || typeof (row as { storage_path?: unknown }).storage_path !== "string") throw new UpstreamError("db_bad_shape");
      known.add((row as { storage_path: string }).storage_path);
    }
  }
  return known;
}

/** 回傳 Storage 實際回報已移除的數量 */
async function removeObjects(deps: Deps, paths: string[]): Promise<number> {
  let response: Response;
  try {
    response = await deps.fetch(`${deps.env.supabaseUrl.replace(/\/+$/, "")}/storage/v1/object/${BUCKET}`, {
      method: "DELETE",
      headers: headers(deps, { "content-type": "application/json" }),
      body: JSON.stringify({ prefixes: paths }),
    });
  } catch {
    throw new UpstreamError("storage_unreachable");
  }
  if (!response.ok) throw new UpstreamError("storage_delete_failed");
  const removed: unknown = await response.json().catch(() => null);
  if (!Array.isArray(removed)) throw new UpstreamError("storage_bad_shape");
  return removed.length;
}

async function shortHash(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(digest.slice(0, 6), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function sweep(deps: Deps, input: Input) {
  const maxObjects = deps.env.maxObjectsPerRun ?? DEFAULT_MAX_OBJECTS;
  const graceMs = deps.env.graceMinutes * 60_000;
  const totals = { scanned: 0, orphans: 0, deleted: 0, inGrace: 0, unexpected: 0 };
  const orphanPaths: string[] = [];
  let next: string | null = null;

  scan: for (let offset = input.cursor; ; offset += LIST_PAGE) {
    const roots = await listPrefix(deps, "", offset);
    for (const [index, entry] of roots.entries()) {
      const position = offset + index; // 根目錄列舉中的位置(要續跑時,從這裡開始)
      // 根目錄只應該有「文章 id」資料夾(id 為 null);散檔或不是 UUID 的資料夾只計數
      if (entry.id !== null || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(entry.name)) {
        totals.scanned += 1;
        totals.unexpected += 1;
        continue;
      }
      const files = (await listAll(deps, entry.name)).filter((f) => f.id !== null);
      // 再加這個資料夾會超過上限:在資料夾邊界停下(至少處理過一個資料夾才停,保證有進展)
      if (totals.scanned > 0 && totals.scanned + files.length > maxObjects) {
        next = String(position);
        break scan;
      }
      const candidates: Array<{ path: string; createdAt: string | null }> = [];
      for (const f of files) {
        totals.scanned += 1;
        const full = `${entry.name}/${f.name}`;
        if (OBJECT_PATH.test(full)) candidates.push({ path: full, createdAt: f.created_at });
        else totals.unexpected += 1;
      }
      const known = await knownPaths(deps, candidates.map((c) => c.path));
      for (const c of candidates) {
        if (known.has(c.path)) continue;
        const created = c.createdAt === null ? Number.NaN : Date.parse(c.createdAt);
        // 沒有建立時間(或格式不對):不確定就當作還在寬限內
        if (Number.isNaN(created) || deps.now() - created <= graceMs) totals.inGrace += 1;
        else {
          totals.orphans += 1;
          orphanPaths.push(c.path);
        }
      }
    }
    if (roots.length < LIST_PAGE) break;
  }

  // 只有明確確認才刪;刪除的對象只有這一輪掃到、並通過「無資料列 + 超過寬限 + 形狀正確」的物件
  if (input.confirm) {
    for (let i = 0; i < orphanPaths.length; i += DELETE_BATCH) totals.deleted += await removeObjects(deps, orphanPaths.slice(i, i + DELETE_BATCH));
  }

  const hashes: string[] = [];
  for (const p of orphanPaths.slice(0, MAX_HASHES_LOGGED)) hashes.push(await shortHash(p));
  deps.log({ event: "sweep", dryRun: !input.confirm, ...totals, orphanHashes: hashes });
  return { dryRun: !input.confirm, ...totals, next };
}
