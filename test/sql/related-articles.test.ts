import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OTHER_USER_ID, OWNER_ID, asRole, createTestDatabase, describeSql, seedBasic, tryQuery, type TestDb } from "./helpers.ts";

type Row = Record<string, unknown>;
type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Row[] }>;
type Who = "anon" | "owner" | "other";

// 向量(1024 维):以「轴 + 权重」构造。两个单位向量的余弦距离 = 1 − 内积,所以距离可以精确预测。
const DIM = 1024;
const vec = (parts: Array<[number, number]>) => {
  const v = Array.from({ length: DIM }, () => 0);
  for (const [axis, weight] of parts) v[axis] = weight;
  return `[${v.join(",")}]`;
};
const axis = (i: number) => vec([[i, 1]]);

describeSql("related_articles", () => {
  let db: TestDb;
  const ids = {} as Record<string, string>;
  const insert = async (key: string, title: string, status: "published" | "draft", chunks: string[], tags: string[] = []) => {
    ids[key] = (await db.client.query("insert into articles (title, content_md, status) values ($1,$2,$3) returning id", [title, `${title} 的內容`, status])).rows[0].id as string;
    for (const [i, embedding] of chunks.entries()) {
      await db.client.query("insert into article_chunks (article_id, chunk_index, content, embedding, embedding_model) values ($1,$2,$3,$4::extensions.vector,'test-model')", [ids[key], i, `${title} 段 ${i}`, embedding]);
    }
    for (const t of tags) await db.client.query("insert into article_tags (article_id, tag_id) values ($1,$2)", [ids[key], ids[t]]);
  };

  beforeAll(async () => {
    db = await createTestDatabase();
    await seedBasic(db.client);
    await db.client.query("delete from articles");
    ids.tag = (await db.client.query("insert into tags (name) values ('t1') returning id")).rows[0].id as string;
    // 來源 S:兩段(軸 0 與軸 1)。R1 距離 0;R4 距離 0.1;R5 距離 0.2;R2 距離 1(超過預設門檻);草稿 D 距離 0;S 自己不能出現在結果裡
    await insert("S", "source", "published", [axis(0), axis(1)]);
    await insert("R1", "r1", "published", [axis(1)], ["tag"]);
    await insert("R4", "r4", "published", [vec([[0, 0.9], [5, Math.sqrt(1 - 0.81)]])]);
    await insert("R5", "r5", "published", [vec([[1, 0.8], [6, 0.6]])]);
    await insert("R2", "r2", "published", [axis(2)]);
    await insert("D", "draft-near", "draft", [axis(0)]);
    await insert("NOCHUNK", "no-chunks", "published", []);
    await insert("SD", "draft-source", "draft", [axis(7)]);
    await insert("RSD", "near-draft-source", "published", [axis(7)]);
  });
  afterAll(async () => db?.drop());

  async function related(who: Who, id: string | null, count: number | null = null, maxDist: number | null = null) {
    const role = who === "anon" ? "anon" : "authenticated";
    const claims = who === "anon" ? null : { sub: who === "owner" ? OWNER_ID : OTHER_USER_ID };
    let rows: Row[] = [];
    await asRole(db.client, role, claims, async (q) => {
      rows = (await (q as unknown as Q)("select * from public.related_articles(p_article_id => $1, p_max_distance => $3, p_match_count => $2)", [id, count, maxDist ?? 0.45])).rows;
    });
    return rows;
  }
  const idsOf = (rows: Row[]) => rows.map((r) => r.id);

  it("依距離由近到遠;預設最多 3 篇;距離是「兩篇文章所有段落兩兩距離的最小值」", async () => {
    const rows = await related("anon", ids.S!);
    expect(idsOf(rows)).toEqual([ids.R1, ids.R4, ids.R5]);
    expect((rows[0]!.semantic_distance as number)).toBeCloseTo(0, 6);
    expect((rows[1]!.semantic_distance as number)).toBeCloseTo(0.1, 6);
    expect((rows[2]!.semantic_distance as number)).toBeCloseTo(0.2, 6);
  });

  it("不包含自己、草稿、沒有段落的文章;距離超過門檻的不出現;放寬門檻後才出現", async () => {
    const rows = await related("anon", ids.S!, 10);
    for (const excluded of [ids.S, ids.D, ids.NOCHUNK, ids.R2]) expect(idsOf(rows)).not.toContain(excluded);
    expect(idsOf(await related("anon", ids.S!, 10, 1.5))).toContain(ids.R2);
    expect(await related("anon", ids.S!, 10, 0)).toHaveLength(0);
  });

  it("來源文章要對呼叫者可見:草稿來源 → 匿名與非擁有者得到空結果,擁有者得到相關的已發布文章(草稿永不出現在推薦裡)", async () => {
    expect(await related("anon", ids.SD!)).toEqual([]);
    expect(await related("other", ids.SD!)).toEqual([]);
    expect(idsOf(await related("owner", ids.SD!))).toEqual([ids.RSD]);
    expect(idsOf(await related("owner", ids.S!))).not.toContain(ids.D);
  });

  it("不存在的 id、NULL、沒有段落的來源 → 空結果(不丟錯)", async () => {
    expect(await related("anon", "99999999-9999-4999-8999-999999999999")).toEqual([]);
    expect(await related("anon", null)).toEqual([]);
    expect(await related("anon", ids.NOCHUNK!)).toEqual([]);
  });

  it("match_count 夾在 1–10(null → 3)", async () => {
    for (let i = 0; i < 12; i++) await insert(`bulk${i}`, `bulk ${i}`, "published", [axis(1)]);
    try {
      expect(await related("anon", ids.S!, null)).toHaveLength(3);
      expect(await related("anon", ids.S!, 1000)).toHaveLength(10);
      expect(await related("anon", ids.S!, 0)).toHaveLength(1);
      expect(await related("anon", ids.S!, -4)).toHaveLength(1);
      expect(await related("anon", ids.S!, 5)).toHaveLength(5);
    } finally {
      await db.client.query("delete from articles where title like 'bulk %'");
    }
  });

  it("回傳欄位與 list_articles 同形(另加距離,公開 API 會剝除):摘要、分類、標籤", async () => {
    const [first] = await related("anon", ids.S!);
    expect(Object.keys(first!).sort()).toEqual(["category_id", "category_name", "created_at", "excerpt", "id", "semantic_distance", "tags", "title", "updated_at"]);
    expect(first!.excerpt).toBe("r1 的內容");
    expect(first!.tags).toEqual([{ id: ids.tag, name: "t1" }]);
  });

  it("距離門檻夾在 0–2:超大的值不出錯;距離恰為 2(完全反向)仍不被選中,因為是「小於」", async () => {
    await insert("S0", "single-source", "published", [axis(0)]);
    await insert("ANTI", "anti", "published", [vec([[0, -1]])]);
    try {
      expect(idsOf(await related("anon", ids.S0!, 10, 9999))).not.toContain(ids.ANTI);
      expect(idsOf(await related("anon", ids.S0!, 10, 1.99))).not.toContain(ids.ANTI);
    } finally {
      await db.client.query("delete from articles where id in ($1, $2)", [ids.S0, ids.ANTI]);
    }
  });
  it("門檻參數必填(門檻唯一的來源是 Worker 的 src/worker/search/constants.ts):沒帶 → 找不到函式;明確傳 NULL → 明確錯誤;筆數仍有預設值", async () => {
    const call = async (sql: string) => {
      let error: string | null = null;
      await asRole(db.client, "anon", null, async (q) => {
        error = await tryQuery(q as never, sql);
      });
      return error as string | null;
    };
    expect(await call(`select * from public.related_articles(p_article_id => '${ids.S}')`)).toMatch(/does not exist/);
    expect(await call(`select * from public.related_articles('${ids.S}')`)).toMatch(/does not exist/);
    expect(await call(`select * from public.related_articles(p_article_id => '${ids.S}', p_max_distance => null)`)).toMatch(/threshold required/);
    expect(await call(`select * from public.related_articles(p_article_id => '${ids.S}', p_max_distance => 0.45)`)).toBeNull();
  });
});
