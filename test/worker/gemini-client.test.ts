import { describe, expect, it } from "vitest";
import { createGeminiClient } from "../../src/worker/ai/gemini.ts";

// 假金鑰在執行時拼接,避免密鑰掃描器把測試檔當成洩漏
const API_KEY = ["AIza", "Sy", "FAKE-test-key-0123456789"].join("");
const MODEL = "gemini-3.5-flash-lite";

interface Seen {
  url: string;
  init: RequestInit;
}
const okBody = (text: string) => JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP", index: 0 }] });

function fakeFetch(respond: (seen: Seen) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} };
    seen.push(call);
    return respond(call);
  }) as typeof fetch;
  return { impl, seen };
}

describe("createGeminiClient.generate(請求形狀)", () => {
  it("POST generateContent:金鑰只放 x-goog-api-key 標頭、不在網址;本文含 system_instruction 與多輪 contents;回傳第一個候選的文字", async () => {
    const f = fakeFetch(() => new Response(okBody("答案"), { status: 200, headers: { "content-type": "application/json" } }));
    const client = createGeminiClient({ apiKey: API_KEY, model: MODEL, fetch: f.impl, timeoutMs: 25_000 });

    const result = await client.generate({
      system: "SYS",
      turns: [
        { role: "user", text: "Q1" },
        { role: "model", text: "A1" },
        { role: "user", text: "Q2" },
      ],
    });

    expect(result).toEqual({ ok: true, text: "答案" });
    expect(f.seen).toHaveLength(1);
    const { url, init } = f.seen[0]!;
    expect(url).toBe(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`);
    expect(url).not.toContain(API_KEY);
    expect(init.method).toBe("POST");
    const headers = new Headers(init.headers);
    expect(headers.get("x-goog-api-key")).toBe(API_KEY);
    expect(headers.get("content-type")).toBe("application/json");
    expect(JSON.parse(String(init.body))).toEqual({
      system_instruction: { parts: [{ text: "SYS" }] },
      contents: [
        { role: "user", parts: [{ text: "Q1" }] },
        { role: "model", parts: [{ text: "A1" }] },
        { role: "user", parts: [{ text: "Q2" }] },
      ],
    });
  });
});

const errBody = (code: number, status: string, message: string) => JSON.stringify({ error: { code, message, status } });
const askOnce = (impl: typeof fetch, timeoutMs = 25_000) => createGeminiClient({ apiKey: API_KEY, model: MODEL, fetch: impl, timeoutMs }).generate({ system: "S", turns: [{ role: "user", text: "Q" }] });

describe("createGeminiClient.generate(失敗分類)", () => {
  it.each([
    ["429 RESOURCE_EXHAUSTED(額度用完)", 429, errBody(429, "RESOURCE_EXHAUSTED", "quota"), "quota"],
    ["503 UNAVAILABLE(上游暫時故障)", 503, errBody(503, "UNAVAILABLE", "overloaded"), "upstream"],
    ["500", 500, errBody(500, "INTERNAL", "boom"), "upstream"],
    ["400 API key not valid(金鑰設定錯誤)", 400, errBody(400, "INVALID_ARGUMENT", "API key not valid"), "upstream"],
    ["403(金鑰被拒)", 403, errBody(403, "PERMISSION_DENIED", "denied"), "upstream"],
    ["404(模型名稱不存在)", 404, errBody(404, "NOT_FOUND", "model not found"), "upstream"],
    ["非 JSON 的錯誤本文", 502, "<html>bad gateway</html>", "upstream"],
  ] as const)("%s → %s", async (_label, status, body, reason) => {
    const f = fakeFetch(() => new Response(body, { status }));
    expect(await askOnce(f.impl)).toEqual({ ok: false, reason, status });
  });

  it.each([
    ["沒有 candidates(例如被安全機制擋下)", JSON.stringify({ promptFeedback: { blockReason: "SAFETY" } })],
    ["candidates 是空陣列", JSON.stringify({ candidates: [] })],
    ["候選沒有文字 parts", JSON.stringify({ candidates: [{ finishReason: "SAFETY" }] })],
    ["文字全是空白", JSON.stringify({ candidates: [{ content: { parts: [{ text: "  \n " }] } }] })],
    ["2xx 但本文不是 JSON", "not json"],
  ])("2xx 但沒有可用文字(%s)→ empty", async (_label, body) => {
    const f = fakeFetch(() => new Response(body, { status: 200 }));
    expect(await askOnce(f.impl)).toEqual({ ok: false, reason: "empty" });
  });

  it("連線層錯誤(fetch 丟例外)→ upstream,不丟出", async () => {
    const f = fakeFetch(() => {
      throw new TypeError("network down");
    });
    expect(await askOnce(f.impl)).toEqual({ ok: false, reason: "upstream" });
  });

  it("逾時 → timeout,且 fetch 收到的 signal 真的被中止", async () => {
    let aborted = false;
    const f = fakeFetch(
      ({ init }) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal!.addEventListener("abort", () => {
            aborted = true;
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
    );
    expect(await askOnce(f.impl, 30)).toEqual({ ok: false, reason: "timeout" });
    expect(aborted).toBe(true);
  });

  it("多個文字 parts 會串接", async () => {
    const f = fakeFetch(() => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "甲" }, { text: "乙" }] } }] }), { status: 200 }));
    expect(await askOnce(f.impl)).toEqual({ ok: true, text: "甲乙" });
  });
});
