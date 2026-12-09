# 03 日常維運

查證日期 2026-11-25。「程式內建」= 這個 repo 的行為,有測試守住;「平台」= Supabase / Cloudflare 的行為,以官方文件為準,文件沒說明的我寫「文件未說明」。

## 1. 重設擁有者密碼
1. Supabase Dashboard → Authentication → Users,找到你的帳號,使用該列的選單重設密碼 / 寄送密碼重設信。⚠ 選單文字與是否需要設定 SMTP **本手冊未查證**(自訂 SMTP 的設定頁在 Authentication 區),第一次需要時請照畫面操作並回填。
2. 重設後,舊的登入工作階段在 access token 到期(最多 1 小時)後失效;想立刻登出,到網站按登出。
3. **不要**改 `OWNER_USER_ID`(帳號沒換就不用動);換帳號才需要([§3 擁有者帳號更換](#擁有者帳號更換))。

## 2. 附件匯出(備份附件檔案)
`/admin` 頁(導覽列的「用量」)的「匯出附件」:瀏覽器逐份下載 `kb-attachments-001.tar`、`002`…(每份最多 40 個檔案 / 64 MiB),`manifest.json` 在最後,記錄實際匯出與略過的項目。建議**每次大量上傳後、以及資料庫備份之後**做一次;檔案放在你自己的儲存位置。技術細節與限制:[Edge Function 手冊](../runbook-kb-maintenance.md)。
附件檔案**不在**加密資料庫備份裡(備份只含 `public` 與 `private` schema)。

## 2.5 容量管理(資料庫與 Storage 用量)
`/admin` 頁(導覽列的「用量」)的「容量」區塊:資料庫與 Storage 的**已用 / 總量 / 約百分比**,以及「掃描大檔案」找出佔空間的附件。
- **怎麼看:** 兩條用量條都有文字等級:**正常**、**警示(達總量的 80%)**、**危險(達 95%)**;達到警示或危險時,頁面最上方的「狀態警示」也會多一行。Storage 拆成「正常附件 / 等待確認 / 孤立檔案」;孤立檔案不是附件、只是白佔空間,點「前往清理」到同一頁的「掃描孤立檔案」(它依賴 Edge Function,見 [Edge Function 手冊](../runbook-kb-maintenance.md))。資料庫列出 `public` 資料表依大小的前 10 名;通常 `article_chunks`(每段 1024 維向量)最大。
- **總量是設定值,不是從 Supabase 讀的:** `wrangler.jsonc` 的 `DB_QUOTA_MB`(預設 500)與 `STORAGE_QUOTA_MB`(預設 1024),即免費方案。升級 Pro 後改成 8192 / 102400,提交並打標籤部署(流程見 §4)。數字是**約略值**,以 Supabase Dashboard 為準(資料庫是整個資料庫的大小,Storage 以實際物件大小計算,與 Supabase 的計量可能有些許出入)。
- **接近 80% / 95% 時:**
  1. 先看「孤立檔案」:有就先清掉(最安全)。
  2. 到「大檔案」按「掃描大檔案」:可依單檔或依文章排名,可篩選類型 / 大小 / 文章狀態;「可能重複」只是同檔名同大小的**推測**,不是內容比對,刪之前自己確認。
  3. 勾選要刪的附件 → 刪除。**刪除無法復原,而且附件檔案不在資料庫備份內**(備份只含 `public` 與 `private`),所以先用「匯出附件」或每個檔案旁的「下載」留一份你要保留的。
  4. 屬於**已發布文章**的附件,要多勾「我知道訪客會看不到」才能刪(伺服器端也會擋,缺確認會回 409)。
  5. 資料庫快滿(多半是向量):先看排行確認誰最大;目前**沒有**資料庫的精簡動作(只讀),需要時考慮升級方案或刪掉不要的文章(文章連同它的向量與附件列一起消失;Storage 物件由刪文章流程清理)。
- 頁面不斷言「滿了會怎樣」:第三方文章說資料庫超過上限會變成唯讀,Storage 滿了的行為官方文件沒有查到,請以 Supabase 的說明為準。

## 3. 輪替金鑰與密鑰
| 要輪替的 | 做法 | 備註 |
|---|---|---|
| Cloudflare API token | Cloudflare 建新 token → 更新 GitHub secret `CLOUDFLARE_API_TOKEN` → 刪舊 token | 設了到期日就在到期前做;部署失敗時第一個懷疑它 |
| `TURNSTILE_SECRET_KEY` | Turnstile 小工具輪替 secret → `npx wrangler secret put TURNSTILE_SECRET_KEY` | secret 立即生效,不需要重新部署 ⚠ 未驗證 |
| `LIMITER_SALT` | `npx wrangler secret put LIMITER_SALT`(新的隨機字串) | 效果:IP 雜湊改變,**所有登入失敗計數歸零**;別在被攻擊時換 |
| `GEMINI_API_KEY` | AI Studio 建新金鑰 → `wrangler secret put GEMINI_API_KEY` → 刪舊金鑰 | |
| Supabase publishable key | Dashboard 的 API Keys 設定輪替 → 更新 `wrangler.jsonc` 的 `SUPABASE_PUBLISHABLE_KEY` 與 GitHub variable → 提交 → 打標籤 | ⚠ Dashboard 的輪替畫面與舊金鑰的失效時間**未查證** |
| Supabase JWT 簽章金鑰 | 於 Dashboard 的 JWT 簽章金鑰設定輪替 | 程式內建:Worker 遇到沒見過的 `kid` 會重抓 JWKS(有冷卻),所以不需要部署;⚠ 實際輪替流程未走過 |
| `sb_secret_`(Edge Function 專用) | 見 [Edge Function 手冊「輪替、撤銷、回退」](../runbook-kb-maintenance.md) | 它**只**存在 Supabase 的函式密鑰設定 |
| `kb_backup` 密碼 / `BACKUP_DB_URL` / age 金鑰 | 見[備份手冊 §3](../runbook-backup-restore.md) | |

懷疑任何金鑰外洩:先輪替,再查 Workers Logs 的 `security_event` 與用量頁。

### 擁有者帳號更換
Dashboard 建新使用者 → 以新的 User UID 重新執行 `supabase/bootstrap/set-owner.sql`(會取代原擁有者,表內永遠一列)→ 同步改 `wrangler.jsonc` 的 `OWNER_USER_ID` → 提交 → 打標籤。**兩邊不一致時登入會被拒。**

## 4. 調整限額與設定
**唯一的流程:改 `wrangler.jsonc` → 提交到 main → 打 `v*` 標籤部署。** 在 Cloudflare Dashboard 直接改 vars 的值,下一次部署會被覆蓋回 repo 的值。
- vars(天數、分鐘數、快取秒數、嵌入上限、AI 問答參數、保活間隔…):每個變數的範圍與預設值寫在 `wrangler.jsonc` 檔頭註解;超出範圍時 Worker fail closed 並在日誌 `config_invalid` 列出變數名稱。
- 粗略的每 IP 限流(每 60 秒 120 次)**不是 var**,是 `wrangler.jsonc` 的 `ratelimits`;period 只能 10 或 60 秒。**不要**提高到讓 e2e 之外的流量失去保護;改它要同步檢查 `e2e/constants.ts` 的 `E2E.apiRateLimitPerMinute`(e2e 的派生設定會放寬到這個值)。
- 容量頁的總量(`DB_QUOTA_MB` / `STORAGE_QUOTA_MB`,單位 MB):升級 Supabase 方案後改這兩個(見 [§2.5](#25-容量管理資料庫與-storage-用量))。
- 備份頻率改 `backup.yml` 的 `cron`、保留份數改 GitHub variable `BACKUP_RETENTION_COUNT`。

## 5. 額度用完時會發生什麼
### 程式內建(有測試)
| 用完的東西 | 行為 |
|---|---|
| 匿名搜尋的嵌入額度(每 IP 每分鐘 / 全站每日) | 降級成關鍵字搜尋,並在畫面說明原因;不報錯 |
| 擁有者每日寫入嵌入額度(`OWNER_EMBED_DAILY_SOFT_LIMIT`) | **發布被擋**,草稿照常能存;隔天(UTC)恢復,或調高上限([§4](#4-調整限額與設定)) |
| Workers AI 不可用 / 沒有 AI binding | 搜尋降級成關鍵字;發布文章被拒(草稿可存);「重建向量」回 502,待重建筆數不變 |
| Gemini 金鑰缺少 / 額度用完 | **只有 AI 問答**失敗(503),其他功能照常 |
| 登入失敗過多(同一 IP) | 要求 Turnstile;沒通過就完全不呼叫 Supabase。你換個網路 / 裝置照常登入 |
| 用量頁讀不到計數(Limiter 不可用) | 顯示「—」不是 0;**這是觀測資料,不是安全判斷依據** |
恢復後,到用量頁看「待重建」筆數,必要時按「重建向量」(每批 20 篇 / 60 段,可重複按到沒有剩)。
### 平台(以官方文件為準)
- Workers AI 與 Workers 免費方案的每日額度數字、超額後的確切行為:本手冊**未查證**,請看 Cloudflare Dashboard 的用量頁。⚠
- 免費方案一般請求的 CPU 時間上限只有 10 毫秒(2026-11-22 官方文件)。「重建向量」每批 60 段的 `JSON.stringify` 可能超限(未量測);若部署後重建失敗,把 `src/worker/routes/reindex.ts` 的 `BATCH_CHUNKS` 調小再發版(要同步改測試的子請求計數)。⚠

## 6. 服務暫停 / 不可用的恢復
### Supabase 專案被暫停(免費方案)
官方文件(2026-11-25):免費專案一週內資料庫活動太少會被暫停;暫停前約一週與暫停後各寄一封信給專案擁有者;**暫停後 90 天內**可在 Dashboard 恢復:
1. Supabase Dashboard → 選組織 → 選被暫停的專案 → **Resume project** → 確認。專案回到暫停前的狀態(含資料與設定)。
2. 超過 90 天就不能在 Dashboard 恢復;改為下載 Supabase 提供的備份,並還原到**新**專案(官方有專門指南),再依[備份手冊 §2B](../runbook-backup-restore.md)重建擁有者帳號與 `app_owner`,最後更新 `wrangler.jsonc` 的 `SUPABASE_URL`、`SUPABASE_PUBLISHABLE_KEY`、`OWNER_USER_ID` 與 GitHub variables,並重新打標籤。
預防:系統內建「保活」Cron(每日 03:23 UTC 檢查,距離上次成功超過 `KEEPALIVE_INTERVAL_DAYS`(預設 3,上限 6)才真的讀一次資料庫);用量頁顯示「上次保活」。**保活失敗的警示只在用量頁,沒有信件**,所以每週開一次用量頁。付費方案不會被暫停。
### Workers AI 不可用
不需要動作:搜尋自動降級、發布被擋、草稿可存([§5](#5-額度用完時會發生什麼))。恢復後按「重建向量」補齊。
### Cloudflare Worker 本身
`npx wrangler tail` 看即時日誌(⚠ 需要登入 wrangler);Workers Logs 在 Dashboard。回退見 [02 §4](02-release-and-schema-gate.md)。

## 6.5 搜尋校準:語意搜尋沒有結果時
**先分清楚是哪一路**:關鍵字搜尋(文章裡真的有這幾個字)自遷移 0015 起以「子字串」為主,不依賴任何門檻,長文章也找得到;**語意搜尋**(用意思找,不一定有相同的字)取決於 `SEMANTIC_MAX_DISTANCE`(目前 0.35,**暫定的偏嚴值**,尚未用你的資料量測),所以可能很少甚至沒有結果。
1. 用擁有者身分登入,在同一個瀏覽器的網址列開:`https://kb.<帳號子網域>.workers.dev/api/search?q=你的查詢&debug=1`(訪客帶 `debug=1` 會被忽略)。
2. 看 `debug.nearest`:最接近的 15 篇、各自的實際語意距離(越小越像),以及目前的門檻會不會放行(`passes`)。`debug.semantic` 為 false 表示這次沒有語意(`degraded` 是原因,例如額度用完)。
3. 用 5–10 個「你知道答案是哪篇」的查詢各看一次:把「該找到的文章」的距離與「不相關的文章」的距離比一比,門檻放在兩者之間。要更有系統地量測,用評測工具(`docs/retrieval-eval.md`)。
4. 改 `src/worker/search/constants.ts` 的 `SEMANTIC_MAX_DISTANCE`(與 `RELATED_MAX_DISTANCE`),跑測試,打標籤部署(不需要新遷移)。
⚠ 這個診斷與校準流程只驗證過程式邏輯;bge-m3 在你的資料上的實際距離分布**沒有量測過**,請以你自己的資料為準。

## 7. 常見問題
| 現象 | 原因與處置 |
|---|---|
| 登入後馬上被登出 | `OWNER_USER_ID` 與 `app_owner` 不一致;或 Supabase 專案簽章金鑰是 HS256([01 §1](01-first-setup.md)) |
| 附件上傳被瀏覽器擋 | CSP 的 `connect-src` 沒放行 Supabase:建置時要設 `SUPABASE_URL`(CI 的部署流程已帶);本機 e2e 見 [CONTRIBUTING.md](../../CONTRIBUTING.md) |
| 部署後煙霧測試失敗 | 部署前的「公開設定檢查」通常已先擋下空的 `vars`;若仍失敗,看日誌是否寫「第 3/3 次」(已重試過,不是新舊版本並存的時間差),再看 Workers Logs 的 `config_invalid` / `data_upstream_error`。詳見 [02 §3.5](02-release-and-schema-gate.md) |
| 搜尋找不到文章裡明明有的字(舊版) | 遷移 0015 之前,關鍵字搜尋靠整篇的相似度,長文章過不了門檻;套用遷移 0015 後以子字串為主 |
| 語意搜尋沒有結果、關鍵字有 | 語意門檻偏嚴(暫定值),見 [§6.5](#65-搜尋校準語意搜尋沒有結果時) |
| 用量頁「待重建」不為 0 | 按「重建向量」直到歸零;一直不動 → 看日誌 `embedding_error` |

## 8. 已知風險與取捨
這些不是「壞掉了」,是設計上的邊界;你需要知道它們存在,以及出事時看哪裡。
| 風險 | 為什麼存在 | 你能做的 |
|---|---|---|
| **公開附件的出流量可被燒光** | 已發布文章的附件對匿名公開(刻意設計);Storage 政策也允許匿名直接讀取,Worker 的限流保護不到那條路 | 大型附件盡量不放在已發布文章;定期看 Supabase 的用量;Supabase 免費方案超額後的行為**文件未說明**,出現限制時先看這裡 |
| **公開的搜尋與讀取 RPC 可繞過 Worker 直接呼叫** | publishable key 是公開值;Worker 的每 IP 限流、Turnstile、嵌入額度只保護「經過 Worker 的流量」。匿名查詢被 3 秒 `statement_timeout` 限制,但並行數不受限 | 搜尋變慢或登入變慢時,先看 Supabase 的資料庫 CPU 與慢查詢;文章數量成長後,為搜尋加 trigram 索引 |
| **登入失敗鎖定只有「每 IP」** | 沒有以帳號為單位的計數;分散式猜密碼只靠 Supabase Auth 自己的限流(門檻文件未查證)。**已決定維持現狀,文件如實描述**;若將來要補:全站失敗達門檻 → 所有人要 Turnstile,但不鎖定 | 使用夠長的密碼;可考慮啟用 Supabase 的 MFA |
| **擁有者發布依賴 Limiter(Durable Object)** | 免費方案 DO 每日 10 萬請求;被多 IP 燒光時,擁有者發布會被擋(草稿仍可存) | 隔天(UTC)恢復;見 [§5](#5-額度用完時會發生什麼) |
| **孤立檔案清理的 Edge Function 端點是公開的** | `verify_jwt = false`(它自己驗證);驗證前沒有限流 | 無法越權;只會消耗呼叫次數額度 |
| **同一篇文章在兩個分頁編輯時,後存的會被擋下** | 編輯頁儲存時帶上載入時的 `updatedAt`;別處已改過,Worker 回 409 `article_stale`(「這篇文章在別處已被修改,請重新載入後再編輯」),不會靜默覆蓋 | 收到這個提示時先複製你尚未儲存的內文,再重新載入;同時只開一個編輯分頁 |

## 尚未驗證
- ⚠ 重設密碼、金鑰輪替的 Dashboard 實際畫面;Workers AI / Workers 免費額度的超額行為;`BATCH_CHUNKS`(`routes/reindex.ts`)在 10 毫秒 CPU 下是否需要調小;`wrangler tail` 操作。
- ⚠ 暫停恢復流程本身(只有官方文件,沒有實際走過)。
- 容量頁:已在真實部署上確認 `postgres` 讀得到 `storage.objects` 與 `pg_database_size`,Storage 物件大小欄位可用。⚠ 仍待確認:我們的加總與 Dashboard 的差距、「掃描大檔案」與刪除在真實環境的行為([04](04-post-deploy-checklist.md))。
