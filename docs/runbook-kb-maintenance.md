# 手冊:孤立檔案清理(Edge Function `kb-maintenance`)與附件匯出

> **狀態:這份手冊依 2026-11-22 查到的官方文件整理,部署步驟「沒有」被實際走過一次**(開發環境沒有 Supabase 專案、Supabase CLI 與網路)。
> 第一次部署時請照下面的「驗證」逐項確認,並把實際遇到的差異回寫到這裡。⚠ 這份手動部署步驟**尚未被實際走過一次**。

## 它是什麼、為什麼這樣設計

| 動作 | 誰做 | 用什麼身分 |
|---|---|---|
| 清理孤立檔案 | Edge Function `kb-maintenance`(Supabase) | `sb_secret_` 金鑰(只放在 Supabase 的函式密鑰設定) |
| 匯出附件 | Cloudflare Worker | 擁有者自己的 JWT(受 RLS 與 Storage policy 約束) |

- 「孤立檔案」= Storage 裡有物件、但資料表 `attachments` 沒有對應列,而且物件建立時間超過寬限期(預設 60 分鐘)。典型來源:上傳到一半放棄、刪文章時 Storage 刪除失敗。
- 整個系統**只有這個函式**持有 `sb_secret_`。Worker、倉庫、CI、Cloudflare 都不含它。
- 只由擁有者在用量頁**手動**觸發,v1 **不排程**。預設只掃描回報(dry-run),必須再按一次、並通過二次確認,才會刪除。
- 路徑形狀不是「文章 id / 物件 id(.副檔名)」的物件只計數、**絕不刪除**。

## 一次性設定

### 1. 安裝並登入 Supabase CLI
```
supabase login
```

### 2. 建立專用的 secret key
Supabase Dashboard → Project Settings → API Keys → **Create new secret key**,命名為 `kb-maintenance`(之後輪替、撤銷都以名稱辨識)。
**不要使用舊版的 `service_role` JWT 金鑰**,也不要把任何金鑰貼進倉庫、Worker 設定或聊天視窗。

### 3. 設定函式密鑰(只存在 Supabase)
```
supabase secrets set --project-ref <專案代碼> \
  MAINTENANCE_SECRET_KEY=<sb_secret_… 的完整值> \
  OWNER_USER_ID=<擁有者的 user id(與 Worker 的 OWNER_USER_ID 相同)> \
  ORPHAN_GRACE_MINUTES=60
```
- `SUPABASE_URL`:平台通常會預設注入給 Edge Function(**官方文件沒有明確說明,第一次部署請確認**)。若函式回 `server_misconfigured`,再補自訂名稱:
  `supabase secrets set --project-ref <專案代碼> KB_SUPABASE_URL=https://<專案代碼>.supabase.co`
  (`supabase secrets set` 不允許名稱以 `SUPABASE_` 開頭,所以後備用的是 `KB_SUPABASE_URL`。)

### 4. 部署(不經 CI;CI 不持有 Supabase 憑證)
```
supabase functions deploy kb-maintenance --no-verify-jwt --project-ref <專案代碼>
```
- **一定要關閉平台的 `verify_jwt`**(`--no-verify-jwt`,`supabase/config.toml` 也已設定 `verify_jwt = false`)。原因:平台的檢查在新金鑰(publishable / secret key)下不能單獨認證呼叫者——publishable key 放在 `Authorization` 也會通過。函式在 `handler.ts` 內自己以 JWKS 驗證,並要求呼叫者的 `sub` 等於 `OWNER_USER_ID`。
- 官方文件也說明可以在 Dashboard 的函式編輯器部署;但本專案的函式有多個檔案(`index.ts`、`handler.ts`、`jwt.ts`),建議用 CLI。
- Worker 不需要任何新的設定:它以 `SUPABASE_URL/functions/v1/kb-maintenance` 呼叫,並帶擁有者的 access token。

## 驗證(第一次部署後逐項確認)

以下用 `<ref>` 代表專案代碼,`<publishable>` 代表 publishable key(公開值)。

1. **沒帶令牌 → 401**
   `curl -i -X POST https://<ref>.supabase.co/functions/v1/kb-maintenance -H "content-type: application/json" -d '{}'`
2. **publishable key 當 Bearer → 401**(這正是平台 `verify_jwt` 擋不住的情況)
   `curl -i -X POST … -H "authorization: Bearer <publishable>" -d '{}'`
3. **GET → 405**。
4. 以擁有者登入網站 → 用量頁 → 「掃描孤立檔案」→ 應顯示各項數量與「尚未刪除任何東西」。
5. Dashboard → Edge Functions → `kb-maintenance` → Logs:每次執行一筆 `sweep`,只有數量與路徑雜湊(`orphanHashes`),**沒有物件路徑、文章 id、令牌或金鑰**。
6. 先在 Storage 手動上傳一個形狀正確、超過寬限期、沒有對應資料列的物件(或等待真實的孤立物件),掃描應回報 `orphans ≥ 1`;按「刪除」並確認後,Storage 裡的物件消失,再掃描回報 0。
7. 有資料列的附件、寬限期內的物件、形狀不對的物件,在整個流程中都必須還在。

## 日常使用

- **清理**:用量頁 → 「掃描孤立檔案」→ 檢查數字 → 若要刪,按「刪除 N 個孤立檔案」並確認。可重複執行;每次最多處理 500 個物件,前端會自動續跑到結束。
- **匯出**:用量頁 → 「匯出附件(.tar)」。瀏覽器會依序下載 `kb-attachments-001.tar`、`002`…。把所有檔案放在同一個資料夾、逐一解開即可(Windows 10+、macOS、Linux 都內建 `tar`)。每份最後的 `manifest.json` 記錄實際匯出的內容與略過的項目(含原因)。
- 建議在清理前先匯出一次。

## 限制與已知取捨(匯出)

- **格式是 tar,不是 zip**:zip 要對每個位元組算 CRC-32,Workers 免費方案每個請求只有 10 毫秒 CPU(等網路的時間不算,2026-11-22 官方文件);tar 不需要。
- **每份最多 40 個檔案、宣告大小合計 ≤ 64 MiB**:免費方案單次請求最多 50 個子請求(每個檔案 1 次 Storage + 1 次查詢);64 MiB 讓瀏覽器逐份下載成 Blob 時記憶體可控。附件單檔上限 20 MB。
- **下載到一半斷線**:該份會失敗(串流被中止,不會悄悄產生損壞的封存檔);重新按「匯出」會從頭開始,已下載的檔案可保留,內容相同的檔案不會衝突(以 `附件 id` 命名)。
- **資料列與實際檔案大小不一致**的附件會被略過,記在 `manifest.json` 的 `skipped`(`size_mismatch`)。
- 檔名會被淨化(不含路徑分隔、控制字元、不以點開頭),過長會截斷(保留副檔名);原始檔名記在 `manifest.json`。
- **只匯出檔案附件**;網址型附件(`type = url`)沒有檔案,不在匯出內(資料列本身在資料庫的備份裡)。

## 限制與已知取捨(清理)

- 每次最多掃描 500 個物件(在資料夾邊界停下,回傳游標 `next`);前端最多續跑 200 批。
- Edge Function 免費層限制(2026-11-22 官方文件):記憶體 256 MB、CPU 2 秒/請求(不含非同步 I/O)、牆鐘 150 秒;打包上限 20 MB。每批 500 個物件遠在這些限制內。
- Storage 的列舉只列單層(不遞迴),所以先列根目錄(文章 id 資料夾)再逐資料夾列檔案;游標是根目錄列舉的位置。清理期間若有文章被新增或刪除,最壞情況是某個資料夾這一輪被漏掃,下一輪會補上。
- 物件的建立時間以 Storage 回報的 `created_at` 為準;缺少或格式不對的一律當作「還在寬限內」(不確定就不刪)。

## 輪替、撤銷、回退

- **輪替金鑰**:Dashboard 建立新的 secret key → `supabase secrets set MAINTENANCE_SECRET_KEY=<新值>` → 重新部署(`supabase functions deploy …`,保險起見)→ 驗證第 4 步 → 刪除舊金鑰。
- **緊急撤銷**:直接在 Dashboard 刪除該 secret key,函式立刻失去所有權限(清理會回 502);匯出不受影響。
- **移除功能**:`supabase functions delete kb-maintenance --project-ref <專案代碼>`。Worker 的 `POST /api/admin/sweep-orphans` 會回 502 `maintenance_unavailable`,其餘功能不受影響。

## 疑難排解

| 現象 | 可能原因 |
|---|---|
| 用量頁清理回「清理服務暫時無法使用」 | 函式沒部署 / 回非 2xx / 回應形狀不對。看 Worker 日誌的 `data_upstream_error`(`reason` 是 `maintenance_unavailable` 或 `maintenance_bad_response`)與函式日誌。 |
| 函式日誌 `server_misconfigured` | 缺少 `MAINTENANCE_SECRET_KEY` / `OWNER_USER_ID`,或 `SUPABASE_URL` 取不到(見上面的後備)。 |
| 函式日誌 `sweep_error` + `storage_list_failed` / `db_query_failed` | secret key 無效或權限不足;或 Storage / PostgREST 暫時不可用。 |
| 用量頁顯示「伺服器回應異常(掃描卻回報有刪除)」 | 掃描請求得到了「刪除模式」的回應。**立刻停止使用並檢查**:函式或 Worker 是否被改壞。 |
| 匯出出現 `size_mismatch` | 該附件的資料列大小與 Storage 物件實際大小不一致,檢查該附件。 |

## 尚未驗證(需要擁有者第一次部署時確認)

1. `sb_secret_` 單放在 `apikey` 標頭(不放 `Authorization`)能否操作 Storage 的列舉與刪除——官方文件對此沒有明確說明。若不行,症狀是 `storage_list_failed`。
2. 平台是否預設注入 `SUPABASE_URL` 給 Edge Function(見上)。
3. Storage 列舉端點是否接受 `sortBy` 參數與 `limit` / `offset` 的行為與文件一致。
4. 以多個相對匯入的檔案(`index.ts` → `handler.ts` → `jwt.ts`)用 CLI 部署是否順利。
5. Workers 免費方案串流大型回應(匯出)的實際行為。
