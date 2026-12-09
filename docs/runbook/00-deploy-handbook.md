# 00 初次部署操作手冊(瀏覽器版)

> ⚠️ **公開 repo 只是無金鑰範本;真實部署請放進你自己的「私有(Private)repo」**,`wrangler.jsonc` 填的值、GitHub Secrets / Variables、備份設定都只能放在那個私有 repo。**不要 Fork**(公開 repo 的 Fork 一定是公開的)。詳見 A 節與 [README](../../README.md)。

> 對象:第一次操作 GitHub / Supabase / Cloudflare 的人(下文稱「你」,也就是這個系統唯一的擁有者)。
> 與其他 runbook 的分工:本篇只寫「平台點擊路徑」與「Codespaces 操作」。發版順序與閘門見 [02](02-release-and-schema-gate.md),部署後驗收見 [04](04-post-deploy-checklist.md),首次設定的原始說明見 [01](01-first-setup.md)。
> 本篇依實際走完一次部署的紀錄整理,各節開頭標有當時的實測狀態。

**圖例**:✅ 照手冊做且沒有異常 ｜ ⚠️ 實測時出錯或沒有留存紀錄 ｜ ❌ 實測失敗,未解 ｜ ❓ 未實測。你自己走一遍時,遇到與標示不同的地方請回報 issue。

**原則**:全程用瀏覽器。解壓縮、`npm ci`、產生 SQL bundle、Git 指令都在 GitHub Codespaces 執行,不在本機安裝任何工具。

**順序不可顛倒**:取得專案(GitHub) → Supabase 建庫與擁有者 → Cloudflare 設定與機密 → GitHub Actions 設定 → 打 `v0.1.0` tag → 自動部署與 smoke。資料庫必須先於程式上線。

**公開值 vs 機密**
- 公開(可寫進 `wrangler.jsonc`):`SUPABASE_URL`、`SUPABASE_PUBLISHABLE_KEY`(`sb_publishable_` 開頭)、`OWNER_USER_ID`、`TURNSTILE_SITE_KEY`。
- 機密(只放 Cloudflare / GitHub Secrets / 密碼管理器):`sb_secret_`、資料庫密碼、`TURNSTILE_SECRET_KEY`、`LIMITER_SALT`、`GEMINI_API_KEY`、`CLOUDFLARE_API_TOKEN`。

---

## A. 取得專案(GitHub)

實測:⚠️ 「範本(Use this template)→ 私有 repo」是為公開釋出整理的寫法,尚未有人從範本照走一遍(見文末「尚未驗證」);步驟後半(Codespaces)已實測 ✅

1. 在本專案的 GitHub 頁面按 **Use this template → Create a new repository**,Visibility 選 **Private**(若頁面沒有此按鈕:`git clone` 本專案,在你的帳號新建一個**空的私有 repo**,把 `origin` 改成它再 `git push`)。**不要按 Fork**。
   - 為什麼建議私有:你之後會把自己的 Supabase 網址、擁有者 User UID 等寫進 `wrangler.jsonc`;而且**備份 workflow 的加密備份是 Actions artifact,任何有 repo 讀取權限的人都能下載,公開 repo 等於所有 GitHub 使用者**([GitHub 文件](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/download-workflow-artifacts))。若你堅持公開,請先讀 [備份手冊](../runbook-backup-restore.md) 開頭的「公開 repo」說明。
   - 為什麼不用 Fork:公開 repo 的 Fork 一定是公開的,無法改成私有。
   - 之後在 E 節填入 `wrangler.jsonc` 的值,只提交到這個私有 repo。
2. Code → Codespaces → **Create codespace on main**(之後的指令都在 Codespaces 的 Terminal 執行,不是自己電腦的終端機)。
3. 查驗:根目錄看得到 `package.json`、`wrangler.jsonc`、`supabase/`、`.github/workflows/`。

> 想在自己的電腦上做:需要 Node `^22.18.0 || >=24.11.0` 與 git,其餘指令相同。

## B. 產生首次 SQL bundle

實測:✅

```bash
nvm install 22 && nvm use 22
npm ci
npm run bundle -- --all      # 產生 schema-bundle.sql,內容是「全部遷移」(0001 起到目前最新一份)
```

- **一定要加 `--all`。** 不加時,`npm run bundle` 只輸出「自上一個 `v*` 標籤以來新增」的遷移;你的 clone / fork 通常帶有上游的 `v*` 標籤,不加 `--all` 會得到「沒有需要套用的遷移」的空檔,或缺了前面的遷移。檔頭的第一行必須是「遷移 1..N」且「目前資料庫版本應為 0」。
- `schema-bundle.sql` 在 `.gitignore` 之外,**不要提交它**(它只是你貼進 SQL Editor 的暫存檔)。
- 用 Explorer 開 `schema-bundle.sql`,Ctrl+A / Ctrl+C 備用。

## C. Supabase

實測:C-1~C-5、C-7 ✅(交易探針的實際輸出未另行記錄);C-6 ⚠️ 現行版本的 0013 在 Supabase 的實際執行結果沒有另行記錄。

1. **建立專案**:Region 選 Tokyo;資料庫密碼存密碼管理器。
2. **取得公開值**:Connect 對話框或 Settings → API Keys,記下 Project URL 與 Publishable key。不可用 `sb_secret_` 或舊式 anon/service_role。
3. **JWT**:Signing Keys 頁確認目前使用中的金鑰是 ES256 或 RS256;HS256 會被本專案拒絕。(導覽位置依介面而異,找不到就用 Dashboard 搜尋「JWT Signing Keys」。)
4. **關閉公開註冊**:Authentication 內的 Allow new users to sign up 設為 Off,儲存後重開頁面確認。
5. **交易探針(停損點)**:SQL Editor 執行 `supabase/probe/editor-transaction-probe.sql`(最後的除以零錯誤是刻意的),再另開查詢執行 `select to_regclass('public._probe_tx');`。
   - 結果 `null` → 繼續。
   - 不是 `null` → 先 `drop table public._probe_tx;`,**停止貼 bundle**,改用 Supabase CLI 或 psql 套用(見 [01](01-first-setup.md))。
6. **套用遷移**:SQL Editor 新查詢貼上整份 `schema-bundle.sql`(不要分段)→ Run → `select public.schema_version();` 必須等於 `supabase/migrations/` 裡**最新一份遷移的編號**(寫這份手冊時是 **18**;可用 `node scripts/migrations-cli.ts required-version` 查)。
   - 遷移 0013 已是可在 Supabase 執行的版本(Supabase 的 `postgres` 不是 SUPERUSER,所以它不做 `ALTER ROLE ... NOSUPERUSER`)。
   - Storage 的 `attachments` bucket 由 0009 自動建立,不用手動新增。
7. **唯一擁有者**:Authentication → Users → Add user(Create new user)建立帳號,複製 User UID;開 `supabase/bootstrap/set-owner.sql`,把全 0 的 UUID 換成該 UID 執行;`select user_id from public.app_owner;` 必須只有一列且等於該 UID。

## D. Cloudflare

實測:D-1~D-6 ✅。D-3 以 Turnstile Spin 建立,網域 `kb.<子網域>.workers.dev` 被接受並取得 sitekey / secret;登入錯 3 次後 Turnstile 出現並可通過 ✅。

1. **Account ID 與子網域**:Workers & Pages → Overview 記下 Account ID 與 workers.dev 子網域。網址格式 `https://kb.<子網域>.workers.dev`。
2. **暫用 Worker**:Create application → Create Worker,名稱填 `kb`,Deploy。(若帳號已有別的 `kb`,先確認是否為本專案。)
3. **Turnstile(使用 Turnstile Spin)**:
   1. Dashboard → Turnstile → 頁首 **Set up with Spin**。
   2. 網域欄輸入 `kb.<子網域>.workers.dev`(只填 hostname,不加 `https://` 與路徑)→ Set up。
   3. 成功卡片會給 **sitekey**(公開)與 **secret key**(機密),存好。
   4. **不要把卡片上的 agent prompt 貼給 AI 助理**:那是讓助理修改程式、接 siteverify 用的;本專案的 siteverify 已實作。
   - 新流程沒有 Widget mode 選項,其餘維持不變。`workers.dev` 的 hostname 可輸入並成功建立;錯 3 次後的 Turnstile 驗證已人工驗收通過(✅)。
4. **Worker Secrets**:kb → Settings → Variables and Secrets,Type 一律選 **Secret**:

| 名稱 | 內容 | 必要性 |
|---|---|---|
| `TURNSTILE_SECRET_KEY` | 上一步的 secret key | 必要 |
| `LIMITER_SALT` | 隨機字串,≥16 字元(建議 32+) | 必要 |
| `GEMINI_API_KEY` | Google AI Studio key | 選用,未設則 AI 問答回 503 |

   新增後按 Deploy,再確認清單看得到名稱。
5. **API Token**:Account API Tokens → Create Token → Edit Cloudflare Workers 範本,限定此帳號、設到期日,立即存入密碼管理器。
6. **Workers AI**:`wrangler.jsonc` 已宣告 `AI` binding,不用另建 key;到 Workers AI 用量頁確認帳號可用。smoke 會測 `/api/search?q=smoke` 且要求 `semantic=true`。

## E. 把設定接到專案與 GitHub Actions

實測:E-1~E-5 ✅;Dependabot 的 PR 失敗時可用 `@dependabot rebase` 重跑。

1. Codespaces 編輯 `wrangler.jsonc` 的 `vars`,只填四個空字串:`SUPABASE_URL`、`SUPABASE_PUBLISHABLE_KEY`、`OWNER_USER_ID`(必須等於 `app_owner.user_id`)、`TURNSTILE_SITE_KEY`。然後:

```bash
git add wrangler.jsonc && git commit -m "Configure production worker variables" && git push origin main
```

2. GitHub → Settings → Secrets and variables → Actions:
   - **Secrets**:`CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`
   - **Variables**:`SUPABASE_URL`、`SUPABASE_PUBLISHABLE_KEY`(公開值放 Variables)
3. 等 main 上的 test workflow 全綠再發版。失敗就點進紅色 step 看 log,不要先打 tag。

## F. 發版與驗收

實測:打 tag ✅;deploy ✅(`verify-tag-on-main`、版本閘門與煙霧測試通過,部署成功)。

發版前核對:`schema_version()` = 最新遷移編號(`node scripts/migrations-cli.ts required-version`);`app_owner` 一列且 UID 正確;JWT 為 ES256/RS256;Worker 名為 `kb`;兩個必要 Secret 已設;`wrangler.jsonc` 四個 vars 正確;GitHub Secrets / Variables 齊全;main 的 test 全綠。

1. Releases → Draft a new release,新 tag `v0.1.0`,Target 選 main,Publish。(或 `git tag v0.1.0 && git push origin v0.1.0`。)
2. Actions → deploy:test、verify-tag-on-main、schema-gate、deploy(含 smoke)全綠才算成功;bundle job 產生的是下次發版用的增量 SQL。
3. 開 `https://kb.<子網域>.workers.dev`;`/api/session` 應為未登入狀態而非 503。第一次若出現短暫 523,稍候重整。
4. 人工驗收依 [04](04-post-deploy-checklist.md)。**CI 綠燈不等於功能驗收**,訪客與擁有者、桌機與手機都要走一次。

## G. 常見錯誤

| 現象 | 先看 | 常見原因 |
|---|---|---|
| `/api/session` 503 `server_misconfigured` | Worker Logs 的 `config_invalid` | 四個 vars 或兩個必要 Secret 缺漏/拼錯 |
| 登入一直失敗 | Auth Users、JWT Signing Keys | UID 與 `app_owner` / `OWNER_USER_ID` 不一致;JWT 非 ES256/RS256 |
| 錯 3 次後 Turnstile 過不了 | Turnstile 網域、sitekey 與 secret | 不是同一組;網域與實際 hostname 不符 |
| `/api/articles` 502/503 | Supabase 專案狀態 | 專案暫停、URL/key 錯、`schema_version()` ≠ 最新遷移編號 |
| `/api/search` 的 `semantic=false` | Workers AI 用量、`AI` binding | 額度用完、遷移 0006 未套用;看 `embedding_error` log |
| 停在 schema-gate | Actions Variables | 兩個 Variables 沒填,或資料庫版本不足 |
| deploy 認證失敗 | Actions Secrets、API Token | Token 過期或限錯帳號 |
| verify-tag-on-main 失敗 | Tags | tag 不在 main 上;刪除後從 main 重打 |
| workflow 跑很久,最後被取消 / 顯示超過最長執行時間 | 該 job 紅色的那一步 | 超過 `timeout-minutes`(各 job 的上限見[發版手冊 3.6](02-release-and-schema-gate.md))。先重跑失敗的 job;連續卡在同一步才是真問題 |
| 煙霧測試或版本閘門出現 `TimeoutError` | 步驟日誌 | 對方接受連線卻不回應:Supabase 專案暫停(免費專案閒置會被暫停),或剛部署完新舊版本並存。煙霧測試會自己重試;閘門不會,到 Supabase Dashboard 恢復專案後重跑 |

看 log 只看事件名稱與缺少的變數名,不要把 secret 原文貼到 issue、聊天或截圖。

## H. 未包含於首次部署

- `kb-maintenance` Edge Function(見 `runbook-kb-maintenance.md`,實際部署未驗證)
- 加密備份所需 secrets(見 `runbook-backup-restore.md`,設定前不要假設已有可還原備份)
- 自訂網域(需另行設計 DNS、憑證、Turnstile 網域與 CSP)
- 舊知識文章匯入

## I. 完成紀錄(可直接填)

| 項目 | 值 |
|---|---|
| Repository | |
| Supabase project ref / region | |
| `schema_version()` | (最新遷移編號,請實際核對後填) |
| Owner UID | |
| workers.dev hostname | kb.______.workers.dev |
| Turnstile 網域 | `kb.<子網域>.workers.dev`,建立成功;錯 3 次後出現並可通過 |
| 發版 tag / deploy run | |
| 人工驗收日期 / 操作人 | |
| 未完成項目 | |

---

## 尚未驗證

- 0015 的搜尋修正在**你的資料**上的實際效果(只用合成的長篇中文資料驗證過);語意門檻在你的資料上的距離分布沒有量測過。
- 交易探針的實際輸出沒有留存(`to_regclass` 回 `null` 才能繼續);不影響已完成的部署。
- 備份與還原尚未在你的環境走過一次。
- ⚠ A 節(範本 → 私有 repo 取得專案)與 B 節的 `--all` 旗標是為公開釋出重新整理的:尚未有人從範本照新寫法從零走一遍。(`--all` 的輸出已實測:檔頭為「遷移 1..N、目前資料庫版本應為 0」;無標籤的新 repo 不加 `--all` 結果相同,但帶有上游標籤的 clone 不加會缺遷移。)

