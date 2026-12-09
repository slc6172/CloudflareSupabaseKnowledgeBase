import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { scanText } from "./helpers/secret-scan.ts";
import { allSteps, loadWorkflow, readWorkflowText, workflowFiles, type Job, type Step } from "./helpers/workflows.ts";

// backup.yml 的斷言。重點:(1) 密鑰只在這一個 workflow、只在一個 job 的 env;(2) 觸發器不含 PR / push(密鑰不暴露給 PR 的程式碼);
// (3) 加密發生在上傳之前、artifact 只含 *.age;(4) 只有刪舊份的 job 有 actions: write,且那個 job 拿不到資料庫連線字串。
const FILE = "backup.yml";
const wf = loadWorkflow(FILE);
const text = readWorkflowText(FILE);
const jobs = Object.entries(wf.jobs) as Array<[string, Job]>;
const stepsOf = (j: Job): Step[] => j.steps ?? [];
const usesSecret = (j: Job) => /secrets\.BACKUP_DB_URL/.test(JSON.stringify(j));

describe("backup.yml 觸發器", () => {
  it("只有排程與手動觸發(沒有 pull_request / push / workflow_run 等:密鑰不暴露給 PR 的程式碼)", () => {
    expect(Object.keys(wf.on).sort()).toEqual(["schedule", "workflow_dispatch"]);
  });
  it("排程恰好一條、五欄位的 cron;頻率改這個檔(workflow 的 cron 讀不到變數)", () => {
    const schedule = wf.on.schedule as Array<{ cron: string }>;
    expect(schedule).toHaveLength(1);
    expect(schedule[0]!.cron).toMatch(/^\S+ \S+ \S+ \S+ \S+$/);
  });
  it("concurrency 群組存在且不取消進行中的備份", () => {
    const c = (wf as unknown as { concurrency?: { group?: string; "cancel-in-progress"?: boolean } }).concurrency;
    expect(c?.group).toBeTruthy();
    expect(c?.["cancel-in-progress"]).toBe(false);
  });
});

describe("公開 repo 防護(縱深防禦)", () => {
  // 手冊:備份只能設定在私有 repo(artifact 對任何 GitHub 登入者可下載)。這個檢查防止之後把 repo 改成公開、或誤在公開 repo 設了備份 secret。
  const backup = wf.jobs.backup as Job;
  const guardIndex = stepsOf(backup).findIndex((s) => /repos\/\$\{?GITHUB_REPOSITORY\}?/.test(s.run ?? "") && /\.private/.test(s.run ?? ""));
  it("備份 job 的第一個 step 就檢查 repo 是否私有(在任何其他 step、尤其是使用連線字串的 step 之前)", () => {
    expect(guardIndex).toBe(0);
  });
  it("不是私有(結果不等於 true)就以非 0 結束;用內建的 github.token(不是 secret),不多要權限", () => {
    const guard = stepsOf(backup)[guardIndex]!;
    expect(guard.run).toMatch(/!=\s*"?true"?/);
    expect(guard.run).toMatch(/exit 1/);
    expect(guard.env?.GH_TOKEN).toBe("${{ github.token }}");
    expect(JSON.stringify(guard)).not.toMatch(/secrets\./);
    expect((backup as unknown as { permissions?: unknown }).permissions).toBeUndefined(); // 沿用最上層 contents: read
  });
});

describe("密鑰與變數", () => {
  it("BACKUP_DB_URL 只在 backup.yml 出現(所有 workflow 的文字掃描)", () => {
    for (const f of workflowFiles()) {
      const has = /BACKUP_DB_URL/.test(readWorkflowText(f));
      expect(has, f).toBe(f === FILE);
    }
  });
  it("連線字串只進一個 job 的一個 step 的 env(不在 run 文字、不在 with、不在 job 層級 env)", () => {
    const holders = jobs.filter(([, j]) => usesSecret(j));
    expect(holders).toHaveLength(1);
    const steps = stepsOf(holders[0]![1]);
    const withSecret = steps.filter((s) => /BACKUP_DB_URL/.test(JSON.stringify(s)));
    expect(withSecret).toHaveLength(1);
    expect(withSecret[0]!.env?.BACKUP_DB_URL).toBe("${{ secrets.BACKUP_DB_URL }}");
    expect(withSecret[0]!.run ?? "").not.toMatch(/secrets\./);
    expect(JSON.stringify(withSecret[0]!.with ?? {})).not.toMatch(/BACKUP_DB_URL/);
    expect(JSON.stringify({ ...holders[0]![1], steps: undefined })).not.toMatch(/BACKUP_DB_URL/);
  });
  it("age 公鑰與保留份數來自 repo 變數(vars),不是 secret;保留份數預設 8", () => {
    expect(text).toMatch(/vars\.BACKUP_AGE_RECIPIENT/);
    expect(text).not.toMatch(/secrets\.BACKUP_AGE/);
    expect(text).toMatch(/vars\.BACKUP_RETENTION_COUNT\s*\|\|\s*'8'/);
  });
  it("備份步驟的 run 不開 set -x、不 echo 任何環境變數的值", () => {
    for (const s of allSteps(wf)) {
      expect(s.run ?? "").not.toMatch(/set\s+-\w*x|bash\s+-\w*x/);
    }
    const dump = allSteps(wf).find((s) => /make-backup\.sh/.test(s.run ?? ""))!;
    expect(dump.run).not.toMatch(/echo[^\n]*(BACKUP_DB_URL|\$DB)/);
  });
});

describe("加密在上傳之前;artifact 只含 *.age", () => {
  const holder = () => jobs.find(([, j]) => usesSecret(j))![1];
  it("先執行 scripts/backup/make-backup.sh,再上傳;上傳步驟在其後", () => {
    const steps = stepsOf(holder());
    const make = steps.findIndex((s) => /scripts\/backup\/make-backup\.sh/.test(s.run ?? ""));
    const upload = steps.findIndex((s) => s.uses?.startsWith("actions/upload-artifact@"));
    expect(make).toBeGreaterThanOrEqual(0);
    expect(upload).toBeGreaterThan(make);
  });
  it("整個 workflow 只有一個上傳步驟;path 是單一 *.age 路徑;名稱 kb-backup-<UTC 時間>;保留 90 天;沒有檔案就失敗", () => {
    const uploads = allSteps(wf).filter((s) => s.uses?.startsWith("actions/upload-artifact@"));
    expect(uploads).toHaveLength(1);
    const w = uploads[0]!.with!;
    expect(String(w.path)).toMatch(/^[^\s*?]+\.age$/);
    expect(String(w.name)).toMatch(/^kb-backup-\$\{\{\s*env\.\w+\s*\}\}$/);
    expect(w["retention-days"]).toBe(90);
    expect(w["if-no-files-found"]).toBe("error");
  });
  it("preflight.sh 在第一次 psql 之前執行(設定值缺漏 / 還是範本時,要得到看得懂的訊息,而不是 psql 的 socket 錯誤)", () => {
    const step = stepsOf(jobs.find(([, j]) => usesSecret(j))![1]).find((s) => /make-backup\.sh/.test(s.run ?? ""))!;
    const run = step.run ?? "";
    const pre = run.indexOf("scripts/backup/preflight.sh");
    expect(pre).toBeGreaterThanOrEqual(0);
    expect(pre).toBeLessThan(run.indexOf("psql"));
    expect(step.env?.BACKUP_AGE_RECIPIENT).toBe("${{ vars.BACKUP_AGE_RECIPIENT }}");
  });
  it("資料庫連線之前先安裝與伺服器相同主版本的 postgresql-client(pg_dump 不能比伺服器舊)", () => {
    const run = allSteps(wf).map((s) => s.run ?? "").join("\n");
    expect(run).toMatch(/server_version_num/);
    expect(run).toMatch(/postgresql-client-/);
  });
});

describe("權限最小化", () => {
  it("最上層 contents: read;只有「刪舊份」的 job 有 actions: write,而且它拿不到資料庫連線字串", () => {
    expect(wf.permissions).toEqual({ contents: "read" });
    const writers = jobs.filter(([, j]) => JSON.stringify(j.permissions ?? {}).includes("write"));
    expect(writers).toHaveLength(1);
    const [, w] = writers[0]!;
    expect(w.permissions).toEqual({ actions: "write", contents: "read" });
    expect(usesSecret(w)).toBe(false);
    // 持有連線字串的 job 不另外要求任何權限(沿用最上層 contents: read)
    const holder = jobs.find(([, j]) => usesSecret(j))![1];
    expect(holder.permissions).toBeUndefined();
  });
  it("刪舊份的 job 在備份之後才執行(needs),且呼叫 scripts/backup-prune-cli.ts", () => {
    const [, w] = jobs.find(([, j]) => JSON.stringify(j.permissions ?? {}).includes("write"))!;
    expect(w.needs).toBeTruthy();
    expect(stepsOf(w).some((s) => /scripts\/backup-prune-cli\.ts/.test(s.run ?? ""))).toBe(true);
  });
});

describe("倉庫掃描:沒有私鑰、沒有明文備份", () => {
  const root = resolve(import.meta.dirname, "../..");
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
  // 既有的 secret-scan.test.ts 掃整個 repo 但排除 docs/;備份手冊(docs/runbook-backup-restore.md)正好需要涵蓋,所以這裡另外掃一次(含 docs/)。
  it("追蹤中的檔案(含 docs/)沒有 age 私鑰;掃描規則本身抓得到執行時組出的假私鑰", () => {
    const fakeKey = ["AGE", "SECRET", "KEY", "1" + "Q".repeat(58)].join("-");
    expect(scanText(fakeKey)).toContain("age 私鑰");
    expect(tracked.length).toBeGreaterThan(50);
    const hits = tracked.filter((f) => {
      try {
        return scanText(readFileSync(resolve(root, f), "utf8")).includes("age 私鑰");
      } catch {
        return false; // 二進位檔 / 已刪除
      }
    });
    expect(hits).toEqual([]);
  });
  it("追蹤中的檔案沒有資料庫傾印 / 備份檔(.dump .backup .pgdump .sql.gz),也沒有 .age 檔", () => {
    expect(tracked.filter((f) => /\.(dump|backup|pgdump|age)$|\.sql\.gz$/i.test(f))).toEqual([]);
  });
  it(".gitignore 擋住這些檔案(誤 add 也加不進去)", () => {
    const ignore = readFileSync(resolve(root, ".gitignore"), "utf8");
    for (const pattern of ["*.dump", "*.age", "*.pgdump", "*.backup"]) expect(ignore.split("\n")).toContain(pattern);
  });
});

describe("test.yml 的 SQL job 具備還原驗證需要的工具", () => {
  it("在 npm run test:sql 之前安裝 age 與 postgresql-client(restore.test.ts 需要 age、pg_dump、pg_restore)", () => {
    const steps = stepsOf(loadWorkflow("test.yml").jobs.sql!);
    const run = steps.findIndex((s) => /npm run test:sql/.test(s.run ?? ""));
    const install = steps.findIndex((s) => /apt-get install/.test(s.run ?? "") && /\bage\b/.test(s.run ?? "") && /postgresql-client/.test(s.run ?? ""));
    expect(run).toBeGreaterThanOrEqual(0);
    expect(install).toBeGreaterThanOrEqual(0);
    expect(install).toBeLessThan(run);
  });
});
