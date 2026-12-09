import type { DbClient } from "./helpers.ts";
import type { FunctionAccess, Privilege, TableAccess } from "./access-registry.ts";

const PRIVS: Privilege[] = ["select", "insert", "update", "delete"];
export interface Registry {
  tables: Record<string, TableAccess>;
  functions: Record<string, FunctionAccess>;
}

/** 從系統目錄讀出實際狀態(不含擴充功能自帶的函式)。 */
export async function readActualAccess(client: DbClient): Promise<Registry> {
  const tables: Record<string, TableAccess> = {};
  const t = await client.query(`
    select n.nspname || '.' || c.relname as name, c.relrowsecurity as rls, c.oid
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname in ('public', 'private') and c.relkind in ('r', 'p') order by 1`);
  for (const row of t.rows) {
    const has = async (role: string) => {
      const out: Privilege[] = [];
      for (const p of PRIVS) {
        const r = await client.query("select has_table_privilege($1, $2::oid, $3) as ok", [role, row.oid, p]);
        if (r.rows[0].ok) out.push(p);
      }
      return out;
    };
    tables[row.name] = { rls: row.rls, anon: await has("anon"), authenticated: await has("authenticated") };
  }

  const functions: Record<string, FunctionAccess> = {};
  const f = await client.query(`
    select n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as name,
           has_function_privilege('anon', p.oid, 'execute') as anon,
           has_function_privilege('authenticated', p.oid, 'execute') as authenticated
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public', 'private')
      and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
    order by 1`);
  for (const row of f.rows) functions[row.name] = { anon: row.anon, authenticated: row.authenticated };
  return { tables, functions };
}

/** 回傳人看得懂的差異清單;空陣列代表完全一致。 */
export function diffAccess(actual: Registry, expected: Registry): string[] {
  const problems: string[] = [];
  const compare = <T>(kind: string, a: Record<string, T>, e: Record<string, T>) => {
    for (const name of Object.keys(a)) {
      if (!(name in e)) problems.push(`${kind} ${name} 存在於資料庫,但沒有登記於授權清單`);
      else if (JSON.stringify(sortKeys(a[name])) !== JSON.stringify(sortKeys(e[name]))) {
        problems.push(`${kind} ${name} 的實際授權 ${JSON.stringify(a[name])} 與登記 ${JSON.stringify(e[name])} 不一致`);
      }
    }
    for (const name of Object.keys(e)) {
      if (!(name in a)) problems.push(`${kind} ${name} 登記於授權清單,但資料庫裡不存在`);
    }
  };
  compare("資料表", actual.tables, expected.tables);
  compare("函式", actual.functions, expected.functions);
  return problems;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return [...value].sort();
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([x], [y]) => x.localeCompare(y)).map(([k, v]) => [k, sortKeys(v)]));
  }
  return value;
}
