import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMBEDDING_MODEL } from "../../src/worker/embedding/constants.ts";
import { makeAuthHarness } from "./helpers/app.ts";
import { axisVector } from "../support/fake-embedder.ts";

type Harness = Awaited<ReturnType<typeof makeAuthHarness>>;
let logs: string[];
beforeEach(() => {
  logs = [];
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((l: unknown) => void logs.push(String(l)));
});
afterEach(() => vi.restoreAllMocks());

const ART = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const CAT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const T1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const T2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const savedRow = (over: Record<string, unknown> = {}) => ({
  id: ART, title: "標題", content_md: "內文", category_id: null, status: "draft",
  created_at: "2026-11-01T00:00:00+00:00", updated_at: "2026-11-02T00:00:00+00:00", ...over,
});
/** 讓 save_article 依參數回傳「寫入後的列」,並讓 select articles 回傳目前狀態 */
function stub(h: Harness, current: { title: string; content_md: string; status: string; updated_at?: unknown } | null = null) {
  h.data.onCall("save_article", (args) => {
    const f = (args.p_fields ?? {}) as Record<string, unknown>;
    return savedRow({ ...(current ?? {}), ...f });
  });
  h.data.on("articles", current ? [current] : []);
}
const saves = (h: Harness) => h.data.calls.filter((c) => c.kind === "rpc" && c.name === "save_article");
const writes = (h: Harness) => h.data.calls.filter((c) => c.kind !== "select");
const events = () => logs.map((l) => JSON.parse(l)).filter((e) => typeof e.event === "string");

describe("存取:寫入路由只有擁有者能用", () => {
  it.each([
    ["POST", "/api/articles", { title: "t", contentMd: "x" }],
    ["PATCH", `/api/articles/${ART}`, { title: "t" }],
    ["DELETE", `/api/articles/${ART}`, undefined],
  ])("%s %s:沒登入 → 401,資料庫與 AI 都完全沒被碰", async (method, path, body) => {
    const h = await makeAuthHarness();
    stub(h);
    const res = await h.call(method, path, { body });
    expect(res.status).toBe(401);
    expect(h.data.calls).toEqual([]);
    expect(h.embedder.calls).toEqual([]);
  });
});

describe("POST /api/articles(建立)", () => {
  it("草稿:不嵌入、不切段;以擁有者的 JWT 呼叫 save_article(id 為 null),回 201 與 camelCase 的文章", async () => {
    const h = await makeAuthHarness();
    stub(h);
    const cookies = await h.loginCookies();
    const res = await h.call("POST", "/api/articles", { cookies, body: { title: "標題", contentMd: "內文", categoryId: CAT, tagIds: [T1, T2] } });

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ id: ART, title: "標題", status: "draft", categoryId: CAT, createdAt: "2026-11-01T00:00:00+00:00", updatedAt: "2026-11-02T00:00:00+00:00" });
    expect(h.embedder.calls).toEqual([]);
    const [call] = saves(h);
    expect(call!.auth).toMatchObject({ kind: "user" });
    expect(call!.args).toEqual({
      p_id: null,
      p_fields: { title: "標題", content_md: "內文", category_id: CAT, status: "draft" },
      p_tag_ids: [T1, T2],
      p_chunks: null,
      p_embedding_model: null,
    });
  });

  it("直接發布:切段 → 每段文字前加標題送去嵌入 → 同一次 save_article 寫入;向量以文字形式({'['…']'})傳給資料庫", async () => {
    const h = await makeAuthHarness();
    stub(h);
    const cookies = await h.loginCookies();
    const p = (c: string) => c.repeat(700);
    const res = await h.call("POST", "/api/articles", { cookies, body: { title: "長文", contentMd: [p("甲"), p("乙"), p("丙")].join("\n\n"), status: "published" } });

    expect(res.status).toBe(201);
    const chunks = [p("甲") + "\n\n" + p("乙"), p("丙")];
    expect(h.embedder.calls).toEqual([chunks.map((c) => `長文\n\n${c}`)]);
    const { args } = saves(h)[0]!;
    expect(args.p_embedding_model).toBe(EMBEDDING_MODEL);
    expect(args.p_chunks).toEqual(chunks.map((c) => ({ content: c, embedding: JSON.stringify(axisVector(`長文\n\n${c}`.length)) })));
    expect((args.p_fields as Record<string, unknown>).status).toBe("published");
    expect(writes(h)).toHaveLength(1); // 只有一次寫入呼叫:文章、標籤、段落同一個交易
  });

  it("沒給 contentMd = 空字串;沒給 status = draft;tagIds / categoryId 可省略", async () => {
    const h = await makeAuthHarness();
    stub(h);
    const cookies = await h.loginCookies();
    expect((await h.call("POST", "/api/articles", { cookies, body: { title: "只有標題" } })).status).toBe(201);
    expect(saves(h)[0]!.args).toEqual({ p_id: null, p_fields: { title: "只有標題", content_md: "", status: "draft" }, p_tag_ids: null, p_chunks: null, p_embedding_model: null });
  });
});

describe("POST:驗證(任何一項不過 → 400,資料庫與 AI 都沒被碰)", () => {
  const bad: Array<[string, unknown]> = [
    ["沒有 title", { contentMd: "x" }],
    ["title 不是字串", { title: 123 }],
    ["title 只有空白", { title: "   " }],
    ["title 超過 200 字", { title: "字".repeat(201) }],
    ["contentMd 不是字串", { title: "t", contentMd: ["x"] }],
    ["categoryId 不是 UUID", { title: "t", categoryId: "abc" }],
    ["tagIds 不是陣列", { title: "t", tagIds: T1 }],
    ["tagIds 含非 UUID", { title: "t", tagIds: [T1, "abc"] }],
    ["tagIds 超過 50 個", { title: "t", tagIds: Array.from({ length: 51 }, (_, i) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(i).padStart(12, "0")}`) }],
    ["status 不合法", { title: "t", status: "archived" }],
    ["夾帶未知欄位(id)", { title: "t", id: ART }],
    ["夾帶未知欄位(created_at)", { title: "t", created_at: "2020-01-01" }],
    ["夾帶未知欄位(embedding)", { title: "t", embedding: [1] }],
    ["主體是陣列", [{ title: "t" }]],
    ["主體是 null", null],
  ];
  it.each(bad)("%s", async (_name, body) => {
    const h = await makeAuthHarness();
    stub(h);
    const cookies = await h.loginCookies();
    const res = await h.call("POST", "/api/articles", { cookies, body });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ code: "bad_request", message: "請求內容不正確" });
    expect(h.data.calls).toEqual([]);
    expect(h.embedder.calls).toEqual([]);
  });

  it("title 前後空白會被修掉;tagIds 重複的會合併", async () => {
    const h = await makeAuthHarness();
    stub(h);
    const cookies = await h.loginCookies();
    await h.call("POST", "/api/articles", { cookies, body: { title: "  標題  ", tagIds: [T1, T1, T2] } });
    expect(saves(h)[0]!.args).toMatchObject({ p_fields: { title: "標題" }, p_tag_ids: [T1, T2] });
  });

  it("不是 JSON → 415;主體超過 256 KB → 413(不信任 Content-Length)", async () => {
    const h = await makeAuthHarness();
    stub(h);
    const cookies = await h.loginCookies();
    expect((await h.call("POST", "/api/articles", { cookies, rawBody: "title=x", contentType: "text/plain" })).status).toBe(415);
    const huge = JSON.stringify({ title: "t", contentMd: "x".repeat(256 * 1024) });
    expect((await h.call("POST", "/api/articles", { cookies, rawBody: huge })).status).toBe(413);
    expect(h.data.calls).toEqual([]);
  });

  it("沒有 CSRF 標頭 → 403,什麼都沒發生", async () => {
    const h = await makeAuthHarness();
    stub(h);
    const cookies = await h.loginCookies();
    const res = await h.call("POST", "/api/articles", { cookies, body: { title: "t" }, headers: { "X-KB-CSRF": "" } });
    expect(res.status).toBe(403);
    expect(h.data.calls).toEqual([]);
  });
});

describe("發布時的嵌入:失敗與超限都不會寫入任何東西", () => {
  it("段數超過 40 → 422 content_too_long;AI 與資料庫都沒被碰(不浪費額度)", async () => {
    const h = await makeAuthHarness();
    stub(h);
    const cookies = await h.loginCookies();
    const res = await h.call("POST", "/api/articles", { cookies, body: { title: "t", contentMd: "a".repeat(1500 * 40 + 1), status: "published" } });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { code: string }).code).toBe("content_too_long");
    expect(h.embedder.calls).toEqual([]);
    expect(h.data.calls).toEqual([]);
  });

  it("恰好 40 段可以發布;同樣的內容存成草稿不受段數限制(草稿不切段)", async () => {
    const h = await makeAuthHarness();
    stub(h);
    const cookies = await h.loginCookies();
    expect((await h.call("POST", "/api/articles", { cookies, body: { title: "t", contentMd: "a".repeat(1500 * 40), status: "published" } })).status).toBe(201);
    expect(h.embedder.calls[0]).toHaveLength(40);
    expect((await h.call("POST", "/api/articles", { cookies, body: { title: "t", contentMd: "a".repeat(1500 * 41), status: "draft" } })).status).toBe(201);
  });

  it.each(["unavailable", "invalid_response"] as const)("嵌入失敗(%s)→ 502 embedding_unavailable,資料庫沒有任何寫入;日誌只記類別,不含標題與內文", async (kind) => {
    const h = await makeAuthHarness();
    stub(h);
    h.embedder.failWith = kind;
    const cookies = await h.loginCookies();
    const res = await h.call("POST", "/api/articles", { cookies, body: { title: "機密標題", contentMd: "機密內文", status: "published" } });
    expect(res.status).toBe(502);
    expect(((await res.json()) as { code: string }).code).toBe("embedding_unavailable");
    expect(writes(h)).toEqual([]);
    const event = events().find((e) => e.event === "embedding_error");
    expect(event).toMatchObject({ reason: kind, route: "POST /api/articles" });
    expect(logs.join("\n")).not.toMatch(/機密/);
  });

  it("嵌入失敗時,草稿照常能存(不依賴 AI)", async () => {
    const h = await makeAuthHarness();
    stub(h);
    h.embedder.failWith = "unavailable";
    const cookies = await h.loginCookies();
    expect((await h.call("POST", "/api/articles", { cookies, body: { title: "t", contentMd: "x" } })).status).toBe(201);
  });

  it("沒有 AI binding(embedder 為 null)→ 發布 502 embedding_unavailable,草稿照常", async () => {
    const h = await makeAuthHarness();
    stub(h);
    (h.services as { embedder: unknown }).embedder = null;
    const cookies = await h.loginCookies();
    expect((await h.call("POST", "/api/articles", { cookies, body: { title: "t", status: "published" } })).status).toBe(502);
    expect(writes(h)).toEqual([]);
    expect((await h.call("POST", "/api/articles", { cookies, body: { title: "t" } })).status).toBe(201);
  });
});

describe("PATCH /api/articles/:id(更新)", () => {
  const published = { title: "舊標題", content_md: "舊內文", status: "published" };
  const draft = { title: "舊標題", content_md: "舊內文", status: "draft" };
  const patch = async (h: Harness, body: unknown, id = ART) => h.call("PATCH", `/api/articles/${id}`, { cookies: await h.loginCookies(), body });

  it("先以擁有者身分讀目前狀態(只要 title、content_md、status、updated_at),再呼叫 save_article(帶 p_id)", async () => {
    const h = await makeAuthHarness();
    stub(h, published);
    const res = await patch(h, { categoryId: CAT });
    expect(res.status).toBe(200);
    const read = h.data.calls.find((c) => c.kind === "select")!;
    expect(read).toMatchObject({ name: "articles", args: { id: `eq.${ART}`, select: "title,content_md,status,updated_at" }, auth: { kind: "user" } });
    expect(saves(h)[0]!.args).toMatchObject({ p_id: ART, p_fields: { category_id: CAT } });
  });

  it.each<[string, Record<string, unknown>, typeof published, boolean]>([
    ["已發布:改內文 → 重新嵌入", { contentMd: "新內文" }, published, true],
    ["已發布:改標題 → 重新嵌入(標題在嵌入文字內)", { title: "新標題" }, published, true],
    ["已發布:標題與內文都沒變 → 不嵌入", { title: "舊標題", contentMd: "舊內文" }, published, false],
    ["已發布:只改標籤 → 不嵌入", { tagIds: [T1] }, published, false],
    ["已發布:只改分類 → 不嵌入", { categoryId: CAT }, published, false],
    ["草稿 → 發布 → 整批重算(即使內容沒變)", { status: "published" }, draft, true],
    ["草稿:改內文 → 不嵌入", { contentMd: "新內文" }, draft, false],
    ["已發布 → 取消發布 → 不嵌入(保留既有段落)", { status: "draft" }, published, false],
    ["取消發布同時改內文 → 不嵌入", { status: "draft", contentMd: "新" }, published, false],
  ])("%s", async (_name, body, current, expected) => {
    const h = await makeAuthHarness();
    stub(h, current);
    expect((await patch(h, body)).status).toBe(200);
    expect(h.embedder.calls.length > 0).toBe(expected);
    const { args } = saves(h)[0]!;
    expect(args.p_chunks !== null).toBe(expected);
    expect(args.p_embedding_model).toBe(expected ? EMBEDDING_MODEL : null);
  });

  it("只改內文時,嵌入文字用「目前的標題」;只給標籤時 p_fields 是 null(不會動到 updated_at)", async () => {
    const h = await makeAuthHarness();
    stub(h, published);
    await patch(h, { contentMd: "新內文" });
    expect(h.embedder.calls).toEqual([["舊標題\n\n新內文"]]);
    const h2 = await makeAuthHarness();
    stub(h2, published);
    await patch(h2, { tagIds: [T1, T2] });
    expect(saves(h2)[0]!.args).toMatchObject({ p_fields: null, p_tag_ids: [T1, T2] });
  });

  it("categoryId: null 明確清除分類(與沒給不同)", async () => {
    const h = await makeAuthHarness();
    stub(h, draft);
    await patch(h, { categoryId: null });
    expect(saves(h)[0]!.args).toMatchObject({ p_fields: { category_id: null } });
  });

  it("文章不存在 → 404,沒有嵌入也沒有寫入;id 不是 UUID → 404", async () => {
    const h = await makeAuthHarness();
    stub(h, null);
    expect((await patch(h, { title: "t" })).status).toBe(404);
    expect((await patch(h, { title: "t" }, "not-a-uuid")).status).toBe(404);
    expect(h.embedder.calls).toEqual([]);
    expect(writes(h)).toEqual([]);
  });

  it.each<[string, unknown]>([
    ["空物件", {}],
    ["未知欄位", { id: ART }],
    ["title 為空", { title: "" }],
    ["status 不合法", { status: "x" }],
    ["不是 JSON 物件", "oops"],
  ])("驗證失敗:%s → 400,連目前狀態都不讀", async (_name, body) => {
    const h = await makeAuthHarness();
    stub(h, published);
    expect((await patch(h, body)).status).toBe(400);
    expect(h.data.calls).toEqual([]);
  });

  it("發布時內容超過 40 段 → 422;嵌入失敗 → 502;兩者都沒有寫入", async () => {
    const h = await makeAuthHarness();
    stub(h, draft);
    expect((await patch(h, { status: "published", contentMd: "a".repeat(1500 * 40 + 1) })).status).toBe(422);
    h.embedder.failWith = "unavailable";
    expect((await patch(h, { status: "published" })).status).toBe(502);
    expect(writes(h)).toEqual([]);
  });

  it("讀目前狀態或 save_article 失敗 → 502(日誌只有類別);標籤不存在(上游 400 / 409)→ 400", async () => {
    const h = await makeAuthHarness();
    stub(h, published);
    h.data.fail("save_article", "upstream_error");
    expect((await patch(h, { title: "新" })).status).toBe(502);
    expect(events().find((e) => e.event === "data_upstream_error")).toMatchObject({ reason: "upstream_error" });
    h.data.fail("save_article", "bad_request");
    expect((await patch(h, { tagIds: [T1] })).status).toBe(400);
    h.data.fail("articles", "network_error");
    expect((await patch(h, { title: "新" })).status).toBe(502);
  });

  it("save_article 回傳的形狀不對 → 502(不信任上游)", async () => {
    const h = await makeAuthHarness();
    stub(h, published);
    h.data.on("save_article", { unexpected: true });
    expect((await patch(h, { title: "新" })).status).toBe(502);
  });
});

describe("DELETE /api/articles/:id", () => {
  it("以擁有者身分刪除並回 { deleted: true };不存在(或被 RLS 擋下)→ 404;id 格式不對 → 404", async () => {
    const h = await makeAuthHarness();
    const cookies = await h.loginCookies();
    h.data.on("delete:articles", [{ id: ART }]);
    const res = await h.call("DELETE", `/api/articles/${ART}`, { cookies });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true });
    // 刪除前會先讀附件物件鍵(見下方「連 Storage 裡的附件物件一起清」);刪除本身仍是以使用者身分、以 id 篩選的單一請求
    expect(h.data.calls.filter((c) => c.kind === "remove")).toHaveLength(1);
    expect(h.data.calls.find((c) => c.kind === "remove")).toMatchObject({ args: { id: `eq.${ART}` }, auth: { kind: "user" } });

    h.data.on("delete:articles", []);
    expect((await h.call("DELETE", `/api/articles/${ART}`, { cookies })).status).toBe(404);
    expect((await h.call("DELETE", "/api/articles/oops", { cookies })).status).toBe(404);
    // 格式不對的 id 完全不碰資料庫;兩次有效的刪除各是「讀附件 → 刪文章」
    expect(h.data.calls.map((c) => `${c.kind}:${c.name}`)).toEqual(["select:attachments", "remove:delete:articles", "select:attachments", "remove:delete:articles"]);
  });

  it("上游失敗 → 502", async () => {
    const h = await makeAuthHarness();
    h.data.fail("delete:articles", "upstream_error");
    expect((await h.call("DELETE", `/api/articles/${ART}`, { cookies: await h.loginCookies() })).status).toBe(502);
  });
});

describe("拥有者每日嵌入上限(OWNER_EMBED_DAILY_SOFT_LIMIT,以「段數」計)", () => {
  const draftRow = { title: "標題", content_md: "內文", status: "draft" };
  const publishNew = (h: Harness, cookies: Record<string, string>, content = "內文") =>
    h.call("POST", "/api/articles", { cookies, body: { title: "T", contentMd: content, status: "published" } });
  const twoChunks = ["甲".repeat(1400), "乙".repeat(1400)].join("\n\n");

  it("發布才計數,而且計的是段數;草稿、沒有重算的更新都不計", async () => {
    const h = await makeAuthHarness();
    stub(h, draftRow);
    const cookies = await h.loginCookies();
    await h.call("POST", "/api/articles", { cookies, body: { title: "草稿", contentMd: twoChunks } });
    expect(h.embedQuota.ownerDaily).toBe(0);
    expect((await publishNew(h, cookies, twoChunks)).status).toBe(201);
    expect(h.embedQuota.ownerDaily).toBe(2);
    await h.call("PATCH", `/api/articles/${ART}`, { cookies, body: { tagIds: [T1] } }); // 只改標籤:不重算
    expect(h.embedQuota.ownerDaily).toBe(2);
  });

  it("計數發生在嵌入之前;超過上限 → 429 embedding_quota_exceeded,AI 與資料庫都沒被碰,記 quota_exhausted;草稿照常能存", async () => {
    const h = await makeAuthHarness({ ownerEmbedDailySoftLimit: 3 });
    stub(h);
    const cookies = await h.loginCookies();
    expect((await publishNew(h, cookies, twoChunks)).status).toBe(201); // 2 ≤ 3
    const embedsBefore = h.embedder.calls.length;
    const writesBefore = writes(h).length;
    const res = await publishNew(h, cookies, twoChunks); // 2 + 2 = 4 > 3
    expect(res.status).toBe(429);
    expect(((await res.json()) as { code: string }).code).toBe("embedding_quota_exceeded");
    expect(h.embedder.calls.length).toBe(embedsBefore);
    expect(writes(h).length).toBe(writesBefore);
    expect(events().some((e) => e.event === "quota_exhausted" && e.reason === "owner_daily")).toBe(true);
    expect((await h.call("POST", "/api/articles", { cookies, body: { title: "草稿", contentMd: twoChunks } })).status).toBe(201);
  });

  it("邊界:累計恰好等於上限時可以發布(超過才擋);下一段就會被擋", async () => {
    const h = await makeAuthHarness({ ownerEmbedDailySoftLimit: 2 });
    stub(h);
    const cookies = await h.loginCookies();
    expect((await publishNew(h, cookies, twoChunks)).status).toBe(201); // 2 == 2:可以
    expect(h.embedQuota.ownerDaily).toBe(2);
    expect((await publishNew(h, cookies, "短")).status).toBe(429); // 3 > 2:擋下
  });

  it("內容超過 40 段 → 422 在計數之前(不浪費額度)", async () => {
    const h = await makeAuthHarness();
    stub(h);
    const cookies = await h.loginCookies();
    expect((await publishNew(h, cookies, "a".repeat(1500 * 40 + 1))).status).toBe(422);
    expect(h.embedQuota.ownerDaily).toBe(0);
  });

  it("Limiter 不可用 → 502 embedding_unavailable(額度型資源 fail closed),沒有嵌入也沒有寫入;草稿照常", async () => {
    const h = await makeAuthHarness();
    stub(h);
    const cookies = await h.loginCookies();
    h.embedQuota.down = true;
    const res = await publishNew(h, cookies);
    expect(res.status).toBe(502);
    expect(((await res.json()) as { code: string }).code).toBe("embedding_unavailable");
    expect(h.embedder.calls).toEqual([]);
    expect(writes(h)).toEqual([]);
    expect((await h.call("POST", "/api/articles", { cookies, body: { title: "草稿" } })).status).toBe(201);
  });
});

describe("DELETE /api/articles/:id:連 Storage 裡的附件物件一起清", () => {
  const P1 = `${ART}/aaaaaaaa-0000-4000-8000-000000000001.png`;
  const P2 = `${ART}/aaaaaaaa-0000-4000-8000-000000000002.pdf`;
  const del = async (h: Awaited<ReturnType<typeof makeAuthHarness>>) => h.call("DELETE", `/api/articles/${ART}`, { cookies: await h.loginCookies() });

  it("先讀這篇文章的附件物件鍵(含 pending),刪除文章成功後才盡力刪 Storage 物件", async () => {
    const h = await makeAuthHarness();
    h.data.on("attachments", [{ storage_path: P1 }, { storage_path: P2 }]);
    h.data.on("delete:articles", [{ id: ART }]);

    const res = await del(h);

    expect(res.status).toBe(200);
    expect(h.data.calls.map((c) => `${c.kind}:${c.name}`)).toEqual(["select:attachments", "remove:delete:articles"]);
    expect(h.data.calls[0]).toMatchObject({ auth: { kind: "user" } });
    expect(h.data.calls[0]!.args).toEqual({ select: "storage_path", article_id: `eq.${ART}`, storage_path: "not.is.null", limit: "1000" });
    expect(h.storage.of("remove")).toHaveLength(1);
    expect(h.storage.of("remove")[0]).toMatchObject({ args: { paths: [P1, P2] }, auth: { kind: "user" } });
  });

  it("沒有附件 → 不呼叫 Storage;文章不存在(404)→ 不刪任何物件(附件列還在,物件也要在)", async () => {
    const h = await makeAuthHarness();
    h.data.on("attachments", []);
    h.data.on("delete:articles", [{ id: ART }]);
    expect((await del(h)).status).toBe(200);
    expect(h.storage.calls).toEqual([]);

    h.data.on("attachments", [{ storage_path: P1 }]);
    h.data.on("delete:articles", []);
    expect((await del(h)).status).toBe(404);
    expect(h.storage.calls).toEqual([]);
  });

  it("讀附件失敗 → 502,文章不刪(寧可不刪,也不留下找不到的孤兒物件);形狀不對同樣 502", async () => {
    const h = await makeAuthHarness();
    h.data.fail("attachments", "upstream_error");
    expect((await del(h)).status).toBe(502);
    h.data.on("attachments", [{ storage_path: 5 }]);
    expect((await del(h)).status).toBe(502);
    expect(h.data.calls.filter((c) => c.kind === "remove")).toEqual([]);
    expect(h.storage.calls).toEqual([]);
  });

  it("Storage 刪不掉 → 文章已刪,仍回 200;記 attachment_cleanup_failed(只有數量)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const h = await makeAuthHarness();
    h.data.on("attachments", [{ storage_path: P1 }, { storage_path: P2 }]);
    h.data.on("delete:articles", [{ id: ART }]);
    h.storage.fail("remove", "network_error");
    expect((await del(h)).status).toBe(200);
    const logged = warn.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>).find((e) => e.event === "attachment_cleanup_failed");
    expect(logged).toMatchObject({ level: "warn", route: "DELETE /api/articles/:id", orphaned: 2 });
  });
});

describe("PATCH 並行控制:updatedAt", () => {
  const STAMP = "2026-11-02T00:00:00.123456+00:00";
  const published = { title: "舊標題", content_md: "舊內文", status: "published", updated_at: STAMP };
  const patch = async (h: Harness, body: unknown) => h.call("PATCH", `/api/articles/${ART}`, { cookies: await h.loginCookies(), body });

  it("updatedAt 與目前的相同 → 照常寫入,並把它原樣(字串,不經 Date 解析:微秒不能掉)傳給 save_article 的 p_expected_updated_at", async () => {
    const h = await makeAuthHarness();
    stub(h, published);
    const res = await patch(h, { title: "新標題", updatedAt: STAMP });
    expect(res.status).toBe(200);
    expect(saves(h)[0]!.args).toMatchObject({ p_id: ART, p_fields: { title: "新標題" }, p_expected_updated_at: STAMP });
  });

  it("updatedAt 與目前的不同(別的分頁已經存過)→ 409 article_stale;沒有嵌入、沒有任何寫入", async () => {
    const h = await makeAuthHarness();
    stub(h, published);
    const res = await patch(h, { contentMd: "我的版本", status: "published", updatedAt: "2026-11-01T00:00:00+00:00" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "article_stale" });
    expect(h.embedder.calls).toEqual([]);
    expect(writes(h)).toEqual([]);
  });

  it("只差一個微秒也算不同(精確的字串比對,不經 Date:Date 只有毫秒精度,會把兩個版本當成同一個)", async () => {
    const h = await makeAuthHarness();
    stub(h, published); // updated_at 是 ...00.123456+00:00
    const res = await patch(h, { title: "新標題", updatedAt: "2026-11-02T00:00:00.123457+00:00" });
    expect(res.status).toBe(409);
    expect(writes(h)).toEqual([]);
  });

  it("預檢通過但資料庫在寫入時發現已被改過(競態)→ 同樣是 409 article_stale", async () => {
    const h = await makeAuthHarness();
    stub(h, published);
    h.data.fail("save_article", "stale");
    const res = await patch(h, { title: "新標題", updatedAt: STAMP });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "article_stale" });
  });

  it("沒帶 updatedAt → 不檢查(向下相容):p_expected_updated_at 這個鍵根本不出現", async () => {
    const h = await makeAuthHarness();
    stub(h, published);
    expect((await patch(h, { title: "新標題" })).status).toBe(200);
    expect(Object.keys(saves(h)[0]!.args)).not.toContain("p_expected_updated_at");
  });

  it.each([["數字", 12345], ["空字串", ""], ["太長", "x".repeat(65)], ["null", null], ["物件", {}]])("updatedAt 不合法(%s)→ 400,什麼都沒做", async (_n, value) => {
    const h = await makeAuthHarness();
    stub(h, published);
    expect((await patch(h, { title: "x", updatedAt: value })).status).toBe(400);
    expect(h.data.calls).toEqual([]);
  });

  it("只有 updatedAt、沒有任何要改的欄位 → 400(不是一個無效的空儲存)", async () => {
    const h = await makeAuthHarness();
    stub(h, published);
    expect((await patch(h, { updatedAt: STAMP })).status).toBe(400);
    expect(h.data.calls).toEqual([]);
  });

  it("建立(POST)不接受 updatedAt(新文章沒有舊版本):未知欄位 → 400", async () => {
    const h = await makeAuthHarness();
    stub(h);
    const res = await h.call("POST", "/api/articles", { cookies: await h.loginCookies(), body: { title: "t", updatedAt: STAMP } });
    expect(res.status).toBe(400);
  });

  it("目前狀態的 updated_at 不是字串(上游回傳形狀不對)且呼叫端有帶 updatedAt → 502,不寫入(不能在無法比對時放行)", async () => {
    const h = await makeAuthHarness();
    stub(h, { title: "舊", content_md: "x", status: "draft", updated_at: 123 });
    const res = await patch(h, { title: "新", updatedAt: STAMP });
    expect(res.status).toBe(502);
    expect(writes(h)).toEqual([]);
  });
});
