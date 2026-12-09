begin;

do $$
begin
  if to_regprocedure('private.assert_migration_next(integer)') is null then
    raise exception '遷移 8 之前缺少遷移 1(帳本不存在),中止';
  end if;
end
$$;
select private.assert_migration_next(8);

-- 管理頁用的分類與標籤清單,含每個分類 / 標籤的文章數(草稿也計入)。
-- 為什麼是 RPC 而不是 PostgREST 的 articles(count) 嵌入式計數:聚合函式在 PostgREST 預設關閉(db-aggregates-enabled,
-- 官方文件 2026-11-10),舊式 count 在關閉時是否可用文件未說明;RPC 不依賴任何伺服器設定,而且分類與標籤在同一個快照。
-- SECURITY DEFINER,第一行 is_owner();anon 沒有 EXECUTE。
create function public.admin_taxonomy()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not private.is_owner() then
    raise exception 'admin_taxonomy: not authorized' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'categories', coalesce((
      select jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name, 'parent_id', c.parent_id, 'article_count',
        (select count(*)::int from public.articles a where a.category_id = c.id)) order by c.name)
      from public.categories c), '[]'::jsonb),
    'tags', coalesce((
      select jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name, 'article_count',
        (select count(*)::int from public.article_tags at where at.tag_id = t.id)) order by t.name)
      from public.tags t), '[]'::jsonb)
  );
end;
$$;
revoke all on function public.admin_taxonomy() from public, anon;
grant execute on function public.admin_taxonomy() to authenticated;

select private.record_migration(8, 'admin_taxonomy');

commit;
