import { describe, expect, it } from "vitest";
import { applyFormat, type FormatKind } from "../../src/web/markdown-format.ts";

// 編輯器工具列的格式化:純函式(value, 選取起訖, 種類)→ { value, start, end },不碰 DOM。
const r = (value: string, start: number, end: number, kind: FormatKind) => applyFormat(value, start, end, kind);

describe("行內格式:粗體、斜體、行內程式碼", () => {
  it("粗體:包住選取的文字並保持選取;已經被包住再按一次 → 還原", () => {
    expect(r("hello world", 0, 5, "bold")).toEqual({ value: "**hello** world", start: 2, end: 7 });
    expect(r("**hello** world", 2, 7, "bold")).toEqual({ value: "hello world", start: 0, end: 5 });
  });

  it("斜體(用底線)與行內程式碼同理", () => {
    expect(r("hello", 0, 5, "italic")).toEqual({ value: "_hello_", start: 1, end: 6 });
    expect(r("_hello_", 1, 6, "italic")).toEqual({ value: "hello", start: 0, end: 5 });
    expect(r("x", 0, 1, "code")).toEqual({ value: "`x`", start: 1, end: 2 });
    expect(r("`x`", 1, 2, "code")).toEqual({ value: "x", start: 0, end: 1 });
  });

  it("沒有選取:插入佔位文字並選取它,方便直接輸入覆蓋", () => {
    expect(r("ab", 1, 1, "bold")).toEqual({ value: "a**粗體**b", start: 3, end: 5 });
    expect(r("", 0, 0, "italic")).toEqual({ value: "_斜體_", start: 1, end: 3 });
    expect(r("", 0, 0, "code")).toEqual({ value: "`程式碼`", start: 1, end: 4 });
  });

  it("選取跨越多行時,行內程式碼改成圍欄區塊", () => {
    expect(r("a\nb", 0, 3, "code")).toEqual({ value: "```\na\nb\n```", start: 4, end: 7 });
  });
});

describe("連結", () => {
  it("選取的文字成為連結文字,網址佔位被選取", () => {
    expect(r("see docs", 4, 8, "link")).toEqual({ value: "see [docs](https://)", start: 11, end: 19 });
  });
  it("沒有選取:插入「連結文字」與網址佔位,選取網址", () => {
    expect(r("", 0, 0, "link")).toEqual({ value: "[連結文字](https://)", start: 7, end: 15 });
  });
});

describe("行首格式:標題、引用、清單(整行處理、可切換)", () => {
  it("標題:加上 ## ;再按一次 → 還原;已有其他層級 → 換成 ##", () => {
    expect(r("title", 0, 5, "heading")).toEqual({ value: "## title", start: 0, end: 8 });
    expect(r("## title", 0, 8, "heading")).toEqual({ value: "title", start: 0, end: 5 });
    expect(r("# a", 0, 3, "heading")).toEqual({ value: "## a", start: 0, end: 4 });
    expect(r("### a", 0, 5, "heading")).toEqual({ value: "## a", start: 0, end: 4 });
  });

  it("多行選取:每一行都處理;全部都已有該格式才還原,否則補齊", () => {
    expect(r("a\nb", 0, 3, "quote")).toEqual({ value: "> a\n> b", start: 0, end: 7 });
    expect(r("> a\n> b", 0, 7, "quote")).toEqual({ value: "a\nb", start: 0, end: 3 });
    expect(r("> a\nb", 0, 5, "quote")).toEqual({ value: "> a\n> b", start: 0, end: 7 });
    expect(r("a\nb", 0, 3, "ul")).toEqual({ value: "- a\n- b", start: 0, end: 7 });
    expect(r("- a\n- b", 0, 7, "ul")).toEqual({ value: "a\nb", start: 0, end: 3 });
  });

  it("有序清單依序編號;已編號再按一次 → 還原", () => {
    expect(r("a\nb\nc", 0, 5, "ol")).toEqual({ value: "1. a\n2. b\n3. c", start: 0, end: 14 });
    expect(r("1. a\n2. b", 0, 9, "ol")).toEqual({ value: "a\nb", start: 0, end: 3 });
  });

  it("只處理選取觸及的行;游標在行中間(沒有選取)也算那一行;空白行不加前綴(但整段都是空白行時照加)", () => {
    expect(r("x\n\ny", 3, 4, "quote")).toEqual({ value: "x\n\n> y", start: 3, end: 6 });
    expect(r("hello\nworld", 2, 2, "ul")).toEqual({ value: "- hello\nworld", start: 0, end: 7 });
    expect(r("a\n\nb", 0, 4, "ul")).toEqual({ value: "- a\n\n- b", start: 0, end: 8 });
    expect(r("", 0, 0, "ul")).toEqual({ value: "- ", start: 0, end: 2 });
  });

  it("選取結束在下一行行首(整行選取到換行字元後)時,不處理那個多出來的空行", () => {
    expect(r("a\nb", 0, 2, "quote")).toEqual({ value: "> a\nb", start: 0, end: 3 });
  });
});

describe("不變式", () => {
  const samples = ["", "plain", "多行\n內容\n第三行", "有空白行\n\n的內容", "😀 emoji"];
  const toggling: FormatKind[] = ["bold", "italic", "heading", "quote", "ul", "ol"];

  it.each(toggling)("%s:連按兩次回到原文(切換),選取範圍保持有效", (kind) => {
    for (const text of samples) {
      const once = r(text, 0, text.length, kind);
      expect(once.start).toBeGreaterThanOrEqual(0);
      expect(once.end).toBeLessThanOrEqual(once.value.length);
      expect(once.start).toBeLessThanOrEqual(once.end);
      if (text !== "" || kind === "heading" || kind === "quote" || kind === "ul" || kind === "ol") {
        const twice = r(once.value, once.start, once.end, kind);
        if (text !== "") expect(twice.value, `${kind} on ${JSON.stringify(text)}`).toBe(text);
      }
    }
  });

  it("選取範圍超出或顛倒時不丟錯,而且不會遺失內容", () => {
    for (const kind of ["bold", "italic", "code", "link", "heading", "quote", "ul", "ol"] as const) {
      const out = r("abc", 99, -5, kind);
      expect(out.value).toContain("abc");
      expect(out.start).toBeLessThanOrEqual(out.end);
    }
  });
});
