import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// AI 問答面板的版面規則。實際排版在瀏覽器驗證;
// 這裡守住「規則還在」:手機是主要使用情境,按鈕要夠大、長標題要換行、顏色只用既有的設計 token。
const css = readFileSync(resolve(import.meta.dirname, "../../src/web/style.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const blocks = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selectors: m[1]!.split(",").map((s) => s.trim()), body: m[2]!.replace(/\s+/g, " ").trim() }));
const rules = (selector: string) => blocks.filter((b) => b.selectors.includes(selector));
const declares = (selector: string, re: RegExp) => rules(selector).some((b) => re.test(b.body));
const aiBlocks = blocks.filter((b) => b.selectors.some((s) => /\.ai-/.test(s) || /#ai-answer-panel/.test(s)));

describe("AI 問答面板的樣式", () => {
  it("答案區塊最高 60vh 並可捲動(長答案不會把列表推到看不見)", () => {
    expect(declares(".ai-answer-panel", /max-height:\s*60vh/)).toBe(true);
    expect(declares(".ai-answer-panel", /overflow-y:\s*auto/)).toBe(true);
  });

  it("來源列表的每一列至少 44px 高、撐滿寬度,長標題與分類會換行", () => {
    expect(declares(".ai-source", /min-height:\s*(44px|2\.75rem)/)).toBe(true);
    expect(declares(".ai-source", /width:\s*100%/)).toBe(true);
    expect(declares(".ai-source-title", /overflow-wrap:\s*(anywhere|break-word)/)).toBe(true);
  });

  it("摘要看得出可以操作:指標游標、至少 44px 高;焦點樣式沿用全域 :focus-visible(沒有被覆寫成 outline: none)", () => {
    expect(declares(".ai-sources summary", /cursor:\s*pointer/)).toBe(true);
    expect(declares(".ai-sources summary", /min-height:\s*(44px|2\.75rem)/)).toBe(true);
    expect(blocks.some((b) => b.selectors.includes(":focus-visible"))).toBe(true);
    expect(aiBlocks.some((b) => /outline:\s*(none|0)/.test(b.body))).toBe(false);
  });

  it("新樣式只用既有的設計 token,沒有寫死的顏色", () => {
    expect(aiBlocks.length).toBeGreaterThan(0);
    for (const b of aiBlocks) expect(b.body, b.selectors.join(",")).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/);
  });

  it("所有螢幕寬度都適用:沒有任何只針對這些 class 的 media query", () => {
    for (const m of css.matchAll(/@media[^{]*\{/g)) {
      const start = m.index!;
      let depth = 0;
      let end = css.indexOf("{", start);
      const open = end;
      for (; end < css.length; end++) {
        if (css[end] === "{") depth++;
        if (css[end] === "}" && --depth === 0) break;
      }
      expect(css.slice(open, end), "media query 內不該有 .ai-").not.toMatch(/\.ai-|#ai-answer-panel/);
    }
  });
});
