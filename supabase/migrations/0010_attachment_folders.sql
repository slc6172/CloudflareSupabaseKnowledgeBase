begin;

do $$
begin
  if to_regclass('public.attachments') is null then
    raise exception '遷移 10 之前缺少遷移 9(attachments 資料表不存在),中止';
  end if;
end
$$;
select private.assert_migration_next(10);

-- 附件資料夾(票 10)。資料夾綁在單一篇文章底下(不是全站共用),擁有者建立 / 改名 / 刪除 / 指派。
create table public.attachment_folders (
  id uuid primary key default gen_random_uuid(),
  article_id uuid not null references public.articles (id) on delete cascade,
  name text not null,
  created_at timestamptz not null default now(),
  -- 1–100 字、無控制字元(與 src/shared/attachment-rules.ts 的資料夾名稱規則一致)
  constraint attachment_folders_name_check check (
    char_length(btrim(name)) between 1 and 100 and name !~ '[\u0001-\u001f\u007f-\u009f\u2028\u2029]'
  )
);
create index attachment_folders_article_idx on public.attachment_folders (article_id);
-- 同一篇文章內名稱不可重複(不分大小寫、忽略前後空白;與標籤的規則一致)
create unique index attachment_folders_article_name_key on public.attachment_folders (article_id, lower(btrim(name)));

-- 每篇文章最多 20 個資料夾。先鎖住文章列,序列化同一篇文章的並行新增(寫法同 0009 的附件上限)。
create function private.attachment_folders_guard_insert()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  existing integer;
begin
  perform 1 from public.articles where id = new.article_id for update;
  select count(*) into existing from public.attachment_folders where article_id = new.article_id;
  if existing >= 20 then
    raise exception 'attachment_folders: too many for article (max 20)' using errcode = '22023';
  end if;
  return new;
end;
$$;
revoke all on function private.attachment_folders_guard_insert() from public;
create trigger attachment_folders_guard_insert before insert on public.attachment_folders
  for each row execute function private.attachment_folders_guard_insert();

alter table public.attachment_folders enable row level security;
revoke all on table public.attachment_folders from public, anon, authenticated;
grant select on table public.attachment_folders to anon, authenticated;
grant insert, update, delete on table public.attachment_folders to authenticated;

-- 匿名與一般登入者:只讀得到「文章已發布」的資料夾(草稿的資料夾完全不可見);擁有者全部操作。
create policy attachment_folders_select_public on public.attachment_folders
  for select to anon, authenticated
  using (exists (
    select 1 from public.articles a where a.id = attachment_folders.article_id and a.status = 'published'
  ));
create policy attachment_folders_owner_all on public.attachment_folders
  for all to authenticated
  using (private.is_owner())
  with check (private.is_owner());

-- 附件所屬資料夾。on delete set null:刪除資料夾只解散分組,附件本身不受影響(它們回到「未分類」)。
-- 0009 的更新守衛只鎖身分欄位(文章、類型、物件鍵、網址、建立時間),folder_id 本來就可以改,不需要放寬。
alter table public.attachments
  add column folder_id uuid references public.attachment_folders (id) on delete set null;
create index attachments_folder_idx on public.attachments (folder_id) where folder_id is not null;

-- 資料夾必須與附件屬於同一篇文章(不用複合外鍵:它與 on delete set null 衝突,會把 article_id 也設成 null)。
create function private.attachments_guard_folder()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.folder_id is not null and not exists (
    select 1 from public.attachment_folders f where f.id = new.folder_id and f.article_id = new.article_id
  ) then
    -- 資料夾不存在由外鍵回報;存在但屬於別篇文章在這裡擋下
    if exists (select 1 from public.attachment_folders f where f.id = new.folder_id) then
      raise exception 'attachments: folder must belong to the same article' using errcode = '22023';
    end if;
  end if;
  return new;
end;
$$;
revoke all on function private.attachments_guard_folder() from public;
create trigger attachments_guard_folder before insert or update of folder_id on public.attachments
  for each row execute function private.attachments_guard_folder();

select private.record_migration(10, 'attachment_folders');

commit;
