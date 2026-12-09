import { describe, expect, it } from "vitest";
import { allSteps, loadWorkflow, readWorkflowText } from "./helpers/workflows.ts";

describe("deploy.yml:只有版本標籤、先過測試、標籤必須在 main 上", () => {
  const deploy = loadWorkflow("deploy.yml");

  it("只在推上 v* 標籤時觸發;沒有 pull_request / branches / 手動觸發", () => {
    expect(deploy.on).toEqual({ push: { tags: ["v*"] } });
  });

  it("先重用 test.yml 的全部測試;deploy 工作要等測試、「標籤在 main」檢查與資料庫版本閘門都通過", () => {
    expect(deploy.jobs.test?.uses).toBe("./.github/workflows/test.yml");
    const needs = ([] as string[]).concat(deploy.jobs.deploy?.needs ?? []);
    expect(needs.sort()).toEqual(["public-vars", "schema-gate", "test", "verify-tag-on-main"]);
  });

  it("部署前檢查 wrangler.jsonc 的公開設定:獨立的工作、不需要任何密鑰、在 deploy 之前;deploy 要等它", () => {
    const job = deploy.jobs["public-vars"];
    expect(job).toBeDefined();
    const script = (job?.steps ?? []).map((s) => s.run ?? "").join("\n");
    expect(script).toMatch(/node scripts\/check-public-vars-cli\.ts/);
    expect(JSON.stringify(job)).not.toMatch(/secrets\./);
    expect(Object.keys(deploy.jobs).indexOf("public-vars")).toBeLessThan(Object.keys(deploy.jobs).indexOf("deploy"));
  });

  it("資料庫版本閘門:用 repo Variables 裡的公開值(不是 secrets)跑 schema-gate-cli,且在 deploy 之前", () => {
    const gate = deploy.jobs["schema-gate"];
    const step = (gate?.steps ?? []).find((s) => /schema-gate-cli/.test(s.run ?? ""));

    expect(step?.env?.SUPABASE_URL).toBe("${{ vars.SUPABASE_URL }}");
    expect(step?.env?.SUPABASE_PUBLISHABLE_KEY).toBe("${{ vars.SUPABASE_PUBLISHABLE_KEY }}");
    const deployIdx = Object.keys(deploy.jobs).indexOf("deploy");
    expect(Object.keys(deploy.jobs).indexOf("schema-gate")).toBeLessThan(deployIdx);
  });

  it("apply bundle:每個標籤產出 schema-bundle artifact(取得完整標籤歷史才算得出「自上一個標籤以來」),且不依賴閘門,閘門失敗時仍可下載", () => {
    const bundle = deploy.jobs.bundle;
    const checkout = (bundle?.steps ?? []).find((s) => s.uses?.startsWith("actions/checkout@"));
    const upload = (bundle?.steps ?? []).find((s) => s.uses?.startsWith("actions/upload-artifact@"));

    expect(checkout?.with?.["fetch-depth"]).toBe(0);
    expect((bundle?.steps ?? []).some((s) => /migrations-cli\.ts bundle schema-bundle\.sql/.test(s.run ?? ""))).toBe(true);
    expect(upload?.with?.name).toBe("schema-bundle");
    expect(([] as string[]).concat(bundle?.needs ?? [])).toEqual(["test"]);
  });

  it("標籤檢查以 merge-base --is-ancestor 確認標籤的 commit 在 origin/main 上", () => {
    const script = (deploy.jobs["verify-tag-on-main"]?.steps ?? []).map((s) => s.run ?? "").join("\n");
    expect(script).toMatch(/git merge-base --is-ancestor "\$GITHUB_SHA" origin\/main/);
  });

  it("以 wrangler-action 執行 deploy,金鑰只來自 CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID", () => {
    const step = allSteps(deploy).find((s) => s.uses?.startsWith("cloudflare/wrangler-action@"));
    expect(step?.with?.command).toBe("deploy");
    expect(step?.with?.apiToken).toBe("${{ secrets.CLOUDFLARE_API_TOKEN }}");
    expect(step?.with?.accountId).toBe("${{ secrets.CLOUDFLARE_ACCOUNT_ID }}");
  });

  it("部署後立刻跑煙霧測試,目標網址取自部署步驟的輸出", () => {
    const smoke = allSteps(deploy).find((s) => /smoke-cli/.test(s.run ?? ""));
    expect(smoke?.env?.DEPLOYMENT_URL).toMatch(/steps\.deploy\.outputs\.deployment-url/);
  });
});

describe("test.yml:PR 與推送只跑測試,絕不部署", () => {
  const test = loadWorkflow("test.yml");

  it("由 pull_request、推送到 main、以及被 deploy.yml 重用(workflow_call)觸發", () => {
    expect(Object.keys(test.on).sort()).toEqual(["pull_request", "push", "workflow_call"]);
    expect(test.on.push).toEqual({ branches: ["main"] });
  });

  it("每次 PR / 推送都檢查「已發布的遷移檔沒有被修改」,並取得完整標籤歷史", () => {
    const steps = Object.values(test.jobs).flatMap((j) => j.steps ?? []);
    const idx = steps.findIndex((s) => /migrations-cli\.ts check-immutable/.test(s.run ?? ""));
    expect(idx).toBeGreaterThan(-1);
    const unit = test.jobs.unit?.steps ?? [];
    expect(unit.find((s) => s.uses?.startsWith("actions/checkout@"))?.with?.["fetch-depth"]).toBe(0);
  });

  it("不含任何部署:沒有 wrangler-action、wrangler deploy/publish、Cloudflare 金鑰", () => {
    const text = readWorkflowText("test.yml");
    expect(text).not.toMatch(/wrangler-action/);
    expect(text).not.toMatch(/wrangler\s+(deploy|publish)/);
    expect(text).not.toMatch(/CLOUDFLARE_/);
    expect(text).not.toMatch(/secrets\./);
  });
});
