import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL } from "./constants.ts";

// 嵌入提供者:把文字變成向量。Worker 其餘程式只依賴這個介面;測試注入假實作,正式環境用 Workers AI。
export interface EmbeddingProvider {
  /** 依輸入順序回傳向量;沒有輸入就不呼叫 AI。任何失敗一律丟 EmbeddingError(沒有部分結果) */
  embed(texts: string[]): Promise<number[][]>;
}

// unavailable:服務暫時不可用(逾時、額度、上游錯誤——官方沒說明額度用完的錯誤形狀,所以不細分)
// invalid_response:回應形狀 / 維度不符(模型被換掉或服務異常)。
export type EmbeddingErrorKind = "unavailable" | "invalid_response";

export class EmbeddingError extends Error {
  readonly kind: EmbeddingErrorKind;
  // 不用建構子參數屬性:評測 CLI(node 的只擦除型別模式)也會載入這個檔案(test/node/eval-cli-process.test.ts 守住)
  constructor(kind: EmbeddingErrorKind) {
    // 訊息固定:不帶上游訊息、不帶輸入文字、不帶向量。日誌只記 kind。
    super(kind === "unavailable" ? "embedding service unavailable" : "embedding response invalid");
    this.name = "EmbeddingError";
    this.kind = kind;
  }
}

// 官方模型頁沒有說明 bge-m3 的單次批次上限(2026-11-02),保守起見每次最多 20 筆;一篇文章最多 40 段 = 2 次呼叫。
export const EMBEDDING_BATCH_SIZE = 20;
const DEFAULT_TIMEOUT_MS = 25_000;

/** Workers AI binding 的最小介面(env.AI.run) */
export interface AiBinding {
  run(model: string, input: { text: string[] }): Promise<unknown>;
}

const isVector = (value: unknown): value is number[] =>
  Array.isArray(value) && value.length === EMBEDDING_DIMENSIONS && value.every((n) => typeof n === "number" && Number.isFinite(n));

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new EmbeddingError("unavailable")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function createWorkersAiEmbedder(options: { ai: AiBinding; timeoutMs?: number }): EmbeddingProvider {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function embedBatch(batch: string[]): Promise<number[][]> {
    let response: unknown;
    try {
      response = await withTimeout(Promise.resolve(options.ai.run(EMBEDDING_MODEL, { text: batch })), timeoutMs);
    } catch {
      throw new EmbeddingError("unavailable");
    }
    const data = (response as { data?: unknown } | null)?.data;
    if (!Array.isArray(data) || data.length !== batch.length || !data.every(isVector)) throw new EmbeddingError("invalid_response");
    return data;
  }

  return {
    async embed(texts) {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += EMBEDDING_BATCH_SIZE) {
        out.push(...(await embedBatch(texts.slice(i, i + EMBEDDING_BATCH_SIZE))));
      }
      return out;
    },
  };
}
