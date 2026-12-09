import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// 以真實的 node 程序執行 scripts/migrations-cli.ts 的 bundle。
// 重點:全新 clone 通常帶有上游的 v* 標籤,預設的 bundle 只輸出「自上一個標籤以來」的遷移,
// 第一次建置資料庫會拿到空的(或缺前面遷移的)檔案;--all 不看標籤,一律輸出全部。
const root = resolve(import.meta.dirname, "../..");
const CLI = resolve(root, "scripts/migrations-cli.ts");
const REAL_DIR = resolve(root, "supabase/migrations");

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// bundle 會先對每份遷移做格式檢查(lint),所以測試用真實的遷移檔(取前三份),不手寫假的。
const REAL_FILES = readdirSync(REAL_DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort().slice(0, 3);
const [F1, F2, F3] = REAL_FILES as [string, string, string];

/** 前兩份遷移已被標籤 v0.0.1 包含,第三份在標籤之後。 */
function taggedRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "kb-migcli-"));
  dirs.push(dir);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  mkdirSync(join(dir, "supabase/migrations"), { recursive: true });
  copyFileSync(join(REAL_DIR, F1), join(dir, "supabase/migrations", F1));
  copyFileSync(join(REAL_DIR, F2), join(dir, "supabase/migrations", F2));
  git("add", "-A");
  git("commit", "-q", "-m", "release");
  git("tag", "v0.0.1");
  copyFileSync(join(REAL_DIR, F3), join(dir, "supabase/migrations", F3));
  git("add", "-A");
  git("commit", "-q", "-m", "add 3");
  return dir;
}

const run = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8" });

describe("migrations-cli bundle(真實程序)", () => {
  it("預設:只輸出自上一個標籤以來的遷移(日常發版用)", () => {
    const dir = taggedRepo();
    const r = run(dir, "bundle", "out.sql");

    expect(r.status).toBe(0);
    const out = readFileSync(join(dir, "out.sql"), "utf8");
    expect(out).toContain(F3);
    expect(out).not.toContain(F1);
    expect(out).not.toContain(F2);
  });

  it("--all:不看標籤,輸出全部遷移,檔頭寫明資料庫版本應為 0(第一次建置用)", () => {
    const dir = taggedRepo();
    const r = run(dir, "bundle", "out.sql", "--all");

    expect(r.status).toBe(0);
    const out = readFileSync(join(dir, "out.sql"), "utf8");
    for (const f of [F1, F2, F3]) expect(out, f).toContain(`-- ===== ${f} =====`);
    expect(out).toContain("遷移 1..3");
    expect(out).toContain("目前資料庫版本應為 0");
    expect(r.stderr).toContain("全部遷移");
  });

  it("--all 即使標籤已包含全部遷移(HEAD 之後沒有新遷移)也不會輸出空的 bundle", () => {
    const dir = taggedRepo();
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "tag", "v0.0.2"], { cwd: dir });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "later"], { cwd: dir });

    // 預設:最新標籤已含 0001–0003 → 空的 bundle(這正是全新 clone 會踩到的陷阱)
    expect(run(dir, "bundle", "default.sql").status).toBe(0);
    expect(readFileSync(join(dir, "default.sql"), "utf8")).toMatch(/沒有需要套用的遷移/);
    // --all:仍是全部
    expect(run(dir, "bundle", "all.sql", "--all").status).toBe(0);
    const all = readFileSync(join(dir, "all.sql"), "utf8");
    expect(all).not.toMatch(/沒有需要套用的遷移/);
    expect(all).toContain(F1);
  });

  it("不認得的參數 → 非 0 結束,而且不寫檔案", () => {
    const dir = taggedRepo();
    const r = run(dir, "bundle", "out.sql", "--everything");

    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("--everything");
    expect(readdirSync(dir)).not.toContain("out.sql");
  });

  it("真實的 supabase/migrations:--all 涵蓋每一份遷移檔,而且版本範圍從 1 開始", () => {
    const dir = mkdtempSync(join(tmpdir(), "kb-migcli-real-"));
    dirs.push(dir);
    const r = spawnSync(process.execPath, [CLI, "bundle", join(dir, "full.sql"), "--all"], { cwd: root, encoding: "utf8" });

    expect(r.status).toBe(0);
    const out = readFileSync(join(dir, "full.sql"), "utf8");
    const files = readdirSync(REAL_DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect(out, f).toContain(`-- ===== ${f} =====`);
    expect(out).toMatch(new RegExp(`遷移 1\\.\\.${files.length}\\b`));
  });
});
