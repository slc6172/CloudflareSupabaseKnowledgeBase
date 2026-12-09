import type { DbClient } from "./helpers.ts";
import { readActualAccess } from "./access-registry-actual.ts";

// 把「遷移套用後的最終 schema」輸出成穩定、可閱讀的純文字(docs/schema-snapshot.txt)。
// 不用 pg_dump:它的輸出會隨 PostgreSQL 小版本變動(例如隨機的 \restrict 行),比對會不穩定。
// 這裡直接讀系統目錄、固定排序,所以同一組遷移在任何 PostgreSQL 16 上都得到同一份文字。
export async function snapshotSchema(client: DbClient): Promise<string> {
  const out: string[] = ["# 最終 schema 快照(由遷移套用後的資料庫產生;請勿手改,更新方式見 CONTRIBUTING.md)", ""];
  const q = async (sql: string) => (await client.query(sql)).rows;

  out.push("## 擴充功能");
  for (const r of await q(`select e.extname, n.nspname as schema from pg_extension e join pg_namespace n on n.oid = e.extnamespace
                           where e.extname <> 'plpgsql' order by 1`)) out.push(`- ${r.extname}(schema ${r.schema})`);

  const tables = await q(`
    select n.nspname || '.' || c.relname as name, c.oid, c.relrowsecurity as rls
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname in ('public', 'private') and c.relkind in ('r', 'p') order by 1`);
  for (const t of tables) {
    out.push("", `## 資料表 ${t.name}(RLS ${t.rls ? "開啟" : "關閉"})`);
    for (const c of await q(`
      select a.attname, format_type(a.atttypid, a.atttypmod) as type, a.attnotnull as notnull, pg_get_expr(d.adbin, d.adrelid) as def
      from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
      where a.attrelid = ${t.oid} and a.attnum > 0 and not a.attisdropped order by a.attnum`)) {
      out.push(`- 欄位 ${c.attname} ${c.type}${c.notnull ? " not null" : ""}${c.def ? ` default ${c.def}` : ""}`);
    }
    for (const c of await q(`select conname, pg_get_constraintdef(oid) as def from pg_constraint where conrelid = ${t.oid} order by conname`)) {
      out.push(`- 約束 ${c.conname}: ${c.def}`);
    }
    for (const i of await q(`select indexdef from pg_indexes where schemaname || '.' || tablename = '${t.name}' order by indexname`)) {
      out.push(`- 索引 ${i.indexdef}`);
    }
    for (const p of await q(`
      select policyname, cmd, roles::text as roles, qual, with_check from pg_policies
      where schemaname || '.' || tablename = '${t.name}' order by policyname`)) {
      out.push(`- policy ${p.policyname} for ${p.cmd} to ${p.roles}${p.qual ? ` using (${p.qual})` : ""}${p.with_check ? ` with check (${p.with_check})` : ""}`);
    }
    for (const g of await q(`select pg_get_triggerdef(oid) as def from pg_trigger where tgrelid = ${t.oid} and not tgisinternal order by tgname`)) {
      out.push(`- trigger ${g.def}`);
    }
  }

  out.push("", "## 函式");
  for (const f of await q(`
    select n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as sig,
           p.prosecdef as definer, p.provolatile as vol, p.proconfig::text as config, pg_get_functiondef(p.oid) as def
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public', 'private') and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
    order by 1`)) {
    out.push(`### ${f.sig}`, `security ${f.definer ? "definer" : "invoker"}, volatility ${f.vol}, config ${f.config}`, f.def.trim(), "");
  }

  out.push("## 授權(anon / authenticated)");
  const access = await readActualAccess(client);
  for (const [name, a] of Object.entries(access.tables)) {
    out.push(`- 資料表 ${name}: anon [${a.anon.join(", ")}], authenticated [${a.authenticated.join(", ")}]`);
  }
  for (const [name, a] of Object.entries(access.functions)) {
    out.push(`- 函式 ${name}: anon ${a.anon}, authenticated ${a.authenticated}`);
  }

  out.push("", "## 角色設定");
  for (const r of await q("select rolname, rolconfig::text as cfg from pg_roles where rolname = 'anon'")) out.push(`- ${r.rolname}: ${r.cfg}`);
  return `${out.join("\n")}\n`;
}
