import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// scripts/backup/make-backup.sh 的輸入驗證。這些檢查都發生在呼叫 pg_dump / age 之前,所以不需要資料庫。
// 「備份 → 加密 → 解密 → 還原」的整條鏈在 test/sql/restore.test.ts(要 PostgreSQL 與 age)。
const root = resolve(import.meta.dirname, "../..");
const SCRIPT = "scripts/backup/make-backup.sh";
// 假連線字串與公鑰一律執行時拼接(不讓掃描誤報,也不放任何真實形狀的密鑰)
const MARK = ["pw", "MARKER", "x9"].join("");
// 形狀合格的 age 公鑰(測試假值,執行時拼接;不是任何人的真實金鑰)
const RECIPIENT = ["age1", "q".repeat(58)].join("");
const FAKE_URL = `postgresql://kb_backup.abcdefghijklmnop:${MARK}@127.0.0.1:1/postgres`;

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "kb-backup-script-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const run = (env: Record<string, string>, args: string[] = [join(dir, "out.age")]) => {
  const r = spawnSync("bash", [SCRIPT, ...args], { cwd: root, env: { PATH: process.env.PATH ?? "", ...env }, encoding: "utf8", timeout: 30_000 });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
};

describe("make-backup.sh 輸入驗證", () => {
  it("缺少 BACKUP_DB_URL → 退出碼 2,訊息點名變數,不產生任何輸出檔", () => {
    const r = run({ BACKUP_AGE_RECIPIENT: "age1xxx" });
    expect(r.status).toBe(2);
    expect(r.out).toMatch(/BACKUP_DB_URL/);
    expect(existsSync(join(dir, "out.age"))).toBe(false);
  });
  it("BACKUP_AGE_RECIPIENT 不是 age 公鑰 → 退出碼 2、在連線資料庫之前就失敗;誤填成私鑰時,訊息絕不回印該值", () => {
    const secretShaped = ["AGE-SECRET", "KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ"].join("-");
    for (const bad of ["not-a-key", "", secretShaped, "age1", "age1UPPERCASE", "age1abc def"]) {
      const r = run({ BACKUP_DB_URL: FAKE_URL, BACKUP_AGE_RECIPIENT: bad });
      expect(r.status, `recipient=${bad.slice(0, 12)}`).toBe(2);
      expect(r.out).toMatch(/BACKUP_AGE_RECIPIENT/);
      if (bad.length > 4) expect(r.out).not.toContain(bad);
      expect(r.out).not.toContain(MARK); // 連線字串的密碼也不得出現
    }
    expect(existsSync(join(dir, "out.age"))).toBe(false);
  });
  it("BACKUP_MAX_MB 不是正整數 → 退出碼 2(空字串視為未設定 = 預設值:workflow 讀到沒設的 repo 變數就是空字串)", () => {
    for (const bad of ["0", "-1", "abc", "1.5", "10MB"]) {
      const r = run({ BACKUP_DB_URL: FAKE_URL, BACKUP_AGE_RECIPIENT: RECIPIENT, BACKUP_MAX_MB: bad });
      expect(r.status, `MAX_MB=${bad}`).toBe(2);
      expect(r.out).toMatch(/BACKUP_MAX_MB/);
    }
  });
});

// 以假的 pg_dump / age(放在 PATH 最前面)測「腳本自己的」行為:呼叫的參數、失敗時的清理、大小保護、檔案權限。
describe("make-backup.sh 以假 pg_dump / age 執行", () => {
  const stub = (name: string, body: string) => {
    const f = join(dir, "bin", name);
    writeFileSync(f, `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(f, 0o755);
  };
  /** pg_dump 假貨:把參數記到 args.txt、輸出 bytes 個位元組(來自環境變數 FAKE_DUMP_BYTES);FAKE_DUMP_FAIL=1 則失敗。age 假貨:原樣複製(不加密,只為測腳本流程)。 */
  const setup = () => {
    mkdirSync(join(dir, "bin"));
    stub("pg_dump", 'printf "%s\\n" "$@" > "$FAKE_ARGS"\nif [ "${FAKE_DUMP_FAIL:-}" = 1 ]; then echo "pg_dump: error: boom" >&2; head -c 5000 /dev/zero; exit 1; fi\nhead -c "${FAKE_DUMP_BYTES:-5000}" /dev/zero');
    stub("age", "cat");
  };
  const go = (extra: Record<string, string> = {}) => {
    const r = spawnSync("bash", [SCRIPT, join(dir, "out.age")], {
      cwd: root,
      env: { PATH: `${join(dir, "bin")}:${process.env.PATH}`, BACKUP_DB_URL: FAKE_URL, BACKUP_AGE_RECIPIENT: RECIPIENT, FAKE_ARGS: join(dir, "args.txt"), ...extra },
      encoding: "utf8",
      timeout: 30_000,
    });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };

  it("只備份 public 與 private(不含 auth / storage),custom 格式、不帶擁有者;成功時輸出檔存在、只有擁有者可讀寫、沒有殘留暫存檔", () => {
    setup();
    const r = go();
    expect(r.status, r.out).toBe(0);
    const args = readFileSync(join(dir, "args.txt"), "utf8").split("\n").filter(Boolean);
    expect(args).toEqual(expect.arrayContaining(["--format=custom", "--no-owner", "--schema=public", "--schema=private"]));
    expect(args.filter((a) => a.startsWith("--schema=")).sort()).toEqual(["--schema=private", "--schema=public"]);
    expect(args.join(" ")).not.toMatch(/auth|storage/);
    expect(statSync(join(dir, "out.age")).size).toBe(5000);
    expect(statSync(join(dir, "out.age")).mode & 0o077).toBe(0);
    expect(existsSync(join(dir, "out.age.partial"))).toBe(false);
    expect(r.out).not.toContain(MARK);
  });

  it("pg_dump 失敗 → 退出碼 3,不留下輸出檔或暫存檔(不會把半份備份當成功的備份),訊息不含連線字串", () => {
    setup();
    const r = go({ FAKE_DUMP_FAIL: "1" });
    expect(r.status).toBe(3);
    expect(existsSync(join(dir, "out.age"))).toBe(false);
    expect(existsSync(join(dir, "out.age.partial"))).toBe(false);
    expect(r.out).not.toContain(MARK);
  });

  it("備份超過 BACKUP_MAX_MB → 退出碼 4、不留下輸出檔(單份不得吃掉 artifact 的 500 MB 額度)", () => {
    setup();
    const r = go({ FAKE_DUMP_BYTES: String(2 * 1024 * 1024 + 1), BACKUP_MAX_MB: "2" });
    expect(r.status).toBe(4);
    expect(r.out).toMatch(/BACKUP_MAX_MB/);
    expect(existsSync(join(dir, "out.age"))).toBe(false);
    expect(existsSync(join(dir, "out.age.partial"))).toBe(false);
    // 剛好等於上限:通過(邊界)
    expect(go({ FAKE_DUMP_BYTES: String(2 * 1024 * 1024), BACKUP_MAX_MB: "2" }).status).toBe(0);
  });

  it("備份小得不合理(空備份)→ 退出碼 4、不留下輸出檔", () => {
    setup();
    for (const bytes of ["0", "100"]) {
      const r = go({ FAKE_DUMP_BYTES: bytes });
      expect(r.status, `bytes=${bytes}`).toBe(4);
      expect(existsSync(join(dir, "out.age"))).toBe(false);
    }
  });

  it("預設上限是 40 MB(8 份 × 40 = 320 MB < GitHub 免費方案 artifact 的 500 MB)", () => {
    setup();
    expect(go({ FAKE_DUMP_BYTES: String(40 * 1024 * 1024 + 1) }).status).toBe(4);
  });
});
