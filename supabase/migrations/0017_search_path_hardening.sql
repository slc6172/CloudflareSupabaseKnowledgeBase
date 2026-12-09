begin;

select private.assert_migration_next(17);

-- 票 18(mycr F4,CWE-427):加固所有函式的 search_path。
-- 0001–0016 的函式只「固定」了 search_path(public[, extensions]),但沒有讓系統目錄最先被解析,
-- 也沒有把暫時 schema(pg_temp)明確排到最後。PostgreSQL 官方「撰寫 SECURITY DEFINER 函式」的建議是兩者都做:
--   - pg_catalog 在最前:內建函式與運算子不會被 public / extensions 裡的同名物件蓋掉;
--   - pg_temp 在最後:暫時物件不會搶先於正式物件被解析。
-- 只用 ALTER FUNCTION 改設定:函式本文、授權(GRANT / REVOKE)、SECURITY DEFINER / INVOKER 屬性都不變。
-- 原本只有 public 的(觸發器與少數 invoker 函式)維持不含 extensions,不擴大它們的解析範圍。
-- 已發布的遷移不可修改,所以用新遷移覆蓋設定;test/sql/schema-hygiene.test.ts 守住「新增函式也必須遵守」。

alter function private.assert_migration_next(p_version integer) set search_path = pg_catalog, public, extensions, pg_temp;
alter function private.attachment_folders_guard_insert() set search_path = pg_catalog, public, pg_temp;
alter function private.attachments_guard_folder() set search_path = pg_catalog, public, pg_temp;
alter function private.attachments_guard_insert() set search_path = pg_catalog, public, pg_temp;
alter function private.attachments_guard_update() set search_path = pg_catalog, public, pg_temp;
alter function private.batch_article_ids(p_ids uuid[]) set search_path = pg_catalog, public, pg_temp;
alter function private.categories_guard() set search_path = pg_catalog, public, pg_temp;
alter function private.is_owner() set search_path = pg_catalog, public, extensions, pg_temp;
alter function private.record_migration(p_version integer, p_name text) set search_path = pg_catalog, public, extensions, pg_temp;
alter function private.tags_guard() set search_path = pg_catalog, public, pg_temp;
alter function private.touch_updated_at() set search_path = pg_catalog, public, extensions, pg_temp;
alter function public.admin_taxonomy() set search_path = pg_catalog, public, pg_temp;
alter function public.articles_needing_reindex(p_model text, p_limit integer, p_after uuid) set search_path = pg_catalog, public, extensions, pg_temp;
alter function public.batch_add_tags(p_ids uuid[], p_tag_ids uuid[]) set search_path = pg_catalog, public, extensions, pg_temp;
alter function public.batch_delete_articles(p_ids uuid[]) set search_path = pg_catalog, public, extensions, pg_temp;
alter function public.batch_set_category(p_ids uuid[], p_category_id uuid) set search_path = pg_catalog, public, extensions, pg_temp;
alter function public.capacity_summary() set search_path = pg_catalog, public, extensions, pg_temp;
alter function public.capacity_top_attachments(p_group text, p_type text, p_min_bytes bigint, p_article_status text, p_limit integer, p_article_id uuid) set search_path = pg_catalog, public, extensions, pg_temp;
alter function public.count_articles_needing_reindex(p_model text) set search_path = pg_catalog, public, extensions, pg_temp;
alter function public.get_article(p_id uuid) set search_path = pg_catalog, public, extensions, pg_temp;
alter function public.hybrid_search_articles(p_query text, p_embedding extensions.vector, p_max_distance double precision, p_min_similarity double precision, p_match_count integer, p_tag_ids uuid[], p_only_published boolean, p_lead_chars integer) set search_path = pg_catalog, public, extensions, pg_temp;
alter function public.list_articles(p_limit integer, p_offset integer, p_category_id uuid, p_tag_ids uuid[]) set search_path = pg_catalog, public, extensions, pg_temp;
alter function public.merge_tags(p_source uuid, p_target uuid) set search_path = pg_catalog, public, extensions, pg_temp;
alter function public.purge_pending_attachments(p_ttl_hours integer) set search_path = pg_catalog, public, pg_temp;
alter function public.related_articles(p_article_id uuid, p_max_distance double precision, p_match_count integer) set search_path = pg_catalog, public, extensions, pg_temp;
alter function public.replace_article_chunks(p_article_id uuid, p_expected_updated_at timestamp with time zone, p_chunks jsonb, p_model text) set search_path = pg_catalog, public, extensions, pg_temp;
alter function public.save_article(p_id uuid, p_fields jsonb, p_tag_ids uuid[], p_chunks jsonb, p_embedding_model text, p_expected_updated_at timestamp with time zone) set search_path = pg_catalog, public, extensions, pg_temp;
alter function public.schema_version() set search_path = pg_catalog, public, extensions, pg_temp;
alter function public.tag_usage() set search_path = pg_catalog, public, extensions, pg_temp;

select private.record_migration(17, 'search_path_hardening');

commit;
