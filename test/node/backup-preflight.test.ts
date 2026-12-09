import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { resolve } from "node:path";

// scripts/backup/preflight.sh:在 psql / pg_dump 之前先檢查兩個設定值。
// 起因:BACKUP_DB_URL 沒設時,psql 收到空字串會去連本機 socket,錯誤訊息是 "No such file or directory"、退出碼 2,
// 完全看不出是 secret 沒設;貼成手冊範本(含 <region>)時則是 "could not translate host name"。這支腳本把這兩種情況講白。
const root = resolve(import.meta.dirname, "../..");
const SCRIPT = "scripts/backup/preflight.sh";
const MARK = ["pw", "MARKER", "x9"].join("");
const RECIPIENT = ["age1", "q".repeat(58)].join("");
const GOOD_URL = `postgresql://kb_backup.abcdefghijklmnop:${MARK}@aws-0-ap-northeast-1.pooler.supabase.com:5432/postgres`;

const run = (env: Record<string, string>) => {
  const r = spawnSync("bash", [SCRIPT], { cwd: root, env: { PATH: process.env.PATH ?? "", ...env }, encoding: "utf8", timeout: 15_000 });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
};

describe("preflight.sh", () => {
  it("兩個值都合格 → 退出碼 0、不印出任何值", () => {
    const r = run({ BACKUP_DB_URL: GOOD_URL, BACKUP_AGE_RECIPIENT: RECIPIENT });
    expect(r.status).toBe(0);
    expect(r.out).not.toContain(MARK);
    expect(r.out).not.toContain(RECIPIENT);
  });
  it("BACKUP_DB_URL 沒設或只有空白 → 2,訊息說明要設在 Secrets(Repository secrets)", () => {
    for (const v of [undefined, "", "   "]) {
      const r = run({ BACKUP_AGE_RECIPIENT: RECIPIENT, ...(v === undefined ? {} : { BACKUP_DB_URL: v }) });
      expect(r.status, String(v)).toBe(2);
      expect(r.out).toMatch(/BACKUP_DB_URL/);
      expect(r.out).toMatch(/Repository secrets/);
    }
  });
  it("BACKUP_DB_URL 還是手冊範本(含 < > 佔位符,如 <region>)→ 2,訊息點出佔位符、不回印值", () => {
    for (const bad of [
      `postgresql://kb_backup.<專案代碼>:${MARK}@aws-N-<region>.pooler.supabase.com:5432/postgres`,
      `postgresql://kb_backup.abcdefghijklmnop:<${MARK}>@aws-0-ap-northeast-1.pooler.supabase.com:5432/postgres`,
      `postgresql://kb_backup.abcdefghijklmnop:[YOUR-PASSWORD]@aws-0-ap-northeast-1.pooler.supabase.com:5432/postgres`,
    ]) {
      const r = run({ BACKUP_DB_URL: bad, BACKUP_AGE_RECIPIENT: RECIPIENT });
      expect(r.status, bad).toBe(2);
      expect(r.out).toMatch(/佔位符|範本/);
      expect(r.out).not.toContain(MARK);
    }
  });
  it("BACKUP_DB_URL 主機是 aws-N 這種字面 N(沒換成數字)→ 2", () => {
    const r = run({ BACKUP_DB_URL: GOOD_URL.replace("aws-0-", "aws-N-"), BACKUP_AGE_RECIPIENT: RECIPIENT });
    expect(r.status).toBe(2);
    expect(r.out).toMatch(/佔位符|範本/);
  });
  it("BACKUP_DB_URL 不是 postgresql:// 或 postgres:// 開頭 → 2(不回印值)", () => {
    const r = run({ BACKUP_DB_URL: `https://example.com/${MARK}`, BACKUP_AGE_RECIPIENT: RECIPIENT });
    expect(r.status).toBe(2);
    expect(r.out).toMatch(/postgres(ql)?:\/\//);
    expect(r.out).not.toContain(MARK);
  });
  it("BACKUP_DB_URL 走直連主機(db.<ref>.supabase.co,IPv6)→ 2,指向 Session pooler", () => {
    const r = run({ BACKUP_DB_URL: `postgresql://kb_backup:${MARK}@db.abcdefghijklmnop.supabase.co:5432/postgres`, BACKUP_AGE_RECIPIENT: RECIPIENT });
    expect(r.status).toBe(2);
    expect(r.out).toMatch(/pooler/i);
    expect(r.out).not.toContain(MARK);
  });
  it("BACKUP_AGE_RECIPIENT 沒設 → 2,訊息說明要設在 Variables", () => {
    const r = run({ BACKUP_DB_URL: GOOD_URL });
    expect(r.status).toBe(2);
    expect(r.out).toMatch(/BACKUP_AGE_RECIPIENT/);
    expect(r.out).toMatch(/Variables/);
  });
  it("BACKUP_AGE_RECIPIENT 不是公鑰(例如私鑰)→ 2,且絕不回印該值", () => {
    const secretLike = ["AGE", "SECRET", "KEY", "1" + "Q".repeat(58)].join("-");
    const r = run({ BACKUP_DB_URL: GOOD_URL, BACKUP_AGE_RECIPIENT: secretLike });
    expect(r.status).toBe(2);
    expect(r.out).toMatch(/BACKUP_AGE_RECIPIENT/);
    expect(r.out).not.toContain(secretLike);
    expect(r.out).not.toContain("Q".repeat(20));
  });
  it("兩個都有問題時一次全部列出(不用重跑好幾輪才改完)", () => {
    const r = run({});
    expect(r.status).toBe(2);
    expect(r.out).toMatch(/BACKUP_DB_URL/);
    expect(r.out).toMatch(/BACKUP_AGE_RECIPIENT/);
  });
});

describe("preflight.sh:貼上時帶入的空白", () => {
  it("BACKUP_DB_URL 前後或中間含空白 / 換行 → 2(貼 secret 時常帶入尾端換行),不回印值", () => {
    for (const bad of [`${GOOD_URL}\n`, ` ${GOOD_URL}`, GOOD_URL.replace("@aws", " @aws")]) {
      const r = run({ BACKUP_DB_URL: bad, BACKUP_AGE_RECIPIENT: RECIPIENT });
      expect(r.status, JSON.stringify(bad)).toBe(2);
      expect(r.out).toMatch(/空白|換行/);
      expect(r.out).not.toContain(MARK);
    }
  });
});

describe("preflight.sh:邊界", () => {
  it("postgres:// 與 postgresql:// 兩種開頭都合格(libpq 都接受)", () => {
    for (const scheme of ["postgres", "postgresql"]) {
      const r = run({ BACKUP_DB_URL: GOOD_URL.replace("postgresql", scheme), BACKUP_AGE_RECIPIENT: RECIPIENT });
      expect(r.status, scheme).toBe(0);
    }
  });
  it("公鑰長度:age1 之後 50 個字元合格、49 個不合格;含大寫 / 空白 / 引號不合格", () => {
    expect(run({ BACKUP_DB_URL: GOOD_URL, BACKUP_AGE_RECIPIENT: "age1" + "q".repeat(50) }).status).toBe(0);
    for (const bad of ["age1" + "q".repeat(49), "age1", "age1" + "Q".repeat(58), `"${RECIPIENT}"`, `${RECIPIENT} `]) {
      const r = run({ BACKUP_DB_URL: GOOD_URL, BACKUP_AGE_RECIPIENT: bad });
      expect(r.status, bad).toBe(2);
    }
  });
});
