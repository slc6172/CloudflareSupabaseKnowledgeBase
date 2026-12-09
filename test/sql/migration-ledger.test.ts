import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applySql, createTestDatabase, describeSql, migrationFiles, type TestDb } from "./helpers.ts";

const files = migrationFiles();
const latest = Math.max(...files.map((f) => f.version));
const file = (version: number) => files.find((f) => f.version === version)!;

describeSql("遷移帳本與版本閘門", () => {
  describe("依序套用全部遷移", () => {
    let db: TestDb;
    beforeAll(async () => {
      db = await createTestDatabase({ migrate: false });
      for (const m of files) await applySql(db.client, m.sql);
    });
    afterAll(async () => db?.drop());

    it("schema_version() 回傳最新已套用的遷移編號", async () => {
      const { rows } = await db.client.query("select public.schema_version() as v");
      expect(rows[0]).toEqual({ v: latest });
    });

    it("帳本逐筆記錄每份遷移(編號與名稱)", async () => {
      const { rows } = await db.client.query("select version, name from private.schema_migrations order by version");
      expect(rows.map((r) => r.version)).toEqual(files.map((f) => f.version));
      for (const r of rows) expect(r.name).toBeTruthy();
    });

    it("重貼任何一份已套用的遷移 → 中止並指出「已套用」,資料庫完全不變", async () => {
      const before = (await db.client.query("select count(*)::int as n from private.schema_migrations")).rows[0];
      for (const m of files) {
        await expect(applySql(db.client, m.sql)).rejects.toThrow(/已套用/);
      }
      const after = (await db.client.query("select count(*)::int as n from private.schema_migrations")).rows[0];
      expect(after).toEqual(before);
    });

    it("跳號(下一份不是 目前版本 + 1) → 中止並指出缺少哪一份", async () => {
      await expect(applySql(db.client, `select private.assert_migration_next(${latest + 2})`)).rejects.toThrow(
        new RegExp(`缺少遷移 ${latest + 1}`),
      );
    });
  });

  describe("從空資料庫開始", () => {
    let db: TestDb;
    beforeAll(async () => {
      db = await createTestDatabase({ migrate: false });
    });
    afterAll(async () => db?.drop());

    it("直接貼第 2 份(缺前序) → 中止,而且什麼都沒建立", async () => {
      await expect(applySql(db.client, file(2).sql)).rejects.toThrow(/遷移 2 之前缺少遷移 1/);
      const { rows } = await db.client.query("select to_regclass('public.articles') as t");
      expect(rows[0]).toEqual({ t: null });
    });

    it("遷移中途失敗 → 整份回滾:帳本沒有前進,資料表也沒建立", async () => {
      await applySql(db.client, file(1).sql);
      const broken = file(2).sql.replace(/select private\.record_migration/, "select 1/0;\nselect private.record_migration");
      expect(broken).not.toBe(file(2).sql); // 確認真的有注入失敗點

      await expect(applySql(db.client, broken)).rejects.toThrow(/division by zero/);

      const v = (await db.client.query("select public.schema_version() as v")).rows[0];
      const t = (await db.client.query("select to_regclass('public.articles') as t")).rows[0];
      expect(v).toEqual({ v: 1 });
      expect(t).toEqual({ t: null });
    });
  });
});
