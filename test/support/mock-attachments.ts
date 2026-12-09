// 假 Supabase 的附件部分與資料夾:`attachments` 資料表(約束與 RLS 對齊遷移 0009)與 Storage(簽發 / 簽名上傳 / 讀取含 Range / 批次刪除)。
// 規則是依 0009 與 storage-js 的傳輸格式手寫的,不是真實 Storage;真實行為屬擁有者待辦。
type Row = {
  id: string;
  article_id: string;
  type: string;
  file_name: string;
  file_size: number | null;
  url: string | null;
  status: "pending" | "ready";
  storage_path: string | null;
  created_at: string;
  folder_id: string | null;
};
type FolderRow = { id: string; article_id: string; name: string; created_at: string };

const TYPES = new Set(["code", "photo", "zip", "md_file", "office_doc", "pdf", "odf_doc", "url"]);
const UUID_PART = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const PATH_RE = new RegExp(`^${UUID_PART}/${UUID_PART}(\\.[a-z0-9]{1,10})?$`);
const MAX_BYTES = 20 * 1024 * 1024;
const MAX_PER_ARTICLE = 50;
const MAX_FOLDERS_PER_ARTICLE = 20;
const CONTROL = /[\u0001-\u001f\u007f-\u009f\u2028\u2029]/;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const dbError = (message: string) => json({ code: "22023", message }, 400);
const CORS: Record<string, string> = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS", "access-control-expose-headers": "content-range,content-length" };

export interface MockAttachmentsDeps {
  /** 文章目前的狀態;不存在回 null */
  articleStatus: (articleId: string) => "draft" | "published" | null;
  /** 文章標題(容量排行用);不存在回 null */
  articleTitle?: (articleId: string) => string | null;
  now: () => number;
}

export function createMockAttachments(deps: MockAttachmentsDeps) {
  const rows: Row[] = [];
  const folders: FolderRow[] = [];
  const objects = new Map<string, { bytes: Uint8Array; contentType: string; createdAt: string }>();
  const tokens = new Map<string, string>();

  const visibleTo = (owner: boolean) => rows.filter((r) => owner || (r.status === "ready" && deps.articleStatus(r.article_id) === "published"));

  const foldersVisibleTo = (owner: boolean) => folders.filter((f) => owner || deps.articleStatus(f.article_id) === "published");

  // PostgREST 篩選:eq. / in.() / not.is.null
  function matches(row: Row, params: URLSearchParams): boolean {
    for (const column of ["id", "article_id", "storage_path", "status"] as const) {
      const value = params.get(column);
      if (value === null) continue;
      const cell = row[column];
      if (value.startsWith("eq.")) {
        if (cell !== value.slice(3)) return false;
      } else if (value.startsWith("in.(")) {
        // PostgREST 的 in.() 值可以用雙引號包起來(Edge Function 就是這樣送的)
        if (!value.slice(4, -1).split(",").map((v) => v.replace(/^"(.*)"$/, "$1")).includes(String(cell))) return false;
      } else if (value === "not.is.null") {
        if (cell === null) return false;
      }
    }
    // type=neq.url、id=gt.<uuid>(匯出附件的篩選與游標)
    const type = params.get("type");
    if (type?.startsWith("neq.") && row.type === type.slice(4)) return false;
    const after = params.get("id");
    if (after?.startsWith("gt.") && !(row.id > after.slice(3))) return false;
    return true;
  }
  const project = (row: Row, select: string | null) => {
    if (!select) return row;
    const out: Record<string, unknown> = {};
    for (const column of select.split(",")) {
      if (column in row) out[column] = row[column as keyof Row];
      else if (column === "articles(status)") out.articles = { status: deps.articleStatus(row.article_id) }; // PostgREST 的多對一嵌入(批次刪除用)
    }
    return out;
  };

  /** 遷移 0009 的資料表約束(子集:足以驗證 Worker 的行為) */
  function validate(row: Row): string | null {
    if (!TYPES.has(row.type)) return "attachments_type_check";
    if (row.status !== "pending" && row.status !== "ready") return "attachments_status_check";
    if (row.file_name.trim() === "" || row.file_name.length > 255 || CONTROL.test(row.file_name)) return "attachments_file_name_check";
    if (row.type === "url") {
      const ok = row.url !== null && row.storage_path === null && row.file_size === null && row.status === "ready";
      if (!ok) return "attachments_shape_check";
      if (row.url!.length > 2048 || !/^https?:\/\/[^/\\?#]/i.test(row.url!) || /^https?:\/\/[^/?#]*@/i.test(row.url!) || /[\u0000-\u0020\u007f-\u009f\u2028\u2029]/.test(row.url!)) return "attachments_url_check";
      return null;
    }
    if (row.url !== null || row.storage_path === null || row.file_size === null) return "attachments_shape_check";
    if (!Number.isInteger(row.file_size) || row.file_size < 0 || row.file_size > MAX_BYTES) return "attachments_file_size_check";
    if (!PATH_RE.test(row.storage_path) || !row.storage_path.startsWith(`${row.article_id}/`)) return "attachments_path_check";
    return null;
  }

  /** 遷移 0010:folder_id 必須存在(外鍵)且與附件同一篇文章(觸發器) */
  function checkFolder(folderId: string | null, articleId: string): Response | null {
    if (folderId === null) return null;
    const folder = folders.find((f) => f.id === folderId);
    if (!folder) return json({ code: "23503", message: "violates foreign key constraint" }, 409);
    if (folder.article_id !== articleId) return dbError("attachments: folder must belong to the same article");
    return null;
  }

  const folderNameOk = (name: string) => name.trim() !== "" && name.trim().length <= 100 && !CONTROL.test(name);
  const sameFolderName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

  /** `attachment_folders` 資料表(約束與 RLS 對齊遷移 0010):名稱規則、同篇不分大小寫唯一、每篇最多 20、刪除時附件解除分組 */
  async function restFolders(request: Request, url: URL, owner: boolean): Promise<Response> {
    const params = url.searchParams;
    const eq = (column: string) => (params.get(column)?.startsWith("eq.") ? params.get(column)!.slice(3) : null);
    const project = (row: FolderRow) => {
      const select = params.get("select");
      if (!select) return row;
      const out: Record<string, unknown> = {};
      for (const column of select.split(",")) if (column in row) out[column] = row[column as keyof FolderRow];
      return out;
    };
    if (request.method === "GET") {
      let found = foldersVisibleTo(owner).filter((f) => (eq("id") === null || f.id === eq("id")) && (eq("article_id") === null || f.article_id === eq("article_id")));
      if (params.get("order") === "name.asc") found = [...found].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      const limit = Number(params.get("limit") ?? "1000");
      return json(found.slice(0, Number.isInteger(limit) ? limit : 1000).map(project));
    }
    if (request.method === "POST") {
      if (!owner) return json({ code: "42501", message: "new row violates row-level security policy" }, 403);
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const row: FolderRow = { id: crypto.randomUUID(), article_id: String(body.article_id ?? ""), name: typeof body.name === "string" ? body.name : "", created_at: new Date(deps.now()).toISOString() };
      if (deps.articleStatus(row.article_id) === null) return json({ code: "23503", message: "fk violation" }, 409);
      if (!folderNameOk(row.name)) return json({ code: "23514", message: 'violates check constraint "attachment_folders_name_check"' }, 400);
      if (folders.some((f) => f.article_id === row.article_id && sameFolderName(f.name, row.name))) return json({ code: "23505", message: "duplicate key value violates unique constraint" }, 409);
      if (folders.filter((f) => f.article_id === row.article_id).length >= MAX_FOLDERS_PER_ARTICLE) return dbError("attachment_folders: too many for article (max 20)");
      folders.push(row);
      return json([row], 201);
    }
    if (!owner) return json([]); // RLS:非擁有者 update / delete 沒有符合的列
    const targets = folders.filter((f) => (eq("id") === null || f.id === eq("id")) && (eq("article_id") === null || f.article_id === eq("article_id")));
    if (request.method === "PATCH") {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      for (const row of targets) {
        if ("article_id" in body && body.article_id !== row.article_id) return dbError("attachment_folders: immutable column");
        if (typeof body.name === "string") {
          if (!folderNameOk(body.name)) return json({ code: "23514", message: 'violates check constraint "attachment_folders_name_check"' }, 400);
          if (folders.some((f) => f.id !== row.id && f.article_id === row.article_id && sameFolderName(f.name, body.name as string))) return json({ code: "23505", message: "duplicate key value violates unique constraint" }, 409);
          row.name = body.name;
        }
      }
      return json(targets);
    }
    if (request.method === "DELETE") {
      for (const row of targets) {
        folders.splice(folders.indexOf(row), 1);
        for (const attachment of rows) if (attachment.folder_id === row.id) attachment.folder_id = null; // on delete set null
      }
      return json(targets);
    }
    return json({ message: "not found" }, 404);
  }

  async function rest(request: Request, url: URL, owner: boolean): Promise<Response> {
    const params = url.searchParams;
    if (request.method === "GET") {
      let found = visibleTo(owner).filter((r) => matches(r, params));
      if (params.get("order") === "created_at.asc") found = [...found].sort((a, b) => a.created_at.localeCompare(b.created_at));
      if (params.get("order") === "id.asc") found = [...found].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const limit = Number(params.get("limit") ?? "1000");
      return json(found.slice(0, Number.isInteger(limit) ? limit : 1000).map((r) => project(r, params.get("select"))));
    }
    if (request.method === "POST") {
      if (!owner) return json({ code: "42501", message: "new row violates row-level security policy" }, 403);
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const row: Row = {
        id: crypto.randomUUID(),
        article_id: String(body.article_id ?? ""),
        type: String(body.type ?? ""),
        file_name: typeof body.file_name === "string" ? body.file_name : "",
        file_size: typeof body.file_size === "number" ? body.file_size : null,
        url: typeof body.url === "string" ? body.url : null,
        status: (body.status ?? "ready") as Row["status"],
        storage_path: typeof body.storage_path === "string" ? body.storage_path : null,
        created_at: new Date(deps.now()).toISOString(),
        folder_id: typeof body.folder_id === "string" ? body.folder_id : null,
      };
      if (deps.articleStatus(row.article_id) === null) return json({ code: "23503", message: "fk violation" }, 409);
      const problem = validate(row);
      if (problem) return json({ code: "23514", message: `violates check constraint "${problem}"` }, 400);
      const folderProblem = checkFolder(row.folder_id, row.article_id);
      if (folderProblem) return folderProblem;
      if (row.storage_path !== null && rows.some((r) => r.storage_path === row.storage_path)) return json({ code: "23505", message: "duplicate key" }, 409);
      if (rows.filter((r) => r.article_id === row.article_id).length >= MAX_PER_ARTICLE) return dbError("attachments: too many for article (max 50)");
      rows.push(row);
      return json([row], 201);
    }
    if (!owner) return json([]); // RLS:非擁有者 update / delete 沒有符合的列
    const targets = rows.filter((r) => matches(r, params));
    if (request.method === "PATCH") {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      for (const row of targets) {
        for (const column of ["article_id", "type", "storage_path", "url", "created_at"] as const) if (column in body && body[column] !== row[column]) return dbError("attachments: immutable column");
        if (row.status === "ready" && body.status === "pending") return dbError("attachments: status cannot go back to pending");
        const folderChange = "folder_id" in body ? (body.folder_id === null || typeof body.folder_id === "string" ? { folder_id: body.folder_id as string | null } : null) : {};
        if (folderChange === null) return json({ code: "22P02", message: "invalid input syntax for type uuid" }, 400);
        if ("folder_id" in body) {
          const folderProblem = checkFolder(folderChange.folder_id ?? null, row.article_id);
          if (folderProblem) return folderProblem;
        }
        const next = { ...row, ...folderChange, ...(typeof body.file_name === "string" ? { file_name: body.file_name } : {}), ...(typeof body.file_size === "number" ? { file_size: body.file_size } : {}), ...(body.status === "ready" || body.status === "pending" ? { status: body.status } : {}) } as Row;
        const problem = validate(next);
        if (problem) return json({ code: "23514", message: `violates check constraint "${problem}"` }, 400);
        Object.assign(row, next);
      }
      return json(targets);
    }
    if (request.method === "DELETE") {
      for (const row of targets) rows.splice(rows.indexOf(row), 1);
      return json(targets);
    }
    return json({ message: "not found" }, 404);
  }

  /** 文章被刪 → on delete cascade 刪目錄列(Storage 物件不會跟著消失,與真實行為一致) */
  function dropForArticles(articleIds: readonly string[]): void {
    for (let i = rows.length - 1; i >= 0; i--) if (articleIds.includes(rows[i]!.article_id)) rows.splice(i, 1);
    for (let i = folders.length - 1; i >= 0; i--) if (articleIds.includes(folders[i]!.article_id)) folders.splice(i, 1);
  }

  const canRead = (path: string, owner: boolean) => owner || rows.some((r) => r.storage_path === path && r.status === "ready" && deps.articleStatus(r.article_id) === "published");

  async function storage(request: Request, url: URL, owner: boolean): Promise<Response> {
    const withCors = (response: Response) => {
      for (const [name, value] of Object.entries(CORS)) response.headers.set(name, value);
      return response;
    };
    const rest = url.pathname.slice("/storage/v1".length);
    const sign = /^\/object\/upload\/sign\/attachments\/(.+)$/.exec(rest);
    const read = /^\/object\/authenticated\/attachments\/(.+)$/.exec(rest);

    if (request.method === "POST" && sign) {
      const path = decodeURIComponent(sign[1]!);
      if (!owner) return withCors(json({ statusCode: "403", error: "Unauthorized", message: "new row violates row-level security policy" }, 403));
      if (!PATH_RE.test(path)) return withCors(json({ statusCode: "400", error: "InvalidKey", message: "Invalid key" }, 400));
      if (objects.has(path)) return withCors(json({ statusCode: "409", error: "Duplicate", message: "The resource already exists" }, 409));
      const token = crypto.randomUUID().replaceAll("-", "");
      tokens.set(token, path);
      return withCors(json({ url: `/object/upload/sign/attachments/${path}?token=${token}` }));
    }

    if (request.method === "PUT" && sign) {
      // 用 token 上傳:不需要 RLS 權限(與真實 Storage 相同)。支援 FormData(storage-js 對 Blob 的格式)與原始 body
      const path = decodeURIComponent(sign[1]!);
      const token = url.searchParams.get("token") ?? "";
      if (tokens.get(token) !== path) return withCors(json({ statusCode: "403", error: "Unauthorized", message: "Invalid token" }, 403));
      let bytes: Uint8Array;
      let contentType = request.headers.get("content-type") ?? "application/octet-stream";
      if (contentType.startsWith("multipart/form-data")) {
        const form = await request.formData();
        const file = [...form.values()].find((v): v is File => typeof v !== "string");
        if (!file) return withCors(json({ statusCode: "400", error: "InvalidRequest", message: "no file" }, 400));
        bytes = new Uint8Array(await file.arrayBuffer());
        contentType = file.type || "application/octet-stream";
      } else {
        bytes = new Uint8Array(await request.arrayBuffer());
      }
      if (bytes.byteLength > MAX_BYTES) return withCors(json({ statusCode: "413", error: "Payload too large", message: "The object exceeded the maximum allowed size" }, 413));
      tokens.delete(token);
      objects.set(path, { bytes, contentType, createdAt: new Date(deps.now()).toISOString() });
      return withCors(json({ Key: `attachments/${path}` }));
    }

    if (request.method === "GET" && read) {
      const path = decodeURIComponent(read[1]!);
      const object = objects.get(path);
      if (!object || !canRead(path, owner)) return withCors(json({ statusCode: "404", error: "not_found", message: "Object not found" }, 404));
      const size = object.bytes.byteLength;
      const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.get("range") ?? "");
      if (!range) return withCors(new Response(object.bytes as BodyInit, { status: 200, headers: { "content-type": object.contentType, "content-length": String(size) } }));
      const start = Number(range[1]);
      if (start >= size) return withCors(new Response("", { status: 416, headers: { "content-range": `bytes */${size}` } }));
      const end = Math.min(size - 1, range[2] === "" ? size - 1 : Number(range[2]));
      const slice = object.bytes.slice(start, end + 1);
      return withCors(new Response(slice as BodyInit, { status: 206, headers: { "content-type": object.contentType, "content-length": String(slice.byteLength), "content-range": `bytes ${start}-${end}/${size}` } }));
    }

    // 列舉(Edge Function 清理孤立檔案用):只列單層、不遞迴;資料夾項目的 id 與 created_at 是 null(與真實 Storage 相同)。
    // 沒有權限(不是擁有者 / 服務角色)→ 空清單(RLS 的行為)。
    if (request.method === "POST" && rest === "/object/list/attachments") {
      const body = (await request.json().catch(() => ({}))) as { prefix?: unknown; limit?: unknown; offset?: unknown };
      if (!owner) return withCors(json([]));
      const prefix = typeof body.prefix === "string" ? body.prefix : "";
      const limit = typeof body.limit === "number" && body.limit > 0 ? body.limit : 100;
      const offset = typeof body.offset === "number" && body.offset >= 0 ? body.offset : 0;
      const names = [...objects.keys()];
      let entries: Array<{ name: string; id: string | null; created_at: string | null }>;
      if (prefix === "") {
        const folders = [...new Set(names.filter((n) => n.includes("/")).map((n) => n.split("/")[0]!))].sort();
        entries = [...folders.map((name) => ({ name, id: null, created_at: null })), ...names.filter((n) => !n.includes("/")).map((name) => ({ name, id: `object-${name}`, created_at: objects.get(name)!.createdAt }))];
      } else {
        entries = names
          .filter((n) => n.startsWith(`${prefix}/`))
          .map((n) => ({ name: n.slice(prefix.length + 1), id: `object-${n}`, created_at: objects.get(n)!.createdAt }))
          .sort((a, b) => (a.name < b.name ? -1 : 1));
      }
      return withCors(json(entries.slice(offset, offset + limit)));
    }

    if (request.method === "DELETE" && rest === "/object/attachments") {
      const body = (await request.json().catch(() => ({}))) as { prefixes?: unknown };
      const prefixes = Array.isArray(body.prefixes) ? body.prefixes.filter((p): p is string => typeof p === "string") : [];
      if (!owner) return withCors(json([]));
      const removed = prefixes.filter((p) => objects.delete(p)).map((name) => ({ name }));
      return withCors(json(removed));
    }
    return withCors(json({ statusCode: "404", error: "not_found", message: "not found" }, 404));
  }

  /** 測試專用:直接在 Storage 放一個「沒有資料列」的物件,建立時間是 ageMinutes 分鐘前(用來製造孤立檔案) */
  function addOrphan(path: string, ageMinutes: number, bytes = new Uint8Array([1, 2, 3])) {
    objects.set(path, { bytes, contentType: "application/octet-stream", createdAt: new Date(deps.now() - ageMinutes * 60_000).toISOString() });
  }

  // ---- 容量管理:鏡像遷移 0016 的兩個函式(子集:足以驗證 Worker 與前端)。資料庫大小是固定的假數字 ----
  const MB = 1024 * 1024;
  function capacitySummary() {
    const storage = { ready_bytes: 0, ready_count: 0, pending_bytes: 0, pending_count: 0, orphan_bytes: 0, orphan_count: 0 };
    for (const [name, object] of objects) {
      const row = rows.find((r) => r.storage_path === name);
      const kind = row === undefined ? "orphan" : row.status === "pending" ? "pending" : "ready";
      storage[`${kind}_bytes`] += object.bytes.length;
      storage[`${kind}_count`] += 1;
    }
    return {
      db_bytes: 25 * MB, public_bytes: 5 * MB, other_bytes: 20 * MB,
      relations: [
        { name: "article_chunks", total_bytes: 3 * MB, table_bytes: 2 * MB, index_bytes: 1 * MB },
        { name: "articles", total_bytes: 1 * MB, table_bytes: 1 * MB, index_bytes: 0 },
      ],
      storage,
    };
  }
  function capacityTop(args: Record<string, unknown>) {
    const group = args.p_group ?? "file";
    const limit = Math.min(Math.max(typeof args.p_limit === "number" ? args.p_limit : 50, 1), 50);
    const min = Math.max(typeof args.p_min_bytes === "number" ? args.p_min_bytes : 0, 0);
    const files = rows.filter((r) => r.type !== "url" && r.status === "ready" && r.storage_path !== null && r.file_size !== null);
    const key = (r: Row) => `${r.file_name.toLowerCase()}|${r.file_size}`;
    const counts = new Map<string, number>();
    for (const r of files) counts.set(key(r), (counts.get(key(r)) ?? 0) + 1);
    const kept = files.filter(
      (r) =>
        (r.file_size as number) >= min &&
        (args.p_type == null || r.type === args.p_type) &&
        (args.p_article_status == null || deps.articleStatus(r.article_id) === args.p_article_status) &&
        (args.p_article_id == null || r.article_id === args.p_article_id) &&
        deps.articleStatus(r.article_id) !== null,
    );
    if (group === "file") {
      return kept
        .sort((x, y) => (y.file_size as number) - (x.file_size as number) || (x.id < y.id ? -1 : 1))
        .slice(0, limit)
        .map((r) => ({
          attachment_id: r.id, article_id: r.article_id, article_title: deps.articleTitle?.(r.article_id) ?? "", article_status: deps.articleStatus(r.article_id),
          type: r.type, file_name: r.file_name, file_size: r.file_size, created_at: r.created_at, possible_duplicate: (counts.get(key(r)) ?? 0) > 1,
        }));
    }
    const byArticle = new Map<string, { count: number; total: number }>();
    for (const r of kept) {
      const entry = byArticle.get(r.article_id) ?? { count: 0, total: 0 };
      entry.count += 1;
      entry.total += r.file_size as number;
      byArticle.set(r.article_id, entry);
    }
    return [...byArticle.entries()]
      .sort((x, y) => y[1].total - x[1].total || (x[0] < y[0] ? -1 : 1))
      .slice(0, limit)
      .map(([id, e]) => ({ article_id: id, article_title: deps.articleTitle?.(id) ?? "", article_status: deps.articleStatus(id), file_count: e.count, total_bytes: e.total }));
  }

  return { rest, restFolders, storage, dropForArticles, addOrphan, capacitySummary, capacityTop, objectNames: () => [...objects.keys()], rowCount: () => rows.length, cors: CORS };
}
