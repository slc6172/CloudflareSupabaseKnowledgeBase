begin;

select private.assert_migration_next(16);

-- 容量管理(票 17)。用量頁的「容量」區塊呼叫這兩個函式(Worker 的 GET /api/admin/capacity 與 /api/admin/capacity/attachments)。
-- 兩個都是 SECURITY DEFINER(要讀不對前端角色開放的 storage.objects 與系統資料表大小),授權靠函式內第一行的 is_owner();
-- 與 0005 / 0012 相同:先撤銷 PUBLIC 與 anon,再只給 authenticated(非擁有者的登入者會被函式內的檢查擋下)。
-- 只讀,不改任何資料。刪除附件走既有的 DELETE /api/attachments/:id 與批次刪除路由,不在資料庫函式裡。

-- 資料庫與 Storage 的用量摘要。
--   db_bytes      pg_database_size(整個資料庫,含 auth / storage 等系統 schema;與 Supabase 計量可能有些許出入,所以介面標示「約」)
--   public_bytes  public 內所有資料表(含索引與 TOAST)的總大小;other_bytes = db_bytes − public_bytes
--   relations     public 資料表依總大小由大到小的前 10 名:total = table + index(table 含 TOAST)
--   storage       只看 attachments bucket,以 storage.objects 的實際物件大小為準(metadata.size;缺少或不是整數 → 0 位元組但仍計筆數),分三塊:
--                 ready(目錄列是 ready)、pending(目錄列是 pending)、orphan(物件存在、沒有目錄列)。別的 bucket 完全不計。
create function public.capacity_summary()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, extensions
as $$
declare
  v_db      bigint;
  v_public  bigint;
  v_rel     jsonb;
  v_storage jsonb;
begin
  if not private.is_owner() then
    raise exception 'capacity_summary: not authorized' using errcode = '42501';
  end if;

  v_db := pg_database_size(current_database());

  select coalesce(sum(pg_total_relation_size(c.oid)), 0)::bigint into v_public
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relkind = 'r';

  select coalesce(jsonb_agg(
           jsonb_build_object('name', t.name, 'total_bytes', t.total, 'table_bytes', t.total - t.idx, 'index_bytes', t.idx)
           order by t.total desc, t.name
         ), '[]'::jsonb)
    into v_rel
    from (
      select c.relname::text as name,
             pg_total_relation_size(c.oid) as total,
             pg_indexes_size(c.oid) as idx
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind = 'r'
       order by pg_total_relation_size(c.oid) desc, c.relname
       limit 10
    ) t;

  with obj as (
    select o.name,
           case when (o.metadata ->> 'size') ~ '^[0-9]{1,15}$' then (o.metadata ->> 'size')::bigint else 0 end as bytes
      from storage.objects o
     where o.bucket_id = 'attachments'
  ),
  classified as (
    select obj.bytes,
           case when a.id is null then 'orphan' when a.status = 'pending' then 'pending' else 'ready' end as kind
      from obj
      left join public.attachments a on a.storage_path = obj.name
  )
  select jsonb_build_object(
           'ready_bytes',   coalesce(sum(bytes) filter (where kind = 'ready'), 0)::bigint,
           'ready_count',   count(*) filter (where kind = 'ready'),
           'pending_bytes', coalesce(sum(bytes) filter (where kind = 'pending'), 0)::bigint,
           'pending_count', count(*) filter (where kind = 'pending'),
           'orphan_bytes',  coalesce(sum(bytes) filter (where kind = 'orphan'), 0)::bigint,
           'orphan_count',  count(*) filter (where kind = 'orphan')
         )
    into v_storage
    from classified;

  return jsonb_build_object(
    'db_bytes', v_db,
    'public_bytes', v_public,
    'other_bytes', greatest(v_db - v_public, 0),
    'relations', v_rel,
    'storage', v_storage
  );
end;
$$;

revoke all on function public.capacity_summary() from public, anon;
grant execute on function public.capacity_summary() to authenticated;

-- 大檔排行(只含 ready 的檔案列:pending 沒有確定的大小、外部連結沒有大小)。
--   p_group 'file'    依單檔大小由大到小(同大小以附件 id 由小到大):附件 id、所屬文章 id / 標題 / 狀態、類型、檔名、大小、建立時間、possible_duplicate
--   p_group 'article' 依文章的附件總大小由大到小(同大小以文章 id 由小到大):文章 id / 標題 / 狀態、file_count、total_bytes
--   篩選(先套用到檔案、再彙總):p_type(不含 url)、p_min_bytes(含;null 或負數 = 0)、p_article_status、p_article_id
--   p_limit 夾在 1–50(null = 50)。
--   possible_duplicate:同檔名(不分大小寫)且同大小——**推測,不是內容雜湊**;在所有 ready 檔案列上判斷,不受篩選與上限影響。
create function public.capacity_top_attachments(
  p_group          text   default 'file',
  p_type           text   default null,
  p_min_bytes      bigint default 0,
  p_article_status text   default null,
  p_limit          integer default 50,
  p_article_id     uuid   default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, extensions
as $$
declare
  v_group text   := coalesce(p_group, 'file');
  v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 50);
  v_min   bigint := greatest(coalesce(p_min_bytes, 0), 0);
  v_out   jsonb;
begin
  if not private.is_owner() then
    raise exception 'capacity_top_attachments: not authorized' using errcode = '42501';
  end if;
  if v_group not in ('file', 'article') then
    raise exception 'capacity_top_attachments: invalid group' using errcode = '22023';
  end if;
  if p_type is not null and p_type not in ('code', 'photo', 'zip', 'md_file', 'office_doc', 'pdf', 'odf_doc') then
    raise exception 'capacity_top_attachments: invalid type' using errcode = '22023';
  end if;
  if p_article_status is not null and p_article_status not in ('draft', 'published') then
    raise exception 'capacity_top_attachments: invalid article status' using errcode = '22023';
  end if;

  if v_group = 'file' then
    select coalesce(jsonb_agg(x.j order by x.file_size desc, x.id), '[]'::jsonb)
      into v_out
      from (
        with files as (
          select a.id, a.article_id, a.type, a.file_name, a.file_size, a.created_at,
                 (count(*) over (partition by lower(a.file_name), a.file_size)) > 1 as dup
            from public.attachments a
           where a.type <> 'url' and a.status = 'ready' and a.storage_path is not null and a.file_size is not null
        )
        select f.id, f.file_size,
               jsonb_build_object(
                 'attachment_id', f.id,
                 'article_id', f.article_id,
                 'article_title', ar.title,
                 'article_status', ar.status,
                 'type', f.type,
                 'file_name', f.file_name,
                 'file_size', f.file_size,
                 'created_at', f.created_at,
                 'possible_duplicate', f.dup
               ) as j
          from files f
          join public.articles ar on ar.id = f.article_id
         where f.file_size >= v_min
           and (p_type is null or f.type = p_type)
           and (p_article_status is null or ar.status = p_article_status)
           and (p_article_id is null or f.article_id = p_article_id)
         order by f.file_size desc, f.id
         limit v_limit
      ) x;
  else
    select coalesce(jsonb_agg(x.j order by x.total desc, x.article_id), '[]'::jsonb)
      into v_out
      from (
        select f.article_id,
               sum(f.file_size)::bigint as total,
               jsonb_build_object(
                 'article_id', f.article_id,
                 'article_title', ar.title,
                 'article_status', ar.status,
                 'file_count', count(*),
                 'total_bytes', sum(f.file_size)::bigint
               ) as j
          from public.attachments f
          join public.articles ar on ar.id = f.article_id
         where f.type <> 'url' and f.status = 'ready' and f.storage_path is not null and f.file_size is not null
           and f.file_size >= v_min
           and (p_type is null or f.type = p_type)
           and (p_article_status is null or ar.status = p_article_status)
           and (p_article_id is null or f.article_id = p_article_id)
         group by f.article_id, ar.title, ar.status
         order by sum(f.file_size) desc, f.article_id
         limit v_limit
      ) x;
  end if;

  return v_out;
end;
$$;

revoke all on function public.capacity_top_attachments(text, text, bigint, text, integer, uuid) from public, anon;
grant execute on function public.capacity_top_attachments(text, text, bigint, text, integer, uuid) to authenticated;

select private.record_migration(16, 'capacity_admin');

commit;
