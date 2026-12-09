begin;

select private.assert_migration_next(14);

-- 票 16(mycr L1):save_article 加上 p_expected_updated_at(樂觀並行控制)。
-- 簽章改變,所以必須先刪舊的再建新的(只加一個帶預設值的參數的話,舊的 5 參數函式會與新的並存,PostgREST 的 RPC 解析會有歧義)。
-- 舊的 5 參數呼叫仍然可用(第 6 個參數有預設值 null = 不檢查)。授權與 0005 相同:先全部撤銷,再只給 authenticated;匿名沒有 EXECUTE,
-- 其餘由函式內的 private.is_owner() 把關。
drop function public.save_article(uuid, jsonb, uuid[], jsonb, text);

create function public.save_article(
  p_id              uuid  default null,
  p_fields          jsonb default null,
  p_tag_ids         uuid[] default null,
  p_chunks          jsonb default null,
  p_embedding_model text  default null,
  p_expected_updated_at timestamptz default null
)
returns public.articles
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  saved       public.articles;
  chunk_count integer;
  locked_at   timestamptz;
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

  -- 樂觀並行控制(mycr L1):呼叫端帶「它讀到的 updated_at」,與目前的不同 = 別的分頁 / 請求已經改過這篇。
  -- 鎖住文章列(for update)再比對,所以「檢查」與「寫入」之間沒有空窗;並行的第二個寫入會等第一個提交,然後看到新的 updated_at 而失敗。
  -- 錯誤碼 PT409:PostgREST 會把 PTxyz 當成自訂的 HTTP 狀態碼(409)。沒給期望值(null)= 不檢查(向下相容);建立文章(p_id 為 null)沒有舊版本可比,忽略。
  if p_id is not null and p_expected_updated_at is not null then
    select a.updated_at into locked_at from public.articles a where a.id = p_id for update;
    if not found then
      raise exception 'save_article: article not found' using errcode = '22023';
    end if;
    if locked_at is distinct from p_expected_updated_at then
      raise exception 'save_article: article changed since it was loaded (stale)' using errcode = 'PT409';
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
revoke all on function public.save_article(uuid, jsonb, uuid[], jsonb, text, timestamptz) from public, anon;
grant execute on function public.save_article(uuid, jsonb, uuid[], jsonb, text, timestamptz) to authenticated;

select private.record_migration(14, 'save_article_concurrency');

commit;
