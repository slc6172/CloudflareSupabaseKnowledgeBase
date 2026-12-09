// 遷移檔工具:驗證、合併成 apply bundle、判斷「已發布的遷移檔是否被改動」。
// 由 Node 直接以型別剝除執行,所以只用 import type、不用 enum、相對匯入帶 .ts。
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";

export interface Migration {
  version: number;
  name: string;
  file: string;
  sql: string;
}

const NAME_RE = /^(\d{4})_([a-z0-9_]+)\.sql$/;
const DEFAULT_DIR = "supabase/migrations";

/** 讀取並驗證遷移目錄:檔名 NNNN_name.sql、編號不重複、從 1 連續。 */
export function listMigrations(dir: string): Migration[] {
  const migrations: Migration[] = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    const m = NAME_RE.exec(file);
    if (!m) throw new Error(`遷移檔名不合規:${file}(必須是 4 位數編號 + 底線 + 小寫英數底線,例如 0004_add_chunks.sql)`);
    migrations.push({ version: Number(m[1]), name: m[2]!, file, sql: readFileSync(join(dir, file), "utf8") });
  }
  for (let i = 0; i < migrations.length; i++) {
    const m = migrations[i]!;
    if (i > 0 && m.version === migrations[i - 1]!.version) throw new Error(`遷移編號重複:${m.file} 與 ${migrations[i - 1]!.file}`);
    if (m.version !== i + 1) {
      throw new Error(`遷移編號跳號:預期 ${String(i + 1).padStart(4, "0")},實際是 ${m.file}(缺少 ${String(i + 1).padStart(4, "0")})`);
    }
  }
  return migrations;
}

/** 單份遷移的格式檢查(回傳問題清單,空陣列代表沒問題)。 */
export function lintMigration(m: Migration): string[] {
  const problems: string[] = [];
  const sql = m.sql.trim();
  if (!/^(--[^\n]*\n\s*)*begin;/i.test(sql)) problems.push(`${m.file}:必須以 begin; 開頭(整份自成一個交易)`);
  if (!/commit;$/i.test(sql)) problems.push(`${m.file}:必須以 commit; 結尾`);
  if (m.version === 1) {
    if (!sql.includes("to_regclass('private.schema_migrations')")) {
      problems.push(`${m.file}:第 1 份遷移必須內嵌「帳本已存在即中止」的守門`);
    }
  } else if (!sql.includes(`assert_migration_next(${m.version})`)) {
    problems.push(`${m.file}:必須呼叫 private.assert_migration_next(${m.version}) 守門`);
  }
  if (!sql.includes(`record_migration(${m.version},`)) {
    problems.push(`${m.file}:結尾必須呼叫 private.record_migration(${m.version}, '名稱') 記錄`);
  }
  return problems;
}

export function requiredSchemaVersion(migrations: Migration[]): number {
  return migrations.reduce((max, m) => Math.max(max, m.version), 0);
}

/** 把「已套用版本之後」的遷移依序合併成單一 .sql;每份仍自成交易,貼上整份即可。 */
export function buildBundle(migrations: Migration[], appliedThrough: number): string {
  const pending = migrations.filter((m) => m.version > appliedThrough);
  if (pending.length === 0) {
    return `-- 沒有需要套用的遷移(資料庫已是版本 ${appliedThrough})\n`;
  }
  const first = pending[0]!.version;
  const last = pending[pending.length - 1]!.version;
  const parts = [
    `-- apply bundle:遷移 ${first}..${last}(目前資料庫版本應為 ${appliedThrough})。`,
    "-- 整份貼進 Supabase Dashboard 的 SQL Editor 執行即可;每份遷移自成交易,內建守門,重貼或跳號會中止。",
    "",
  ];
  for (const m of pending) parts.push(`-- ===== ${m.file} =====`, m.sql.trim(), "");
  return parts.join("\n");
}

function git(repoDir: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: repoDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
const lines = (text: string) => text.split("\n").map((l) => l.trim()).filter(Boolean);

/**
 * 已知的「已部署修訂版」例外:檔名 → 允許的內容雜湊(去掉前後空白後的 sha256,與 deployed-migrations.test.ts 相同的算法)。
 * 為什麼有例外:標籤 v0.1.0 裡的 0013 是在 Supabase 上跑不過的原始版(ALTER ROLE … NOSUPERUSER;Supabase 的 postgres 不是超級使用者),
 * 擁有者部署的是修正版,所以檔案內容與標籤不同,「已發布遷移不可修改」會永遠擋下。
 * 這不是放寬規則:只放行「這一個雜湊」,再改一次就會被抓到;要改已部署的行為仍是新增下一份遷移。
 * 新的遷移不要加進這裡(新遷移被標籤包含的版本就是部署的版本)。test/node/deployed-migrations.test.ts 守住這裡與鎖定表一致。
 */
export const KNOWN_DEPLOYED_REVISIONS: Readonly<Record<string, readonly string[]>> = {
  "0013_backup_role.sql": ["02367f086fba70162cbf3691ed38a0ec397f1ad65abf43f5feb6d4d6171379cd"],
};

const sha256Trimmed = (text: string) => createHash("sha256").update(text.trim()).digest("hex");

/** 已被任一 v* 標籤包含的遷移檔,內容不得被修改或刪除(它們可能已經貼進正式資料庫)。例外:KNOWN_DEPLOYED_REVISIONS 登記的雜湊。 */
export function findModifiedPublishedMigrations(options: {
  repoDir: string;
  migrationsDir?: string;
  acceptedRevisions?: Readonly<Record<string, readonly string[]>>;
}): string[] {
  const { repoDir } = options;
  const accepted = options.acceptedRevisions ?? KNOWN_DEPLOYED_REVISIONS;
  const rel = options.migrationsDir ?? DEFAULT_DIR;
  const problems: string[] = [];
  const reported = new Set<string>();
  for (const tag of lines(git(repoDir, "tag", "--list", "v*", "--sort=v:refname"))) {
    for (const file of lines(git(repoDir, "ls-tree", "-r", "--name-only", tag, "--", rel))) {
      if (reported.has(file)) continue;
      const published = git(repoDir, "show", `${tag}:${file}`);
      const path = resolve(repoDir, file);
      if (!existsSync(path)) {
        problems.push(`${file} 自 ${tag} 起被刪除(已發布的遷移檔不可刪除)`);
        reported.add(file);
      } else if (readFileSync(path, "utf8").trim() !== published.trim()) {
        if (accepted[basename(file)]?.includes(sha256Trimmed(readFileSync(path, "utf8")))) continue;
        problems.push(`${file} 自 ${tag} 起內容被修改(已發布的遷移檔不可修改,請新增下一份遷移)`);
        reported.add(file);
      }
    }
  }
  return problems;
}

/** 以「上一個標籤」為基準產生 bundle:HEAD 已有標籤就往前找一個;沒有任何標籤則為全部。 */
export function bundleSincePreviousTag(options: { repoDir: string; migrationsDir: string }): {
  bundle: string;
  appliedThrough: number;
  previousTag: string | null;
} {
  const { repoDir, migrationsDir } = options;
  const atHead = new Set(lines(git(repoDir, "tag", "--points-at", "HEAD")));
  const previousTag =
    lines(git(repoDir, "tag", "--merged", "HEAD", "--list", "v*", "--sort=-v:refname")).find((t) => !atHead.has(t)) ?? null;

  let appliedThrough = 0;
  if (previousTag) {
    const rel = relative(repoDir, migrationsDir);
    for (const file of lines(git(repoDir, "ls-tree", "-r", "--name-only", previousTag, "--", rel))) {
      const m = NAME_RE.exec(basename(file));
      if (m) appliedThrough = Math.max(appliedThrough, Number(m[1]));
    }
  }
  return { bundle: buildBundle(listMigrations(migrationsDir), appliedThrough), appliedThrough, previousTag };
}
