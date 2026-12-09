import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OTHER_USER_ID, OWNER_ID, asRole, createTestDatabase, describeSql, seedBasic, tryQuery, type TestDb } from "./helpers.ts";

type Row = Record<string, unknown>;
type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Row[]; rowCount: number | null }>;
type Who = "anon" | "owner" | "other";

// admin_taxonomy():管理頁用的分類與標籤清單,含「每個分類 / 標籤有幾篇文章」(含草稿)。
// SECURITY DEFINER,第一行檢查 is_owner();anon 沒有 EXECUTE。不依賴 PostgREST 的聚合設定(預設關閉)。
describeSql("admin_taxonomy", () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDatabase();
    await seedBasic(db.client);
    await db.client.query("delete from articles");
    await db.client.query("delete from categories");
    await db.client.query("delete from tags");
  });
  afterAll(async () => db?.drop());

  const run = async (who: Who, fn: (q: Q) => Promise<void>) => {
    const role = who === "anon" ? "anon" : "authenticated";
    const claims = who === "anon" ? null : { sub: who === "owner" ? OWNER_ID : OTHER_USER_ID };
    await asRole(db.client, role, claims, async (q) => fn(q as unknown as Q));
  };
  const err = (q: Q, sql: string, params: unknown[] = []) => tryQuery(q as never, sql, params);
  const as = async (q: Q, who: Exclude<Who, "anon">) => {
    await q("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ role: "authenticated", sub: who === "owner" ? OWNER_ID : OTHER_USER_ID })]);
    await q("set local role authenticated");
  };
  const seed = async (q: Q) => {
    await q("reset role");
    const one = async (sql: string, params: unknown[] = []) => (await q(sql, params)).rows[0]!.id as string;
    const big = await one("insert into categories (name) values ('技術') returning id");
    const sub = await one("insert into categories (name, parent_id) values ('前端', $1) returning id", [big]);
    await one("insert into categories (name) values ('空分類') returning id");
    const tA = await one("insert into tags (name) values ('A') returning id");
    await one("insert into tags (name) values ('B') returning id");
    const a1 = await one("insert into articles (title, content_md, status, category_id) values ('a1','x','published',$1) returning id", [sub]);
    const a2 = await one("insert into articles (title, content_md, status, category_id) values ('草稿','x','draft',$1) returning id", [sub]);
    await q("insert into article_tags values ($1,$3),($2,$3)", [a1, a2, tA]);
    return { big, sub, tA };
  };

  it("擁有者:回傳 { categories, tags },各含 article_count(草稿也計入;沒有文章是 0)", async () => {
    await run("owner", async (q) => {
      const s = await seed(q);
      await as(q, "owner");
      const result = (await q("select public.admin_taxonomy() as t")).rows[0]!.t as { categories: Row[]; tags: Row[] };

      // 順序不是契約(前端自己排序,且中文排序依資料庫語系);以名稱為鍵比對內容
      const byName = (rows: Row[]) => Object.fromEntries(rows.map((r) => [r.name, r]));
      expect(result.categories).toHaveLength(3);
      expect(byName(result.categories)).toEqual({
        前端: { id: s.sub, name: "前端", parent_id: s.big, article_count: 2 },
        技術: { id: s.big, name: "技術", parent_id: null, article_count: 0 },
        空分類: { id: expect.any(String), name: "空分類", parent_id: null, article_count: 0 },
      });
      expect(result.tags).toHaveLength(2);
      expect(byName(result.tags)).toEqual({
        A: { id: s.tA, name: "A", article_count: 2 },
        B: { id: expect.any(String), name: "B", article_count: 0 },
      });
    });
  });

  it("沒有任何分類與標籤 → 兩個都是空陣列(不是 null)", async () => {
    await run("owner", async (q) => {
      await q("reset role");
      await q("delete from articles");
      await q("delete from categories");
      await q("delete from tags");
      await as(q, "owner");
      expect((await q("select public.admin_taxonomy() as t")).rows[0]!.t).toEqual({ categories: [], tags: [] });
    });
  });

  it("非擁有者與 anon 都被擋", async () => {
    await run("other", async (q) => {
      await seed(q);
      await as(q, "other");
      expect(await err(q, "select public.admin_taxonomy()")).toMatch(/not authorized|permission denied/);
    });
    await run("anon", async (q) => {
      expect(await err(q, "select public.admin_taxonomy()")).toMatch(/permission denied/);
    });
  });
});
