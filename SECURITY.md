# 安全政策

## 回報漏洞

請**不要**在公開 issue、討論區或 PR 裡貼漏洞細節。

請使用 GitHub 的私下回報:repo 頁面 → **Security** → **Report a vulnerability**,或直接開 <https://github.com/slc6172/CloudflareSupabaseKnowledgeBase/security/advisories/new>。
請說明:受影響的檔案或端點、重現步驟、影響範圍(例如能否讀到草稿、繞過登入、取得其他人的資料),以及你建議的修法(若有)。
**不要附上真實的金鑰或個人資料**;需要示範時請用你自己的測試部署。

維護者會盡力確認並回覆,但這是個人專案,沒有固定的回應時間承諾。

## 支援的版本

只修補最新的 `v*` 版本。自行部署的人請用最新標籤,並照 [維運手冊](docs/runbook/README.md) 定期輪替金鑰。

## 已知並接受的風險

設計上刻意接受的取捨(例如登入失敗計數只看 IP、公開附件的出流量不受 Worker 保護、publishable key 是公開值)寫在
[維運手冊 §8](docs/runbook/03-operations.md#8-已知風險與取捨);
這些已知項目的回報會被當成一般改進建議處理。

## 如果你部署了自己的實例

- 機密(`TURNSTILE_SECRET_KEY`、`LIMITER_SALT`、`GEMINI_API_KEY`、`CLOUDFLARE_API_TOKEN`、資料庫密碼、`sb_secret_`)只放 Cloudflare / GitHub Secrets / 密碼管理器。
- 懷疑金鑰外洩時先輪替,再查 Workers Logs 的 `security_event` 與用量頁(步驟見 [03 §3](docs/runbook/03-operations.md))。
