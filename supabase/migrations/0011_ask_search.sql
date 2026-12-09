begin;

do $$
begin
  if to_regclass('public.attachment_folders') is null then
    raise exception '遷移 11 之前缺少遷移 10(attachment_folders 資料表不存在),中止';
  end if;
end
$$;
select private.assert_migration_next(11);

-- AI 問答的檢索(票 11)需要 hybrid_search_articles 多兩個能力,所以以「新增參數與欄位」的方式重建(單一檢索邏輯,不分叉):
--   p_only_published(預設 false):true 時連擁有者也只搜已發布文章。AI 問答把節錄送給外部的 LLM,草稿絕不能出去。
--   p_lead_chars(預設 0,夾在 0–5000):回傳 lead_content = 文章本文(content_md)的前 N 個字元(以字元計,Postgres 的 left 不會切斷代理對)。
--     關鍵字命中的文章沒有「最接近的段落」,AI 問答改取文章開頭;0 → null(公開搜尋不多付一份文章本文)。
-- 既有的 6 參數呼叫(Worker 的公開搜尋)不受影響。其餘行為與 0006 相同。
drop function public.hybrid_search_articles(text, extensions.vector, double precision, double precision, integer, uuid[]);

create function public.hybrid_search_articles(
  p_query          text,
  p_embedding      extensions.vector(1024),
  p_max_distance   double precision,
  p_min_similarity double precision,
  p_match_count    integer default 20,
  p_tag_ids        uuid[] default null,
  p_only_published boolean default false,
  p_lead_chars     integer default 0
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
  best_chunk_index integer,
  best_chunk_content text,
  semantic_distance double precision,
  lead_content text
)
language plpgsql
stable
security definer
set search_path = public, extensions
as $$
#variable_conflict use_column
declare
  v_query text := btrim(coalesce(p_query, ''));
  v_count integer := least(greatest(coalesce(p_match_count, 20), 1), 30);
  v_tags  uuid[] := coalesce(p_tag_ids, '{}');
  v_max   double precision := least(greatest(coalesce(p_max_distance, 0), 0), 2);
  v_min   double precision := least(greatest(coalesce(p_min_similarity, 0), 0), 1);
  -- p_only_published:AI 問答傳 true——連擁有者也只搜已發布(草稿不得餵給外部的 LLM);預設 false = 原行為
  v_all   boolean := private.is_owner() and not coalesce(p_only_published, false);
  v_lead  integer := least(greatest(coalesce(p_lead_chars, 0), 0), 5000);
begin
  if v_query = '' then
    raise exception 'search: query required' using errcode = '22023';
  end if;
  if char_length(p_query) > 500 then
    raise exception 'search: query too long (max 500)' using errcode = '22023';
  end if;
  if cardinality(v_tags) > 10 then
    raise exception '標籤篩選最多 10 個' using errcode = '22023';
  end if;
  -- 門檻不在資料庫裡留預設值:唯一的來源是 Worker 的 src/worker/search/constants.ts,呼叫端必須明確傳入(NULL 也不行)
  if p_max_distance is null or p_min_similarity is null then
    raise exception 'search: thresholds required' using errcode = '22023';
  end if;

  return query
  with visible as (
    select a.id as article_id
    from public.articles a
    where (v_all or a.status = 'published')
      and not exists (
        select 1 from unnest(v_tags) as wanted(tag_id)
        where not exists (
          select 1 from public.article_tags at where at.article_id = a.id and at.tag_id = wanted.tag_id
        )
      )
  ),
  full_text as (
    select a.id as article_id,
           row_number() over (order by similarity(a.title || ' ' || a.content_md, v_query) desc, a.id) as rank_ix
    from public.articles a
    join visible v on v.article_id = a.id
    where similarity(a.title || ' ' || a.content_md, v_query) >= v_min
    order by rank_ix
    limit v_count * 2
  ),
  chunk_distance as (
    select c.article_id, c.chunk_index, c.content,
           (c.embedding <=> p_embedding) as dist,
           row_number() over (partition by c.article_id order by (c.embedding <=> p_embedding), c.chunk_index) as per_article_ix
    from public.article_chunks c
    join visible v on v.article_id = c.article_id
    where p_embedding is not null
      and (c.embedding <=> p_embedding) < v_max
  ),
  semantic as (
    select d.article_id, d.chunk_index, d.content, d.dist,
           row_number() over (order by d.dist, d.article_id) as rank_ix
    from chunk_distance d
    where d.per_article_ix = 1
    order by rank_ix
    limit v_count * 2
  ),
  fused as (
    select coalesce(f.article_id, s.article_id) as article_id,
           s.chunk_index, s.content, s.dist,
           coalesce(1.0 / (50 + f.rank_ix), 0.0) + coalesce(1.0 / (50 + s.rank_ix), 0.0) as score
    from full_text f
    full outer join semantic s on s.article_id = f.article_id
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
    f.chunk_index,
    f.content,
    f.dist,
    case when v_lead > 0 then left(a.content_md, v_lead) else null end
  from fused f
  join public.articles a on a.id = f.article_id
  left join public.categories c on c.id = a.category_id
  order by f.score desc, a.id
  limit v_count;
end;
$$;

revoke all on function public.hybrid_search_articles(text, extensions.vector, double precision, double precision, integer, uuid[], boolean, integer) from public;
grant execute on function public.hybrid_search_articles(text, extensions.vector, double precision, double precision, integer, uuid[], boolean, integer) to anon, authenticated;

select private.record_migration(11, 'ask_search');

commit;
