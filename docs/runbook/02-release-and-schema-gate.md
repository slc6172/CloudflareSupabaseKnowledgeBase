# 02 發版與資料庫遷移(部署順序)

**鐵則:資料庫永遠先於程式碼。** 部署只由 `v*` 標籤觸發;PR 與一般推送絕不部署。CI 不持有任何 Supabase 憑證,資料庫變更由你把 SQL 貼進 Supabase SQL Editor。

## 1. 日常發版的順序
1. 在 `main` 上確認 CI 全綠。
2. **有新遷移時**:取得 apply bundle(只含「自上一個 `v*` 標籤以來新增」的遷移)→ 整份一次貼進 SQL Editor 執行 → 確認成功。
   - 本機:`npm run bundle` 產生 `schema-bundle.sql`;或從任一次部署 run 下載 `schema-bundle` artifact。
   - bundle 檔頭會寫「目前資料庫版本應為 N」;不符就不要貼(遷移有守門,跳號或重貼會中止,不會動到任何東西)。
3. **再**推標籤:`git tag v0.x.y && git push origin v0.x.y`。
4. 看 Actions:測試 → 標籤在 main → **資料庫版本閘門** → **公開設定檢查** → 部署 → 煙霧測試。
5. 部署成功後,做 [04 部署後確認清單](04-post-deploy-checklist.md)中與這次變更有關的項目。

### 特別注意:改了函式簽章的遷移(例如 0014)
遷移 0014 改了 `save_article` 的簽章。**資料庫還沒套用就先發版的話,編輯頁的儲存會失敗**(Worker 呼叫新簽章,PostgREST 找不到函式)。版本閘門只檢查「資料庫版本 ≥ 這個標籤需要的版本」,而標籤需要的版本由遷移檔決定,所以先推標籤也會被閘門擋下;但**手動在 Cloudflare 回到舊版 / 新版程式碼時**請自己注意這個對應。回退程式碼到 0014 之前的版本是安全的(舊版呼叫 5 參數,而新簽章的第 6 個參數有預設值)。

## 2. 第一次建置資料庫
**用 `npm run bundle -- --all`**:輸出「全部遷移」(從 0001 開始),整份貼上即可(見 [01 §2](01-first-setup.md))。

為什麼不能只用 `npm run bundle`:它只輸出「自上一個 `v*` 標籤以來新增」的遷移,只有在 repo 完全沒有 `v*` 標籤時才等於全部。全新的 clone / fork 通常帶有上游的標籤,不加 `--all` 會得到「沒有需要套用的遷移」的空檔(或缺前面遷移的檔案),資料庫就不會被建起來。檢查方式:檔頭第一行是「遷移 1..N」、第二處寫「目前資料庫版本應為 0」。

## 3. 版本閘門失敗的處置
現象:推了標籤,部署停在「資料庫版本閘門」,提示資料庫版本低於此標籤需要的版本。這代表**你先推了標籤、還沒貼遷移**——閘門正是為此存在,什麼都沒被部署。
1. 打開那次 run → 下載 `schema-bundle` artifact。
2. 貼進 SQL Editor 執行。
3. 回到那次 run,按 **Re-run failed jobs**。
其他閘門失敗原因:
| 訊息 | 原因與處置 |
|---|---|
| 讀不到資料庫版本 | GitHub Variables 的 `SUPABASE_URL` / `SUPABASE_PUBLISHABLE_KEY` 沒設或錯;或 Supabase 專案被暫停([03 §6](03-operations.md)) |
| 標籤指向的 commit 不在 main 上 | 刪掉標籤(`git push --delete origin <標籤>`),在 main 上的 commit 重打 |
| 已被標籤包含的遷移檔被修改 | CI 會擋:已發版的遷移不可修改或刪除;要改就新增下一份遷移 |

## 3.5 部署前的公開設定檢查與煙霧測試重試
**公開設定檢查(`public-vars` 工作):** `wrangler.jsonc` 的 `vars` 若是空的或不合法(`SUPABASE_URL`、`SUPABASE_PUBLISHABLE_KEY`、`OWNER_USER_ID`、`TURNSTILE_SITE_KEY` 最常見),Worker 啟動時會判定設定不合法,**整個網站回 503**(日誌是 `config_invalid`)。這個檢查在部署**之前**就停下,並一次列出缺哪幾項(只印變數名稱,不印值)。處置:把公開值填進 `wrangler.jsonc` → 提交到 main → 打一個**新的標籤**(不要重用已存在的標籤:它指向的是壞的提交)。本機也能跑:`node scripts/check-public-vars-cli.ts`(repo 裡的範本是空的,所以預設會失敗,這是正常的)。
- 常見成因:用「整包」覆蓋專案時,把你填好的 `wrangler.jsonc` 換成空白範本。覆蓋前先備份這個檔案,或用不含它的更新包。

**煙霧測試重試:** 部署完成後的幾十秒內,線上可能**新舊版本並存**,同一輪測試裡有的請求打到舊版本而失敗(典型現象:有的端點通過、有的回 503 或安全標頭不符)。煙霧測試因此預設最多跑 3 次、間隔 20 秒;**一直失敗仍然失敗**。日誌會寫「第 n/3 次未通過」與當次的失敗項目。可用環境變數 `SMOKE_ATTEMPTS`(1–10)、`SMOKE_RETRY_DELAY_MS`(0–120000)調整;不合法的值會直接停下。
- 三次都失敗:不是時間差。看 Workers Logs 的 `config_invalid` / `data_upstream_error`;資料庫沒套用遷移則照 §3。
- 仍想手動重跑:打開那次 run → **Re-run failed jobs**。

## 3.6 逾時上限:避免 workflow 卡住燒光額度

GitHub 對沒設 `timeout-minutes` 的 job 預設 **360 分鐘**。一個卡住的步驟(apt 來源沒回應、`wrangler dev` 起不來、網路請求不回應)會佔用 runner 到 6 小時;私有 repo 的免費額度是每月 2,000 分鐘,一次就燒掉一大塊,而且 `deploy` 在等 `test`,整個發版被拖住。所以**每個 job 都有上限**(`test/node/ci-timeouts.test.ts` 守住,新增 job 沒設會讓測試失敗):

| workflow | job(上限,分鐘) |
|---|---|
| `test.yml` | `unit` 20、`build` 10、`sql` 20、`deno` 10、`e2e` 30、`audit` 5 |
| `deploy.yml` | `verify-tag-on-main` 5、`schema-gate` 10、`bundle` 10、`public-vars` 5、`deploy` 20 |
| `backup.yml` / `lighthouse.yml` | `backup` 20、`prune` 10 / `lighthouse` 15 |

- **關鍵步驟另有更短的上限**:`npm test` 10、`npm run test:sql` 8、`npm run e2e` 15。卡住時是這一步「失敗」,不是整個 job 被「取消」(被取消時 `if: failure()` 的步驟不會執行,e2e 的報告就上傳不了)。Playwright 在 CI 另有 `globalTimeout` 12 分鐘,超過時會收尾並產出報告。
- **每個網路請求有自己的逾時**:部署後煙霧測試(`SMOKE_REQUEST_TIMEOUT_MS`)與版本閘門(`SCHEMA_GATE_REQUEST_TIMEOUT_MS`),預設 15 秒(100–120000);對方「接受連線卻不回應」時以 `TimeoutError` 失敗,不是等 Node 預設的 5 分鐘。煙霧測試的逾時算一次失敗,會照原本的規則重試。
- **同一個 PR 連續推送**:`test.yml` 只保留最新一次(`concurrency`);`main` 與發版(deploy 重用 `test.yml`)的測試**不會**被取消。
- **Deno 釘在確切版本**(`test.yml` 的 `deno-version`),Dependabot 不追蹤這個欄位:升級時手動改,先在本機用同版本跑 `deno test --permit-no-files supabase/functions` 與 `deno check supabase/functions/kb-maintenance/index.ts`。
- **看到被取消或逾時時**:Actions 執行頁 → 點失敗的 job → 找紅色的那一步。先重跑失敗的 job;同一步連續卡住,再查那一步。上限不夠用(例如 repo 變大、測試變多)就調大該 job 的 `timeout-minutes`,**同時**保持「關鍵步驟 < job」。

⚠ 上限是依開發時的實測(1 vCPU:型別檢查 19 秒、`npm test` 110 秒、SQL 17 秒、API e2e 18 秒)再留 3–5 倍餘裕訂的,**不是 GitHub 上的實際耗時**;跑過幾次後請看 Actions 的實際時間再微調。目前唯一的真實數據點(2026-12-06,公開 repo、GitHub 託管 runner):`npm test`(worker + node 的 vitest)整體約 **86 秒**,比上述 110 秒快,現有上限(step 10 分鐘 / job 20 分鐘)留有餘裕。

## 4. 回退
- **程式碼**:Cloudflare Dashboard → Worker → Deployments 回到上一版;或 `git revert` 後打新標籤。
- **資料庫**:遷移**只增不改**,沒有「下降」腳本。壞了的遷移整份回滾(每份自成交易);已成功的遷移要回復資料請用[備份還原](../runbook-backup-restore.md),或新增一份修正的遷移。

## 尚未驗證
- ⚠ 在真實 GitHub 上跑過整條部署流程(標籤 → 閘門 → 部署 → 煙霧測試)。
- ⚠ Cloudflare Dashboard 的「回到上一版」按鈕位置與行為(本手冊未查證)。
