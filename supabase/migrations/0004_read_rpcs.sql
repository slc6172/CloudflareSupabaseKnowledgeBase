begin;

do $$
begin
  if to_regprocedure('private.assert_migration_next(integer)') is null then
    raise exception '遷移 4 之前缺少遷移 1(帳本不存在),中止';
  end if;
end
$$;
select private.assert_migration_next(4);

-- 公開讀取用的 RPC。三個函式都是 SECURITY INVOKER:以呼叫者身分執行,
-- 所以「誰看得到什麼」完全由資料表的 RLS 決定(匿名與非擁有者只見已發布;擁有者見全部),函式本身不會繞過它。
-- 輸入上限在這裡強制,不信任呼叫端:請求夾帶更大的值沒有用。

-- 文章列表。上限:limit 夾在 1–50(null → 20)、offset 夾在 0–10000、標籤篩選最多 10 個(超過 → 明確錯誤,
-- 不默默截斷,因為截斷會改變 AND 篩選的語意)。分類篩選包含其子分類。標籤是 AND 疊加。
-- 先在子查詢內只用 id 做篩選 / 排序 / 計總數 / 分頁,再只對「該頁」的列計算摘要與標籤,
-- 避免對所有文章的內文做字串處理。
create function public.list_articles(
  p_limit integer default 20,
  p_offset integer default 0,
  p_category_id uuid default null,
  p_tag_ids uuid[] default null
)
returns table (
  id uuid,
  title text,
  excerpt text,
  category_id uuid,
  category_name text,
  tags jsonb,
  created_at timestamptz,
  updated_at timestamptz,
  total_count bigint
)
language plpgsql
stable
set search_path = public, extensions
as $$
#variable_conflict use_column
declare
  v_limit integer := least(greatest(coalesce(p_limit, 20), 1), 50);
  v_offset integer := least(greatest(coalesce(p_offset, 0), 0), 10000);
  v_tags uuid[] := coalesce(p_tag_ids, '{}');
begin
  if cardinality(v_tags) > 10 then
    raise exception '標籤篩選最多 10 個' using errcode = '22023';
  end if;

  return query
  with page as (
    select a.id as article_id, a.created_at as article_created_at, count(*) over () as total
    from public.articles a
    left join public.categories c on c.id = a.category_id
    where (p_category_id is null or a.category_id = p_category_id or c.parent_id = p_category_id)
      and not exists (
        select 1 from unnest(v_tags) as wanted(tag_id)
        where not exists (
          select 1 from public.article_tags at where at.article_id = a.id and at.tag_id = wanted.tag_id
        )
      )
    order by a.created_at desc, a.id desc
    limit v_limit offset v_offset
  )
  select
    a.id,
    a.title,
    left(btrim(regexp_replace(regexp_replace(a.content_md, '[#>*`_\[\]()!~|-]+', ' ', 'g'), '\s+', ' ', 'g')), 200),
    a.category_id,
    c.name,
    coalesce(
      (select jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name) order by t.name)
         from public.article_tags at join public.tags t on t.id = at.tag_id
        where at.article_id = a.id),
      '[]'::jsonb
    ),
    a.created_at,
    a.updated_at,
    p.total
  from page p
  join public.articles a on a.id = p.article_id
  left join public.categories c on c.id = a.category_id
  order by a.created_at desc, a.id desc;
end;
$$;

-- 單篇文章。不存在與看不到(草稿對非擁有者)都是「零列」,呼叫端無法分辨。
create function public.get_article(p_id uuid)
returns table (
  id uuid,
  title text,
  content_md text,
  status text,
  category jsonb,
  tags jsonb,
  created_at timestamptz,
  updated_at timestamptz
)
language sql
stable
set search_path = public, extensions
as $$
  select
    a.id,
    a.title,
    a.content_md,
    a.status,
    case when c.id is null then null
         else jsonb_build_object('id', c.id, 'name', c.name, 'parent_id', c.parent_id) end,
    coalesce(
      (select jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name) order by t.name)
         from public.article_tags at join public.tags t on t.id = at.tag_id
        where at.article_id = a.id),
      '[]'::jsonb
    ),
    a.created_at,
    a.updated_at
  from public.articles a
  left join public.categories c on c.id = a.category_id
  where a.id = p_id
$$;

-- 每個標籤有幾篇「呼叫者看得到的」文章(匿名只算已發布);沒有文章的標籤也列出(0)。
create function public.tag_usage()
returns table (tag_id uuid, name text, article_count bigint)
language sql
stable
set search_path = public, extensions
as $$
  select t.id, t.name, count(a.id)
  from public.tags t
  left join public.article_tags at on at.tag_id = t.id
  left join public.articles a on a.id = at.article_id
  group by t.id, t.name
  order by t.name
$$;

revoke all on function public.list_articles(integer, integer, uuid, uuid[]) from public;
revoke all on function public.get_article(uuid) from public;
revoke all on function public.tag_usage() from public;
grant execute on function public.list_articles(integer, integer, uuid, uuid[]) to anon, authenticated;
grant execute on function public.get_article(uuid) to anon, authenticated;
grant execute on function public.tag_usage() to anon, authenticated;

select private.record_migration(4, 'read_rpcs');

commit;
