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

describeSql("article_tags 的 RLS", () => {
  let db: TestDb;
  let ids: Record<string, string>;
  beforeAll(async () => {
    db = await createTestDatabase();
    ids = await seedBasic(db.client); // 已發布與草稿文章各掛同一個標籤
  });
  afterAll(async () => db?.drop());

  const articleIdsAs = async (role: "anon" | "authenticated", sub?: string) => {
    let out: string[] = [];
    await asRole(db.client, role, sub ? { sub } : null, async (q) => {
      out = (await q("select article_id from public.article_tags")).rows.map((r) => (r as { article_id: string }).article_id);
    });
    return out;
  };

  it("匿名只看得到屬於已發布文章的標籤關聯,草稿的關聯不外洩", async () => {
    expect(await articleIdsAs("anon")).toEqual([ids.pub]);
  });

  it("非擁有者與匿名相同", async () => {
    expect(await articleIdsAs("authenticated", OTHER_USER_ID)).toEqual([ids.pub]);
  });

  it("擁有者看得到全部(含草稿的關聯)", async () => {
    expect((await articleIdsAs("authenticated", OWNER_ID)).sort()).toEqual([ids.pub, ids.draft].sort());
  });

  it("擁有者可新增與刪除關聯", async () => {
    await asRole(db.client, "authenticated", { sub: OWNER_ID }, async (q) => {
      const tag2 = (await q("insert into public.tags (name) values ('t2') returning id")).rows[0] as { id: string };
      await q("insert into public.article_tags (article_id, tag_id) values ($1,$2)", [ids.pub, tag2.id]);
      const del = await q("delete from public.article_tags where article_id = $1 and tag_id = $2", [ids.pub, ids.tag]);
      expect(del.rowCount).toBe(1);
    });
  });

  it("非擁有者不能新增,也刪不掉任何關聯", async () => {
    await asRole(db.client, "authenticated", { sub: OTHER_USER_ID }, async (q) => {
      const insertError = await tryQuery(q, "insert into public.article_tags (article_id, tag_id) values ($1,$2)", [
        ids.draft,
        ids.tag,
      ]);
      const del = await q("delete from public.article_tags");
      expect(insertError).toMatch(/row-level security|duplicate key/);
      expect(del.rowCount).toBe(0);
    });
  });

  it("匿名完全不能寫(連權限都沒有)", async () => {
    await asRole(db.client, "anon", null, async (q) => {
      expect(await tryQuery(q, "delete from public.article_tags")).toMatch(/permission denied for table article_tags/);
      expect(
        await tryQuery(q, "insert into public.article_tags (article_id, tag_id) values ($1,$2)", [ids.pub, ids.tag]),
      ).toMatch(/permission denied for table article_tags/);
    });
  });
});
