// SQL 整合測試的共用輔助。對「真實 PostgreSQL 16 + pgvector」執行專案的遷移檔。
//
// 啟用:設定 TEST_DATABASE_URL 指向可建立資料庫 / 角色 / 擴充功能的 PostgreSQL(CI 用 pgvector/pgvector:pg16 服務容器)。
// 未設定時整批測試標為 skipped,但在 CI(CI=true)裡未設定會直接失敗——不允許 CI 靜默跳過。
//
// 隔離:每個測試檔建立專屬臨時資料庫,結束後刪除。
// 模擬 Supabase 出廠狀態:anon / authenticated / service_role / authenticator 角色、預先存在的 extensions schema、
// public 的預設授權、auth schema(auth.uid() 讀 request.jwt.claims,與 Supabase 相同的語意)與最小的 auth.users。
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import pg from "pg";

const { Client } = pg;
export type DbClient = InstanceType<typeof Client>;

export const MIGRATIONS_DIR = resolve(import.meta.dirname, "../../supabase/migrations");
export const SQL_ENABLED = Boolean(process.env.TEST_DATABASE_URL);

export const describeSql: typeof describe =
  SQL_ENABLED || !process.env.CI
    ? ((SQL_ENABLED ? describe : describe.skip) as typeof describe)
    : (((name: string) =>
        describe(name, () => {
          it("CI 必須設定 TEST_DATABASE_URL(不允許靜默跳過 SQL 測試)", () => {
            expect(process.env.TEST_DATABASE_URL).toBeTruthy();
          });
        })) as unknown as typeof describe);

const urlFor = (dbName: string) => {
  const u = new URL(process.env.TEST_DATABASE_URL!);
  u.pathname = `/${dbName}`;
  return u.toString();
};

export function migrationFiles(): Array<{ version: number; file: string; sql: string }> {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((file) => ({
      version: Number(file.slice(0, 4)),
      file,
      sql: readFileSync(resolve(MIGRATIONS_DIR, file), "utf8"),
    }));
}

/** 模擬 Supabase 專案的出廠狀態(不含專案遷移)。 */
const SUPABASE_FACTORY_STATE = `
  create schema if not exists extensions;
  create schema auth;
  create table auth.users (id uuid primary key default gen_random_uuid(), email text);
  create function auth.uid() returns uuid language sql stable as $$
    select nullif(coalesce(
      current_setting('request.jwt.claim.sub', true),
      (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
    ), '')::uuid
  $$;
  create function auth.role() returns text language sql stable as $$
    select coalesce(
      current_setting('request.jwt.claim.role', true),
      (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role')
    )
  $$;
  -- 最小的 Storage stub(欄位與 Supabase 一致):只為了驗證我們自己的 bucket 設定與 storage.objects policy 的邏輯;
  -- 真實 Storage 的行為(簽名上傳、Range、CORS…)測試環境驗證不了,請部署後自行確認。
  create schema storage;
  create table storage.buckets (
    id text primary key, name text not null unique, public boolean default false,
    file_size_limit bigint, allowed_mime_types text[], created_at timestamptz default now()
  );
  create table storage.objects (
    id uuid primary key default gen_random_uuid(), bucket_id text references storage.buckets (id),
    name text, owner uuid, metadata jsonb, created_at timestamptz default now(),
    unique (bucket_id, name)
  );
  alter table storage.objects enable row level security;
  grant usage on schema storage to anon, authenticated, service_role;
  grant all on storage.buckets, storage.objects to anon, authenticated, service_role;
  grant usage on schema public, extensions, auth to anon, authenticated, service_role;
  grant execute on all functions in schema auth to anon, authenticated, service_role;
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
`;

export interface TestDb {
  client: DbClient;
  drop: () => Promise<void>;
}

export async function createTestDatabase(options: { migrate?: boolean | number } = {}): Promise<TestDb> {
  const base = process.env.TEST_DATABASE_URL!;
  const dbName = `kbtest_${process.pid}_${Math.random().toString(36).slice(2, 10)}`;
  const admin = new Client({ connectionString: base });
  await admin.connect();
  await admin.query(`
    do $$ begin
      begin create role anon nologin; exception when duplicate_object then null; end;
      begin create role authenticated nologin; exception when duplicate_object then null; end;
      begin create role service_role nologin bypassrls; exception when duplicate_object then null; end;
      begin create role authenticator noinherit login; exception when duplicate_object then null; end;
    end $$;`);
  await admin.query(`create database "${dbName}"`);
  await admin.end();

  const client = new Client({ connectionString: urlFor(dbName) });
  const drop = async () => {
    await client.end().catch(() => {});
    const a = new Client({ connectionString: base });
    await a.connect();
    await a.query(`drop database if exists "${dbName}" with (force)`);
    await a.end();
  };
  try {
    await client.connect();
    await client.query(SUPABASE_FACTORY_STATE);
    if (options.migrate !== false) {
      const upTo = typeof options.migrate === "number" ? options.migrate : Infinity;
      for (const m of migrationFiles().filter((m) => m.version <= upTo)) await client.query(m.sql);
    }
  } catch (error) {
    await drop().catch(() => {});
    throw error;
  }
  return { client, drop };
}

/** 以指定角色與 JWT claims 執行一段查詢(模擬 PostgREST 的 set local role + request.jwt.claims),結束後一律回滾。 */
export async function asRole<T = Record<string, unknown>>(
  client: DbClient,
  role: "anon" | "authenticated",
  claims: { sub?: string } | null,
  run: (q: (sql: string, params?: unknown[]) => Promise<pg.QueryResult<T & pg.QueryResultRow>>) => Promise<void>,
): Promise<void> {
  await client.query("begin");
  try {
    await client.query("select set_config('request.jwt.claims', $1, true)", [
      JSON.stringify({ role, ...(claims ?? {}) }),
    ]);
    await client.query(`set local role ${role}`);
    await run((sql, params) => client.query(sql, params) as never);
  } finally {
    await client.query("rollback");
  }
}

/** 嘗試執行會失敗的語句而不弄壞連線(用 savepoint)。回傳錯誤訊息,沒有錯誤則回 null。 */
export async function tryQuery(
  q: (sql: string, params?: unknown[]) => Promise<unknown>,
  sql: string,
  params?: unknown[],
): Promise<string | null> {
  await q("savepoint try_q");
  try {
    await q(sql, params);
    await q("release savepoint try_q");
    return null;
  } catch (error) {
    await q("rollback to savepoint try_q");
    return error instanceof Error ? error.message : String(error);
  }
}

export const OWNER_ID = "11111111-1111-4111-8111-111111111111";
export const OTHER_USER_ID = "22222222-2222-4222-8222-222222222222";

/** 建立固定資料:擁有者與另一個一般使用者、已發布與草稿文章。回傳各列 id。 */
export async function seedBasic(client: DbClient): Promise<Record<string, string>> {
  await client.query("insert into auth.users (id, email) values ($1,'owner@example.com'), ($2,'other@example.com')", [
    OWNER_ID,
    OTHER_USER_ID,
  ]);
  await client.query("insert into public.app_owner (user_id) values ($1)", [OWNER_ID]);
  const one = async (sql: string, params: unknown[] = []) => (await client.query(sql, params)).rows[0].id as string;
  const ids: Record<string, string> = {};
  ids.cat = await one("insert into public.categories (name) values ('Programming') returning id");
  ids.tag = await one("insert into public.tags (name) values ('react') returning id");
  ids.pub = await one(
    "insert into public.articles (title, content_md, status, category_id) values ('Published','body','published',$1) returning id",
    [ids.cat],
  );
  ids.draft = await one(
    "insert into public.articles (title, content_md, status, category_id) values ('Draft','secret draft','draft',$1) returning id",
    [ids.cat],
  );
  await client.query("insert into public.article_tags (article_id, tag_id) values ($1,$3), ($2,$3)", [
    ids.pub,
    ids.draft,
    ids.tag,
  ]);
  return ids;
}

/** 貼上一份遷移(整段字串、單一查詢,與在 SQL Editor 貼上相同)。失敗時回滾殘留的交易並重新丟出錯誤。 */
export async function applySql(client: DbClient, sql: string): Promise<void> {
  try {
    await client.query(sql);
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  }
}
