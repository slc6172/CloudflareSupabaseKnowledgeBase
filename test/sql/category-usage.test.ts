import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OTHER_USER_ID, OWNER_ID, asRole, createTestDatabase, describeSql, type TestDb } from "./helpers.ts";

type Row = Record<string, unknown>;

// 左側導覽的分類篇數(遷移 0018 category_usage):
// 大分類 = 直接文章 + 直接子分類的文章;子分類 = 直接文章;每篇只算一次;
// 可見性與 tag_usage 相同(security invoker,由 articles 的 RLS 決定);並且必須與點選分類時 list_articles 查到的總數一致。
describeSql("category_usage", () => {
  let db: TestDb;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    db = await createTestDatabase();
    const one = async (sql: string, params: unknown[] = []) => (await db.client.query(sql, params)).rows[0].id as string;
    await db.client.query("insert into auth.users (id, email) values ($1,'owner@example.com'), ($2,'other@example.com')", [OWNER_ID, OTHER_USER_ID]);
    await db.client.query("insert into public.app_owner (user_id) values ($1)", [OWNER_ID]);

    const cat = (name: string, parent: string | null = null) => one("insert into public.categories (name, parent_id) values ($1, $2) returning id", [name, parent]);
    ids.prog = await cat("Programming");
    ids.front = await cat("Frontend", ids.prog);
    ids.back = await cat("Backend", ids.prog);
    ids.empty = await cat("EmptyChildrenOnly"); // 自己沒有文章,只有子分類有
    ids.onlyChild = await cat("OnlyChild", ids.empty);
    ids.ghost = await cat("Ghost"); // 自己與子分類都沒有文章
    ids.ghostChild = await cat("GhostChild", ids.ghost);
    ids.draftOnly = await cat("DraftOnly"); // 只有草稿

    const add = async (category: string, status: "published" | "draft", n: number) => {
      for (let i = 0; i < n; i++) {
        await db.client.query("insert into public.articles (title, content_md, status, category_id) values ($1,'body',$2,$3)", [`${category}-${status}-${i}`, status, category]);
      }
    };
    await add(ids.prog!, "published", 2);
    await add(ids.prog!, "draft", 1);
    await add(ids.front!, "published", 3);
    await add(ids.front!, "draft", 1);
    await add(ids.back!, "published", 2);
    await add(ids.onlyChild!, "published", 1);
    await add(ids.draftOnly!, "draft", 1);
    // 沒有分類的文章不屬於任何分類的統計
    await db.client.query("insert into public.articles (title, content_md, status) values ('Uncategorized','body','published')");
  });
  afterAll(async () => db?.drop());

  const as = async (who: "anon" | "other" | "owner", sql: string, params: unknown[] = []): Promise<Row[]> => {
    let rows: Row[] = [];
    const claims = who === "anon" ? null : { sub: who === "owner" ? OWNER_ID : OTHER_USER_ID };
    await asRole(db.client, who === "anon" ? "anon" : "authenticated", claims, async (q) => {
      rows = (await q(sql, params)).rows;
    });
    return rows;
  };
  const usage = async (who: "anon" | "other" | "owner") =>
    Object.fromEntries((await as(who, "select * from public.category_usage()")).map((r) => [r.name as string, Number(r.article_count)]));

  it("匿名:大分類 = 直接 + 子分類(只算已發布);子分類 = 直接;不重複累加", async () => {
    const anon = await usage("anon");

    expect(anon.Programming).toBe(2 + 3 + 2); // 7
    expect(anon.Frontend).toBe(3);
    expect(anon.Backend).toBe(2);
  });

  it("大分類自身沒有文章、只有子分類有 → 大分類的篇數是子分類的累計", async () => {
    const anon = await usage("anon");

    expect(anon.EmptyChildrenOnly).toBe(1);
    expect(anon.OnlyChild).toBe(1);
  });

  it("沒有文章的分類也列出,篇數是 0(由前端隱藏):自己與子分類都是 0;只有草稿的分類對匿名也是 0", async () => {
    const anon = await usage("anon");

    expect(anon.Ghost).toBe(0);
    expect(anon.GhostChild).toBe(0);
    expect(anon.DraftOnly).toBe(0);
  });

  it("擁有者的篇數含草稿", async () => {
    const owner = await usage("owner");

    expect(owner.Programming).toBe(3 + 4 + 2); // 9
    expect(owner.Frontend).toBe(4);
    expect(owner.Backend).toBe(2);
    expect(owner.DraftOnly).toBe(1);
    expect(owner.Ghost).toBe(0);
  });

  it("已登入的非擁有者與匿名相同(不計草稿)", async () => {
    expect(await usage("other")).toEqual(await usage("anon"));
  });

  it("回傳 parent_id 與名稱排序;每個分類恰好一列(join 不會讓分類重複)", async () => {
    const rows = await as("owner", "select * from public.category_usage()");
    const total = Number((await db.client.query("select count(*) from public.categories")).rows[0].count);

    expect(rows).toHaveLength(total);
    expect(new Set(rows.map((r) => r.category_id)).size).toBe(total);
    const sorted = (await db.client.query("select name from public.categories order by name, id")).rows.map((r) => r.name);
    expect(rows.map((r) => r.name)).toEqual(sorted);
    expect(rows.find((r) => r.name === "Frontend")!.parent_id).toBe(ids.prog);
    expect(rows.find((r) => r.name === "Programming")!.parent_id).toBeNull();
  });

  it("與點選分類時 list_articles 查到的文章總數完全一致(匿名、擁有者、每個分類)", async () => {
    for (const who of ["anon", "owner"] as const) {
      for (const [, id] of Object.entries(ids)) {
        const counted = (await as(who, "select article_count from public.category_usage() where category_id = $1", [id]))[0]!.article_count;
        const listed = await as(who, "select total_count from public.list_articles(1, 0, $1, null)", [id]);
        expect(Number(counted), `${who} ${id}`).toBe(listed.length === 0 ? 0 : Number(listed[0]!.total_count));
      }
    }
  });

  it("security invoker(不繞過 RLS)、固定 search_path;anon 與 authenticated 可執行,PUBLIC 不可", async () => {
    const { rows } = await db.client.query(
      "select prosecdef, proconfig, has_function_privilege('anon', oid, 'execute') as anon_ok, has_function_privilege('authenticated', oid, 'execute') as auth_ok, has_function_privilege('public', oid, 'execute') as public_ok from pg_proc where proname = 'category_usage'",
    );

    expect(rows).toHaveLength(1);
    expect(rows[0].prosecdef).toBe(false);
    expect(rows[0].proconfig).toEqual(["search_path=pg_catalog, public, extensions, pg_temp"]);
    expect(rows[0].anon_ok).toBe(true);
    expect(rows[0].auth_ok).toBe(true);
    expect(rows[0].public_ok).toBe(false);
  });
});
