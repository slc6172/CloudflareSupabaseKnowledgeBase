// @vitest-environment jsdom
import hljs from "highlight.js/lib/core";
import { describe, expect, it } from "vitest";
import { HIGHLIGHT_LANGUAGES, HIGHLIGHT_MAX_CHARS, highlightToFragment, languageForFileName } from "../../src/web/code-highlight.ts";

const html = (frag: DocumentFragment) => {
  const box = document.createElement("div");
  box.append(frag);
  return box;
};

describe("languageForFileName:副檔名 → 語言(對應上傳白名單裡的程式碼副檔名)", () => {
  it.each([
    ["a.py", "python"], ["a.ts", "typescript"], ["a.tsx", "typescript"], ["a.jsx", "javascript"], ["a.json", "json"], ["a.yaml", "yaml"], ["a.yml", "yaml"],
    ["a.toml", "ini"], ["a.ini", "ini"], ["a.sh", "bash"], ["a.bash", "bash"], ["a.sql", "sql"], ["a.go", "go"], ["a.rs", "rust"], ["a.java", "java"],
    ["a.kt", "kotlin"], ["a.c", "c"], ["a.h", "c"], ["a.cpp", "cpp"], ["a.hpp", "cpp"], ["a.cs", "csharp"], ["a.rb", "ruby"], ["a.php", "php"],
    ["a.swift", "swift"], ["a.lua", "lua"], ["a.r", "r"], ["a.css", "css"], ["a.scss", "scss"], ["a.vue", "xml"],
  ])("%s → %s", (name, language) => {
    expect(languageForFileName(name)).toBe(language);
  });
  it.each([["a.PY", "python"], ["解題.Ts", "typescript"], ["x.tar.py", "python"], [".py", "python"]])("大小寫、多重點、只有副檔名都不影響(與上傳端的 classifyFile 一致:%s)", (name, language) => {
    expect(languageForFileName(name)).toBe(language);
  });
  it.each([["a.txt"], ["a.log"], ["a.csv"], ["a.tsv"], ["a.exe"], ["Makefile"], ["a."], [""]])("純文字或未知(%j)→ null(不上色)", (name) => {
    expect(languageForFileName(name)).toBeNull();
  });
});

describe("只打包必要的語言", () => {
  // 字面清單(不從程式裡推導,否則是同義反覆):上傳白名單的程式碼副檔名會用到的語言
  const EXPECTED = ["bash", "c", "cpp", "csharp", "css", "go", "ini", "java", "javascript", "json", "kotlin", "lua", "php", "python", "r", "ruby", "rust", "scss", "sql", "swift", "typescript", "xml", "yaml"];

  it("註冊的語言恰好是這 23 種(用預設 import 會把 190+ 種語言全打包進來,這裡擋住)", () => {
    expect([...hljs.listLanguages()].sort()).toEqual(EXPECTED);
    expect([...HIGHLIGHT_LANGUAGES].sort()).toEqual(EXPECTED);
  });

  it.each(["py", "ts", "tsx", "jsx", "json", "yaml", "yml", "toml", "ini", "sh", "bash", "sql", "go", "rs", "java", "kt", "c", "h", "cpp", "hpp", "cs", "rb", "php", "swift", "lua", "r", "css", "scss", "vue"])(
    "副檔名 .%s 對應的語言真的有註冊:實際上色不丟例外、回傳片段",
    (ext) => {
      const language = languageForFileName(`sample.${ext}`)!;
      expect(language).not.toBeNull();
      expect(hljs.listLanguages()).toContain(language);
      expect(highlightToFragment("x = 1\n", `sample.${ext}`)).not.toBeNull();
    },
  );
});

describe("highlightToFragment", () => {
  it("有語言:回傳上色後的片段;文字內容與原文完全相同", () => {
    const text = "def f(x):\n    return x + 1  # 註解\n";
    const frag = highlightToFragment(text, "解題.py")!;
    const box = html(frag);
    expect(box.textContent).toBe(text);
    expect(box.querySelector("span.hljs-keyword")!.textContent).toBe("def");
  });

  it("沒有語言(txt、log、未知副檔名)→ null,由呼叫端顯示純文字", () => {
    expect(highlightToFragment("hello", "a.txt")).toBeNull();
    expect(highlightToFragment("hello", "noext")).toBeNull();
  });

  it("輸出只含 <span class=...>,絕不會有其他元素或屬性:檔案內容裡的 HTML 只是文字", () => {
    const evil = `<script>alert(1)</script><img src=x onerror=alert(2)>"; --`;
    for (const name of ["a.py", "a.sql", "a.vue", "a.json", "a.sh"]) {
      const box = html(highlightToFragment(evil, name)!);
      expect(box.textContent).toBe(evil);
      expect([...box.querySelectorAll("*")].every((n) => n.tagName === "SPAN")).toBe(true);
      expect([...box.querySelectorAll("*")].every((n) => n.getAttributeNames().every((a) => a === "class"))).toBe(true);
      expect(box.querySelector("script, img")).toBeNull();
    }
  });

  it("語法不合法的內容不會丟例外(ignoreIllegals)", () => {
    expect(() => highlightToFragment("}}}} <<< ??? \u0000", "a.py")).not.toThrow();
    expect(html(highlightToFragment("}}}} <<< ???", "a.json")!).textContent).toBe("}}}} <<< ???");
  });

  it(`超過 ${HIGHLIGHT_MAX_CHARS} 字不上色(回 null,避免卡住主執行緒)`, () => {
    expect(highlightToFragment("x".repeat(HIGHLIGHT_MAX_CHARS + 1), "a.py")).toBeNull();
    expect(highlightToFragment("x".repeat(HIGHLIGHT_MAX_CHARS), "a.py")).not.toBeNull();
  });

  it("空內容:回傳空片段(不是 null)", () => {
    expect(html(highlightToFragment("", "a.py")!).textContent).toBe("");
  });
});
