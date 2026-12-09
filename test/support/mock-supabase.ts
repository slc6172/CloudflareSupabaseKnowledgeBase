// 假的 Supabase Auth 伺服器(只實作本專案用到的端點):token(password / refresh_token)、logout、JWKS。
// 以標準 Request / Response 實作,所以同一份程式可以:
//   (a) 在 workerd 測試裡當注入的 fetch(Worker 的 SupabaseClient 與 JWT 驗證器真的走 HTTP 形狀),
//   (b) 由 e2e/mock-supabase-server.ts 包成本機 HTTP 伺服器給 Playwright 與 wrangler dev 使用。
// 行為對齊 GoTrue:錯誤帳密回 400 invalid_grant;refresh token 每次輪替,舊的在重用容忍窗內仍可換發;logout 需要有效的 Bearer token。
import { SignJWT, exportJWK, jwtVerify, type JWK } from "jose";
import { createMockAttachments } from "./mock-attachments.ts";
import { ARTICLES, CATEGORIES as SEED_CATEGORIES, TAGS as SEED_TAGS } from "./mock-data.ts";

export interface MockSupabaseOptions {
  baseUrl: string;
  publishableKey: string;
  ownerId: string;
  ownerEmail: string;
  ownerPassword: string;
  /** 毫秒;預設 Date.now */
  now?: () => number;
  accessTtlSeconds?: number;
  reuseWindowSeconds?: number;
  /** sb_secret_ 金鑰:以 apikey 標頭送來就等同服務角色(繞過 RLS),與真實的閘道行為相同;不是 JWT,所以不經過驗證。沒設定 = 沒有這個身分 */
  secretKey?: string;
}

export async function createMockSupabase(options: MockSupabaseOptions) {
  const now = options.now ?? Date.now;
  const accessTtl = options.accessTtlSeconds ?? 3600;
  const reuseWindow = options.reuseWindowSeconds ?? 10;
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const publicJwk: JWK = { ...(await exportJWK(pair.publicKey)), kid: "mock-kid", alg: "ES256", use: "sig" };
  const refreshTokens = new Map<string, { userId: string; usedAt?: number }>();
  const log: Array<{ method: string; path: string; grantType?: string; scope?: string }> = [];
  let counter = 0;

  const json = (body: unknown, status = 200) => Response.json(body, { status });
  const nowSeconds = () => Math.floor(now() / 1000);

  async function issue(userId: string, email: string) {
    const iat = nowSeconds();
    const accessToken = await new SignJWT({ role: "authenticated", email, session_id: "mock-session" })
      .setProtectedHeader({ alg: "ES256", kid: "mock-kid" })
      .setSubject(userId)
      .setIssuer(`${options.baseUrl}/auth/v1`)
      .setAudience("authenticated")
      .setIssuedAt(iat)
      .setExpirationTime(iat + accessTtl)
      .sign(pair.privateKey);
    const refreshToken = `mock-rt-${++counter}`;
    refreshTokens.set(refreshToken, { userId });
    return json({ access_token: accessToken, token_type: "bearer", expires_in: accessTtl, expires_at: iat + accessTtl, refresh_token: refreshToken, user: { id: userId, email } });
  }

  // ---- PostgREST 的讀取端點(只實作本專案用到的):可見性對齊真實的 RLS:匿名只見已發布,擁有者的 JWT 見全部 ----
  async function viewerIsOwner(request: Request): Promise<boolean | "invalid"> {
    if (options.secretKey !== undefined && request.headers.get("apikey") === options.secretKey) return true; // 服務角色
    const bearer = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
    if (!bearer || bearer === options.publishableKey) return false;
    try {
      const { payload } = await jwtVerify(bearer, pair.publicKey, { currentDate: new Date(now()), issuer: `${options.baseUrl}/auth/v1`, audience: "authenticated" });
      return payload.sub === options.ownerId;
    } catch {
      return "invalid";
    }
  }
  // 分類與標籤也會被管理端點修改,同樣每個伺服器用自己的副本
  const CATEGORIES: Array<{ id: string; name: string; parent_id: string | null }> = SEED_CATEGORIES.map((c) => ({ ...c }));
  const TAGS: Array<{ id: string; name: string }> = SEED_TAGS.map((t) => ({ ...t }));
  const tagObjects = (ids: string[]) => TAGS.filter((t) => ids.includes(t.id)).sort((a, b) => a.name.localeCompare(b.name)).map((t) => ({ id: t.id, name: t.name }));
  const excerptOf = (md: string) => md.replace(/[#>*`_\[\]()!~|-]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);

  // 寫入測試會新增 / 修改 / 刪除文章,所以每個伺服器用自己的副本(種子資料不被污染)
  const articles = ARTICLES.map((a) => ({ ...a, tag_ids: [...a.tag_ids] }));
  // 向量段落:只記每篇各段的 embedding_model(沒有向量本身),足以鏡像「待重建」的判斷。沒有條目 = 沒有段落。
  const chunkModels = new Map<string, string[]>();
  const needsReindex = (a: (typeof articles)[number], model: string) => {
    if (a.status !== "published") return false;
    const models = chunkModels.get(a.id);
    return !models || models.length === 0 || models.some((m) => m !== model);
  };
  const rowOf = (a: (typeof articles)[number]) => ({ id: a.id, title: a.title, content_md: a.content_md, status: a.status, category_id: a.category_id, created_at: a.created_at, updated_at: a.updated_at });

  // ---- 分類與標籤的直接寫入:RLS 擁有者政策 + 觸發器規則,對齊 0007 ----
  const dbError = (message: string) => json({ code: "22023", message }, 400);
  const forbidden = () => json({ code: "42501", message: "new row violates row-level security policy" }, 403);
  const eqId = (url: URL) => (url.searchParams.get("id") ?? "").replace(/^eq\./, "");
  /** categories_guard 的規則;回傳錯誤回應或 null */
  function guardCategory(row: { id: string; name: string; parent_id: string | null }): Response | null {
    row.name = row.name.trim();
    if (row.name === "" || row.name.length > 100) return dbError("分類名稱必須是 1–100 字");
    if (row.parent_id !== null) {
      if (row.parent_id === row.id) return dbError("分類不能是自己的子分類");
      const parent = CATEGORIES.find((c) => c.id === row.parent_id);
      if (!parent) return json({ code: "23503", message: "fk violation" }, 409);
      if (parent.parent_id !== null) return dbError("分類最多只能有 2 層");
      if (CATEGORIES.some((c) => c.parent_id === row.id)) return dbError("分類最多只能有 2 層(它底下還有子分類)");
    }
    return null;
  }
  const tagNameError = (raw: unknown, selfId: string | null): { name: string } | Response => {
    const name = typeof raw === "string" ? raw.trim() : "";
    if (name === "" || name.length > 50) return dbError("標籤名稱必須是 1–50 字");
    if (TAGS.some((t) => t.id !== selfId && t.name.toLowerCase() === name.toLowerCase())) return json({ code: "23505", message: "duplicate key" }, 409);
    return { name };
  };

  async function handleTaxonomyWrite(request: Request, url: URL, path: string, owner: boolean): Promise<Response | null> {
    if ((path !== "categories" && path !== "tags") || request.method === "GET") return null;
    const body = request.method === "DELETE" ? {} : ((await request.json().catch(() => ({}))) as Record<string, unknown>);
    const created = new Date(now()).toISOString();
    if (request.method === "POST") {
      if (!owner) return forbidden();
      if (path === "categories") {
        const row = { id: crypto.randomUUID(), name: String(body.name ?? ""), parent_id: (body.parent_id as string | null | undefined) ?? null };
        const error = guardCategory(row);
        if (error) return error;
        CATEGORIES.push(row);
        return json([{ ...row, created_at: created }], 201);
      }
      const checked = tagNameError(body.name, null);
      if (checked instanceof Response) return checked;
      const row = { id: crypto.randomUUID(), name: checked.name };
      TAGS.push(row);
      return json([{ ...row, created_at: created }], 201);
    }
    // PATCH / DELETE:RLS 對非擁有者是「沒有符合的列」(空陣列),不是錯誤
    const id = eqId(url);
    if (!owner) return json([]);
    if (path === "categories") {
      const row = CATEGORIES.find((c) => c.id === id);
      if (!row) return json([]);
      if (request.method === "PATCH") {
        const next = { ...row, ...("name" in body ? { name: String(body.name) } : {}), ...("parent_id" in body ? { parent_id: body.parent_id as string | null } : {}) };
        const error = guardCategory(next);
        if (error) return error;
        Object.assign(row, next);
        return json([{ ...row }]);
      }
      if (CATEGORIES.some((c) => c.parent_id === id)) return dbError("請先移動或刪除子分類");
      CATEGORIES.splice(CATEGORIES.indexOf(row), 1);
      for (const a of articles) if (a.category_id === id) a.category_id = null; // 外鍵 on delete set null
      return json([{ ...row }]);
    }
    const row = TAGS.find((t) => t.id === id);
    if (!row) return json([]);
    if (request.method === "PATCH") {
      const checked = tagNameError(body.name, id);
      if (checked instanceof Response) return checked;
      row.name = checked.name;
      return json([{ ...row }]);
    }
    TAGS.splice(TAGS.indexOf(row), 1);
    for (const a of articles) a.tag_ids = a.tag_ids.filter((t) => t !== id); // 關聯 on delete cascade
    return json([{ ...row }]);
  }

  // 批次 RPC 共通:id 去重、1–N 個、全部存在,否則 22023(整批回滾 = 還沒動任何東西就拒絕)
  function batchIds(raw: unknown, max: number, exists: (id: string) => boolean): string[] | Response {
    if (!Array.isArray(raw) || raw.some((x) => typeof x !== "string")) return dbError("batch: ids required");
    const ids = [...new Set(raw as string[])];
    if (ids.length < 1 || ids.length > max) return dbError("batch: ids required");
    if (!ids.every(exists)) return dbError("batch: not found");
    return ids;
  }

  // 附件:attachments 表 + Storage。文章被刪時目錄列隨 cascade 消失,Storage 物件不會(與真實行為一致)
  const attachments = createMockAttachments({ articleStatus: (id) => articles.find((a) => a.id === id)?.status ?? null, articleTitle: (id) => articles.find((a) => a.id === id)?.title ?? null, now });

  async function handleData(request: Request, url: URL): Promise<Response> {
    const owner = await viewerIsOwner(request);
    if (owner === "invalid") return json({ code: "PGRST301", message: "JWT invalid" }, 401);
    const visible = articles.filter((a) => owner || a.status === "published");
    const path = url.pathname.replace("/rest/v1/", "");

    if (request.method === "GET" && path === "categories") return json(CATEGORIES);
    if (request.method === "GET" && path === "tags") {
      // 支援 id=in.(a,b)(合併前的預檢用)
      const wanted = /^in\.\((.*)\)$/.exec(url.searchParams.get("id") ?? "")?.[1]?.split(",");
      return json(TAGS.filter((t) => !wanted || wanted.includes(t.id)).map((t) => ({ id: t.id, name: t.name })));
    }
    if (path === "attachments") return attachments.rest(request, url, owner === true);
    if (path === "attachment_folders") return attachments.restFolders(request, url, owner === true);
    const managed = await handleTaxonomyWrite(request, url, path, owner === true);
    if (managed) return managed;
    // PostgREST 的 articles 讀取 / 刪除(以 id=eq.<uuid> 篩選;RLS:匿名只看得到已發布,只有擁有者能刪)
    if (path === "articles" && (request.method === "GET" || request.method === "DELETE")) {
      const id = (url.searchParams.get("id") ?? "").replace(/^eq\./, "");
      const rows = visible.filter((a) => a.id === id);
      if (request.method === "GET") return json(rows.map(rowOf));
      if (!owner) return json([]);
      for (const row of rows) articles.splice(articles.indexOf(row), 1);
      attachments.dropForArticles(rows.map((r) => r.id));
      return json(rows.map(rowOf));
    }
    if (request.method !== "POST" || !path.startsWith("rpc/")) return json({ message: "not found" }, 404);
    const args = (await request.json().catch(() => ({}))) as Record<string, unknown>;

    switch (path.slice(4)) {
      case "list_articles": {
        const limit = Math.min(Math.max(Number(args.p_limit ?? 20), 1), 50);
        const offset = Math.min(Math.max(Number(args.p_offset ?? 0), 0), 10000);
        const tagIds = Array.isArray(args.p_tag_ids) ? (args.p_tag_ids as string[]) : [];
        if (tagIds.length > 10) return json({ code: "22023", message: "too many tags" }, 400);
        const category = typeof args.p_category_id === "string" ? args.p_category_id : null;
        const inCategory = (a: (typeof ARTICLES)[number]) =>
          category === null || a.category_id === category || CATEGORIES.some((c) => c.id === a.category_id && c.parent_id === category);
        const matching = visible
          .filter(inCategory)
          .filter((a) => tagIds.every((t) => a.tag_ids.includes(t)))
          .sort((a, b) => b.created_at.localeCompare(a.created_at));
        return json(
          matching.slice(offset, offset + limit).map((a) => ({
            id: a.id,
            title: a.title,
            excerpt: excerptOf(a.content_md),
            category_id: a.category_id,
            category_name: CATEGORIES.find((c) => c.id === a.category_id)?.name ?? null,
            tags: tagObjects(a.tag_ids),
            created_at: a.created_at,
            updated_at: a.updated_at,
            total_count: matching.length,
          })),
        );
      }
      case "related_articles": {
        // 假實作:與來源文章共用任一標籤的「已發布」文章(真實的距離計算由 SQL 測試覆蓋);來源草稿對匿名不可見 → 空
        const source = visible.find((a) => a.id === args.p_article_id);
        if (!source) return json([]);
        return json(
          articles
            .filter((a) => a.status === "published" && a.id !== source.id && a.tag_ids.some((t) => source.tag_ids.includes(t)))
            .slice(0, 3)
            .map((a) => ({
              id: a.id, title: a.title, excerpt: excerptOf(a.content_md), category_id: a.category_id,
              category_name: CATEGORIES.find((c) => c.id === a.category_id)?.name ?? null,
              tags: tagObjects(a.tag_ids), created_at: a.created_at, updated_at: a.updated_at, semantic_distance: 0.1,
            })),
        );
      }
      case "hybrid_search_articles": {
        // 假實作:只做關鍵字(不分大小寫的子字串);語意部分不模擬(e2e 的本機設定沒有 AI binding)
        const query = String(args.p_query ?? "").trim().toLowerCase();
        if (query === "") return json({ code: "22023", message: "search: query required" }, 400);
        const tagIds = Array.isArray(args.p_tag_ids) ? (args.p_tag_ids as string[]) : [];
        if (tagIds.length > 10) return json({ code: "22023", message: "too many tags" }, 400);
        return json(
          visible
            .filter((a) => (a.title + " " + a.content_md).toLowerCase().includes(query))
            .filter((a) => tagIds.every((t) => a.tag_ids.includes(t)))
            .slice(0, 20)
            .map((a) => ({
              id: a.id,
              title: a.title,
              excerpt: excerptOf(a.content_md),
              category_id: a.category_id,
              category_name: CATEGORIES.find((c) => c.id === a.category_id)?.name ?? null,
              tags: tagObjects(a.tag_ids),
              created_at: a.created_at,
              updated_at: a.updated_at,
              best_chunk_index: null,
              best_chunk_content: null,
              semantic_distance: null,
            })),
        );
      }
      case "get_article": {
        const article = visible.find((a) => a.id === args.p_id);
        if (!article) return json([]);
        const category = CATEGORIES.find((c) => c.id === article.category_id);
        return json([
          {
            id: article.id,
            title: article.title,
            content_md: article.content_md,
            status: article.status,
            category: category ? { id: category.id, name: category.name, parent_id: category.parent_id } : null,
            tags: tagObjects(article.tag_ids),
            created_at: article.created_at,
            updated_at: article.updated_at,
          },
        ]);
      }
      case "save_article": {
        if (!owner) return json({ code: "42501", message: "save_article: not authorized" }, 403);
        const f = (args.p_fields ?? {}) as Record<string, unknown>;
        const tagIds = Array.isArray(args.p_tag_ids) ? (args.p_tag_ids as string[]) : null;
        if (tagIds && tagIds.some((t) => !TAGS.some((x) => x.id === t))) return json({ code: "23503", message: "fk violation" }, 409);
        const now = new Date().toISOString();
        let article = typeof args.p_id === "string" ? articles.find((a) => a.id === args.p_id) : undefined;
        if (args.p_id !== null && !article) return json({ code: "P0002", message: "save_article: article not found" }, 400);
        // 樂觀並行控制(遷移 0014):期望值與目前的 updated_at 不同 → PT409(PostgREST 轉成 HTTP 409),什麼都不寫;沒給 = 不檢查
        if (article && typeof args.p_expected_updated_at === "string" && Date.parse(args.p_expected_updated_at) !== Date.parse(article.updated_at)) {
          return json({ code: "PT409", message: "save_article: article changed since it was loaded (stale)" }, 409);
        }
        if (!article) {
          if (typeof f.title !== "string") return json({ code: "22023", message: "title required" }, 400);
          article = { id: crypto.randomUUID(), title: f.title, content_md: "", status: "draft", category_id: null, tag_ids: [], created_at: now, updated_at: now };
          articles.push(article);
        }
        if (typeof f.title === "string") article.title = f.title;
        if (typeof f.content_md === "string") article.content_md = f.content_md;
        if ("category_id" in f) article.category_id = (f.category_id as string | null) ?? null;
        if (f.status === "draft" || f.status === "published") article.status = f.status;
        if (Object.keys(f).length > 0) article.updated_at = now;
        if (tagIds) article.tag_ids = [...tagIds];
        if (Array.isArray(args.p_chunks)) chunkModels.set(article.id, (args.p_chunks as unknown[]).map(() => String(args.p_embedding_model)));
        return json(rowOf(article));
      }
      // 重建向量,對齊 0012:僅擁有者;待重建 = 已發布且(無段落或有任一段模型不同)
      case "articles_needing_reindex": {
        if (!owner) return json({ code: "42501", message: "articles_needing_reindex: not authorized" }, 403);
        const after = typeof args.p_after === "string" ? args.p_after : null;
        return json(
          articles
            .filter((a) => needsReindex(a, String(args.p_model)) && (after === null || a.id > after))
            .sort((a, b) => (a.id < b.id ? -1 : 1))
            .slice(0, Number(args.p_limit))
            .map((a) => ({ id: a.id, title: a.title, content_md: a.content_md, updated_at: a.updated_at })),
        );
      }
      // 容量管理,對齊 0016:僅擁有者
      case "capacity_summary": {
        if (!owner) return json({ code: "42501", message: "capacity_summary: not authorized" }, 403);
        return json(attachments.capacitySummary());
      }
      case "capacity_top_attachments": {
        if (!owner) return json({ code: "42501", message: "capacity_top_attachments: not authorized" }, 403);
        return json(attachments.capacityTop(args));
      }
      case "count_articles_needing_reindex": {
        if (!owner) return json({ code: "42501", message: "count_articles_needing_reindex: not authorized" }, 403);
        return json(articles.filter((a) => needsReindex(a, String(args.p_model))).length);
      }
      case "replace_article_chunks": {
        if (!owner) return json({ code: "42501", message: "replace_article_chunks: not authorized" }, 403);
        const chunks = args.p_chunks;
        if (!Array.isArray(chunks) || chunks.length === 0) return json({ code: "22023", message: "replace_article_chunks: chunks must be a non-empty json array" }, 400);
        if (chunks.length > 40) return json({ code: "54000", message: "replace_article_chunks: too many chunks (max 40)" }, 400);
        if (typeof args.p_model !== "string" || args.p_model === "") return json({ code: "22023", message: "replace_article_chunks: embedding_model required" }, 400);
        const target = articles.find((a) => a.id === args.p_article_id);
        if (!target) return json({ code: "22023", message: "replace_article_chunks: article not found" }, 400);
        if (target.status !== "published" || Date.parse(String(args.p_expected_updated_at)) !== Date.parse(target.updated_at)) return json(false);
        chunkModels.set(target.id, chunks.map(() => args.p_model as string));
        return json(true);
      }
      case "admin_taxonomy":
        if (!owner) return json({ code: "42501", message: "admin_taxonomy: not authorized" }, 403);
        return json({
          categories: CATEGORIES.map((c) => ({ id: c.id, name: c.name, parent_id: c.parent_id, article_count: articles.filter((a) => a.category_id === c.id).length })),
          tags: TAGS.map((t) => ({ id: t.id, name: t.name, article_count: articles.filter((a) => a.tag_ids.includes(t.id)).length })),
        });
      case "merge_tags": {
        if (!owner) return json({ code: "42501", message: "merge_tags: not authorized" }, 403);
        const source = TAGS.find((t) => t.id === args.p_source);
        const target = TAGS.find((t) => t.id === args.p_target);
        if (!source || !target || source.id === target.id) return dbError("merge_tags: invalid source / target");
        for (const a of articles) if (a.tag_ids.includes(source.id)) a.tag_ids = [...new Set([...a.tag_ids.filter((t) => t !== source.id), target.id])];
        TAGS.splice(TAGS.indexOf(source), 1);
        return json({ ...target, created_at: new Date(now()).toISOString() });
      }
      case "batch_delete_articles": {
        if (!owner) return json({ code: "42501", message: "not authorized" }, 403);
        const ids = batchIds(args.p_ids, 100, (id) => articles.some((a) => a.id === id));
        if (ids instanceof Response) return ids;
        for (const id of ids) articles.splice(articles.findIndex((a) => a.id === id), 1);
        attachments.dropForArticles(ids);
        return json(ids.length);
      }
      case "batch_set_category": {
        if (!owner) return json({ code: "42501", message: "not authorized" }, 403);
        const ids = batchIds(args.p_ids, 100, (id) => articles.some((a) => a.id === id));
        if (ids instanceof Response) return ids;
        const categoryId = args.p_category_id ?? null;
        if (categoryId !== null && !CATEGORIES.some((c) => c.id === categoryId)) return dbError("batch: category not found");
        for (const a of articles) if (ids.includes(a.id)) { a.category_id = categoryId as string | null; a.updated_at = new Date(now()).toISOString(); }
        return json(ids.length);
      }
      case "batch_add_tags": {
        if (!owner) return json({ code: "42501", message: "not authorized" }, 403);
        const ids = batchIds(args.p_ids, 100, (id) => articles.some((a) => a.id === id));
        if (ids instanceof Response) return ids;
        const tagIds = batchIds(args.p_tag_ids, 20, (id) => TAGS.some((t) => t.id === id));
        if (tagIds instanceof Response) return tagIds;
        for (const a of articles) if (ids.includes(a.id)) a.tag_ids = [...new Set([...a.tag_ids, ...tagIds])];
        return json(ids.length);
      }
      case "category_usage":
        // 與資料庫函式相同的規則:直接歸屬 + 直接子分類的文章,只算呼叫者看得到的
        return json(
          [...CATEGORIES]
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((c) => ({
              category_id: c.id,
              name: c.name,
              parent_id: c.parent_id,
              article_count: visible.filter((a) => a.category_id === c.id || CATEGORIES.some((k) => k.id === a.category_id && k.parent_id === c.id)).length,
            })),
        );
      case "tag_usage":
        return json(
          [...TAGS]
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((t) => ({ tag_id: t.id, name: t.name, article_count: visible.filter((a) => a.tag_ids.includes(t.id)).length })),
        );
      default:
        return json({ code: "PGRST202", message: "function not found" }, 404);
    }
  }

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const entry: (typeof log)[number] = { method: request.method, path: url.pathname };
    log.push(entry);

    if (url.pathname === "/auth/v1/.well-known/jwks.json") return json({ keys: [publicJwk] });
    // CORS 預檢(瀏覽器直傳 Storage):真實 Storage 會回允許的標頭;這裡不需要 apikey
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: attachments.cors });
    const apikey = request.headers.get("apikey");
    if (apikey !== options.publishableKey && !(options.secretKey !== undefined && apikey === options.secretKey)) return json({ message: "No API key found in request" }, 401);

    if (url.pathname === "/auth/v1/token" && request.method === "POST") {
      const grant = url.searchParams.get("grant_type") ?? "";
      entry.grantType = grant;
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      if (grant === "password") {
        if (body.email === options.ownerEmail && body.password === options.ownerPassword) return issue(options.ownerId, options.ownerEmail);
        return json({ error: "invalid_grant", error_description: "Invalid login credentials" }, 400);
      }
      if (grant === "refresh_token") {
        const record = typeof body.refresh_token === "string" ? refreshTokens.get(body.refresh_token) : undefined;
        if (!record) return json({ error: "invalid_grant", error_description: "Invalid Refresh Token: Refresh Token Not Found" }, 400);
        if (record.usedAt !== undefined && nowSeconds() - record.usedAt > reuseWindow) {
          return json({ error: "invalid_grant", error_description: "Invalid Refresh Token: Already Used" }, 400);
        }
        record.usedAt ??= nowSeconds();
        return issue(record.userId, options.ownerEmail);
      }
      return json({ error: "unsupported_grant_type" }, 400);
    }

    if (url.pathname.startsWith("/rest/v1/")) return handleData(request, url);
    if (url.pathname.startsWith("/storage/v1/")) {
      const viewer = await viewerIsOwner(request);
      if (viewer === "invalid") return json({ statusCode: "401", error: "Unauthorized", message: "invalid JWT" }, 401);
      return attachments.storage(request, url, viewer === true);
    }
    // 測試專用(不是 Supabase 的端點):列出 Storage 裡的物件鍵,讓 e2e 驗證「刪文章 / 附件後物件真的被清掉」
    if (url.pathname === "/__test/objects") return json(attachments.objectNames());
    // 測試專用:把文章直接設成已發布(e2e 的 Worker 沒有 AI binding,經 API 發布一律 502;用來測「已發布文章的附件」)
    if (url.pathname === "/__test/publish" && request.method === "POST") {
      const { id } = (await request.json().catch(() => ({}))) as { id?: unknown };
      const target = articles.find((a) => a.id === id);
      if (!target) return json({ message: "no such article" }, 404);
      target.status = "published";
      return new Response(null, { status: 204 });
    }
    // 測試專用:在 Storage 放一個沒有資料列的物件(孤立檔案),建立時間是 ageMinutes 分鐘前
    if (url.pathname === "/__test/orphans" && request.method === "POST") {
      const { path, ageMinutes } = (await request.json().catch(() => ({}))) as { path?: unknown; ageMinutes?: unknown };
      if (typeof path !== "string" || typeof ageMinutes !== "number") return json({ message: "bad request" }, 400);
      attachments.addOrphan(path, ageMinutes);
      return new Response(null, { status: 204 });
    }

    if (url.pathname === "/auth/v1/logout" && request.method === "POST") {
      entry.scope = url.searchParams.get("scope") ?? undefined;
      const bearer = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
      try {
        await jwtVerify(bearer ?? "", pair.publicKey, { currentDate: new Date(now()) });
      } catch {
        return json({ message: "invalid JWT" }, 401);
      }
      return new Response(null, { status: 204 });
    }
    return json({ message: "not found" }, 404);
  }

  return { handle, fetch: ((input: RequestInfo | URL, init?: RequestInit) => handle(new Request(input, init))) as typeof fetch, log };
}
