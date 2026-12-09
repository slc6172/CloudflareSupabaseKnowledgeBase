// Lighthouse 報告(JSON)→ GitHub 工作摘要用的 Markdown。只回報、不阻擋:報告壞掉時說明原因,不當成分數 0。
// 門檻採 Google 對「良好」的定義(行動):LCP ≤ 2.5 s、TBT ≤ 200 ms、CLS ≤ 0.1、FCP ≤ 1.8 s;效能分數 ≥ 90。
type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

const CATEGORIES: Array<[key: string, label: string]> = [
  ["performance", "效能"],
  ["accessibility", "無障礙"],
  ["best-practices", "最佳實務"],
  ["seo", "SEO"],
];
const METRICS: Array<{ id: string; label: string; limit?: number; limitText: string }> = [
  { id: "first-contentful-paint", label: "FCP", limit: 1800, limitText: "≤ 1.8 s" },
  { id: "largest-contentful-paint", label: "LCP", limit: 2500, limitText: "≤ 2.5 s" },
  { id: "total-blocking-time", label: "TBT", limit: 200, limitText: "≤ 200 ms" },
  { id: "cumulative-layout-shift", label: "CLS", limit: 0.1, limitText: "≤ 0.1" },
  { id: "speed-index", label: "Speed Index", limitText: "(僅供參考)" },
];

/** 表格儲存格 / 單行文字用:去掉換行與 HTML、轉義 | */
const cell = (value: unknown): string =>
  String(value ?? "")
    .replace(/[\r\n]+/g, " ")
    .replace(/[<>]/g, "")
    .replace(/\|/g, "\\|")
    .slice(0, 300);

const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

export function summarizeLighthouse(report: unknown): string {
  if (!isObject(report)) throw new Error("Lighthouse 報告格式不對(不是物件)");
  const lines: string[] = ["# Lighthouse(行動模擬)", ""];
  const form = isObject(report.configSettings) ? report.configSettings.formFactor : undefined;
  lines.push(`- 網址:${cell(report.finalDisplayedUrl ?? report.requestedUrl)}`);
  lines.push(`- 模式:${form === "desktop" ? "桌機" : "行動"} · Lighthouse ${cell(report.lighthouseVersion ?? "—")} · ${cell(report.fetchTime ?? "")}`);
  lines.push("- **只回報、不阻擋**:這份結果不影響 CI 是否通過,用來觀察趨勢。", "");

  if (isObject(report.runtimeError)) {
    lines.push(`**Lighthouse 執行失敗,沒有可信的分數**:\`${cell(report.runtimeError.code)}\` ${cell(report.runtimeError.message)}`);
    return lines.join("\n") + "\n";
  }

  const categories = isObject(report.categories) ? report.categories : {};
  lines.push("| 類別 | 分數 |", "|---|---|");
  for (const [key, label] of CATEGORIES) {
    const entry = categories[key];
    const raw = isObject(entry) ? num(entry.score) : null;
    if (raw === null) {
      lines.push(`| ${label} | — |`);
      continue;
    }
    const score = Math.round(raw * 100);
    lines.push(`| ${label} | ${score}${key === "performance" && score < 90 ? " ⚠️(目標 ≥ 90)" : ""} |`);
  }

  const audits = isObject(report.audits) ? report.audits : {};
  lines.push("", "| 指標 | 數值 | 良好標準 |", "|---|---|---|");
  for (const m of METRICS) {
    const entry = audits[m.id];
    const value = isObject(entry) ? num(entry.numericValue) : null;
    if (value === null) {
      lines.push(`| ${m.label} | — | ${m.limitText} |`);
      continue;
    }
    const shown = isObject(entry) && typeof entry.displayValue === "string" ? entry.displayValue : String(value);
    const over = m.limit !== undefined && value > m.limit;
    lines.push(`| ${m.label} | ${cell(shown)}${over ? " ⚠️" : ""} | ${m.limitText} |`);
  }
  return lines.join("\n") + "\n";
}
