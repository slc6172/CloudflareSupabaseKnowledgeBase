import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { allSteps, loadWorkflow, readWorkflowText, workflowFiles, type Job, type Step } from "./helpers/workflows.ts";

// Lighthouse 工作:行動模擬、只回報、不阻擋。重點:(1) 失敗不能讓 CI 變紅,也不能擋部署;(2) 不碰任何密鑰;
// (3) 它的相依在獨立的 tools/lighthouse(自己的鎖定檔,不污染根目錄的 npm audit),且鎖定檔沒有 14 天內才發布的版本(由產生方式保證,這裡守住格式)。
const root = resolve(import.meta.dirname, "../..");
const wf = loadWorkflow("lighthouse.yml");
const job = wf.jobs.lighthouse as Job | undefined;
const steps = (j: Job): Step[] => j.steps ?? [];

describe("lighthouse.yml 的觸發器:不能被發版流程帶進去", () => {
  // deploy.yml 以 workflow_call 呼叫 test.yml;如果 Lighthouse 留在 test.yml,每次發版的 test 都會多等它(最長 15 分鐘)。
  it("只有 pull_request / push(main)/ 手動;沒有 workflow_call、沒有標籤觸發", () => {
    expect(Object.keys(wf.on).sort()).toEqual(["pull_request", "push", "workflow_dispatch"]);
    const push = wf.on.push as { branches?: string[]; tags?: unknown } | null;
    expect(push?.branches).toEqual(["main"]);
    expect(push?.tags).toBeUndefined();
  });
  it("test.yml 完全沒有 lighthouse(它會被 deploy.yml 以 workflow_call 帶進發版流程)", () => {
    expect(readWorkflowText("test.yml").toLowerCase()).not.toContain("lighthouse");
  });
});

describe("lighthouse.yml 的 lighthouse 工作", () => {
  it("存在,且 continue-on-error:true(失敗不讓整個 workflow 變紅)", () => {
    expect(job).toBeTruthy();
    expect((job as unknown as { "continue-on-error"?: boolean })["continue-on-error"]).toBe(true);
  });
  it("沒有其他工作 needs 它(不擋任何東西);其他 workflow(含 deploy.yml、test.yml)完全沒提到 lighthouse", () => {
    for (const [name, j] of Object.entries(wf.jobs) as Array<[string, Job]>) {
      const needs = ([] as string[]).concat((j.needs as string | string[] | undefined) ?? []);
      expect(needs, name).not.toContain("lighthouse");
    }
    for (const f of workflowFiles().filter((x) => x !== "lighthouse.yml")) expect(readWorkflowText(f).toLowerCase(), f).not.toContain("lighthouse");
  });
  it("不使用任何 secrets;不自己要求額外權限(沿用最上層 contents: read)", () => {
    expect(JSON.stringify(job)).not.toMatch(/secrets\./);
    expect((job as Job).permissions).toBeUndefined();
  });
  it("安裝:根目錄 npm ci、獨立工作區 npm ci(--prefix tools/lighthouse --ignore-scripts)、Playwright chromium(含系統相依)", () => {
    const runs = steps(job!).map((s) => s.run ?? "");
    expect(runs.some((r) => /^npm ci$/.test(r.trim()))).toBe(true);
    expect(runs.some((r) => /npm ci --prefix tools\/lighthouse --ignore-scripts/.test(r))).toBe(true);
    expect(runs.some((r) => /playwright install --with-deps chromium/.test(r))).toBe(true);
  });
  it("相依稽核只回報:對 tools/lighthouse 跑一次 npm audit,該步驟 continue-on-error:true(有漏洞時留下警示,但不讓後面的量測被跳過)", () => {
    const list = steps(job!);
    const audits = list.filter((s) => /\bnpm audit\b/.test(s.run ?? ""));
    expect(audits).toHaveLength(1);
    expect(audits[0]!.run).toMatch(/--prefix tools\/lighthouse/);
    expect((audits[0] as unknown as { "continue-on-error"?: boolean })["continue-on-error"]).toBe(true);
    const install = list.findIndex((s) => /npm ci --prefix tools\/lighthouse/.test(s.run ?? ""));
    expect(list.indexOf(audits[0]!)).toBeGreaterThan(install); // 先安裝(鎖定檔已驗證)再稽核
  });
  it("建置時帶與 e2e 相同的 SUPABASE_URL(CSP 的 connect-src 在建置時決定);之後才執行 lighthouse-cli", () => {
    const list = steps(job!);
    const build = list.findIndex((s) => /npm run build/.test(s.run ?? ""));
    const run = list.findIndex((s) => /node scripts\/lighthouse-cli\.ts/.test(s.run ?? ""));
    expect(build).toBeGreaterThanOrEqual(0);
    expect(list[build]!.env?.SUPABASE_URL).toBe("http://127.0.0.1:54321");
    expect(run).toBeGreaterThan(build);
  });
  it("報告以 if: always() 上傳(失敗時也留下現場),只保留 14 天以內", () => {
    const up = steps(job!).filter((s) => s.uses?.startsWith("actions/upload-artifact@"));
    expect(up).toHaveLength(1);
    expect(up[0]!.if).toBe("always()");
    expect(String(up[0]!.with!.path)).toBe("lighthouse-report/");
    expect(Number(up[0]!.with!["retention-days"])).toBeLessThanOrEqual(14);
    expect(up[0]!.with!["if-no-files-found"]).toBe("warn");
  });
  it("整個 workflow 的 Lighthouse 數量:所有 run 裡提到 lighthouse 的只有這個工作", () => {
    for (const [name, j] of Object.entries(wf.jobs) as Array<[string, Job]>) {
      if (name === "lighthouse") continue;
      expect(JSON.stringify(j).toLowerCase(), name).not.toContain("lighthouse");
    }
    expect(allSteps(wf).some((s) => /lighthouse/.test(s.run ?? ""))).toBe(true);
  });
});

describe("tools/lighthouse 獨立工作區", () => {
  const pkg = JSON.parse(readFileSync(resolve(root, "tools/lighthouse/package.json"), "utf8")) as { private?: boolean; scripts?: unknown; devDependencies?: Record<string, string>; dependencies?: unknown };
  const lock = JSON.parse(readFileSync(resolve(root, "tools/lighthouse/package-lock.json"), "utf8")) as { packages: Record<string, { version?: string; resolved?: string; integrity?: string; hasInstallScript?: boolean }> };
  it("private、沒有 scripts(不會執行任何腳本)、只有一個開發相依:lighthouse,版本是精確值(無 ^ ~)", () => {
    expect(pkg.private).toBe(true);
    expect(pkg.scripts).toBeUndefined();
    expect(pkg.dependencies).toBeUndefined();
    expect(Object.keys(pkg.devDependencies ?? {})).toEqual(["lighthouse"]);
    expect(pkg.devDependencies!.lighthouse).toMatch(/^\d+\.\d+\.\d+$/);
  });
  it("鎖定檔:lighthouse 版本與 package.json 一致;每個套件都有 resolved(registry 網址)與 integrity;沒有 git / file 來源", () => {
    expect(lock.packages["node_modules/lighthouse"]?.version).toBe(pkg.devDependencies!.lighthouse);
    const entries = Object.entries(lock.packages).filter(([k]) => k !== "");
    expect(entries.length).toBeGreaterThan(50);
    for (const [name, p] of entries) {
      expect(p.resolved, name).toMatch(/^https:\/\/registry\.npmjs\.org\//);
      expect(p.integrity, name).toMatch(/^sha(256|384|512)-/);
    }
  });
  it(".gitignore 擋住 lighthouse-report/(不把報告誤提交)", () => {
    expect(readFileSync(resolve(root, ".gitignore"), "utf8").split("\n")).toContain("lighthouse-report/");
  });
});
