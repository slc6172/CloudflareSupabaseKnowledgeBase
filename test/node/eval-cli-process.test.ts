import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// 以真實的 node 程序執行 CLI(不是 vitest 的轉譯):Node 的「只擦除型別」模式不支援 TypeScript 的建構子參數屬性、enum、namespace 等語法,
// 單元測試(vitest / esbuild)發現不了,只有真的用 node 載入整個模組圖才會知道。
const root = resolve(import.meta.dirname, "../..");
const run = (args: string[], env: Record<string, string> = {}) =>
  spawnSync("node", ["scripts/eval-retrieval-cli.ts", ...args], { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH ?? "", ...env }, timeout: 20_000 });

describe("評測 CLI(真實 node 程序)", () => {
  it("--help:模組圖可以被 node 載入;結束碼 0;說明用法與環境變數", () => {
    const r = run(["--help"]);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    for (const needle of ["--input", "EVAL_DATABASE_URL", "CLOUDFLARE_API_TOKEN"]) expect(r.stdout).toContain(needle);
  });

  it("缺環境變數 → 結束碼 2,只列出名稱", () => {
    const r = run(["--input", "x.json"], { EVAL_DATABASE_URL: "postgres://u:SECRET-PW@127.0.0.1:1/db" });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("CLOUDFLARE_ACCOUNT_ID");
    expect(r.stderr).not.toContain("SECRET-PW");
  });

  it("資料庫連不上 → 結束碼 1,固定訊息,不含連線字串與密碼", () => {
    const input = resolve(root, "docs/retrieval-eval.example.json");
    const r = run(["--input", input], {
      EVAL_DATABASE_URL: "postgres://u:SECRET-PW@127.0.0.1:1/db",
      CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
      CLOUDFLARE_API_TOKEN: "SECRET-TOKEN",
    });
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).not.toMatch(/SECRET-PW|SECRET-TOKEN|127\.0\.0\.1/);
    expect(r.stderr).toContain("無法連線到資料庫");
  });
});
