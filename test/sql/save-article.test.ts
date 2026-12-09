import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OTHER_USER_ID, OWNER_ID, asRole, createTestDatabase, describeSql, seedBasic, tryQuery, type TestDb } from "./helpers.ts";

type Row = Record<string, unknown>;
type Who = "anon" | "owner" | "other";

// 軸向量:第 i 維為 1、其餘為 0(1024 維,與 EMBEDDING_DIMENSIONS 一致)。以文字形式傳給 PostgreSQL。
const DIM = 1024;
const axis = (i: number) => `[${Array.from({ length: DIM }, (_, k) => (k === i ? 1 : 0)).join(",")}]`;
const MODEL = "@cf/baai/bge-m3";

describeSql("save_article:原子寫入", () => {
  let db: TestDb;
  const ids = {} as { cat: string; tag: string; tag2: string; pub: string; draft: string };

  beforeAll(async () => {
    db = await createTestDatabase();
    Object.assign(ids, await seedBasic(db.client)); // cat、tag、pub、draft
    ids.tag2 = (await db.client.query("insert into tags (name) values ('vue') returning id")).rows[0].id as string;
  });
  afterAll(async () => db?.drop());

  // 以指定角色執行並回滾(寫入不會影響其他測試);回傳查詢結果或錯誤訊息。
  const run = async <T = Row>(who: Who, fn: (q: (sql: string, params?: unknown[]) => Promise<{ rows: T[] }>) => Promise<void>) => {
    const role = who === "anon" ? "anon" : "authenticated";
    const claims = who === "anon" ? null : { sub: who === "owner" ? OWNER_ID : OTHER_USER_ID };
    await asRole(db.client, role, claims, async (q) => fn(q as never));
  };
  const save = (q: (sql: string, params?: unknown[]) => Promise<{ rows: Row[] }>, args: { id?: string | null; fields?: object | null; tags?: string[] | null; chunks?: Array<{ content: string; embedding: string }> | null; model?: string | null }) =>
    q("select * from public.save_article($1, $2::jsonb, $3::uuid[], $4::jsonb, $5)", [
      args.id ?? null,
      args.fields === undefined || args.fields === null ? null : JSON.stringify(args.fields),
      args.tags ?? null,
      args.chunks === undefined || args.chunks === null ? null : JSON.stringify(args.chunks),
      args.model ?? null,
    ]);

  describe("授權:第一行就檢查 is_owner()", () => {
    it("擁有者可以建立草稿;匿名與已登入的非擁有者一律被拒絕(而且什麼都沒寫入)", async () => {
      await run("owner", async (q) => {
        const { rows } = await save(q, { fields: { title: "新草稿", content_md: "內文" } });
        expect(rows[0]).toMatchObject({ title: "新草稿", content_md: "內文", status: "draft" });
      });
      const attempt = "select * from public.save_article(null, '{\"title\":\"偷寫\"}'::jsonb, null, null, null)";
      await run("anon", async (q) => expect(await tryQuery(q as never, attempt)).toMatch(/permission denied/)); // 第一道:沒有 EXECUTE
      await run("other", async (q) => expect(await tryQuery(q as never, attempt)).toMatch(/not authorized/)); // 第二道:函式內的 is_owner()
      expect((await db.client.query("select count(*)::int as n from articles where title in ('偷寫','新草稿')")).rows[0].n).toBe(0);
    });
  });
  describe("欄位、狀態、標籤", () => {
    const tagsOf = async (q: (sql: string, params?: unknown[]) => Promise<{ rows: Row[] }>, id: string) =>
      (await q("select tag_id from article_tags where article_id = $1 order by tag_id", [id])).rows.map((r) => r.tag_id);

    it("更新只改有給的欄位;沒給的 key 不動;category_id 明確給 null = 清除分類", async () => {
      await run("owner", async (q) => {
        const before = (await q("select * from articles where id = $1", [ids.pub])).rows[0]!;
        const a = (await save(q, { id: ids.pub, fields: { title: "新標題" } })).rows[0];
        expect(a).toMatchObject({ title: "新標題", content_md: before.content_md, category_id: before.category_id, status: "published" });
        const b = (await save(q, { id: ids.pub, fields: { category_id: null } })).rows[0]!;
        expect(b.category_id).toBeNull();
        expect(b.title).toBe("新標題");
      });
    });

    it("建立時必須有 title;狀態只能是 draft / published;找不到的文章 → 明確錯誤", async () => {
      await run("owner", async (q) => {
        expect(await tryQuery(q as never, "select * from public.save_article(null, '{\"content_md\":\"x\"}'::jsonb, null, null, null)")).toMatch(/title required/);
        expect(await tryQuery(q as never, "select * from public.save_article($1, '{\"status\":\"archived\"}'::jsonb, null, null, null)", [ids.pub])).toMatch(/invalid status/);
        expect(await tryQuery(q as never, "select * from public.save_article(null, '{\"title\":\"t\",\"status\":\"weird\"}'::jsonb, null, null, null)")).toMatch(/invalid status/);
        expect(await tryQuery(q as never, "select * from public.save_article('99999999-9999-4999-8999-999999999999', '{\"title\":\"t\"}'::jsonb, null, null, null)")).toMatch(/not found/);
        expect(await tryQuery(q as never, "select * from public.save_article('99999999-9999-4999-8999-999999999999', null, '{}', null, null)")).toMatch(/not found/);
      });
    });

    it("標籤以差集整組取代:換成另一組、空陣列清空、null(未提供)不動", async () => {
      await run("owner", async (q) => {
        expect(await tagsOf(q, ids.pub)).toEqual([ids.tag]);
        await save(q, { id: ids.pub, tags: [ids.tag, ids.tag2] });
        expect((await tagsOf(q, ids.pub)).sort()).toEqual([ids.tag, ids.tag2].sort());
        await save(q, { id: ids.pub, tags: [ids.tag2] });
        expect(await tagsOf(q, ids.pub)).toEqual([ids.tag2]);
        await save(q, { id: ids.pub, fields: { title: "只改標題" } }); // tags 未提供
        expect(await tagsOf(q, ids.pub)).toEqual([ids.tag2]);
        await save(q, { id: ids.pub, tags: [] });
        expect(await tagsOf(q, ids.pub)).toEqual([]);
      });
    });

    it("保留下來的標籤關聯列不會被重寫(差集,不是先刪後建)", async () => {
      await run("owner", async (q) => {
        const ctid = async () => (await q("select ctid::text as c from article_tags where article_id = $1 and tag_id = $2", [ids.pub, ids.tag])).rows[0]!.c;
        const before = await ctid();
        await save(q, { id: ids.pub, tags: [ids.tag, ids.tag2] });
        expect(await ctid()).toBe(before);
      });
    });

    it("只改標籤(不帶欄位)不動 updated_at;改欄位才會更新", async () => {
      await db.client.query("alter table articles disable trigger articles_touch_updated_at");
      await db.client.query("update articles set updated_at = '2020-01-01T00:00:00Z' where id = $1", [ids.pub]);
      await db.client.query("alter table articles enable trigger articles_touch_updated_at");
      await run("owner", async (q) => {
        await save(q, { id: ids.pub, tags: [ids.tag2] });
        expect(new Date((await q("select updated_at from articles where id = $1", [ids.pub])).rows[0]!.updated_at as string).getUTCFullYear()).toBe(2020);
        await save(q, { id: ids.pub, fields: { title: "改了" } });
        expect(new Date((await q("select updated_at from articles where id = $1", [ids.pub])).rows[0]!.updated_at as string).getUTCFullYear()).toBeGreaterThan(2020);
      });
    });

    it("標籤不存在 → 整筆回滾:欄位變更也不會留下", async () => {
      await run("owner", async (q) => {
        const before = (await q("select title from articles where id = $1", [ids.pub])).rows[0]!.title;
        const error = await tryQuery(q as never, "select * from public.save_article($1, '{\"title\":\"不該寫入\"}'::jsonb, array['99999999-9999-4999-8999-999999999999']::uuid[], null, null)", [ids.pub]);
        expect(error).not.toBeNull();
        expect((await q("select title from articles where id = $1", [ids.pub])).rows[0]!.title).toBe(before);
      });
    });
  });
  describe("段落(article_chunks)", () => {
    type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Row[] }>;
    // article_chunks 對前端角色是 permission denied(設計如此),所以測試以管理員身分窺看(同一個交易內暫時切回 postgres)。
    const peek = async (q: Q, sql: string, params: unknown[] = []) => {
      await q("reset role");
      try {
        return (await q(sql, params)).rows;
      } finally {
        await q("set local role authenticated");
      }
    };
    const chunksOf = (q: Q, id: string) =>
      peek(q, "select chunk_index, content, embedding_model, extensions.vector_dims(embedding) as dims, embedding::text as emb from article_chunks where article_id = $1 order by chunk_index", [id]);
    const snapshot = async (q: Q, id: string) => ({
      article: (await q("select title, content_md, status, category_id, updated_at from articles where id = $1", [id])).rows[0],
      tags: (await q("select tag_id from article_tags where article_id = $1 order by tag_id", [id])).rows,
      chunks: await chunksOf(q, id),
    });
    const three = [
      { content: "第一段", embedding: axis(0) },
      { content: "第二段", embedding: axis(1) },
      { content: "第三段", embedding: axis(2) },
    ];

    it("整批取代:序號依陣列順序從 0 起、記錄 embedding_model、維度 1024;再寫較少段落時舊的不殘留", async () => {
      await run("owner", async (q) => {
        await save(q, { id: ids.pub, chunks: three, model: MODEL });
        const rows = await chunksOf(q, ids.pub);
        expect(rows.map((r) => [r.chunk_index, r.content, r.embedding_model, r.dims])).toEqual([
          [0, "第一段", MODEL, DIM],
          [1, "第二段", MODEL, DIM],
          [2, "第三段", MODEL, DIM],
        ]);
        expect(rows[1]!.emb).toBe(axis(1));
        await save(q, { id: ids.pub, chunks: [{ content: "只剩一段", embedding: axis(5) }], model: MODEL });
        expect((await chunksOf(q, ids.pub)).map((r) => r.content)).toEqual(["只剩一段"]);
      });
    });

    it("chunks 未提供 = 段落不動;空陣列 = 清空;可與欄位、標籤同一次寫入", async () => {
      await run("owner", async (q) => {
        await save(q, { id: ids.pub, chunks: three, model: MODEL });
        await save(q, { id: ids.pub, fields: { title: "只改標題" } });
        expect(await chunksOf(q, ids.pub)).toHaveLength(3);
        await save(q, { id: ids.pub, chunks: [], model: MODEL });
        expect(await chunksOf(q, ids.pub)).toHaveLength(0);
        const created = (await save(q, { fields: { title: "一次到位", content_md: "x", status: "published" }, tags: [ids.tag], chunks: three.slice(0, 2), model: MODEL })).rows[0]!;
        expect(await chunksOf(q, created.id as string)).toHaveLength(2);
        expect((await q("select count(*)::int as n from article_tags where article_id = $1", [created.id])).rows[0]!.n).toBe(1);
      });
    });

    const bad: Array<[string, Parameters<typeof save>[1], RegExp]> = [
      ["段數 41(上限 40)", { chunks: Array.from({ length: 41 }, (_, i) => ({ content: `c${i}`, embedding: axis(i) })), model: MODEL }, /too many chunks/],
      ["恰好 40 段可以(對照組,不應失敗)", { chunks: Array.from({ length: 40 }, (_, i) => ({ content: `c${i}`, embedding: axis(i) })), model: MODEL }, /^$/],
      ["向量維度錯誤", { chunks: [{ content: "x", embedding: "[1,2,3]" }], model: MODEL }, /dimensions/],
      ["段落缺向量", { chunks: [{ content: "x" } as never], model: MODEL }, /null value|embedding/],
      ["段落缺內容", { chunks: [{ embedding: axis(0) } as never], model: MODEL }, /null value|content/],
      ["有段落卻沒給模型名稱", { chunks: three, model: null }, /embedding_model required/],
      ["模型名稱是空字串", { chunks: three, model: "" }, /embedding_model required/],
      ["chunks 不是陣列", { chunks: { content: "x" } as never, model: MODEL }, /must be a json array/],
    ];
    for (const [name, extra, pattern] of bad) {
      it(`原子性:${name}`, async () => {
        await run("owner", async (q) => {
          await save(q, { id: ids.pub, chunks: three, model: MODEL, tags: [ids.tag] });
          const before = await snapshot(q, ids.pub);
          const error = await tryQuery(q as never, "select * from public.save_article($1, $2::jsonb, $3::uuid[], $4::jsonb, $5)", [
            ids.pub,
            JSON.stringify({ title: "不該留下的標題" }),
            [ids.tag2],
            JSON.stringify(extra.chunks),
            extra.model ?? null,
          ]);
          if (pattern.source === "^$") {
            expect(error).toBeNull(); // 對照組:成功,代表上面的失敗不是別的原因造成的
            return;
          }
          expect(error).toMatch(pattern);
          expect(await snapshot(q, ids.pub)).toEqual(before); // 文章列 + 標籤 + 段落與寫入前完全一致
        });
      });
    }

    it("取消發布只改狀態、保留段落;刪除文章連帶刪除段落", async () => {
      await run("owner", async (q) => {
        await save(q, { id: ids.pub, chunks: three, model: MODEL });
        await save(q, { id: ids.pub, fields: { status: "draft" } });
        expect(await chunksOf(q, ids.pub)).toHaveLength(3);
        await q("delete from articles where id = $1", [ids.pub]);
        expect(await chunksOf(q, ids.pub)).toHaveLength(0);
      });
    });

    it("article_chunks 不開放任何前端角色直接存取(匿名、非擁有者、甚至擁有者都一樣):只能經 RPC", async () => {
      await run("owner", async (q) => {
        await save(q, { id: ids.pub, chunks: three, model: MODEL });
      });
      for (const who of ["anon", "other", "owner"] as const) {
        await run(who, async (q) => {
          expect(await tryQuery(q as never, "select * from article_chunks"), `${who} select`).toMatch(/permission denied/);
          expect(await tryQuery(q as never, "insert into article_chunks (article_id, chunk_index, content, embedding, embedding_model) values ($1, 9, 'x', $2::extensions.vector, 'm')", [ids.pub, axis(0)]), `${who} insert`).toMatch(/permission denied/);
          expect(await tryQuery(q as never, "delete from article_chunks"), `${who} delete`).toMatch(/permission denied/);
        });
      }
    });
  });
  it("文章不存在的 SQLSTATE 是 22023(PostgREST → 400);P0002 在 PostgREST 會變成 500(官方文件 2026-11-03)", async () => {
    await run("owner", async (q) => {
      for (const sql of ["select * from public.save_article('99999999-9999-4999-8999-999999999999', '{\"title\":\"t\"}'::jsonb, null, null, null)", "select * from public.save_article('99999999-9999-4999-8999-999999999999', null, '{}', null, null)"]) {
        await q("savepoint s");
        let code: string | undefined;
        try {
          await q(sql);
        } catch (error) {
          code = (error as { code?: string }).code;
        }
        await q("rollback to savepoint s");
        expect(code, sql).toBe("22023");
      }
    });
  });
});
