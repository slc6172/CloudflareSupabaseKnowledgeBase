import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { deriveLocalWranglerConfig } from "../../scripts/lib/local-wrangler-config.ts";
import { parseJsonc } from "./helpers/jsonc.ts";

const root = resolve(import.meta.dirname, "../..");
const read = (p: string) => readFileSync(resolve(root, p), "utf8");

// Workers AI binding 在本機開發也「一律連到 Cloudflare 帳號並計費」(官方文件,2026-11-02),沒有帳號憑證的環境(CI、本機未登入)
// 啟動 vitest 的 workerd 或 wrangler dev 會直接失敗。所以測試與 e2e 用由 wrangler.jsonc 派生、只去掉 ai 的設定檔;
// 部署與烟霧測試仍然用原本的 wrangler.jsonc。
describe("deriveLocalWranglerConfig", () => {
  const tmp = () => mkdtempSync(join(tmpdir(), "kb-wrangler-"));

  it("真實的 wrangler.jsonc:派生檔沒有 ai,其餘設定逐項相同(單一事實來源不分叉)", () => {
    const target = join(tmp(), "wrangler.local.jsonc");
    deriveLocalWranglerConfig(resolve(root, "wrangler.jsonc"), target);

    const source = parseJsonc(read("wrangler.jsonc")) as Record<string, unknown>;
    const derived = parseJsonc(readFileSync(target, "utf8")) as Record<string, unknown>;
    expect(source.ai).toBeDefined(); // 對照組:原檔確實有 ai
    expect(derived).not.toHaveProperty("ai");
    const { ai: _ai, ...rest } = source;
    expect(derived).toEqual(rest);
  });

  it("原檔沒有 ai 也能處理(結果與原檔相同);輸出帶有「自動產生、不要手改」的標頭", () => {
    const dir = tmp();
    const src = join(dir, "in.jsonc");
    writeFileSync(src, '// 註解\n{ "name": "x", "vars": { "A": "//not-a-comment" }, }\n');
    const target = join(dir, "out.jsonc");
    deriveLocalWranglerConfig(src, target);
    expect(parseJsonc(readFileSync(target, "utf8"))).toEqual({ name: "x", vars: { A: "//not-a-comment" } });
    expect(readFileSync(target, "utf8")).toMatch(/^\/\/ 自動產生/);
  });

  it("內容沒變就不重寫(Playwright 的設定檔會被主程序與每個 worker 各載入一次;重寫會讓同時在讀它的 wrangler 讀到空檔案)", () => {
    const dir = tmp();
    const target = join(dir, "wrangler.local.jsonc");
    deriveLocalWranglerConfig(resolve(root, "wrangler.jsonc"), target);
    const old = new Date("2020-01-01T00:00:00Z");
    utimesSync(target, old, old);
    deriveLocalWranglerConfig(resolve(root, "wrangler.jsonc"), target);
    expect(statSync(target).mtime.getTime()).toBe(old.getTime());
  });

  it("內容有變時以「寫暫存檔再改名」更新:不會有讀到一半的空檔案,也不留下暫存檔", () => {
    const dir = tmp();
    const src = join(dir, "in.jsonc");
    const target = join(dir, "out.jsonc");
    writeFileSync(src, '{ "name": "a" }');
    deriveLocalWranglerConfig(src, target);
    writeFileSync(src, '{ "name": "b" }');
    deriveLocalWranglerConfig(src, target);
    expect(parseJsonc(readFileSync(target, "utf8"))).toEqual({ name: "b" });
    expect(readdirSync(dir).sort()).toEqual(["in.jsonc", "out.jsonc"]);
  });

  describe("apiRateLimitPerMinute(只給 e2e 用的派生檔)", () => {
    const source = () => parseJsonc(read("wrangler.jsonc")) as { ratelimits: Array<{ name: string; namespace_id: string; simple: { limit: number; period: number } }> } & Record<string, unknown>;
    const derive = (options: Parameters<typeof deriveLocalWranglerConfig>[2]) => {
      const target = join(tmp(), "wrangler.e2e.jsonc");
      deriveLocalWranglerConfig(resolve(root, "wrangler.jsonc"), target, options);
      return parseJsonc(readFileSync(target, "utf8")) as typeof source extends () => infer R ? R : never;
    };

    it("只調整 API_RATE_LIMITER 的 limit(period、namespace、名稱不變),其餘設定逐項相同,也沒有 ai", () => {
      const src = source();
      const derived = derive({ apiRateLimitPerMinute: 100000 });
      const original = src.ratelimits.find((r) => r.name === "API_RATE_LIMITER")!;
      expect(original.simple.limit).toBe(120); // 對照組:正式設定的上限不變
      expect(derived.ratelimits).toEqual([{ ...original, simple: { ...original.simple, limit: 100000 } }]);
      const { ai: _ai, ratelimits: _a, ...restSource } = src;
      const { ratelimits: _b, ...restDerived } = derived;
      expect(restDerived).toEqual(restSource);
      expect(derived).not.toHaveProperty("ai");
    });

    it("沒給選項 → ratelimits 與原檔完全相同(正式的上限不會被悄悄放寬)", () => {
      expect(derive({}).ratelimits).toEqual(source().ratelimits);
    });

    it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("不合格的值(%s)→ 丟錯,不產生檔案", (value) => {
      const target = join(tmp(), "wrangler.e2e.jsonc");
      expect(() => deriveLocalWranglerConfig(resolve(root, "wrangler.jsonc"), target, { apiRateLimitPerMinute: value })).toThrow(/apiRateLimitPerMinute/);
      expect(existsSync(target)).toBe(false);
    });

    it("原檔沒有 API_RATE_LIMITER → 丟錯(不默默略過)", () => {
      const dir = tmp();
      const src = join(dir, "in.jsonc");
      writeFileSync(src, '{ "name": "x", "ratelimits": [] }');
      expect(() => deriveLocalWranglerConfig(src, join(dir, "out.jsonc"), { apiRateLimitPerMinute: 10 })).toThrow(/API_RATE_LIMITER/);
    });
  });

  it("相對路徑(main、assets)以派生檔所在位置解析,所以派生檔必須在 repo 根目錄:不在根目錄就拒絕", () => {
    expect(() => deriveLocalWranglerConfig(resolve(root, "wrangler.jsonc"), join(tmp(), "wrangler.local.jsonc"), { projectRoot: root, enforceRoot: true })).toThrow(/repo 根目錄/);
  });
});

describe("測試與 e2e 使用派生設定檔", () => {
  it("派生檔被 git 忽略(是產物,不是原始碼)", () => {
    expect(read(".gitignore")).toMatch(/^wrangler\.local\.jsonc$/m);
  });

  it("vitest 的 worker 專案先派生、再以 wrangler.local.jsonc 啟動", () => {
    const text = read("vitest.config.ts");
    expect(text).toContain("deriveLocalWranglerConfig");
    expect(text).toMatch(/configPath:\s*"\.\/wrangler\.local\.jsonc"/);
    expect(text).not.toMatch(/configPath:\s*"\.\/wrangler\.jsonc"/);
  });

  it("Playwright 的 wrangler dev 以 --config wrangler.e2e.jsonc 啟動:同一份派生,只放寬粗略限流(整套 e2e 共用一個 IP 計數,會被 120 次 / 分鐘 擋下而不穩定)", () => {
    const text = read("playwright.config.ts");
    expect(text).toContain("deriveLocalWranglerConfig");
    expect(text).toMatch(/"\.\/wrangler\.e2e\.jsonc"/);
    expect(text).toMatch(/apiRateLimitPerMinute:\s*E2E\.apiRateLimitPerMinute/); // 有限的上限(限流本身的 e2e 要靠它被打到),且與該 e2e 共用同一個常數
    expect(read("e2e/constants.ts")).toMatch(/apiRateLimitPerMinute:\s*\d+/);
    expect(read("e2e/read-api.spec.ts")).toContain("E2E.apiRateLimitPerMinute");
    expect(read("e2e/servers.ts")).toMatch(/--config wrangler\.e2e\.jsonc/); // 指令只在 e2e/servers.ts 定義一次(與 Lighthouse 共用)
    expect(text).not.toMatch(/wrangler\.local\.jsonc/); // 不與 vitest 共用同一個派生檔(內容不同,會互相改寫)
  });

  it("e2e 派生檔也被 git 忽略", () => {
    expect(read(".gitignore")).toMatch(/^wrangler\.e2e\.jsonc$/m);
  });

  it("部署與烟霧測試不使用派生檔(部署一定要有 ai binding)", () => {
    for (const file of [".github/workflows/deploy.yml", ".github/workflows/test.yml", "package.json"]) {
      for (const derived of ["wrangler.local.jsonc", "wrangler.e2e.jsonc"]) expect(existsSync(resolve(root, file)) ? read(file) : "", `${file} ${derived}`).not.toContain(derived);
    }
  });
});
