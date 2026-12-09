import { describe, expect, it } from "vitest";
import {
  EvalInputError,
  MIN_PUBLISHED_ARTICLES,
  analyze,
  bestF1Threshold,
  formatReport,
  histogram,
  parseEvalInput,
  percentile,
  suggestRelatedThreshold,
  suggestSearchThreshold,
  summarize,
  type AnalysisData,
} from "../../scripts/lib/retrieval-eval.ts";

// 評測的純分析:全部用手工構造的距離資料,不碰任何 AI 或資料庫。

describe("percentile / summarize", () => {
  it("線性內插;邊界與單一值", () => {
    expect(percentile([0, 1, 2, 3, 4], 50)).toBe(2);
    expect(percentile([0, 1, 2, 3, 4], 90)).toBeCloseTo(3.6, 10);
    expect(percentile([0, 1, 2, 3, 4], 0)).toBe(0);
    expect(percentile([0, 1, 2, 3, 4], 100)).toBe(4);
    expect(percentile([7], 37)).toBe(7);
  });

  it("summarize:不修改輸入、空陣列 → null", () => {
    const input = [0.3, 0.1, 0.2];
    const s = summarize(input)!;
    expect(input).toEqual([0.3, 0.1, 0.2]);
    expect(s.count).toBe(3);
    expect(s.min).toBe(0.1);
    expect(s.max).toBe(0.3);
    expect(s.p10).toBeCloseTo(0.12, 10);
    expect(s.p50).toBeCloseTo(0.2, 10);
    expect(s.p90).toBeCloseTo(0.28, 10);
    expect(summarize([])).toBeNull();
  });
});

describe("histogram(每 0.05 一格)", () => {
  it("下界含、上界不含;百分比取到小數一位;只到最大值所在的那一格", () => {
    expect(histogram([0.01, 0.04, 0.06])).toEqual([
      { from: 0, to: 0.05, count: 2, pct: 66.7 },
      { from: 0.05, to: 0.1, count: 1, pct: 33.3 },
    ]);
  });

  it("浮點誤差不會讓整數倍的值掉到前一格(0.3 / 0.05 = 5.999…)", () => {
    const buckets = histogram([0.3, 0.35, 0.05, 0.15]);
    const find = (from: number) => buckets.find((b) => Math.abs(b.from - from) < 1e-9)!;
    expect(find(0.3).count).toBe(1);
    expect(find(0.35).count).toBe(1);
    expect(find(0.05).count).toBe(1);
    expect(find(0.15).count).toBe(1);
  });

  it("距離恰為 2(完全反向)放進最後一格;空輸入 → 空陣列", () => {
    const buckets = histogram([2]);
    expect(buckets.at(-1)).toMatchObject({ from: 1.95, to: 2, count: 1 });
    expect(histogram([])).toEqual([]);
  });
});

describe("bestF1Threshold(通過 = 距離小於門檻)", () => {
  it("完全分得開:取兩組之間的中點,F1 = 1,沒有重疊", () => {
    const r = bestF1Threshold([0.05, 0.1, 0.15], [0.5, 0.6, 0.7])!;
    expect(r.threshold).toBeCloseTo(0.325, 10);
    expect(r).toMatchObject({ f1: 1, precision: 1, recall: 1, overlapped: false });
  });

  it("有重疊:取 F1 最大的切點並標示重疊", () => {
    const r = bestF1Threshold([0.1, 0.2, 0.4], [0.3, 0.5, 0.6])!;
    expect(r.threshold).toBeCloseTo(0.45, 10);
    expect(r.f1).toBeCloseTo(6 / 7, 10);
    expect(r.precision).toBeCloseTo(0.75, 10);
    expect(r.recall).toBe(1);
    expect(r.overlapped).toBe(true);
  });

  it("F1 並列時取較大(較寬鬆)的門檻:調太緊會讓相關文章靜默消失,調太鬆最壞只是多顯示", () => {
    // 0.25 與 0.55 的 F1 都是 2/3,取較大的 0.55
    const r = bestF1Threshold([0.1, 0.2, 0.5, 0.6], [0.3, 0.4])!;
    expect(r.f1).toBeCloseTo(2 / 3, 10);
    expect(r.threshold).toBeCloseTo(0.55, 10);
  });

  it("任一組為空 → null", () => {
    expect(bestF1Threshold([], [0.5])).toBeNull();
    expect(bestF1Threshold([0.1], [])).toBeNull();
  });
});

describe("相關文章門檻建議", () => {
  it("相關對的 p90 低於不相干對的 p10:取兩者中點", () => {
    const s = suggestRelatedThreshold([0.05, 0.08, 0.1, 0.12, 0.15], [0.5, 0.55, 0.6, 0.65, 0.7]);
    expect(s).toMatchObject({ kind: "suggested", method: "midpoint", overlapped: false });
    if (s.kind === "suggested") expect(s.threshold).toBeCloseTo((0.138 + 0.52) / 2, 6);
  });

  it("分布重疊:改用 F1 最大的切點並標示重疊", () => {
    const s = suggestRelatedThreshold([0.1, 0.2, 0.3, 0.4, 0.5], [0.35, 0.45, 0.6, 0.7, 0.8]);
    expect(s).toMatchObject({ kind: "suggested", method: "f1", overlapped: true });
  });

  it("相關對或不相干對少於 5 對 → 不給建議並說明需要多少", () => {
    const few = suggestRelatedThreshold([0.1, 0.2, 0.3, 0.4], [0.5, 0.6, 0.7, 0.8, 0.9]);
    expect(few.kind).toBe("insufficient");
    if (few.kind === "insufficient") expect(few.reason).toMatch(/5/);
    expect(suggestRelatedThreshold([], []).kind).toBe("insufficient");
  });
});

describe("搜尋門檻建議", () => {
  it("預期文章距離 vs 其他文章距離:取 F1 最大的切點;預期距離少於 5 個 → 不給建議", () => {
    const s = suggestSearchThreshold([0.1, 0.12, 0.15, 0.2, 0.22], [0.4, 0.5, 0.55, 0.6, 0.7, 0.75]);
    expect(s).toMatchObject({ kind: "suggested", overlapped: false });
    if (s.kind === "suggested") expect(s.threshold).toBeGreaterThan(0.22);
    expect(suggestSearchThreshold([0.1, 0.2], [0.5]).kind).toBe("insufficient");
  });
});

// ---- analyze ----
const good = (over: Partial<AnalysisData> = {}): AnalysisData => ({
  publishedCount: 40,
  allPairs: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6],
  related: [0.05, 0.08, 0.1, 0.12, 0.15],
  unrelated: [0.5, 0.55, 0.6, 0.65, 0.7],
  queries: [
    { query: "q1", expected: [{ ref: "a", title: "文章 A", distance: 0.1 }], others: [0.5, 0.6, 0.2] },
    { query: "q2", expected: [{ ref: "b", title: "文章 B", distance: 0.12 }], others: [0.55, 0.7] },
    { query: "q3", expected: [{ ref: "c", title: "文章 C", distance: 0.15 }], others: [0.4, 0.8] },
    { query: "q4", expected: [{ ref: "d", title: "文章 D", distance: 0.2 }], others: [0.45, 0.9] },
    { query: "q5", expected: [{ ref: "e", title: "文章 E", distance: 0.22 }], others: [0.5, 0.95] },
  ],
  ...over,
});
const current = { search: 0.35, related: 0.45 };

describe("analyze", () => {
  it("樣本不足(已發布文章 < 30):警告在最前面、兩個建議都標「不建議調整」,但仍然算出數字供參考", () => {
    expect(MIN_PUBLISHED_ARTICLES).toBe(30);
    const report = analyze(good({ publishedCount: 12 }), current);
    expect(report.sample).toEqual({ publishedCount: 12, minimum: 30, enough: false });
    expect(report.warnings[0]).toBe("樣本不足(已發布文章 12 篇 < 30):不建議調整預設值,以下建議僅供參考");
    expect(report.recommendation.search).toMatch(/^不建議調整/);
    expect(report.recommendation.related).toMatch(/^不建議調整/);
    expect(report.suggestions.search.kind).toBe("suggested");
  });

  it("恰好 30 篇:沒有樣本不足警告", () => {
    const report = analyze(good({ publishedCount: 30 }), current);
    expect(report.sample.enough).toBe(true);
    expect(report.warnings.some((w) => w.includes("樣本不足"))).toBe(false);
  });

  it("每個查詢:預期文章的距離、名次(幾篇其他文章比它近 + 1)、是否通過目前的搜尋門檻;目前門檻內有幾篇非預期文章", () => {
    const report = analyze(good(), current);
    const q1 = report.queries[0]!;
    expect(q1.expected[0]).toMatchObject({ ref: "a", title: "文章 A", distance: 0.1, rank: 1, passes: true });
    expect(q1.nonExpectedWithinCurrent).toBe(1); // others 裡 0.2 < 0.35
    const q4 = report.queries[3]!;
    expect(q4.expected[0]).toMatchObject({ rank: 1, passes: true });
    expect(q4.nonExpectedWithinCurrent).toBe(0);
    const worse = analyze(good({ queries: [{ query: "x", expected: [{ ref: "z", title: "Z", distance: 0.5 }], others: [0.1, 0.2, 0.9] }] }), current);
    expect(worse.queries[0]!.expected[0]).toMatchObject({ rank: 3, passes: false });
  });

  it("預期文章沒有距離(沒發布、不存在或沒有段落)→ 警告、不計入分布,而且名次與是否通過都是 null / false", () => {
    const report = analyze(good({ queries: [{ query: "壞", expected: [{ ref: "ghost", title: null, distance: null }], others: [0.5] }] }), current);
    expect(report.warnings.some((w) => w.includes("壞") && w.includes("ghost"))).toBe(true);
    expect(report.queries[0]!.expected[0]).toMatchObject({ distance: null, rank: null, passes: false });
    expect(report.expectedDistances).toBeNull();
  });

  it("建議與目前值比較:差距 < 0.05 → 不需調整;≥ 0.05 → 可考慮調整為建議值(樣本足夠時);分布重疊 → 先人工檢視", () => {
    const separated = good({
      queries: good().queries.map((q) => ({ ...q, others: q.others.map((d) => Math.max(d, 0.4)) })), // 其他文章都在 0.4 以上:搜尋建議是 (0.22 + 0.4) / 2 = 0.31
    });
    const near = analyze(separated, { search: 0.3, related: 0.33 });
    expect(near.recommendation.search).toMatch(/^不需調整/);
    expect(near.recommendation.related).toMatch(/^不需調整/);
    // 中等差距(0.14):已經超過 0.05 就該建議調整,不是只有差距很大才建議
    const moderate = analyze(separated, { search: 0.45, related: 0.47 });
    expect(moderate.recommendation.search).toMatch(/^可考慮調整為 0\.31/);
    expect(moderate.recommendation.related).toMatch(/^可考慮調整為 0\.33/);
    const far = analyze(separated, { search: 0.9, related: 0.9 });
    expect(far.recommendation.search).toMatch(/^可考慮調整為 0\.31/);
    expect(far.recommendation.related).toMatch(/^可考慮調整為 0\.33/);
    const overlapped = analyze(good({ related: [0.1, 0.2, 0.3, 0.4, 0.5], unrelated: [0.35, 0.45, 0.6, 0.7, 0.8] }), { search: 0.9, related: 0.9 });
    expect(overlapped.recommendation.related).toMatch(/重疊.*人工/);
    expect(analyze(good(), current).recommendation.search).toMatch(/重疊.*人工/); // good() 的搜尋資料本身有重疊(其他文章的 0.2 與預期文章同距離)
  });

  it("資料不足的建議 → 「資料不足」並附原因;相關 / 不相干對與查詢都可以是空的", () => {
    const report = analyze({ publishedCount: 50, allPairs: [], related: [], unrelated: [], queries: [] }, current);
    expect(report.suggestions.search.kind).toBe("insufficient");
    expect(report.suggestions.related.kind).toBe("insufficient");
    expect(report.recommendation.related).toMatch(/^資料不足/);
    expect(report.pairs.all.histogram).toEqual([]);
    expect(report.pairs.related).toBeNull();
    expect(report.expectedDistances).toBeNull();
  });
});

describe("formatReport", () => {
  it("樣本不足的警告是第一行;包含目前值、建議值、直方圖與每個查詢;沒有 NaN / undefined", () => {
    const text = formatReport(analyze(good({ publishedCount: 12 }), current));
    expect(text.split("\n")[0]).toContain("樣本不足");
    expect(text).toContain("0.35");
    expect(text).toContain("0.45");
    expect(text).toContain("q1");
    expect(text).toMatch(/0\.00/);
    expect(text).not.toMatch(/NaN|undefined|null/);
  });

  it("資料不足 / 全空的報告也能格式化(不丟錯)", () => {
    const text = formatReport(analyze({ publishedCount: 0, allPairs: [], related: [], unrelated: [], queries: [] }, current));
    expect(text).toContain("資料不足");
    expect(text).not.toMatch(/NaN|undefined/);
  });
});

describe("parseEvalInput(輸入格式)", () => {
  const ok = { queries: [{ query: "k8s 網路", expected: ["Kubernetes 網路", "d0000000-0000-4000-8000-000000000001"] }], related: [["a", "b"]], unrelated: [["a", "c"]] };

  it("合法輸入 → 修空白後原樣回傳(related / unrelated 可省略)", () => {
    expect(parseEvalInput(ok)).toEqual(ok);
    expect(parseEvalInput({ queries: [{ query: "  x  ", expected: [" y "] }] })).toEqual({ queries: [{ query: "x", expected: ["y"] }], related: [], unrelated: [] });
  });

  it.each<[string, unknown, RegExp]>([
    ["不是物件", [], /物件/],
    ["沒有任何內容", {}, /至少/],
    ["未知欄位", { ...ok, extra: 1 }, /extra/],
    ["queries 不是陣列", { queries: "x" }, /queries/],
    ["查詢是空字串", { queries: [{ query: "  ", expected: ["a"] }] }, /query/],
    ["查詢超過 200 字", { queries: [{ query: "字".repeat(201), expected: ["a"] }] }, /200/],
    ["expected 是空陣列", { queries: [{ query: "q", expected: [] }] }, /expected/],
    ["expected 含空字串", { queries: [{ query: "q", expected: [""] }] }, /expected/],
    ["查詢重複", { queries: [{ query: "q", expected: ["a"] }, { query: " q ", expected: ["b"] }] }, /重複/],
    ["文章對不是兩個元素", { related: [["a"]] }, /related/],
    ["文章對兩邊相同", { unrelated: [["a", "a"]] }, /unrelated/],
    ["查詢超過 200 筆", { queries: Array.from({ length: 201 }, (_, i) => ({ query: `q${i}`, expected: ["a"] })) }, /200/],
    ["文章對超過 500 對", { related: Array.from({ length: 501 }, (_, i) => ["a", `b${i}`]) }, /500/],
  ])("%s → EvalInputError(訊息指出哪裡錯)", (_name, input, pattern) => {
    expect(() => parseEvalInput(input)).toThrow(EvalInputError);
    expect(() => parseEvalInput(input)).toThrow(pattern);
  });
});
