// Lighthouse(行動模擬)量測首頁,只回報、不阻擋。啟動與 e2e 相同的假環境(假 Supabase + wrangler dev),
// 量完把摘要寫進 GitHub 工作摘要($GITHUB_STEP_SUMMARY),完整報告放在 lighthouse-report/。
// 前置:npm ci(根目錄)、npm ci --prefix tools/lighthouse、npx playwright install chromium、npm run build(與 e2e 相同的建置)。
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { E2E } from "../e2e/constants.ts";
import { MOCK_SUPABASE_COMMAND, wranglerDevCommand } from "../e2e/servers.ts";
import { summarizeLighthouse } from "./lib/lighthouse-summary.ts";
import { deriveLocalWranglerConfig } from "./lib/local-wrangler-config.ts";

const OUT_DIR = "lighthouse-report";
const REPORT_BASE = `${OUT_DIR}/report`;
const LIGHTHOUSE_CLI = "tools/lighthouse/node_modules/lighthouse/cli/index.js";

deriveLocalWranglerConfig("./wrangler.jsonc", "./wrangler.e2e.jsonc", { enforceRoot: true, apiRateLimitPerMinute: E2E.apiRateLimitPerMinute });

const children: ChildProcess[] = [];
const start = (command: string) => {
  // detached:自成一個程序群組,結束時整組一起收掉(wrangler dev 底下還有 workerd)
  const child = spawn(command, { shell: true, stdio: ["ignore", "ignore", "inherit"], detached: true });
  children.push(child);
  return child;
};
const stopAll = () => {
  for (const child of children) {
    try {
      if (child.pid) process.kill(-child.pid, "SIGTERM");
    } catch {
      // 已經結束
    }
  }
};
process.on("SIGINT", () => (stopAll(), process.exit(130)));
process.on("SIGTERM", () => (stopAll(), process.exit(143)));

async function waitFor(url: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // 還沒起來
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`等不到 ${url}(${timeoutMs / 1000} 秒)`);
}

try {
  start(MOCK_SUPABASE_COMMAND);
  await waitFor(`${E2E.supabaseUrl}/auth/v1/.well-known/jwks.json`, 30_000);
  start(wranglerDevCommand());
  await waitFor(`${E2E.workerUrl}/api/health`, 120_000);

  const { chromium } = await import("@playwright/test");
  mkdirSync(OUT_DIR, { recursive: true });
  const run = spawnSync(
    process.execPath,
    [LIGHTHOUSE_CLI, `${E2E.workerUrl}/`, "--output=json", "--output=html", `--output-path=${REPORT_BASE}`, "--form-factor=mobile", "--chrome-flags=--headless=new --no-sandbox --disable-gpu"],
    { stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, CHROME_PATH: chromium.executablePath() } },
  );
  if (run.status !== 0) throw new Error(`Lighthouse 結束碼 ${run.status}`);

  const markdown = summarizeLighthouse(JSON.parse(readFileSync(`${REPORT_BASE}.report.json`, "utf8")));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
  console.log(markdown);
} catch (error) {
  console.error(`lighthouse-cli: ${error instanceof Error ? error.message : "失敗"}`);
  process.exitCode = 1;
} finally {
  stopAll();
}
