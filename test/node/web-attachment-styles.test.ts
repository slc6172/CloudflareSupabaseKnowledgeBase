import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// CSP 的 style-src 只有 'self'(沒有 unsafe-inline):所有外觀都必須在樣式表裡,不能靠行內樣式。
// 這個測試保證附件功能新增的畫面都有對應的樣式規則(類別名稱與 src/web 裡實際使用的一致)。
const css = readFileSync(resolve(import.meta.dirname, "../../src/web/style.css"), "utf8");
const has = (selector: string) => css.includes(selector);

describe("附件功能的樣式", () => {
  it.each([
    // 公開附件區 / 資料夾分組
    "#attachments-view", ".attachment-folder", ".attachment-download",
    // 縮圖與三種狀態
    ".attachment-thumb", ".attachment-thumb img", '.attachment-thumb[data-state="loading"]', '.attachment-thumb[data-state="error"]', ".thumb-status",
    // 預覽區:程式碼 / Markdown / 說明 / 載入狀態
    ".attachment-preview", ".attachment-preview-note", ".preview-status", ".code-preview", ".markdown-preview",
    // PDF 檢視器
    ".pdf-viewer", ".pdf-toolbar", ".pdf-canvas-wrap", ".pdf-canvas", ".pdf-page-info",
    // 編輯頁的資料夾管理
    "#folders", ".folder-list", ".folder-item", ".folder-count", ".folder-empty", ".folder-rename-form", "#add-folder-form", ".attachment-folder-select",
  ])("定義了 %s", (selector) => {
    expect(has(selector), selector).toBe(true);
  });

  it("highlight.js 主題:定義 hljs 會輸出的主要字元類別(主題只能放在樣式表裡)", () => {
    for (const token of ["keyword", "string", "comment", "number", "title", "built_in", "literal", "attr", "variable", "type", "meta", "tag", "name", "symbol", "regexp", "addition", "deletion"]) {
      expect(has(`.hljs-${token}`), `.hljs-${token}`).toBe(true);
    }
  });

  it("縮圖與 PDF 畫布不會撐破版面(max-width: 100%),而且沒有任何外部網址或行內資料", () => {
    expect(css).toMatch(/\.attachment-thumb img\s*\{[^}]*max-width:\s*100%/);
    expect(css).toMatch(/\.pdf-canvas\s*\{[^}]*max-width:\s*100%/);
    expect(css).not.toMatch(/https?:\/\//);
    expect(css).not.toMatch(/url\(\s*["']?data:/);
  });
});
