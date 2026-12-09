import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseJsonc } from "./jsonc.ts";

// 由 wrangler.jsonc 派生「本機測試用」設定檔 wrangler.local.jsonc:只去掉 `ai` binding,其餘逐項相同。
//
// 為什麼:Workers AI binding 在本機開發也「一律連到 Cloudflare 帳號並計費」(官方文件,2026-11-02;remote: false 會直接報錯),
// 沒有帳號憑證的環境(CI、本機未登入)啟動 vitest 的 workerd 或 `wrangler dev` 會直接失敗。測試與 e2e 一律以假的嵌入器取代 AI,
// 所以用這份派生檔;部署與部署後烟霧測試仍使用原本的 wrangler.jsonc(單一事實來源,不分叉)。
// 相對路徑(main、assets 等)以設定檔所在位置解析,所以派生檔必須放在 repo 根目錄。
//
// apiRateLimitPerMinute(只給 e2e 的派生檔用):放寬 API_RATE_LIMITER 的 limit,其餘不變。粗略限流以 IP 為鍵,
// 而 wrangler dev 會把每個請求的 cf-connecting-ip 當成同一個本機位址,整套 e2e 因此共用一個計數(正式上限每分鐘 120 次),
// 跑得快就被擋下(429),結果隨速度波動。正式設定(wrangler.jsonc)與 vitest 用的派生檔都不放寬。
export function deriveLocalWranglerConfig(
  sourcePath: string,
  targetPath: string,
  options: { projectRoot?: string; enforceRoot?: boolean; apiRateLimitPerMinute?: number } = {},
): void {
  if (options.apiRateLimitPerMinute !== undefined && !(Number.isSafeInteger(options.apiRateLimitPerMinute) && options.apiRateLimitPerMinute > 0)) {
    throw new Error("apiRateLimitPerMinute 必須是正整數");
  }
  if (options.enforceRoot && dirname(resolve(targetPath)) !== resolve(options.projectRoot ?? process.cwd())) {
    throw new Error("派生設定檔必須放在 repo 根目錄(wrangler 以設定檔位置解析 main 與 assets 的相對路徑)");
  }
  const source = parseJsonc(readFileSync(sourcePath, "utf8")) as Record<string, unknown>;
  const { ai: _ai, ...rest } = source;
  if (options.apiRateLimitPerMinute !== undefined) {
    const limits = Array.isArray(rest.ratelimits) ? (rest.ratelimits as Array<Record<string, unknown>>) : [];
    if (!limits.some((r) => r.name === "API_RATE_LIMITER")) throw new Error("找不到 API_RATE_LIMITER(無法放寬粗略限流)");
    rest.ratelimits = limits.map((r) => (r.name === "API_RATE_LIMITER" ? { ...r, simple: { ...(r.simple as Record<string, unknown>), limit: options.apiRateLimitPerMinute } } : r));
  }
  const content = `// 自動產生,不要手改、不要提交:由 wrangler.jsonc 派生,只去掉 ai binding(本機測試沒有 Cloudflare 帳號憑證);e2e 的派生檔另放寬粗略限流。\n${JSON.stringify(rest, null, 2)}\n`;
  // 內容沒變就不碰檔案;要寫就「寫暫存檔再改名」(原子):Playwright 的設定檔會被主程序與每個 worker 程序各載入一次,
  // 同時 wrangler dev 可能正在讀它——直接覆寫會讓它讀到空檔案(ValueExpected)。
  if (existsSync(targetPath) && readFileSync(targetPath, "utf8") === content) return;
  mkdirSync(dirname(resolve(targetPath)), { recursive: true });
  const temp = `${targetPath}.${process.pid}.tmp`;
  writeFileSync(temp, content);
  renameSync(temp, targetPath);
}
