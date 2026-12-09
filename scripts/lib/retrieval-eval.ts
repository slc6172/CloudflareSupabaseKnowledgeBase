// 檢索品質評測的純分析:統計、門檻建議、輸入驗證、報告格式。不碰 AI、不碰資料庫、不碰檔案系統——
// 距離資料由呼叫端(CLI)取得後交進來,所以整個模組可以用手工構造的資料完整單元測試。
//
// 名詞:距離 = 餘弦距離(0 = 同向、1 = 正交、2 = 反向),「通過」= 距離小於門檻。
export const MIN_PUBLISHED_ARTICLES = 30;
const MIN_PAIRS = 5;
const MIN_EXPECTED = 5;
const ADJUST_DELTA = 0.05;
const BUCKET_WIDTH = 0.05;
const MAX_DISTANCE = 2;

// ---------- 輸入 ----------
export class EvalInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvalInputError";
  }
}

export interface EvalInput {
  queries: Array<{ query: string; expected: string[] }>;
  related: Array<[string, string]>;
  unrelated: Array<[string, string]>;
}

const MAX_QUERIES = 200;
const MAX_PAIRS = 500;
const MAX_QUERY_CHARS = 200;
const MAX_EXPECTED = 20;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown, max = 200): string | null => (typeof v === "string" && v.trim() !== "" && [...v.trim()].length <= max ? v.trim() : null);

function parsePairs(raw: unknown, name: "related" | "unrelated"): Array<[string, string]> {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new EvalInputError(`${name} 必須是陣列`);
  if (raw.length > MAX_PAIRS) throw new EvalInputError(`${name} 最多 ${MAX_PAIRS} 對`);
  return raw.map((pair, i) => {
    const a = Array.isArray(pair) && pair.length === 2 ? text(pair[0]) : null;
    const b = Array.isArray(pair) && pair.length === 2 ? text(pair[1]) : null;
    if (a === null || b === null || a === b) throw new EvalInputError(`${name}[${i}] 必須是兩個不同的非空字串(文章 id 或完整標題)`);
    return [a, b];
  });
}

/** 驗證並正規化評測輸入(欄位、長度、重複);錯誤訊息指出哪個欄位 */
export function parseEvalInput(raw: unknown): EvalInput {
  if (!isObject(raw)) throw new EvalInputError("輸入必須是 JSON 物件");
  for (const key of Object.keys(raw)) {
    if (key !== "queries" && key !== "related" && key !== "unrelated") throw new EvalInputError(`不認得的欄位:${key}`);
  }
  let queries: EvalInput["queries"] = [];
  if (raw.queries !== undefined) {
    if (!Array.isArray(raw.queries)) throw new EvalInputError("queries 必須是陣列");
    if (raw.queries.length > MAX_QUERIES) throw new EvalInputError(`queries 最多 ${MAX_QUERIES} 筆`);
    const seen = new Set<string>();
    queries = raw.queries.map((item, i) => {
      const query = isObject(item) ? text(item.query, MAX_QUERY_CHARS) : null;
      if (query === null) throw new EvalInputError(`queries[${i}].query 必須是 1 到 ${MAX_QUERY_CHARS} 字的非空字串`);
      const expected = isObject(item) && Array.isArray(item.expected) ? item.expected.map((e) => text(e)) : [];
      if (expected.length < 1 || expected.length > MAX_EXPECTED || expected.some((e) => e === null)) {
        throw new EvalInputError(`queries[${i}].expected 必須是 1 到 ${MAX_EXPECTED} 個非空字串(文章 id 或完整標題)`);
      }
      if (seen.has(query)) throw new EvalInputError(`查詢重複:「${query}」`);
      seen.add(query);
      return { query, expected: expected as string[] };
    });
  }
  const related = parsePairs(raw.related, "related");
  const unrelated = parsePairs(raw.unrelated, "unrelated");
  if (queries.length === 0 && related.length === 0 && unrelated.length === 0) throw new EvalInputError("輸入至少要有一個查詢或一組文章對");
  return { queries, related, unrelated };
}

// ---------- 統計 ----------
export function percentile(sorted: readonly number[], p: number): number {
  const index = (Math.min(Math.max(p, 0), 100) / 100) * (sorted.length - 1);
  const lo = Math.floor(index);
  const hi = Math.ceil(index);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (index - lo);
}

export interface Summary {
  count: number;
  min: number;
  p10: number;
  p50: number;
  p90: number;
  max: number;
}

export function summarize(values: readonly number[]): Summary | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return { count: sorted.length, min: sorted[0]!, p10: percentile(sorted, 10), p50: percentile(sorted, 50), p90: percentile(sorted, 90), max: sorted.at(-1)! };
}

export interface Bucket {
  from: number;
  to: number;
  count: number;
  pct: number;
}

const round4 = (n: number) => Math.round(n * 1e4) / 1e4;

/** 每 0.05 一格(下界含、上界不含;距離恰為 2 放進最後一格),只到最大值所在的那一格 */
export function histogram(values: readonly number[], width = BUCKET_WIDTH): Bucket[] {
  if (values.length === 0) return [];
  const last = Math.round(MAX_DISTANCE / width) - 1;
  // + 1e-9:0.3 / 0.05 = 5.999… 這類浮點誤差不能讓整數倍的值掉到前一格
  const indexes = values.map((v) => Math.min(Math.max(Math.floor(v / width + 1e-9), 0), last));
  const top = Math.max(...indexes);
  const buckets: Bucket[] = Array.from({ length: top + 1 }, (_, i) => ({ from: round4(i * width), to: round4((i + 1) * width), count: 0, pct: 0 }));
  for (const i of indexes) buckets[i]!.count += 1;
  for (const b of buckets) b.pct = Math.round((b.count / values.length) * 1000) / 10;
  return buckets;
}

export interface F1Result {
  threshold: number;
  f1: number;
  precision: number;
  recall: number;
  /** 兩組有重疊(應該通過的最大距離 ≥ 不該通過的最小距離):沒有任何門檻能完美分開 */
  overlapped: boolean;
}

/**
 * 以 F1 找最佳門檻(通過 = 距離小於門檻):候選是相鄰不同值的中點。F1 並列時取較大(較寬鬆)的門檻——
 * 調太緊會讓相關文章靜默消失(使用者看不到「少了什麼」),調太鬆最壞只是多顯示幾篇(刻意的取捨)。
 */
export function bestF1Threshold(positives: readonly number[], negatives: readonly number[]): F1Result | null {
  if (positives.length === 0 || negatives.length === 0) return null;
  const distinct = [...new Set([...positives, ...negatives])].sort((a, b) => a - b);
  if (distinct.length < 2) return null;
  let best: F1Result | null = null;
  for (let i = 0; i + 1 < distinct.length; i++) {
    const t = (distinct[i]! + distinct[i + 1]!) / 2;
    const tp = positives.filter((d) => d < t).length;
    const fp = negatives.filter((d) => d < t).length;
    const fn = positives.length - tp;
    const f1 = (2 * tp) / (2 * tp + fp + fn);
    if (best === null || f1 > best.f1 + 1e-12 || (Math.abs(f1 - best.f1) <= 1e-12 && t > best.threshold)) {
      best = { threshold: t, f1, precision: tp + fp === 0 ? 0 : tp / (tp + fp), recall: tp / positives.length, overlapped: false };
    }
  }
  if (best) best.overlapped = Math.max(...positives) >= Math.min(...negatives);
  return best;
}

// ---------- 門檻建議 ----------
export type Suggestion =
  | { kind: "suggested"; threshold: number; method: "midpoint" | "f1"; overlapped: boolean; f1: number | null }
  | { kind: "insufficient"; reason: string };

/** 相關文章門檻:相關對的 p90 低於不相干對的 p10 → 取兩者中點;重疊 → F1 最大的切點(標示重疊) */
export function suggestRelatedThreshold(related: readonly number[], unrelated: readonly number[]): Suggestion {
  if (related.length < MIN_PAIRS || unrelated.length < MIN_PAIRS) {
    return { kind: "insufficient", reason: `需要至少 ${MIN_PAIRS} 對相關與 ${MIN_PAIRS} 對不相干的文章對(目前相關 ${related.length} 對、不相干 ${unrelated.length} 對)` };
  }
  const r = summarize(related)!;
  const u = summarize(unrelated)!;
  if (r.p90 < u.p10) return { kind: "suggested", threshold: (r.p90 + u.p10) / 2, method: "midpoint", overlapped: false, f1: null };
  const best = bestF1Threshold(related, unrelated);
  return best ? { kind: "suggested", threshold: best.threshold, method: "f1", overlapped: true, f1: best.f1 } : { kind: "insufficient", reason: "距離值全部相同,無法建議" };
}

/** 搜尋門檻:預期文章的距離(應該通過)vs 其他文章的距離(不該通過),取 F1 最大的切點 */
export function suggestSearchThreshold(expected: readonly number[], others: readonly number[]): Suggestion {
  if (expected.length < MIN_EXPECTED || others.length < 1) {
    return { kind: "insufficient", reason: `需要至少 ${MIN_EXPECTED} 個預期文章的距離與 1 個其他文章的距離(目前預期 ${expected.length} 個、其他 ${others.length} 個)` };
  }
  const best = bestF1Threshold(expected, others);
  return best ? { kind: "suggested", threshold: best.threshold, method: "f1", overlapped: best.overlapped, f1: best.f1 } : { kind: "insufficient", reason: "距離值全部相同,無法建議" };
}

// ---------- 分析 ----------
export interface QueryMeasure {
  query: string;
  /** distance 為 null:預期文章不存在、沒發布或沒有段落 */
  expected: Array<{ ref: string; title: string | null; distance: number | null }>;
  /** 其他已發布文章對這個查詢的最近段落距離 */
  others: number[];
}

export interface AnalysisData {
  publishedCount: number;
  /** 所有已發布文章兩兩之間的最近段落距離 */
  allPairs: number[];
  related: number[];
  unrelated: number[];
  queries: QueryMeasure[];
}

export interface Report {
  sample: { publishedCount: number; minimum: number; enough: boolean };
  warnings: string[];
  pairs: { all: { summary: Summary | null; histogram: Bucket[] }; related: Summary | null; unrelated: Summary | null };
  queries: Array<{
    query: string;
    expected: Array<{ ref: string; title: string | null; distance: number | null; rank: number | null; passes: boolean }>;
    nonExpectedWithinCurrent: number;
  }>;
  expectedDistances: Summary | null;
  nonExpectedDistances: Summary | null;
  current: { search: number; related: number };
  suggestions: { search: Suggestion; related: Suggestion };
  recommendation: { search: string; related: string };
}

const f2 = (n: number) => n.toFixed(2);

function recommend(suggestion: Suggestion, current: number, publishedCount: number): string {
  if (publishedCount < MIN_PUBLISHED_ARTICLES) return `不建議調整:樣本不足(已發布文章 ${publishedCount} 篇 < ${MIN_PUBLISHED_ARTICLES})`;
  if (suggestion.kind === "insufficient") return `資料不足:${suggestion.reason}`;
  if (suggestion.overlapped) return `分布重疊,調整前請人工檢視後再決定(F1 最佳切點 ${f2(suggestion.threshold)},目前 ${f2(current)})`;
  if (Math.abs(suggestion.threshold - current) < ADJUST_DELTA) return `不需調整(建議值 ${f2(suggestion.threshold)} 與目前值 ${f2(current)} 相近)`;
  return `可考慮調整為 ${f2(suggestion.threshold)}(目前 ${f2(current)})`;
}

export function analyze(data: AnalysisData, current: { search: number; related: number }): Report {
  const enough = data.publishedCount >= MIN_PUBLISHED_ARTICLES;
  const warnings: string[] = [];
  if (!enough) warnings.push(`樣本不足(已發布文章 ${data.publishedCount} 篇 < ${MIN_PUBLISHED_ARTICLES}):不建議調整預設值,以下建議僅供參考`);

  const expectedDistances: number[] = [];
  const otherDistances: number[] = [];
  const queries = data.queries.map((q) => {
    otherDistances.push(...q.others);
    return {
      query: q.query,
      expected: q.expected.map((e) => {
        if (e.distance === null) {
          warnings.push(`查詢「${q.query}」的預期文章「${e.ref}」沒有可比對的距離(未發布、不存在或沒有段落)`);
          return { ref: e.ref, title: e.title, distance: null, rank: null, passes: false };
        }
        expectedDistances.push(e.distance);
        return { ref: e.ref, title: e.title, distance: e.distance, rank: 1 + q.others.filter((d) => d < e.distance!).length, passes: e.distance < current.search };
      }),
      nonExpectedWithinCurrent: q.others.filter((d) => d < current.search).length,
    };
  });

  const suggestions = { search: suggestSearchThreshold(expectedDistances, otherDistances), related: suggestRelatedThreshold(data.related, data.unrelated) };
  return {
    sample: { publishedCount: data.publishedCount, minimum: MIN_PUBLISHED_ARTICLES, enough },
    warnings,
    pairs: { all: { summary: summarize(data.allPairs), histogram: histogram(data.allPairs) }, related: summarize(data.related), unrelated: summarize(data.unrelated) },
    queries,
    expectedDistances: summarize(expectedDistances),
    nonExpectedDistances: summarize(otherDistances),
    current,
    suggestions,
    recommendation: { search: recommend(suggestions.search, current.search, data.publishedCount), related: recommend(suggestions.related, current.related, data.publishedCount) },
  };
}

// ---------- 報告 ----------
const fmtSummary = (label: string, s: Summary | null) =>
  s === null ? `${label}:(沒有資料)` : `${label}:${s.count} 筆 · 最小 ${s.min.toFixed(3)} · p10 ${s.p10.toFixed(3)} · 中位 ${s.p50.toFixed(3)} · p90 ${s.p90.toFixed(3)} · 最大 ${s.max.toFixed(3)}`;
const fmtSuggestion = (s: Suggestion) => (s.kind === "insufficient" ? `(資料不足)` : `${s.threshold.toFixed(3)}(${s.method === "midpoint" ? "中點" : "F1 最佳"}${s.overlapped ? ",分布重疊" : ""})`);

export function formatReport(report: Report): string {
  const lines: string[] = [];
  for (const w of report.warnings) lines.push(`⚠ ${w}`);
  if (report.warnings.length > 0) lines.push("");
  lines.push(`已發布文章 ${report.sample.publishedCount} 篇(至少 ${report.sample.minimum} 篇才建議調整門檻)`, "");
  lines.push("門檻", `  搜尋(語意距離)  目前 ${report.current.search.toFixed(3)} · 建議 ${fmtSuggestion(report.suggestions.search)}`, `    → ${report.recommendation.search}`);
  lines.push(`  相關文章        目前 ${report.current.related.toFixed(3)} · 建議 ${fmtSuggestion(report.suggestions.related)}`, `    → ${report.recommendation.related}`, "");
  lines.push("已發布文章兩兩距離分布(最近段落)", `  ${fmtSummary("全部", report.pairs.all.summary)}`);
  const max = Math.max(1, ...report.pairs.all.histogram.map((b) => b.count));
  for (const b of report.pairs.all.histogram) lines.push(`  ${b.from.toFixed(2)}–${b.to.toFixed(2)}  ${"█".repeat(Math.round((b.count / max) * 30)).padEnd(30)} ${b.count} (${b.pct}%)`);
  lines.push(`  ${fmtSummary("相關對", report.pairs.related)}`, `  ${fmtSummary("不相干對", report.pairs.unrelated)}`, "");
  lines.push("查詢", `  ${fmtSummary("預期文章距離", report.expectedDistances)}`, `  ${fmtSummary("其他文章距離", report.nonExpectedDistances)}`);
  for (const q of report.queries) {
    lines.push(`  「${q.query}」(目前搜尋門檻內有 ${q.nonExpectedWithinCurrent} 篇非預期文章)`);
    for (const e of q.expected) {
      lines.push(e.distance === null ? `    ✗ ${e.title ?? e.ref} — 沒有距離` : `    ${e.passes ? "✓" : "✗"} ${e.title ?? e.ref} — 距離 ${e.distance.toFixed(3)} · 名次 ${e.rank}`);
    }
  }
  return lines.join("\n");
}
