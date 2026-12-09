import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { applySql, createTestDatabase, describeSql, type TestDb } from "./helpers.ts";

const PROBE = resolve(import.meta.dirname, "../../supabase/probe/editor-transaction-probe.sql");

describeSql("SQL Editor 交易行為探針(供擁有者在真實 Supabase 實測)", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDatabase({ migrate: false });
  });
  afterAll(async () => db?.drop());

  it("探針整份當成單一查詢貼上時:最後一行故意出錯 → 整份回滾,不留下任何資料表(這是 PostgreSQL 的標準行為)", async () => {
    await expect(applySql(db.client, readFileSync(PROBE, "utf8"))).rejects.toThrow(/division by zero/);

    const { rows } = await db.client.query("select to_regclass('public._probe_tx') as t");
    expect(rows[0]).toEqual({ t: null });
  });

  it("探針本身說明判讀方式(null = 原子性成立;非 null = 回報並改用 CLI / psql),且不碰遷移帳本", () => {
    const text = readFileSync(PROBE, "utf8");

    expect(text).toMatch(/to_regclass\('public\._probe_tx'\)/);
    expect(text).toMatch(/null/);
    expect(text).not.toMatch(/schema_migrations|record_migration/);
  });
});
