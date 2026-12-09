import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// 為什麼要有這個測試:用 GitHub 網頁的「Upload files」更新專案時,拖進去的「個別檔案」只會留下檔名、丟掉原本的資料夾路徑,
// 於是 src/web/list.ts 變成根目錄的 list.ts、.github/workflows/test.yml 變成根目錄的 test.yml(真實發生過:一次 commit 清掉 30 多個這種平放檔案)。
// 同名檔案被複製到同一個資料夾時,作業系統還會改名成 `package-lock (1).json`;瀏覽器存檔時也會把只有副檔名的檔名(.gitattributes)存成 `download`。
// CI 的 `npm ci` 或別的測試會用很難懂的訊息失敗,這裡用白話講出原因。
//
// 看的是「git 追蹤中 + 尚未追蹤但沒被 .gitignore 擋掉」的檔案(commit 之前在本機跑 npm test 就會發現),已從工作目錄刪除的不算。
const root = resolve(import.meta.dirname, "../..");
const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: root, encoding: "utf8" })
  .split("\0")
  .filter((f) => f !== "" && existsSync(resolve(root, f)));

// 專案根目錄允許的檔案。要新增根目錄檔案時,連同這份清單一起改(這就是這個測試的用意)。
const ROOT_ALLOWED = new Set([
  ".dev.vars.example",
  ".gitattributes",
  ".gitignore",
  ".node-version",
  ".npmrc",
  "CODE_OF_CONDUCT.md",
  "CONTRIBUTING.md",
  "LICENSE",
  "README.md",
  "SECURITY.md",
  "package-lock.json",
  "package.json",
  "playwright.config.ts",
  "tsconfig.json",
  "tsconfig.node.json",
  "vite.config.ts",
  "vitest.config.ts",
  "wrangler.jsonc",
]);

// 把可能的原因說出來
function explain(file: string): string {
  if (/ \(\d+\)(\.[^.]+)?$/.test(file)) return "檔名帶 (1):同名檔案被複製進同一個資料夾(例如兩個 package-lock.json)被作業系統改了名";
  if (file === "download") return "檔名是 download:瀏覽器把只有副檔名的檔案(例如 .gitattributes)存成了 download";
  if (/\.(ts|tsx|css|sql|sh)$/.test(file) || /\.(yml|yaml)$/.test(file) || /\.test\./.test(file)) return "子資料夾裡的檔案被放到根目錄,原本的路徑遺失了(網頁上傳個別檔案會這樣)";
  return "不在根目錄允許的清單內";
}

describe("repo 版面", () => {
  it("根目錄只有允許的檔案(個別檔案被平放到根目錄、或被改名,都會在這裡現形)", () => {
    const stray = files.filter((f) => !f.includes("/") && !ROOT_ALLOWED.has(f));
    expect(
      stray.map((f) => `${f}  ← ${explain(f)}`),
      "根目錄出現不該有的檔案。用 git 以完整的資料夾結構更新專案(解壓縮後 cp -a / 整個資料夾取代),不要在 GitHub 網頁上拖放個別檔案;改正後這些平放的檔案要刪掉",
    ).toEqual([]);
  });

  it("任何資料夾裡都沒有檔名帶 (1)、(2)… 的重複檔案", () => {
    const dup = files.filter((f) => / \(\d+\)(\.[^.]+)?$/.test(basename(f)) || / \(\d+\)(\.[^.]+)?$/.test(f));
    expect(dup, "檔名帶 (1) 通常是同名檔案複製衝突;確認哪一份才是對的,另一份刪掉").toEqual([]);
  });

  it("兩個同名的 package-lock.json 各在自己的位置(根目錄與 tools/lighthouse/)", () => {
    const locks = files.filter((f) => basename(f) === "package-lock.json").sort();
    expect(locks).toEqual(["package-lock.json", "tools/lighthouse/package-lock.json"]);
  });
});
