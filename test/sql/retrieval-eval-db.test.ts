import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPgEvalDb, createReadOnlyRunner, EvalDbError, type SqlClient } from "../../scripts/lib/retrieval-eval-db.ts";
import { createTestDatabase, describeSql, type TestDb } from "./helpers.ts";

// 評測工具的資料庫查詢層,對真實 PostgreSQL + pgvector 驗證:距離值、解析文章、只讀交易。
const DIM = 1024;
const axis = (i: number) => `[${Array.from({ length: DIM }, (_, k) => (k === i ? 1 : 0)).join(",")}]`;
const axisVec = (i: number) => Array.from({ length: DIM }, (_, k) => (k === i ? 1 : 0));

describeSql("評測工具的資料庫查詢層", () => {
  let db: TestDb;
  const ids = {} as Record<string, string>;
  const add = async (key: string, title: string, status: "published" | "draft", axes: number[]) => {
    ids[key] = (await db.client.query("insert into articles (title, content_md, status) values ($1, 'x', $2) returning id", [title, status])).rows[0].id as string;
    for (const [i, a] of axes.entries()) {
      await db.client.query("insert into article_chunks (article_id, chunk_index, content, embedding, embedding_model) values ($1,$2,'c',$3::extensions.vector,'m')", [ids[key], i, axis(a)]);
    }
  };
  beforeAll(async () => {
    db = await createTestDatabase();
    await add("A", "文章 A", "published", [0, 1]);
    await add("B", "文章 B", "published", [1]);
    await add("C", "文章 C", "published", [2]);
    await add("D", "草稿 D", "draft", [0]);
    await add("E", "沒有段落 E", "published", []);
    await add("DUP1", "重複標題", "published", [5]);
    await add("DUP2", "重複標題", "published", [6]);
  });
  afterAll(async () => db?.drop());

  const make = () => createPgEvalDb(db.client as unknown as SqlClient);

  it("已發布且有段落的文章數(沒有段落的文章不可能被檢索到,不算樣本)", async () => {
    expect(await make().publishedCount()).toBe(5); // A B C DUP1 DUP2;草稿 D 與沒有段落的 E 不算
  });

  it("以 id 或完整標題解析文章;草稿、不存在、沒有段落 → null;標題有歧義 → 明確錯誤", async () => {
    const resolved = await make().resolveArticles([ids.A!, "文章 B", "草稿 D", "不存在", ids.E!, "沒有段落 E"]);
    expect(resolved.get(ids.A!)).toEqual({ id: ids.A, title: "文章 A" });
    expect(resolved.get("文章 B")).toEqual({ id: ids.B, title: "文章 B" });
    for (const ref of ["草稿 D", "不存在", ids.E!, "沒有段落 E"]) expect(resolved.get(ref), ref).toBeNull();
    await expect(make().resolveArticles(["重複標題"])).rejects.toThrow(EvalDbError);
    await expect(make().resolveArticles(["重複標題"])).rejects.toThrow(/重複標題.*不只一篇/);
  });

  it("所有已發布文章兩兩之間的最近段落距離(每一對一個值;草稿與沒有段落的文章不參與)", async () => {
    const distances = (await make().allPairDistances()).sort((a, b) => a - b);
    // A–B 共用軸 1 → 0;其餘兩兩正交 → 1(5 篇共 10 對:A–B = 0,其餘 9 對 = 1)
    expect(distances).toHaveLength(10);
    expect(distances[0]).toBeCloseTo(0, 6);
    for (const d of distances.slice(1)) expect(d).toBeCloseTo(1, 6);
  });

  it("指定文章對的距離(依輸入順序;任一邊沒有段落 → null)", async () => {
    const result = await make().pairDistances([[ids.A!, ids.B!], [ids.B!, ids.C!], [ids.A!, ids.E!], [ids.C!, ids.A!]]);
    expect(result[0]).toBeCloseTo(0, 6);
    expect(result[1]).toBeCloseTo(1, 6);
    expect(result[2]).toBeNull();
    expect(result[3]).toBeCloseTo(1, 6);
    expect(await make().pairDistances([])).toEqual([]);
  });

  it("查詢向量對每篇已發布文章的最近段落距離(由近到遠;不含草稿)", async () => {
    const rows = await make().queryDistances(axisVec(1));
    expect(rows.map((r) => r.title).slice(0, 2).sort()).toEqual(["文章 A", "文章 B"]);
    expect(rows[0]!.distance).toBeCloseTo(0, 6);
    expect(rows.find((r) => r.id === ids.C)!.distance).toBeCloseTo(1, 6);
    expect(rows.some((r) => r.title === "草稿 D" || r.title === "沒有段落 E")).toBe(false);
    expect(rows.map((r) => r.distance)).toEqual([...rows.map((r) => r.distance)].sort((a, b) => a - b));
    // 維度不對由工具自己先擋下(固定訊息、EvalDbError),不是等 pgvector 在資料庫裡報錯
    await expect(make().queryDistances([1, 2, 3])).rejects.toThrow(EvalDbError);
    await expect(make().queryDistances([1, 2, 3])).rejects.toThrow(/必須是 1024 維/);
    await expect(make().queryDistances([...axisVec(0).slice(1), Number.NaN])).rejects.toThrow(EvalDbError);
  });

  describe("只讀", () => {
    it("每個查詢都在 READ ONLY 交易內執行並一律 rollback:寫入語句被資料庫拒絕,而且連線之後仍可使用", async () => {
      const run = createReadOnlyRunner(db.client as unknown as SqlClient);
      await expect(run("insert into tags (name) values ('should-not-exist')")).rejects.toThrow(/read-only/i);
      await expect(run("delete from articles")).rejects.toThrow(/read-only/i);
      expect((await run("select count(*)::int as n from tags where name = 'should-not-exist'"))[0]!.n).toBe(0);
      expect((await run("select 1 as one"))[0]!.one).toBe(1);
      expect((await db.client.query("select count(*)::int as n from articles")).rows[0].n).toBe(7); // 沒有任何列被動到
    });

    it("工具自己發出的每個查詢都是 SELECT / WITH(控制語句只有 begin read only / set local / rollback)", async () => {
      const seen: string[] = [];
      const recording: SqlClient = { query: async (text: string, values?: unknown[]) => (seen.push(text), db.client.query(text, values as never) as never) };
      const edb = createPgEvalDb(recording);
      await edb.publishedCount();
      await edb.resolveArticles([ids.A!]);
      await edb.allPairDistances();
      await edb.pairDistances([[ids.A!, ids.B!]]);
      await edb.queryDistances(axisVec(0));
      const control = /^\s*(begin read only|set local search_path[^;]*|rollback)\s*;?\s*$/i;
      const work = seen.filter((s) => !control.test(s));
      expect(work.length).toBeGreaterThanOrEqual(5);
      for (const sql of work) expect(sql, sql).toMatch(/^\s*(select|with)\b/i);
      expect(seen.filter((s) => /^\s*begin read only/i.test(s)).length).toBe(work.length);
      expect(seen.filter((s) => /^\s*rollback/i.test(s)).length).toBe(work.length);
    });
  });
});
