# 知識庫(Cloudflare 版)

[![test](https://github.com/slc6172/CloudflareSupabaseKnowledgeBase/actions/workflows/test.yml/badge.svg)](https://github.com/slc6172/CloudflareSupabaseKnowledgeBase/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

> ## ⚠️ 請先讀:這個公開 repo 只是「無金鑰的範本」
>
> - **本 repo 是公開的,裡面的 `wrangler.jsonc` 是空白範本**(四個公開值都是空字串),沒有任何金鑰、網址或帳號資訊。
> - **你要真實部署時,請把程式碼放進你自己的「私有(Private)repo」**,並在那個私有 repo 裡填入你的 `wrangler.jsonc` 公開值、設定 GitHub Secrets / Variables。**填了值的 `wrangler.jsonc`、`.dev.vars`、備份設定,一律不要放進公開 repo。**
> - **不要用 Fork**:公開 repo 的 Fork 一定是公開的,無法改成私有。請用 **Use this template → Private**,或 `git clone` 後推到你自己新建的私有 repo(步驟見[部署你自己的實例](#部署你自己的實例))。
> - 原因:加密備份是 Actions artifact,公開 repo 等於所有 GitHub 使用者都能下載;而且你的 Supabase 網址與擁有者 User UID 也不該公開。細節見[Repo 公開或私有](#repo-公開或私有重要)。

以文章為核心的個人知識庫:**Cloudflare Workers**(含 Static Assets)提供前端與 API,
**Supabase**(Postgres + pgvector + Storage + Auth)存資料,**Workers AI** 產生向量,**Gemini** 做問答。
設計目標是「單一擁有者、公開閱讀」:訪客只能看已發布的文章,擁有者登入後才能寫作與管理。

## 特色

- **文章管理**:Markdown 編輯(自製輕量編輯器)、草稿 / 發布、分類與標籤、批次操作、相關文章。
- **混合搜尋**:關鍵字(子字串為主)+ 語意搜尋(Workers AI `bge-m3` 向量,pgvector);額度或服務不足時自動降級成關鍵字搜尋。
- **AI 問答**(選用):擁有者搜尋時,以檢索到的文章節錄交給 Gemini 回答,並列出來源。
- **附件**:簽名網址直傳 Supabase Storage、資料夾分組、圖片 / 程式碼 / Markdown / PDF(自託管 pdf.js)預覽、批次匯出。
- **安全優先**:token 只存在 `HttpOnly` cookie、JWT 以 JWKS 驗證、嚴格 CSP + Trusted Types、RLS 為最後防線、登入失敗後要求 Turnstile。
- **維運內建**:用量與容量頁、保活 Cron、每週加密備份(選用)、部署前的資料庫版本閘門。
- **完整的測試**:Worker(在 workerd 內)、前端、SQL(對真實 PostgreSQL + RLS)、Edge Function、Playwright 端對端。

## 架構

```
瀏覽器 ──► Cloudflare ──┬─ /api/*      → Worker(src/worker)
                        └─ 其餘路徑    → 靜態資產(Vite 建置的 dist/,單頁應用回退)
```

只有 `/api/*` 會先進 Worker;其餘由靜態資產直接回應。Worker 是唯一與 Supabase 溝通的地方(publishable key + 使用者的 JWT,**不持有** `sb_secret_` 金鑰)。
詳細說明見 [docs/architecture.md](docs/architecture.md)。

## 需要的服務與帳號

| 服務 | 用途 | 必要? |
|---|---|---|
| [Cloudflare](https://dash.cloudflare.com/) | Workers、Static Assets、Durable Objects、Workers AI、Turnstile | 必要 |
| [Supabase](https://supabase.com/) | 資料庫、Storage、Auth(專案區域建議選離你近的,例如東京) | 必要 |
| [GitHub](https://github.com/) | 存放程式碼、Actions 測試與部署 | 必要 |
| [Google AI Studio](https://aistudio.google.com/) | Gemini API 金鑰(AI 問答) | 選用;沒有金鑰時只有 AI 問答回 503,其他功能照常 |

設計目標是全部可在各服務的免費方案運作(沒有自訂網域,網址是 `https://kb.<你的帳號子網域>.workers.dev`)。各平台的額度與限制會變動,
請以官方說明為準;額度用完時系統的行為見 [維運手冊 03 §5](docs/runbook/03-operations.md)。

## 快速開始(本機,不需要任何帳號)

需要 Node `^22.18.0 || >=24.11.0`(`.node-version` 為 22)與 git。

```bash
git clone <你的 repo 網址> kb-cloudflare && cd kb-cloudflare
npm ci
npm run typecheck
npm test                 # worker(在 workerd 內)+ node(建置產物 / 工作流程 / 遷移工具 / 腳本);不含 sql
npm run build            # 產生 dist/(含 _headers)
```

`.npmrc` 的 `legacy-peer-deps=true` 是刻意的(見檔內註解),請不要移除。

> **複製或解壓縮專案時,務必連隱藏檔一起帶上**:`.github/`(所有 workflow)、`.gitattributes`、`.gitignore`、`.node-version`、`.npmrc`、`.dev.vars.example` 等。Finder 用 ⌘⇧. 顯示隱藏檔,終端機用 `cp -a` / `rsync -a`,不要用 `cp -r dir/*`(萬用字元不會匹配以點開頭的檔案)。缺了 `.github/`,CI 用的是舊的 workflow,多個守護測試(`ci-timeouts`、`workflow-backup`、`workflow-lighthouse`)會失敗。
>
> **專案裡有兩個同名的 `package-lock.json`**:根目錄一份(開頭 `"name"` 是 `kb-cloudflare`),`tools/lighthouse/` 一份(`"name"` 是 `kb-lighthouse-tools`)。複製時不要互相覆蓋;若 CI 的 `npm ci` 出現幾百行 `Missing: … from lock file`,幾乎一定是根目錄的鎖定檔被換成另一份。複製後可先在本機跑 `grep -m1 '"name"' package-lock.json`(應為 `kb-cloudflare`)與 `npm ci --dry-run`(不安裝,只檢查 `package.json` 與鎖定檔是否同步)。
>
> **更新專案請用 git(資料夾整個取代),不要在 GitHub 網頁上拖放「個別檔案」**:網頁的 Upload files 收到個別檔案時只會留下檔名、丟掉資料夾路徑(`src/web/list.ts` 變成根目錄的 `list.ts`,`.github/workflows/test.yml` 變成根目錄的 `test.yml`);同名檔案被複製進同一個資料夾時,Windows 會改名成 `package-lock (1).json`。這樣更新後 CI 會用舊檔案,測試與 `npm ci` 的錯誤訊息很難懂。正確做法:解壓縮到暫存資料夾 → 以完整資料夾結構複製 / 取代(含隱藏檔,保留你自己的 `wrangler.jsonc`)→ **commit 之前**用 `git status` 看有沒有根目錄的陌生檔案 → 本機跑 `npm ci && npm test`(`test/node/repo-layout.test.ts` 會用白話指出平放與改名的檔案)。
>
> **測試必須在 git 工作目錄內執行**:部分測試(機密掃描、備份 workflow 檢查)會呼叫 `git ls-files`。用 `git clone` 或「Use this template」取得專案時本來就有 `.git`;若是下載 zip 解開的,請先 `git init && git add -A` 再跑 `npm test`,否則這兩個測試檔會失敗(其餘照常)。

**SQL 整合測試**(選用,需要 Docker 或自備 PostgreSQL 16 + pgvector):

```bash
docker run -d --name kb-pg -e POSTGRES_PASSWORD=postgres -p 5432:5432 pgvector/pgvector:pg16
export TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres
npm run test:sql
```

沒設定 `TEST_DATABASE_URL` 時 SQL 測試會標為 skipped;在 CI(`CI=true`)裡沒設定則直接失敗,不允許靜默跳過。

**端對端測試**(Playwright)會同時啟動「假 Supabase 伺服器」與 `wrangler dev`,所以不需要任何真實憑證:

```bash
npm run build
npx playwright test e2e/auth-api.spec.ts   # API 層級,不需要瀏覽器
```

完整 e2e(含瀏覽器、附件直傳)的建置要帶假 Supabase 網址(頁面 CSP 的 `connect-src` 在建置時決定),與 CI 相同:

```bash
SUPABASE_URL=http://127.0.0.1:54321 npm run build
npx playwright install chromium            # 一次性
npm run e2e
```

### 在本機連到真實的 Supabase / Cloudflare(選用)

`npm run dev`(= `vite build && wrangler dev`)**需要登入 Cloudflare**:`wrangler.jsonc` 宣告了 Workers AI 的 `AI` binding,
Workers AI 在本機開發也一律連到你的帳號並計入你的額度。沒有登入(或沒有 `CLOUDFLARE_API_TOKEN`)時 `wrangler dev` 會因無法建立遠端連線而失敗。

1. 先完成下面「部署你自己的實例」的 Supabase 與 Turnstile 設定(拿到網址、金鑰、User UID)。
2. `npx wrangler login`。
3. `cp .dev.vars.example .dev.vars`,填入 `TURNSTILE_SECRET_KEY`、`LIMITER_SALT`(`.dev.vars` 已被 `.gitignore` 擋住,不會進版控)。
4. 在你**本機**的 `wrangler.jsonc` 填入四個公開值(見下方「設定參考」),**不要提交到公開 repo**(只有你的私有部署 repo 可以提交)。
5. `npm run dev`,開 `http://localhost:8787`。

> ⚠ 第 3–5 步是依設定檔與 wrangler 行為整理的,尚未有人端到端照做驗證;遇到問題請開 issue。
> 部署後煙霧測試(`node scripts/smoke-cli.ts <網址>`)是給**已部署的網址**用的:它要求語意搜尋可用(`semantic: true`),所以不適合拿來測本機的假環境。

## 部署你自己的實例

完整、逐步的操作手冊在 [docs/runbook/](docs/runbook/README.md):**第一次部署請從 [00 瀏覽器版](docs/runbook/00-deploy-handbook.md)(全程用瀏覽器 + GitHub Codespaces)或 [01 首次建置](docs/runbook/01-first-setup.md)(用本機指令)開始**。下面是整體流程與最容易出錯的地方。

**順序不可顛倒:資料庫必須先於程式上線。**

1. **取得專案(必須放進你自己的私有 repo)**:GitHub 頁面按 **Use this template → Create a new repository → Private**;或 `git clone` 本 repo 後,在你的帳號新建一個**空的私有 repo**,把 `origin` 改成它再 `git push`。**不要用 Fork**(公開 repo 的 Fork 一定是公開的)。之後所有填了真實值的設定都只能提交到這個私有 repo(見下方「Repo 公開或私有」)。
2. **Supabase**:建立專案;確認簽章金鑰是**非對稱**的(ES256 / RS256);**關閉公開註冊**;記下專案網址與 `sb_publishable_` 開頭的 publishable key。
3. **建立資料庫**:`npm ci && npm run bundle -- --all`,把產生的 `schema-bundle.sql` **整份**貼進 Supabase SQL Editor 執行;
   `select public.schema_version();` 必須等於 `supabase/migrations/` 最新一份的編號(目前是 18;`node scripts/migrations-cli.ts required-version` 可查)。
   **一定要加 `--all`**:不加時只輸出「自上一個 `v*` 標籤以來」的遷移,clone / fork 通常帶有上游標籤,會得到空的或不完整的檔案。
4. **擁有者帳號**:Supabase Authentication → Users 建立你的帳號,複製 User UID;把 `supabase/bootstrap/set-owner.sql` 裡全 0 的 UUID 換成它,貼進 SQL Editor 執行。
5. **Cloudflare**:記下 Account ID;建立 API token(範本 **Edit Cloudflare Workers**,限定你的帳號、設到期日);
   建立 Turnstile 小工具,網域填 `kb.<你的帳號子網域>.workers.dev`(只填 hostname);設定 Worker 機密:
   ```bash
   npx wrangler login
   npx wrangler secret put TURNSTILE_SECRET_KEY   # Turnstile 的 secret
   npx wrangler secret put LIMITER_SALT           # 至少 16 字元的隨機字串,例如:openssl rand -hex 32
   npx wrangler secret put GEMINI_API_KEY         # 選用;AI 問答
   ```
6. **公開值**:把 `wrangler.jsonc` 的 `vars` 中四個空字串填好,提交到 `main`:`SUPABASE_URL`、`SUPABASE_PUBLISHABLE_KEY`、`OWNER_USER_ID`(**必須與步驟 4 的 User UID 相同**)、`TURNSTILE_SITE_KEY`。
   留空時整個網站會回 503(`config_invalid`),CI 的「公開設定檢查」也會在部署前擋下。
7. **GitHub Actions 設定**(repo → Settings → Secrets and variables → Actions):
   Secrets:`CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`;Variables:`SUPABASE_URL`、`SUPABASE_PUBLISHABLE_KEY`(給部署前的資料庫版本閘門用)。
8. **發版**:等 `main` 的 `test` workflow 全綠,然後 `git tag v0.1.0 && git push origin v0.1.0`。
   流程:完整測試 → 標籤必須指向 `main` 上的 commit → 資料庫版本閘門 → 公開設定檢查 → 部署 → 對線上網址跑煙霧測試。
9. **驗收**:開 `https://kb.<帳號子網域>.workers.dev`,登入 / 登出;故意輸錯密碼 3 次,確認出現 Turnstile 小工具;再依 [部署後確認清單](docs/runbook/04-post-deploy-checklist.md) 逐項檢查。

**之後的日常發版**:有新遷移時,先 `npm run bundle`(只含自上一個標籤以來新增的遷移)貼進 SQL Editor 執行,**再**推新標籤。
先推了標籤也不會壞:部署會停在資料庫版本閘門,依 [02](docs/runbook/02-release-and-schema-gate.md) 補貼後重跑即可。

### Repo 公開或私有(重要)

**分工:公開的上游 repo = 無金鑰範本;你的真實部署 = 你自己的私有 repo。**

- 公開上游:`wrangler.jsonc` 的四個公開值保持空字串,不放任何金鑰、網址、帳號資訊。
- 你的私有 repo:填入 `wrangler.jsonc` 的公開值、設定 GitHub Secrets / Variables 與(選用)備份。
- 想把你的改動貢獻回公開上游時,**先還原 `wrangler.jsonc` 的四個值(改回空字串)**再開 PR,不要把你的值帶進去。

為什麼一定要用**私有 repo** 部署自己的實例:

- 你會把自己的 Supabase 專案網址、擁有者 User UID 寫進 `wrangler.jsonc`(都是「公開值」,不是機密,但沒必要公開)。
- **備份 workflow 的加密備份是 Actions artifact,任何有 repo 讀取權限的人都能下載**([GitHub 文件](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/download-workflow-artifacts)),公開 repo 等於所有 GitHub 使用者。
  若你的 repo 要公開:不要設定備份的 `BACKUP_DB_URL` / `BACKUP_AGE_RECIPIENT`,並在 Actions 把 `backup` workflow 停用(見[備份手冊](docs/runbook-backup-restore.md))。即使沒停用,`backup.yml` 的第一個 step 也會確認 repo 是私有的,不是就直接失敗、不碰任何 secret。
  沒設定備份(Variables 沒有 `BACKUP_AGE_RECIPIENT`)時,每週的排程會直接略過、不會失敗寄通知信;要備份才需要設定。
- 私有 repo 在 GitHub Free 方案沒有 Environments,所以本專案用 repo secret,並由 `deploy.yml` 檢查「標籤必須指向 `main` 上的 commit」補上缺口。

## 設定參考

**`wrangler.jsonc` 的 `vars`(公開值)**:下列四個必填,留空時網站回 503;其餘(登入天數、限流、快取、嵌入額度、AI 問答參數、保活間隔、容量頁總量…)都有預設值,每個變數的範圍與用途寫在 `wrangler.jsonc` 檔頭註解。
**填了值的 `wrangler.jsonc` 只能存在於你的私有 repo**(公開上游保持空白範本)。改設定的唯一流程:**改 `wrangler.jsonc` → 提交到 `main` → 打 `v*` 標籤部署**(在 Cloudflare Dashboard 直接改的 vars 下次部署會被覆蓋)。

| 變數 | 說明 |
|---|---|
| `SUPABASE_URL` | Supabase 專案網址,例如 `https://<專案代碼>.supabase.co` |
| `SUPABASE_PUBLISHABLE_KEY` | `sb_publishable_` 開頭。**`sb_secret_` 與舊式 anon / service_role JWT 型金鑰不得放這裡**(有測試擋住) |
| `OWNER_USER_ID` | 擁有者的 Supabase User UID,與 `set-owner.sql` 填的相同;兩邊不一致則登入一律被拒 |
| `TURNSTILE_SITE_KEY` | Turnstile 小工具的 site key(公開值) |

**Worker 機密(`npx wrangler secret put <名稱>`,不進 repo、不進 CI)**:`TURNSTILE_SECRET_KEY`(必要)、`LIMITER_SALT`(必要,≥ 16 字元隨機字串)、`GEMINI_API_KEY`(選用)。

**GitHub Actions**:Secrets `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`;Variables `SUPABASE_URL`、`SUPABASE_PUBLISHABLE_KEY`;
備份(選用):Secret `BACKUP_DB_URL`、Variables `BACKUP_AGE_RECIPIENT`、`BACKUP_RETENTION_COUNT`(見[備份手冊](docs/runbook-backup-restore.md))。

## 常用指令

```bash
npm ci                   # 安裝(用 lockfile,所有相依版本都釘死)
npm run typecheck        # tsc:Worker 與 腳本 / 測試 兩份設定
npm test                 # worker + node 測試(不含 sql)
npm run test:sql         # SQL 整合測試,需要 TEST_DATABASE_URL(PostgreSQL 16 + pgvector)
npm run test:all         # 全部
npm run test:edge        # Edge Function 的 node 測試
npm run build            # 建置 dist/
npm run dev              # 建置後 wrangler dev(需要登入 Cloudflare,見上)
npm run bundle           # schema-bundle.sql:自上一個 v* 標籤以來新增的遷移(日常發版用)
npm run bundle -- --all  # schema-bundle.sql:全部遷移(第一次建置資料庫用)
npm run e2e              # Playwright(見上方說明)
```

## 目錄結構

- `src/worker/`:Worker。`index.ts` 入口、`app.ts` 組裝(路由 → CSRF → 工作階段 → 存取等級 → handler)、`routes.ts` 路由表、`access-list.ts` 存取清單、
  `routes/` 各組路由、`auth/` 工作階段解析、cookie、IP 雜湊與 Turnstile 驗證、`limiter/`(`Limiter` Durable Object、儲存邏輯、登入失敗計數)、`supabase/` 對 Supabase 的唯一出口(`client.ts` Auth、`jwt.ts` JWKS 驗證)、`config.ts` + `wiring.ts` 設定與服務組裝、`http/` 共用工具
- `src/web/`:前端(Vite root);`src/smoke/`:煙霧測試與資料庫版本閘門的判定邏輯(`fetch` 注入,不連網可測)
- `supabase/migrations/`:遷移檔;`supabase/probe/`:SQL Editor 交易行為探針;`supabase/bootstrap/`:擁有者啟動腳本;`supabase/functions/`:Edge Function
- `test/worker/`:在 workerd 內跑的測試;`test/node/`:建置產物、工作流程、設定、掃描、遷移工具;`test/sql/`:對真實 PostgreSQL 的整合測試
- `test/support/mock-supabase.ts`:假 Supabase Auth(單元測試注入的 fetch 與 e2e 的本機伺服器共用同一份實作);`e2e/`:Playwright;`scripts/`:命令列腳本(`migrations-cli.ts`、`schema-gate-cli.ts`、`smoke-cli.ts`),`scripts/lib/migrations.ts` 是遷移工具函式庫
- `docs/schema-snapshot.txt`:最終 schema 快照(由測試產生)
- `docs/runbook/`:**維運手冊**(首次建置、發版與版本閘門、日常維運、部署後畫面確認清單;入口 `docs/runbook/README.md`),另有專項手冊 `docs/runbook-kb-maintenance.md`(Edge Function)與 `docs/runbook-backup-restore.md`(備份還原);`test/node/runbook-docs.test.ts` 守住必備主題與連結
- `.github/workflows/`:`test.yml`(PR / main / 被重用)、`deploy.yml`(僅 `v*` 標籤)、`lighthouse.yml`(行動效能量測,只回報、不阻擋)、`backup.yml`(每週加密備份,選用;只能在私有 repo 執行);`.github/dependabot.yml`;`.github/ISSUE_TEMPLATE/`、`.github/PULL_REQUEST_TEMPLATE.md`
- `wrangler.jsonc`:路由、資產、binding、vars 的單一事實來源
- `docs/architecture.md`:架構、登入與工作階段、遷移規則、CI 部署流程
- `CONTRIBUTING.md`、`SECURITY.md`、`CODE_OF_CONDUCT.md`、`LICENSE`:貢獻指南、安全回報方式、行為準則、授權

## 文件

| 我想…… | 看這份 |
|---|---|
| 第一次部署(瀏覽器版 / 指令版) | [docs/runbook/00](docs/runbook/00-deploy-handbook.md) / [01](docs/runbook/01-first-setup.md) |
| 發版、套用資料庫遷移、版本閘門擋住了 | [docs/runbook/02](docs/runbook/02-release-and-schema-gate.md) |
| 日常維運:重設密碼、輪替金鑰、額度用完、服務暫停 | [docs/runbook/03](docs/runbook/03-operations.md) |
| 部署後逐項確認畫面 | [docs/runbook/04](docs/runbook/04-post-deploy-checklist.md) |
| 孤立檔案清理(Edge Function)/ 加密備份與還原 | [docs/runbook-kb-maintenance.md](docs/runbook-kb-maintenance.md) / [docs/runbook-backup-restore.md](docs/runbook-backup-restore.md) |
| 架構、登入與工作階段、遷移規則 | [docs/architecture.md](docs/architecture.md) |
| 參與開發 | [CONTRIBUTING.md](CONTRIBUTING.md) |

## 行為與限制

部署前值得先知道的行為(都是刻意的設計):

- **匿名訪客只能看到已發布的文章**;寫入需要登入單一擁有者帳號(Supabase Auth + 資料庫 RLS)。
- **登入失敗保護只看 IP**:同一個 IP 失敗 3 次後要求通過 Turnstile,不鎖定帳號;沒有以帳號為單位的計數,帳號層級的限流只靠 Supabase Auth 自己(建議使用夠長的密碼,並可啟用 Supabase 的 MFA)。
- **語意搜尋**使用 Workers AI 的 bge-m3 產生向量(幾乎不受限);**AI 問答**(選用)使用 Gemini。
- **AI 問答取不到查詢向量一律回 503,不降級成關鍵字搜尋**(搜尋本身會降級,AI 問答不會)。
- **PDF 預覽**使用自託管的 pdf.js;**Word / Excel / PowerPoint 等 Office 檔案只提供下載**(沒有線上預覽)。
- **附件副檔名是白名單**:`svg` / `html` / `js` 等明確拒絕,沒有副檔名一律拒絕。
- **Markdown 編輯器是自製的輕量編輯器**:常見的編輯器套件(例如 EasyMDE)與嚴格 CSP + Trusted Types 不相容。
- **文章分享連結是 `/a/<id>`**。
- **Worker 直連 Supabase**(publishable key + 使用者 JWT);前端函式庫全部自託管,不載入外部資源。
- **資料庫變更由你貼 `schema-bundle.sql` 到 Supabase SQL Editor**,CI 不持有任何 Supabase 憑證,也不做 `supabase db push`;部署前有「資料庫版本閘門」擋住順序錯誤。見 `docs/runbook/02-release-and-schema-gate.md`。
- **Edge Function(孤立檔案清理)由你手動部署**,不經 CI。見 `docs/runbook-kb-maintenance.md`。
- 其他已知的設計邊界與取捨(公開附件的出流量、公開 RPC、登入計數…)見[維運手冊 §8](docs/runbook/03-operations.md#8-已知風險與取捨)。

## 貢獻與安全回報

歡迎 issue 與 PR,請先看 [CONTRIBUTING.md](CONTRIBUTING.md);參與討論請遵守[行為準則](CODE_OF_CONDUCT.md)。發現安全漏洞請**不要**開公開 issue,依 [SECURITY.md](SECURITY.md) 私下回報。

## 授權

以 [MIT License](LICENSE) 授權,Copyright (c) 2026 slc6172。相依套件(包含建置時複製進 `dist/` 的 pdf.js 資源)各自適用其授權條款。
