begin;

do $$
begin
  if to_regprocedure('private.assert_migration_next(integer)') is null then
    raise exception '遷移 7 之前缺少遷移 1(帳本不存在),中止';
  end if;
end
$$;
select private.assert_migration_next(7);

-- 分類(最多 2 層)的約束放在觸發器:對「任何寫入路徑」生效(直接寫表、RPC、SQL Editor 都一樣),RLS 的擁有者政策是另一道防線。
-- - 父分類必須是大分類(沒有 parent_id);有子分類的分類不能再掛到別人底下;不能掛在自己底下
--   (搬到自己的子孫也會因為「父分類必須是大分類」被拒絕,所以兩層結構下不可能出現環)
-- - 名稱修掉前後空白,1–100 字
-- - 刪除有子分類的分類 → 拒絕(原本的外鍵會讓子分類悄悄變成大分類);有文章 → 允許,文章變成未分類(外鍵 set null)
-- 業務錯誤一律用 errcode 22023:PostgREST 對應 HTTP 400(其他 P0* 會變成 500,例如 P0002)。
create function private.categories_guard()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  parent_row public.categories;
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from public.categories c where c.parent_id = old.id) then
      raise exception '請先移動或刪除子分類' using errcode = '22023';
    end if;
    return old;
  end if;

  new.name := btrim(new.name);
  if new.name = '' or char_length(new.name) > 100 then
    raise exception '分類名稱必須是 1–100 字' using errcode = '22023';
  end if;

  if new.parent_id is not null then
    if new.parent_id = new.id then
      raise exception '分類不能是自己的子分類' using errcode = '22023';
    end if;
    select * into parent_row from public.categories where id = new.parent_id;
    -- 父分類不存在:交給外鍵報錯(23503)
    if found and parent_row.parent_id is not null then
      raise exception '分類最多只能有 2 層' using errcode = '22023';
    end if;
    if tg_op = 'UPDATE' and exists (select 1 from public.categories c where c.parent_id = new.id) then
      raise exception '分類最多只能有 2 層(它底下還有子分類,請先移動它們)' using errcode = '22023';
    end if;
  end if;
  return new;
end;
$$;

revoke all on function private.categories_guard() from public;

create trigger categories_guard
  before insert or update or delete on public.categories
  for each row execute function private.categories_guard();

-- 標籤:名稱修掉前後空白,1–50 字,不分大小寫唯一(React 與 react 不能並存)
create function private.tags_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.name := btrim(new.name);
  if new.name = '' or char_length(new.name) > 50 then
    raise exception '標籤名稱必須是 1–50 字' using errcode = '22023';
  end if;
  return new;
end;
$$;

revoke all on function private.tags_guard() from public;

create trigger tags_guard
  before insert or update on public.tags
  for each row execute function private.tags_guard();

create unique index tags_name_lower_key on public.tags (lower(name));

-- 合併標籤:把來源標籤的文章(含草稿)全部掛到目標標籤上(兩者都有的文章只留一筆關聯),然後刪除來源標籤;單一交易。
-- 不動文章本身(updated_at 不變)。SECURITY DEFINER:第一行就檢查 private.is_owner();anon 沒有 EXECUTE。
-- 業務錯誤用 22023(PostgREST → 400);原專案用的 P0002 在 PostgREST 會變成 500,所以不用。
create function public.merge_tags(p_source uuid, p_target uuid)
returns public.tags
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  target_row public.tags;
begin
  if not private.is_owner() then
    raise exception 'merge_tags: not authorized' using errcode = '42501';
  end if;
  if p_source is null or p_target is null or p_source = p_target then
    raise exception 'merge_tags: source and target must differ' using errcode = '22023';
  end if;
  if not exists (select 1 from public.tags where id = p_source) then
    raise exception 'merge_tags: source tag not found' using errcode = '22023';
  end if;
  select * into target_row from public.tags where id = p_target;
  if not found then
    raise exception 'merge_tags: target tag not found' using errcode = '22023';
  end if;

  insert into public.article_tags (article_id, tag_id)
  select article_id, p_target from public.article_tags where tag_id = p_source
  on conflict do nothing;
  delete from public.tags where id = p_source; -- article_tags 的來源列隨 on delete cascade 一起刪除

  return target_row;
end;
$$;

revoke all on function public.merge_tags(uuid, uuid) from public, anon;
grant execute on function public.merge_tags(uuid, uuid) to authenticated;

-- ---------------- 批次文章操作 ----------------
-- 三個 RPC 共通:SECURITY DEFINER,第一行就檢查 private.is_owner()(anon 沒有 EXECUTE);一次最多 100 篇(id 去重);
-- 任何一個 id(或分類、標籤)不存在 → 整批回滾,不會有「改了一半」;業務錯誤用 22023(PostgREST → 400)。
create function private.batch_article_ids(p_ids uuid[])
returns uuid[]
language plpgsql
set search_path = public
as $$
declare
  ids uuid[];
begin
  if p_ids is null or exists (select 1 from unnest(p_ids) as i where i is null) then
    raise exception 'batch: ids required (1–100)' using errcode = '22023';
  end if;
  select coalesce(array_agg(distinct i), '{}') into ids from unnest(p_ids) as i;
  if cardinality(ids) < 1 or cardinality(ids) > 100 then
    raise exception 'batch: ids required (1–100)' using errcode = '22023';
  end if;
  if exists (select 1 from unnest(ids) as i where not exists (select 1 from public.articles a where a.id = i)) then
    raise exception 'batch: article not found' using errcode = '22023';
  end if;
  return ids;
end;
$$;
revoke all on function private.batch_article_ids(uuid[]) from public;

-- 刪除文章(含草稿);標籤關聯與段落隨外鍵 on delete cascade 一起刪除;回傳刪除的篇數
create function public.batch_delete_articles(p_ids uuid[])
returns integer
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  ids uuid[];
  n integer;
begin
  if not private.is_owner() then
    raise exception 'batch_delete_articles: not authorized' using errcode = '42501';
  end if;
  ids := private.batch_article_ids(p_ids);
  delete from public.articles where id = any(ids);
  get diagnostics n = row_count;
  return n;
end;
$$;
revoke all on function public.batch_delete_articles(uuid[]) from public, anon;
grant execute on function public.batch_delete_articles(uuid[]) to authenticated;

-- 設定分類(p_category_id 為 null = 未分類);會更新 updated_at(與單篇改分類一致);回傳篇數
create function public.batch_set_category(p_ids uuid[], p_category_id uuid)
returns integer
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  ids uuid[];
  n integer;
begin
  if not private.is_owner() then
    raise exception 'batch_set_category: not authorized' using errcode = '42501';
  end if;
  ids := private.batch_article_ids(p_ids);
  if p_category_id is not null and not exists (select 1 from public.categories where id = p_category_id) then
    raise exception 'batch: category not found' using errcode = '22023';
  end if;
  update public.articles set category_id = p_category_id where id = any(ids);
  get diagnostics n = row_count;
  return n;
end;
$$;
revoke all on function public.batch_set_category(uuid[], uuid) from public, anon;
grant execute on function public.batch_set_category(uuid[], uuid) to authenticated;

-- 加上標籤(已有的關聯略過;標籤最多 20 個);只動 article_tags,不更新文章的 updated_at;回傳「新增的關聯數」
create function public.batch_add_tags(p_ids uuid[], p_tag_ids uuid[])
returns integer
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  ids uuid[];
  tag_ids uuid[];
  n integer;
begin
  if not private.is_owner() then
    raise exception 'batch_add_tags: not authorized' using errcode = '42501';
  end if;
  ids := private.batch_article_ids(p_ids);
  if p_tag_ids is null or exists (select 1 from unnest(p_tag_ids) as t where t is null) then
    raise exception 'batch: tag ids required (1–20)' using errcode = '22023';
  end if;
  select coalesce(array_agg(distinct t), '{}') into tag_ids from unnest(p_tag_ids) as t;
  if cardinality(tag_ids) < 1 or cardinality(tag_ids) > 20 then
    raise exception 'batch: tag ids required (1–20)' using errcode = '22023';
  end if;
  if exists (select 1 from unnest(tag_ids) as t where not exists (select 1 from public.tags g where g.id = t)) then
    raise exception 'batch: tag not found' using errcode = '22023';
  end if;
  insert into public.article_tags (article_id, tag_id)
  select a, t from unnest(ids) as a cross join unnest(tag_ids) as t
  on conflict do nothing;
  get diagnostics n = row_count;
  return n;
end;
$$;
revoke all on function public.batch_add_tags(uuid[], uuid[]) from public, anon;
grant execute on function public.batch_add_tags(uuid[], uuid[]) to authenticated;

select private.record_migration(7, 'taxonomy');

commit;
