# 加密備份與還原手冊

> ⚠️ **備份只能設定在你自己的「私有 repo」**。公開 repo 的 Actions artifact 任何 GitHub 使用者都能下載,不要在公開 repo 設定 `BACKUP_DB_URL` / `BACKUP_AGE_RECIPIENT`。

備份 = 每週由 GitHub Actions(`.github/workflows/backup.yml`)用**唯讀資料庫角色** `kb_backup` 執行 `pg_dump`,以 `age` 公鑰加密後存成私有 artifact,保留最近 8 份。**明文備份從不落地**,**私鑰只由擁有者離線保管**。

> 範圍:`public` 與 `private` 兩個 schema(資料、權限、RLS 政策、函式)。**不含** `auth`(擁有者帳號在 Dashboard 重建)與 `storage`(附件走「匯出附件」)。
> 標 ⚠ 的步驟**沒有在真實 Supabase / GitHub 上驗證過**(開發環境沒有它們);沒標的已在開發環境以 PostgreSQL 16 實跑(`test/sql/restore.test.ts`)。

## 1. 一次性設定(擁有者)

1. **離線產生 age 金鑰**(在你信任的電腦上,不要在 CI 或雲端):
   ```bash
   age-keygen -o kb-backup-identity.txt     # 螢幕會印出公鑰 age1…
   ```
   `kb-backup-identity.txt` 是**私鑰**:存放在離線的地方(例如密碼管理器的安全筆記 + 一份離線備份),**絕不**放進 repo、GitHub secret 或任何雲端筆記。遺失私鑰 = 所有備份都打不開。
2. **確認遷移 `0013` 已套用**(首次建置時,`npm run bundle -- --all` 產生的全部遷移已包含它;資料庫版本低於 13 才需要補貼)。它建立 `kb_backup`(NOLOGIN、BYPASSRLS、只有 SELECT)。
3. **設定 `kb_backup` 的密碼並允許登入**(SQL Editor,把 `<強密碼>` 換成隨機長密碼):
   ```sql
   alter role kb_backup login password '<強密碼>';
   ```
4. ⚠ **取得 Session pooler 連線字串**:Dashboard → Connect → Session pooler。GitHub 託管執行器只有 IPv4,Supabase 免費專案的直連(`db.<ref>.supabase.co`)是 IPv6,所以**要用 pooler**(2026-11-22 官方文件查證)。自訂角色的使用者名稱是 `kb_backup.<專案代碼>`,格式:
   `postgresql://kb_backup.<專案代碼>:<強密碼>@aws-<數字>-<區域>.pooler.supabase.com:5432/postgres`(密碼有特殊字元要百分比編碼)。**這是範本:`<...>` 與 `<數字>`、`<區域>` 都要換成你 Dashboard 上看到的真實值(例如主機長得像 `aws-0-ap-northeast-1.pooler.supabase.com`),原樣貼上會得到 `could not translate host name`。**逐步操作見[首次建置 §8](runbook/01-first-setup.md)。
   一般 `pg_dump` 走 pooler 是否可行、`GRANT SELECT` 是否被允許,官方文件**未說明**——第一次手動執行(第 6 步)就是驗證。
5. **GitHub 設定**(Settings → Secrets and variables → Actions):
   - Secret `BACKUP_DB_URL` = 上面的 pooler 連線字串。**只有 `backup.yml` 可引用它**(測試守住)。**不要把備份放進公開 repo**(私有 repo + Free 方案沒有 Environments,所以用 repo secret)。原因:備份是 Actions artifact,任何有 repo 讀取權限的人都能下載([GitHub 文件](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/download-workflow-artifacts)),公開 repo 等於所有 GitHub 使用者;age 加密只保護內容,仍不該公開。**若你的 repo 是公開的**:不要設定 `BACKUP_DB_URL` / `BACKUP_AGE_RECIPIENT`,並到 Actions → backup → 右上選單 **Disable workflow**,避免排程每週失敗發信。縱深防禦:`backup.yml` 的第一個 step 會用 `gh api` 確認 repo 是私有的,不是就直接失敗、不碰任何 secret(⚠ 這個檢查的結構有測試守住,但沒有在真實 GitHub Actions 上跑過;第一次手動執行時請確認它通過)。
   - Variable `BACKUP_AGE_RECIPIENT` = 公鑰(`age1…`,不是秘密)。
   - Variable `BACKUP_RETENTION_COUNT`(選填,預設 8,範圍 1–100)。
6. ⚠ **手動執行一次**:Actions → backup → Run workflow。成功後在該次執行的 Artifacts 看到 `kb-backup-<UTC 時間>`。
7. ⚠ **走一次真實還原**(第 2 節),確認私鑰與備份真的打得開。沒走過的備份等於沒有備份。

**頻率**:改 `backup.yml` 的 `cron`(workflow 的 cron 讀不到 repo 變數)。目前每週日 18:00 UTC。
**容量**:GitHub 免費方案 artifact 共 500 MB(與其他 artifact 共用,不能提高)。單份上限 `BACKUP_MAX_MB`(預設 40)只擋單份,不擋累積;artifact 預設保留 90 天。
**失敗通知**:靠 GitHub 的預設 email。⚠ 私有 repo 排程 workflow 是否會因閒置被停用**未查證**(公開 repo 60 天無活動會停);請定期看一眼 Actions。

## 2. 還原

需要:`age`、PostgreSQL 用戶端(`pg_restore` 主版本**不得低於**備份用的 `pg_dump`,也就是不低於 Supabase 專案的 Postgres 主版本)、`kb-backup-identity.txt`。

### 2A. 還原到乾淨的 PostgreSQL(測試走過的路徑)
```bash
# 1. 從 Actions 的 Artifacts 下載並解壓縮,得到 kb-backup.age
age -d -i kb-backup-identity.txt -o restore.dump kb-backup.age      # 解密(明文只在你自己的電腦上)

# 2. 目標資料庫要先有 vector 擴充與 anon / authenticated / service_role 角色
psql "$TARGET" -c "create extension if not exists vector with schema extensions"

# 3. 清掉 public 的預設權限(重要!)
psql "$TARGET" -c "alter default privileges in schema public revoke all on tables from anon, authenticated, service_role" \
               -c "alter default privileges in schema public revoke all on functions from anon, authenticated, service_role" \
               -c "alter default privileges in schema public revoke all on sequences from anon, authenticated, service_role"

# 4. 列出內容,去掉「CREATE SCHEMA public」與 app_owner 的資料
pg_restore -l restore.dump | grep -v ' SCHEMA - public ' | grep -v ' TABLE DATA public app_owner ' > restore.list

# 5. 依清單還原
pg_restore --no-owner --exit-on-error -L restore.list -d "$TARGET" restore.dump

# 6. 立刻刪掉明文
shred -u restore.dump 2>/dev/null || rm -f restore.dump
```
為什麼這三處不能省(都是測試抓出來的):
- **第 3 步**:`pg_dump` 的權限輸出沒有「REVOKE … FROM anon」。Supabase 的預設權限會把新函式 / 表自動授權給 `anon`,不清掉的話,還原後的函式 `anon` 多了 EXECUTE(來源沒有)。
- **第 4 步**:乾淨專案已有 `public`;`app_owner` 的 `user_id` 指向 `auth.users`,新專案的擁有者 UUID 不同,所以不還原這張表。
- **還原後**:在新專案的 Dashboard 建立擁有者帳號,再以啟動方式寫入:`insert into public.app_owner (user_id) values ('<新擁有者的 auth.users.id>');`

### 2B. 還原到全新的 Supabase 專案(⚠ 只是指引,沒有測試)
建議**先套用全部遷移**(`0001`…`0013`,權限與政策由遷移保證正確),再只灌資料:`pg_restore --data-only --no-owner -L restore.list -d "$TARGET" restore.dump`(清單同上)。已知限制:`--disable-triggers` 需要超級使用者,Supabase 的 `postgres` 沒有,載入時 `updated_at` 觸發器會改寫時間戳。之後建立擁有者帳號、寫入 `app_owner`,附件從匯出的 tar 重新上傳,最後重建向量(用量頁的「重建向量」)。

### 2C. 還原後的檢查
筆數與 RLS 是否啟用(每張 public 表)、匿名只看得到已發布文章、擁有者看得到草稿、搜尋可用(`restore.test.ts` 的煙霧查詢就是這些)。

## 3. 失敗處理
| 現象 | 原因 / 處理 |
|---|---|
| `preflight: BACKUP_DB_URL …` / `preflight: BACKUP_AGE_RECIPIENT …`(第一個步驟,退出碼 2;訊息只說明問題,**不會印出值**) | 設定值沒設、放錯位置(`BACKUP_DB_URL` 要在 Secrets、`BACKUP_AGE_RECIPIENT` 要在 Variables)、含空白換行、還是範本(`<region>`、`aws-N`)、用了直連主機。兩個值的問題會一次全部列出 |
| `psql: error: … No such file or directory`(找 `/var/run/postgresql/.s.PGSQL.5432`,退出碼 2) | `BACKUP_DB_URL` 是空的(psql 改連本機)。新版 `preflight` 會先攔住並說明;舊版執行才會看到這個訊息 |
| `psql: error: could not translate host name "aws-N-<region>…"`(退出碼 2) | 貼進去的是手冊範本,主機名稱沒換成真實值 |
| `psql: error: … Network is unreachable` | 用了直連主機(IPv6),改用 Session pooler |
| 還原端 `pg_restore: error: unsupported version (1.16) in file header`(或類似的版本不符) | 你的 `pg_restore` 比備份用的 `pg_dump` 舊(格式 1.16 對應 PostgreSQL 17)。升級用戶端到不低於 Supabase 專案的 Postgres 主版本(`select version();` 查) |
| `password authentication failed` / `Tenant or user not found` | 使用者名稱要是 `kb_backup.<專案代碼>`;密碼錯或沒做 `alter role kb_backup login password …`;特殊字元要百分比編碼 |
| `缺少環境變數 …` / `不是 age 公鑰`(`make-backup:`,退出碼 2) | 與 `preflight` 相同的檢查(直接執行 `make-backup.sh` 時);公鑰要 `age1` 開頭、小寫英數字(**誤貼私鑰時,訊息不會回印它**,但請立刻換一把金鑰) |
| `pg_dump 或 age 失敗`(退出碼 3) | 連線(是否用了 IPv6 直連?)、密碼、`kb_backup` 沒有 LOGIN、pg_dump 比伺服器舊 |
| 退出碼 4(過小 / 超過 `BACKUP_MAX_MB`) | 過小 = 備份壞了(腳本已丟棄);過大 = 資料成長,先確認 artifact 的 500 MB 額度再調高上限 |
| 懷疑私鑰外洩 | 重新產生金鑰、更新 `BACKUP_AGE_RECIPIENT`;舊備份仍可被舊私鑰解開,視需要刪除舊 artifact |
| 懷疑 `BACKUP_DB_URL` 外洩 | 在 SQL Editor 改 `kb_backup` 的密碼(它只有讀取權限,外洩的最壞後果是資料被讀取)並更新 secret |
