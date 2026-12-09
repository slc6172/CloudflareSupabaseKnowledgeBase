// Gemini generateContent 客戶端(占位:由測試驅動內容)。
export interface GeminiTurn {
  role: "user" | "model";
  text: string;
}
export type GeminiFailure = "quota" | "timeout" | "upstream" | "empty";
// status:上游回應的 HTTP 狀態(只給日誌診斷用;對使用者一律是通用訊息)
export type GeminiResult = { ok: true; text: string } | { ok: false; reason: GeminiFailure; status?: number };
export interface GeminiClient {
  generate(request: { system: string; turns: GeminiTurn[] }): Promise<GeminiResult>;
}
export interface GeminiClientOptions {
  apiKey: string;
  model: string;
  fetch: typeof fetch;
  timeoutMs: number;
}
/** 單次生成的逾時(毫秒):Workers 免費方案的牆鐘時間不限,但使用者等不了更久 */
export const GEMINI_TIMEOUT_MS = 25_000;

const ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models";

// 依 Gemini API 官方文件(ai.google.dev):POST {ENDPOINT}/{model}:generateContent,
// 金鑰以 x-goog-api-key 標頭傳送;本文 system_instruction + contents;回應在 candidates[0].content.parts[].text。
export function createGeminiClient(options: GeminiClientOptions): GeminiClient {
  return {
    async generate({ system, turns }) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), options.timeoutMs);
      try {
        const response = await options.fetch(`${ENDPOINT}/${options.model}:generateContent`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": options.apiKey },
          body: JSON.stringify({
            system_instruction: { parts: [{ text: system }] },
            contents: turns.map((t) => ({ role: t.role, parts: [{ text: t.text }] })),
          }),
          signal: controller.signal,
        });
        if (!response.ok) {
          // 錯誤本文不讀、不回傳:上游訊息可能含請求內容;429 = 額度(RPM / TPM / RPD)用完
          void response.body?.cancel().catch(() => undefined);
          return { ok: false, reason: response.status === 429 ? "quota" : "upstream", status: response.status };
        }
        let body: { candidates?: Array<{ content?: { parts?: Array<{ text?: unknown }> } }> };
        try {
          body = (await response.json()) as typeof body;
        } catch {
          return controller.signal.aborted ? { ok: false, reason: "timeout" } : { ok: false, reason: "empty" };
        }
        const parts = body?.candidates?.[0]?.content?.parts;
        const text = Array.isArray(parts) ? parts.map((p) => (typeof p?.text === "string" ? p.text : "")).join("") : "";
        return text.trim() === "" ? { ok: false, reason: "empty" } : { ok: true, text };
      } catch {
        return { ok: false, reason: controller.signal.aborted ? "timeout" : "upstream" };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
