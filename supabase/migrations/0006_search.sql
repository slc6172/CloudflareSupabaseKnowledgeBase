begin;

do $$
begin
  if to_regprocedure('private.assert_migration_next(integer)') is null then
    raise exception '遷移 6 之前缺少遷移 1(帳本不存在),中止';
  end if;
end
$$;
select private.assert_migration_next(6);

-- 混合搜尋:pg_trgm(關鍵字)+ pgvector(語意)以 RRF 融合,每篇文章只取「最接近的那一段」;
-- p_embedding 為 NULL 時只做關鍵字(降級)。回傳欄位與 list_articles 同形,另加最接近段落的序號、內容與距離
-- (Worker 對公開回應會剝除段落與距離)。
--
-- SECURITY DEFINER:article_chunks 沒有任何 policy、也不授權給前端角色,函式必須以擁有者身分讀取它;
-- 所以「匿名只看已發布、擁有者含草稿」由函式自己負責(is_owner()),而不是 RLS。
-- 輸入上限在這裡強制(publishable key 是公開的,呼叫端可以繞過 Worker):
--   查詢 1–500 字(空白 → 錯誤)、match_count 夾在 1–30(null → 20)、標籤最多 10 個(超過 → 明確錯誤,不截斷)、
--   距離門檻夾在 0–2、關鍵字相似度門檻夾在 0–1、向量維度由型別固定為 1024。
-- 距離與相似度門檻是必填參數、資料庫不留預設值:唯一的來源是 Worker 的 src/worker/search/constants.ts(票 07 的評測工具給建議值,
-- 更新只需改那個常數並部署,不需要新遷移);RRF 的權重與 k 固定,不開放。
create function public.hybrid_search_articles(
  p_query          text,
  p_embedding      extensions.vector(1024),
  p_max_distance   double precision,
  p_min_similarity double precision,
  p_match_count    integer default 20,
  p_tag_ids        uuid[] default null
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
  semantic_distance double precision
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
  v_all   boolean := private.is_owner();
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
    f.dist
  from fused f
  join public.articles a on a.id = f.article_id
  left join public.categories c on c.id = a.category_id
  order by f.score desc, a.id
  limit v_count;
end;
$$;

revoke all on function public.hybrid_search_articles(text, extensions.vector, double precision, double precision, integer, uuid[]) from public;
grant execute on function public.hybrid_search_articles(text, extensions.vector, double precision, double precision, integer, uuid[]) to anon, authenticated;

-- 相關文章:兩篇文章「所有段落兩兩距離的最小值」,由近到遠。與 hybrid_search_articles 同樣是 SECURITY DEFINER(要讀 article_chunks):
-- 來源文章必須對呼叫者可見(已發布,或呼叫者是擁有者——擁有者預覽草稿時也看得到相關文章);被推薦的永遠只有已發布文章(草稿不會被推薦出去)。
-- 來源不存在 / 不可見 / 沒有段落 → 空結果(不丟錯)。match_count 夾在 1–10(null → 3),距離門檻夾在 0–2、必填(資料庫不留預設值,唯一的來源是 Worker 的 src/worker/search/constants.ts)。
create function public.related_articles(
  p_article_id   uuid,
  p_max_distance double precision,
  p_match_count  integer default 3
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
  semantic_distance double precision
)
language plpgsql
stable
security definer
set search_path = public, extensions
as $$
#variable_conflict use_column
declare
  v_count integer := least(greatest(coalesce(p_match_count, 3), 1), 10);
  v_max   double precision := least(greatest(coalesce(p_max_distance, 0), 0), 2);
  v_all   boolean := private.is_owner();
begin
  if p_max_distance is null then
    raise exception 'related: threshold required' using errcode = '22023';
  end if;
  if p_article_id is null then
    return;
  end if;
  if not exists (select 1 from public.articles a where a.id = p_article_id and (v_all or a.status = 'published')) then
    return;
  end if;

  return query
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
    d.dist
  from public.articles a
  cross join lateral (
    select min(ch.embedding <=> src.embedding) as dist
    from public.article_chunks ch
    cross join public.article_chunks src
    where ch.article_id = a.id
      and src.article_id = p_article_id
  ) d
  left join public.categories c on c.id = a.category_id
  where a.id <> p_article_id
    and a.status = 'published'
    and d.dist < v_max
  order by d.dist, a.id
  limit v_count;
end;
$$;

revoke all on function public.related_articles(uuid, double precision, integer) from public;
grant execute on function public.related_articles(uuid, double precision, integer) to anon, authenticated;

select private.record_migration(6, 'search');

commit;
