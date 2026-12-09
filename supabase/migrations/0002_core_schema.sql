begin;

-- 守門:缺前序時給明確錯誤(前序都不存在時帳本函式還沒建立,所以先內嵌檢查),再由帳本函式檢查重貼與跳號。
do $$
begin
  if to_regprocedure('private.assert_migration_next(integer)') is null then
    raise exception '遷移 2 之前缺少遷移 1(帳本不存在),中止';
  end if;
end
$$;
select private.assert_migration_next(2);

-- 分類(2 層:parent_id 為 null = 大分類,非 null = 子分類;層數由應用層限制,資料庫天生支援更多層)
create table public.categories (
  id         uuid primary key default gen_random_uuid(),
  name       text not null,
  parent_id  uuid references public.categories(id) on delete set null,
  created_at timestamptz not null default now()
);
create index on public.categories (parent_id);

create table public.tags (
  id         uuid primary key default gen_random_uuid(),
  name       text not null unique,
  created_at timestamptz not null default now()
);

-- 文章。status 只有 draft / published;草稿預設不對匿名可見(見下方 RLS)。
create table public.articles (
  id          uuid primary key default gen_random_uuid(),
  title       text not null,
  content_md  text not null,
  category_id uuid references public.categories(id) on delete set null,
  status      text not null default 'draft' check (status in ('draft', 'published')),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index on public.articles (category_id);

create table public.article_tags (
  article_id uuid not null references public.articles(id) on delete cascade,
  tag_id     uuid not null references public.tags(id) on delete cascade,
  primary key (article_id, tag_id)
);
create index on public.article_tags (tag_id);

-- 擁有者:整個系統只有一位。單列表,以 singleton 欄位的唯一約束強制「最多一列」。
create table public.app_owner (
  user_id   uuid primary key references auth.users(id) on delete cascade,
  singleton boolean not null default true unique check (singleton)
);

alter table public.categories   enable row level security;
alter table public.tags         enable row level security;
alter table public.articles     enable row level security;
alter table public.article_tags enable row level security;
alter table public.app_owner    enable row level security;

-- 授權一律明確:先全部收回(Supabase 預設會把全部權限給 anon / authenticated),再逐表只給需要的角色。
revoke all on table public.categories, public.tags, public.articles, public.article_tags, public.app_owner
  from anon, authenticated;

-- updated_at 自動更新
create function private.touch_updated_at()
returns trigger
language plpgsql
set search_path = public, extensions
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;
revoke all on function private.touch_updated_at() from public;

create trigger articles_touch_updated_at
  before update on public.articles
  for each row execute function private.touch_updated_at();

-- 目前登入者是不是擁有者。SECURITY DEFINER:呼叫者本身讀不到 app_owner,必須以函式擁有者身分查詢。
create function private.is_owner()
returns boolean
language sql
stable
security definer
set search_path = public, extensions
as $$
  select exists (select 1 from public.app_owner where user_id = auth.uid())
$$;
revoke all on function private.is_owner() from public;
grant execute on function private.is_owner() to anon, authenticated;

-- articles:匿名與一般登入者只能讀已發布;擁有者全部操作。
grant select on table public.articles to anon, authenticated;
grant insert, update, delete on table public.articles to authenticated;

create policy articles_select_published on public.articles
  for select to anon, authenticated
  using (status = 'published');

create policy articles_owner_all on public.articles
  for all to authenticated
  using (private.is_owner())
  with check (private.is_owner());

-- categories / tags:所有人可讀;只有擁有者可寫。
grant select on table public.categories, public.tags to anon, authenticated;
grant insert, update, delete on table public.categories, public.tags to authenticated;

create policy categories_select on public.categories for select to anon, authenticated using (true);
create policy categories_owner_all on public.categories
  for all to authenticated using (private.is_owner()) with check (private.is_owner());

create policy tags_select on public.tags for select to anon, authenticated using (true);
create policy tags_owner_all on public.tags
  for all to authenticated using (private.is_owner()) with check (private.is_owner());

-- article_tags:匿名與一般登入者只看得到「屬於已發布文章」的關聯(草稿的標籤不外洩);擁有者全部操作。
grant select on table public.article_tags to anon, authenticated;
grant insert, update, delete on table public.article_tags to authenticated;

create policy article_tags_select_published on public.article_tags
  for select to anon, authenticated
  using (exists (
    select 1 from public.articles a
    where a.id = article_tags.article_id and a.status = 'published'
  ));
create policy article_tags_owner_all on public.article_tags
  for all to authenticated using (private.is_owner()) with check (private.is_owner());

-- app_owner:匿名沒有任何權限;擁有者唯讀(一般登入者讀得到 0 列,擁有者身分不外洩)。寫入只能由啟動腳本以 postgres 身分進行。
grant select on table public.app_owner to authenticated;
create policy app_owner_owner_read on public.app_owner
  for select to authenticated
  using (private.is_owner());

select private.record_migration(2, 'core_schema');

commit;
