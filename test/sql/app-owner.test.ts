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

describeSql("app_owner 與 private.is_owner()", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDatabase();
    await seedBasic(db.client);
  });
  afterAll(async () => db?.drop());

  it("匿名完全讀不到 app_owner(連權限都沒有)", async () => {
    await asRole(db.client, "anon", null, async (q) => {
      expect(await tryQuery(q, "select * from public.app_owner")).toMatch(/permission denied for table app_owner/);
    });
  });

  it("非擁有者讀不到任何列(RLS 把列藏起來,擁有者身分不外洩)", async () => {
    await asRole(db.client, "authenticated", { sub: OTHER_USER_ID }, async (q) => {
      expect((await q("select * from public.app_owner")).rows).toEqual([]);
    });
  });

  it("擁有者唯讀:讀得到自己那一列,但不能新增、修改、刪除", async () => {
    await asRole(db.client, "authenticated", { sub: OWNER_ID }, async (q) => {
      expect((await q("select user_id from public.app_owner")).rows).toEqual([{ user_id: OWNER_ID }]);
      for (const sql of [
        `insert into public.app_owner (user_id, singleton) values ('${OTHER_USER_ID}', false)`,
        `update public.app_owner set user_id = '${OTHER_USER_ID}'`,
        "delete from public.app_owner",
      ]) {
        expect(await tryQuery(q, sql)).toMatch(/permission denied for table app_owner/);
      }
    });
  });

  it("整個系統最多只有一位擁有者:第二列被唯一約束擋下", async () => {
    await expect(
      db.client.query("insert into public.app_owner (user_id) values ($1)", [OTHER_USER_ID]),
    ).rejects.toThrow(/duplicate key value|app_owner_singleton_key/);
  });

  it("is_owner() 的語意:擁有者為真;其他登入者與沒有 sub 的匿名為假", async () => {
    const check = async (claims: Record<string, unknown>) => {
      await db.client.query("begin");
      try {
        await db.client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
        return (await db.client.query("select private.is_owner() as v")).rows[0];
      } finally {
        await db.client.query("rollback");
      }
    };
    expect(await check({ role: "authenticated", sub: OWNER_ID })).toEqual({ v: true });
    expect(await check({ role: "authenticated", sub: OTHER_USER_ID })).toEqual({ v: false });
    expect(await check({ role: "anon" })).toEqual({ v: false });
  });

  it("前端角色不能直接呼叫 private 函式或讀 private 的資料表(只能經 RLS 政策間接使用)", async () => {
    for (const role of ["anon", "authenticated"] as const) {
      const { rows } = await db.client.query("select has_schema_privilege($1, 'private', 'usage') as usage", [role]);
      expect(rows[0]).toEqual({ usage: false });
      await asRole(db.client, role, role === "authenticated" ? { sub: OWNER_ID } : null, async (q) => {
        expect(await tryQuery(q, "select private.is_owner()")).toMatch(/permission denied for schema private/);
      });
    }
  });
});
