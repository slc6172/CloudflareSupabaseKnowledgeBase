# 01 首次建置(一次性,約 1–2 小時)

> ⚠️ **公開 repo 只是無金鑰範本;真實部署請放進你自己的「私有(Private)repo」**(用 Use this template → Private,或 clone 後推到新建的私有 repo;**不要 Fork**)。§5 填的 `wrangler.jsonc` 值與 §6 的 GitHub Secrets / Variables、§8 的備份設定,都只能放在那個私有 repo。

目標:從零到「線上可以登入、讀文章」。順序有相依性,請照順序做。需要的帳號:GitHub(repo,**強烈建議私有**,原因見下方「公開 repo 的注意事項」)、Supabase、Cloudflare;選用:Google AI Studio(Gemini,AI 問答用)。

## 0. 本機工具
Node `^22.18.0 || >=24.11.0`(`.node-version` 為 22)、git、`openssl`。`npm ci` 之後,本手冊的 `npx wrangler …` 指令都在 repo 根目錄執行。

本機執行 `npx wrangler …`(例如 §5 的 `secret put`)之前要先登入 Cloudflare:`npx wrangler login`(瀏覽器授權),或在環境變數設定 `CLOUDFLARE_API_TOKEN`(§3 建立的 token)與 `CLOUDFLARE_ACCOUNT_ID`。如果你全程使用瀏覽器(Codespaces / Dashboard),請改看 [00 瀏覽器版](00-deploy-handbook.md)。

**公開 repo 的注意事項**(再次提醒:真實部署只用私有 repo,公開上游保持空白範本):備份 workflow 的加密備份是 Actions artifact,**任何有 repo 讀取權限的人都能下載**([GitHub 文件](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/download-workflow-artifacts)),公開 repo 等於所有 GitHub 使用者。加密(age)能擋住內容,但仍不建議公開;而且你填進 `wrangler.jsonc` 的 Supabase 網址、擁有者 User UID 也會一起公開。所以「部署你自己實例」的 repo 請用私有;若要公開,請不要啟用備份(見[備份手冊](../runbook-backup-restore.md)開頭)。

## 1. Supabase 專案
1. 建立專案,**區域選東京(Tokyo)**(離 Cloudflare 與你最近,延遲最低)。記下資料庫密碼(只有你持有,不進任何檔案)。
2. **簽章金鑰必須是非對稱的**(ECC P-256 / ES256 或 RSA / RS256):Worker 以 JWKS 驗證登入。舊式 HS256 共用密鑰的專案無法驗證,登入會一律失敗(fail closed)。到 Dashboard 的 **Signing Keys** 頁確認目前使用中的金鑰(找不到就用 Dashboard 搜尋「JWT Signing Keys」)。(2026-11-27 擁有者實測:此頁可用。)
3. **關閉公開註冊**:Dashboard → Authentication → Sign In / Providers,關掉 **Allow new users to sign up**(官方文件 2026-11-25:關閉後只有既有使用者能登入;使用者由你在 Dashboard 手動建立)。
4. 取得 **publishable key**(`sb_publishable_` 開頭)與專案網址 `https://<專案代碼>.supabase.co`。這兩個是公開值。**絕不使用** `sb_secret_` 或 legacy 的 anon / service_role JWT 型金鑰放進 `wrangler.jsonc` 或 GitHub(有測試會擋)。
5. Storage 的 `attachments` bucket **不用手動建**:遷移 `0009` 會建立(私有、單檔 20 MiB)。

## 2. 建立資料庫與擁有者
1. 先在 SQL Editor 執行 `supabase/probe/editor-transaction-probe.sql`,依檔內說明判讀「SQL Editor 是否把整份腳本當成單一交易」(官方文件沒有說明)。
2. 取得 apply bundle:**第一次建置一律用 `npm run bundle -- --all`**(全部遷移;不加 `--all` 時只輸出「自上一個 `v*` 標籤以來」的遷移,而 clone / fork 通常帶有上游標籤,會得到空的或不完整的檔案——見 [02 §2](02-release-and-schema-gate.md))。檔頭應寫「遷移 1..N」與「目前資料庫版本應為 0」。**整份一次**貼進 SQL Editor 執行。每份遷移自成交易、有守門,重貼或跳號會在動任何東西之前中止。
3. Dashboard → Authentication → Users 建立你的帳號(email + 密碼),複製 **User UID**。
4. 打開 `supabase/bootstrap/set-owner.sql`,把全 0 的 UUID 換成你的 User UID,貼進 SQL Editor 執行(忘了替換會被外鍵擋下,不會寫入任何東西)。表內永遠只有一列。
5. 套用備份用的 `kb_backup` 角色屬於遷移 `0013`,會在第 2 步一起建立;它的登入密碼等到設定備份時再做([備份手冊](../runbook-backup-restore.md))。

## 3. Cloudflare
1. 建立 Cloudflare 帳號,記下 **Account ID**。
2. 建立 **API token**:範本 **Edit Cloudflare Workers**,範圍只限你的帳號,設到期日(記在行事曆,到期前輪替,見 [03 §3](03-operations.md))。
3. 免費方案即可。Worker 名稱是 `kb`(`wrangler.jsonc`),網址是 `https://kb.<你的帳號子網域>.workers.dev`(只用 `workers.dev`,沒有自訂網域)。

## 4. Turnstile 小工具
Cloudflare Dashboard → Turnstile → 頁首 **Set up with Spin**;網域欄輸入完整的 `kb.<帳號子網域>.workers.dev`(只填 hostname,不加 `https://` 與路徑)。取得 **site key**(公開)與 **secret**。(實測:`workers.dev` 的 hostname 可以建立;新流程沒有 Widget mode 選項。)

## 5. Worker 設定
**機密**(只在本機執行,不進 repo、不進 CI):
```bash
npx wrangler secret put TURNSTILE_SECRET_KEY   # 上一步的 secret
npx wrangler secret put LIMITER_SALT           # 至少 16 字元的隨機字串,例如 openssl rand -hex 32
npx wrangler secret put GEMINI_API_KEY         # AI 問答用;沒設定時只有 AI 問答回 503,其他功能照常
```
**公開值**:填進 `wrangler.jsonc` 的 `vars`(留空時 auth 端點回 503 `server_misconfigured`,日誌的 `config_invalid` 會列出缺哪個變數):
`SUPABASE_URL`、`SUPABASE_PUBLISHABLE_KEY`(`sb_publishable_` 開頭)、`OWNER_USER_ID`(**與 set-owner.sql 填的 User UID 相同**,兩邊不一致則登入一律被拒)、`TURNSTILE_SITE_KEY`。其餘變數有預設值,說明在 `wrangler.jsonc` 的註解。提交到 `main`。

## 6. GitHub
Settings → Secrets and variables → Actions:
- **Secrets**:`CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`(備份用的 `BACKUP_DB_URL` 見下一節 §8)。
- **Variables**(公開值,給部署前的資料庫版本閘門用):`SUPABASE_URL`、`SUPABASE_PUBLISHABLE_KEY`(備份用的 `BACKUP_AGE_RECIPIENT` 見 §8)。
- 分支保護:若你的 GitHub 方案提供(私有 repo 在 Free 方案不一定有,請以 GitHub 的設定頁為準),讓 `main` 要求 CI 通過;標籤只能打在 `main` 的 commit 上——這一點不靠 GitHub 設定,`deploy.yml` 的 `verify-tag-on-main` 一定會檢查。

## 7. 首次發版與驗收
1. `git tag v0.1.0 && git push origin v0.1.0`(流程:完整測試 → 標籤在 main → 資料庫版本閘門 → 部署 → 對線上網址跑煙霧測試;任何一步失敗,部署即失敗)。
2. 打開 `https://kb.<帳號子網域>.workers.dev`,依序確認:登入 → 登出;**故意輸錯密碼 3 次,確認出現 Turnstile 小工具**;再逐項做 [04 部署後確認清單](04-post-deploy-checklist.md)。
3. Cloudflare 的 Smart Placement 在部署後最多約 15 分鐘完成分析(只影響延遲)。

## 8. 選用:Edge Function 與備份
- 孤立檔案清理(Edge Function `kb-maintenance`):[手動部署手冊](../runbook-kb-maintenance.md)(不經 CI,因為 CI 不持有 Supabase 憑證)。
- 加密備份:**建議在第一次發版後立刻設定**,並走一次真實還原(完整說明與還原步驟:[備份與還原手冊](../runbook-backup-restore.md))。設定備份只需要下面兩個值,**放的位置不同,放錯位置備份會失敗**:

| 名稱 | 放在哪裡 | 值 |
|---|---|---|
| `BACKUP_DB_URL` | **Secrets** 分頁 → **Repository secrets**(連線字串含密碼,是機密) | `kb_backup` 的 Session pooler 連線字串 |
| `BACKUP_AGE_RECIPIENT` | **Variables** 分頁 → **Repository variables**(公鑰,不是機密) | age **公鑰**(`age1…`) |

  位置:repo → Settings → Secrets and variables → Actions。不要放在 Environment secrets 或 Dependabot 分頁(`backup.yml` 讀不到,會當成空值)。

  **A. 產生 age 金鑰(在你信任的電腦上,不要在 GitHub 或雲端):**
  1. 安裝 age(macOS:`brew install age`;Windows:`winget install FiloSottile.age`;其他:<https://github.com/FiloSottile/age/releases>)。
  2. 執行 `age-keygen -o kb-backup-identity.txt`。螢幕印出的 `Public key: age1…` 就是 `BACKUP_AGE_RECIPIENT` 的值。
  3. `kb-backup-identity.txt` 內 `AGE-SECRET-KEY-…` 那行是**私鑰**:存進密碼管理器的安全筆記並另存一份離線備份,**絕不**貼進 GitHub、聊天或雲端筆記。遺失私鑰 = 所有備份都打不開。
  4. 把公鑰(只有 `age1…` 那一串,前後不要有空白或引號)新增為 Variable `BACKUP_AGE_RECIPIENT`。

  **B. 取得 `BACKUP_DB_URL`:**
  1. 確認遷移 `0013` 已套用(§2),然後在 SQL Editor 執行 `alter role kb_backup login password '<強密碼>';`(換成你產生的隨機長密碼,不要和任何其他密碼重複)。
  2. Supabase Dashboard → 專案 → **Connect** → 選 **Session pooler**(**不要**選 Direct connection:它只有 IPv6,GitHub 執行器連不上;也不要用埠 6543 的 Transaction pooler),複製顯示的連線字串。
  3. 把使用者名稱的 `postgres` 改成 `kb_backup`,也就是 `kb_backup.<專案代碼>`;把 `[YOUR-PASSWORD]` 換成上一步的密碼(含 `@ : / ? # %` 等特殊字元要百分比編碼)。
  4. 最後的格式(**下面是範本,`<...>` 與 `N` 都要換成你自己的真實值,不能原樣貼上**):
     `postgresql://kb_backup.<專案代碼>:<密碼>@aws-<數字>-<區域>.pooler.supabase.com:5432/postgres`
  5. 新增為 Secret `BACKUP_DB_URL`。貼上時前後不要有空白或換行。

  **C. 驗證:** Actions → backup → **Run workflow**。第一個步驟的檢查會直接說明哪個值沒設、放錯地方或還是範本;成功後該次執行的 Artifacts 會有 `kb-backup-<UTC 時間>`。常見錯誤對照表在[備份手冊 §3](../runbook-backup-restore.md)。

## 尚未驗證(第一次建置時請確認並回填)
- ⚠ Supabase SQL Editor 是否整份一個交易:交易探針的實際輸出沒有留存(`to_regclass` 回 `null` 才能繼續貼 bundle);請在下次建置時留存結果。(JWT 簽章金鑰頁與 Turnstile 的 `workers.dev` 已實測 ✅。)
- ⚠ 從零走過一次完整流程的實際耗時與遺漏的步驟尚未記錄。
- ⚠ 備份設定(§8):`preflight` 的輸出只在開發環境驗證過;真實 GitHub 執行器上的 Session pooler 是否允許 `pg_dump`(見備份手冊 §1 第 4 步)與一次真實還原,尚未走過。
