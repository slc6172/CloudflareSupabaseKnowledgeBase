import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkPublicVars } from "../../scripts/lib/public-vars.ts";
import { parseJsonc } from "./helpers/jsonc.ts";

// 部署前檢查 wrangler.jsonc 的公開設定值。
// 起因:2026-12-02 第一次部署的 wrangler.jsonc 四個公開 vars 是空的(範本),Worker 全面 503(config_invalid),
// 壞版本已經上線才由煙霧測試發現。這個檢查在部署「之前」就擋下,並說明缺哪一項;絕不印出設定值。
const root = resolve(import.meta.dirname, "../..");
const GOOD = {
  SUPABASE_URL: "https://abcdefghijklmnop.supabase.co",
  SUPABASE_PUBLISHABLE_KEY: "sb_publishable_abcdefghijklmnopqrstuv",
  OWNER_USER_ID: "11111111-2222-4333-8444-555555555555",
  TURNSTILE_SITE_KEY: "0x4AAAAAAAAAAAAAAAAAAAAA",
};
const dir = mkdtempSync(join(tmpdir(), "kb-pv-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("checkPublicVars", () => {
  it("四個公開值都合格 → 沒有問題(機密不在 wrangler.jsonc,不要求)", () => {
    expect(checkPublicVars(GOOD)).toEqual([]);
  });

  // 不能假設 repo 的 wrangler.jsonc 是空白範本:擁有者的 repo 填的是真值,CI 會因此失敗。
  // 所以改成「四個鍵都在(結構正確)」+「把四個值清空後,四個都被點名」,兩者都與填不填值無關。
  it("repo 裡的 wrangler.jsonc 有四個公開 vars 的鍵;值清空(範本狀態)後四個都被點名", () => {
    const vars = (parseJsonc(readFileSync(resolve(root, "wrangler.jsonc"), "utf8")) as { vars: Record<string, string> }).vars;
    const names = ["SUPABASE_URL", "SUPABASE_PUBLISHABLE_KEY", "OWNER_USER_ID", "TURNSTILE_SITE_KEY"];
    for (const name of names) expect(typeof vars[name]).toBe("string");
    const blanked = { ...vars, ...Object.fromEntries(names.map((name) => [name, ""])) };
    const problems = checkPublicVars(blanked).join("\n");
    for (const name of names) expect(problems).toContain(name);
    expect(problems).not.toMatch(/TURNSTILE_SECRET_KEY|LIMITER_SALT/);
  });

  it.each([
    ["SUPABASE_URL", ""],
    ["SUPABASE_URL", "not a url"],
    ["SUPABASE_URL", "http://abcdefghijklmnop.supabase.co"],
    ["SUPABASE_PUBLISHABLE_KEY", ""],
    ["SUPABASE_PUBLISHABLE_KEY", "   "],
    ["OWNER_USER_ID", ""],
    ["OWNER_USER_ID", "not-a-uuid"],
    ["TURNSTILE_SITE_KEY", ""],
    ["TURNSTILE_SITE_KEY", "bad key with spaces!"],
  ])("只有 %s 不合格(%j)→ 只點名它", (name, value) => {
    const problems = checkPublicVars({ ...GOOD, [name]: value });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(name);
  });

  it("把 secret key 放進公開值 → 被擋下,訊息不回顯金鑰", () => {
    const leaked = ["sb", "secret", "abcdefghijklmnopqrstuvwxyz"].join("_") /* 拼接以免被密鑰掃描器當成洩漏 */;
    const problems = checkPublicVars({ ...GOOD, SUPABASE_PUBLISHABLE_KEY: leaked }).join("\n");
    expect(problems).toContain("SUPABASE_PUBLISHABLE_KEY");
    expect(problems).not.toContain(leaked);
  });

  it("網址夾帶帳密 → 被擋下,訊息不回顯密碼", () => {
    const problems = checkPublicVars({ ...GOOD, SUPABASE_URL: "https://user:hunter2pw@abcdefghijklmnop.supabase.co" }).join("\n");
    expect(problems).toContain("SUPABASE_URL");
    expect(problems).not.toContain("hunter2pw");
  });

  it("其他 vars 不合法(例如 SESSION_DEFAULT_DAYS)也一併回報:整份設定要能被 Worker 接受", () => {
    const problems = checkPublicVars({ ...GOOD, SESSION_DEFAULT_DAYS: "abc", DB_QUOTA_MB: "0" }).join("\n");
    expect(problems).toContain("SESSION_DEFAULT_DAYS");
    expect(problems).toContain("DB_QUOTA_MB");
  });

  it("一次列出全部問題(不用改一個、重打一次標籤、再發現下一個)", () => {
    expect(checkPublicVars({})).toHaveLength(4);
  });

  it("vars 完全不存在(undefined / null)→ 四個都點名", () => {
    expect(checkPublicVars(undefined)).toHaveLength(4);
    expect(checkPublicVars(null)).toHaveLength(4);
  });
});

describe("check-public-vars-cli(真實 node 程序)", () => {
  const run = (path?: string) => {
    const r = spawnSync("node", ["scripts/check-public-vars-cli.ts", ...(path ? [path] : [])], { cwd: root, encoding: "utf8", timeout: 20_000, env: { PATH: process.env.PATH ?? "" } });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const write = (name: string, body: string) => {
    const p = join(dir, name);
    writeFileSync(p, body);
    return p;
  };

  it("合格 → 結束碼 0、不印出任何值", () => {
    const r = run(write("good.jsonc", JSON.stringify({ vars: GOOD })));
    expect(r.status).toBe(0);
    for (const value of Object.values(GOOD)) expect(r.out).not.toContain(value);
  });

  it("有問題 → 結束碼 1;訊息點名變數、說明修正方式(填入 → 提交 → 打新標籤,不重用舊標籤)、不印值", () => {
    const secret = ["sb", "secret", "abcdefghijklmnopqrstuvwxyz"].join("_") /* 拼接以免被密鑰掃描器當成洩漏 */;
    const r = run(write("bad.jsonc", JSON.stringify({ vars: { ...GOOD, SUPABASE_PUBLISHABLE_KEY: secret, OWNER_USER_ID: "" } })));
    expect(r.status).toBe(1);
    expect(r.out).toContain("SUPABASE_PUBLISHABLE_KEY");
    expect(r.out).toContain("OWNER_USER_ID");
    expect(r.out).toMatch(/新的標籤|新標籤/);
    expect(r.out).not.toContain(secret);
  });

  it("不給路徑 → 檢查 repo 的 wrangler.jsonc(結果與直接檢查該檔一致:有問題 1、合格 0,不是 2)", () => {
    const vars = (parseJsonc(readFileSync(resolve(root, "wrangler.jsonc"), "utf8")) as { vars?: unknown }).vars;
    expect(run().status).toBe(checkPublicVars(vars).length > 0 ? 1 : 0);
  });

  it("檔案不存在 / 不是合法 JSONC → 結束碼 2(不是「通過」)", () => {
    expect(run(join(dir, "nope.jsonc")).status).toBe(2);
    expect(run(write("broken.jsonc", "{ not json")).status).toBe(2);
  });

  it("JSONC 的註解與結尾逗號可以讀(wrangler.jsonc 本來就有註解)", () => {
    const body = `// 註解\n{\n  /* 區塊註解 */\n  "vars": ${JSON.stringify(GOOD)},\n}\n`;
    expect(run(write("commented.jsonc", body)).status).toBe(0);
  });
});
