import { describe, expect, it } from "vitest";
import { allSteps, loadWorkflow, readWorkflowText, workflowFiles } from "./helpers/workflows.ts";

const files = workflowFiles();

it("至少有 test.yml、deploy.yml 與 backup.yml(避免規則因為沒有檔案而空轉通過)", () => {
  expect(files).toEqual(expect.arrayContaining(["test.yml", "deploy.yml", "backup.yml"]));
});

describe.each(files)("%s", (file) => {
  const wf = loadWorkflow(file);
  const text = readWorkflowText(file);

  it("每個第三方 action 都以 40 字元 commit SHA 釘選(本地 ./ 重用除外)", () => {
    const uses = [
      ...allSteps(wf).flatMap((s) => (s.uses ? [s.uses] : [])),
      ...Object.values(wf.jobs).flatMap((j) => (j.uses ? [j.uses] : [])),
    ].filter((u) => !u.startsWith("./"));

    const unpinned = uses.filter((u) => !/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/.test(u));
    expect(unpinned).toEqual([]);
  });

  it("最上層 permissions 只給 contents: read", () => {
    expect(wf.permissions).toEqual({ contents: "read" });
  });

  it("每個 checkout 都不留存憑證(persist-credentials: false)", () => {
    const checkouts = allSteps(wf).filter((s) => s.uses?.startsWith("actions/checkout@"));
    expect(checkouts.length).toBeGreaterThan(0);
    for (const step of checkouts) {
      expect(step.with?.["persist-credentials"]).toBe(false);
    }
  });

  it("每個 setup-node 都讀 .node-version,版本與本機一致", () => {
    for (const step of allSteps(wf).filter((s) => s.uses?.startsWith("actions/setup-node@"))) {
      expect(step.with?.["node-version-file"]).toBe(".node-version");
      expect(step.with?.["node-version"]).toBeUndefined();
    }
  });

  it("不使用 pull_request_target,run 腳本不內嵌 github / inputs 表達式(防注入),一律走 env", () => {
    expect(Object.keys(wf.on)).not.toContain("pull_request_target");
    for (const step of allSteps(wf)) {
      expect(step.run ?? "").not.toMatch(/\$\{\{\s*(github|inputs|steps|needs)\./);
    }
  });

  it("不含任何 Supabase 憑證或 legacy / secret key 字樣", () => {
    expect(text).not.toMatch(/secrets\.SUPABASE/i);
    expect(text).not.toMatch(/sb_secret_|service_role/i);
  });
});

describe("密鑰使用範圍", () => {
  // 允許的機密:Cloudflare 兩把、GITHUB_TOKEN,以及 BACKUP_DB_URL(唯讀備份角色的 pooler 連線字串),
  // 且它只可出現在 backup.yml(細部規則:test/node/workflow-backup.test.ts)。
  it("所有 workflow 引用的 secrets 只可能是 Cloudflare 兩把、BACKUP_DB_URL 與內建 GITHUB_TOKEN;Cloudflare 兩把只在 deploy.yml,BACKUP_DB_URL 只在 backup.yml", () => {
    let seenBackup = false;
    for (const file of files) {
      const used = [...readWorkflowText(file).matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]!);
      for (const name of used) {
        expect(["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "BACKUP_DB_URL", "GITHUB_TOKEN"]).toContain(name);
        if (name.startsWith("CLOUDFLARE_")) expect(file).toBe("deploy.yml");
        if (name === "BACKUP_DB_URL") {
          expect(file).toBe("backup.yml");
          seenBackup = true;
        }
      }
    }
    expect(seenBackup, "backup.yml 應該引用 BACKUP_DB_URL(否則這條規則空轉)").toBe(true);
  });
});

describe("persist-credentials: false 的工作不能有需要憑證的 git 指令", () => {
  // checkout 設了 persist-credentials: false → 工作目錄裡沒有 token → `git fetch` / `git pull` / `git push` 會失敗。
  // deploy.yml 的 verify-tag-on-main 就是這樣在第一次部署時失敗的:fetch-depth: 0 已取回所有分支與標籤,直接用本地的 origin/main 即可。
  it("所有 workflow:同一個工作若有 persist-credentials: false 的 checkout,run 裡就不能出現 git fetch / pull / push / ls-remote", () => {
    let checked = 0;
    for (const file of files) {
      const wf = loadWorkflow(file);
      for (const [name, job] of Object.entries(wf.jobs)) {
        const steps = job.steps ?? [];
        const noCreds = steps.some((s) => s.uses?.startsWith("actions/checkout@") && s.with?.["persist-credentials"] === false);
        if (!noCreds) continue;
        checked++;
        for (const step of steps) {
          const commands = (step.run ?? "").split("\n").filter((l) => !l.trim().startsWith("#")).join("\n"); // 注解不算指令
          expect(commands, `${file} / ${name}`).not.toMatch(/\bgit\s+(fetch|pull|push|ls-remote)\b/);
        }
      }
    }
    expect(checked, "沒有任何工作被檢查到(規則空轉)").toBeGreaterThanOrEqual(5);
  });

  it("deploy.yml 的 verify-tag-on-main:fetch-depth: 0 取回全部,並以本地的 refs/remotes/origin/main 驗證(找不到就失敗,不是跳過)", () => {
    const job = loadWorkflow("deploy.yml").jobs["verify-tag-on-main"]!;
    const checkout = job.steps!.find((s) => s.uses?.startsWith("actions/checkout@"))!;
    expect(checkout.with?.["fetch-depth"]).toBe(0);
    const run = job.steps!.map((s) => s.run ?? "").join("\n");
    expect(run).toContain("git rev-parse --verify --quiet refs/remotes/origin/main");
    expect(run).toMatch(/git merge-base --is-ancestor "\$GITHUB_SHA" origin\/main/);
    // 找不到 origin/main 時必須「失敗」:rev-parse 那一行後面緊接著 `|| { …; exit 1; }`(不能是 `|| true`)
    expect(run).toMatch(/refs\/remotes\/origin\/main[^\n]*\\\n\s*\|\| \{[^}\n]*exit 1; \}/);
  });
});

describe("相依稽核(test.yml 的 audit 工作)", () => {
  // 開發工具(vite / vitest 的間接相依)的通報不會進 Worker 或前端;只審會被部署的相依,
  // 否則一個沒有修補版的開發期 ReDoS 通報會讓 CI 永遠紅燈。
  it("npm audit 只審正式相依(--omit=dev),門檻仍是 high", () => {
    const wf = loadWorkflow("test.yml");
    const runs = allSteps(wf).flatMap((s) => (s.run ? [s.run] : []));
    const audits = runs.filter((r) => /\bnpm audit\b/.test(r));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatch(/--omit=dev/);
    expect(audits[0]).toMatch(/--audit-level=high/);
  });
});
