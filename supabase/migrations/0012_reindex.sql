begin;

do $$
begin
  if to_regprocedure('public.hybrid_search_articles(text, extensions.vector, double precision, double precision, integer, uuid[], boolean, integer)') is null then
    raise exception '遷移 12 之前缺少遷移 11(8 參數的 hybrid_search_articles 不存在),中止';
  end if;
end
$$;
select private.assert_migration_next(12);

-- 重建向量(票 13)。Worker 的 POST /api/admin/reindex 分批呼叫;重建在 Worker 內執行(spec 補充 S1),所以這裡只提供「找出待重建的文章」與「寫回段落」。
-- 待重建 = 已發布,且(沒有任何段落,或有任一段的 embedding_model 與目前模型不同)。草稿不嵌入(與 save_article 的規則一致),所以不在清單內。
-- SECURITY DEFINER:article_chunks 沒有任何前端角色的權限;授權靠函式內第一行的 is_owner()。
create function public.articles_needing_reindex(
  p_model text,
  p_limit integer default 20,
  p_after uuid    default null
)
returns table (id uuid, title text, content_md text, updated_at timestamptz)
language plpgsql
stable
security definer
set search_path = public, extensions
as $$
begin
  if not private.is_owner() then
    raise exception 'articles_needing_reindex: not authorized' using errcode = '42501';
  end if;
  return query
  select a.id, a.title, a.content_md, a.updated_at
    from public.articles a
   where a.status = 'published'
     and (p_after is null or a.id > p_after)
     and (
       not exists (select 1 from public.article_chunks c where c.article_id = a.id)
       or exists (select 1 from public.article_chunks c where c.article_id = a.id and c.embedding_model <> p_model)
     )
   order by a.id
   limit p_limit;
end;
$$;

revoke all on function public.articles_needing_reindex(text, integer, uuid) from public, anon;
grant execute on function public.articles_needing_reindex(text, integer, uuid) to authenticated;

-- 待重建筆數(用量頁顯示)。條件與 articles_needing_reindex 相同(不分頁)。
create function public.count_articles_needing_reindex(p_model text)
returns integer
language plpgsql
stable
security definer
set search_path = public, extensions
as $$
declare
  n integer;
begin
  if not private.is_owner() then
    raise exception 'count_articles_needing_reindex: not authorized' using errcode = '42501';
  end if;
  select count(*)::integer into n
    from public.articles a
   where a.status = 'published'
     and (
       not exists (select 1 from public.article_chunks c where c.article_id = a.id)
       or exists (select 1 from public.article_chunks c where c.article_id = a.id and c.embedding_model <> p_model)
     );
  return n;
end;
$$;

revoke all on function public.count_articles_needing_reindex(text) from public, anon;
grant execute on function public.count_articles_needing_reindex(text) to authenticated;

-- 單篇寫回段落(重建用),單一交易:整批取代該篇的段落,不碰 articles 的任何欄位(所以 updated_at 不變、不在列表洗版)。
-- 競態保護:p_expected_updated_at 是 Worker 讀文章當下的 updated_at;重建(嵌入要幾秒)期間若擁有者改過文章,
-- 舊內文算出的向量不能蓋掉新的(save_article 已經用新內容重算過段落)→ 不寫入、回 false。
create function public.replace_article_chunks(
  p_article_id          uuid,
  p_expected_updated_at timestamptz,
  p_chunks              jsonb,
  p_model               text
)
returns boolean
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  current_row public.articles;
begin
  if not private.is_owner() then
    raise exception 'replace_article_chunks: not authorized' using errcode = '42501';
  end if;

  -- 段落至少一段(沒有段落的已發布文章會永遠待重建)、最多 40 段(與 save_article 一致)
  if p_chunks is null or jsonb_typeof(p_chunks) <> 'array' or jsonb_array_length(p_chunks) = 0 then
    raise exception 'replace_article_chunks: chunks must be a non-empty json array' using errcode = '22023';
  end if;
  if jsonb_array_length(p_chunks) > 40 then
    raise exception 'replace_article_chunks: too many chunks (max 40)' using errcode = '54000';
  end if;
  if p_model is null or p_model = '' then
    raise exception 'replace_article_chunks: embedding_model required' using errcode = '22023';
  end if;

  select * into current_row from public.articles a where a.id = p_article_id for update;
  if not found then
    raise exception 'replace_article_chunks: article not found' using errcode = '22023';
  end if;
  -- 草稿不嵌入;期間被改過 → 不寫(那次儲存已用新內容重算段落)
  if current_row.status <> 'published' or current_row.updated_at is distinct from p_expected_updated_at then
    return false;
  end if;

  delete from public.article_chunks where article_id = p_article_id;
  insert into public.article_chunks (article_id, chunk_index, content, embedding, embedding_model)
  select p_article_id,
         (ord - 1)::integer,
         elem ->> 'content',
         (elem ->> 'embedding')::extensions.vector(1024),
         p_model
    from jsonb_array_elements(p_chunks) with ordinality as c(elem, ord);
  return true;
end;
$$;

revoke all on function public.replace_article_chunks(uuid, timestamptz, jsonb, text) from public, anon;
grant execute on function public.replace_article_chunks(uuid, timestamptz, jsonb, text) to authenticated;

select private.record_migration(12, 'reindex');

commit;
