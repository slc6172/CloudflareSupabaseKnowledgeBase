import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import css from "highlight.js/lib/languages/css";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import lua from "highlight.js/lib/languages/lua";
import php from "highlight.js/lib/languages/php";
import python from "highlight.js/lib/languages/python";
import r from "highlight.js/lib/languages/r";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import scss from "highlight.js/lib/languages/scss";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

// 程式碼預覽的上色。這個模組只會被動態載入(第一次預覽程式碼時),不計入初始路由的 JavaScript。
// - 只註冊上傳白名單裡的程式碼副檔名會用到的語言(用 highlight.js 預設匯入會把 190+ 種語言全打包進來)。
// - highlight() 回傳的是 HTML 字串:全站不用 innerHTML,所以經 DOMPurify 轉成 DocumentFragment,
//   而且只允許 <span class=...>(hljs 只會輸出這個);檔案內容裡的 HTML 本來就會被 hljs 跳脫成文字。
const REGISTERED = { bash, c, cpp, csharp, css, go, ini, java, javascript, json, kotlin, lua, php, python, r, ruby, rust, scss, sql, swift, typescript, xml, yaml };
for (const [name, definition] of Object.entries(REGISTERED)) hljs.registerLanguage(name, definition);
export const HIGHLIGHT_LANGUAGES = Object.keys(REGISTERED);

/** 超過這個字數就不上色(上色在主執行緒同步執行,太大會卡住畫面);呼叫端改顯示純文字 */
export const HIGHLIGHT_MAX_CHARS = 200_000;

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  py: "python", ts: "typescript", tsx: "typescript", jsx: "javascript", json: "json", yaml: "yaml", yml: "yaml", toml: "ini", ini: "ini",
  sh: "bash", bash: "bash", sql: "sql", go: "go", rs: "rust", java: "java", kt: "kotlin", c: "c", h: "c", cpp: "cpp", hpp: "cpp",
  cs: "csharp", rb: "ruby", php: "php", swift: "swift", lua: "lua", r: "r", css: "css", scss: "scss", vue: "xml",
};

/** 由檔名決定語言;txt / log / csv / tsv / 未知 / 沒有副檔名 → null(純文字) */
export function languageForFileName(fileName: string): string | null {
  const dot = fileName.lastIndexOf(".");
  if (dot < 0 || dot === fileName.length - 1) return null;
  const ext = fileName.slice(dot + 1).toLowerCase();
  return Object.hasOwn(LANGUAGE_BY_EXTENSION, ext) ? (LANGUAGE_BY_EXTENSION[ext] ?? null) : null;
}

export function highlightToFragment(text: string, fileName: string): DocumentFragment | null {
  const language = languageForFileName(fileName);
  if (language === null || text.length > HIGHLIGHT_MAX_CHARS) return null;
  const { value } = hljs.highlight(text, { language, ignoreIllegals: true });
  return DOMPurify.sanitize(value, { RETURN_DOM_FRAGMENT: true, ALLOWED_TAGS: ["span"], ALLOWED_ATTR: ["class"] });
}
