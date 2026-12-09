import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL } from "../../src/worker/embedding/constants.ts";
import { FULL_TEXT_MIN_SIMILARITY, SEARCH_MATCH_COUNT, SEMANTIC_MAX_DISTANCE } from "../../src/worker/search/constants.ts";
import { makeAuthHarness } from "./helpers/app.ts";
import { axisVector } from "../support/fake-embedder.ts";

type Harness = Awaited<ReturnType<typeof makeAuthHarness>>;
let logs: string[];
beforeEach(() => {
  logs = [];
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((l: unknown) => void logs.push(String(l)));
});
afterEach(() => vi.restoreAllMocks());

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const row = (id: string, over: Record<string, unknown> = {}) => ({
  id, title: `文章 ${id.slice(0, 1)}`, excerpt: "摘要", category_id: null, category_name: null, tags: [{ id: B, name: "react" }],
  created_at: "2026-11-01T00:00:00+00:00", updated_at: "2026-11-02T00:00:00+00:00",
  best_chunk_index: 2, best_chunk_content: "最接近的那一段(不得出現在公開回應)", semantic_distance: 0.12, ...over,
});
const stub = (h: Harness, rows = [row(A)]) => h.data.on("hybrid_search_articles", rows);
const rpcs = (h: Harness) => h.data.calls.filter((c) => c.kind === "rpc" && c.name === "hybrid_search_articles");
let ipCounter = 0;
const search = (h: Harness, q: string, init: { tags?: string; token?: string; ip?: string; cookies?: Record<string, string>; extra?: string } = {}) =>
  h.call("GET", `/api/search?q=${encodeURIComponent(q)}${init.tags ? `&tags=${init.tags}` : ""}${init.extra ?? ""}`, {
    ip: init.ip ?? `2001:db8:${++ipCounter}::1`,
    cookies: init.cookies,
    headers: init.token ? { "x-turnstile-token": init.token } : undefined,
  });
const events = () => logs.map((l) => JSON.parse(l)).filter((e) => typeof e.event === "string");
const json = async (res: Response) => (await res.json()) as Record<string, any>;

describe("驗證(失敗時完全不碰 AI、資料庫與額度)", () => {
  const untouched = (h: Harness) => {
    expect(h.embedder.calls).toEqual([]);
    expect(h.data.calls).toEqual([]);
    expect(h.embedQuota.calls).toEqual([]);
  };
  it.each([["沒有 q", "/api/search"], ["q 是空字串", "/api/search?q="], ["q 只有空白", "/api/search?q=%20%20"]])("%s → 400", async (_n, path) => {
    const h = await makeAuthHarness();
    const res = await h.call("GET", path, { ip: "2001:db8:9::1" });
    expect(res.status).toBe(400);
    expect((await json(res)).code).toBe("bad_request");
    untouched(h);
  });

  it("查詢超過上限(預設 200 字)→ 400 query_too_long;恰好 200 字可以;上限可由設定調整", async () => {
    const h = await makeAuthHarness();
    stub(h);
    const long = await search(h, "字".repeat(201));
    expect(long.status).toBe(400);
    expect((await json(long)).code).toBe("query_too_long");
    untouched(h);
    expect((await search(h, "字".repeat(200))).status).toBe(200);
    const small = await makeAuthHarness({ queryMaxChars: 10 });
    expect((await search(small, "字".repeat(11))).status).toBe(400);
  });

  it.each([["不是 UUID", "abc"], ["含不是 UUID 的項目", `${A},abc`], ["超過 10 個", Array.from({ length: 11 }, (_, i) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(i).padStart(12, "0")}`).join(",")]])("tags %s → 400", async (_n, tags) => {
    const h = await makeAuthHarness();
    const res = await search(h, "k8s", { tags });
    expect(res.status).toBe(400);
    untouched(h);
  });
});

describe("語意搜尋(正常路徑)", () => {
  it("嵌入查詢文字(修空白、不加標題)→ 以固定的參數呼叫 RPC → 回傳摘要;公開回應不含最接近的段落與距離", async () => {
    const h = await makeAuthHarness();
    stub(h);
    const res = await search(h, "  kubernetes 網路  ", { tags: `${A},${B}` });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      semantic: true,
      items: [{ id: A, title: "文章 a", excerpt: "摘要", categoryId: null, categoryName: null, tags: [{ id: B, name: "react" }], createdAt: "2026-11-01T00:00:00+00:00", updatedAt: "2026-11-02T00:00:00+00:00" }],
    });
    expect(h.embedder.calls).toEqual([["kubernetes 網路"]]);
    const [call] = rpcs(h);
    expect(call!.auth).toEqual({ kind: "anon" });
    expect(call!.args).toEqual({
      p_query: "kubernetes 網路",
      p_embedding: JSON.stringify(axisVector("kubernetes 網路".length)),
      p_match_count: SEARCH_MATCH_COUNT,
      p_tag_ids: [A, B],
      p_max_distance: SEMANTIC_MAX_DISTANCE,
      p_min_similarity: FULL_TEXT_MIN_SIMILARITY,
    });
  });

  it("請求夾帶的門檻、筆數、向量、降級旗標一律無效:只認 q 與 tags", async () => {
    const h = await makeAuthHarness();
    stub(h);
    await search(h, "x", { extra: "&maxDistance=9&limit=999&match_count=999&embedding=%5B1%5D&degraded=none&semantic=false&p_max_distance=2" });
    const { args } = rpcs(h)[0]!;
    expect(args).toMatchObject({ p_match_count: SEARCH_MATCH_COUNT, p_max_distance: SEMANTIC_MAX_DISTANCE, p_min_similarity: FULL_TEXT_MIN_SIMILARITY });
    expect(args.p_embedding).toBe(JSON.stringify(axisVector(1)));
  });

  it("RPC 回傳的形狀不對 → 502;上游 400(例如標籤不存在)→ 400;其他上游失敗 → 502 且日誌只有類別", async () => {
    const h = await makeAuthHarness();
    stub(h, [{ unexpected: true } as never]);
    expect((await search(h, "x")).status).toBe(502);
    const h2 = await makeAuthHarness();
    h2.data.fail("hybrid_search_articles", "bad_request");
    expect((await search(h2, "x")).status).toBe(400);
    const h3 = await makeAuthHarness();
    h3.data.fail("hybrid_search_articles", "upstream_error");
    const res = await search(h3, "x");
    expect(res.status).toBe(502);
    expect((await json(res)).code).toBe("data_unavailable");
  });
});

describe("查詢向量快取", () => {
  it("同樣的查詢第二次:不呼叫 AI、不耗任何額度,仍是語意搜尋;快取鍵是雜湊(不含查詢文字)", async () => {
    const h = await makeAuthHarness();
    stub(h);
    await search(h, "秘密查詢字串");
    expect(h.embedder.calls).toHaveLength(1);
    expect(h.embedQuota.daily).toBe(1);
    const second = await search(h, "秘密查詢字串");
    expect((await json(second)).semantic).toBe(true);
    expect(h.embedder.calls).toHaveLength(1);
    expect(h.embedQuota.daily).toBe(1);
    expect([...h.embedQuota.ip.values()]).toEqual([1]);
    const keys = h.cacheLog.filter((l) => l.includes("query-vector"));
    expect(keys.length).toBeGreaterThanOrEqual(2);
    expect(keys.join("\n")).not.toContain("秘密");
    expect(keys.join("\n")).not.toContain(encodeURIComponent("秘密"));
    expect(rpcs(h)[1]!.args.p_embedding).toBe(rpcs(h)[0]!.args.p_embedding);
  });

  it("不同的查詢是不同的快取項目;前後空白不影響(trim 後才算)", async () => {
    const h = await makeAuthHarness();
    stub(h);
    await search(h, "alpha");
    await search(h, "  alpha  ");
    await search(h, "beta");
    expect(h.embedder.calls).toEqual([["alpha"], ["beta"]]);
  });

  it("快取秒數為 0 → 完全不讀不寫快取(每次都嵌入)", async () => {
    const h = await makeAuthHarness({ queryVectorCacheTtlSeconds: 0 });
    stub(h);
    await search(h, "alpha");
    await search(h, "alpha");
    expect(h.embedder.calls).toHaveLength(2);
    expect(h.cacheLog.filter((l) => l.includes("query-vector"))).toEqual([]);
  });

  it("快取讀寫丟例外 → 照常嵌入(快取故障絕不影響搜尋)", async () => {
    const h = await makeAuthHarness();
    stub(h);
    (h.services.cache as { match: unknown; put: unknown }).match = async () => { throw new Error("cache down"); };
    (h.services.cache as { match: unknown; put: unknown }).put = async () => { throw new Error("cache down"); };
    const res = await search(h, "alpha");
    expect(res.status).toBe(200);
    expect((await json(res)).semantic).toBe(true);
  });

  it("快取內容損毀(維度不對、模型不同、不是 JSON)→ 當成沒命中", async () => {
    const h = await makeAuthHarness();
    stub(h);
    await search(h, "alpha");
    const [key] = [...h.cacheStore.keys()].filter((k) => k.includes("query-vector"));
    for (const bad of [JSON.stringify({ model: EMBEDDING_MODEL, vector: [1, 2, 3] }), JSON.stringify({ model: "other", vector: axisVector(1) }), "not json", JSON.stringify({ model: EMBEDDING_MODEL, vector: Array.from({ length: EMBEDDING_DIMENSIONS }, () => "x") })]) {
      h.cacheStore.set(key!, new Response(bad));
      const before = h.embedder.calls.length;
      expect((await json(await search(h, "alpha"))).semantic).toBe(true);
      expect(h.embedder.calls.length).toBe(before + 1);
    }
  });

  it("快取命中與否記在日誌(只有 hit 布林,沒有查詢文字),方便在 workers.dev 上觀察 Cache API 是否真的有效", async () => {
    const h = await makeAuthHarness();
    stub(h);
    await search(h, "機密查詢");
    await search(h, "機密查詢");
    const hits = events().filter((e) => e.event === "query_vector_cache").map((e) => e.hit);
    expect(hits).toEqual([false, true]);
    expect(logs.join("\n")).not.toContain("機密");
  });
});

describe("額度分層(只有快取未命中、真的要呼叫 AI 前才計數)", () => {
  it("每 IP 每分鐘硬上限(預設 5):第 6 次未命中 → rate 降級成關鍵字;AI 與全站每日都不再被計數", async () => {
    const h = await makeAuthHarness({ turnstileAfterIpEmbedsPerMinute: 5 });
    stub(h);
    const ip = "2001:db8:aaaa::1";
    for (let i = 0; i < 5; i++) expect((await json(await search(h, `q${i}`, { ip }))).semantic).toBe(true);
    const sixth = await json(await search(h, "q6", { ip }));
    expect(sixth).toMatchObject({ semantic: false, degraded: "rate" });
    expect(sixth.items).toHaveLength(1); // 仍然有關鍵字結果
    expect(h.embedder.calls).toHaveLength(5);
    expect(h.embedQuota.daily).toBe(5);
    expect(rpcs(h)[5]!.args.p_embedding).toBeNull();
    expect(events().some((e) => e.event === "rate_limited" && e.reason === "embed_ip")).toBe(true);
  });

  it("不同 IP 各算各的", async () => {
    const h = await makeAuthHarness({ anonIpEmbedPerMinute: 1, turnstileAfterIpEmbedsPerMinute: 1 });
    stub(h);
    expect((await json(await search(h, "a", { ip: "2001:db8:1::1" }))).semantic).toBe(true);
    expect((await json(await search(h, "b", { ip: "2001:db8:2::1" }))).semantic).toBe(true);
    expect((await json(await search(h, "c", { ip: "2001:db8:1::1" }))).degraded).toBeDefined();
  });

  it("超過軟門檻(預設 3)且沒有通行證 → challenge 降級(不呼叫 AI);回應不要求任何機密", async () => {
    const h = await makeAuthHarness();
    stub(h);
    const ip = "2001:db8:bbbb::1";
    for (let i = 0; i < 3; i++) await search(h, `q${i}`, { ip });
    const res = await json(await search(h, "q4", { ip }));
    expect(res).toMatchObject({ semantic: false, degraded: "challenge" });
    expect(h.embedder.calls).toHaveLength(3);
    expect(events().some((e) => e.event === "challenge_required")).toBe(true);
  });

  it("challenge 降級時回應帶 Turnstile 的 siteKey(公開值,前端才知道怎麼顯示小工具);其他降級與正常結果沒有 siteKey", async () => {
    const h = await makeAuthHarness();
    stub(h);
    const ip = "2001:db8:2222::1";
    for (let i = 0; i < 3; i++) await search(h, `q${i}`, { ip });
    const challenge = await json(await search(h, "q4", { ip }));
    expect(challenge).toMatchObject({ degraded: "challenge", siteKey: h.services.config.turnstileSiteKey });
    expect(h.services.config.turnstileSiteKey).toBeTruthy();
    const quota = await makeAuthHarness({ anonEmbedDailyCap: 1 });
    stub(quota);
    await search(quota, "a");
    const degraded = await json(await search(quota, "b"));
    expect(degraded.degraded).toBe("quota");
    expect(degraded).not.toHaveProperty("siteKey");
    const normal = await json(await search(h, "fresh", { ip: "2001:db8:3333::1" }));
    expect(normal).not.toHaveProperty("siteKey");
  });

  it("帶有效的 Turnstile 令牌 → 驗證(action=search、hostname)→ 發通行證 → 這次就是語意搜尋;之後不帶令牌也直到通行證到期都放行", async () => {
    const h = await makeAuthHarness();
    stub(h);
    const ip = "2001:db8:cccc::1";
    for (let i = 0; i < 3; i++) await search(h, `q${i}`, { ip });
    const token = h.turnstile.issue();
    const verified = await json(await search(h, "q4", { ip, token }));
    expect(verified.semantic).toBe(true);
    expect(h.turnstile.calls[0]!.expected).toMatchObject({ action: "search" });
    expect(h.turnstile.calls[0]!.expected.hostname).toBeTruthy();
    expect(h.embedQuota.passes.size).toBe(1);
    const next = await json(await search(h, "q5", { ip }));
    expect(next.semantic).toBe(true);
    expect(h.turnstile.calls).toHaveLength(1); // 有通行證就不會再驗證
  });

  it("令牌無效、重複使用或驗證服務不可用 → 仍是 challenge(不放行);通行證不會因此發出", async () => {
    const h = await makeAuthHarness();
    stub(h);
    const ip = "2001:db8:dddd::1";
    for (let i = 0; i < 3; i++) await search(h, `q${i}`, { ip });
    expect((await json(await search(h, "q4", { ip, token: "forged" }))).degraded).toBe("challenge");
    h.turnstile.unavailable = true;
    expect((await json(await search(h, "q5", { ip, token: h.turnstile.issue() }))).degraded).toBe("challenge");
    expect(h.embedQuota.passes.size).toBe(0);
  });

  it("令牌存在但驗證失敗 → 記 turnstile_failed(reason 是 invalid / unavailable);沒帶令牌 → 記 challenge_required;日誌不含令牌", async () => {
    const h = await makeAuthHarness({ anonIpEmbedPerMinute: 10 }); // 硬上限放寬,才不會在走到 Turnstile 前先被 rate 擋下
    stub(h);
    const ip = "2001:db8:1111::1";
    for (let i = 0; i < 3; i++) await search(h, `q${i}`, { ip });
    await search(h, "q4", { ip });
    await search(h, "q5", { ip, token: "SECRET-FORGED" });
    h.turnstile.unavailable = true;
    await search(h, "q6", { ip, token: h.turnstile.issue() });
    const seen = events().filter((e) => e.event === "challenge_required" || e.event === "turnstile_failed").map((e) => [e.event, e.reason]);
    expect(seen).toEqual([["challenge_required", "no_token"], ["turnstile_failed", "invalid"], ["turnstile_failed", "unavailable"]]);
    expect(logs.join("\n")).not.toContain("SECRET-FORGED");
  });

  it("還沒到軟門檻時帶令牌 → 忽略(不驗證、不消耗令牌)", async () => {
    const h = await makeAuthHarness();
    stub(h);
    await search(h, "q1", { token: h.turnstile.issue() });
    expect(h.turnstile.calls).toEqual([]);
  });

  it("通行證不放寬硬上限:有通行證的 IP 超過每分鐘上限仍然降級成 rate", async () => {
    const h = await makeAuthHarness({ anonIpEmbedPerMinute: 4, turnstileAfterIpEmbedsPerMinute: 1 });
    stub(h);
    const ip = "2001:db8:eeee::1";
    await search(h, "q1", { ip });
    const token = h.turnstile.issue();
    expect((await json(await search(h, "q2", { ip, token }))).semantic).toBe(true);
    await search(h, "q3", { ip });
    await search(h, "q4", { ip });
    expect((await json(await search(h, "q5", { ip }))).degraded).toBe("rate");
  });

  it("全站每日上限(預設 800,可調):用完 → quota 降級,記 quota_exhausted;已快取的查詢不受影響", async () => {
    const h = await makeAuthHarness({ anonEmbedDailyCap: 2, anonIpEmbedPerMinute: 100, turnstileAfterIpEmbedsPerMinute: 100 });
    stub(h);
    await search(h, "a");
    await search(h, "b");
    expect((await json(await search(h, "c"))).degraded).toBe("quota");
    expect(events().some((e) => e.event === "quota_exhausted" && e.reason === "anon_daily")).toBe(true);
    expect((await json(await search(h, "a"))).semantic).toBe(true); // 已快取
    expect(h.embedder.calls).toHaveLength(2);
  });

  it("Limiter 不可用 → rate 降級成關鍵字(額度型資源 fail closed),搜尋本身仍可用", async () => {
    const h = await makeAuthHarness();
    stub(h);
    h.embedQuota.down = true;
    const res = await json(await search(h, "x"));
    expect(res).toMatchObject({ semantic: false, degraded: "rate" });
    expect(res.items).toHaveLength(1);
    expect(h.embedder.calls).toEqual([]);
    expect(events().some((e) => e.event === "rate_limited" && e.reason === "limiter_unavailable")).toBe(true);
  });

  it.each(["unavailable", "invalid_response"] as const)("Workers AI 失敗(%s,含免費額度用完)→ quota 降級成關鍵字;日誌只有類別", async (kind) => {
    const h = await makeAuthHarness();
    stub(h);
    h.embedder.failWith = kind;
    const res = await json(await search(h, "機密查詢"));
    expect(res).toMatchObject({ semantic: false, degraded: "quota" });
    expect(events().find((e) => e.event === "embedding_error")).toMatchObject({ reason: kind });
    expect(logs.join("\n")).not.toContain("機密");
  });

  it("沒有 AI binding(embedder 為 null)→ quota 降級,不丟錯", async () => {
    const h = await makeAuthHarness();
    stub(h);
    (h.services as { embedder: unknown }).embedder = null;
    expect((await json(await search(h, "x"))).degraded).toBe("quota");
  });
});

describe("擁有者(帶有效工作階段)", () => {
  it("以擁有者身分呼叫 RPC(含草稿);不受匿名每 IP / 全站額度與 Turnstile 限制,改計擁有者每日", async () => {
    const h = await makeAuthHarness({ anonIpEmbedPerMinute: 1, turnstileAfterIpEmbedsPerMinute: 1, anonEmbedDailyCap: 1 });
    stub(h);
    const cookies = await h.loginCookies();
    for (const q of ["a", "b", "c"]) {
      const res = await json(await search(h, q, { cookies }));
      expect(res.semantic).toBe(true);
    }
    expect(rpcs(h)[0]!.auth).toMatchObject({ kind: "user" });
    expect(h.embedQuota.ip.size).toBe(0);
    expect(h.embedQuota.daily).toBe(0);
    expect(h.embedQuota.ownerDaily).toBe(3);
  });

  it("擁有者每日上限用完 → quota 降級;Limiter 不可用 → rate 降級", async () => {
    const h = await makeAuthHarness({ ownerEmbedDailySoftLimit: 1 });
    stub(h);
    const cookies = await h.loginCookies();
    expect((await json(await search(h, "a", { cookies }))).semantic).toBe(true);
    expect((await json(await search(h, "b", { cookies }))).degraded).toBe("quota");
    h.embedQuota.down = true;
    expect((await json(await search(h, "c", { cookies }))).degraded).toBe("rate");
  });
});

describe("日誌不含查詢文字、令牌與 IP", () => {
  it("一輪完整的搜尋(含降級)之後,所有日誌都不含這些敏感字串", async () => {
    const h = await makeAuthHarness({ turnstileAfterIpEmbedsPerMinute: 1 });
    stub(h);
    const ip = "2001:db8:ffff::77";
    await search(h, "超機密的查詢", { ip });
    await search(h, "另一個機密查詢", { ip, token: "SECRET-TOKEN-123" });
    const all = logs.join("\n");
    for (const secret of ["機密", "SECRET-TOKEN-123", "2001:db8:ffff"]) expect(all).not.toContain(secret);
  });
});

describe("擁有者的檢索診斷(?debug=1):給校準門檻用,看得到真實的語意距離", () => {
  const rows = (distances: Array<number | null>) => distances.map((d, i) => row(`${String.fromCharCode(97 + i)}${A.slice(1)}`, { title: `標題 ${i}`, semantic_distance: d }));
  /** 第一次呼叫(正常搜尋,門檻是固定值)回 normal;第二次呼叫(門檻全開 p_max_distance = 2)回 wide */
  const stubTwo = (h: Harness, normal: unknown[], wide: unknown[]) => h.data.onCall("hybrid_search_articles", (args) => (args.p_max_distance === 2 ? wide : normal));
  const asOwner = async (h: Harness, q: string, extra = "&debug=1") => search(h, q, { cookies: await h.loginCookies(), extra });

  it("擁有者帶 debug=1:多發一次「門檻全開」的 RPC,回應多一個 debug:目前的門檻 + 最接近的文章與它們的實際距離(由近到遠,標示過不過目前的門檻)", async () => {
    const h = await makeAuthHarness();
    stubTwo(h, rows([0.1]), rows([0.52, 0.3, 0.9, 0.34, null]));
    const res = await asOwner(h, "角色");
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.items).toHaveLength(1); // 正常結果不變
    expect(body.debug).toEqual({
      semantic: true,
      semanticMaxDistance: SEMANTIC_MAX_DISTANCE,
      fullTextMinSimilarity: FULL_TEXT_MIN_SIMILARITY,
      nearest: [
        { id: rows([0, 0.3])[1]!.id, title: "標題 1", distance: 0.3, passes: true },
        { id: rows([0, 0, 0, 0.34])[3]!.id, title: "標題 3", distance: 0.34, passes: true },
        { id: rows([0.52])[0]!.id, title: "標題 0", distance: 0.52, passes: false },
        { id: rows([0, 0, 0.9])[2]!.id, title: "標題 2", distance: 0.9, passes: false },
      ], // 沒有語意距離的(只有關鍵字命中)不列入
    });
    const wide = rpcs(h)[1]!;
    expect(rpcs(h)).toHaveLength(2);
    expect(wide.args).toMatchObject({ p_query: "角色", p_max_distance: 2, p_min_similarity: 1, p_match_count: 30 });
    expect(wide.auth).toEqual({ kind: "user", accessToken: expect.any(String) }); // 以擁有者身分
    expect(h.embedder.calls).toEqual([["角色"]]); // 查詢向量只算一次(診斷與正常搜尋共用)
  });

  it("門檻判斷與資料庫一致:距離「小於」門檻才算過(剛好等於不算)", async () => {
    const h = await makeAuthHarness();
    stubTwo(h, [], rows([SEMANTIC_MAX_DISTANCE, SEMANTIC_MAX_DISTANCE - 0.001]));
    const nearest = (await json(await asOwner(h, "x"))).debug.nearest as Array<{ distance: number; passes: boolean }>;
    expect(nearest.map((n) => n.passes)).toEqual([true, false]);
  });

  it("最多列 15 篇;標籤篩選也會轉送;標題不是字串的列被略過", async () => {
    const h = await makeAuthHarness();
    stubTwo(h, [], [...rows(Array.from({ length: 20 }, (_, i) => 0.4 + i / 100)), row(B, { title: 42, semantic_distance: 0.01 })]);
    const res = await asOwner(h, "x", `&tags=${A}&debug=1`);
    const nearest = (await json(res)).debug.nearest as unknown[];
    expect(nearest).toHaveLength(15);
    expect((nearest[0] as { distance: number }).distance).toBeCloseTo(0.4);
    expect(rpcs(h)[1]!.args).toMatchObject({ p_tag_ids: [A] });
  });

  it("診斷內容只有 id / 標題 / 距離 / 是否通過:不含摘要、最接近的段落內容", async () => {
    const h = await makeAuthHarness();
    stubTwo(h, [], [row(A, { semantic_distance: 0.2 })]);
    const text = JSON.stringify((await json(await asOwner(h, "x"))).debug);
    expect(text).not.toContain("最接近的那一段");
    expect(text).not.toContain("摘要");
  });

  it("訪客帶 debug=1 → 完全忽略:只發一次 RPC、回應沒有 debug(不洩漏距離,也不多花資料庫)", async () => {
    const h = await makeAuthHarness();
    stubTwo(h, rows([0.1]), rows([0.2]));
    const body = await json(await search(h, "角色", { extra: "&debug=1" }));
    expect(Object.keys(body).sort()).toEqual(["items", "semantic"]);
    expect(rpcs(h)).toHaveLength(1);
  });

  it("擁有者沒帶 debug、或值不是 1(true / 0 / yes / 空)→ 不診斷", async () => {
    for (const extra of ["", "&debug=true", "&debug=0", "&debug=yes", "&debug="]) {
      const h = await makeAuthHarness();
      stubTwo(h, rows([0.1]), rows([0.2]));
      const body = await json(await asOwner(h, "角色", extra));
      expect(body.debug, extra).toBeUndefined();
      expect(rpcs(h), extra).toHaveLength(1);
    }
  });

  it("沒有語意(降級,例如沒有 AI binding):debug 只說明降級原因與目前的門檻,不發第二次 RPC", async () => {
    const h = await makeAuthHarness();
    (h.services as { embedder: unknown }).embedder = null;
    stubTwo(h, rows([null]), rows([0.2]));
    const body = await json(await asOwner(h, "角色"));
    expect(body.debug).toEqual({ semantic: false, degraded: "quota", semanticMaxDistance: SEMANTIC_MAX_DISTANCE, fullTextMinSimilarity: FULL_TEXT_MIN_SIMILARITY, nearest: [] });
    expect(rpcs(h)).toHaveLength(1);
  });

  it("診斷用的第二次 RPC 失敗:正常搜尋結果照常回傳(200),debug 只有固定的錯誤類別,不含上游訊息", async () => {
    const h = await makeAuthHarness();
    let calls = 0;
    h.data.onCall("hybrid_search_articles", (args) => {
      calls += 1;
      if (args.p_max_distance === 2) throw new Error("UPSTREAM SECRET DETAIL");
      return rows([0.1]);
    });
    const res = await asOwner(h, "角色");
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.items).toHaveLength(1);
    expect(body.debug).toEqual({ semantic: true, semanticMaxDistance: SEMANTIC_MAX_DISTANCE, fullTextMinSimilarity: FULL_TEXT_MIN_SIMILARITY, nearest: [], error: "unavailable" });
    expect(JSON.stringify(body)).not.toContain("SECRET");
    expect(calls).toBe(2);
  });
});

