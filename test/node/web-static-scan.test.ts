import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const WEB = resolve(import.meta.dirname, "../../src/web");
const files = readdirSync(WEB).filter((f) => f.endsWith(".ts"));

// 前端不得用字串生成 HTML 或執行字串程式碼:所有內容一律以 createElement + textContent 建構(也是 Trusted Types 的前提)。
const FORBIDDEN: Array<[string, RegExp]> = [
  ["innerHTML", /\.innerHTML\b/],
  ["outerHTML", /\.outerHTML\b/],
  ["insertAdjacentHTML", /insertAdjacentHTML\s*\(/],
  ["document.write", /document\.write(ln)?\s*\(/],
  ["eval", /\beval\s*\(/],
  ["new Function", /new\s+Function\s*\(/],
  ["setTimeout 字串", /set(Timeout|Interval)\s*\(\s*["'`]/],
  ["localStorage / sessionStorage(token 與機密不可存在瀏覽器儲存)", /\b(localStorage|sessionStorage)\b/],
  ["document.cookie(cookie 一律 HttpOnly,前端不碰)", /document\.cookie/],
];

describe("src/web 靜態掃描", () => {
  it("至少掃到前端檔案(避免目錄改名後掃描空轉)", () => {
    expect(files).toEqual(
      expect.arrayContaining(["api.ts", "app.ts", "auth-area.ts", "detail.ts", "dom.ts", "list.ts", "login.ts", "main.ts", "markdown.ts", "nav.ts", "router.ts", "turnstile.ts"]),
    );
  });

  it.each(FORBIDDEN)("不使用 %s", (_name, pattern) => {
    const offenders = files.filter((f) => pattern.test(readFileSync(join(WEB, f), "utf8")));

    expect(offenders).toEqual([]);
  });
});
