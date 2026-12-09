begin;

do $$
begin
  if to_regprocedure('private.assert_migration_next(integer)') is null then
    raise exception '遷移 5 之前缺少遷移 1(帳本不存在),中止';
  end if;
end
$$;
select private.assert_migration_next(5);

-- 文章段落與段落向量(語意搜尋與相關文章的檢索單位;票 06 使用)。
-- - 存段落「文字」而不是在 content_md 裡的起訖位置:JavaScript 與 PostgreSQL 計算字元位置的方式不同(代理對、表情符號會對不齊)。
-- - embedding_model 記錄這段向量是哪個模型產生的;換模型後,重建工具靠它找出待重建的文章。
-- - 維度 1024 = EMBEDDING_DIMENSIONS(src/worker/embedding/constants.ts);換維度的模型需要新的遷移。
-- - 沒有任何 policy、也不授權給前端角色:直接存取一律拒絕(permission denied),只能經 SECURITY DEFINER 的 RPC。
create table public.article_chunks (
  id              uuid primary key default gen_random_uuid(),
  article_id      uuid not null references public.articles(id) on delete cascade,
  chunk_index     integer not null check (chunk_index >= 0),
  content         text not null,
  embedding       extensions.vector(1024) not null,
  embedding_model text not null check (embedding_model <> ''),
  created_at      timestamptz not null default now(),
  unique (article_id, chunk_index)
);
alter table public.article_chunks enable row level security;
revoke all on table public.article_chunks from public, anon, authenticated;

-- 原子寫入:建立 / 更新文章欄位、狀態、整批取代段落、整組取代標籤——單一交易。
-- SECURITY DEFINER:article_chunks 依設計沒有任何 policy(前端角色直接存取一律拒絕),只能經 RPC 寫入;
-- 所以授權完全靠函式內的檢查:第一行就檢查 private.is_owner()(Worker 另有 owner 存取等級,是第二道防線)。
create function public.save_article(
  p_id              uuid  default null,
  p_fields          jsonb default null,
  p_tag_ids         uuid[] default null,
  p_chunks          jsonb default null,
  p_embedding_model text  default null
)
returns public.articles
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  saved       public.articles;
  chunk_count integer;
begin
  if not private.is_owner() then
    raise exception 'save_article: not authorized' using errcode = '42501';
  end if;

  if p_fields is not null and (p_fields ? 'status')
     and (p_fields ->> 'status') not in ('draft', 'published') then
    raise exception 'save_article: invalid status' using errcode = '22023';
  end if;

  if p_chunks is not null then
    if jsonb_typeof(p_chunks) <> 'array' then
      raise exception 'save_article: chunks must be a json array' using errcode = '22023';
    end if;
    chunk_count := jsonb_array_length(p_chunks);
    if chunk_count > 40 then
      raise exception 'save_article: too many chunks (max 40)' using errcode = '54000';
    end if;
    if p_embedding_model is null or p_embedding_model = '' then
      raise exception 'save_article: embedding_model required when chunks are given' using errcode = '22023';
    end if;
  end if;

  if p_id is null then
    if p_fields is null or not (p_fields ? 'title') then
      raise exception 'save_article: title required for create' using errcode = '22023';
    end if;
    insert into public.articles (title, content_md, category_id, status)
    values (
      p_fields ->> 'title',
      coalesce(p_fields ->> 'content_md', ''),
      nullif(p_fields ->> 'category_id', '')::uuid,
      coalesce(p_fields ->> 'status', 'draft')
    )
    returning * into saved;
  elsif p_fields is not null then
    update public.articles
       set title       = case when p_fields ? 'title'       then p_fields ->> 'title'       else title end,
           content_md  = case when p_fields ? 'content_md'  then p_fields ->> 'content_md'  else content_md end,
           category_id = case when p_fields ? 'category_id' then nullif(p_fields ->> 'category_id', '')::uuid else category_id end,
           status      = case when p_fields ? 'status'      then p_fields ->> 'status'      else status end
     where id = p_id
     returning * into saved;
    if not found then
      raise exception 'save_article: article not found' using errcode = '22023';
    end if;
  else
    -- 不帶欄位:不 update articles,所以不會觸發 updated_at(只改標籤 / 只重建段落不會讓文章在列表裡跳到最前面)
    select * into saved from public.articles where id = p_id;
    if not found then
      raise exception 'save_article: article not found' using errcode = '22023';
    end if;
  end if;

  if p_tag_ids is not null then
    delete from public.article_tags
     where article_id = saved.id and tag_id <> all (p_tag_ids);
    insert into public.article_tags (article_id, tag_id)
    select saved.id, t from unnest(p_tag_ids) as t
    on conflict do nothing;
  end if;

  if p_chunks is not null then
    delete from public.article_chunks where article_id = saved.id;
    insert into public.article_chunks (article_id, chunk_index, content, embedding, embedding_model)
    select saved.id,
           (ord - 1)::integer,
           elem ->> 'content',
           (elem ->> 'embedding')::extensions.vector(1024),
           p_embedding_model
      from jsonb_array_elements(p_chunks) with ordinality as c(elem, ord);
  end if;

  return saved;
end;
$$;

revoke all on function public.save_article(uuid, jsonb, uuid[], jsonb, text) from public, anon;
grant execute on function public.save_article(uuid, jsonb, uuid[], jsonb, text) to authenticated;

select private.record_migration(5, 'article_write');

commit;
