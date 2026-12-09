# 貢獻指南

謝謝你願意參與。這個專案是「單一擁有者、公開閱讀」的個人知識庫(Cloudflare Workers + Supabase),維護者人力有限,回覆可能需要一點時間。

## 先讀:公開 repo 只放無金鑰範本

- 這個公開 repo 的 `wrangler.jsonc` 是**空白範本**,**絕不可提交任何真實值**(Supabase 網址、publishable key、`OWNER_USER_ID`、Turnstile site key)或任何金鑰。
- 你自己的真實部署放在你的**私有 repo**。從私有 repo 貢獻回來時,**先把 `wrangler.jsonc` 改回空白範本再開 PR**。

## 回報問題與提出想法

- 一般問題或功能建議:開 issue,請附上你的環境(Node 版本、部署在哪)與重現步驟。
- **安全漏洞不要開公開 issue**,請依 [SECURITY.md](SECURITY.md) 私下回報。
- 貼 log 或截圖前,先確認沒有 token、金鑰、密碼、資料庫連線字串。日誌本來就只記事件名稱與缺少的變數名稱,不含值。

## 本機開發

需要 Node `^22.18.0 || >=24.11.0` 與 git。

```bash
npm ci
npm run typecheck
npm test          # worker + node;不含 SQL 測試
npm run build
```

SQL 測試需要 PostgreSQL 16 + pgvector(`TEST_DATABASE_URL`),端對端測試用 Playwright,細節見 [README](README.md#快速開始本機不需要任何帳號)。
**送出 PR 前,`npm run typecheck` 與 `npm test` 必須通過**;動到資料庫就要跑 `npm run test:sql`。

- 更新 schema 快照(`docs/schema-snapshot.txt`):`UPDATE_SCHEMA_SNAPSHOT=1 npm run test:sql`。
- 瀏覽器 e2e(`npm run e2e`)的前提:先 `SUPABASE_URL=http://127.0.0.1:54321 npm run build`(否則 CSP 沒有假 Supabase 的 origin,附件上傳會被擋);Playwright 使用由 `wrangler.jsonc` 自動派生的 `wrangler.e2e.jsonc`(已 gitignore),粗略限流在派生檔裡放寬到 `e2e/constants.ts` 的 `E2E.apiRateLimitPerMinute`,不要改回 120。API 層級的 e2e 不需要瀏覽器:`npx playwright test e2e/auth-api.spec.ts`。
- 腳本直接以 Node 的型別剝除執行,所以被腳本載入的檔案**只能用 `import type`、不可有 enum / 參數屬性**,相對匯入一律帶 `.ts` 副檔名。

## 專案慣例(重點)

常踩到的:

- **遷移只增不改**:新增 `supabase/migrations/NNNN_名稱.sql`(編號接續);已被 `v*` 標籤包含的遷移檔絕不可修改,CI 會擋。新增資料表 / 函式要 `revoke` 預設授權再明確 `grant`、開 RLS、固定 `search_path`,並更新 `test/sql/access-registry.ts` 與 `docs/schema-snapshot.txt`。
- **新增路由要同時改 `routes.ts` 與 `access-list.ts`**;需要登入的登記為 `owner`,不要在 handler 裡自己檢查。
- **安全標頭只改 `src/worker/http/security-headers.ts`**,放寬 CSP 必須附測試。
- **前端不用 `innerHTML` / `eval` / `localStorage` / `document.cookie`**(有測試掃描)。
- **GitHub Actions 一律以 commit SHA 釘選**,`permissions` 只給 `contents: read`。
- **相依用精確版本**(不用 `^` `~`);`.npmrc` 的 `legacy-peer-deps=true` 是刻意的。
- **改設定名稱、指令、流程時,同一個 commit 更新手冊**(`docs/runbook/`),`test/node/runbook-docs.test.ts` 會檢查。
- 金鑰、token、`.dev.vars`、`.env*` 絕不進 repo;`sb_secret_` 金鑰不可出現在 Worker 或 `wrangler.jsonc`。

## Pull request

1. 從 `main` 開分支,一個 PR 做一件事。
2. 新行為要有測試;修 bug 要先有一個會失敗的測試。
3. 說明「為什麼」而不只是「做了什麼」,UI 變更附截圖(去識別化)。
4. 你的貢獻將以本專案的 [MIT 授權](LICENSE) 釋出。
