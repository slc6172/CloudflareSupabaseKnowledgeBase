// GeminiClient 的假實作(測試用):記錄每次呼叫,回應由測試決定。
import type { GeminiClient, GeminiResult, GeminiTurn } from "../../src/worker/ai/gemini.ts";

export class FakeGemini implements GeminiClient {
  calls: Array<{ system: string; turns: GeminiTurn[] }> = [];
  next: GeminiResult = { ok: true, text: "假的答案" };
  async generate(request: { system: string; turns: GeminiTurn[] }): Promise<GeminiResult> {
    this.calls.push({ system: request.system, turns: request.turns.map((t) => ({ ...t })) });
    return this.next;
  }
}
