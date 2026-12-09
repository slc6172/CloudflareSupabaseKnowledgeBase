import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OTHER_USER_ID, OWNER_ID, asRole, createTestDatabase, describeSql, seedBasic, tryQuery, type TestDb } from "./helpers.ts";

type Row = Record<string, unknown>;
type Who = "anon" | "owner" | "other";
type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Row[] }>;

// 軸向量(1024 維):第 i 維為 1。兩個不同軸的餘弦距離恰好是 1,同一軸是 0——所以排序與門檻都可以精確預測,不呼叫任何 AI。
const DIM = 1024;
const axis = (i: number) => `[${Array.from({ length: DIM }, (_, k) => (k === i ? 1 : 0)).join(",")}]`;

describeSql("hybrid_search_articles", () => {
  let db: TestDb;
  const ids = {} as Record<string, string>;

  const FIXED: Record<string, string> = { A: "ffffffff-ffff-4fff-8fff-ffffffffffff", F: "00000000-0000-4000-8000-000000000001", B: "00000000-0000-4000-8000-000000000002" };
  const insertArticle = async (key: string, title: string, content: string, status: "published" | "draft", chunks: Array<[string, number]>, tags: string[] = []) => {
    // A 的 id 刻意是最大的:若結果錯誤地依 id 排序,A 會排在最後(所以「A 排第一」只可能來自 RRF 分數)
    ids[key] = (await db.client.query("insert into articles (id, title, content_md, status) values (coalesce($4::uuid, gen_random_uuid()), $1,$2,$3) returning id", [title, content, status, FIXED[key] ?? null])).rows[0].id as string;
    for (const [i, [text, a]] of chunks.entries()) {
      await db.client.query("insert into article_chunks (article_id, chunk_index, content, embedding, embedding_model) values ($1,$2,$3,$4::extensions.vector,'test-model')", [ids[key], i, text, axis(a)]);
    }
    for (const t of tags) await db.client.query("insert into article_tags (article_id, tag_id) values ($1,$2)", [ids[key], ids[t]]);
  };

  beforeAll(async () => {
    db = await createTestDatabase();
    await seedBasic(db.client); // 擁有者與一些基本資料(這個檔案用自己的資料集,所以先清掉)
    await db.client.query("delete from articles");
    ids.t1 = (await db.client.query("insert into tags (name) values ('t1') returning id")).rows[0].id as string;
    ids.t2 = (await db.client.query("insert into tags (name) values ('t2') returning id")).rows[0].id as string;
    ids.cat = (await db.client.query("insert into categories (name) values ('Ops') returning id")).rows[0].id as string;
    // A:關鍵字與語意都命中(三段,分別在軸 0 / 1 / 2);B:只有語意(軸 3);C:草稿;F:只有關鍵字(段落在很遠的軸 7);D:無關
    await insertArticle("A", "kubernetes", "kubernetes", "published", [["k8s intro", 0], ["k8s networking", 1], ["k8s storage", 2]], ["t1", "t2"]);
    await insertArticle("B", "docker", "docker", "published", [["docker basics", 3]], ["t1"]);
    await insertArticle("C", "kubernetes secrets", "kubernetes secrets", "draft", [["secrets", 1]]);
    await insertArticle("F", "kubernetes", "kubernetes", "published", [["far away", 7]]);
    await insertArticle("D", "zzz", "zzz", "published", [["unrelated", 9]]);
    await db.client.query("update articles set category_id = $1 where id = $2", [ids.cat, ids.A]);
    await db.client.query("update articles set content_md = '# **kubernetes** [docs](http://x)' where id = $1", [ids.A]);
  });
  afterAll(async () => db?.drop());

  async function search(who: Who, args: { query?: string | null; vec?: number | null; count?: number | null; tags?: string[] | null; maxDist?: number | null; minSim?: number | null }) {
    const role = who === "anon" ? "anon" : "authenticated";
    const claims = who === "anon" ? null : { sub: who === "owner" ? OWNER_ID : OTHER_USER_ID };
    let rows: Row[] = [];
    await asRole(db.client, role, claims, async (q) => {
      rows = (
        await (q as unknown as Q)("select * from public.hybrid_search_articles(p_query => $1, p_embedding => $2::extensions.vector, p_max_distance => $5, p_min_similarity => $6, p_match_count => $3, p_tag_ids => $4::uuid[])", [
          args.query === undefined ? "kubernetes" : args.query,
          args.vec === undefined || args.vec === null ? null : axis(args.vec),
          args.count === undefined ? null : args.count,
          args.tags ?? null,
          args.maxDist ?? 0.35,
          args.minSim ?? 0.3,
        ])
      ).rows;
    });
    return rows;
  }
  const failure = async (args: Parameters<typeof search>[1]) => {
    let error: string | null = null;
    await asRole(db.client, "anon", null, async (q) => {
      error = await tryQuery(q as never, "select * from public.hybrid_search_articles(p_query => $1, p_embedding => $2::extensions.vector, p_max_distance => 0.35, p_min_similarity => 0.3, p_match_count => $3, p_tag_ids => $4::uuid[])", [args.query === undefined ? "x" : args.query, null, args.count ?? null, args.tags ?? null]);
    });
    return error as string | null;
  };
  const titles = (rows: Row[]) => rows.map((r) => r.title);
  const idsOf = (rows: Row[]) => rows.map((r) => r.id);

  describe("可見性:匿名與非擁有者只搜已發布;擁有者含草稿", () => {
    it("關鍵字搜尋", async () => {
      expect(titles(await search("anon", {}))).not.toContain("kubernetes secrets");
      expect(titles(await search("other", {}))).not.toContain("kubernetes secrets");
      expect(titles(await search("owner", {}))).toContain("kubernetes secrets");
    });

    it("語意搜尋(草稿的段落也不會洩漏給匿名;函式是 security definer,所以可見性必須由函式自己負責)", async () => {
      const anon = await search("anon", { query: "nomatch", vec: 1 });
      expect(idsOf(anon)).toContain(ids.A);
      expect(idsOf(anon)).not.toContain(ids.C);
      expect(idsOf(await search("other", { query: "nomatch", vec: 1 }))).not.toContain(ids.C);
      expect(idsOf(await search("owner", { query: "nomatch", vec: 1 }))).toContain(ids.C);
    });
  });

  describe("關鍵字降級(向量為 NULL)", () => {
    it("只做關鍵字:沒有語意欄位;依相似度排序", async () => {
      const rows = await search("anon", { vec: null });
      expect(idsOf(rows).sort()).toEqual([ids.A, ids.F].sort());
      for (const r of rows) {
        expect(r.semantic_distance).toBeNull();
        expect(r.best_chunk_index).toBeNull();
        expect(r.best_chunk_content).toBeNull();
      }
    });

    it("相似度低於門檻的不算命中;門檻參數可調(0 → 多比對到)", async () => {
      expect(await search("anon", { query: "completelydifferent", vec: null })).toHaveLength(0);
      expect((await search("anon", { query: "kubernetes docker", vec: null, minSim: 0 })).length).toBeGreaterThan(2);
    });
  });

  describe("語意搜尋", () => {
    it("每篇文章只取「最接近的那一段」:序號、內容與距離", async () => {
      const [first] = await search("anon", { query: "nomatch", vec: 2 });
      expect(first).toMatchObject({ id: ids.A, best_chunk_index: 2, best_chunk_content: "k8s storage", semantic_distance: 0 });
      const [second] = await search("anon", { query: "nomatch", vec: 1 });
      expect(second).toMatchObject({ id: ids.A, best_chunk_index: 1, best_chunk_content: "k8s networking" });
    });

    it("距離門檻:正交(距離 1)的不會被選中;放寬到 1.5 才進來;超大的值被夾在 2(不會因為傳很大就變成無條件全撈,也不會出錯)", async () => {
      expect(await search("anon", { query: "nomatch", vec: 5 })).toHaveLength(0);
      const loose = await search("anon", { query: "nomatch", vec: 5, maxDist: 1.5 });
      expect(idsOf(loose).sort()).toEqual([ids.A, ids.B, ids.F, ids.D].sort());
      expect(idsOf(await search("anon", { query: "nomatch", vec: 5, maxDist: 9999 })).sort()).toEqual([ids.A, ids.B, ids.F, ids.D].sort());
      expect(await search("anon", { query: "nomatch", vec: 5, maxDist: -3 })).toHaveLength(0);
    });

    it("跨文章依距離排序:同時存在較遠的段落時,最近的先出現", async () => {
      // 軸 3 的查詢:B(距離 0)先於其他(距離 1 → 超過門檻不出現)
      const rows = await search("anon", { query: "nomatch", vec: 3 });
      expect(idsOf(rows)).toEqual([ids.B]);
    });
  });

  describe("距離門檻的夾值", () => {
    it("距離恰為 2(完全反向)的段落,即使傳超大的門檻也不會被選中(門檻被夾在 2,而且是「小於」)", async () => {
      await insertArticle("H", "antipodal", "antipodal", "published", []);
      const opposite = `[${Array.from({ length: DIM }, (_, k) => (k === 0 ? -1 : 0)).join(",")}]`;
      await db.client.query("insert into article_chunks (article_id, chunk_index, content, embedding, embedding_model) values ($1,0,'opposite',$2::extensions.vector,'test-model')", [ids.H, opposite]);
      try {
        let rows: Row[] = [];
        await asRole(db.client, "anon", null, async (q) => {
          rows = (await (q as unknown as Q)("select * from public.hybrid_search_articles(p_query => 'nomatch', p_embedding => $1::extensions.vector, p_max_distance => 9999, p_min_similarity => 0.3)", [axis(0)])).rows;
        });
        expect(idsOf(rows)).not.toContain(ids.H);
        let loose: Row[] = [];
        await asRole(db.client, "anon", null, async (q) => {
          loose = (await (q as unknown as Q)("select * from public.hybrid_search_articles(p_query => 'nomatch', p_embedding => $1::extensions.vector, p_max_distance => 1.99, p_min_similarity => 0.3)", [opposite])).rows;
        });
        expect(idsOf(loose)).toContain(ids.H); // 對照組:查詢向量與它同向,距離 0
      } finally {
        await db.client.query("delete from articles where id = $1", [ids.H]);
      }
    });
  });

  describe("RRF 融合", () => {
    it("關鍵字與語意都命中的文章排在只命中其中一邊的前面;兩邊各自命中的都會出現", async () => {
      const rows = await search("anon", { query: "kubernetes", vec: 1 });
      expect(rows[0]!.id).toBe(ids.A); // 兩邊都命中
      expect(idsOf(rows)).toContain(ids.F); // 只有關鍵字
      const semanticOnly = await search("anon", { query: "docker", vec: 1 });
      expect(idsOf(semanticOnly)).toContain(ids.A); // 只有語意(query 是 docker,A 的段落在軸 1)
      expect(idsOf(semanticOnly)).toContain(ids.B); // 只有關鍵字
    });
  });

  describe("標籤 AND 疊加(關鍵字與語意都適用)", () => {
    it("每個指定的標籤都要有", async () => {
      expect(idsOf(await search("anon", { vec: null, tags: [ids.t1!] }))).toEqual([ids.A]);
      expect(idsOf(await search("anon", { vec: null, tags: [ids.t1!, ids.t2!] }))).toEqual([ids.A]);
      expect(await search("anon", { vec: null, tags: [ids.t1!, ids.t2!, ids.cat!] })).toHaveLength(0);
      expect(idsOf(await search("anon", { query: "nomatch", vec: 3, tags: [ids.t1!] }))).toEqual([ids.B]);
      expect(await search("anon", { query: "nomatch", vec: 3, tags: [ids.t2!] })).toHaveLength(0);
    });
  });

  describe("回傳欄位與 list_articles 同形(摘要、分類、標籤)", () => {
    it("摘要去掉 Markdown 符號;分類名稱與標籤是 jsonb", async () => {
      const [a] = (await search("anon", { vec: null })).filter((r) => r.id === ids.A);
      expect(a!.excerpt).toBe("kubernetes docs http://x");
      expect(a!.category_name).toBe("Ops");
      expect(a!.tags).toEqual([{ id: ids.t1, name: "t1" }, { id: ids.t2, name: "t2" }]);
      expect(Object.keys(a!).sort()).toEqual(["best_chunk_content", "best_chunk_index", "category_id", "category_name", "created_at", "excerpt", "id", "lead_content", "semantic_distance", "tags", "title", "updated_at"]);
    });
  });

  describe("門檻參數必填(門檻唯一的來源是 Worker 的 src/worker/search/constants.ts,資料庫不留第二份預設值)", () => {
    const call = async (sql: string) => {
      let error: string | null = null;
      await asRole(db.client, "anon", null, async (q) => {
        error = await tryQuery(q as never, sql);
      });
      return error as string | null;
    };
    it("沒帶 p_max_distance 或 p_min_similarity → 找不到這個函式(不會悄悄套用預設門檻)", async () => {
      expect(await call("select * from public.hybrid_search_articles(p_query => 'x', p_embedding => null, p_min_similarity => 0.3)")).toMatch(/does not exist/);
      expect(await call("select * from public.hybrid_search_articles(p_query => 'x', p_embedding => null, p_max_distance => 0.3)")).toMatch(/does not exist/);
      expect(await call("select * from public.hybrid_search_articles('x')")).toMatch(/does not exist/);
    });
    it("明確傳 NULL 的門檻 → 明確錯誤(coalesce 成預設值就等於把第二份預設值藏回函式裡)", async () => {
      expect(await call("select * from public.hybrid_search_articles(p_query => 'x', p_embedding => null, p_max_distance => null, p_min_similarity => 0.3)")).toMatch(/thresholds required/);
      expect(await call("select * from public.hybrid_search_articles(p_query => 'x', p_embedding => null, p_max_distance => 0.3, p_min_similarity => null)")).toMatch(/thresholds required/);
    });
    it("p_embedding 也必填(要明確傳 NULL 才是只做關鍵字);筆數與標籤仍有預設值", async () => {
      expect(await call("select * from public.hybrid_search_articles(p_query => 'x', p_max_distance => 0.3, p_min_similarity => 0.3)")).toMatch(/does not exist/);
      expect(await call("select * from public.hybrid_search_articles(p_query => 'x', p_embedding => null, p_max_distance => 0.3, p_min_similarity => 0.3)")).toBeNull();
    });
  });

  describe("輸入上限(在 RPC 內強制)", () => {
    it("查詢超過 500 字、空白或 NULL → 明確錯誤;標籤超過 10 個 → 明確錯誤(不截斷)", async () => {
      expect(await failure({ query: "字".repeat(501) })).toMatch(/query too long/);
      expect(await failure({ query: "   " })).toMatch(/query required/);
      expect(await failure({ query: null })).toMatch(/query required/);
      const eleven = Array.from({ length: 11 }, () => ids.t1!);
      expect(await failure({ tags: eleven })).toMatch(/標籤篩選最多 10 個/);
      expect(await failure({ query: "字".repeat(500) })).toBeNull(); // 恰好 500 可以
    });

    it("match_count 夾在 1–30(null → 20)", async () => {
      for (let i = 0; i < 40; i++) await insertArticle(`bulk${i}`, `bulk topic ${i}`, `bulk topic ${i}`, "published", []);
      try {
        const count = async (n: number | null) => (await search("anon", { query: "bulk topic", vec: null, count: n })).length;
        expect(await count(1000)).toBe(30);
        expect(await count(null)).toBe(20);
        expect(await count(5)).toBe(5);
        expect(await count(0)).toBe(1);
        expect(await count(-5)).toBe(1);
      } finally {
        await db.client.query("delete from articles where title like 'bulk topic %'");
      }
    });
  });
});
