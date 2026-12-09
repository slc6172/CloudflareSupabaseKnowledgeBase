// 用法:node scripts/check-public-vars-cli.ts [wrangler.jsonc 路徑]
// 由 deploy.yml 的 public-vars 工作在部署「之前」呼叫:wrangler.jsonc 的公開設定不完整或不合法 → 結束碼 1,部署不會進行。
// 結束碼:0 合格;1 有設定問題;2 讀不到或不是合法的 JSONC。絕不印出設定值。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseJsonc } from "./lib/jsonc.ts";
import { checkPublicVars } from "./lib/public-vars.ts";

const path = process.argv[2] ?? resolve(import.meta.dirname, "../wrangler.jsonc");

let vars: unknown;
try {
  vars = (parseJsonc(readFileSync(path, "utf8")) as { vars?: unknown } | null)?.vars;
} catch {
  console.error("讀不到 wrangler.jsonc,或內容不是合法的 JSONC(語法錯誤:漏逗號、引號、括號?)。");
  process.exit(2);
}

const problems = checkPublicVars(vars);
if (problems.length > 0) {
  console.error("wrangler.jsonc 的公開設定不完整或不合法,部署已停止(線上會因設定不合法而全面回 503):");
  for (const problem of problems) console.error(`✗ ${problem}`);
  console.error("修正:把這些公開值填進 wrangler.jsonc 的 vars → 提交到 main → 打一個新的標籤(不要重用已存在的標籤)。這些都是公開值,不是機密。");
  process.exit(1);
}
console.log("wrangler.jsonc 的公開設定檢查通過(未印出任何值)");
