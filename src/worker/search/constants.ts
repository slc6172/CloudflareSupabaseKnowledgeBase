// 搜尋的固定參數。距離門檻是「暫定的保守值」:其他嵌入模型(例如 Gemini)的門檻不能沿用到 bge-m3,先取偏嚴的值,
// 待用真實資料量測後再調整(docs/retrieval-eval.md)。**偏嚴 = 語意結果可能很少甚至沒有**:早期關鍵字那一路也靠
// 相似度門檻,長文章搜不到;關鍵字已在遷移 0015 改成子字串為主(不再依賴這裡的數字),但語意那一路仍取決於 SEMANTIC_MAX_DISTANCE。
// 用擁有者身分開 /api/search?q=…&debug=1 看真實距離再決定(見 docs/runbook/03-operations.md 的「搜尋校準」)。
// FULL_TEXT_MIN_SIMILARITY 現在只是「容錯後備」(錯字、英文詞形變化)的門檻:子字串命中不受它影響。
export const SEMANTIC_MAX_DISTANCE = 0.35;
export const RELATED_MAX_DISTANCE = 0.45;
export const FULL_TEXT_MIN_SIMILARITY = 0.3;
/** 搜尋結果筆數(RPC 的硬上限是 30) */
export const SEARCH_MATCH_COUNT = 20;
export const RELATED_MATCH_COUNT = 3;
