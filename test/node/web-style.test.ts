import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// 管理頁與批次工具列的版面規則。瀏覽器層級的實際排版在 e2e 驗證;這裡守住「規則還在」,
// 避免日後整理 CSS 時不小心把窄螢幕的堆疊 / 換行拿掉(手機是主要使用情境)。
const css = readFileSync(resolve(import.meta.dirname, "../../src/web/style.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

interface Block {
  selectors: string[];
  body: string;
}
// 解析一段 CSS(不含巢狀)為「選擇器清單 + 宣告」
function parseBlocks(source: string): Block[] {
  const blocks: Block[] = [];
  for (const m of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) blocks.push({ selectors: m[1]!.split(",").map((s) => s.trim()), body: m[2]!.replace(/\s+/g, " ").trim() });
  return blocks;
}
// 取出 @media (max-width: 40rem) 的內容(平衡大括號),與其餘的頂層規則
function split(source: string): { top: Block[]; narrow: Block[] } {
  const start = source.search(/@media\s*\(max-width:\s*40rem\)\s*\{/);
  expect(start, "找不到 @media (max-width: 40rem)").toBeGreaterThanOrEqual(0);
  let depth = 0;
  let i = source.indexOf("{", start);
  const open = i;
  for (; i < source.length; i++) {
    if (source[i] === "{") depth++;
    if (source[i] === "}" && --depth === 0) break;
  }
  const narrowSource = source.slice(open + 1, i);
  const rest = source.slice(0, start) + source.slice(i + 1);
  return { top: parseBlocks(rest.replace(/@media[^{]*\{/g, "")), narrow: parseBlocks(narrowSource) };
}
const { top, narrow } = split(css);
const find = (blocks: Block[], selector: string) => blocks.filter((b) => b.selectors.includes(selector));
const declares = (blocks: Block[], selector: string, declaration: RegExp) => find(blocks, selector).some((b) => declaration.test(b.body));

describe("管理頁版面", () => {
  it.each([".category-node__row", ".tag-node__row", ".rename-form", ".move-form", ".merge-form"])("%s:flex 並可換行(窄螢幕不會橫向溢出)", (selector) => {
    expect(declares(top, selector, /display:\s*flex/), `${selector} 缺 display:flex`).toBe(true);
    expect(declares(top, selector, /flex-wrap:\s*wrap/), `${selector} 缺 flex-wrap:wrap`).toBe(true);
  });

  it("子分類縮排:.category-children 有左側縮排", () => {
    expect(find(top, ".category-children").some((b) => /(margin|padding)-left:\s*[^;]*[1-9]/.test(b.body) || /padding-inline-start:\s*[^;]*[1-9]/.test(b.body))).toBe(true);
  });

  it("名稱可在窄螢幕換行:.category-name / .tag-name 允許斷字(overflow-wrap)", () => {
    for (const selector of [".category-name", ".tag-name"]) expect(declares(top, selector, /overflow-wrap:\s*(anywhere|break-word)/), selector).toBe(true);
  });

  it("刪除按鈕用警示色(var(--danger)),不與一般按鈕混淆", () => {
    expect(declares(top, ".btn-delete", /var\(--danger\)/)).toBe(true);
  });

  it("訊息區 #manage-message 的錯誤樣式沿用 .form-error(不另造一套顏色)", () => {
    expect(find(top, ".form-error").length).toBeGreaterThan(0);
  });
});

describe("批次工具列版面", () => {
  it("工具列本身可換行(桌面也一樣)", () => {
    expect(declares(top, "#batch-toolbar", /display:\s*flex/)).toBe(true);
    expect(declares(top, "#batch-toolbar", /flex-wrap:\s*wrap/)).toBe(true);
  });

  it("窄螢幕:有選取時工具列貼在視窗底部(sticky + bottom:0),並避開手機底部安全區", () => {
    const rules = find(narrow, '#batch-toolbar[data-active="true"]');
    expect(rules.length, "窄螢幕缺 #batch-toolbar[data-active=true] 規則").toBeGreaterThan(0);
    expect(rules.some((b) => /position:\s*sticky/.test(b.body) && /bottom:\s*0/.test(b.body))).toBe(true);
    expect(rules.some((b) => /env\(safe-area-inset-bottom/.test(b.body))).toBe(true);
  });

  it("窄螢幕:動作按鈕平均撐滿,好點(flex: 1 1 auto)", () => {
    expect(declares(narrow, "#batch-toolbar .batch-action", /flex:\s*1 1 auto/)).toBe(true);
  });

  it("面板(改分類 / 加標籤)也能換行;勾選框夠大(至少 1.25rem)方便手指點", () => {
    expect(declares(top, "#batch-panel form", /flex-wrap:\s*wrap/)).toBe(true);
    expect(find(top, "input.batch-select").some((b) => /width:\s*1\.[2-9]\d*rem|width:\s*[2-9]\d*(\.\d+)?rem/.test(b.body) && /height:\s*1\.[2-9]\d*rem|height:\s*[2-9]\d*(\.\d+)?rem/.test(b.body))).toBe(true);
  });
});

describe("附件區版面", () => {
  it(".attachment-item:flex 並可換行、垂直置中(窄螢幕不橫向溢出)", () => {
    expect(declares(top, ".attachment-item", /display:\s*flex/)).toBe(true);
    expect(declares(top, ".attachment-item", /flex-wrap:\s*wrap/)).toBe(true);
    expect(declares(top, ".attachment-item", /align-items:\s*center/)).toBe(true);
  });

  it.each([".attachment-name", ".attachment-url"])("%s 允許斷字(overflow-wrap),很長的檔名 / 網址不會撐破版面", (selector) => {
    expect(declares(top, selector, /overflow-wrap:\s*(anywhere|break-word)/), selector).toBe(true);
  });

  it.each(["#add-link-form", ".attachment-upload"])("%s:flex 並可換行", (selector) => {
    expect(declares(top, selector, /display:\s*flex/), selector).toBe(true);
    expect(declares(top, selector, /flex-wrap:\s*wrap/), selector).toBe(true);
  });

  it("檔案輸入框不超出容器(max-width: 100%)", () => {
    expect(declares(top, "#attachment-files", /max-width:\s*100%/)).toBe(true);
  });

  it("上傳狀態清單沒有項目符號、狀態文字可換行", () => {
    expect(declares(top, ".upload-status", /list-style:\s*none/)).toBe(true);
    expect(declares(top, ".upload-status li", /overflow-wrap:\s*(anywhere|break-word)/)).toBe(true);
  });

  it("窄螢幕:加入連結表單的輸入框各佔一整列(flex: 1 1 100%),好輸入", () => {
    expect(declares(narrow, "#add-link-form input", /flex:\s*1 1 100%/)).toBe(true);
  });
});

describe("hidden 屬性", () => {
  it("有全域 [hidden] { display: none !important }:.btn 等規則設了 display,不補這條會蓋掉 hidden(「確認刪除」按鈕曾因此在不該出現時顯示)", () => {
    expect(declares(top, "[hidden]", /display:\s*none\s*!important/)).toBe(true);
  });
});
