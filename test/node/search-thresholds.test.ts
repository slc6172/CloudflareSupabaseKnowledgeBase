import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { FULL_TEXT_MIN_SIMILARITY, RELATED_MAX_DISTANCE, SEMANTIC_MAX_DISTANCE } from "../../src/worker/search/constants.ts";

// 檢索門檻「唯一的來源」:src/worker/search/constants.ts。
// 更新方式:改那個常數 → 跑測試(Worker 與評測工具都讀它,測試不寫死數字)→ 部署;不需要新遷移。
const root = resolve(import.meta.dirname, "../..");
const files = (dir: string, ext: RegExp): string[] =>
  readdirSync(join(root, dir)).flatMap((name) => {
    const rel = join(dir, name);
    return statSync(join(root, rel)).isDirectory() ? files(rel, ext) : ext.test(name) ? [rel] : [];
  });
const read = (rel: string) => readFileSync(join(root, rel), "utf8");
const literal = (n: number) => new RegExp(`(?<![\\d.])${String(n).replace(".", "\\.")}(?![\\d])`);

describe("門檻唯一的來源", () => {
  it("目前的三個門檻數字只出現在 src/worker/search/constants.ts:Worker 其他程式、遷移、設定檔都沒有第二份", () => {
    const targets = [...files("src/worker", /\.ts$/), ...files("supabase/migrations", /\.sql$/), "wrangler.jsonc"].filter((f) => f !== join("src", "worker", "search", "constants.ts"));
    for (const value of [SEMANTIC_MAX_DISTANCE, RELATED_MAX_DISTANCE, FULL_TEXT_MIN_SIMILARITY]) {
      for (const file of targets) expect(read(file), `${file} 含門檻數字 ${value}`).not.toMatch(literal(value));
    }
  });

  it("搜尋與相關文章 RPC 的門檻參數是必填:遷移裡沒有任何 default(資料庫不留預設值)", () => {
    const sql = read("supabase/migrations/0006_search.sql");
    for (const param of ["p_max_distance", "p_min_similarity"]) {
      const lines = sql.split("\n").filter((l) => new RegExp(`^\\s*${param}\\s+double precision`).test(l));
      expect(lines.length, `找不到 ${param} 的參數宣告`).toBeGreaterThanOrEqual(1);
      for (const line of lines) expect(line, line).not.toMatch(/default/i);
    }
  });

  it("門檻常數都在合理範圍內(距離 0–2、相似度 0–1)且相關文章門檻不低於搜尋門檻以外的離譜值", () => {
    for (const d of [SEMANTIC_MAX_DISTANCE, RELATED_MAX_DISTANCE]) {
      expect(d).toBeGreaterThan(0);
      expect(d).toBeLessThanOrEqual(2);
    }
    expect(FULL_TEXT_MIN_SIMILARITY).toBeGreaterThan(0);
    expect(FULL_TEXT_MIN_SIMILARITY).toBeLessThanOrEqual(1);
  });
});
