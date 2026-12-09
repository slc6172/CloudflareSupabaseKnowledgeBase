import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildBundle,
  bundleSincePreviousTag,
  findModifiedPublishedMigrations,
  KNOWN_DEPLOYED_REVISIONS,
  lintMigration,
  listMigrations,
  requiredSchemaVersion,
} from "../../scripts/lib/migrations.ts";

const REAL_DIR = resolve(import.meta.dirname, "../../supabase/migrations");
const tmpDirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "kb-mig-"));
  tmpDirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const migrationSql = (n: number, body = "select 1;") =>
  `begin;\nselect private.assert_migration_next(${n});\n${body}\nselect private.record_migration(${n}, 'x');\ncommit;\n`;

describe("listMigrations / lintMigration", () => {
  it("實際的遷移目錄:編號從 1 連續、每份都通過格式檢查", () => {
    const migrations = listMigrations(REAL_DIR);

    expect(migrations.map((m) => m.version)).toEqual(migrations.map((_, i) => i + 1));
    for (const m of migrations) expect(lintMigration(m)).toEqual([]);
  });

  it("檔名不合規、編號重複、跳號 → 丟錯並指出原因", () => {
    const bad = tmp();
    writeFileSync(join(bad, "0001_a.sql"), migrationSql(1));
    writeFileSync(join(bad, "0003_c.sql"), migrationSql(3));
    expect(() => listMigrations(bad)).toThrow(/跳號|缺少.*0002/);

    const dup = tmp();
    writeFileSync(join(dup, "0001_a.sql"), migrationSql(1));
    writeFileSync(join(dup, "0001_b.sql"), migrationSql(1));
    expect(() => listMigrations(dup)).toThrow(/重複/);

    const name = tmp();
    writeFileSync(join(name, "1_bad name.sql"), migrationSql(1));
    expect(() => listMigrations(name)).toThrow(/檔名/);
  });

  it("格式檢查:缺 begin / commit、守門或記錄的編號與檔名不符 → 各自回報", () => {
    const base = { version: 2, name: "x", file: "0002_x.sql" };
    expect(lintMigration({ ...base, sql: migrationSql(2).replace("begin;\n", "") })).toEqual(
      expect.arrayContaining([expect.stringMatching(/begin/)]),
    );
    expect(lintMigration({ ...base, sql: migrationSql(2).replace("commit;\n", "") })).toEqual(
      expect.arrayContaining([expect.stringMatching(/commit/)]),
    );
    expect(lintMigration({ ...base, sql: migrationSql(2).replace("assert_migration_next(2)", "assert_migration_next(5)") })).toEqual(
      expect.arrayContaining([expect.stringMatching(/assert_migration_next\(2\)/)]),
    );
    expect(lintMigration({ ...base, sql: migrationSql(2).replace("record_migration(2,", "record_migration(9,") })).toEqual(
      expect.arrayContaining([expect.stringMatching(/record_migration\(2,/)]),
    );
  });
});

describe("requiredSchemaVersion / buildBundle", () => {
  const all = listMigrations(REAL_DIR);

  it("所需的資料庫版本 = 最新一份遷移的編號", () => {
    expect(requiredSchemaVersion(all)).toBe(all.length);
  });

  it("從 0 開始:依序合併全部遷移,每份前面有來源註解", () => {
    const bundle = buildBundle(all, 0);
    let last = -1;
    for (const m of all) {
      const at = bundle.indexOf(m.sql.trim());
      expect(at).toBeGreaterThan(last);
      expect(bundle).toContain(`-- ===== ${m.file} =====`);
      last = at;
    }
  });

  it("只合併「已套用版本之後」的遷移", () => {
    const bundle = buildBundle(all, 2);

    expect(bundle).toContain(all[2]!.sql.trim());
    expect(bundle).not.toContain(all[0]!.sql.trim());
    expect(bundle).not.toContain(all[1]!.sql.trim());
  });

  it("已經是最新 → 產出只有註解的檔案(貼了也不會做任何事)", () => {
    const bundle = buildBundle(all, all.length);

    expect(bundle).toMatch(/沒有需要套用的遷移/);
    expect(bundle).not.toMatch(/\bbegin;/);
  });
});

// ---------- 以真實 git 暫存 repo 驗證「標籤」相關邏輯 ----------
function gitRepo() {
  const dir = tmp();
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  mkdirSync(join(dir, "supabase/migrations"), { recursive: true });
  const write = (file: string, sql: string) => writeFileSync(join(dir, "supabase/migrations", file), sql);
  const commit = (msg: string) => {
    git("add", "-A");
    git("commit", "-q", "-m", msg);
  };
  return { dir, git, write, commit };
}

describe("已發布(被 v* 標籤包含)的遷移檔不可修改", () => {
  it("沒有任何標籤 → 沒有限制", () => {
    const r = gitRepo();
    r.write("0001_a.sql", migrationSql(1));
    r.commit("one");

    expect(findModifiedPublishedMigrations({ repoDir: r.dir })).toEqual([]);
  });

  it("標籤之後新增遷移檔是允許的;修改或刪除已被標籤包含的檔案則被抓到", () => {
    const r = gitRepo();
    r.write("0001_a.sql", migrationSql(1));
    r.write("0002_b.sql", migrationSql(2));
    r.commit("release 1");
    r.git("tag", "v0.0.1");

    r.write("0003_c.sql", migrationSql(3));
    r.commit("add 3");
    expect(findModifiedPublishedMigrations({ repoDir: r.dir })).toEqual([]);

    r.write("0002_b.sql", migrationSql(2, "select 'tampered';"));
    r.commit("tamper 2");
    expect(findModifiedPublishedMigrations({ repoDir: r.dir })).toEqual([
      expect.stringContaining("0002_b.sql"),
    ]);

    execFileSync("git", ["rm", "-q", "supabase/migrations/0001_a.sql"], { cwd: r.dir });
    r.commit("delete 1");
    expect(findModifiedPublishedMigrations({ repoDir: r.dir }).join("\n")).toMatch(/0001_a\.sql/);
  });

  it("任何一個舊標籤的內容被改動都會被抓到(不只最新標籤)", () => {
    const r = gitRepo();
    r.write("0001_a.sql", migrationSql(1));
    r.commit("a");
    r.git("tag", "v0.0.1");
    r.write("0002_b.sql", migrationSql(2));
    r.commit("b");
    r.git("tag", "v0.0.2");
    r.write("0001_a.sql", migrationSql(1, "select 'changed after v0.0.1';"));
    r.commit("tamper");

    expect(findModifiedPublishedMigrations({ repoDir: r.dir }).join("\n")).toMatch(/0001_a\.sql.*v0\.0\.1|v0\.0\.1.*0001_a\.sql/);
  });
});

// 已知例外:標籤 v0.1.0 裡的 0013 是「在 Supabase 跑不過」的原始版(ALTER ROLE … NOSUPERUSER),
// 擁有者部署的是修正版;檔案內容於是與標籤不同,CI 的 check-immutable 擋下。例外以「內容雜湊」登記,只放行那一個版本。
describe("已知的已部署修訂版(KNOWN_DEPLOYED_REVISIONS)", () => {
  const sha = (text: string) => createHash("sha256").update(text.trim()).digest("hex");
  const setup = () => {
    const r = gitRepo();
    r.write("0001_a.sql", migrationSql(1, "select 'original';"));
    r.write("0002_b.sql", migrationSql(2));
    r.commit("release");
    r.git("tag", "v0.0.1");
    return r;
  };
  const fixed = migrationSql(1, "select 'deployed fix';");

  it("內容與標籤不同、但雜湊就是登記的已部署版本 → 放行", () => {
    const r = setup();
    r.write("0001_a.sql", fixed);
    r.commit("deployed fix");

    expect(findModifiedPublishedMigrations({ repoDir: r.dir, acceptedRevisions: { "0001_a.sql": [sha(fixed)] } })).toEqual([]);
  });

  it("沒有登記 → 照樣被抓到(預設行為不變)", () => {
    const r = setup();
    r.write("0001_a.sql", fixed);
    r.commit("deployed fix");

    expect(findModifiedPublishedMigrations({ repoDir: r.dir, acceptedRevisions: {} })).toEqual([expect.stringContaining("0001_a.sql")]);
  });

  it("登記的是別的版本(再被改一次) → 被抓到:例外只放行那一個雜湊,不是整個檔案", () => {
    const r = setup();
    r.write("0001_a.sql", migrationSql(1, "select 'changed again';"));
    r.commit("tamper after fix");

    expect(findModifiedPublishedMigrations({ repoDir: r.dir, acceptedRevisions: { "0001_a.sql": [sha(fixed)] } })).toEqual([
      expect.stringContaining("0001_a.sql"),
    ]);
  });

  it("登記是依檔名:登記 0001 的雜湊,不能放行 0002 被改成同樣內容", () => {
    const r = setup();
    r.write("0002_b.sql", fixed);
    r.commit("0002 tampered to the same text");

    expect(findModifiedPublishedMigrations({ repoDir: r.dir, acceptedRevisions: { "0001_a.sql": [sha(fixed)] } })).toEqual([
      expect.stringContaining("0002_b.sql"),
    ]);
  });

  it("檔案被刪除 → 就算有登記也被抓到", () => {
    const r = setup();
    execFileSync("git", ["rm", "-q", "supabase/migrations/0001_a.sql"], { cwd: r.dir });
    r.commit("delete");

    expect(findModifiedPublishedMigrations({ repoDir: r.dir, acceptedRevisions: { "0001_a.sql": [sha(fixed)] } }).join("\n")).toMatch(/0001_a\.sql.*刪除/);
  });

  it("比對方式與內容鎖定一致:去掉前後空白後的 sha256(結尾換行不影響)", () => {
    const r = setup();
    r.write("0001_a.sql", `\n${fixed}\n\n`);
    r.commit("extra whitespace");

    expect(findModifiedPublishedMigrations({ repoDir: r.dir, acceptedRevisions: { "0001_a.sql": [sha(fixed)] } })).toEqual([]);
  });

  it("預設登記的就是擁有者部署的 0013(只有這一份),雜湊是 64 位十六進位", () => {
    expect(Object.keys(KNOWN_DEPLOYED_REVISIONS)).toEqual(["0013_backup_role.sql"]);
    for (const hashes of Object.values(KNOWN_DEPLOYED_REVISIONS)) for (const h of hashes) expect(h).toMatch(/^[0-9a-f]{64}$/);
  });

  it("不給 acceptedRevisions 時真的使用預設登記:標籤是舊版 0013、目前是已部署版 → 放行;再改一次 → 被抓到", () => {
    const current = readFileSync(join(REAL_DIR, "0013_backup_role.sql"), "utf8");
    const r = gitRepo();
    r.write("0013_backup_role.sql", `${current}\n-- 原始版(標籤時的內容)\n`);
    r.commit("release with the original 0013");
    r.git("tag", "v0.1.0");
    r.write("0013_backup_role.sql", current);
    r.commit("deployed fix");
    expect(findModifiedPublishedMigrations({ repoDir: r.dir })).toEqual([]);

    r.write("0013_backup_role.sql", `${current}\n-- 又被改了\n`);
    r.commit("tamper");
    expect(findModifiedPublishedMigrations({ repoDir: r.dir })).toEqual([expect.stringContaining("0013_backup_role.sql")]);
  });

  it("不給 acceptedRevisions 時使用預設登記:目前 repo 的 0013 內容就是登記的版本", () => {
    const current = sha(readFileSync(join(REAL_DIR, "0013_backup_role.sql"), "utf8"));
    expect(KNOWN_DEPLOYED_REVISIONS["0013_backup_role.sql"]).toContain(current);
  });
});

describe("bundleSincePreviousTag(「自上一個標籤以來新增」)", () => {
  const setup = () => {
    const r = gitRepo();
    r.write("0001_a.sql", migrationSql(1));
    r.write("0002_b.sql", migrationSql(2));
    r.commit("release 1");
    r.git("tag", "v0.0.1");
    r.write("0003_c.sql", migrationSql(3));
    r.commit("add 3");
    return r;
  };
  const migrationsDir = (r: { dir: string }) => join(r.dir, "supabase/migrations");

  it("沒有任何標籤(第一版) → 全部遷移", () => {
    const r = gitRepo();
    r.write("0001_a.sql", migrationSql(1));
    r.write("0002_b.sql", migrationSql(2));
    r.commit("first");

    const { bundle, appliedThrough } = bundleSincePreviousTag({ repoDir: r.dir, migrationsDir: migrationsDir(r) });

    expect(appliedThrough).toBe(0);
    expect(bundle).toContain("0001_a.sql");
    expect(bundle).toContain("0002_b.sql");
  });

  it("HEAD 還沒打標籤(在 main 上預覽) → 相對於最新標籤", () => {
    const r = setup();

    const { bundle, appliedThrough } = bundleSincePreviousTag({ repoDir: r.dir, migrationsDir: migrationsDir(r) });

    expect(appliedThrough).toBe(2);
    expect(bundle).toContain("0003_c.sql");
    expect(bundle).not.toContain("0002_b.sql");
  });

  it("HEAD 本身就有標籤(發版當下) → 相對於「上一個」標籤,不是自己", () => {
    const r = setup();
    r.git("tag", "v0.0.2");

    const { bundle, appliedThrough } = bundleSincePreviousTag({ repoDir: r.dir, migrationsDir: migrationsDir(r) });

    expect(appliedThrough).toBe(2);
    expect(bundle).toContain("0003_c.sql");
  });
});
