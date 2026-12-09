import { afterAll, beforeAll, expect, it } from "vitest";
import { createTestDatabase, describeSql, type TestDb } from "./helpers.ts";

describeSql("schema 衛生(SchemaHygiene 移植)", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDatabase();
  });
  afterAll(async () => db?.drop());

  it("vector 與 pg_trgm 擴充功能都裝在 extensions schema,不在 public", async () => {
    const { rows } = await db.client.query(`
      select e.extname, n.nspname as schema
      from pg_extension e join pg_namespace n on n.oid = e.extnamespace
      where e.extname in ('vector', 'pg_trgm') order by e.extname`);

    expect(rows).toEqual([
      { extname: "pg_trgm", schema: "extensions" },
      { extname: "vector", schema: "extensions" },
    ]);
  });

  it("public / private 的每個函式都固定 search_path(防 search_path 劫持)", async () => {
    const { rows } = await db.client.query(`
      select n.nspname || '.' || p.proname as fn
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname in ('public', 'private')
        and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e') -- 不含擴充功能自帶的函式
        and not exists (select 1 from unnest(coalesce(p.proconfig, '{}')) c where c like 'search_path=%')
      order by 1`);

    expect(rows).toEqual([]);
  });

  // CWE-427:只「固定」search_path 還不夠——要讓系統目錄最先被解析(內建函式不會被同名物件蓋掉),
  // 並把暫時 schema 明確排到最後(PostgreSQL 官方「撰寫 SECURITY DEFINER 函式」的建議)。
  it("public / private 的每個函式的 search_path:pg_catalog 在最前、pg_temp 在最後", async () => {
    const { rows } = await db.client.query(`
      select n.nspname || '.' || p.proname as fn, c as setting
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      cross join lateral unnest(coalesce(p.proconfig, '{}')) c
      where n.nspname in ('public', 'private')
        and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
        and c like 'search_path=%'
      order by 1`);

    const violations = rows
      .map((r: { fn: string; setting: string }) => ({
        fn: r.fn,
        path: r.setting.slice("search_path=".length).split(",").map((s) => s.trim().replace(/^"|"$/g, "")),
      }))
      .filter(({ path }: { path: string[] }) => path[0] !== "pg_catalog" || path[path.length - 1] !== "pg_temp")
      .map(({ fn, path }: { fn: string; path: string[] }) => `${fn}: ${path.join(", ")}`);

    expect(violations).toEqual([]);
  });

  it("public / private 的每張資料表都啟用 RLS", async () => {
    const { rows } = await db.client.query(`
      select n.nspname || '.' || c.relname as tbl
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname in ('public', 'private') and c.relkind in ('r', 'p') and not c.relrowsecurity
      order by 1`);

    expect(rows).toEqual([]);
  });

  it("沒有任何 public / private 函式對 PUBLIC 開放執行(必須明確授權給特定角色)", async () => {
    const { rows } = await db.client.query(`
      select n.nspname || '.' || p.proname as fn
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname in ('public', 'private')
        and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
        and has_function_privilege('public', p.oid, 'execute')
      order by 1`);

    expect(rows).toEqual([]);
  });
});
