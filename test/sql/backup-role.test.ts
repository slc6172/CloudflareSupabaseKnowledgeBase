import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applySql, createTestDatabase, describeSql, migrationFiles, seedBasic, tryQuery, type DbClient, type TestDb } from "./helpers.ts";

// 以 kb_backup 身分執行一段查詢,結束一律回滾(角色在測試裡不需要登入權限:set local role)。
async function asBackup(client: DbClient, run: (q: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>) => Promise<void>) {
  await client.query("begin");
  try {
    await client.query("set local role kb_backup");
    await run((sql, params) => client.query(sql, params) as never);
  } finally {
    await client.query("rollback");
  }
}

// 唯讀備份角色(遷移 0013)。角色是叢集層級物件:建立要容許已存在(同一叢集的其他測試資料庫、重跑)。
describeSql("唯讀備份角色 kb_backup", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDatabase();
    await seedBasic(db.client);
  });
  afterAll(async () => db?.drop());

  it("角色存在,預設不能登入(擁有者之後手動設密碼才登入),但能繞過 RLS(否則 pg_dump 讀不到被 RLS 擋住的列)", async () => {
    const { rows } = await db.client.query("select rolcanlogin, rolbypassrls, rolsuper, rolcreatedb, rolcreaterole from pg_roles where rolname = 'kb_backup'");
    expect(rows).toEqual([{ rolcanlogin: false, rolbypassrls: true, rolsuper: false, rolcreatedb: false, rolcreaterole: false }]);
  });

  it("public 與 private 的每張資料表(從 information_schema 列舉)都讀得到,包含被 RLS 擋住的草稿", async () => {
    const tables = (
      await db.client.query(
        "select table_schema, table_name from information_schema.tables where table_schema in ('public','private') and table_type = 'BASE TABLE' order by 1, 2",
      )
    ).rows as { table_schema: string; table_name: string }[];
    expect(tables.length).toBeGreaterThan(5); // 列舉本身沒壞(不是空清單)
    await asBackup(db.client, async (q) => {
      for (const t of tables) {
        const r = await tryQuery(q, `select count(*) from "${t.table_schema}"."${t.table_name}"`);
        expect(r, `${t.table_schema}.${t.table_name}`).toBeNull();
      }
      // 種子資料有 1 篇草稿 + 1 篇已發布;被 RLS 擋住的草稿也要讀得到
      expect((await q("select count(*)::int as n from public.articles")).rows[0]!.n).toBe(2);
    });
  });
  it("每張表都不能 INSERT / UPDATE / DELETE / TRUNCATE(行為驗證:拿到的是 permission denied)", async () => {
    const cols = (await db.client.query(
      "select c.table_schema, c.table_name, min(c.column_name) as col from information_schema.columns c join information_schema.tables t using (table_schema, table_name) where c.table_schema in ('public','private') and t.table_type = 'BASE TABLE' group by 1, 2 order by 1, 2",
    )).rows as { table_schema: string; table_name: string; col: string }[];
    expect(cols.length).toBeGreaterThan(5);
    await asBackup(db.client, async (q) => {
      for (const t of cols) {
        const name = `"${t.table_schema}"."${t.table_name}"`;
        for (const sql of [`insert into ${name} default values`, `update ${name} set "${t.col}" = "${t.col}"`, `delete from ${name}`, `truncate ${name}`]) {
          expect(await tryQuery(q, sql), `${sql}`).toMatch(/permission denied/);
        }
      }
    });
  });

  it("不能建立任何物件(資料表、函式、schema),也不能建立臨時資料表以外的東西", async () => {
    await asBackup(db.client, async (q) => {
      expect(await tryQuery(q, "create table public.kb_backup_probe (id int)")).toMatch(/permission denied/);
      expect(await tryQuery(q, "create table private.kb_backup_probe (id int)")).toMatch(/permission denied/);
      expect(await tryQuery(q, "create schema kb_backup_probe")).toMatch(/permission denied/);
      expect(await tryQuery(q, "create function public.kb_backup_probe() returns int language sql as 'select 1'")).toMatch(/permission denied/);
    });
  });

  it("對 public 與 private 的任何函式(含寫入類 RPC)都沒有 EXECUTE", async () => {
    const { rows } = await db.client.query(
      "select p.oid::regprocedure::text as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public','private') and has_function_privilege('kb_backup', p.oid, 'EXECUTE') order by 1",
    );
    expect(rows).toEqual([]);
    // 並確認有登記的寫入類 RPC 真的存在(列舉沒有悄悄變成空清單)
    expect((await db.client.query("select count(*)::int as n from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'save_article'")).rows[0]!.n).toBeGreaterThan(0);
    await asBackup(db.client, async (q) => {
      expect(await tryQuery(q, "select public.articles_needing_reindex('x', 1, null)")).toMatch(/permission denied/);
    });
  });

  it("未來新增的資料表自動可讀(alter default privileges),但仍不可寫", async () => {
    await db.client.query("create table public.kb_backup_future (id int)");
    await db.client.query("create table private.kb_backup_future (id int)");
    await db.client.query("insert into public.kb_backup_future values (1)");
    await asBackup(db.client, async (q) => {
      expect((await q("select count(*)::int as n from public.kb_backup_future")).rows[0]!.n).toBe(1);
      expect(await tryQuery(q, "select count(*) from private.kb_backup_future")).toBeNull();
      expect(await tryQuery(q, "insert into public.kb_backup_future values (2)")).toMatch(/permission denied/);
    });
    await db.client.query("drop table public.kb_backup_future, private.kb_backup_future");
  });
  // 重點:測試資料庫的 postgres 是**超級使用者**,所以 `ALTER ROLE … NOSUPERUSER` 在測試裡能過;
  // Supabase 的 postgres 不是超級使用者,同一句會失敗(部署時 0013 就是這樣失敗的)。所以下面不只在超級使用者下測,
  // 也用「非超級使用者、但有 CREATEROLE + BYPASSRLS」的執行者(與 Supabase 的 postgres 相同的權限形狀)跑遷移裡那段 DO 區塊。
  const migrationSql = () => migrationFiles().find((m) => m.version === 13)!.sql;
  const roleDoBlock = () => /\ndo \$\$[\s\S]*?\n\$\$;/.exec(migrationSql())![0];

  it("角色已存在且不是超級使用者(叢集層級,先前的專案 / 重跑留下)→ 遷移修正危險屬性(createdb / createrole / 沒有 bypassrls),且不動擁有者設定的登入", async () => {
    const fresh = await createTestDatabase({ migrate: 12 });
    try {
      await fresh.client.query("do $$ begin if not exists (select 1 from pg_roles where rolname = 'kb_backup') then create role kb_backup; end if; end $$");
      await fresh.client.query("alter role kb_backup nosuperuser createdb createrole nobypassrls login");
      await applySql(fresh.client, migrationSql());
      const { rows } = await fresh.client.query("select rolcanlogin, rolbypassrls, rolsuper, rolcreatedb, rolcreaterole from pg_roles where rolname = 'kb_backup'");
      expect(rows).toEqual([{ rolcanlogin: true, rolbypassrls: true, rolsuper: false, rolcreatedb: false, rolcreaterole: false }]);
    } finally {
      await fresh.client.query("alter role kb_backup nologin").catch(() => {});
      await fresh.drop();
    }
  });

  it("角色已存在而且是超級使用者 → 明確中止(Supabase 的 postgres 無權降權,不嘗試修改),角色維持原狀", async () => {
    const fresh = await createTestDatabase({ migrate: 12 });
    try {
      await fresh.client.query("do $$ begin if not exists (select 1 from pg_roles where rolname = 'kb_backup') then create role kb_backup; end if; end $$");
      await fresh.client.query("alter role kb_backup superuser");
      await expect(applySql(fresh.client, migrationSql())).rejects.toThrow(/already has SUPERUSER/);
      expect((await fresh.client.query("select rolsuper from pg_roles where rolname = 'kb_backup'")).rows[0]!.rolsuper).toBe(true); // 沒被偷偷改
    } finally {
      await fresh.client.query("alter role kb_backup nosuperuser").catch(() => {});
      await fresh.client.query("alter role kb_backup nologin").catch(() => {});
      await fresh.drop();
    }
  });

  describe("以非超級使用者的執行者跑(與 Supabase 的 postgres 相同的權限形狀)", () => {
    const RUNNER = "kb_test_migration_runner"; // 最小權限:createrole + bypassrls
    const RUNNER_FULL = "kb_test_migration_runner_full"; // 與 Supabase 的 postgres 相同形狀:另外有 createdb
    const PROBE = "kb_backup_probe"; // 用另一個角色名,不碰真正的 kb_backup(它在其他測試資料庫裡有授權,無法在這裡刪除重建)
    let fresh: TestDb;
    beforeAll(async () => {
      fresh = await createTestDatabase({ migrate: 12 });
      await fresh.client.query(`drop role if exists ${PROBE}`);
      await fresh.client.query(`drop role if exists ${RUNNER}`);
      await fresh.client.query(`drop role if exists ${RUNNER_FULL}`);
      await fresh.client.query(`create role ${RUNNER} login createrole bypassrls`); // 沒有 SUPERUSER
      await fresh.client.query(`create role ${RUNNER_FULL} login createrole createdb bypassrls`);
    });
    afterAll(async () => {
      await fresh?.client.query(`drop role if exists ${PROBE}`).catch(() => {});
      await fresh?.client.query(`drop role if exists ${RUNNER}`).catch(() => {});
      await fresh?.client.query(`drop role if exists ${RUNNER_FULL}`).catch(() => {});
      await fresh?.drop();
    });
    const asRunner = async (sql: string, runner = RUNNER) => {
      await fresh.client.query("begin");
      try {
        await fresh.client.query(`set local role ${runner}`);
        await fresh.client.query(sql);
        await fresh.client.query("commit");
      } catch (error) {
        await fresh.client.query("rollback");
        throw error;
      }
    };
    const block = () => roleDoBlock().replaceAll("kb_backup", PROBE);
    const attrs = async () => (await fresh.client.query(`select rolcanlogin, rolbypassrls, rolsuper, rolcreatedb, rolcreaterole from pg_roles where rolname = '${PROBE}'`)).rows;

    it("執行者確實不是超級使用者(前提檢查:否則這組測試等於沒測)", async () => {
      expect((await fresh.client.query(`select rolsuper from pg_roles where rolname = '${RUNNER}'`)).rows[0]!.rolsuper).toBe(false);
      await expect(asRunner("alter role postgres nosuperuser")).rejects.toThrow(/permission denied|must be superuser|Only roles with the SUPERUSER/i); // 舊版 0013 的那種語句在這個身分下確實會失敗
    });

    it("角色不存在 → 由非超級使用者建立成功(nologin、bypassrls、非超級使用者)", async () => {
      await asRunner(block());
      expect(await attrs()).toEqual([{ rolcanlogin: false, rolbypassrls: true, rolsuper: false, rolcreatedb: false, rolcreaterole: false }]);
    });

    it("角色已存在、由同一個(Supabase 形狀的)執行者建立 → 重跑成功:不報錯、屬性仍正確、不動登入", async () => {
      await fresh.client.query(`drop role if exists ${PROBE}`);
      await asRunner(block(), RUNNER_FULL);
      await fresh.client.query(`alter role ${PROBE} login`);
      await asRunner(block(), RUNNER_FULL);
      expect(await attrs()).toEqual([{ rolcanlogin: true, rolbypassrls: true, rolsuper: false, rolcreatedb: false, rolcreaterole: false }]);
    });

    it("屬性不對(有人給了 createdb / createrole、拿掉 bypassrls)且角色是同一個執行者建立的(有 ADMIN)→ 修正,不動登入", async () => {
      await fresh.client.query(`drop role if exists ${PROBE}`);
      await asRunner(block(), RUNNER_FULL); // 由 Supabase 形狀的執行者建立 → 它對這個角色有 ADMIN
      await fresh.client.query(`alter role ${PROBE} createdb createrole nobypassrls login`);
      await asRunner(block(), RUNNER_FULL);
      expect(await attrs()).toEqual([{ rolcanlogin: true, rolbypassrls: true, rolsuper: false, rolcreatedb: false, rolcreaterole: false }]);
    });

    it("舊版寫法(對既有 / 新角色一律 ALTER ROLE … NOSUPERUSER)在這個執行者下會失敗——證明這組測試抓得到當初的缺陷", async () => {
      await expect(asRunner(`alter role ${PROBE} nosuperuser nocreatedb nocreaterole bypassrls`)).rejects.toThrow();
    });

    // 已知限制(刻意不處理):角色已存在、屬性不對、而且執行者的屬性比它少(例如沒有 CREATEDB)時,PostgreSQL 16 會拒絕 ALTER。
    // 「屬性對就完全不 ALTER」比現在更穩,但 0013 已經發版(擁有者已部署),CI 的「已發布遷移不可修改」檢查會擋——
    // 要改進只能新增下一份遷移。Supabase 的 postgres 有 CREATEDB,而角色是它自己建立的,所以實際上不會遇到。
  });
});
