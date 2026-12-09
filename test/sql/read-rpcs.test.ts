import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OTHER_USER_ID, OWNER_ID, asRole, createTestDatabase, describeSql, seedBasic, tryQuery, type TestDb } from "./helpers.ts";

type Row = Record<string, unknown>;

describeSql("讀取 RPC:list_articles / get_article / tag_usage", () => {
  let db: TestDb;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    db = await createTestDatabase();
    await seedBasic(db.client); // 擁有者、分類 Programming、標籤 react、已發布 Published、草稿 Draft(兩篇都掛 react)
    const one = async (sql: string, params: unknown[] = []) => (await db.client.query(sql, params)).rows[0].id as string;
    const parent = (await db.client.query("select id from categories where name = 'Programming'")).rows[0].id as string;
    ids.parent = parent;
    ids.child = await one("insert into categories (name, parent_id) values ('Frontend', $1) returning id", [parent]);
    ids.other = await one("insert into categories (name) values ('Cooking') returning id");
    ids.vue = await one("insert into tags (name) values ('vue') returning id");
    ids.draftOnly = await one("insert into tags (name) values ('secret-topic') returning id");
    ids.react = (await db.client.query("select id from tags where name = 'react'")).rows[0].id as string;
    ids.childArticle = await one(
      "insert into articles (title, content_md, status, category_id, created_at) values ('Child Article', $1, 'published', $2, now() + interval '1 minute') returning id",
      ["# Heading\n\n> quote with **bold** and `code`  and   spaces\n\n- item", ids.child],
    );
    ids.cooking = await one(
      "insert into articles (title, content_md, status, category_id, created_at) values ('Cooking Article', 'pasta', 'published', $1, now() + interval '2 minutes') returning id",
      [ids.other],
    );
    ids.draftSecret = await one(
      "insert into articles (title, content_md, status, category_id) values ('Secret Draft', 'hidden', 'draft', $1) returning id",
      [ids.child],
    );
    await db.client.query("insert into article_tags (article_id, tag_id) values ($1,$2), ($1,$3), ($4,$3), ($5,$6)", [
      ids.childArticle, ids.react, ids.vue, ids.cooking, ids.draftSecret, ids.draftOnly,
    ]);
    const published = (await db.client.query("select id from articles where title = 'Published'")).rows[0].id as string;
    const draft = (await db.client.query("select id from articles where title = 'Draft'")).rows[0].id as string;
    ids.published = published;
    ids.draft = draft;
  });
  afterAll(async () => db?.drop());

  const as = async <T = Row>(who: "anon" | "owner" | "other", sql: string, params: unknown[] = []): Promise<T[]> => {
    let rows: T[] = [];
    const role = who === "anon" ? "anon" : "authenticated";
    const claims = who === "anon" ? null : { sub: who === "owner" ? OWNER_ID : OTHER_USER_ID };
    await asRole(db.client, role, claims, async (q) => {
      rows = (await q(sql, params)).rows as T[];
    });
    return rows;
  };
  const titles = (rows: Row[]) => rows.map((r) => r.title);

  describe("list_articles:可見性", () => {
    it("匿名只看得到已發布;已登入的非擁有者與匿名相同;擁有者看得到全部(含草稿)", async () => {
      const anon = titles(await as("anon", "select * from public.list_articles()"));
      const other = titles(await as("other", "select * from public.list_articles()"));
      const owner = titles(await as("owner", "select * from public.list_articles()"));

      expect(anon.sort()).toEqual(["Child Article", "Cooking Article", "Published"]);
      expect(other.sort()).toEqual(anon.sort());
      expect(owner.sort()).toEqual(["Child Article", "Cooking Article", "Draft", "Published", "Secret Draft"]);
    });

    it("函式以呼叫者身分執行(security invoker),所以可見性完全由 RLS 決定,函式本身不會繞過", async () => {
      const { rows } = await db.client.query("select prosecdef from pg_proc where proname in ('list_articles','get_article','tag_usage')");

      expect(rows).toHaveLength(3);
      expect(rows.every((r) => r.prosecdef === false)).toBe(true);
    });

    it("草稿的內容(excerpt)與標籤不會經由列表洩漏給匿名", async () => {
      const anon = JSON.stringify(await as("anon", "select * from public.list_articles()"));

      expect(anon).not.toContain("hidden");
      expect(anon).not.toContain("secret-topic");
    });
  });

  describe("list_articles:欄位、排序、分頁", () => {
    it("每列有 id / title / excerpt / category_id / category_name / tags(依名稱排序的 {id,name})/ created_at / updated_at / total_count", async () => {
      const rows = await as("anon", "select * from public.list_articles()");
      const child = rows.find((r) => r.title === "Child Article")!;

      expect(Object.keys(child).sort()).toEqual(
        ["category_id", "category_name", "created_at", "excerpt", "id", "tags", "title", "total_count", "updated_at"],
      );
      expect(child.category_name).toBe("Frontend");
      expect(child.tags).toEqual([
        { id: ids.react, name: "react" },
        { id: ids.vue, name: "vue" },
      ]);
    });

    it("依建立時間由新到舊排序", async () => {
      const rows = await as("anon", "select * from public.list_articles()");

      expect(titles(rows)).toEqual(["Cooking Article", "Child Article", "Published"]);
    });

    it("分頁:limit / offset 取該頁,total_count 是符合條件的總數(不是該頁筆數)", async () => {
      const page1 = await as("anon", "select * from public.list_articles(2, 0)");
      const page2 = await as("anon", "select * from public.list_articles(2, 2)");

      expect(titles(page1)).toEqual(["Cooking Article", "Child Article"]);
      expect(titles(page2)).toEqual(["Published"]);
      expect(page1.every((r) => Number(r.total_count) === 3)).toBe(true);
      expect(Number(page2[0]!.total_count)).toBe(3);
    });

    it("excerpt 最多 200 字、去掉 Markdown 符號、空白合併成單一空白、不含換行", async () => {
      const rows = await as("anon", "select * from public.list_articles()");
      const child = rows.find((r) => r.title === "Child Article")!;
      const excerpt = child.excerpt as string;

      expect(excerpt).toBe("Heading quote with bold and code and spaces item");
      expect(excerpt).not.toMatch(/[#>*`\n]/);
      await db.client.query("insert into articles (title, content_md, status) values ('Long', $1, 'published')", ["x".repeat(500)]);
      const long = (await as("anon", "select * from public.list_articles()")).find((r) => r.title === "Long")!;
      expect((long.excerpt as string).length).toBe(200);
      await db.client.query("delete from articles where title = 'Long'");
    });
  });

  describe("list_articles:輸入上限在資料庫內強制(請求夾帶更大的值無效)", () => {
    beforeAll(async () => {
      for (let i = 0; i < 60; i++) {
        await db.client.query("insert into articles (title, content_md, status) values ($1, 'bulk', 'published')", [`Bulk ${i}`]);
      }
    });
    afterAll(async () => {
      await db.client.query("delete from articles where title like 'Bulk %'");
    });

    it("limit 過大 → 最多 50 筆;limit 為 0 或負數 → 至少 1 筆;null → 預設 20", async () => {
      expect(await as("anon", "select * from public.list_articles(100000, 0)")).toHaveLength(50);
      expect(await as("anon", "select * from public.list_articles(0, 0)")).toHaveLength(1);
      expect(await as("anon", "select * from public.list_articles(-5, 0)")).toHaveLength(1);
      expect(await as("anon", "select * from public.list_articles(null, 0)")).toHaveLength(20);
    });

    it("offset 為負數 → 當成 0;offset 超過上限(10,000)→ 被夾到上限而不是掃描任意深度", async () => {
      expect(titles(await as("anon", "select * from public.list_articles(1, -10)"))).toEqual(titles(await as("anon", "select * from public.list_articles(1, 0)")));
      expect(await as("anon", "select * from public.list_articles(10, 2000000000)")).toEqual([]);
    });

    it("offset 的上限恰好是 10,000:資料夠多時,超大 offset 回的是「第 10,001 筆起」而不是空(證明是夾住,不是跳過去)", async () => {
      await db.client.query("insert into articles (title, content_md, status) select 'Deep ' || g, 'deep', 'published' from generate_series(1, 10020) g");
      try {
        const clamped = await as("anon", "select * from public.list_articles(5, 2000000000)");
        const atLimit = await as("anon", "select * from public.list_articles(5, 10000)");
        expect(clamped).toHaveLength(5);
        expect(titles(clamped)).toEqual(titles(atLimit));
      } finally {
        await db.client.query("delete from articles where title like 'Deep %'");
      }
    });

    it("標籤篩選超過 10 個 → 拒絕(明確錯誤,不是默默截斷改變語意);恰好 10 個可以", async () => {
      const eleven = Array.from({ length: 11 }, () => ids.react);
      const ten = Array.from({ length: 10 }, () => ids.react);
      let message: string | null = null;
      await asRole(db.client, "anon", null, async (q) => {
        message = await tryQuery(q, "select * from public.list_articles(20, 0, null, $1::uuid[])", [eleven]);
      });

      expect(message).toMatch(/標籤/);
      expect(titles(await as("anon", "select * from public.list_articles(20, 0, null, $1::uuid[])", [ten])).sort()).toEqual(["Child Article", "Published"]);
    });
  });

  describe("list_articles:篩選", () => {
    it("分類篩選包含其子分類:選父分類 Programming → 看得到 Frontend 底下的文章", async () => {
      const rows = await as("anon", "select * from public.list_articles(20, 0, $1)", [ids.parent]);

      expect(titles(rows).sort()).toEqual(["Child Article", "Published"]);
    });

    it("選子分類只含該分類;不存在的分類 → 空", async () => {
      expect(titles(await as("anon", "select * from public.list_articles(20, 0, $1)", [ids.child]))).toEqual(["Child Article"]);
      expect(await as("anon", "select * from public.list_articles(20, 0, $1)", ["99999999-9999-4999-8999-999999999999"])).toEqual([]);
    });

    it("標籤是 AND 疊加:要同時有所有標籤才符合;未知標籤 → 空;重複的標籤不影響結果", async () => {
      const both = await as("anon", "select * from public.list_articles(20, 0, null, $1::uuid[])", [[ids.react, ids.vue]]);
      const justVue = await as("anon", "select * from public.list_articles(20, 0, null, $1::uuid[])", [[ids.vue]]);
      const unknown = await as("anon", "select * from public.list_articles(20, 0, null, $1::uuid[])", [[ids.react, "99999999-9999-4999-8999-999999999999"]]);
      const dup = await as("anon", "select * from public.list_articles(20, 0, null, $1::uuid[])", [[ids.react, ids.react]]);

      expect(titles(both)).toEqual(["Child Article"]);
      expect(titles(justVue).sort()).toEqual(["Child Article", "Cooking Article"]);
      expect(unknown).toEqual([]);
      expect(titles(dup).sort()).toEqual(["Child Article", "Published"]);
    });

    it("標籤篩選不會讓匿名看到只掛在草稿上的標籤的文章(草稿本身仍不可見)", async () => {
      expect(await as("anon", "select * from public.list_articles(20, 0, null, $1::uuid[])", [[ids.draftOnly]])).toEqual([]);
      expect(titles(await as("owner", "select * from public.list_articles(20, 0, null, $1::uuid[])", [[ids.draftOnly]]))).toEqual(["Secret Draft"]);
    });
  });

  describe("get_article", () => {
    it("已發布 → 一列,含 content_md、status、category({id,name,parent_id})、tags、時間", async () => {
      const [row] = await as("anon", "select * from public.get_article($1)", [ids.childArticle]);

      expect(row).toMatchObject({ id: ids.childArticle, title: "Child Article", status: "published" });
      expect(String(row!.content_md)).toContain("# Heading");
      expect(row!.category).toEqual({ id: ids.child, name: "Frontend", parent_id: ids.parent });
      expect(row!.tags).toEqual([{ id: ids.react, name: "react" }, { id: ids.vue, name: "vue" }]);
    });

    it("草稿與不存在的 id 對匿名與非擁有者都是「零列」(完全相同,不洩漏草稿是否存在);擁有者看得到草稿", async () => {
      const missing = "99999999-9999-4999-8999-999999999999";

      expect(await as("anon", "select * from public.get_article($1)", [ids.draftSecret])).toEqual([]);
      expect(await as("anon", "select * from public.get_article($1)", [missing])).toEqual([]);
      expect(await as("other", "select * from public.get_article($1)", [ids.draftSecret])).toEqual([]);
      const [draft] = await as("owner", "select * from public.get_article($1)", [ids.draftSecret]);
      expect(draft).toMatchObject({ title: "Secret Draft", status: "draft" });
    });

    it("沒有分類的文章 → category 為 null", async () => {
      const [row] = await as("anon", "select * from public.get_article($1)", [ids.published]);
      const none = await db.client.query("insert into articles (title, content_md, status) values ('No Category', 'x', 'published') returning id");
      const [noCat] = await as("anon", "select * from public.get_article($1)", [none.rows[0].id]);

      expect(row!.category).not.toBeNull();
      expect(noCat!.category).toBeNull();
    });
  });

  describe("tag_usage", () => {
    it("匿名只統計已發布文章;擁有者的統計含草稿;沒有文章的標籤也列出(0)", async () => {
      const anon = Object.fromEntries((await as("anon", "select * from public.tag_usage()")).map((r) => [r.name, Number(r.article_count)]));
      const owner = Object.fromEntries((await as("owner", "select * from public.tag_usage()")).map((r) => [r.name, Number(r.article_count)]));

      expect(anon).toEqual({ react: 2, vue: 2, "secret-topic": 0 });
      expect(owner).toEqual({ react: 3, vue: 2, "secret-topic": 1 });
    });

    it("依標籤名稱排序", async () => {
      const names = (await as("anon", "select * from public.tag_usage()")).map((r) => r.name);

      expect(names).toEqual([...names].sort());
    });
  });
});
