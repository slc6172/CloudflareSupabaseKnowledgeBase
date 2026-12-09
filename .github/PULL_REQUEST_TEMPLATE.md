## 變更內容與原因

## 檢查清單
- [ ] `npm run typecheck` 與 `npm test` 通過(動到資料庫時也跑了 `npm run test:sql`)
- [ ] 新行為有測試
- [ ] 若改了設定名稱、指令或流程,已在同一個 PR 更新 `docs/runbook/`
- [ ] 沒有已發布的遷移檔被修改(新增下一份遷移即可)
- [ ] `wrangler.jsonc` 的四個公開值(`SUPABASE_URL`、`SUPABASE_PUBLISHABLE_KEY`、`OWNER_USER_ID`、`TURNSTILE_SITE_KEY`)仍是空字串,沒有帶入我自己部署的值
- [ ] 沒有金鑰、token、`.dev.vars`、`.env*` 進入 commit
