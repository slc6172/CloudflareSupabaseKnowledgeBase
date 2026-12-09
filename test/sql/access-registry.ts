// 授權登記清單:public / private 的每張資料表與每個函式,都必須在這裡明確登記它對 anon / authenticated 的授權。
// 新增資料表或 RPC 卻沒有登記,access-registry.test.ts 會失敗(User Story 23)。
// 這裡登記的是「資料表層級的 GRANT」與 RLS 是否開啟;逐列的可見性由各 rls-*.test.ts 以三種角色驗證。
export type Privilege = "select" | "insert" | "update" | "delete";
export interface TableAccess {
  rls: boolean;
  anon: Privilege[];
  authenticated: Privilege[];
}
export interface FunctionAccess {
  anon: boolean;
  authenticated: boolean;
}

const ALL: Privilege[] = ["select", "insert", "update", "delete"];

export const TABLES: Record<string, TableAccess> = {
  "public.categories": { rls: true, anon: ["select"], authenticated: ALL },
  "public.tags": { rls: true, anon: ["select"], authenticated: ALL },
  "public.articles": { rls: true, anon: ["select"], authenticated: ALL },
  // 附件目錄:匿名 / 一般登入者只讀得到「ready 且文章已發布」,擁有者全部操作(由 RLS 決定)
  "public.attachments": { rls: true, anon: ["select"], authenticated: ALL },
  // 附件資料夾:匿名 / 一般登入者只讀得到已發布文章的資料夾,擁有者全部操作(由 RLS 決定)
  "public.attachment_folders": { rls: true, anon: ["select"], authenticated: ALL },
  "public.article_tags": { rls: true, anon: ["select"], authenticated: ALL },
  // 段落與向量:沒有 policy、也不授權給任何前端角色,只能經 SECURITY DEFINER 的 save_article 等 RPC。
  "public.article_chunks": { rls: true, anon: [], authenticated: [] },
  "public.app_owner": { rls: true, anon: [], authenticated: ["select"] },
  // 遷移帳本:任何前端角色都沒有權限(只有 postgres 與遷移本身會碰它)。
  "private.schema_migrations": { rls: true, anon: [], authenticated: [] },
};

// 鍵為 schema.名稱(參數型別)。PUBLIC 一律不得執行(schema-hygiene 另有斷言)。
export const FUNCTIONS: Record<string, FunctionAccess> = {
  // RLS 政策內呼叫,所以 anon / authenticated 需要 EXECUTE;但沒有 private schema 的 USAGE,無法直接以名稱呼叫。
  "private.is_owner()": { anon: true, authenticated: true },
  // 版本閘門:部署流程以 publishable key 呼叫,只回傳一個整數。
  "public.schema_version()": { anon: true, authenticated: true },
  // 公開讀取 RPC:security invoker,可見性由 RLS 決定;匿名與已登入都可執行。
  "public.list_articles(p_limit integer, p_offset integer, p_category_id uuid, p_tag_ids uuid[])": { anon: true, authenticated: true },
  "public.get_article(p_id uuid)": { anon: true, authenticated: true },
  "public.tag_usage()": { anon: true, authenticated: true },
  // 導覽選單的分類篇數:同 tag_usage,security invoker,可見性由 RLS 決定。
  "public.category_usage()": { anon: true, authenticated: true },
  // 原子寫入:SECURITY DEFINER,第一行檢查 is_owner();anon 沒有 EXECUTE,非擁有者的已登入角色會被函式內的檢查擋下。
  "public.save_article(p_id uuid, p_fields jsonb, p_tag_ids uuid[], p_chunks jsonb, p_embedding_model text, p_expected_updated_at timestamp with time zone)": { anon: false, authenticated: true },
  // 重建向量:SECURITY DEFINER,第一行檢查 is_owner();anon 沒有 EXECUTE,非擁有者的已登入角色會被函式內的檢查擋下。
  "public.articles_needing_reindex(p_model text, p_limit integer, p_after uuid)": { anon: false, authenticated: true },
  "public.count_articles_needing_reindex(p_model text)": { anon: false, authenticated: true },
  "public.replace_article_chunks(p_article_id uuid, p_expected_updated_at timestamp with time zone, p_chunks jsonb, p_model text)": { anon: false, authenticated: true },
  // 容量管理:SECURITY DEFINER(要讀 storage.objects 與系統資料表大小),第一行檢查 is_owner();anon 沒有 EXECUTE。
  "public.capacity_summary()": { anon: false, authenticated: true },
  "public.capacity_top_attachments(p_group text, p_type text, p_min_bytes bigint, p_article_status text, p_limit integer, p_article_id uuid)": { anon: false, authenticated: true },
  // 混合搜尋(含 p_only_published / p_lead_chars):SECURITY DEFINER(要讀不對前端角色開放的 article_chunks),可見性由函式內的 is_owner() 負責;匿名與已登入都可執行。
  "public.hybrid_search_articles(p_query text, p_embedding extensions.vector, p_max_distance double precision, p_min_similarity double precision, p_match_count integer, p_tag_ids uuid[], p_only_published boolean, p_lead_chars integer)": { anon: true, authenticated: true },
  // 相關文章:同樣是 SECURITY DEFINER(要讀 article_chunks);來源必須對呼叫者可見,被推薦的永遠只有已發布文章。
  "public.related_articles(p_article_id uuid, p_max_distance double precision, p_match_count integer)": { anon: true, authenticated: true },
  // 遷移守門與記錄:只在遷移腳本內以 postgres 身分執行。
  "private.assert_migration_next(p_version integer)": { anon: false, authenticated: false },
  "private.record_migration(p_version integer, p_name text)": { anon: false, authenticated: false },
  // 觸發器函式,不需要任何角色直接執行。
  "private.touch_updated_at()": { anon: false, authenticated: false },
  // 合併標籤與批次文章操作:SECURITY DEFINER,第一行 is_owner();anon 沒有 EXECUTE
  // 管理頁清單(分類與標籤含文章數):SECURITY DEFINER,第一行 is_owner();anon 沒有 EXECUTE
  "public.admin_taxonomy()": { anon: false, authenticated: true },
  "public.merge_tags(p_source uuid, p_target uuid)": { anon: false, authenticated: true },
  // 附件:觸發器函式與清理函式都不對 anon / authenticated 開放(清理只給 service_role / 管理員)
  "private.attachments_guard_insert()": { anon: false, authenticated: false },
  "private.attachments_guard_update()": { anon: false, authenticated: false },
  // 附件資料夾的觸發器函式:只由觸發器呼叫,前端角色不可執行
  "private.attachment_folders_guard_insert()": { anon: false, authenticated: false },
  "private.attachments_guard_folder()": { anon: false, authenticated: false },
  "public.purge_pending_attachments(p_ttl_hours integer)": { anon: false, authenticated: false },
  "public.batch_delete_articles(p_ids uuid[])": { anon: false, authenticated: true },
  "public.batch_set_category(p_ids uuid[], p_category_id uuid)": { anon: false, authenticated: true },
  "public.batch_add_tags(p_ids uuid[], p_tag_ids uuid[])": { anon: false, authenticated: true },
  "private.batch_article_ids(p_ids uuid[])": { anon: false, authenticated: false },
  // 分類 / 標籤的約束觸發器:只由觸發器呼叫,不授權給任何前端角色
  "private.categories_guard()": { anon: false, authenticated: false },
  "private.tags_guard()": { anon: false, authenticated: false },
};
