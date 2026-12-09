// 嵌入的單一定義處(模型名稱與維度)。維度同時寫在資料庫:article_chunks.embedding 是 extensions.vector(1024)(遷移 0005);
// 換成「維度不同」的模型需要新的遷移,工具處理不了。
// 查證(2026-11-02,Cloudflare Workers AI 官方模型頁):bge-m3 輸入 { text: string | string[], truncate_inputs?: boolean },
// 輸出 { shape, data: number[][], pooling };維度、單次批次上限、是否需要前綴 / 正規化「文件未說明」——
// 所以執行時一律以回應的向量長度驗證 EMBEDDING_DIMENSIONS,不符就整筆拒絕(HITL:部署後以真實呼叫確認)。
export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;
