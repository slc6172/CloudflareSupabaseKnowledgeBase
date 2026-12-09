import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OTHER_USER_ID, OWNER_ID, asRole, createTestDatabase, describeSql, seedBasic, type DbClient, type TestDb } from "./helpers.ts";

// 備份 → 加密 → 解密 → 還原到乾淨資料庫 → 煙霧查詢。需要 age 與 PostgreSQL 用戶端工具(pg_dump / pg_restore);
// CI 的 SQL job 會安裝(執行器套件,列入擁有者待辦)。私鑰在執行時以 age-keygen 產生、只存在臨時資料夾,不進倉庫。
const root = resolve(import.meta.dirname, "../..");
const MARK = "備份標記-明文不得出現在密文裡"; // 放進文章內文;密文裡若找得到就代表沒有加密

const tool = (cmd: string, args: string[], opts: { env?: Record<string, string>; input?: string } = {}) =>
  spawnSync(cmd, args, { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH ?? "", ...opts.env }, input: opts.input, timeout: 120_000 });

const urlFor = (dbName: string, user?: string, password?: string) => {
  const u = new URL(process.env.TEST_DATABASE_URL!);
  u.pathname = `/${dbName}`;
  if (user) u.username = user;
  if (password) u.password = password;
  return u.toString();
};
const dbNameOf = (db: TestDb) => (db.client as unknown as { database: string }).database;

const DIM = 1024;
const axis = (i: number) => `[${Array.from({ length: DIM }, (_, k) => (k === i ? 1 : 0)).join(",")}]`;

/** 為每張資料表填合成資料。表單從 information_schema 取得,沒有資料的表由 assertEveryTableSeeded 擋下(新增資料表不補種子 = 測試失敗)。 */
async function seedEveryTable(client: DbClient) {
  const ids = await seedBasic(client); // app_owner、categories、tags、articles、article_tags(+ schema_migrations 由遷移填)
  await client.query("update public.articles set content_md = $2 where id = $1", [ids.pub, `內文 ${MARK}`]);
  await client.query("insert into public.article_chunks (article_id, chunk_index, content, embedding, embedding_model) values ($1, 0, '段落零', $2::extensions.vector, 'test-model'), ($1, 1, '段落一', $3::extensions.vector, 'test-model')", [ids.pub, axis(0), axis(1)]);
  const folder = (await client.query("insert into public.attachment_folders (article_id, name) values ($1, '資料夾甲') returning id", [ids.pub])).rows[0].id as string;
  await client.query("insert into public.attachments (article_id, type, file_name, url) values ($1, 'url', '連結', 'https://example.com/a')", [ids.pub]);
  await client.query("insert into public.attachments (article_id, type, file_name, storage_path, file_size, folder_id) values ($1, 'pdf', '檔案.pdf', $2, 1234, $3)", [ids.pub, `${ids.pub}/11111111-aaaa-4aaa-8aaa-111111111111.pdf`, folder]);
  return ids;
}

// 「附理由的豁免清單」:沒有合成資料也可以的表。目前沒有——有新資料表就要補種子,不是加豁免。
const SEED_EXEMPT: Record<string, string> = {};

const listTables = async (client: DbClient) =>
  (await client.query("select table_schema || '.' || table_name as t from information_schema.tables where table_schema in ('public','private') and table_type = 'BASE TABLE' order by 1")).rows.map((r) => r.t as string);
const countsOf = async (client: DbClient, tables: string[]) => {
  const out: Record<string, number> = {};
  for (const t of tables) out[t] = (await client.query(`select count(*)::int as n from ${t.replace(/(\w+)\.(\w+)/, '"$1"."$2"')}`)).rows[0]!.n as number;
  return out;
};

describeSql("備份 → 加密 → 解密 → 還原", () => {
  let source: TestDb;
  let target: TestDb;
  let dir: string;
  let keyFile: string;
  let backupFile: string;
  let tables: string[];

  beforeAll(async () => {
    for (const t of ["age", "age-keygen", "pg_dump", "pg_restore"]) {
      expect(tool(t, ["--version"]).status, `需要 ${t}(CI 的 SQL job 要安裝 age 與 postgresql-client)`).toBe(0);
    }
    dir = mkdtempSync(join(tmpdir(), "kb-restore-"));
    keyFile = join(dir, "test-identity.txt"); // 測試私鑰:執行時產生,只在臨時資料夾
    backupFile = join(dir, "backup.age");
    expect(tool("age-keygen", ["-o", keyFile]).status).toBe(0);
    const recipient = tool("age-keygen", ["-y", keyFile]).stdout.trim();

    source = await createTestDatabase();
    await seedEveryTable(source.client);
    tables = await listTables(source.client);
    // 模擬擁有者的一次性步驟:替 kb_backup 設密碼並允許登入(密碼執行時拼接)
    const pw = ["bk", Math.random().toString(36).slice(2), "Z9"].join("");
    await source.client.query(`alter role kb_backup login password '${pw}'`);
    const run = tool("bash", ["scripts/backup/make-backup.sh", backupFile], {
      env: { BACKUP_DB_URL: urlFor(dbNameOf(source), "kb_backup", pw), BACKUP_AGE_RECIPIENT: recipient },
    });
    expect(run.status, run.stderr).toBe(0);

    target = await createTestDatabase({ migrate: false }); // 只有 Supabase 出廠狀態 = 乾淨資料庫
    await target.client.query("create extension if not exists vector with schema extensions");
    // 還原前一步(手冊必寫):清掉 public 的「預設權限」。Supabase 會把新建的表 / 函式 / 序列自動授權給 anon、authenticated、service_role;
    // pg_dump 輸出的 ACL 是相對於內建預設值,沒有「REVOKE … FROM anon」,所以不清掉的話,還原出來的函式 anon 多了 EXECUTE(來源沒有)。
    await target.client.query("alter default privileges in schema public revoke all on tables from anon, authenticated, service_role");
    await target.client.query("alter default privileges in schema public revoke all on functions from anon, authenticated, service_role");
    await target.client.query("alter default privileges in schema public revoke all on sequences from anon, authenticated, service_role");
    // 還原步驟(與 docs/runbook-backup-restore.md 相同):解密 → 列出內容 → 去掉 `CREATE SCHEMA public`(乾淨的 Supabase 專案已有 public)與 `app_owner` 的資料(它的 user_id 指向 auth.users;新專案的擁有者帳號 UUID 不同,還原後由啟動步驟重新寫入)→ 依清單還原。
    const dump = join(dir, "restore.dump");
    const dec = tool("age", ["-d", "-i", keyFile, "-o", dump, backupFile]);
    expect(dec.status, dec.stderr).toBe(0);
    const list = tool("pg_restore", ["-l", dump]);
    expect(list.status, list.stderr).toBe(0);
    const listFile = join(dir, "restore.list");
    writeFileSync(listFile, list.stdout.split("\n").filter((l) => !/ SCHEMA - public /.test(l) && !/ TABLE DATA public app_owner /.test(l)).join("\n"));
    const restore = tool("pg_restore", ["--no-owner", "--exit-on-error", "-L", listFile, "-d", urlFor(dbNameOf(target)), dump]);
    expect(restore.status, restore.stderr).toBe(0);
  });
  afterAll(async () => {
    await source?.client.query("alter role kb_backup nologin password null").catch(() => {});
    await source?.drop();
    await target?.drop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("遷移列舉出的每張資料表都有合成資料(新增資料表沒補種子 = 失敗)", async () => {
    expect(tables.length).toBeGreaterThan(5);
    const counts = await countsOf(source.client, tables);
    for (const t of tables) if (!(t in SEED_EXEMPT)) expect(counts[t], `${t} 沒有合成資料`).toBeGreaterThan(0);
  });

  it("還原後逐表筆數與來源相同;唯一的例外是 app_owner(刻意不還原,等擁有者帳號重建後才寫入)", async () => {
    const want = await countsOf(source.client, tables);
    const got = await countsOf(target.client, tables);
    expect(got["public.app_owner"]).toBe(0);
    expect({ ...got, "public.app_owner": want["public.app_owner"] }).toEqual(want);
  });
  // 結構比對:同一段查詢在來源與還原後各跑一次,結果要完全相同(來源是「真相」,不是手寫的期望值)。
  const sameOnBoth = async (label: string, sql: string) => {
    const a = (await source.client.query(sql)).rows;
    const b = (await target.client.query(sql)).rows;
    expect(a.length, `${label}:來源沒有東西可比對(查詢沒有涵蓋到任何列)`).toBeGreaterThan(0);
    expect(b, label).toEqual(a);
  };

  it("每張表的 RLS 啟用狀態與來源相同,且所有表都啟用(app_owner 等都在內)", async () => {
    const sql = "select n.nspname || '.' || c.relname as rel, c.relrowsecurity as rls, c.relforcerowsecurity as forced from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname in ('public','private') and c.relkind in ('r','p') order by 1";
    await sameOnBoth("RLS 狀態", sql);
    const { rows } = await target.client.query(sql);
    // private.schema_migrations 沒有前端角色的權限(以 REVOKE 擋住);public 的每張表都必須啟用 RLS
    const pub = rows.filter((r) => String(r.rel).startsWith("public."));
    expect(pub.length, "沒有檢查到任何 public 表(關係名稱的 schema 前綴不對?)").toBeGreaterThanOrEqual(8);
    for (const r of pub) expect(r.rls, String(r.rel)).toBe(true);
  });

  it("政策、函式定義、觸發器、索引、授權(表 / 函式 / schema)與來源相同", async () => {
    await sameOnBoth("政策", "select schemaname, tablename, policyname, permissive, roles::text, cmd, qual, with_check from pg_policies where schemaname in ('public','private') order by 1,2,3");
    await sameOnBoth("函式", "select p.oid::regprocedure::text as sig, md5(pg_get_functiondef(p.oid)) as def, p.prosecdef, p.proconfig::text, p.proacl::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public','private') order by 1");
    await sameOnBoth("觸發器", "select n.nspname || '.' || c.relname as rel, t.tgname, md5(pg_get_triggerdef(t.oid)) as def from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace where not t.tgisinternal and n.nspname in ('public','private') order by 1,2");
    await sameOnBoth("索引", "select schemaname, tablename, indexname, indexdef from pg_indexes where schemaname in ('public','private') order by 1,2,3");
    await sameOnBoth("表 / 序列授權", "select n.nspname || '.' || c.relname as rel, c.relacl::text as acl from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname in ('public','private') and c.relkind in ('r','p','S','v') order by 1");
    await sameOnBoth("schema 授權", "select nspname, nspacl::text as acl from pg_namespace where nspname in ('public','private') order by 1");
  });

  it("遷移版本相同(還原後的資料庫知道自己套用到第幾號遷移)", async () => {
    const sql = "select version, name from private.schema_migrations order by version";
    await sameOnBoth("遷移帳本", sql);
    const { rows } = await target.client.query("select max(version)::int as v from private.schema_migrations");
    expect(rows[0]!.v).toBeGreaterThanOrEqual(13);
  });

  it("擁有者帳號重建並重新寫入 app_owner 後,RPC 可呼叫,匿名 / 非擁有者 / 擁有者的可見性與來源相同", async () => {
    // 還原步驟的最後一步:新專案的擁有者帳號(auth.users)已在 Dashboard 建立 → 以啟動方式寫入 app_owner
    await target.client.query("insert into auth.users (id, email) values ($1,'owner@example.com'), ($2,'other@example.com')", [OWNER_ID, OTHER_USER_ID]);
    await target.client.query("insert into public.app_owner (user_id) values ($1)", [OWNER_ID]);
    const visible = async (db: TestDb, role: "anon" | "authenticated", sub: string | null) => {
      let titles: string[] = [];
      await asRole(db.client, role, sub ? { sub } : null, async (q) => {
        titles = (await q("select title from public.list_articles()")).rows.map((r) => r.title as string).sort();
      });
      return titles;
    };
    await source.client.query("select 1"); // 來源已有擁有者(seedBasic)
    for (const [role, sub] of [["anon", null], ["authenticated", OTHER_USER_ID], ["authenticated", OWNER_ID]] as const) {
      expect(await visible(target, role, sub), `${role} ${sub ?? ""}`).toEqual(await visible(source, role, sub));
    }
    expect(await visible(target, "anon", null)).toEqual(["Published"]); // 草稿對匿名不可見
    expect(await visible(target, "authenticated", OWNER_ID)).toEqual(["Draft", "Published"]); // 擁有者看得到草稿
  });

  it("向量查詢可用:還原後的 embedding 欄位與向量運算子正常(餘弦距離最近的是同一軸的段落)", async () => {
    const { rows } = await target.client.query("select content, (embedding operator(extensions.<=>) $1::extensions.vector) as d from public.article_chunks order by embedding operator(extensions.<=>) $1::extensions.vector limit 2", [axis(1)]);
    expect(rows.map((r) => r.content)).toEqual(["段落一", "段落零"]);
    expect(Number(rows[0]!.d)).toBe(0);
    expect(Number(rows[1]!.d)).toBe(1);
  });

  it("密文裡找不到明文標記,也不是 PostgreSQL 的 custom 格式(開頭是 age 的標頭,不是 PGDMP)", () => {
    const bytes = readFileSync(backupFile);
    expect(bytes.subarray(0, 21).toString("latin1")).toBe("age-encryption.org/v1");
    expect(bytes.includes(Buffer.from(MARK))).toBe(false);
    expect(bytes.includes(Buffer.from("PGDMP"))).toBe(false);
    expect(statSync(backupFile).size).toBeGreaterThan(1000);
    expect(existsSync(`${backupFile}.partial`)).toBe(false); // 暫存檔已清掉
  });
});
