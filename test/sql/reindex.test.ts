import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OTHER_USER_ID, OWNER_ID, asRole, createTestDatabase, describeSql, seedBasic, tryQuery, type TestDb } from "./helpers.ts";

type Row = Record<string, unknown>;
type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Row[] }>;

// 軸向量:第 i 維為 1、其餘為 0(1024 維,與 EMBEDDING_DIMENSIONS 一致)
const DIM = 1024;
const axis = (i: number) => `[${Array.from({ length: DIM }, (_, k) => (k === i ? 1 : 0)).join(",")}]`;
const MODEL = "@cf/baai/bge-m3";
const OLD_MODEL = "@cf/old/model";

describeSql("重建向量的 RPC", () => {
  let db: TestDb;
  const ids = {} as { cat: string; tag: string; pub: string; draft: string; current: string; stale: string; mixed: string; draftStale: string };

  const addArticle = async (title: string, status: "published" | "draft") =>
    (await db.client.query("insert into articles (title, content_md, status) values ($1, $2, $3) returning id", [title, `${title} 內文`, status])).rows[0].id as string;
  const addChunk = (articleId: string, index: number, model: string) =>
    db.client.query("insert into article_chunks (article_id, chunk_index, content, embedding, embedding_model) values ($1, $2, $3, $4::extensions.vector, $5)", [
      articleId,
      index,
      `段 ${index}`,
      axis(index),
      model,
    ]);

  beforeAll(async () => {
    db = await createTestDatabase();
    Object.assign(ids, await seedBasic(db.client)); // pub(已發布、沒有段落)、draft
    ids.current = await addArticle("模型相同", "published");
    await addChunk(ids.current, 0, MODEL);
    ids.stale = await addArticle("模型不同", "published");
    await addChunk(ids.stale, 0, OLD_MODEL);
    ids.mixed = await addArticle("新舊混合", "published");
    await addChunk(ids.mixed, 0, MODEL);
    await addChunk(ids.mixed, 1, OLD_MODEL);
    ids.draftStale = await addArticle("草稿(舊模型段落)", "draft");
    await addChunk(ids.draftStale, 0, OLD_MODEL);
  });
  afterAll(async () => db?.drop());

  const asOwner = (fn: (q: Q) => Promise<void>) => asRole(db.client, "authenticated", { sub: OWNER_ID }, async (q) => fn(q as never));

  describe("articles_needing_reindex:待重建清單", () => {
    it("涵蓋已發布且無段落、已發布且有任一段模型不同的文章;不含模型相同與草稿", async () => {
      await asOwner(async (q) => {
        const { rows } = await q("select id from public.articles_needing_reindex($1, 100, null)", [MODEL]);
        expect(rows.map((r) => r.id).sort()).toEqual([ids.pub, ids.stale, ids.mixed].sort());
      });
    });

    it("依 id 排序;limit 限制筆數;after 之後才算(游標分頁,失敗的文章不會卡住下一輪)", async () => {
      await asOwner(async (q) => {
        const all = (await q("select id from public.articles_needing_reindex($1, 100, null)", [MODEL])).rows.map((r) => r.id as string);
        expect(all).toEqual([...all].sort());
        const first = (await q("select id from public.articles_needing_reindex($1, 2, null)", [MODEL])).rows.map((r) => r.id);
        expect(first).toEqual(all.slice(0, 2));
        const rest = (await q("select id from public.articles_needing_reindex($1, 100, $2)", [MODEL, all[1]])).rows.map((r) => r.id);
        expect(rest).toEqual(all.slice(2));
      });
    });

    it("回傳文章的 id、標題、內文與 updated_at(重建用)", async () => {
      await asOwner(async (q) => {
        const { rows } = await q("select * from public.articles_needing_reindex($1, 100, null) where id = $2", [MODEL, ids.pub]);
        expect(rows[0]).toMatchObject({ id: ids.pub, title: "Published", content_md: "body" });
        expect(rows[0]!.updated_at).toBeInstanceOf(Date);
      });
    });

    it("匿名沒有 EXECUTE;已登入的非擁有者被函式內的 is_owner() 擋下", async () => {
      const call = "select * from public.articles_needing_reindex($1, 100, null)";
      await asRole(db.client, "anon", null, async (q) => expect(await tryQuery(q as never, call, [MODEL])).toMatch(/permission denied/));
      await asRole(db.client, "authenticated", { sub: OTHER_USER_ID }, async (q) => expect(await tryQuery(q as never, call, [MODEL])).toMatch(/not authorized/));
    });
  });

  describe("count_articles_needing_reindex:待重建筆數(用量頁)", () => {
    it("筆數與待重建清單一致;目標模型不同時,依「無段落或有任一段不同」重新計算", async () => {
      await asOwner(async (q) => {
        expect((await q("select public.count_articles_needing_reindex($1) as n", [MODEL])).rows[0]!.n).toBe(3);
        // 已發布共 4 篇(pub、current、stale、mixed);以 OLD_MODEL 為目標時:pub 無段落、current 與 mixed 有非 OLD 的段落 → 3 篇;stale 全是 OLD → 不算
        expect((await q("select public.count_articles_needing_reindex($1) as n", [OLD_MODEL])).rows[0]!.n).toBe(3);
      });
    });

    it("匿名沒有 EXECUTE;非擁有者被擋下", async () => {
      const call = "select public.count_articles_needing_reindex($1)";
      await asRole(db.client, "anon", null, async (q) => expect(await tryQuery(q as never, call, [MODEL])).toMatch(/permission denied/));
      await asRole(db.client, "authenticated", { sub: OTHER_USER_ID }, async (q) => expect(await tryQuery(q as never, call, [MODEL])).toMatch(/not authorized/));
    });
  });

  describe("replace_article_chunks:單篇寫回段落", () => {
    const chunk = (i: number) => ({ content: `新段 ${i}`, embedding: axis(i + 10) });
    // updated_at 以文字取出再原樣傳回:PostgREST 回的是含微秒的字串,Worker 不會(也不該)經過 JavaScript Date 轉換
    const stampOf = async (q: Q, id: string) => (await q("select updated_at::text as t from articles where id = $1", [id])).rows[0]!.t as string;
    const replace = (q: Q, id: string, stamp: string, chunks: object[] | null, model: string | null = MODEL) =>
      q("select public.replace_article_chunks($1, $2::timestamptz, $3::jsonb, $4) as ok", [id, stamp, chunks === null ? null : JSON.stringify(chunks), model]);
    // article_chunks 不對任何前端角色開放:觀察資料時暫時切回測試連線的角色,讀完再切回 authenticated(同一個交易,結束仍會回滾)
    const chunksOf = async (q: Q, id: string) => {
      await q("reset role");
      const rows = (await q("select chunk_index, content, embedding_model from article_chunks where article_id = $1 order by chunk_index", [id])).rows;
      await q("set local role authenticated");
      return rows;
    };

    it("整批取代段落(新內容、新模型、index 從 0 起),回傳 true;文章列(含 updated_at)完全不動", async () => {
      await asOwner(async (q) => {
        const before = (await q("select * from articles where id = $1", [ids.stale])).rows[0]!;
        const stamp = await stampOf(q, ids.stale);
        const { rows } = await replace(q, ids.stale, stamp, [chunk(0), chunk(1)]);
        expect(rows[0]!.ok).toBe(true);
        expect(await chunksOf(q, ids.stale)).toEqual([
          { chunk_index: 0, content: "新段 0", embedding_model: MODEL },
          { chunk_index: 1, content: "新段 1", embedding_model: MODEL },
        ]);
        expect((await q("select * from articles where id = $1", [ids.stale])).rows[0]).toEqual(before);
        expect((await q("select public.count_articles_needing_reindex($1) as n", [MODEL])).rows[0]!.n).toBe(2); // stale 不再待重建
      });
    });

    it("期間文章被改過(updated_at 不符)→ 不寫入、回 false,原段落不動", async () => {
      await asOwner(async (q) => {
        const { rows } = await replace(q, ids.stale, "2000-01-01T00:00:00+00:00", [chunk(0)]);
        expect(rows[0]!.ok).toBe(false);
        expect(await chunksOf(q, ids.stale)).toEqual([{ chunk_index: 0, content: "段 0", embedding_model: OLD_MODEL }]);
      });
    });

    it("草稿不嵌入:即使 updated_at 相符也不寫入、回 false", async () => {
      await asOwner(async (q) => {
        const stamp = await stampOf(q, ids.draftStale);
        expect((await replace(q, ids.draftStale, stamp, [chunk(0)])).rows[0]!.ok).toBe(false);
        expect(await chunksOf(q, ids.draftStale)).toEqual([{ chunk_index: 0, content: "段 0", embedding_model: OLD_MODEL }]);
      });
    });

    it("找不到的文章 → 明確錯誤(與 save_article 一致)", async () => {
      await asOwner(async (q) => {
        expect(await tryQuery(q as never, "select public.replace_article_chunks('99999999-9999-4999-8999-999999999999', now(), $1::jsonb, $2)", [JSON.stringify([chunk(0)]), MODEL])).toMatch(/not found/);
      });
    });

    it("授權:匿名沒有 EXECUTE;非擁有者被 is_owner() 擋下;兩者都不會寫入任何東西", async () => {
      const call = "select public.replace_article_chunks($1, now(), $2::jsonb, $3)";
      const args = [ids.stale, JSON.stringify([chunk(0)]), MODEL];
      await asRole(db.client, "anon", null, async (q) => expect(await tryQuery(q as never, call, args)).toMatch(/permission denied/));
      await asRole(db.client, "authenticated", { sub: OTHER_USER_ID }, async (q) => expect(await tryQuery(q as never, call, args)).toMatch(/not authorized/));
      expect((await db.client.query("select content from article_chunks where article_id = $1", [ids.stale])).rows).toEqual([{ content: "段 0" }]);
    });

    it("輸入驗證:段落必須是 1–40 個元素的 JSON 陣列、模型必填(否則文章會變成沒有段落而永遠待重建)", async () => {
      await asOwner(async (q) => {
        const stamp = await stampOf(q, ids.stale);
        const call = "select public.replace_article_chunks($1, $2::timestamptz, $3::jsonb, $4)";
        const bad = async (chunks: unknown, model: string | null) => tryQuery(q as never, call, [ids.stale, stamp, chunks === null ? null : JSON.stringify(chunks), model]);
        expect(await bad(null, MODEL)).toMatch(/chunks/);
        expect(await bad({ not: "array" }, MODEL)).toMatch(/chunks/);
        expect(await bad([], MODEL)).toMatch(/chunks/);
        expect(await bad(Array.from({ length: 41 }, (_, i) => chunk(i)), MODEL)).toMatch(/too many chunks/);
        expect(await bad([chunk(0)], null)).toMatch(/replace_article_chunks: embedding_model required/); // 函式自己的訊息(資料表約束只是第二道)
        expect(await bad([chunk(0)], "")).toMatch(/replace_article_chunks: embedding_model required/);
        expect((await replace(q, ids.stale, stamp, Array.from({ length: 40 }, (_, i) => chunk(i)))).rows[0]!.ok).toBe(true); // 40 段是上限內
      });
    });

    it("單一交易:其中一段向量維度錯 → 整個失敗,原段落完整保留(不會刪掉舊的又沒寫進新的)", async () => {
      await asOwner(async (q) => {
        const stamp = await stampOf(q, ids.stale);
        const wrongDim = { content: "壞向量", embedding: "[1,2,3]" };
        const err = await tryQuery(q as never, "select public.replace_article_chunks($1, $2::timestamptz, $3::jsonb, $4)", [ids.stale, stamp, JSON.stringify([chunk(0), wrongDim]), MODEL]);
        expect(err).toMatch(/dimensions/);
        expect(await chunksOf(q, ids.stale)).toEqual([{ chunk_index: 0, content: "段 0", embedding_model: OLD_MODEL }]);
      });
    });

    it("寫回時鎖住文章列:同一篇的編輯(save_article 會 update articles)要等到寫回的交易結束才會進行", async () => {
      const url = new URL(process.env.TEST_DATABASE_URL!);
      url.pathname = `/${db.client.database}`;
      const editor = new pg.Client({ connectionString: url.toString() });
      await editor.connect();
      try {
        await db.client.query("begin");
        await db.client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ role: "authenticated", sub: OWNER_ID })]);
        await db.client.query("set local role authenticated");
        const stamp = (await db.client.query("select updated_at::text as t from articles where id = $1", [ids.stale])).rows[0]!.t as string;
        await db.client.query("select public.replace_article_chunks($1, $2::timestamptz, $3::jsonb, $4)", [ids.stale, stamp, JSON.stringify([chunk(0)]), MODEL]);

        await editor.query("begin");
        let edited = false;
        const pending = editor.query("update articles set title = title where id = $1", [ids.stale]).then(() => {
          edited = true;
        });
        await new Promise((r) => setTimeout(r, 300));
        expect(edited).toBe(false); // 寫回的交易還沒結束 → 編輯被擋住
        await db.client.query("rollback");
        await pending;
        expect(edited).toBe(true); // 結束後才放行
        await editor.query("rollback");
      } finally {
        await db.client.query("rollback").catch(() => {});
        await editor.end();
      }
    });
  });
});
