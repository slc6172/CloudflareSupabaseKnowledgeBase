import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { scanText } from "./helpers/secret-scan.ts";

const root = resolve(import.meta.dirname, "../..");

// 測試用的假機密一律「執行時拼接」,避免這個檔案本身被掃描器當成洩漏。
const fake = {
  supabaseSecret: ["sb", "secret", "AbCdEfGhIjKlMnOpQrStUvWxYz012345"].join("_"),
  legacyJwt: ["eyJhbGciOiJIUzI1NiJ9", "eyJyb2xlIjoic2VydmljZV9yb2xlIn0", "c2lnbmF0dXJlc2lnbmF0dXJl"].join("."),
  pem: ["-----BEGIN", "PRIVATE KEY-----"].join(" "),
  age: ["AGE", "SECRET", "KEY", "1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ"].join("-"),
  google: "AIza" + "SyA1234567890abcdefghijklmnopqrstuv",
  cfToken: "CLOUDFLARE_API_TOKEN=" + "abcdEFGH1234abcdEFGH1234abcdEFGH1234abcd",
};

describe("scanText(掃描器本身)", () => {
  it.each(Object.entries(fake))("會抓到 %s", (_name, secret) => {
    expect(scanText(`const x = "${secret}";`).length).toBeGreaterThan(0);
  });

  it("正常內容不誤判:一般 JWT 欄位名稱、sb_secret_ 字樣出現在說明文字、短字串", () => {
    expect(scanText("// 不可使用 sb_secret_ 金鑰;改用 publishable key")).toEqual([]);
    expect(scanText("const token = getToken(); const eyes = 'eyJ';")).toEqual([]);
    expect(scanText("CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}")).toEqual([]);
  });
});

describe("整個 repo(已追蹤與未被忽略的新檔)", () => {
  const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\n")
    .filter((f) => f !== "" && !f.startsWith("docs/") && !/\.(png|jpg|ico|woff2?|lock)$/.test(f) && f !== "package-lock.json");

  it("程式碼與設定不含任何疑似機密(sb_secret_ / legacy JWT key / 私鑰 / age 私鑰 / API token)", () => {
    const findings = files.flatMap((file) =>
      scanText(readFileSync(resolve(root, file), "utf8")).map((rule) => `${file}: ${rule}`),
    );

    expect(findings).toEqual([]);
  });

  it(".gitignore 擋住 .dev.vars 與 .env 類檔案(本機密鑰檔不得進版控)", () => {
    const ignore = readFileSync(resolve(root, ".gitignore"), "utf8").split("\n");

    expect(ignore).toEqual(expect.arrayContaining([".dev.vars", ".dev.vars.*", ".env", ".env.*"]));
  });
});
