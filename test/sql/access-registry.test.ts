import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FUNCTIONS, TABLES } from "./access-registry.ts";
import { diffAccess, readActualAccess } from "./access-registry-actual.ts";
import { createTestDatabase, describeSql, type TestDb } from "./helpers.ts";

describeSql("授權登記清單", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDatabase();
  });
  afterAll(async () => db?.drop());

  it("實際資料庫的每張資料表與每個函式,授權都與登記清單完全一致(新增卻沒登記 → 這裡失敗)", async () => {
    const actual = await readActualAccess(db.client);

    expect(diffAccess(actual, { tables: TABLES, functions: FUNCTIONS })).toEqual([]);
  });

  describe("檢查器本身(用刻意弄壞的資料庫證明它真的會抓)", () => {
    const registry = { tables: TABLES, functions: FUNCTIONS };
    const problems = async (sql: string) => {
      await db.client.query("begin");
      try {
        await db.client.query(sql);
        return diffAccess(await readActualAccess(db.client), registry);
      } finally {
        await db.client.query("rollback");
      }
    };

    it("新增資料表卻沒登記 → 抓到", async () => {
      expect(await problems("create table public.rogue (id int)")).toEqual(
        expect.arrayContaining([expect.stringContaining("public.rogue")]),
      );
    });

    it("新增函式卻沒登記 → 抓到", async () => {
      expect(
        await problems("create function public.rogue_fn() returns int language sql as 'select 1'"),
      ).toEqual(expect.arrayContaining([expect.stringContaining("public.rogue_fn()")]));
    });

    it("放寬授權(把 app_owner 開給匿名) → 抓到", async () => {
      expect(await problems("grant select on public.app_owner to anon")).toEqual(
        expect.arrayContaining([expect.stringContaining("public.app_owner")]),
      );
    });

    it("關掉某張表的 RLS → 抓到", async () => {
      expect(await problems("alter table public.articles disable row level security")).toEqual(
        expect.arrayContaining([expect.stringContaining("public.articles")]),
      );
    });

    it("登記清單裡有、資料庫卻沒有(殘留項目) → 抓到", async () => {
      const stale = { tables: { ...TABLES, "public.ghost": { rls: true, anon: [], authenticated: [] } }, functions: FUNCTIONS };
      expect(diffAccess(await readActualAccess(db.client), stale)).toEqual(
        expect.arrayContaining([expect.stringContaining("public.ghost")]),
      );
    });
  });
});
