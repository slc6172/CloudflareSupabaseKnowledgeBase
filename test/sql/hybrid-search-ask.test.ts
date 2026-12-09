import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OTHER_USER_ID, OWNER_ID, asRole, createTestDatabase, describeSql, seedBasic, tryQuery, type TestDb } from "./helpers.ts";

type Row = Record<string, unknown>;
type Who = "anon" | "owner" | "other";
type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Row[] }>;

const DIM = 1024;
const axis = (i: number) => `[${Array.from({ length: DIM }, (_, k) => (k === i ? 1 : 0)).join(",")}]`;

// AI 問答要的兩個能力——只搜已發布(連擁有者的草稿也不能餵給 LLM)、回傳文章開頭的節錄(關鍵字命中沒有段落可用)。
describeSql("hybrid_search_articles 的 AI 問答參數", () => {
  let db: TestDb;
  const ids = {} as Record<string, string>;

  const insertArticle = async (key: string, title: string, content: string, status: "published" | "draft", chunkAxis: number | null) => {
    ids[key] = (await db.client.query("insert into articles (title, content_md, status) values ($1,$2,$3) returning id", [title, content, status])).rows[0].id as string;
    if (chunkAxis !== null) {
      await db.client.query("insert into article_chunks (article_id, chunk_index, content, embedding, embedding_model) values ($1,0,$2,$3::extensions.vector,'test-model')", [ids[key], `${title} 段落`, axis(chunkAxis)]);
    }
  };

  beforeAll(async () => {
    db = await createTestDatabase();
    await seedBasic(db.client);
    await db.client.query("delete from articles");
    await insertArticle("pub", "kubernetes", "kubernetes 已發布的內容 abcdefghij", "published", 0);
    await insertArticle("draft", "kubernetes secrets", "kubernetes secrets 草稿的內容", "draft", 0);
    await insertArticle("kw", "kubernetes tips", "kubernetes tips 只有關鍵字命中,沒有段落", "published", null);
    await insertArticle("emoji", "kubernetes emoji", "😀😀😀😀😀", "published", null);
    await insertArticle("long", "kubernetes long", "k".repeat(6000), "published", null);
  });
  afterAll(async () => db?.drop());

  async function search(who: Who, extra: string, params: unknown[] = []) {
    const claims = who === "anon" ? null : { sub: who === "owner" ? OWNER_ID : OTHER_USER_ID };
    let rows: Row[] = [];
    await asRole(db.client, who === "anon" ? "anon" : "authenticated", claims, async (q) => {
      rows = (
        await (q as unknown as Q)(`select * from public.hybrid_search_articles(p_query => 'kubernetes', p_embedding => $1::extensions.vector, p_max_distance => 0.35, p_min_similarity => 0.1, p_match_count => 20${extra})`, [axis(0), ...params])
      ).rows;
    });
    return rows;
  }
  const titles = (rows: Row[]) => rows.map((r) => r.title);
  const lead = (rows: Row[], key: string) => rows.find((r) => r.id === ids[key])?.lead_content;

  describe("p_only_published", () => {
    it("預設(不傳)維持原行為:擁有者看得到草稿", async () => {
      expect(titles(await search("owner", ""))).toContain("kubernetes secrets");
    });
    it("p_only_published => true:擁有者也只搜到已發布(草稿不得餵給 LLM)", async () => {
      const rows = await search("owner", ", p_only_published => true");
      expect(titles(rows)).not.toContain("kubernetes secrets");
      expect(titles(rows)).toEqual(expect.arrayContaining(["kubernetes", "kubernetes tips"]));
    });
    it("p_only_published => false 明確傳入:擁有者仍看得到草稿;匿名與非擁有者不受影響(永遠只有已發布)", async () => {
      expect(titles(await search("owner", ", p_only_published => false"))).toContain("kubernetes secrets");
      for (const who of ["anon", "other"] as const) {
        expect(titles(await search(who, ", p_only_published => false"))).not.toContain("kubernetes secrets");
        expect(titles(await search(who, ", p_only_published => true"))).not.toContain("kubernetes secrets");
      }
    });
  });

  describe("p_lead_chars / lead_content", () => {
    it("不傳或 0 或負數 → lead_content 是 null(公開搜尋不多付一份文章本文)", async () => {
      for (const extra of ["", ", p_lead_chars => 0", ", p_lead_chars => -5"]) {
        const rows = await search("anon", extra);
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every((r) => r.lead_content === null)).toBe(true);
      }
    });
    it("回傳文章本文的前 N 個字;關鍵字命中(沒有段落)的文章也有", async () => {
      const rows = await search("anon", ", p_lead_chars => 12");
      expect(lead(rows, "pub")).toBe("kubernetes 已"); // 12 個字元
      expect(lead(rows, "kw")).toBe("kubernetes t");
      expect(rows.find((r) => r.id === ids.kw)?.best_chunk_content).toBeNull();
    });
    it("以字元(code point)計,不會切斷代理對", async () => {
      const rows = await search("anon", ", p_lead_chars => 3");
      expect(lead(rows, "emoji")).toBe("😀😀😀"); // 3 個字元(UTF-16 的 3 個單位會是 1.5 個 emoji);文章因標題含 kubernetes 而命中
    });
    it("上限 5000:超過會被夾住", async () => {
      const rows = await search("anon", ", p_lead_chars => 999999");
      expect((lead(rows, "long") as string).length).toBe(5000);
    });
    it("不洩漏草稿本文:匿名要 p_lead_chars 也拿不到草稿", async () => {
      const rows = await search("anon", ", p_lead_chars => 50");
      expect(rows.some((r) => r.id === ids.draft)).toBe(false);
    });
  });

  it("舊的 6 參數呼叫(Worker 的公開搜尋)仍然可用", async () => {
    let error: string | null = "unset";
    await asRole(db.client, "anon", null, async (q) => {
      error = await tryQuery(q as never, "select * from public.hybrid_search_articles(p_query => 'kubernetes', p_embedding => null, p_max_distance => 0.3, p_min_similarity => 0.1, p_match_count => 5, p_tag_ids => null)");
    });
    expect(error).toBeNull();
  });
});
