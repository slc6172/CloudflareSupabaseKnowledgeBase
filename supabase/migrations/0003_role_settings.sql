begin;

do $$
begin
  if to_regprocedure('private.assert_migration_next(integer)') is null then
    raise exception '遷移 3 之前缺少遷移 1(帳本不存在),中止';
  end if;
end
$$;
select private.assert_migration_next(3);

-- 匿名角色的查詢逾時:輸入上限慣例的最後一道防線(分頁大小、陣列長度等上限在 RPC 內強制)。
-- 已查證 2026-10-18(Supabase 官方文件,經 Context7):預設值本來就是 anon 3 秒、authenticated 8 秒;
-- 這裡寫成明確設定,讓行為不依賴平台預設。
-- 設定存在 pg_roles.rolconfig;PostgREST 切換到該角色時套用,所以驗證要查 pg_roles,不是 SHOW。
alter role anon set statement_timeout = '3s';

-- 通知 PostgREST 重新載入設定(官方文件:改完角色設定後要 notify pgrst, 'reload config'),
-- 否則 API 端要等到下次重載才會用新值。本機只能驗證設定寫進 pg_roles 與通知有送出;經 PostgREST 的實際行為待首次部署確認。
notify pgrst, 'reload config';

select private.record_migration(3, 'role_settings');

commit;
