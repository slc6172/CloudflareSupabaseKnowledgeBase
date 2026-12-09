// EmbeddingProvider 的假實作(測試用):每段文字回傳「以文字長度為索引的軸向量」,記錄每次呼叫,可模擬失敗。
import { EMBEDDING_DIMENSIONS } from "../../src/worker/embedding/constants.ts";
import { EmbeddingError, type EmbeddingErrorKind, type EmbeddingProvider } from "../../src/worker/embedding/workers-ai.ts";

export const axisVector = (i: number): number[] => Array.from({ length: EMBEDDING_DIMENSIONS }, (_, k) => (k === i % EMBEDDING_DIMENSIONS ? 1 : 0));

export class FakeEmbedder implements EmbeddingProvider {
  calls: string[][] = [];
  failWith: EmbeddingErrorKind | null = null;
  async embed(texts: string[]): Promise<number[][]> {
    this.calls.push(texts);
    if (this.failWith) throw new EmbeddingError(this.failWith);
    return texts.map((t) => axisVector(t.length));
  }
}
