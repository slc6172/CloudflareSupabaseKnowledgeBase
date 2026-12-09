# 架構與運作方式

這份文件說明系統怎麼組成、登入與工作階段怎麼運作、資料庫遷移的規則,以及 CI 的部署流程。要「照著做」的安裝與維運步驟請看 [維運手冊](runbook/README.md)。

## 架構

```
瀏覽器 ──► Cloudflare ──┬─ /api/*      → Worker(src/worker)
                        └─ 其餘路徑    → 靜態資產(Vite 建置的 dist/,單頁應用回退)
```

- 只有 `/api/*` 會先進 Worker(`run_worker_first`);其餘由靜態資產直接回應,找不到的路徑回退到 `index.html`。
- 安全標頭有兩處要設:Worker 回應由程式套用,靜態資產由建置時產生的 `_headers` 套用。兩者來自同一份來源
  (`src/worker/http/security-headers.ts`),不會各寫一份。

## 登入與工作階段

唯一的擁有者以 email + 密碼登入(Supabase Auth)。**瀏覽器的 JavaScript 完全看不到任何 token**:Worker 代為呼叫 Supabase,
把 token 放進 `HttpOnly` cookie;`/login` 頁只送出帳密並顯示結果。

| 端點 | 存取 | 說明 |
|---|---|---|
| `GET /api/session` | public | `{ authenticated, expiresAt, mode }`,絕不含 token |
| `POST /api/auth/login` | public | `{ email, password, publicComputer? }`;成功設定 cookie;失敗一律通用 401 |
| `POST /api/auth/logout` | public | 向 Supabase 登出(`scope=local`)並清除 cookie;上游失敗也一定清 |
| `GET /api/auth/challenge` | public | `{ required: false }` 或 `{ required: true, siteKey }`:這個 IP 現在需不需要先通過 Turnstile |

- **三個 cookie**(皆 `__Host-` 前綴、`HttpOnly; Secure; SameSite=Strict; Path=/`、無 `Domain`):`kb_at`(access token)、`kb_rt`(refresh token)、`kb_mode`。
- **兩種模式**:預設(refresh token 存活 `SESSION_DEFAULT_DAYS` 天,access token 過期時在同一個請求內透明刷新);
  公用電腦(不存 refresh token、工作階段 cookie,超過 `SESSION_SHORT_MINUTES` 分鐘即失效)。
  mode cookie 可被竄改,竄改只能繞過分鐘數限制,**無論如何超不過 JWT 本身的到期(最多 1 小時)**。
- **JWT 以 Supabase 的 JWKS 驗證**(只允許 ES256 / RS256,驗 `iss`、`aud`、`exp`、`role`,且 `sub` 必須是擁有者)。
  這要求專案使用**非對稱簽章金鑰**;舊式 HS256 共用密鑰的專案無法驗證,登入會一律失敗(fail closed)。
- **CSP**:唯一放寬的是為 Turnstile 加入 `script-src` 與 `frame-src` 的 `https://challenges.cloudflare.com`;建置產物中唯一允許的外部網址就是 Turnstile 的腳本。
- **CSRF**:所有非 GET / HEAD 請求要有 `X-KB-CSRF: 1` 且 `Origin` 與部署主機一致;API 不送任何 CORS 標頭。
- **登入防護**:同一個 IP 在視窗內(預設 15 分鐘)登入失敗達門檻(預設 3 次)後,登入必須帶 Turnstile 令牌;
  沒通過就**完全不呼叫 Supabase**(不給任何猜密碼的機會)。每個 IP(以加鹽雜湊、IPv6 取 /64)有自己獨立的計數,
  沒有全站共用的鎖:攻擊者被擋時,你從別的 IP 照常登入。計數存在 `Limiter` Durable Object(SQLite 後端,過期由 alarm 清除)。
  Limiter 讀不到時視為「需要驗證」(防護 fail closed),但你帶有效令牌仍可登入;Turnstile 本身不可用時一律不放行(回 502,不算一次失敗)。
- 之後的路由以存取等級 `owner` 登記即可要求登入:未登入由 app 在進入 handler 之前回 401。

**首次建置**(Supabase 簽章金鑰、關閉公開註冊、建立擁有者、Turnstile、機密與公開值):請照 [首次建置手冊 01](runbook/01-first-setup.md) 或瀏覽器版 [00](runbook/00-deploy-handbook.md) 做,那兩份會隨程式更新;本文件只說明運作方式。

## 資料庫與遷移

資料庫變更**不由 CI 套用**:CI 不持有任何 Supabase 憑證,由擁有者把遷移貼進 Supabase Dashboard 的 SQL Editor。

- 遷移檔在 `supabase/migrations/`,命名 `NNNN_名稱.sql`(4 位數、從 1 連續、只增不改)。每份自成一個交易(`begin;` … `commit;`),
  開頭用 `private.assert_migration_next(N)` 守門、結尾用 `private.record_migration(N, '名稱')` 記錄。
  所以重貼同一份、跳號、缺前序都會在動任何東西之前中止;中途失敗整份回滾,帳本不會超前現實。
- 目前資料庫版本可由匿名可呼叫的 `public.schema_version()` 取得(只回傳一個整數)。
- 已被任一 `v*` 標籤包含的遷移檔**不可修改或刪除**(CI 檢查);要改就新增下一份遷移。
- 最終 schema 的可讀快照在 `docs/schema-snapshot.txt`,與遷移套用結果不一致時 CI 失敗。

**首次建置資料庫**(一次性):
1. 先在 SQL Editor 執行 `supabase/probe/editor-transaction-probe.sql`,依檔內說明判讀「SQL Editor 是否把整份腳本當成單一交易」(官方文件沒有說明)。
2. 本機產生「全部遷移」的 apply bundle:`npm run bundle -- --all`(**要加 `--all`**:不加時只輸出自上一個 `v*` 標籤以來新增的遷移,而 clone / fork 通常帶有上游標籤,會得到空的或不完整的檔案)。整份貼進 SQL Editor 執行,再執行 `select public.schema_version();`,應等於最新一份遷移的編號。
3. Dashboard → Authentication → Users 建立你的帳號,再用 `supabase/bootstrap/set-owner.sql` 把它設為唯一擁有者。

**之後每次有新遷移**:取得 bundle(只含「自上一個標籤以來新增」的遷移:`npm run bundle`,或下載部署流程的 `schema-bundle` artifact)→ 貼上執行 → 再推版本標籤。
若先推了標籤:部署流程會停在「資料庫版本閘門」並提示,此時從該次 run 下載 `schema-bundle` 貼上執行,再「Re-run failed jobs」即可。完整流程見 [02 發版與資料庫遷移](runbook/02-release-and-schema-gate.md)。

## 部署流程(CI)

部署只由「版本標籤」觸發,PR 與一般推送絕不部署:

1. 一次性設定:Cloudflare 建立 API token(範本 **Edit Cloudflare Workers**,範圍限定你的帳號、設到期日);
   GitHub repo → Settings → Secrets and variables → Actions → New repository secret,建立
   `CLOUDFLARE_API_TOKEN` 與 `CLOUDFLARE_ACCOUNT_ID`。Worker 的其他密鑰一律在本機(或 Cloudflare Dashboard)
   `npx wrangler secret put <名稱>` 設定,不進 repo、不進 CI。
   另外在同一頁的 **Variables** 分頁建立 `SUPABASE_URL` 與 `SUPABASE_PUBLISHABLE_KEY`(兩者都是公開值,
   只給部署前的「資料庫版本閘門」用,所以放 Variables 而不是 Secrets)。
2. 發版:`git tag v0.1.0 && git push origin v0.1.0`。流程:完整測試 → 確認標籤指向 `main` 上的 commit →
   **資料庫版本閘門**(資料庫版本低於此標籤需要的就擋下,程式碼不得先於資料庫上線)→ **公開設定檢查**(`wrangler.jsonc` 的公開 vars)→ 部署 →
   對線上網址跑煙霧測試;任何一步失敗,部署即失敗。同一次 run 也會產出 `schema-bundle` artifact。
3. CI 不持有任何 Supabase 憑證;資料庫變更由擁有者貼 SQL(見上一節)。
