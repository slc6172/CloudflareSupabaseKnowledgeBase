import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// 用量與健康頁的版面規則(實際排版在瀏覽器驗證;這裡守住「規則還在」)。
const css = readFileSync(resolve(import.meta.dirname, "../../src/web/style.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const blocks = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selectors: m[1]!.split(",").map((s) => s.trim()), body: m[2]!.replace(/\s+/g, " ").trim() }));
const declares = (selector: string, re: RegExp) => blocks.filter((b) => b.selectors.includes(selector)).some((b) => re.test(b.body));
const adminBlocks = blocks.filter((b) => b.selectors.some((s) => /\.admin-|#admin/.test(s)));

describe("用量與健康頁的樣式", () => {
  it("表格包在可橫向捲動的容器裡(手機上不會把整頁撐寬)", () => {
    expect(declares(".admin-table-wrap", /overflow-x:\s*auto/)).toBe(true);
    expect(declares(".admin-table", /width:\s*100%/)).toBe(true);
  });

  it("「重新整理」按鈕至少 44px 高(觸控目標)", () => {
    expect(declares("#admin-refresh", /min-height:\s*(44px|2\.75rem)/)).toBe(true);
  });

  it("每一列的標籤與值在窄螢幕可換行,不會溢出", () => {
    expect(declares(".admin-row", /flex-wrap:\s*wrap/)).toBe(true);
    expect(declares(".admin-row dd", /overflow-wrap:\s*anywhere/)).toBe(true);
  });

  it("警示區塊有明顯的樣式(不只靠文字)", () => {
    expect(declares("#admin-warnings[role=\"alert\"]", /border/)).toBe(true);
  });

  it("新樣式只用既有的設計 token,沒有寫死的顏色;沒有覆寫成 outline: none", () => {
    expect(adminBlocks.length).toBeGreaterThan(0);
    for (const b of adminBlocks) {
      expect(b.body, b.selectors.join(",")).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/);
      expect(b.body, b.selectors.join(",")).not.toMatch(/outline:\s*(none|0)/);
    }
  });
});
