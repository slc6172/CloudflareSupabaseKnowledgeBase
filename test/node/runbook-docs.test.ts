import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// docs/runbook/ 的守門。手冊是「擁有者獨自維運」的唯一依據,所以:
// (1) 票面要求的每個主題都要找得到(改名或刪段落時變紅);(2) 相對連結不能斷;(3) 每份都要有「尚未驗證」的誠實標示欄位。
const root = resolve(import.meta.dirname, "../..");
const dir = resolve(root, "docs/runbook");
const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".md")).sort() : [];
const read = (f: string) => readFileSync(resolve(dir, f), "utf8");
const all = files.map(read).join("\n");

const TOPICS: Array<[string, RegExp]> = [
  ["Supabase 專案選東京", /東京/],
  ["建立擁有者帳號並設為唯一擁有者", /set-owner\.sql/],
  ["關閉公開註冊", /Allow new users to sign up/],
  ["非對稱簽章金鑰", /非對稱/],
  ["publishable key(不是 sb_secret_ / legacy key)", /sb_publishable_/],
  ["Storage bucket(由遷移建立)", /attachments/],
  ["Cloudflare API token 與 GitHub secrets", /CLOUDFLARE_API_TOKEN/],
  ["Worker 密鑰", /wrangler secret put TURNSTILE_SECRET_KEY/],
  ["Turnstile 小工具", /site key/],
  ["OWNER_USER_ID", /OWNER_USER_ID/],
  ["部署順序:先貼 apply bundle 再推標籤", /schema-bundle/],
  ["版本閘門失敗的處置", /Re-run failed jobs/],
  ["Edge Function 手動部署", /runbook-kb-maintenance\.md/],
  ["還原備份", /runbook-backup-restore\.md/],
  ["備份設定:BACKUP_DB_URL 放 Secrets、BACKUP_AGE_RECIPIENT 放 Variables(安裝說明內)", /BACKUP_AGE_RECIPIENT/],
  ["附件匯出", /匯出附件/],
  ["重設密碼", /重設密碼/],
  ["輪替金鑰", /輪替/],
  ["調整限額:改 wrangler.jsonc 後打標籤", /wrangler\.jsonc/],
  ["處理額度用完", /額度用完/],
  ["Supabase 暫停的恢復", /Resume project/],
  ["Workers AI 不可用時的行為", /Workers AI/],
  ["部署後的手動畫面確認清單", /- \[ \]/],
];

describe("docs/runbook", () => {
  it("目錄存在,有索引(README.md)與至少 3 份內容", () => {
    expect(files).toContain("README.md");
    expect(files.length).toBeGreaterThanOrEqual(4);
  });
  for (const [name, re] of TOPICS) it(`涵蓋:${name}`, () => expect(all, name).toMatch(re));

  it("所有相對連結(含指到 docs/ 其他手冊的)都指向存在的檔案", () => {
    const bad: string[] = [];
    for (const f of files) {
      for (const m of read(f).matchAll(/\]\((?!https?:|#|mailto:)([^)\s#]+)(?:#[^)]*)?\)/g)) {
        if (!existsSync(resolve(dir, m[1]!))) bad.push(`${f} → ${m[1]}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("首次建置手冊(01)自己寫明備份的兩個設定值:放哪、怎麼取得、不能照抄範本", () => {
    const f = read("01-first-setup.md");
    for (const re of [/BACKUP_DB_URL/, /BACKUP_AGE_RECIPIENT/, /age-keygen/, /Session pooler/, /kb_backup\.<專案代碼>/, /Secrets/, /Variables/, /佔位符|範本/, /Repository secrets/]) expect(f).toMatch(re);
  });

  it("發版手冊(02)說明部署前的公開設定檢查與煙霧測試重試,以及兩種失敗的處置(空的 vars、部署後新舊版本並存)", () => {
    const f = read("02-release-and-schema-gate.md");
    for (const re of [/public-vars|公開設定/, /check-public-vars/, /config_invalid/, /新的標籤|新標籤/, /不要重用/, /SMOKE_ATTEMPTS/, /Re-run failed jobs/, /新舊版本/]) expect(f).toMatch(re);
  });

  it("維運手冊(03)有「容量管理」:怎麼看、80% / 95% 怎麼辦、刪附件無法復原且不在備份內、總量是設定值(升級方案要改)", () => {
    const f = read("03-operations.md");
    for (const re of [/## 2\.5 容量管理/, /DB_QUOTA_MB/, /STORAGE_QUOTA_MB/, /80%/, /95%/, /無法復原/, /不在(資料庫)?備份/, /孤立檔案/, /acknowledgePublished|我知道訪客會看不到/, /Dashboard/]) expect(f).toMatch(re);
  });

  it("部署後確認清單(04)有容量項目:數字有值、與 Dashboard 對照、掃描大檔案、刪除的確認畫面、已發布文章的額外確認", () => {
    const f = read("04-post-deploy-checklist.md");
    for (const re of [/容量/, /Supabase Dashboard/, /掃描大檔案/, /我知道訪客會看不到/, /無法復原/]) expect(f).toMatch(re);
  });

  it("備份手冊的失敗處理表涵蓋 psql 連線錯誤(退出碼 2):空字串 → socket 錯誤、範本 → 主機名稱無法解析", () => {
    const f = readFileSync(resolve(root, "docs/runbook-backup-restore.md"), "utf8");
    for (const re of [/No such file or directory/, /could not translate host name/, /preflight/, /unsupported version/]) expect(f).toMatch(re);
  });

  it("索引連到每一份手冊(包含 docs/ 根目錄既有的兩份專項手冊)", () => {
    const index = read("README.md");
    for (const f of files.filter((x) => x !== "README.md")) expect(index, f).toContain(`(${f})`);
    // 檢查「連結目標」(括號內),不只是文字出現過
    expect(index).toContain("](../runbook-kb-maintenance.md)");
    expect(index).toContain("](../runbook-backup-restore.md)");
  });

  it("每份手冊都有「尚未驗證」段落(誠實標示哪些步驟沒有在真實環境走過)", () => {
    for (const f of files.filter((x) => x !== "README.md")) expect(read(f), f).toMatch(/尚未驗證/);
  });

  it("部署後確認清單:至少 20 個勾選項,且涵蓋票面要求的畫面(PDF 預覽、Turnstile、HttpOnly cookie、匯出、用量頁)", () => {
    const c = read("04-post-deploy-checklist.md");
    expect((c.match(/^- \[ \] /gm) ?? []).length).toBeGreaterThanOrEqual(20);
    for (const re of [/PDF/, /Turnstile/, /HttpOnly/, /匯出附件/, /用量/]) expect(c).toMatch(re);
  });

  it("手冊裡沒有看起來像真實密鑰的字串(私鑰、sb_secret_、legacy JWT)", () => {
    expect(all).not.toMatch(/sb_secret_[A-Za-z0-9_-]{20,}/);
    expect(all).not.toMatch(new RegExp(["AGE", "SECRET", "KEY", "1[A-Z0-9]{20,}"].join("-")));
    expect(all).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/);
  });
});
