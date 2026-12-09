import { EMBEDDING_DIMENSIONS } from "../../src/worker/embedding/constants.ts";

// 評測工具的資料庫查詢層:只讀。每個查詢都包在 `begin read only` 交易內並一律 rollback——
// 即使連線字串不小心給了有寫入權限的角色,資料庫也會拒絕寫入;工具自己也只發出 SELECT / WITH。
// 「已發布文章」一律指「已發布且至少有一個段落」的文章:沒有段落的文章不可能被語意檢索到,不算樣本。
export class EvalDbError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvalDbError";
  }
}

/** pg 的 Client / Pool 的最小介面 */
export interface SqlClient {
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

export function createReadOnlyRunner(client: SqlClient): (sql: string, params?: unknown[]) => Promise<Array<Record<string, unknown>>> {
  return async (sql, params) => {
    await client.query("begin read only");
    try {
      // vector 擴充功能在 extensions schema(Supabase 的做法)
      await client.query("set local search_path = public, extensions");
      return (await client.query(sql, params)).rows;
    } finally {
      await client.query("rollback");
    }
  };
}

export interface ResolvedArticle {
  id: string;
  title: string;
}

export interface EvalDb {
  publishedCount(): Promise<number>;
  /** 以 id 或完整標題解析;找不到(草稿、不存在、沒有段落)→ null;標題有歧義 → 丟 EvalDbError */
  resolveArticles(refs: string[]): Promise<Map<string, ResolvedArticle | null>>;
  /** 所有已發布文章兩兩之間的最近段落距離(每一對一個值) */
  allPairDistances(): Promise<number[]>;
  /** 指定文章對的最近段落距離(依輸入順序;任一邊沒有段落 → null) */
  pairDistances(pairs: Array<[string, string]>): Promise<Array<number | null>>;
  /** 查詢向量對每篇已發布文章的最近段落距離,由近到遠 */
  queryDistances(vector: number[]): Promise<Array<{ id: string; title: string; distance: number }>>;
}

const PUBLISHED = "a.status = 'published' and exists (select 1 from article_chunks c where c.article_id = a.id)";

export function createPgEvalDb(client: SqlClient): EvalDb {
  const run = createReadOnlyRunner(client);
  return {
    async publishedCount() {
      const [row] = await run(`select count(*)::int as n from articles a where ${PUBLISHED}`);
      return Number(row?.n ?? 0);
    },

    async resolveArticles(refs) {
      const unique = [...new Set(refs)];
      const result = new Map<string, ResolvedArticle | null>();
      if (unique.length === 0) return result;
      const rows = await run(`select a.id::text as id, a.title from articles a where ${PUBLISHED} and (a.id::text = any($1::text[]) or a.title = any($1::text[]))`, [unique]);
      const found = rows.map((r) => ({ id: String(r.id), title: String(r.title) }));
      for (const ref of unique) {
        const byId = found.find((f) => f.id === ref);
        if (byId) {
          result.set(ref, byId);
          continue;
        }
        const byTitle = found.filter((f) => f.title === ref);
        if (byTitle.length > 1) throw new EvalDbError(`標題「${ref}」對應不只一篇已發布文章,請改用文章 id`);
        result.set(ref, byTitle[0] ?? null);
      }
      return result;
    },

    async allPairDistances() {
      const rows = await run(
        `select min(x.embedding <=> y.embedding) as d
           from article_chunks x
           join article_chunks y on x.article_id < y.article_id
           join articles a on a.id = x.article_id and a.status = 'published'
           join articles b on b.id = y.article_id and b.status = 'published'
          group by x.article_id, y.article_id`,
      );
      return rows.map((r) => Number(r.d));
    },

    async pairDistances(pairs) {
      if (pairs.length === 0) return [];
      const rows = await run(
        `select p.i::int as i,
                (select min(x.embedding <=> y.embedding) from article_chunks x cross join article_chunks y where x.article_id = p.a and y.article_id = p.b) as d
           from unnest($1::uuid[], $2::uuid[]) with ordinality as p(a, b, i)
          order by p.i`,
        [pairs.map((p) => p[0]), pairs.map((p) => p[1])],
      );
      return rows.map((r) => (r.d === null || r.d === undefined ? null : Number(r.d)));
    },

    async queryDistances(vector) {
      if (vector.length !== EMBEDDING_DIMENSIONS || !vector.every((n) => Number.isFinite(n))) {
        throw new EvalDbError(`查詢向量必須是 ${EMBEDDING_DIMENSIONS} 維的有限數字`);
      }
      const rows = await run(
        `select a.id::text as id, a.title, min(c.embedding <=> $1::vector) as d
           from articles a join article_chunks c on c.article_id = a.id
          where a.status = 'published'
          group by a.id, a.title
          order by d, a.id`,
        [JSON.stringify(vector)],
      );
      return rows.map((r) => ({ id: String(r.id), title: String(r.title), distance: Number(r.d) }));
    },
  };
}
