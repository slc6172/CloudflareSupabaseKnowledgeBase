import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadWorkflow, workflowFiles, type Job, type Step } from "./helpers/workflows.ts";

// 為什麼要有這些:GitHub 對沒設 timeout-minutes 的 job 預設 360 分鐘。一個卡住的步驟(apt 來源沒回應、
// wrangler dev 起不來、網路請求不回應)會一路佔用 runner 到 6 小時,私有 repo 的免費額度(每月 2000 分鐘)一次就燒掉一大塊,
// 而且 deploy 在等 test,整個發版被拖住。上限寫成測試,新增 job 時才不會忘記。
const MAX_JOB_MINUTES = 45;

describe.each(workflowFiles())("%s", (file) => {
  const wf = loadWorkflow(file);
  it(`每個 job(重用 workflow 的呼叫除外)都設了整數 timeout-minutes,且不超過 ${MAX_JOB_MINUTES} 分鐘`, () => {
    const own = Object.entries(wf.jobs).filter(([, job]) => job.uses === undefined);
    expect(own.length).toBeGreaterThan(0);
    for (const [name, job] of own) {
      const m = job["timeout-minutes"];
      expect(Number.isInteger(m), `${file} 的 job「${name}」沒有 timeout-minutes`).toBe(true);
      expect(m!, `${file} 的 job「${name}」`).toBeGreaterThan(0);
      expect(m!, `${file} 的 job「${name}」`).toBeLessThanOrEqual(MAX_JOB_MINUTES);
    }
  });
});

describe("test.yml", () => {
  const wf = loadWorkflow("test.yml");
  const stepRunning = (job: Job, run: string): Step => {
    const step = (job.steps ?? []).find((s) => s.run === run);
    expect(step, `找不到執行「${run}」的 step`).toBeDefined();
    return step!;
  };

  // 單一步驟卡住時要「失敗」而不是被整個 job 的逾時「取消」:取消時 `if: failure()` 的步驟(上傳 e2e 報告)不會執行,
  // 而且失敗訊息會指出是哪一步。所以關鍵步驟的上限要比 job 短。
  it.each([
    ["unit", "npm test"],
    ["sql", "npm run test:sql"],
    ["e2e", "npm run e2e"],
  ])("%s job:「%s」自己有上限,而且比整個 job 的上限短", (jobName, run) => {
    const job = wf.jobs[jobName]!;
    const step = stepRunning(job, run);
    expect(Number.isInteger(step["timeout-minutes"])).toBe(true);
    expect(step["timeout-minutes"]!).toBeLessThan(job["timeout-minutes"]!);
  });

  it("最上層 concurrency:同一個 ref 只留最新的 PR 測試;main 與發版(workflow_call)的測試絕不被取消;群組名稱不可和 deploy 的 `deploy` 相同(會死結)", () => {
    expect(wf.concurrency).toEqual({
      group: "test-${{ github.ref }}",
      "cancel-in-progress": "${{ github.event_name == 'pull_request' }}",
    });
  });

  it("Deno 釘在確切版本(不是浮動的 2.x):CI 的結果不該因為 Deno 出新版而在沒改程式的情況下變紅", () => {
    const step = wf.jobs.deno!.steps!.find((s) => s.uses?.startsWith("denoland/setup-deno@"));
    expect(step?.with?.["deno-version"]).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe("playwright.config.ts", () => {
  const text = readFileSync(resolve(import.meta.dirname, "../../playwright.config.ts"), "utf8");
  it("CI 有整體時限(globalTimeout),而且比 e2e step 的上限短:超時時 Playwright 會收尾並留下報告,而不是被強制中斷", () => {
    const m = /globalTimeout:\s*process\.env\.CI\s*\?\s*(\d+)\s*\*\s*60_000\s*:\s*undefined/.exec(text);
    expect(m, "playwright.config.ts 缺少 CI 用的 globalTimeout").not.toBeNull();
    const stepMinutes = loadWorkflow("test.yml").jobs.e2e!.steps!.find((s) => s.run === "npm run e2e")!["timeout-minutes"]!;
    expect(Number(m![1])).toBeLessThan(stepMinutes);
  });
});
