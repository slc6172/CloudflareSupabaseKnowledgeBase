# 檢索品質評測(門檻校準)

用真實文章資料量測「搜尋」與「相關文章」的**語意距離門檻**,給出建議值。其他嵌入模型(例如 Gemini)的門檻不能沿用到 `bge-m3`;
`src/worker/search/constants.ts` 裡的 `SEMANTIC_MAX_DISTANCE`(0.35)與 `RELATED_MAX_DISTANCE`(0.45)是**暫定的保守值**,要靠這個工具校準。

- **離線、手動、只讀**:在你自己的電腦上執行,不進 CI,不是 Worker 功能;不寫資料庫、不改任何文章,結果只輸出給你。
- **只給建議**:是否採用由你決定,決定與日期請記在你自己的維運筆記。
- **什麼時候跑**:已發布(且有段落)的文章累積到約 30 篇之後。少於 30 篇時工具會警告「樣本不足,不建議調整預設值」。

## 準備

1. **Workers AI 的 API token**:Cloudflare Dashboard → My Profile → API Tokens → Create Token,權限 **Account → Workers AI → Read**(只有 AI Gateway 權限的 token 會得到 401)。
   帳號 ID 在 Dashboard 右側欄。每個查詢只送一小段文字(約幾十個 token),免費額度可忽略。
2. **資料庫連線字串**(Supabase → Connect):
   - 直連是 IPv6;IPv4-only 的網路請用 **Supavisor 的 session pooler**(`postgres.<project-ref>@…pooler.supabase.com:5432`)。
   - 最簡單是用專案預設的 `postgres` 角色:工具的每個查詢都在 `BEGIN READ ONLY` 交易內執行並一律 rollback,即使角色有寫入權限,資料庫也會拒絕寫入;工具自己也只發出 `SELECT` / `WITH`。
   - 想自建唯讀角色:`article_chunks` 有 RLS 但沒有任何 policy,一般角色讀到的是空的,所以該角色需要 `BYPASSRLS`;Supabase 是否允許自建 `BYPASSRLS` 角色**文件沒有說明**,請先在 SQL Editor 試。
3. 環境變數(不要寫進任何會提交的檔案;`eval-output/` 已在 `.gitignore`):

```bash
export EVAL_DATABASE_URL='postgres://…'
export CLOUDFLARE_ACCOUNT_ID='…'
export CLOUDFLARE_API_TOKEN='…'
```

## 輸入檔格式

見 `docs/retrieval-eval.example.json`。三個欄位都選填,但至少要有一個查詢或一組文章對:

| 欄位 | 內容 | 上限 |
|---|---|---|
| `queries` | `[{ "query": "查詢文字", "expected": ["文章 id 或完整標題", …] }]`:你預期這個查詢要找到哪些文章 | 200 筆;查詢 ≤ 200 字;每筆 expected 1–20 個 |
| `related` | `[["文章甲", "文章乙"], …]`:你判斷「相關」的文章對 | 500 對 |
| `unrelated` | `[["文章甲", "文章丙"], …]`:你判斷「不相干」的文章對 | 500 對 |

- 文章可用 **id** 或**完整標題**指定(只認已發布且有段落的文章;標題有歧義時工具會報錯,請改用 id)。
- 查詢文字就是使用者會輸入的字:口語、短、不要照抄標題(照抄標題的距離會偏低,不代表真實使用)。

### 取樣規則(讓結果有代表性)

- **查詢**:至少 10 個,涵蓋不同主題;每個查詢的 `expected` 只放「真的應該出現」的文章。至少要累積 5 個預期文章的距離才會給搜尋門檻建議。
- **相關對**:至少 10 對。選「讀完 A 會想接著讀 B」的文章,不要只選標題相似的。
- **不相干對**:至少 10 對。選**不同分類、不同標籤、主題明顯不同**的文章,並刻意混入「用詞相近但主題不同」的對(這種最容易被誤判)。
- 相關對與不相干對各至少 5 對才會給相關文章門檻建議。

## 執行

```bash
npm run eval:retrieval -- --input eval.json                       # 只印出報告
npm run eval:retrieval -- --input eval.json --out eval-output/report.json   # 另存 JSON
```

結束碼:`0` 成功;`1` 執行失敗(資料庫 / Workers AI);`2` 參數、環境變數或輸入檔錯誤。所有訊息都是固定文字,不含連線字串、密碼或 token。

## 怎麼看報告

- **最前面的警告**:樣本不足(< 30 篇)時「不建議調整預設值」;預期文章找不到(未發布 / 不存在 / 沒有段落)或文章對有一邊找不到,都會列在這裡。
- **門檻**:目前值(直接讀 `constants.ts`)與建議值。建議的算法:
  - 搜尋:預期文章的距離(應該通過)vs 其他文章的距離(不該通過),取 **F1 最大**的切點;F1 並列時取較大(較寬鬆)的值——調太緊會讓相關文章靜默消失(使用者看不到少了什麼),調太鬆最壞只是多顯示幾篇。
  - 相關文章:相關對的 p90 低於不相干對的 p10 → 取兩者中點;重疊 → 取 F1 最大的切點,並標「分布重疊」。
  - 建議與目前值相差 < 0.05 → 「不需調整」;分布重疊 → 「請人工檢視」,不要直接套用。
- **兩兩距離分布**:所有已發布文章兩兩之間的最近段落距離直方圖(每 0.05 一格),用來看整體的距離尺度。
- **查詢明細**:每個預期文章的距離、名次(有幾篇其他文章比它近)、是否通過目前的搜尋門檻,以及目前門檻內有幾篇非預期文章。

## 採用建議值:更新方式

門檻**唯一的來源**是 `src/worker/search/constants.ts`(資料庫函式的門檻參數是必填、沒有預設值;Worker 與評測工具都讀這個檔案):

1. 修改 `SEMANTIC_MAX_DISTANCE` / `RELATED_MAX_DISTANCE`(必要時也可調 `FULL_TEXT_MIN_SIMILARITY`)。
2. `npm test`:Worker 的測試讀同一個常數,不寫死數字,所以應該全綠;`test/node/search-thresholds.test.ts` 會確認這些數字沒有在別處出現第二份。
3. 部署(打 `v*` 標籤)。**不需要新遷移**。
4. 記下日期、樣本數、建議值、採用或不採用的原因(例如寫進你自己的維運筆記)。
5. `FULL_TEXT_MIN_SIMILARITY` 自遷移 0015 起只是「容錯後備」(錯字、英文詞形變化)的門檻:關鍵字搜尋以子字串命中為主,不受它影響,所以通常不必調整。
6. **只想快速看真實距離(不跑整套評測)**:用擁有者身分登入後,在網址列開 `/api/search?q=你的查詢&debug=1`,回應的 `debug.nearest` 列出最接近的文章與實際語意距離(由近到遠)。

## 疑難排解

- `無法連線到資料庫`:檢查 `EVAL_DATABASE_URL`;直連是 IPv6,IPv4 網路改用 session pooler。
- `Cloudflare 拒絕了這個 API token`:確認 token 有 Account → Workers AI → Read、帳號 ID 正確、尚未過期。
- 回應形狀不對:官方文件沒有說明 REST 回應的外層格式,工具同時接受 `{ result: { data } }` 與 `{ data }`;兩者都不是時請回報(附 HTTP 狀態碼,不要附 token)。
