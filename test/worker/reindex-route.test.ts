import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMBEDDING_MODEL } from "../../src/worker/embedding/constants.ts";
import { EMBEDDING_BATCH_SIZE } from "../../src/worker/embedding/workers-ai.ts";
import { axisVector } from "../support/fake-embedder.ts";
import { hs256ForgedWithPublicKey, mintToken, OTHER_ID, OWNER_ID, unsignedToken } from "./helpers/auth.ts";
import { makeAuthHarness } from "./helpers/app.ts";

// POST /api/admin/reindex:分批重建向量(僅擁有者)。重建在 Worker 內執行。
let logs: string[];
beforeEach(() => {
  logs = [];
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((l: unknown) => void logs.push(String(l)));
});
const events = () => logs.map((l) => JSON.parse(l)).filter((e) => typeof e.event === "string");
afterEach(() => vi.restoreAllMocks());

type Harness = Awaited<ReturnType<typeof makeAuthHarness>>;
type Obj = Record<string, unknown>;

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
// updated_at 帶微秒(PostgREST 的字串):Worker 必須原樣傳回,不能經過 Date 轉換
const article = (n: number, content: string, title = `文章${n}`) => ({ id: uuid(n), title, content_md: content, updated_at: `2026-11-01T01:02:03.${String(n).padStart(6, "0")}+00:00` });

const reindex = async (h: Harness, body: unknown = {}) => h.call("POST", "/api/admin/reindex", { body, cookies: await h.loginCookies() });
const rpcCalls = (h: Harness, name: string) => h.data.calls.filter((c) => c.kind === "rpc" && c.name === name);

/** 假資料層:待重建清單(依 id 排序,尊重 p_after / p_limit)、寫回結果、待重建筆數 */
function seedPending(h: Harness, articles: Array<ReturnType<typeof article>>, options: { replace?: (id: string) => boolean | "fail"; pendingAfter?: number } = {}) {
  h.data.onCall("articles_needing_reindex", (args) => {
    const after = args.p_after as string | null;
    return articles.filter((a) => after === null || a.id > after).slice(0, args.p_limit as number);
  });
  h.data.onCall("replace_article_chunks", (args) => (options.replace ? options.replace(args.p_article_id as string) : true));
  h.data.on("count_articles_needing_reindex", options.pendingAfter ?? 0);
}

describe("主流程", () => {
  it("把待重建的文章切段、合併嵌入(一次呼叫)、逐篇以 replace_article_chunks 寫回,並回報進度", async () => {
    const h = await makeAuthHarness();
    const a = article(1, "內文一");
    const b = article(2, "甲".repeat(1600)); // 1,600 字 → 兩段(1,500 + 100)
    seedPending(h, [a, b]);

    const res = await reindex(h);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ processed: 2, skipped: 0, failed: 0, pending: 0, next: null });

    // 取清單:帶目前模型、每批 20 篇、沒有游標;以擁有者的身分呼叫
    expect(rpcCalls(h, "articles_needing_reindex").map((c) => c.args)).toEqual([{ p_model: EMBEDDING_MODEL, p_limit: 20, p_after: null }]);
    expect(rpcCalls(h, "articles_needing_reindex")[0]!.auth.kind).toBe("user");

    // 嵌入:全部段落合併成一次呼叫,文字是「標題 + 空行 + 段落」
    expect(h.embedder.calls).toEqual([["文章1\n\n內文一", `文章2\n\n${"甲".repeat(1500)}`, `文章2\n\n${"甲".repeat(100)}`]]);

    // 寫回:原樣傳回 updated_at(競態保護用)、段落與向量、目前模型
    const vec = (text: string) => JSON.stringify(axisVector(text.length));
    expect(rpcCalls(h, "replace_article_chunks").map((c) => c.args)).toEqual([
      { p_article_id: a.id, p_expected_updated_at: a.updated_at, p_chunks: [{ content: "內文一", embedding: vec("文章1\n\n內文一") }], p_model: EMBEDDING_MODEL },
      {
        p_article_id: b.id,
        p_expected_updated_at: b.updated_at,
        p_chunks: [
          { content: "甲".repeat(1500), embedding: vec(`文章2\n\n${"甲".repeat(1500)}`) },
          { content: "甲".repeat(100), embedding: vec(`文章2\n\n${"甲".repeat(100)}`) },
        ],
        p_model: EMBEDDING_MODEL,
      },
    ]);
    expect(h.embedQuota.ownerDaily).toBe(3); // 以段數計入擁有者額度
  });
});

describe("請求驗證(白名單欄位)", () => {
  it.each([
    ["夾帶未知欄位", { after: null, limit: 5 }],
    ["夾帶內部欄位 model", { model: "@cf/other/model" }],
    ["夾帶 status", { status: "published" }],
    ["after 不是 UUID", { after: "not-a-uuid" }],
    ["after 不是字串", { after: 5 }],
    ["本文是陣列", [] as unknown],
    ["本文是字串", "x" as unknown],
  ])("%s → 400,資料庫、嵌入、額度都沒被碰", async (_label, body) => {
    const h = await makeAuthHarness();
    seedPending(h, [article(1, "內文")]);
    const res = await reindex(h, body);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("bad_request");
    expect(h.data.calls).toEqual([]);
    expect(h.embedder.calls).toEqual([]);
    expect(h.embedQuota.calls).toEqual([]);
  });

  it("空物件接受;after 原樣傳給取清單的 RPC", async () => {
    const h = await makeAuthHarness();
    seedPending(h, []);
    const cookies = await h.loginCookies();
    expect((await h.call("POST", "/api/admin/reindex", { cookies, body: {} })).status).toBe(200);
    expect(rpcCalls(h, "articles_needing_reindex")[0]!.args.p_after).toBeNull();
    expect((await h.call("POST", "/api/admin/reindex", { cookies, body: { after: uuid(7) } })).status).toBe(200);
    expect(rpcCalls(h, "articles_needing_reindex")[1]!.args.p_after).toBe(uuid(7));
  });
});

describe("游標與完成", () => {
  it("清單是空的 → 不計額度、不嵌入、不寫回;回報 pending 與 next: null", async () => {
    const h = await makeAuthHarness();
    seedPending(h, [], { pendingAfter: 0 });
    const res = await reindex(h);
    expect(await res.json()).toEqual({ processed: 0, skipped: 0, failed: 0, pending: 0, next: null });
    expect(h.embedder.calls).toEqual([]);
    expect(h.embedQuota.calls).toEqual([]);
    expect(rpcCalls(h, "replace_article_chunks")).toEqual([]);
  });

  it("這批取滿 20 篇(後面可能還有)→ next 是最後一篇的 id;pending 是處理後的剩餘筆數", async () => {
    const h = await makeAuthHarness();
    const all = Array.from({ length: 25 }, (_, i) => article(i + 1, `內文${i}`));
    seedPending(h, all, { pendingAfter: 5 });
    const first = (await (await reindex(h)).json()) as Obj;
    expect(first).toEqual({ processed: 20, skipped: 0, failed: 0, pending: 5, next: uuid(20) });
    const second = (await (await reindex(h, { after: first.next })).json()) as Obj;
    expect(second).toMatchObject({ processed: 5, next: null });
    expect(rpcCalls(h, "articles_needing_reindex").map((c) => c.args.p_after)).toEqual([null, uuid(20)]);
  });
});

describe("每批上限與子請求(免費方案單次請求 50 個)", () => {
  // 子請求的計法(保守:Durable Object 與 AI binding 的呼叫是否算入 50,官方文件未說明,所以全部算):
  // 每個資料層呼叫 1、每個額度呼叫 1、每個 AI 呼叫 1(真實的嵌入器每 EMBEDDING_BATCH_SIZE 段送一次 AI)
  const subrequests = (h: Harness) => h.data.calls.length + h.embedQuota.calls.length + h.embedder.calls.reduce((n, texts) => n + Math.ceil(texts.length / EMBEDDING_BATCH_SIZE), 0);
  const LIMIT = 50;
  // 單批最壞:取清單 1 + 額度 1 + AI ⌈60 / 20⌉ = 3 + 寫回 20 + 計數 1 = 26(留給驗證、限流等其餘約 24 次)
  const WORST_CASE = 26;

  it.each([
    ["25 篇各 1 段", Array.from({ length: 25 }, (_, i) => article(i + 1, `內文${i}`)), 20],
    ["25 篇各 3 段(3,100 字)", Array.from({ length: 25 }, (_, i) => article(i + 1, "甲".repeat(3100))), 20],
    ["3 篇各 40 段(單篇上限)", Array.from({ length: 3 }, (_, i) => article(i + 1, "乙".repeat(1500 * 40))), 1],
  ])("%s:一批最多處理 20 篇、60 段,單次請求的子請求數遠低於上限", async (_label, articles, processed) => {
    const h = await makeAuthHarness();
    seedPending(h, articles, { pendingAfter: articles.length - processed });
    const res = await reindex(h);
    const body = (await res.json()) as Obj;
    expect(res.status).toBe(200);
    expect(body.processed).toBe(processed);
    expect(subrequests(h)).toBeLessThanOrEqual(WORST_CASE);
    expect(subrequests(h)).toBeLessThan(LIMIT);
  });

  it("段數超過 60 就停在前面(至少處理 1 篇);next 指向最後處理的那篇,下一輪從那裡接續", async () => {
    const h = await makeAuthHarness();
    // 每篇 30 段:前兩篇共 60 段剛好放得下,第三篇會超過 → 本批 2 篇
    const all = Array.from({ length: 4 }, (_, i) => article(i + 1, "丙".repeat(1500 * 30)));
    seedPending(h, all, { pendingAfter: 2 });
    const body = (await (await reindex(h)).json()) as Obj;
    expect(body).toMatchObject({ processed: 2, next: uuid(2) });
    expect(h.embedQuota.ownerDaily).toBe(60);
    expect(h.embedder.calls).toHaveLength(1);
    expect(h.embedder.calls[0]).toHaveLength(60);
    expect(rpcCalls(h, "replace_article_chunks").map((c) => c.args.p_article_id)).toEqual([uuid(1), uuid(2)]);
  });
});

describe("額度與嵌入失敗:整批什麼都不寫,待重建清單維持原狀", () => {
  const code = async (res: Response) => ((await res.json()) as { code: string }).code;
  const nothingWritten = (h: Harness) => expect(rpcCalls(h, "replace_article_chunks")).toEqual([]);

  it("超過擁有者每日額度 → 429 embedding_quota_exceeded;計數在嵌入之前,AI 沒被呼叫,記 quota_exhausted", async () => {
    const h = await makeAuthHarness({ ownerEmbedDailySoftLimit: 2 });
    seedPending(h, [article(1, "甲".repeat(1600))]); // 2 段 → 恰好等於上限,可以
    expect((await reindex(h)).status).toBe(200);
    seedPending(h, [article(2, "乙")]); // 累計 3 > 2
    const callsBefore = h.embedder.calls.length;
    const res = await reindex(h);
    expect(res.status).toBe(429);
    expect(await code(res)).toBe("embedding_quota_exceeded");
    expect(h.embedder.calls.length).toBe(callsBefore);
    expect(rpcCalls(h, "replace_article_chunks")).toHaveLength(1); // 只有第一次的那篇
    expect(events().some((e) => e.event === "quota_exhausted" && e.reason === "owner_daily")).toBe(true);
  });

  it("Limiter 不可用 → 502 embedding_unavailable(額度型資源 fail closed),AI 與寫回都沒被碰", async () => {
    const h = await makeAuthHarness();
    seedPending(h, [article(1, "內文")]);
    h.embedQuota.down = true;
    const res = await reindex(h);
    expect(res.status).toBe(502);
    expect(await code(res)).toBe("embedding_unavailable");
    expect(h.embedder.calls).toEqual([]);
    nothingWritten(h);
  });

  it("沒有 AI binding(embedder 為 null)→ 502 embedding_unavailable", async () => {
    const h = await makeAuthHarness();
    seedPending(h, [article(1, "內文")]);
    (h.services as { embedder: unknown }).embedder = null;
    const res = await reindex(h);
    expect(res.status).toBe(502);
    expect(await code(res)).toBe("embedding_unavailable");
    expect(h.embedQuota.calls).toEqual([]); // 沒有 AI 就沒有東西可計:不扣額度
    nothingWritten(h);
  });

  it("嵌入服務暫時不可用 → 502 embedding_unavailable,什麼都沒寫(之後再按會從同一篇接續),日誌只記類別", async () => {
    const h = await makeAuthHarness();
    seedPending(h, [article(1, "機密內文")]);
    h.embedder.failWith = "unavailable";
    const res = await reindex(h);
    expect(res.status).toBe(502);
    expect(await code(res)).toBe("embedding_unavailable");
    nothingWritten(h);
    expect(events().some((e) => e.event === "embedding_error" && e.reason === "unavailable")).toBe(true);
    expect(logs.join("\n")).not.toMatch(/機密/);
  });

  it("回應的形狀或維度不符(例如換了維度不同的模型)→ 409 schema_migration_required,提示需要 schema 遷移;什麼都沒寫", async () => {
    const h = await makeAuthHarness();
    seedPending(h, [article(1, "內文")]);
    h.embedder.failWith = "invalid_response";
    const res = await reindex(h);
    expect(res.status).toBe(409);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe("schema_migration_required");
    expect(body.message).toContain("schema 遷移");
    nothingWritten(h);
  });

  it("嵌入器回傳的向量數量與段數不符 → 同樣視為回應不符(409),不寫入任何東西", async () => {
    const h = await makeAuthHarness();
    seedPending(h, [article(1, "內文"), article(2, "內文二")]);
    h.embedder.embed = async () => [[1]] as never; // 2 段只回 1 個
    const res = await reindex(h);
    expect(res.status).toBe(409);
    nothingWritten(h);
  });

  it("取待重建清單失敗 → 502 data_unavailable;額度與 AI 都沒被碰", async () => {
    const h = await makeAuthHarness();
    h.data.fail("articles_needing_reindex", "upstream_error");
    const res = await reindex(h);
    expect(res.status).toBe(502);
    expect(await code(res)).toBe("data_unavailable");
    expect(h.embedQuota.calls).toEqual([]);
    expect(h.embedder.calls).toEqual([]);
  });

  it("待重建清單的回應不是陣列(形狀不符)→ 502 data_unavailable,不是 500;額度與 AI 都沒被碰", async () => {
    const h = await makeAuthHarness();
    h.data.on("articles_needing_reindex", { unexpected: "shape" });
    const res = await reindex(h);
    expect(res.status).toBe(502);
    expect(await code(res)).toBe("data_unavailable");
    expect(h.embedQuota.calls).toEqual([]);
    expect(h.embedder.calls).toEqual([]);
  });

  it.each([
    ["缺 content_md", { id: uuid(1), title: "標題", updated_at: "2026-11-01T01:02:03.000001+00:00" }],
    ["content_md 不是字串", { id: uuid(1), title: "標題", content_md: 5, updated_at: "2026-11-01T01:02:03.000001+00:00" }],
    ["id 不是 UUID", { id: "not-a-uuid", title: "標題", content_md: "內文", updated_at: "2026-11-01T01:02:03.000001+00:00" }],
    ["缺 updated_at", { id: uuid(1), title: "標題", content_md: "內文" }],
    ["整列是 null", null],
  ])("待重建清單裡有不合格的資料列(%s)→ 502 data_unavailable;額度、AI、寫回都沒被碰", async (_label, row) => {
    const h = await makeAuthHarness();
    h.data.on("articles_needing_reindex", [row]);
    const res = await reindex(h);
    expect(res.status).toBe(502);
    expect(await code(res)).toBe("data_unavailable");
    expect(h.embedQuota.calls).toEqual([]);
    expect(h.embedder.calls).toEqual([]);
    expect(rpcCalls(h, "replace_article_chunks")).toEqual([]);
  });
});

describe("單篇結果:一篇的問題不影響其他篇", () => {
  it("寫回回 false(期間文章被改過)→ 算 skipped,不算失敗;其餘照常", async () => {
    const h = await makeAuthHarness();
    seedPending(h, [article(1, "甲"), article(2, "乙"), article(3, "丙")], { replace: (id) => id !== uuid(2) });
    const body = (await (await reindex(h)).json()) as Obj;
    expect(body).toMatchObject({ processed: 2, skipped: 1, failed: 0, next: null });
    expect(rpcCalls(h, "replace_article_chunks")).toHaveLength(3);
  });

  it.each([
    ["資料服務失敗(upstream_error)", "upstream_error" as const],
    ["資料服務連線失敗(network_error)", "network_error" as const],
    ["資料庫拒絕(bad_request,例如文章在重建期間被刪除)", "bad_request" as const],
  ])("%s → 該篇算 failed、維持原狀;前後的文章照常處理,不中斷", async (_label, reason) => {
    const h = await makeAuthHarness();
    seedPending(h, [article(1, "甲"), article(2, "乙"), article(3, "丙")]);
    h.data.onResult("replace_article_chunks", (args) => (args.p_article_id === uuid(2) ? { ok: false, reason } : { ok: true, data: true }));
    const res = await reindex(h);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ processed: 2, skipped: 0, failed: 1, pending: 0, next: null });
    expect(rpcCalls(h, "replace_article_chunks").map((c) => c.args.p_article_id)).toEqual([uuid(1), uuid(2), uuid(3)]);
    expect(events().length + logs.length).toBeGreaterThan(0);
    expect(logs.join("\n")).not.toMatch(/乙/); // 日誌不含文章內容
  });

  it("內容超過 40 段的文章 → failed,不嵌入、不計額度;其他文章照常", async () => {
    const h = await makeAuthHarness();
    seedPending(h, [article(1, "甲"), article(2, "丁".repeat(1500 * 41)), article(3, "丙")]);
    const body = (await (await reindex(h)).json()) as Obj;
    expect(body).toMatchObject({ processed: 2, failed: 1 });
    expect(h.embedder.calls).toEqual([["文章1\n\n甲", "文章3\n\n丙"]]);
    expect(h.embedQuota.ownerDaily).toBe(2);
    expect(rpcCalls(h, "replace_article_chunks").map((c) => c.args.p_article_id)).toEqual([uuid(1), uuid(3)]);
  });

  it("這批全部都是過長的文章 → 不計額度、不呼叫 AI;游標照樣往前(不會卡在同一批)", async () => {
    const h = await makeAuthHarness();
    seedPending(h, [article(1, "丁".repeat(1500 * 41)), article(2, "丁".repeat(1500 * 41))]);
    const body = (await (await reindex(h)).json()) as Obj;
    expect(body).toMatchObject({ processed: 0, failed: 2, next: null });
    expect(h.embedQuota.calls).toEqual([]);
    expect(h.embedder.calls).toEqual([]);
  });

  it("取待重建筆數失敗 → 仍回 200,pending 是 null(前端顯示「—」)", async () => {
    const h = await makeAuthHarness();
    seedPending(h, [article(1, "甲")]);
    h.data.fail("count_articles_needing_reindex", "upstream_error");
    const res = await reindex(h);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ processed: 1, pending: null });
  });
});

describe("存取:只有擁有者", () => {
  const untouched = (h: Harness) => {
    expect(h.data.calls).toEqual([]);
    expect(h.embedder.calls).toEqual([]);
    expect(h.embedQuota.calls).toEqual([]);
  };

  it("沒登入 → 401;資料庫、AI、額度都沒被碰", async () => {
    const h = await makeAuthHarness();
    seedPending(h, [article(1, "內文")]);
    const res = await h.call("POST", "/api/admin/reindex", { body: {} });
    expect(res.status).toBe(401);
    untouched(h);
  });

  it.each([
    ["非擁有者的有效令牌", (h: Harness) => mintToken({ key: h.key, nowSeconds: h.clock.seconds(), sub: OTHER_ID })],
    ["alg: none 無簽章", (h: Harness) => unsignedToken(h.clock.seconds(), OWNER_ID)],
    ["演算法混淆", (h: Harness) => hs256ForgedWithPublicKey(h.key, h.clock.seconds(), OWNER_ID)],
    ["亂碼", () => "garbage.token.value"],
  ])("%s → 401;沒有嵌入、沒有寫回、沒有額度被消耗", async (_label, make) => {
    const h = await makeAuthHarness();
    seedPending(h, [article(1, "內文")]);
    const res = await h.call("POST", "/api/admin/reindex", { body: {}, cookies: { "__Host-kb_at": await make(h), "__Host-kb_mode": "default" } });
    expect(res.status).toBe(401);
    untouched(h);
  });

  it("缺 CSRF 標頭 / 來源不符 → 403(在任何處理之前)", async () => {
    const h = await makeAuthHarness();
    seedPending(h, [article(1, "內文")]);
    const cookies = await h.loginCookies();
    h.data.calls.length = 0;
    expect((await h.call("POST", "/api/admin/reindex", { body: {}, cookies, headers: { "X-KB-CSRF": "" } })).status).toBe(403);
    expect((await h.call("POST", "/api/admin/reindex", { body: {}, cookies, headers: { Origin: "https://evil.example" } })).status).toBe(403);
    untouched(h);
  });

  it("GET 不能觸發重建(405 或 404),不會執行任何處理", async () => {
    const h = await makeAuthHarness();
    seedPending(h, [article(1, "內文")]);
    const res = await h.call("GET", "/api/admin/reindex", { cookies: await h.loginCookies() });
    expect([404, 405]).toContain(res.status);
    expect(rpcCalls(h, "replace_article_chunks")).toEqual([]);
  });
});
