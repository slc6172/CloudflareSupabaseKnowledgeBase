import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveSupabaseOrigin } from "../../scripts/lib/supabase-origin.ts";

// 建置時決定頁面 CSP 的 connect-src 要不要放行 Supabase:
// 來源優先序 = 環境變數 SUPABASE_URL(CI 覆寫)> wrangler.jsonc 的 vars.SUPABASE_URL(擁有者填寫、單一事實來源)。
const ORIGIN = "https://abcdefgh.supabase.co";
let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "kb-origin-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const wrangler = (name: string, content: string) => {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
};
const withVar = (value: string) => `// 註解會被忽略\n{\n  /* 區塊註解 */\n  "name": "kb",\n  "vars": { "SUPABASE_URL": ${JSON.stringify(value)}, "OTHER": "x" }, // 行尾註解\n}\n`;

describe("resolveSupabaseOrigin", () => {
  it("wrangler.jsonc 的 vars.SUPABASE_URL(含註解的 JSONC)→ origin", () => {
    expect(resolveSupabaseOrigin({ wranglerPath: wrangler("a.jsonc", withVar(`${ORIGIN}/`)), env: {} })).toEqual({ origin: ORIGIN, source: "wrangler", problem: null });
  });

  it("環境變數 SUPABASE_URL 優先於 wrangler.jsonc", () => {
    const result = resolveSupabaseOrigin({ wranglerPath: wrangler("b.jsonc", withVar("https://from-wrangler.supabase.co")), env: { SUPABASE_URL: ORIGIN } });
    expect(result).toEqual({ origin: ORIGIN, source: "env", problem: null });
  });

  it("環境變數是空字串 / 全空白 → 視為沒設,改用 wrangler.jsonc", () => {
    for (const blank of ["", "   "]) {
      expect(resolveSupabaseOrigin({ wranglerPath: wrangler("c.jsonc", withVar(ORIGIN)), env: { SUPABASE_URL: blank } }).source).toBe("wrangler");
    }
  });

  it("兩邊都沒填(wrangler 的預設是空字串)→ origin null、不是問題(只是還沒設定,直傳會被 CSP 擋下,fail closed)", () => {
    expect(resolveSupabaseOrigin({ wranglerPath: wrangler("d.jsonc", withVar("")), env: {} })).toEqual({ origin: null, source: null, problem: null });
  });

  it.each([
    ["http(非本機)", "http://abcdefgh.supabase.co"], ["萬用字元", "https://*.supabase.co"], ["亂碼", "not a url"], ["javascript:", "javascript:alert(1)"], ["內嵌帳密", "https://u:p@abcdefgh.supabase.co"],
  ])("填了但不合格(%s)→ origin null,並回報 problem(讓建置警告擁有者,而不是默默讓上傳壞掉)", (_label, value) => {
    const result = resolveSupabaseOrigin({ wranglerPath: wrangler("e.jsonc", withVar(value)), env: {} });
    expect(result.origin).toBeNull();
    expect(result.problem).toMatch(/SUPABASE_URL/);
    expect(result.problem).not.toContain(value); // 警告不回顯設定值
  });

  it("環境變數填了但不合格 → 不退回 wrangler.jsonc(明確的覆寫就是明確的),回報 problem", () => {
    const result = resolveSupabaseOrigin({ wranglerPath: wrangler("f.jsonc", withVar(ORIGIN)), env: { SUPABASE_URL: "nonsense" } });
    expect(result).toMatchObject({ origin: null, source: "env" });
    expect(result.problem).toMatch(/SUPABASE_URL/);
  });

  it("本機開發:http://localhost:54321 可以", () => {
    expect(resolveSupabaseOrigin({ wranglerPath: wrangler("g.jsonc", withVar("http://localhost:54321")), env: {} }).origin).toBe("http://localhost:54321");
  });

  it.each([["檔案不存在", join(tmpdir(), "no-such-kb-file.jsonc")], ["JSONC 壞掉", "{ this is not json"], ["沒有 vars", '{ "name": "kb" }'], ["vars.SUPABASE_URL 不是字串", '{ "vars": { "SUPABASE_URL": 5 } }']])("%s → 不丟錯,origin null", (_label, input) => {
    const path = input.startsWith("/") ? input : wrangler("h.jsonc", input);
    expect(() => resolveSupabaseOrigin({ wranglerPath: path, env: {} })).not.toThrow();
    expect(resolveSupabaseOrigin({ wranglerPath: path, env: {} }).origin).toBeNull();
  });

  it("repo 真正的 wrangler.jsonc 可以被解析(含註解);留空 → null,擁有者填入後 → 合法的 https origin;兩種情況都沒有問題", () => {
    const real = resolve(import.meta.dirname, "../../wrangler.jsonc");
    const result = resolveSupabaseOrigin({ wranglerPath: real, env: {} });
    expect(result.problem).toBeNull();
    if (result.origin === null) expect(result.source).toBeNull();
    else {
      expect(result.origin).toMatch(/^https:\/\/[a-z0-9-]+\.supabase\.co$/);
      expect(result.source).toBe("wrangler");
    }
  });
});
