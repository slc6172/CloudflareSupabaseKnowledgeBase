-- 設定(或更換)系統唯一的擁有者。貼進 Supabase Dashboard 的 SQL Editor 執行。
--
-- 步驟:
--   1. Dashboard → Authentication → Users 建立你的帳號(email + 密碼),複製該使用者的 User UID。
--   2. 把下方 values 裡那串「全 0 的 UUID」換成你的 User UID,再執行本檔。
--      (若忘了替換:全 0 的 UUID 不存在於 auth.users,會被外鍵擋下,不會寫入任何東西。)
--   3. 同一個 UID 也要設為 Worker 的 OWNER_USER_ID(見 README 的首次建置);兩邊必須一致。
-- 再次執行並填入不同的 UID 會取代原擁有者;表內永遠只有一列。

begin;

insert into public.app_owner (user_id)
values ('00000000-0000-0000-0000-000000000000')
on conflict (singleton) do update set user_id = excluded.user_id;

commit;
