import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  OTHER_USER_ID,
  OWNER_ID,
  asRole,
  createTestDatabase,
  describeSql,
  seedBasic,
  tryQuery,
  type TestDb,
} from "./helpers.ts";

describeSql("articles 的 RLS(anon / 擁有者 / 非擁有者)", () => {
  let db: TestDb;
  let ids: Record<string, string>;
  beforeAll(async () => {
    db = await createTestDatabase();
    ids = await seedBasic(db.client);
  });
  afterAll(async () => db?.drop());

  const titlesAs = async (role: "anon" | "authenticated", sub?: string) => {
    let titles: string[] = [];
    await asRole(db.client, role, sub ? { sub } : null, async (q) => {
      titles = (await q("select title from public.articles order by title")).rows.map((r) => (r as { title: string }).title);
    });
    return titles;
  };

  it("匿名只看得到已發布文章,看不到草稿", async () => {
    expect(await titlesAs("anon")).toEqual(["Published"]);
  });

  it("已登入但不是擁有者:與匿名相同,只看得到已發布", async () => {
    expect(await titlesAs("authenticated", OTHER_USER_ID)).toEqual(["Published"]);
  });

  it("擁有者看得到全部,包含草稿", async () => {
    expect(await titlesAs("authenticated", OWNER_ID)).toEqual(["Draft", "Published"]);
  });

  it("擁有者可新增、修改、刪除文章", async () => {
    await asRole(db.client, "authenticated", { sub: OWNER_ID }, async (q) => {
      await q("insert into public.articles (title, content_md) values ('New','x')");
      const upd = await q("update public.articles set title = 'Renamed' where id = $1", [ids.draft]);
      const del = await q("delete from public.articles where id = $1", [ids.pub]);

      expect(upd.rowCount).toBe(1);
      expect(del.rowCount).toBe(1);
    });
  });

  it("非擁有者不能新增(違反 RLS),修改與刪除不影響任何列,資料保持原樣", async () => {
    await asRole(db.client, "authenticated", { sub: OTHER_USER_ID }, async (q) => {
      const insertError = await tryQuery(q, "insert into public.articles (title, content_md) values ('Evil','x')");
      const upd = await q("update public.articles set title = 'Hacked' where id = $1", [ids.pub]);
      const del = await q("delete from public.articles where id = $1", [ids.pub]);

      expect(insertError).toMatch(/row-level security/);
      expect(upd.rowCount).toBe(0);
      expect(del.rowCount).toBe(0);
    });
    const { rows } = await db.client.query("select title from public.articles order by title");
    expect(rows.map((r) => r.title)).toEqual(["Draft", "Published"]);
  });

  it("匿名完全不能寫(連權限都沒有)", async () => {
    await asRole(db.client, "anon", null, async (q) => {
      for (const sql of [
        "insert into public.articles (title, content_md) values ('Evil','x')",
        "update public.articles set title = 'Hacked'",
        "delete from public.articles",
      ]) {
        expect(await tryQuery(q, sql)).toMatch(/permission denied for table articles/);
      }
    });
  });
});
