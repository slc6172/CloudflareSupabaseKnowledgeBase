import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OTHER_USER_ID, OWNER_ID, asRole, createTestDatabase, describeSql, seedBasic, tryQuery, type TestDb } from "./helpers.ts";

type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>>; rowCount: number | null }>;
type Who = "anon" | "owner" | "other";

// 分類(2 層)與標籤的資料庫約束:觸發器對「任何寫入路徑」生效(直接寫表與 RPC 都一樣);RLS 是另一道防線。
describeSql("分類與標籤的約束", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDatabase();
    await seedBasic(db.client); // 建立擁有者與一般使用者;其餘資料清掉,每個測試從空的分類 / 標籤開始
    await db.client.query("delete from articles");
    await db.client.query("delete from categories");
    await db.client.query("delete from tags");
  });
  afterAll(async () => db?.drop());

  // 以指定角色執行,一律回滾(測試之間不互相影響)
  const run = async (who: Who, fn: (q: Q) => Promise<void>) => {
    const role = who === "anon" ? "anon" : "authenticated";
    const claims = who === "anon" ? null : { sub: who === "owner" ? OWNER_ID : OTHER_USER_ID };
    await asRole(db.client, role, claims, async (q) => fn(q as unknown as Q));
  };
  const cat = async (q: Q, name: string, parent: string | null = null) =>
    (await q("insert into categories (name, parent_id) values ($1, $2) returning id", [name, parent])).rows[0]!.id as string;
  const err = (q: Q, sql: string, params: unknown[] = []) => tryQuery(q as never, sql, params);

  describe("分類只有兩層", () => {
    it("大分類與其下的子分類可以建立;子分類之下不能再有分類(第三層被拒絕)", async () => {
      await run("owner", async (q) => {
        const top = await cat(q, "程式");
        const child = await cat(q, "前端", top);
        expect(await err(q, "insert into categories (name, parent_id) values ('第三層', $1)", [child])).toMatch(/分類最多只能有 2 層/);
      });
    });

    it("搬移:沒有子分類的大分類可以搬到另一個大分類底下;子分類可以搬回最上層", async () => {
      await run("owner", async (q) => {
        const a = await cat(q, "A");
        const b = await cat(q, "B");
        await q("update categories set parent_id = $1 where id = $2", [b, a]);
        expect((await q("select parent_id from categories where id = $1", [a])).rows[0]!.parent_id).toBe(b);
        await q("update categories set parent_id = null where id = $1", [a]);
        expect((await q("select parent_id from categories where id = $1", [a])).rows[0]!.parent_id).toBeNull();
      });
    });

    it("搬移:有子分類的分類不能再掛到別人底下(會變三層);子分類不能搬到另一個子分類底下", async () => {
      await run("owner", async (q) => {
        const a = await cat(q, "A");
        await cat(q, "A1", a);
        const b = await cat(q, "B");
        const b1 = await cat(q, "B1", b);
        expect(await err(q, "update categories set parent_id = $1 where id = $2", [b, a])).toMatch(/分類最多只能有 2 層.*子分類/);
        expect(await err(q, "update categories set parent_id = $1 where id = $2", [b1, (await q("select id from categories where name = 'A1'")).rows[0]!.id])).toMatch(/分類最多只能有 2 層/);
      });
    });

    it("搬移到自己的子孫、或自己底下 → 被拒絕", async () => {
      await run("owner", async (q) => {
        const top = await cat(q, "上");
        const child = await cat(q, "下", top);
        expect(await err(q, "update categories set parent_id = $1 where id = $2", [child, top])).toMatch(/分類最多只能有 2 層/); // 自己的子孫
        expect(await err(q, "update categories set parent_id = id where id = $1", [top])).toMatch(/不能是自己/);
        expect(await err(q, "insert into categories (id, name, parent_id) values ('00000000-0000-4000-8000-000000000009', 'x', '00000000-0000-4000-8000-000000000009')")).not.toBeNull();
      });
    });

    it("改名不受影響(有子分類的大分類、子分類都可以改名)", async () => {
      await run("owner", async (q) => {
        const top = await cat(q, "上");
        const child = await cat(q, "下", top);
        await q("update categories set name = '新上' where id = $1", [top]);
        await q("update categories set name = '新下' where id = $1", [child]);
        expect((await q("select name from categories order by name")).rows.map((r) => r.name)).toEqual(["新上", "新下"]);
      });
    });

    it("名稱修掉前後空白;空白或超過 100 字 → 明確錯誤", async () => {
      await run("owner", async (q) => {
        const id = await cat(q, "  前後空白  ");
        expect((await q("select name from categories where id = $1", [id])).rows[0]!.name).toBe("前後空白");
        expect(await err(q, "insert into categories (name) values ('   ')")).toMatch(/分類名稱必須是 1–100 字/);
        expect(await err(q, "insert into categories (name) values ($1)", ["字".repeat(101)])).toMatch(/分類名稱必須是 1–100 字/);
        expect(await err(q, "update categories set name = '' where id = $1", [id])).toMatch(/分類名稱必須是 1–100 字/);
        await q("insert into categories (name) values ($1)", ["字".repeat(100)]); // 恰好 100 可以
      });
    });
  });

  describe("刪除分類", () => {
    it("有子分類 → 拒絕(不讓子分類悄悄變成大分類);沒有子分類可以刪", async () => {
      await run("owner", async (q) => {
        const top = await cat(q, "上");
        const child = await cat(q, "下", top);
        expect(await err(q, "delete from categories where id = $1", [top])).toMatch(/請先移動或刪除子分類/);
        await q("delete from categories where id = $1", [child]);
        await q("delete from categories where id = $1", [top]);
        expect((await q("select count(*)::int as n from categories")).rows[0]!.n).toBe(0);
      });
    });

    it("有文章 → 允許,文章變成未分類(不會刪掉文章)", async () => {
      await run("owner", async (q) => {
        const c = await cat(q, "有文章");
        const a = (await q("insert into articles (title, content_md, category_id) values ('t', 'x', $1) returning id", [c])).rows[0]!.id;
        await q("delete from categories where id = $1", [c]);
        expect((await q("select category_id from articles where id = $1", [a])).rows[0]!.category_id).toBeNull();
      });
    });
  });

  describe("標籤", () => {
    it("名稱修空白、1–50 字;不分大小寫唯一(React 與 react 不能並存)", async () => {
      await run("owner", async (q) => {
        const id = (await q("insert into tags (name) values ('  React  ') returning id")).rows[0]!.id;
        expect((await q("select name from tags where id = $1", [id])).rows[0]!.name).toBe("React");
        expect(await err(q, "insert into tags (name) values ('react')")).toMatch(/duplicate key|tags_name_lower_key/);
        expect(await err(q, "insert into tags (name) values ('REACT ')")).toMatch(/duplicate key|tags_name_lower_key/);
        expect(await err(q, "insert into tags (name) values ('  ')")).toMatch(/標籤名稱必須是 1–50 字/);
        expect(await err(q, "insert into tags (name) values ($1)", ["x".repeat(51)])).toMatch(/標籤名稱必須是 1–50 字/);
        await q("insert into tags (name) values ($1)", ["x".repeat(50)]);
        // 改名成別的標籤的名稱(只差大小寫)也被擋;改成自己原本的名稱(只差大小寫)可以
        const other = (await q("insert into tags (name) values ('vue') returning id")).rows[0]!.id;
        expect(await err(q, "update tags set name = 'REACT' where id = $1", [other])).toMatch(/duplicate key|tags_name_lower_key/);
        await q("update tags set name = 'react' where id = $1", [id]);
      });
    });

    it("刪除標籤會連帶刪除文章與它的關聯(文章不受影響)", async () => {
      await run("owner", async (q) => {
        const t = (await q("insert into tags (name) values ('x') returning id")).rows[0]!.id;
        const a = (await q("insert into articles (title, content_md) values ('t', 'x') returning id")).rows[0]!.id;
        await q("insert into article_tags values ($1, $2)", [a, t]);
        await q("delete from tags where id = $1", [t]);
        expect((await q("select count(*)::int as n from article_tags")).rows[0]!.n).toBe(0);
        expect((await q("select count(*)::int as n from articles")).rows[0]!.n).toBe(1);
      });
    });
  });

  describe("RLS:只有擁有者能寫(觸發器之外的另一道防線)", () => {
    it("匿名:沒有寫入權限(permission denied);已登入的非擁有者:被 RLS 擋下(新增 → 違反政策;改 / 刪 → 沒有任何列受影響)", async () => {
      const ids = await (async () => {
        const out: { cat?: string; tag?: string } = {};
        await db.client.query("insert into categories (name) values ('既有') returning id").then((r) => (out.cat = r.rows[0].id));
        await db.client.query("insert into tags (name) values ('既有') returning id").then((r) => (out.tag = r.rows[0].id));
        return out;
      })();
      try {
        await run("anon", async (q) => {
          for (const sql of ["insert into categories (name) values ('x')", "update categories set name = 'x'", "delete from categories", "insert into tags (name) values ('x')", "update tags set name = 'x'", "delete from tags"]) {
            expect(await err(q, sql), sql).toMatch(/permission denied/);
          }
        });
        await run("other", async (q) => {
          expect(await err(q, "insert into categories (name) values ('x')")).toMatch(/row-level security/);
          expect(await err(q, "insert into tags (name) values ('x')")).toMatch(/row-level security/);
          expect((await q("update categories set name = 'x'")).rowCount).toBe(0);
          expect((await q("delete from categories")).rowCount).toBe(0);
          expect((await q("update tags set name = 'x'")).rowCount).toBe(0);
          expect((await q("delete from tags")).rowCount).toBe(0);
        });
        await run("owner", async (q) => {
          expect((await q("update categories set name = '改名' where id = $1", [ids.cat])).rowCount).toBe(1);
          expect((await q("update tags set name = '改名' where id = $1", [ids.tag])).rowCount).toBe(1);
        });
      } finally {
        await db.client.query("delete from categories where id = $1", [ids.cat]);
        await db.client.query("delete from tags where id = $1", [ids.tag]);
      }
    });
  });
});
