begin;

select private.assert_migration_next(15);

-- 票 16(部署回報 #8):搜尋的關鍵字那一路改成「子字串為主、相似度為容錯」。
-- 簽章與回傳欄位都沒變,所以用 create or replace:函式的授權(anon / authenticated 可執行)原樣保留。
create or replace function public.hybrid_search_articles(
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
  v_tokens text[];
  v_pats   text[];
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

  -- 關鍵字:以空白分隔的每一個詞都必須是「標題 + 內文」的子字串(不分大小寫),最多取前 8 個詞。
  -- 子字串而不是 pg_trgm 的 similarity:similarity 是「整篇的三元組集合」對「查詢的三元組集合」,長文章裡的一句短語只佔整篇的一小部分,
  -- 分數只有 0.0x,過不了門檻;而且 pg_trgm 以「字」為單位切三元組,中文沒有空白,2 個字的查詢幾乎不可能命中。
  -- LIKE 的元字元(% _ \)逸出成字面,使用者輸入的 100% 不會變成萬用字元。
  select coalesce(array_agg(s.t order by s.n), '{}') into v_tokens
    from (select u.t, u.n from unnest(regexp_split_to_array(v_query, '\s+')) with ordinality as u(t, n) where u.t <> '' order by u.n limit 8) s;
  v_pats := array(
    select '%' || replace(replace(replace(u.t, '\', '\\'), '%', '\%'), '_', '\_') || '%'
      from unnest(v_tokens) with ordinality as u(t, n) order by u.n
  );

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
    select h.article_id,
           row_number() over (order by h.score desc, h.article_id) as rank_ix
    from (
      select d.id as article_id,
             case
               when d.doc ilike all (v_pats) then
                 -- 子字串命中:基礎 1.0(一定排在只靠相似度命中的前面,相似度 < 1);標題也全部命中再加 1.0;出現次數(上限 50)當作小幅加分
                 1.0
                 + case when d.title ilike all (v_pats) then 1.0 else 0.0 end
                 + least(
                     coalesce((select sum((char_length(lower(d.doc)) - char_length(replace(lower(d.doc), lower(tok), ''))) / greatest(char_length(tok), 1)) from unnest(v_tokens) as tok), 0),
                     50
                   ) / 100.0
               else similarity(d.doc, v_query) -- 容錯的後備(錯字、英文詞形變化):整句相似度 >= 門檻才算
             end as score
      from (
        select a.id, a.title, a.title || ' ' || a.content_md as doc
        from public.articles a
        join visible v on v.article_id = a.id
      ) d
      where d.doc ilike all (v_pats) or similarity(d.doc, v_query) >= v_min
    ) h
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
select private.record_migration(15, 'search_keyword_substring');

commit;
