begin;

do $$
begin
  if to_regprocedure('private.assert_migration_next(integer)') is null then
    raise exception '遷移 9 之前缺少遷移 1(帳本不存在),中止';
  end if;
  if to_regclass('storage.objects') is null or to_regclass('storage.buckets') is null then
    raise exception '找不到 Supabase Storage 的資料表(storage.objects / storage.buckets),中止';
  end if;
end
$$;
select private.assert_migration_next(9);

-- 附件(票 09)。檔案位元組放在私有 bucket「attachments」,這張表是它的目錄:誰可見、什麼狀態、顯示名稱。
-- 兩種列:檔案(type 是 code / photo / zip / md_file / office_doc / pdf / odf_doc,有 storage_path 與 file_size)
--         與連結(type = 'url',只有 url,沒有確認步驟,一律 ready)。
-- status:檔案先以 pending 建立(簽名上傳 URL 已發出,物件還沒確認),confirm 通過才變 ready;逾時未確認的 pending 由
--         purge_pending_attachments() 清掉。folder_id 等資料夾欄位屬於票 10,這裡不放。
create table public.attachments (
  id uuid primary key default gen_random_uuid(),
  article_id uuid not null references public.articles (id) on delete cascade,
  type text not null,
  file_name text not null,
  storage_path text,
  url text,
  file_size bigint,
  status text not null default 'ready',
  created_at timestamptz not null default now(),
  constraint attachments_type_check check (type in ('code', 'photo', 'zip', 'md_file', 'office_doc', 'pdf', 'odf_doc', 'url')),
  constraint attachments_status_check check (status in ('pending', 'ready')),
  -- 顯示用的原始檔名 / 連結名稱:1–255 字、無控制字元(與 src/shared/attachment-rules.ts 的 sanitizeFileName 一致)
  constraint attachments_file_name_check check (
    char_length(btrim(file_name)) between 1 and 255 and file_name !~ '[\u0001-\u001f\u007f-\u009f\u2028\u2029]'
  ),
  -- 兩種列的形狀互斥
  constraint attachments_shape_check check (
    (type = 'url' and url is not null and storage_path is null and file_size is null and status = 'ready')
    or (type <> 'url' and url is null and storage_path is not null and file_size is not null)
  ),
  constraint attachments_file_size_check check (file_size is null or file_size between 0 and 20971520),
  -- 物件鍵只能是「文章 id / 物件 id(.副檔名)」,而且文章 id 必須是這一列自己的文章(原始檔名絕不進路徑)
  constraint attachments_path_check check (
    storage_path is null or (
      storage_path ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\.[a-z0-9]{1,10})?$'
      and starts_with(storage_path, article_id::text || '/')
    )
  ),
  -- 外部連結只接受 http(s)、有主機、無內嵌帳密、無空白 / 控制字元、≤ 2048 字(與 parseAttachmentUrl 一致;伺服器絕不抓取它)
  constraint attachments_url_check check (
    url is null or (
      char_length(url) <= 2048
      and url ~* '^https?://[^/\\?#]'
      and url !~* '^https?://[^/?#]*@'
      and url !~ '[\u0001-\u0020\u007f-\u009f\u2028\u2029]'
    )
  ),
  constraint attachments_storage_path_key unique (storage_path)
);
create index attachments_article_idx on public.attachments (article_id, created_at);
create index attachments_pending_idx on public.attachments (created_at) where status = 'pending';

-- 每篇文章最多 50 個附件(含 pending 與連結):防止失控的 client 灌滿容量。
-- 先鎖住文章列,序列化同一篇文章的並行新增,否則兩個請求可能同時通過上限檢查。
create function private.attachments_guard_insert()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  existing integer;
begin
  perform 1 from public.articles where id = new.article_id for update;
  select count(*) into existing from public.attachments where article_id = new.article_id;
  if existing >= 50 then
    raise exception 'attachments: too many for article (max 50)' using errcode = '22023';
  end if;
  return new;
end;
$$;
revoke all on function private.attachments_guard_insert() from public;
create trigger attachments_guard_insert before insert on public.attachments
  for each row execute function private.attachments_guard_insert();

-- 更新規則:身分欄位(文章、類型、物件鍵、網址、建立時間)不可變;status 只能 pending → ready,不能退回。
-- 可以改的只有 file_size(確認時寫入實際大小)與 file_name(顯示名稱)。
create function private.attachments_guard_update()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.article_id is distinct from old.article_id
     or new.type is distinct from old.type
     or new.storage_path is distinct from old.storage_path
     or new.url is distinct from old.url
     or new.created_at is distinct from old.created_at then
    raise exception 'attachments: immutable column' using errcode = '22023';
  end if;
  if old.status = 'ready' and new.status = 'pending' then
    raise exception 'attachments: status cannot go back to pending' using errcode = '22023';
  end if;
  return new;
end;
$$;
revoke all on function private.attachments_guard_update() from public;
create trigger attachments_guard_update before update on public.attachments
  for each row execute function private.attachments_guard_update();

-- RLS:匿名與一般登入者只看得到「ready 且文章已發布」的附件;擁有者全部操作。
alter table public.attachments enable row level security;
revoke all on table public.attachments from public, anon, authenticated;
grant select on table public.attachments to anon, authenticated;
grant insert, update, delete on table public.attachments to authenticated;

create policy attachments_select_public on public.attachments
  for select to anon, authenticated
  using (status = 'ready' and exists (
    select 1 from public.articles a where a.id = attachments.article_id and a.status = 'published'
  ));
create policy attachments_owner_all on public.attachments
  for all to authenticated
  using (private.is_owner())
  with check (private.is_owner());

-- 私有 bucket:不公開;單檔 20 MiB(免費專案的全域上限是 50 MB,bucket 層只能更小);
-- 不限制 MIME——上傳端宣告的 Content-Type 不可信,而且 Worker 下載時完全由自己決定 Content-Type。
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('attachments', 'attachments', false, 20971520, null)
on conflict (id) do update set public = false, file_size_limit = 20971520, allowed_mime_types = null;

-- storage.objects 的政策(只管我們的 bucket,不影響其他 bucket)。
-- 擁有者:簽發簽名上傳 URL 需要 INSERT 權限(上傳本身用 token,不需要 RLS);讀 / 改 / 刪也只有擁有者。
create policy kb_attachments_objects_owner_all on storage.objects
  for all to authenticated
  using (bucket_id = 'attachments' and private.is_owner())
  with check (bucket_id = 'attachments' and private.is_owner());
-- 匿名與一般登入者:只讀得到「有對應 ready 附件列、而且文章已發布」的物件(Worker 串流時以訪客身分讀取,這裡是第二道防線)。
create policy kb_attachments_objects_public_read on storage.objects
  for select to anon, authenticated
  using (
    bucket_id = 'attachments'
    and exists (
      select 1
      from public.attachments a
      join public.articles ar on ar.id = a.article_id
      where a.storage_path = objects.name and a.status = 'ready' and ar.status = 'published'
    )
  );

-- 清掉逾時未確認的 pending 附件列,回傳它們的 storage_path(讓呼叫端順手刪 Storage 物件;
-- 刪不到的殘留物件由票 14 的維運函式對帳清理)。門檻參數必填、沒有預設值。
-- 只有 service_role / 管理員可呼叫(pg_cron 以管理員身分執行,Edge Function 用 service_role)。
create function public.purge_pending_attachments(p_ttl_hours integer)
returns text[]
language plpgsql
set search_path = public
as $$
declare
  purged text[];
begin
  if p_ttl_hours is null or p_ttl_hours not between 1 and 720 then
    raise exception 'purge_pending_attachments: ttl_hours must be between 1 and 720' using errcode = '22023';
  end if;
  with gone as (
    delete from public.attachments
    where status = 'pending' and created_at < now() - make_interval(hours => p_ttl_hours)
    returning storage_path
  )
  select coalesce(array_agg(storage_path order by storage_path), '{}'::text[]) into purged from gone;
  return purged;
end;
$$;
revoke all on function public.purge_pending_attachments(integer) from public, anon, authenticated;
grant execute on function public.purge_pending_attachments(integer) to service_role;

-- 排程(選用):每小時清一次 2 小時前的 pending(2 小時 = 簽名上傳 URL 的有效期,超過就不可能再上傳完成;票 09 的 PENDING_ATTACHMENT_TTL_HOURS 預設值)。pg_cron 可用才排;不可用或建立失敗都只發警告,不讓遷移失敗——
-- 清理函式本身不依賴 pg_cron(票 14 的維運函式也能呼叫)。
-- 查證(2026-11-11,Supabase 官方文件 / Context7):文件有說明 pg_cron 的安裝與 cron.schedule 用法,但沒有說明免費方案的限制或可用性
-- (文件未說明),所以不假設它可用:不可用時只發警告、清理函式照常可用;排程是否生效列為擁有者待辦。
do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    begin
      create extension if not exists pg_cron;
      perform cron.schedule('kb-purge-pending-attachments', '17 * * * *', 'select public.purge_pending_attachments(2)');
    exception when others then
      raise warning '附件 pending 清理排程沒有建立(%):請手動啟用 pg_cron,或由維運函式呼叫 purge_pending_attachments()', sqlerrm;
    end;
  else
    raise notice 'pg_cron 不可用:略過附件 pending 清理排程(清理函式仍可由維運函式呼叫)';
  end if;
end
$$;

select private.record_migration(9, 'attachments');

commit;
