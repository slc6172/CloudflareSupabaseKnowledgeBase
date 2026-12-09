import { describe, expect, it, vi } from "vitest";
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL } from "../../src/worker/embedding/constants.ts";
import { EMBEDDING_BATCH_SIZE, EmbeddingError, createWorkersAiEmbedder } from "../../src/worker/embedding/workers-ai.ts";

// 假的 AI binding:依輸入長度回傳 { shape, data, pooling }(官方模型頁的輸出形狀)。
const vec = (seed: number) => Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => (i === seed % EMBEDDING_DIMENSIONS ? 1 : 0));
const okAi = () =>
  vi.fn(async (_model: string, input: { text: string[] }) => ({
    shape: [input.text.length, EMBEDDING_DIMENSIONS],
    data: input.text.map((t) => vec(t.length)),
    pooling: "cls",
  }));

const catchError = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (error) {
    return error as EmbeddingError;
  }
  throw new Error("expected rejection");
};

describe("createWorkersAiEmbedder", () => {
  it("以固定的模型名稱與 { text: [...] } 呼叫,依輸入順序回傳向量", async () => {
    const ai = okAi();
    const result = await createWorkersAiEmbedder({ ai: { run: ai } }).embed(["a", "bb", "ccc"]);
    expect(ai).toHaveBeenCalledTimes(1);
    expect(ai.mock.calls[0]![0]).toBe(EMBEDDING_MODEL);
    expect(ai.mock.calls[0]![1]).toEqual({ text: ["a", "bb", "ccc"] });
    expect(result).toEqual([vec(1), vec(2), vec(3)]);
  });

  it("單次批次上限固定為 20:官方模型頁沒有說明 bge-m3 的上限(2026-11-02),這是保守值;要調大必須先以真實呼叫確認", () => {
    expect(EMBEDDING_BATCH_SIZE).toBe(20);
  });

  it("沒有輸入就不呼叫 AI(不耗額度)", async () => {
    const ai = okAi();
    expect(await createWorkersAiEmbedder({ ai: { run: ai } }).embed([])).toEqual([]);
    expect(ai).not.toHaveBeenCalled();
  });

  it("單次批次上限之內是一次呼叫;超過就分批,順序保留", async () => {
    const ai = okAi();
    const texts = Array.from({ length: EMBEDDING_BATCH_SIZE * 2 + 5 }, (_, i) => "x".repeat(i + 1));
    const result = await createWorkersAiEmbedder({ ai: { run: ai } }).embed(texts);
    expect(ai.mock.calls.map((c) => c[1].text.length)).toEqual([EMBEDDING_BATCH_SIZE, EMBEDDING_BATCH_SIZE, 5]);
    expect(result.map((v) => v.indexOf(1))).toEqual(texts.map((t) => t.length));
  });

  it("向量維度與設定不符 → invalid_response(整筆拒絕,錯誤訊息不含向量或文字內容)", async () => {
    const ai = vi.fn(async () => ({ shape: [1, 3], data: [[0.1, 0.2, 0.3]], pooling: "cls" }));
    const error = await catchError(createWorkersAiEmbedder({ ai: { run: ai } }).embed(["機密文章內容"]));
    expect(error).toBeInstanceOf(EmbeddingError);
    expect(error.kind).toBe("invalid_response");
    expect(error.message).not.toContain("機密文章內容");
    expect(error.message).not.toContain("0.1");
  });

  it.each<[string, unknown]>([
    ["回傳筆數少於輸入", { data: [vec(0)] }],
    ["沒有 data", { shape: [1, 1024] }],
    ["data 不是陣列", { data: "oops" }],
    ["回傳 null", null],
    ["向量含 NaN", { data: [[...vec(0).slice(1), Number.NaN], vec(1)] }],
    ["向量含非數字", { data: [[...vec(0).slice(1), "1"], vec(1)] }],
  ])("回應形狀不對:%s → invalid_response", async (_name, response) => {
    const ai = vi.fn(async () => response);
    const error = await catchError(createWorkersAiEmbedder({ ai: { run: ai } as never }).embed(["a", "b"]));
    expect(error.kind).toBe("invalid_response");
  });

  it("AI 呼叫丟例外 → unavailable,原始訊息(可能含內部細節)不會外洩", async () => {
    const ai = vi.fn(async () => {
      throw new Error("InferenceUpstreamError: account 1234 quota secret-token-xyz");
    });
    const error = await catchError(createWorkersAiEmbedder({ ai: { run: ai } }).embed(["a"]));
    expect(error.kind).toBe("unavailable");
    expect(error.message).not.toContain("secret-token-xyz");
    expect(error.message).not.toContain("1234");
  });

  it("逾時 → unavailable;後續批次不再發出", async () => {
    const ai = vi.fn(() => new Promise<never>(() => {}));
    const started = Date.now();
    const error = await catchError(createWorkersAiEmbedder({ ai: { run: ai } as never, timeoutMs: 30 }).embed(Array.from({ length: EMBEDDING_BATCH_SIZE + 1 }, () => "a")));
    expect(error.kind).toBe("unavailable");
    expect(Date.now() - started).toBeLessThan(2000);
    expect(ai).toHaveBeenCalledTimes(1);
  });

  it("某一批失敗,整次嵌入就失敗(不回傳一半的結果)", async () => {
    let calls = 0;
    const ai = vi.fn(async (_m: string, input: { text: string[] }) => {
      if (++calls === 2) throw new Error("boom");
      return { data: input.text.map(() => vec(0)) };
    });
    const error = await catchError(createWorkersAiEmbedder({ ai: { run: ai } as never }).embed(Array.from({ length: EMBEDDING_BATCH_SIZE + 1 }, () => "a")));
    expect(error.kind).toBe("unavailable");
  });
});
