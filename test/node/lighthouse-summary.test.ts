import { describe, expect, it } from "vitest";
import { summarizeLighthouse } from "../../scripts/lib/lighthouse-summary.ts";

// Lighthouse 報告 → GitHub 工作摘要的 Markdown。只回報、不阻擋:所以即使報告壞掉也只能「說明壞了」,不能丟例外讓 CI 紅燈。
const audit = (numericValue: number, displayValue: string) => ({ numericValue, displayValue });
const lhr = (over: Record<string, unknown> = {}) => ({
  finalDisplayedUrl: "http://127.0.0.1:8787/",
  fetchTime: "2026-11-25T01:02:03.000Z",
  lighthouseVersion: "13.6.0",
  configSettings: { formFactor: "mobile" },
  categories: {
    performance: { score: 0.97 },
    accessibility: { score: 1 },
    "best-practices": { score: 0.93 },
    seo: { score: 0.9 },
  },
  audits: {
    "first-contentful-paint": audit(1200, "1.2 s"),
    "largest-contentful-paint": audit(1900, "1.9 s"),
    "total-blocking-time": audit(80, "80 ms"),
    "cumulative-layout-shift": audit(0.02, "0.02"),
    "speed-index": audit(1500, "1.5 s"),
  },
  ...over,
});

describe("summarizeLighthouse", () => {
  it("分數換成 0–100 整數;標示網址、行動模擬、版本;聲明「只回報、不阻擋」", () => {
    const md = summarizeLighthouse(lhr());
    expect(md).toContain("http://127.0.0.1:8787/");
    expect(md).toMatch(/行動/);
    expect(md).toContain("13.6.0");
    expect(md).toMatch(/效能[^\n]*\b97\b/);
    expect(md).toMatch(/無障礙[^\n]*\b100\b/);
    expect(md).toMatch(/最佳實務[^\n]*\b93\b/);
    expect(md).toMatch(/SEO[^\n]*\b90\b/);
    expect(md).toMatch(/只回報|不阻擋/);
  });

  it("核心指標逐項列出數值;達標標 ✅、超標標 ⚠️(LCP ≤ 2.5 s、TBT ≤ 200 ms、CLS ≤ 0.1、FCP ≤ 1.8 s)", () => {
    const good = summarizeLighthouse(lhr());
    for (const label of ["FCP", "LCP", "TBT", "CLS", "Speed Index"]) expect(good).toContain(label);
    expect(good).not.toContain("⚠️");
    const bad = summarizeLighthouse(
      lhr({
        audits: {
          "first-contentful-paint": audit(1801, "1.8 s"),
          "largest-contentful-paint": audit(2501, "2.5 s"),
          "total-blocking-time": audit(201, "201 ms"),
          "cumulative-layout-shift": audit(0.11, "0.11"),
          "speed-index": audit(9000, "9.0 s"),
        },
      }),
    );
    const rows = bad.split("\n");
    for (const label of ["FCP", "LCP", "TBT", "CLS"]) expect(rows.find((r) => r.includes(label)), label).toContain("⚠️");
    // 邊界:剛好等於門檻算達標
    const edge = summarizeLighthouse(
      lhr({ audits: { "first-contentful-paint": audit(1800, "1.8 s"), "largest-contentful-paint": audit(2500, "2.5 s"), "total-blocking-time": audit(200, "200 ms"), "cumulative-layout-shift": audit(0.1, "0.1") } }),
    );
    expect(edge).not.toContain("⚠️");
  });

  it("效能分數低於 90 標 ⚠️,90 以上不標", () => {
    const row = (score: number) => summarizeLighthouse(lhr({ categories: { performance: { score } } })).split("\n").find((r) => r.includes("效能"))!;
    expect(row(0.89)).toContain("⚠️");
    expect(row(0.9)).not.toContain("⚠️");
  });

  it("缺少的類別 / 指標顯示「—」,不丟例外", () => {
    const md = summarizeLighthouse(lhr({ categories: { performance: { score: null } }, audits: {} }));
    expect(md).toMatch(/效能[^\n]*—/);
    expect(md).toMatch(/LCP[^\n]*—/);
    expect(md).not.toContain("undefined");
    expect(md).not.toContain("NaN");
  });

  it("報告有 runtimeError(頁面載入失敗等)→ 只說明失敗原因,不當成分數 0", () => {
    const md = summarizeLighthouse(lhr({ runtimeError: { code: "NO_FCP", message: "The page did not paint any content." }, categories: { performance: { score: null } } }));
    expect(md).toContain("NO_FCP");
    expect(md).toMatch(/失敗|無法/);
    expect(md).not.toMatch(/效能[^\n]*\b0\b/);
  });

  it("輸入不是物件 → 丟錯(呼叫端要能分辨「報告壞掉」)", () => {
    for (const bad of [null, undefined, 42, "x", []]) expect(() => summarizeLighthouse(bad as never)).toThrow(/Lighthouse/);
  });

  it("輸出不含來自報告的任意 HTML / 換行注入:網址與訊息中的 | 與換行被轉義(表格不被打斷)", () => {
    const md = summarizeLighthouse(lhr({ finalDisplayedUrl: "http://x/|<img src=x onerror=1>\n# 注入" }));
    expect(md.split("\n").filter((l) => l.startsWith("# ")).length).toBe(1); // 只有我們自己的標題
    expect(md).not.toContain("<img");
  });
  it("表格儲存格內的 | 被轉義(報告的顯示值含 | 時,指標表仍是 3 欄,不被打斷)", () => {
    const md = summarizeLighthouse(lhr({ audits: { "largest-contentful-paint": audit(1900, "1.9|evil s") } }));
    const row = md.split("\n").find((r) => r.includes("LCP"))!;
    expect(row.split(/(?<!\\)\|/).filter((c) => c !== "").length).toBe(3);
    expect(row).toContain("1.9\\|evil s");
  });
});
