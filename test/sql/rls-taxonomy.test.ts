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

describeSql.each([["categories"], ["tags"]])("%s 的 RLS", (table) => {
  let db: TestDb;
  let ids: Record<string, string>;
  beforeAll(async () => {
    db = await createTestDatabase();
    ids = await seedBasic(db.client);
  });
  afterAll(async () => db?.drop());

  const rowId = () => (table === "categories" ? ids.cat : ids.tag);
  const insertSql = `insert into public.${table} (name) values ('New')`;

  it.each([
    ["匿名", "anon", undefined],
    ["非擁有者", "authenticated", OTHER_USER_ID],
    ["擁有者", "authenticated", OWNER_ID],
  ] as const)("%s可以讀取", async (_label, role, sub) => {
    await asRole(db.client, role, sub ? { sub } : null, async (q) => {
      const { rows } = await q(`select id from public.${table}`);
      expect(rows).toHaveLength(1);
    });
  });

  it("擁有者可新增、修改、刪除", async () => {
    await asRole(db.client, "authenticated", { sub: OWNER_ID }, async (q) => {
      await q(insertSql);
      const upd = await q(`update public.${table} set name = 'Renamed' where id = $1`, [rowId()]);
      const del = await q(`delete from public.${table} where id = $1`, [rowId()]);
      expect(upd.rowCount).toBe(1);
      expect(del.rowCount).toBe(1);
    });
  });

  it("非擁有者不能新增,修改與刪除不影響任何列", async () => {
    await asRole(db.client, "authenticated", { sub: OTHER_USER_ID }, async (q) => {
      expect(await tryQuery(q, insertSql)).toMatch(/row-level security/);
      expect((await q(`update public.${table} set name = 'Hacked' where id = $1`, [rowId()])).rowCount).toBe(0);
      expect((await q(`delete from public.${table} where id = $1`, [rowId()])).rowCount).toBe(0);
    });
  });

  it("匿名完全不能寫(連權限都沒有)", async () => {
    await asRole(db.client, "anon", null, async (q) => {
      for (const sql of [insertSql, `update public.${table} set name = 'Hacked'`, `delete from public.${table}`]) {
        expect(await tryQuery(q, sql)).toMatch(new RegExp(`permission denied for table ${table}`));
      }
    });
  });
});
