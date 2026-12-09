begin;

select private.assert_migration_next(13);

-- 唯讀備份角色(票 15)。pg_dump 以這個角色連線(GitHub Actions 的 secret 只含這個角色的連線字串),
-- 即使字串外洩也只能讀、不能寫。NOLOGIN:擁有者之後手動執行一次 alter role kb_backup login password '…'(見 docs/runbook-backup-restore.md)。
-- BYPASSRLS:pg_dump 預設關閉 row security,角色不能繞過就會報錯(Supabase 官方備份範例同樣建立 bypassrls 角色)。
-- 角色是叢集層級物件:可重複執行;已存在時只修正危險屬性,不覆寫擁有者已設定的登入與密碼。
-- Supabase 的 postgres 不是 PostgreSQL SUPERUSER,因此不能執行 ALTER ROLE ... NOSUPERUSER。
-- 新角色直接使用 PostgreSQL 預設的 NOSUPERUSER / NOCREATEDB / NOCREATEROLE。
do $$
declare
  v_role record;
begin
  select
    r.rolsuper,
    r.rolcreatedb,
    r.rolcreaterole,
    r.rolbypassrls
  into v_role
  from pg_roles as r
  where r.rolname = 'kb_backup';

  if not found then
    -- 新角色採用安全預設值;只額外開啟 pg_dump 所需的 BYPASSRLS。
    create role kb_backup nologin bypassrls;
  else
    -- 若既有角色是 SUPERUSER,一般 Supabase postgres 無權降權,故明確中止而不嘗試修改。
    if v_role.rolsuper then
      raise exception
        'kb_backup already has SUPERUSER; Supabase postgres cannot safely alter this role';
    end if;

    -- 只修正非 SUPERUSER 角色的危險屬性;不更動 LOGIN 狀態與密碼。
    alter role kb_backup nocreatedb nocreaterole bypassrls;
  end if;
end
$$;

-- 只讀:對 public 與 private 的資料表與序列只給 USAGE / SELECT(沒有任何寫入、建立、執行權限)。
-- 不用 pg_read_all_data:Supabase 是否允許授予該預設角色文件未說明,明確的 GRANT SELECT 不依賴它。
grant usage on schema public, private to kb_backup;
grant select on all tables in schema public, private to kb_backup;
grant usage, select on all sequences in schema public, private to kb_backup;
-- 未來由本遷移執行者建立的資料表 / 序列自動納入(下一份遷移新增資料表不必記得補授權)。
alter default privileges in schema public, private grant select on tables to kb_backup;
alter default privileges in schema public, private grant usage, select on sequences to kb_backup;

select private.record_migration(13, 'backup_role');

commit;
