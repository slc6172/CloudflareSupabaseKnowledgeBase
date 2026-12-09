import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Edge Function kb-maintenance 的部署前提與邊界。
// - verify_jwt 必須關閉:平台的檢查在新金鑰下不能單獨認證呼叫者(publishable / secret key 放在 Authorization 也會通過),
//   函式自己以 JWKS 驗證並要求擁有者;如果有人把它改回 true,看起來更安全,實際上只是換成另一種不可靠的檢查。
// - 只用 Deno 內建與 node:* 模組(沒有 npm: / jsr: / https: 匯入),這樣 CI 不必安裝任何東西,供應鏈面積為零。
// - sb_secret_ 只從環境變數讀:程式碼與倉庫都不含;也不使用舊版的 service_role 金鑰。
const root = resolve(import.meta.dirname, "../..");
const read = (file: string) => readFileSync(resolve(root, file), "utf8");
const FUNCTION_DIR = "supabase/functions/kb-maintenance";

function sources(dir: string): string[] {
  return readdirSync(resolve(root, dir)).flatMap((name) => {
    const rel = join(dir, name);
    return statSync(resolve(root, rel)).isDirectory() ? sources(rel) : rel.endsWith(".ts") ? [rel] : [];
  });
}
const deployed = sources(FUNCTION_DIR).filter((f) => !/_test\.ts$|helpers\.ts$/.test(f)); // 會被打包部署的檔案

describe("supabase/config.toml", () => {
  const config = read("supabase/config.toml");
  it("kb-maintenance 的 verify_jwt 是 false", () => {
    const section = /\[functions\.kb-maintenance\]([^[]*)/.exec(config)?.[1] ?? "";
    expect(section).toMatch(/^\s*verify_jwt\s*=\s*false\s*$/m);
  });
  it("沒有任何函式把 verify_jwt 設成 true", () => {
    expect(config).not.toMatch(/verify_jwt\s*=\s*true/);
  });
});

describe("部署的程式碼", () => {
  it("有預期的檔案(index、handler、jwt),測試與輔助不在部署範圍", () => {
    expect(deployed.map((f) => f.split("/").pop()).sort()).toEqual(["handler.ts", "index.ts", "jwt.ts"]);
  });

  it.each(deployed)("%s:只匯入相對路徑與 node:*(沒有 npm: / jsr: / https: / 裸套件名)", (file) => {
    const imports = [...read(file).matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s+["']([^"']+)["']/gm)].map((m) => m[1]!);
    for (const spec of imports) expect(spec, `${file} → ${spec}`).toMatch(/^(\.\.?\/|node:)/);
  });

  it.each(deployed)("%s:沒有密鑰字面值、沒有舊版 service_role、沒有動態 import / eval", (file) => {
    const text = read(file);
    expect(text).not.toMatch(/sb_secret_[A-Za-z0-9_-]{8,}/);
    expect(text).not.toMatch(/service_role|SERVICE_ROLE/);
    expect(text).not.toMatch(/\beval\s*\(|new Function\s*\(|\bimport\s*\(/);
  });

  it("index.ts 只做接線:交給 handleRequest,密鑰來自環境變數", () => {
    const text = read(`${FUNCTION_DIR}/index.ts`);
    expect(text).toContain('read("MAINTENANCE_SECRET_KEY")');
    expect(text).toContain("handleRequest(");
    expect(text).toMatch(/Deno\.serve\(/);
  });

  it("Supabase 網址:平台預設注入的 SUPABASE_URL;沒有時退回自訂的 KB_SUPABASE_URL(supabase secrets set 不允許 SUPABASE_ 開頭的名稱,所以預設值取不到時只能靠自訂名稱補救)", () => {
    const text = read(`${FUNCTION_DIR}/index.ts`);
    expect(text).toMatch(/read\("SUPABASE_URL"\)\s*\|\|\s*read\("KB_SUPABASE_URL"\)/);
  });

  it("函式不持有也不回傳密鑰:回應與日誌的建構處不引用 secretKey", () => {
    const handler = read(`${FUNCTION_DIR}/handler.ts`);
    const uses = [...handler.matchAll(/secretKey/g)].length;
    // 允許的用途只有:型別宣告、設定檢查、組 apikey 標頭——不會出現在 respond / deps.log 的參數裡
    expect(handler).not.toMatch(/respond\([^)]*secretKey/);
    expect(handler).not.toMatch(/deps\.log\([^)]*secretKey/);
    expect(uses).toBeLessThanOrEqual(4);
  });
  it("會被部署的檔案只匯入相對路徑或 node:*(沒有 npm: / jsr: / https: / 裸套件名),也沒有動態 import()", () => {
    expect(deployed.length).toBeGreaterThanOrEqual(3);
    for (const file of deployed) {
      const code = read(file);
      const specifiers = [...code.matchAll(/(?:^|\n)\s*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']/g)].map((m) => m[1]!).concat([...code.matchAll(/(?:^|\n)\s*import\s*["']([^"']+)["']/g)].map((m) => m[1]!));
      for (const spec of specifiers) expect(spec, `${file} 匯入 ${spec}`).toMatch(/^(\.{1,2}\/|node:)/);
      expect(code, `${file} 有動態 import()`).not.toMatch(/\bimport\s*\(/);
      expect(code, `${file} 有 require()`).not.toMatch(/\brequire\s*\(/);
    }
  });

  it("程式碼不含 sb_secret_ 字面量與舊版 service_role(密鑰只從環境變數讀)", () => {
    for (const file of deployed) {
      const code = read(file);
      expect(code, file).not.toMatch(/sb_secret_[A-Za-z0-9_-]{8,}/);
      expect(code, file).not.toMatch(/service_role/);
    }
  });
});
