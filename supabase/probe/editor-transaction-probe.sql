-- 探針:實測 Supabase Dashboard 的 SQL Editor 貼上整份腳本時,是否當成「單一交易」。
-- 依 Supabase 官方文件:文件只確認 Dashboard 的 SQL 以 postgres 角色執行,
-- 沒有說明貼上整份腳本是否為單一交易,也沒有說明單次大小上限。每份遷移的原子性依賴前者,所以首次貼 SQL 前先實測一次。
--
-- 步驟 1:把本檔整份貼進 SQL Editor 執行。最後一道查詢會故意出錯(除以零),這是預期的。
-- 步驟 2:另開一個新的查詢,執行:   select to_regclass('public._probe_tx');
--   結果是 null          → 出錯時整份被回滾,遷移的原子性成立。可以放心貼遷移 bundle。
--   結果是 _probe_tx     → 出錯前的語句已被提交,Editor 並非單一交易。請回報,
--                          並改用 supabase CLI 或 psql 套用遷移;同時執行:  drop table public._probe_tx;
-- 另外請記下你貼過的最大腳本大小(KB),記錄下來(官方文件沒有說明上限)。

begin;
create table public._probe_tx (id int);
insert into public._probe_tx values (1);
select 1 / 0;
commit;
