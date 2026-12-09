import { removeObjectsBestEffort } from "../attachments/cleanup.ts";
import { readJsonBody } from "../http/body.ts";
import { logDataError } from "../http/log.ts";
import { errorResponse, json } from "../http/response.ts";
import type { RequestContext, Route } from "../http/router.ts";
import { BAD_REQUEST, DATA_UNAVAILABLE, MISCONFIGURED, UUID, failure, isObj, isStr, ownerAuth, type Obj } from "./common.ts";

// 容量管理:用量頁的「容量」區塊。三條路由都只有擁有者(access-list.ts)。
// 資料庫函式 capacity_summary / capacity_top_attachments(遷移 0016)負責計算與篩選;這裡只做:參數驗證、
// 把「位元組」換成「已用 / 總量 / 百分比 / 等級」、不信任上游(任何形狀不對 → 整份 502,不顯示可疑的數字)。
// 批次刪除的順序:先讀列(含物件鍵)→ 刪目錄列 → 盡力刪物件;附件不在資料庫備份內,刪除無法復原,
// 所以屬於「已發布文章」(或狀態不明)的附件要求呼叫端明確帶 acknowledgePublished: true,伺服器端強制,不只靠畫面。
const MB = 1024 * 1024;
const MAX_BODY_BYTES = 16 * 1024;
export const WARN_PERCENT = 80;
export const DANGER_PERCENT = 95;
const MAX_LIST = 50;
const MAX_MIN_MB = 20; // 單檔上限 20 MiB(遷移 0009):大於它的最小大小沒有意義
const FILE_TYPES = new Set(["code", "photo", "zip", "md_file", "office_doc", "pdf", "odf_doc"]); // 不含 url:連結沒有大小

const UNAVAILABLE = () => errorResponse(502, "capacity_unavailable", "容量資料暫時無法取得");
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

type Level = "ok" | "warn" | "danger";
// 以 BigInt 整數比較(位元組 × 100 可能超過 2^53):達 80% → warn、達 95% → danger,沒有浮點誤差
function levelOf(used: number, quota: number): Level {
  const u = BigInt(used) * 100n;
  const q = BigInt(quota);
  if (u >= q * BigInt(DANGER_PERCENT)) return "danger";
  if (u >= q * BigInt(WARN_PERCENT)) return "warn";
  return "ok";
}
const percentOf = (used: number, quota: number) => Math.round((used * 100) / quota);
const gauge = (used: number, quotaMb: number) => {
  const quota = quotaMb * MB;
  return { usedBytes: used, quotaBytes: quota, percent: percentOf(used, quota), level: levelOf(used, quota) };
};

interface Relation { name: string; totalBytes: number; tableBytes: number; indexBytes: number }
interface Bucket { bytes: number; count: number }
interface Summary { dbBytes: number; publicBytes: number; otherBytes: number; relations: Relation[]; ready: Bucket; pending: Bucket; orphan: Bucket }

function toSummary(v: unknown): Summary | null {
  if (!isObj(v) || !isCount(v.db_bytes) || !isCount(v.public_bytes) || !isCount(v.other_bytes) || !Array.isArray(v.relations) || v.relations.length > 10 || !isObj(v.storage)) return null;
  const relations: Relation[] = [];
  for (const r of v.relations) {
    if (!isObj(r) || !isStr(r.name) || !/^[A-Za-z0-9_]{1,63}$/.test(r.name) || !isCount(r.total_bytes) || !isCount(r.table_bytes) || !isCount(r.index_bytes)) return null;
    relations.push({ name: r.name, totalBytes: r.total_bytes, tableBytes: r.table_bytes, indexBytes: r.index_bytes });
  }
  const s = v.storage;
  const bucket = (bytes: unknown, count: unknown): Bucket | null => (isCount(bytes) && isCount(count) ? { bytes, count } : null);
  const ready = bucket(s.ready_bytes, s.ready_count);
  const pending = bucket(s.pending_bytes, s.pending_count);
  const orphan = bucket(s.orphan_bytes, s.orphan_count);
  if (!ready || !pending || !orphan) return null;
  return { dbBytes: v.db_bytes, publicBytes: v.public_bytes, otherBytes: v.other_bytes, relations, ready, pending, orphan };
}

const summaryRoute: Route = {
  method: "GET",
  path: "/api/admin/capacity",
  async handler(_request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    const result = await services.data.rpc<unknown>("capacity_summary", {}, ownerAuth(ctx));
    if (!result.ok) {
      logDataError({ requestId: ctx.requestId, route: "GET /api/admin/capacity", reason: result.reason });
      return UNAVAILABLE();
    }
    const s = toSummary(result.data);
    if (!s) return UNAVAILABLE();
    const { config } = services;
    const storageUsed = s.ready.bytes + s.pending.bytes + s.orphan.bytes;
    if (!Number.isSafeInteger(storageUsed)) return UNAVAILABLE();
    return json({
      db: { ...gauge(s.dbBytes, config.dbQuotaMb), publicBytes: s.publicBytes, otherBytes: s.otherBytes, relations: s.relations },
      storage: { ...gauge(storageUsed, config.storageQuotaMb), ready: s.ready, pending: s.pending, orphan: s.orphan },
      thresholds: { warnPercent: WARN_PERCENT, dangerPercent: DANGER_PERCENT },
    });
  },
};

// ---------------- 大檔清單 ----------------
interface ListQuery { group: "file" | "article"; type: string | null; minBytes: number; status: "draft" | "published" | null; articleId: string | null }

/** 每個參數最多出現一次;空字串視為沒給;未知參數忽略(絕不傳進資料庫) */
function parseListQuery(url: URL): ListQuery | null {
  const one = (name: string): string | null | undefined => {
    const all = url.searchParams.getAll(name);
    if (all.length > 1) return undefined;
    return all[0] === undefined || all[0] === "" ? null : all[0];
  };
  const group = one("group");
  const type = one("type");
  const minMb = one("minMb");
  const status = one("status");
  const article = one("article");
  if ([group, type, minMb, status, article].includes(undefined)) return null;
  if (group !== null && group !== "file" && group !== "article") return null;
  if (type !== null && !FILE_TYPES.has(type as string)) return null;
  if (minMb !== null && !(/^\d{1,2}$/.test(minMb as string) && Number(minMb) <= MAX_MIN_MB)) return null;
  if (status !== null && status !== "draft" && status !== "published") return null;
  if (article !== null && !UUID.test(article as string)) return null;
  return {
    group: (group as "file" | "article" | null) ?? "file",
    type: type as string | null,
    minBytes: minMb === null ? 0 : Number(minMb) * MB,
    status: status as "draft" | "published" | null,
    articleId: article === null ? null : (article as string).toLowerCase(),
  };
}

const isUuid = (v: unknown): v is string => isStr(v) && UUID.test(v);
const isArticleStatus = (v: unknown): v is "draft" | "published" => v === "draft" || v === "published";

function toFileItem(v: unknown): Obj | null {
  if (!isObj(v)) return null;
  const { attachment_id, article_id, article_title, article_status, type, file_name, file_size, created_at, possible_duplicate } = v;
  if (!isUuid(attachment_id) || !isUuid(article_id) || !isStr(article_title) || !isArticleStatus(article_status)) return null;
  if (!isStr(type) || !FILE_TYPES.has(type) || !isStr(file_name) || !isCount(file_size) || !isStr(created_at) || typeof possible_duplicate !== "boolean") return null;
  return { attachmentId: attachment_id, articleId: article_id, articleTitle: article_title, articleStatus: article_status, type, fileName: file_name, fileSize: file_size, createdAt: created_at, possibleDuplicate: possible_duplicate };
}

function toArticleItem(v: unknown): Obj | null {
  if (!isObj(v)) return null;
  const { article_id, article_title, article_status, file_count, total_bytes } = v;
  if (!isUuid(article_id) || !isStr(article_title) || !isArticleStatus(article_status) || !isCount(file_count) || file_count < 1 || !isCount(total_bytes)) return null;
  return { articleId: article_id, articleTitle: article_title, articleStatus: article_status, fileCount: file_count, totalBytes: total_bytes };
}

const listRoute: Route = {
  method: "GET",
  path: "/api/admin/capacity/attachments",
  async handler(request, ctx) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    const q = parseListQuery(new URL(request.url));
    if (!q) return BAD_REQUEST();
    const result = await services.data.rpc<unknown>(
      "capacity_top_attachments",
      { p_group: q.group, p_type: q.type, p_min_bytes: q.minBytes, p_article_status: q.status, p_limit: MAX_LIST, p_article_id: q.articleId },
      ownerAuth(ctx),
    );
    if (!result.ok) {
      logDataError({ requestId: ctx.requestId, route: "GET /api/admin/capacity/attachments", reason: result.reason });
      return UNAVAILABLE();
    }
    if (!Array.isArray(result.data) || result.data.length > MAX_LIST) return UNAVAILABLE();
    const items: Obj[] = [];
    for (const raw of result.data) {
      const item = q.group === "file" ? toFileItem(raw) : toArticleItem(raw);
      if (!item) return UNAVAILABLE();
      items.push(item);
    }
    return json({ group: q.group, items });
  },
};

// ---------------- 批次刪除 ----------------
interface FoundRow { id: string; storagePath: string | null; published: boolean }

function toFoundRow(v: unknown): FoundRow | null {
  if (!isObj(v) || !isUuid(v.id)) return null;
  if (!(v.storage_path === null || (isStr(v.storage_path) && v.storage_path.length > 0))) return null;
  // 文章狀態缺漏或形狀不明 → 視為已發布(fail closed):要明確確認才能刪
  const known = isObj(v.articles) && v.articles.status === "draft";
  return { id: v.id.toLowerCase(), storagePath: v.storage_path, published: !known };
}

const batchDelete: Route = {
  method: "POST",
  path: "/api/attachments/batch/delete",
  async handler(request, ctx: RequestContext) {
    const services = ctx.services;
    if (!services) return MISCONFIGURED();
    const parsed = await readJsonBody(request, MAX_BODY_BYTES);
    if (!parsed.ok) return parsed.response;
    const value = parsed.value;
    if (!isObj(value) || Object.keys(value).some((k) => k !== "ids" && k !== "acknowledgePublished")) return BAD_REQUEST();
    if (!Array.isArray(value.ids) || !value.ids.every(isUuid)) return BAD_REQUEST();
    const ids = [...new Set((value.ids as string[]).map((x) => x.toLowerCase()))];
    if (ids.length < 1 || ids.length > MAX_LIST) return BAD_REQUEST();
    if ("acknowledgePublished" in value && typeof value.acknowledgePublished !== "boolean") return BAD_REQUEST();
    const acknowledged = value.acknowledgePublished === true;

    const route = "POST /api/attachments/batch/delete";
    const auth = ownerAuth(ctx);
    const found = await services.data.select<unknown>("attachments", { select: "id,storage_path,articles(status)", id: `in.(${ids.join(",")})`, limit: String(MAX_LIST) }, auth);
    if (!found.ok) return failure(ctx, route, found);
    if (!Array.isArray(found.data)) return DATA_UNAVAILABLE();
    const rows: FoundRow[] = [];
    const seen = new Set<string>();
    for (const raw of found.data) {
      const row = toFoundRow(raw);
      if (!row || seen.has(row.id) || !ids.includes(row.id)) return DATA_UNAVAILABLE();
      seen.add(row.id);
      rows.push(row);
    }
    if (rows.length === 0) return errorResponse(404, "attachment_not_found", "找不到這些附件");

    const publishedCount = rows.filter((r) => r.published).length;
    if (publishedCount > 0 && !acknowledged) {
      return errorResponse(409, "published_ack_required", `其中 ${publishedCount} 個附件屬於已發布的文章,刪除後訪客會看不到;確認後請帶 acknowledgePublished: true 重送`);
    }

    const removed = await services.data.remove<unknown>("attachments", { id: `in.(${rows.map((r) => r.id).join(",")})` }, auth);
    if (!removed.ok) return failure(ctx, route, removed);
    if (!Array.isArray(removed.data)) return DATA_UNAVAILABLE();
    if (removed.data.length === 0) return errorResponse(404, "attachment_not_found", "找不到這些附件");

    // 只刪「確實被刪掉的列」的物件。刪列的回應形狀不明 → 不碰任何物件(寧可留孤兒給維運對帳,也不刪到還有列指向的物件)
    const confirmed = new Set<string>();
    let shapeOk = true;
    for (const r of removed.data) {
      if (isObj(r) && isUuid(r.id)) confirmed.add(r.id.toLowerCase());
      else shapeOk = false;
    }
    if (shapeOk) {
      const paths = rows.filter((r) => confirmed.has(r.id) && r.storagePath !== null).map((r) => r.storagePath as string);
      await removeObjectsBestEffort(services, auth, paths, { requestId: ctx.requestId, route });
    }
    return json({ deleted: shapeOk ? confirmed.size : removed.data.length, notFound: ids.length - rows.length });
  },
};

export const capacityRoutes: readonly Route[] = [summaryRoute, listRoute, batchDelete];
