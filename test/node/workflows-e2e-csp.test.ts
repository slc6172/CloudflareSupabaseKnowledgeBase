import { describe, expect, it } from "vitest";
import { E2E } from "../../e2e/constants.ts";
import { allSteps, loadWorkflow, workflowFiles } from "./helpers/workflows.ts";

// 瀏覽器直傳 Supabase Storage,頁面 CSP 的 connect-src 由「建置時」的 SUPABASE_URL 決定(見 vite.config.ts)。
// - e2e 任務的建置必須帶假 Supabase 的網址,否則瀏覽器層級 e2e 的直傳會被 CSP 擋下;
//   lighthouse.yml 的建置也是在「假環境」(同一組假 Supabase + wrangler dev)上量測,所以同樣必須帶假網址;
// - 其他任何建置(尤其是部署)都不能帶:部署要用 wrangler.jsonc 的 vars.SUPABASE_URL(擁有者填的真實專案)。
const buildSteps = (file: string, job?: string) => {
  const wf = loadWorkflow(file);
  const steps = job ? (wf.jobs[job]?.steps ?? []) : allSteps(wf);
  return steps.filter((s) => /npm run build\b/.test(s.run ?? ""));
};

describe("CI 建置與頁面 CSP 的 Supabase 來源", () => {
  it("test.yml 的 e2e 任務:建置步驟把 SUPABASE_URL 設成 e2e 假 Supabase 的網址", () => {
    const steps = buildSteps("test.yml", "e2e");
    expect(steps).toHaveLength(1);
    expect(steps[0]!.env?.SUPABASE_URL).toBe(E2E.supabaseUrl);
  });

  it("lighthouse.yml 的 lighthouse 任務:建置步驟帶的是同一個假 Supabase 網址(量測的是假環境,不是正式專案)", () => {
    const steps = buildSteps("lighthouse.yml", "lighthouse");
    expect(steps).toHaveLength(1);
    expect(steps[0]!.env?.SUPABASE_URL).toBe(E2E.supabaseUrl);
  });

  it("其他所有建置步驟(含部署流程)都沒有設 SUPABASE_URL,一律沿用 wrangler.jsonc", () => {
    for (const file of workflowFiles()) {
      const wf = loadWorkflow(file);
      for (const [name, job] of Object.entries(wf.jobs)) {
        if ((file === "test.yml" && name === "e2e") || (file === "lighthouse.yml" && name === "lighthouse")) continue; // 兩者都在假環境上跑
        for (const step of job.steps ?? []) {
          if (!/npm run build\b/.test(step.run ?? "")) continue;
          expect(step.env?.SUPABASE_URL, `${file} / ${name}`).toBeUndefined();
        }
      }
    }
  });
});
