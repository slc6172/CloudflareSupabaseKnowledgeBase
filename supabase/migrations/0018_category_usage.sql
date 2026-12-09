begin;

select private.assert_migration_next(18);

-- 左側導覽選單用:每個分類有幾篇「呼叫者看得到的」文章(與 tag_usage 相同的可見性規則)。
-- SECURITY INVOKER:以呼叫者身分執行,誰看得到哪些文章完全由 articles 的 RLS 決定
-- (匿名與非擁有者只算已發布;擁有者含草稿)。刻意不用 admin_taxonomy()(SECURITY DEFINER、含草稿,只給擁有者)。
-- 統計規則與 list_articles 的分類篩選完全一致:
--   分類篇數 = 直接歸屬該分類的文章 + 直接歸屬於「它的直接子分類」的文章。
-- 每篇文章只有一個 category_id,所以對任何一個分類最多算一次,不會重複累加。
-- 一次集合式查詢完成(沒有逐分類查詢)。沒有文章的分類也列出(0),由前端決定隱藏。
create function public.category_usage()
returns table (category_id uuid, name text, parent_id uuid, article_count bigint)
language sql
stable
set search_path = pg_catalog, public, extensions, pg_temp
as $$
  select c.id, c.name, c.parent_id, count(a.id)
  from public.categories c
  left join public.categories k on k.id = c.id or k.parent_id = c.id
  left join public.articles a on a.category_id = k.id
  group by c.id, c.name, c.parent_id
  order by c.name, c.id
$$;

revoke all on function public.category_usage() from public;
grant execute on function public.category_usage() to anon, authenticated;

select private.record_migration(18, 'category_usage');

commit;
