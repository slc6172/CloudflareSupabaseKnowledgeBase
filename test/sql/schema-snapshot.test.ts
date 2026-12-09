import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildBundle, listMigrations } from "../../scripts/lib/migrations.ts";
import { MIGRATIONS_DIR, applySql, createTestDatabase, describeSql, migrationFiles, type TestDb } from "./helpers.ts";
import { snapshotSchema } from "./schema-snapshot.ts";

const SNAPSHOT_FILE = resolve(import.meta.dirname, "../../docs/schema-snapshot.txt");

describeSql("最終 schema 快照與 apply bundle", () => {
  let perFile: TestDb;
  let reference: string;
  beforeAll(async () => {
    perFile = await createTestDatabase(); // 逐檔套用全部遷移
    reference = await snapshotSchema(perFile.client);
  });
  afterAll(async () => perFile?.drop());

  it("逐檔套用的最終 schema 與已提交的 docs/schema-snapshot.txt 完全一致(改了遷移卻沒更新快照 → 失敗)", () => {
    if (process.env.UPDATE_SCHEMA_SNAPSHOT === "1") writeFileSync(SNAPSHOT_FILE, reference);

    expect(reference).toBe(readFileSync(SNAPSHOT_FILE, "utf8"));
  });

  it("apply bundle(整份一次貼上)套用的結果 = 逐檔套用:schema 快照與帳本完全相同", async () => {
    const db = await createTestDatabase({ migrate: false });
    try {
      await applySql(db.client, buildBundle(listMigrations(MIGRATIONS_DIR), 0));

      expect(await snapshotSchema(db.client)).toBe(reference);
      const ledger = (c: TestDb) => c.client.query("select version, name from private.schema_migrations order by version");
      expect((await ledger(db)).rows).toEqual((await ledger(perFile)).rows);
    } finally {
      await db.drop();
    }
  });

  it("增量 bundle:先套用前兩份,再貼「第 2 份之後」的 bundle,結果同樣等於逐檔套用", async () => {
    const db = await createTestDatabase({ migrate: 2 });
    try {
      await applySql(db.client, buildBundle(listMigrations(MIGRATIONS_DIR), 2));

      expect(await snapshotSchema(db.client)).toBe(reference);
    } finally {
      await db.drop();
    }
  });

  it("快照有內容(避免空快照讓比對失去意義):涵蓋資料表、政策、函式、授權、角色設定", () => {
    for (const marker of ["public.articles", "policy articles_owner_all", "private.is_owner()", "anon", "statement_timeout"]) {
      expect(reference).toContain(marker);
    }
    expect(migrationFiles().length).toBeGreaterThan(0);
  });
});
