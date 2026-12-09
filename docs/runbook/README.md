# 維運手冊索引(擁有者獨自維運用)

這個系統只有一個擁有者(你)。下面每份手冊都寫成「照著做就好」;**標 ⚠ 的步驟沒有在真實環境走過**,第一次做的時候請留意,並把發現回填手冊。
查證日期:2026-11-25(官方文件)。官方文件沒有說明的地方,手冊裡一律寫「文件未說明」,不猜。

| 我要…… | 看這份 |
|---|---|
| **第一次部署的瀏覽器操作手冊**(依實際走完一次整理,含各步驟的實測狀態與常見錯誤) | [00-deploy-handbook.md](00-deploy-handbook.md) |
| 第一次把整個系統建起來(Supabase、Cloudflare、密鑰、Turnstile、擁有者帳號)的原始說明 | [01-first-setup.md](01-first-setup.md) |
| 發版、套用資料庫遷移、版本閘門擋住了怎麼辦 | [02-release-and-schema-gate.md](02-release-and-schema-gate.md) |
| 日常維運:重設密碼、輪替金鑰、調整限額、額度用完、服務暫停 / 不可用 | [03-operations.md](03-operations.md) |
| 部署後逐項確認「畫面看起來對不對」 | [04-post-deploy-checklist.md](04-post-deploy-checklist.md) |
| 部署 / 輪替「孤立檔案清理」Edge Function;附件匯出的細節 | [../runbook-kb-maintenance.md](../runbook-kb-maintenance.md) |
| 加密備份的設定、還原備份 | [../runbook-backup-restore.md](../runbook-backup-restore.md) |

## 一頁速查:出事了先看哪裡

| 現象 | 先看 |
|---|---|
| 登入一直失敗 / 所有 API 回 503 `server_misconfigured` | Cloudflare Dashboard → Worker → Logs,找 `config_invalid`,它會列出缺哪個變數(不含變數值) → [01 §5](01-first-setup.md) |
| 推了標籤,部署停在「資料庫版本閘門」 | [02 §3](02-release-and-schema-gate.md) |
| 網站讀不到資料 / 全站錯誤,Supabase 專案顯示 Paused | [03 §6](03-operations.md) |
| 搜尋沒有語意結果、發布文章被拒 | Workers AI 不可用或額度用完 → [03 §5](03-operations.md) |
| 想確認備份有沒有在跑 | GitHub → Actions → backup;細節見備份手冊 |

## 這份手冊的維護規則
- 改任何設定名稱、指令、流程時,**同一個 commit 更新手冊**;`test/node/runbook-docs.test.ts` 會檢查必備主題與連結。
- 擁有者走過的步驟,把「⚠ 未驗證」改成實際看到的畫面與結果;走不通的地方直接改正文,不要只留在聊天紀錄裡。
