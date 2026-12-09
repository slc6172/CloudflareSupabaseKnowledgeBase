import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FULL_TEXT_MIN_SIMILARITY, SEMANTIC_MAX_DISTANCE } from "../../src/worker/search/constants.ts";
import { axisVector } from "../support/fake-embedder.ts";
import { makeAuthHarness } from "./helpers/app.ts";
import { OTHER_ID, OWNER_ID, hs256ForgedWithPublicKey, mintToken, unsignedToken } from "./helpers/auth.ts";

type Harness = Awaited<ReturnType<typeof makeAuthHarness>>;
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
type Obj = Record<string, unknown>;
// hybrid_search_articles 的一列(AI 問答要的欄位)
const hit = (over: Obj = {}) => ({
  id: A, title: "文章甲", excerpt: "摘要", category_id: null, category_name: null, tags: [], created_at: "2026-11-01T00:00:00+00:00", updated_at: "2026-11-02T00:00:00+00:00",
  best_chunk_index: 0, best_chunk_content: "段落內容", semantic_distance: 0.1, lead_content: "文章開頭內容", ...over,
});
const stub = (h: Harness, rows: unknown[] = [hit()]) => h.data.on("hybrid_search_articles", rows);
const rpcs = (h: Harness) => h.data.calls.filter((c) => c.kind === "rpc");
const ask = async (h: Harness, body: unknown) => h.call("POST", "/api/ask", { cookies: await h.loginCookies(), body });

let logs: string[];
beforeEach(() => {
  logs = [];
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((l: unknown) => void logs.push(String(l)));
});
const events = () => logs.map((l) => JSON.parse(l) as Obj).filter((e) => typeof e.event === "string");
afterEach(() => vi.restoreAllMocks());

describe("POST /api/ask(AI 問答,擁有者)", () => {
  it("沒登入 → 401,資料庫完全沒被碰", async () => {
    const h = await makeAuthHarness();
    const res = await h.call("POST", "/api/ask", { body: { question: "什麼是 RAG?", history: [] } });
    expect(res.status).toBe(401);
    expect(h.data.calls).toEqual([]);
  });

  describe("偽造、錯誤、非擁有者的令牌 → 401,資料、嵌入與 Gemini 完全沒被碰", () => {
    const AT = "__Host-kb_at";
    const MODE = "__Host-kb_mode";
    it.each([
      ["非擁有者的有效令牌", (h: Harness) => mintToken({ key: h.key, nowSeconds: h.clock.seconds(), sub: OTHER_ID })],
      ["alg: none 無簽章", (h: Harness) => unsignedToken(h.clock.seconds(), OWNER_ID)],
      ["演算法混淆(HS256 + 公鑰當密鑰)", (h: Harness) => hs256ForgedWithPublicKey(h.key, h.clock.seconds(), OWNER_ID)],
      ["亂碼", () => "garbage.token.value"],
    ])("%s", async (_label, make) => {
      const h = await makeAuthHarness();
      stub(h);
      const res = await h.call("POST", "/api/ask", { cookies: { [AT]: await make(h), [MODE]: "default" }, body: { question: "q" } });
      expect(res.status).toBe(401);
      expect(h.data.calls).toEqual([]);
      expect(h.embedder.calls).toEqual([]);
      expect(h.gemini.calls).toEqual([]);
    });
  });

  it("沒有 CSRF 標頭 → 403,什麼都沒發生(非 GET 路由自動受保護)", async () => {
    const h = await makeAuthHarness();
    stub(h);
    const cookies = await h.loginCookies();
    const res = await h.call("POST", "/api/ask", { cookies, body: { question: "q" }, headers: { "X-KB-CSRF": "" } });
    expect(res.status).toBe(403);
    expect(h.data.calls).toEqual([]);
    expect(h.gemini.calls).toEqual([]);
  });

  it("沒有設定 GEMINI_API_KEY → 503(通用訊息),不嵌入、不查資料庫", async () => {
    const h = await makeAuthHarness();
    (h.services as { gemini: unknown }).gemini = null;

    const res = await ask(h, { question: "什麼是 RAG?", history: [] });

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ code: "ai_not_configured", message: "AI 問答尚未設定完成" });
    expect(h.embedder.calls).toEqual([]);
    expect(h.data.calls).toEqual([]);
  });

  describe("請求驗證(都在嵌入、查資料庫、呼叫 Gemini 之前)", () => {
    const turn = { question: "上一題", answer: "上一答" };
    it.each([
      ["body 不是物件", ["x"]],
      ["body 是字串", "x"],
      ["沒有 question", { history: [] }],
      ["question 不是字串", { question: 5 }],
      ["question 全是空白", { question: "   \n " }],
      ["夾帶未知欄位(onlyPublished)", { question: "q", onlyPublished: false }],
      ["夾帶未知欄位(matchCount)", { question: "q", matchCount: 100 }],
      ["夾帶未知欄位(model)", { question: "q", model: "gemini-3.8-flash" }],
      ["history 不是陣列", { question: "q", history: "x" }],
      ["history 項目不是物件", { question: "q", history: ["x"] }],
      ["history 項目缺 answer", { question: "q", history: [{ question: "a" }] }],
      ["history 項目缺 question", { question: "q", history: [{ answer: "a" }] }],
      ["history 項目的 answer 不是字串", { question: "q", history: [{ question: "a", answer: 5 }] }],
      ["history 項目夾帶未知欄位", { question: "q", history: [{ ...turn, role: "system" }] }],
      ["history 超過 50 則", { question: "q", history: Array.from({ length: 51 }, () => turn) }],
    ])("%s → 400,沒有任何呼叫", async (_label, body) => {
      const h = await makeAuthHarness();
      const res = await ask(h, body);
      expect(res.status).toBe(400);
      expect(h.embedder.calls).toEqual([]);
      expect(h.data.calls).toEqual([]);
      expect(h.gemini.calls).toEqual([]);
    });

    it("question 超過 QUERY_MAX_CHARS → 400 query_too_long;剛好等於上限則通過驗證", async () => {
      const h = await makeAuthHarness({ queryMaxChars: 10 });
      const tooLong = await ask(h, { question: "字".repeat(11) });
      expect(tooLong.status).toBe(400);
      expect(await tooLong.json()).toEqual({ code: "query_too_long", message: "問題最多 10 字" });
      expect(h.data.calls).toEqual([]);

      const exact = await ask(h, { question: "字".repeat(10) });
      expect(exact.status).not.toBe(400);
    });

    it("history 可以省略;剛好 50 則通過驗證", async () => {
      const h = await makeAuthHarness();
      expect((await ask(h, { question: "q" })).status).not.toBe(400);
      expect((await ask(h, { question: "q", history: Array.from({ length: 50 }, () => turn) })).status).not.toBe(400);
    });

    it("不是 application/json → 415;本文超過 256 KiB → 413", async () => {
      const h = await makeAuthHarness();
      const cookies = await h.loginCookies();
      expect((await h.call("POST", "/api/ask", { cookies, rawBody: '{"question":"q"}', contentType: "text/plain" })).status).toBe(415);
      expect((await h.call("POST", "/api/ask", { cookies, body: { question: "q", history: [{ question: "a".repeat(256 * 1024), answer: "b" }] } })).status).toBe(413);
      expect(h.data.calls).toEqual([]);
    });
  });

  describe("檢索與回答", () => {
    it("以使用者 JWT 呼叫 hybrid_search_articles(固定參數、只限已發布、取文章開頭的節錄長度);查詢嵌入計入擁有者額度;回傳 Gemini 的答案", async () => {
      const h = await makeAuthHarness();
      stub(h);

      const res = await ask(h, { question: "  什麼是 RAG?  ", history: [] });

      expect(res.status).toBe(200);
      expect(((await res.json()) as Obj).answer).toBe("假的答案");
      expect(h.embedder.calls).toEqual([["什麼是 RAG?"]]);
      expect(rpcs(h)).toHaveLength(1);
      const call = rpcs(h)[0]!;
      expect(call.name).toBe("hybrid_search_articles");
      expect(call.auth.kind).toBe("user");
      expect(call.args).toEqual({
        p_query: "什麼是 RAG?",
        p_embedding: JSON.stringify(axisVector("什麼是 RAG?".length)),
        p_match_count: 8,
        p_max_distance: SEMANTIC_MAX_DISTANCE,
        p_min_similarity: FULL_TEXT_MIN_SIMILARITY,
        p_only_published: true,
        p_lead_chars: 1500,
      });
      // 擁有者額度,不碰匿名的每 IP / 全站額度
      expect(h.embedQuota.calls).toEqual(["hitOwnerDaily"]);
      expect(h.gemini.calls).toHaveLength(1);
    });

    it("同一個問題再問一次 → 取用查詢向量快取:只嵌入一次,額度只計一次", async () => {
      const h = await makeAuthHarness();
      stub(h);
      await ask(h, { question: "同一個問題" });
      await ask(h, { question: "同一個問題" });
      expect(h.embedder.calls).toHaveLength(1);
      expect(h.embedQuota.ownerDaily).toBe(1);
      expect(rpcs(h)).toHaveLength(2);
    });

    it("篇數與節錄長度取自設定(RAG_MATCH_COUNT / RAG_EXCERPT_MAX_CHARS)", async () => {
      const h = await makeAuthHarness({ ragMatchCount: 3, ragExcerptMaxChars: 400 });
      stub(h);
      await ask(h, { question: "q" });
      expect(rpcs(h)[0]!.args).toMatchObject({ p_match_count: 3, p_lead_chars: 400 });
    });

    it("答案連同「有送出節錄的文章」一起回傳:只有 id、標題、分類名稱,不含段落或本文", async () => {
      const h = await makeAuthHarness();
      const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      stub(h, [hit({ category_name: "維運" }), hit({ id: B, title: "文章乙", best_chunk_index: null, best_chunk_content: null, lead_content: "乙的開頭" })]);

      const body = (await (await ask(h, { question: "q" })).json()) as Obj;

      expect(body).toEqual({
        answer: "假的答案",
        sources: [
          { id: A, title: "文章甲", categoryName: "維運" },
          { id: B, title: "文章乙", categoryName: null },
        ],
      });
      expect(JSON.stringify(body)).not.toMatch(/段落內容|乙的開頭/);
    });

    it("提示詞:節錄在最後一個 user 輪(命中段落或文章開頭),歷史在前;沒有節錄可用的文章不送也不列為來源", async () => {
      const h = await makeAuthHarness();
      const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
      stub(h, [hit(), hit({ id: C, title: "沒內容", best_chunk_index: null, best_chunk_content: null, lead_content: null })]);

      const body = (await (await ask(h, { question: "問題二", history: [{ question: "問題一", answer: "回答一" }] })).json()) as { sources: unknown[] };

      expect(body.sources).toHaveLength(1);
      const { system, turns } = h.gemini.calls[0]!;
      expect(system).not.toContain("段落內容");
      expect(turns.map((t) => t.role)).toEqual(["user", "model", "user"]);
      expect(turns.slice(0, 2).map((t) => t.text)).toEqual(["問題一", "回答一"]);
      expect(turns[2]!.text).toContain("[1] 〈文章甲〉(第 1 段)\n段落內容");
      expect(turns[2]!.text).not.toContain("沒內容");
      expect(turns[2]!.text.endsWith("問題二")).toBe(true);
    });

    it("歷史依 RAG_HISTORY_MAX_CHARS 截斷(丟最舊的整輪)", async () => {
      const h = await makeAuthHarness({ ragHistoryMaxChars: 1000 });
      stub(h);
      const history = [{ question: "舊".repeat(600), answer: "舊".repeat(600) }, { question: "新問", answer: "新答" }];
      await ask(h, { question: "q", history });
      expect(h.gemini.calls[0]!.turns.slice(0, -1).map((t) => t.text)).toEqual(["新問", "新答"]);
    });

    it("沒有任何相關文章(空結果,或全都沒有節錄)→ 200 noRelevantArticles,不呼叫 Gemini", async () => {
      for (const rows of [[], [hit({ best_chunk_index: null, best_chunk_content: null, lead_content: null })]]) {
        const h = await makeAuthHarness();
        stub(h, rows);
        const res = await ask(h, { question: "q" });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ answer: null, noRelevantArticles: true, sources: [] });
        expect(h.gemini.calls).toEqual([]);
      }
    });
  });

  describe("失敗處理(對使用者只有通用訊息;細節只進日誌的固定欄位)", () => {
    const SECRET_QUESTION = "我的私人問題內容-XYZ";
    const noGemini = (h: Harness) => expect(h.gemini.calls).toEqual([]);

    it.each([
      ["擁有者每日嵌入額度用完", (h: Harness) => { h.embedQuota.ownerDaily = h.config.ownerEmbedDailySoftLimit; }],
      ["嵌入服務失敗", (h: Harness) => { h.embedder.failWith = "unavailable"; }],
      ["Limiter 不可用", (h: Harness) => { h.embedQuota.down = true; }],
    ])("無法取得查詢向量(%s)→ 503 ai_retrieval_unavailable;不降級成純關鍵字、不查資料庫、不呼叫 Gemini", async (_label, setup) => {
      const h = await makeAuthHarness();
      stub(h);
      setup(h);
      const res = await ask(h, { question: SECRET_QUESTION });
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ code: "ai_retrieval_unavailable", message: "目前無法檢索文章(額度用完或服務忙碌),請稍後再試" });
      expect(rpcs(h)).toEqual([]);
      noGemini(h);
      expect(logs.join("\n")).not.toContain(SECRET_QUESTION);
    });

    it("檢索 RPC 失敗 → 502 data_unavailable,不呼叫 Gemini,日誌只記類別", async () => {
      const h = await makeAuthHarness();
      h.data.fail("hybrid_search_articles", "upstream_error");
      const res = await ask(h, { question: SECRET_QUESTION });
      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ code: "data_unavailable", message: "資料服務暫時無法使用" });
      noGemini(h);
      expect(events()).toContainEqual({ level: "error", event: "data_upstream_error", requestId: expect.any(String), route: "POST /api/ask", reason: "upstream_error" });
    });

    it.each([
      ["結果不是陣列", { rows: [] }],
      ["列缺少 id", [{ title: "x" }]],
      ["列的 title 不是字串", [{ id: A, title: 5 }]],
      ["列是 null", [null]],
    ])("檢索結果形狀不對(%s)→ 502 data_unavailable,不呼叫 Gemini", async (_label, rows) => {
      const h = await makeAuthHarness();
      h.data.on("hybrid_search_articles", rows);
      const res = await ask(h, { question: "q" });
      expect(res.status).toBe(502);
      expect(((await res.json()) as Obj).code).toBe("data_unavailable");
      noGemini(h);
      expect(events().some((e) => e.event === "data_upstream_error" && e.reason === "invalid_shape")).toBe(true);
    });

    it.each([
      ["額度用完", { ok: false, reason: "quota", status: 429 }, 429, "ai_quota_exhausted", "AI 額度已用完,請稍後再試"],
      ["逾時", { ok: false, reason: "timeout" }, 504, "ai_timeout", "AI 回應逾時,請再試一次"],
      ["上游錯誤", { ok: false, reason: "upstream", status: 503 }, 502, "ai_unavailable", "AI 服務暫時無法使用"],
      ["沒有產生文字", { ok: false, reason: "empty" }, 502, "ai_empty", "AI 沒有產生回答,請換個問法再試"],
    ])("Gemini 失敗:%s → 對應的狀態碼與通用訊息;日誌只有 ai_error 固定欄位,不含問題、節錄或金鑰", async (_label, next, status, code, message) => {
      const h = await makeAuthHarness();
      stub(h);
      h.gemini.next = next as never;
      const res = await ask(h, { question: SECRET_QUESTION });
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ code, message });
      const log = events().filter((e) => e.event === "ai_error");
      expect(log).toEqual([{ level: "error", event: "ai_error", requestId: expect.any(String), route: "POST /api/ask", reason: (next as Obj).reason, ...("status" in next ? { status: (next as Obj).status } : {}) }]);
      expect(logs.join("\n")).not.toMatch(new RegExp(`${SECRET_QUESTION}|段落內容|文章開頭內容`));
    });
  });

  describe("用量計數:今日 AI 問答次數(只在真的呼叫 Gemini 時計,成功或失敗都算一次;重試或換模型不另計)", () => {
    it("呼叫了 Gemini → 計 1;Gemini 失敗也計 1(額度已經被消耗)", async () => {
      const ok = await makeAuthHarness();
      stub(ok);
      await ask(ok, { question: "q" });
      expect(ok.usage.asks).toBe(1);

      const failed = await makeAuthHarness();
      stub(failed);
      failed.gemini.next = { ok: false, reason: "quota", status: 429 };
      await ask(failed, { question: "q" });
      expect(failed.usage.asks).toBe(1);
    });

    it.each([
      ["沒有相關文章(沒呼叫 Gemini)", async (h: Harness) => { stub(h, []); return ask(h, { question: "q" }); }],
      ["請求驗證失敗", async (h: Harness) => ask(h, { question: 5 })],
      ["取不到查詢向量", async (h: Harness) => { h.embedder.failWith = "unavailable"; return ask(h, { question: "q" }); }],
      ["檢索失敗", async (h: Harness) => { h.data.fail("hybrid_search_articles", "upstream_error"); return ask(h, { question: "q" }); }],
      ["沒有設定 Gemini", async (h: Harness) => { (h.services as { gemini: unknown }).gemini = null; return ask(h, { question: "q" }); }],
      ["沒登入", async (h: Harness) => h.call("POST", "/api/ask", { body: { question: "q" } })],
    ])("%s → 不計", async (_label, run) => {
      const h = await makeAuthHarness();
      await run(h);
      expect(h.usage.asks).toBe(0);
    });
  });
});

