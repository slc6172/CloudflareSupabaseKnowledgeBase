begin;

-- 第 1 份遷移的守門(此時帳本還不存在,所以內嵌檢查):帳本已存在代表本份已套用過,中止。
do $$
begin
  if to_regclass('private.schema_migrations') is not null then
    raise exception '遷移 1 已套用,中止(重貼同一份不會有任何效果)';
  end if;
end
$$;

-- 擴充功能一律放 extensions schema(Supabase 慣例;型別與運算子類別使用時要全限定,例如 extensions.vector)。
create schema if not exists extensions;
create extension if not exists vector with schema extensions;
create extension if not exists pg_trgm with schema extensions;

-- 不對 Data API 公開的輔助物件放 private schema;anon / authenticated 沒有它的 USAGE。
create schema if not exists private;

-- 遷移帳本。每份遷移「開頭」呼叫 assert_migration_next 守門、「結尾」呼叫 record_migration 記錄:
-- 守門讓重貼、跳號、缺前序在動任何東西之前就中止;記錄放最後,所以中途失敗(整份回滾)不會讓帳本超前現實。
create table private.schema_migrations (
  version    integer primary key check (version > 0),
  name       text not null,
  applied_at timestamptz not null default now()
);
alter table private.schema_migrations enable row level security;
revoke all on table private.schema_migrations from public, anon, authenticated;

create function private.assert_migration_next(p_version integer)
returns void
language plpgsql
stable
set search_path = public, extensions
as $$
declare
  current_version integer;
begin
  select coalesce(max(version), 0) into current_version from private.schema_migrations;
  if p_version <= current_version then
    raise exception '遷移 % 已套用(目前版本 %),中止', p_version, current_version;
  end if;
  if p_version <> current_version + 1 then
    raise exception '遷移 % 之前缺少遷移 %(目前版本 %),中止', p_version, current_version + 1, current_version;
  end if;
end;
$$;
revoke all on function private.assert_migration_next(integer) from public;

create function private.record_migration(p_version integer, p_name text)
returns void
language plpgsql
set search_path = public, extensions
as $$
begin
  perform private.assert_migration_next(p_version);
  insert into private.schema_migrations (version, name) values (p_version, p_name);
end;
$$;
revoke all on function private.record_migration(integer, text) from public;

-- 目前資料庫套用到第幾份遷移。部署流程的版本閘門用 publishable key 呼叫它(只回傳一個整數,不洩漏任何資料)。
create function public.schema_version()
returns integer
language sql
stable
security definer
set search_path = public, extensions
as $$
  select coalesce(max(version), 0) from private.schema_migrations
$$;
revoke all on function public.schema_version() from public;
grant execute on function public.schema_version() to anon, authenticated;

select private.record_migration(1, 'foundation');

commit;
