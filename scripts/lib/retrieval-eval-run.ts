import { RELATED_MAX_DISTANCE, SEMANTIC_MAX_DISTANCE } from "../../src/worker/search/constants.ts";
import { EvalDbError, type EvalDb } from "./retrieval-eval-db.ts";
import { EvalInputError, analyze, formatReport, parseEvalInput, type EvalInput, type QueryMeasure, type Report } from "./retrieval-eval.ts";
import { RestEmbeddingError, type RestEmbedder } from "./workers-ai-rest.ts";

// 評測的編排:輸入 → 嵌入查詢 → 取距離 → 分析。資料庫與嵌入器都由呼叫端注入(測試用假的;CLI 用真實的)。
// 目前的門檻直接讀 src/worker/search/constants.ts——那是門檻唯一的來源,報告裡的「目前值」永遠是 Worker 實際使用的值。
export async function runEval(input: EvalInput, deps: { db: EvalDb; embedder: RestEmbedder }): Promise<{ report: Report; text: string }> {
  const { db, embedder } = deps;
  const extraWarnings: string[] = [];
  const publishedCount = await db.publishedCount();

  const refs = [...input.queries.flatMap((q) => q.expected), ...[...input.related, ...input.unrelated].flat()];
  const resolved = refs.length > 0 ? await db.resolveArticles(refs) : new Map();

  async function pairDistances(pairs: Array<[string, string]>): Promise<number[]> {
    const usable: Array<{ ids: [string, string]; label: string }> = [];
    for (const [a, b] of pairs) {
      const ra = resolved.get(a);
      const rb = resolved.get(b);
      if (!ra || !rb) extraWarnings.push(`文章對「${a}」–「${b}」有一邊找不到(未發布、不存在或沒有段落),已略過`);
      else usable.push({ ids: [ra.id, rb.id], label: `「${a}」–「${b}」` });
    }
    if (usable.length === 0) return [];
    const distances = await db.pairDistances(usable.map((u) => u.ids));
    const out: number[] = [];
    distances.forEach((d, i) => {
      if (d === null) extraWarnings.push(`文章對${usable[i]!.label}沒有距離(其中一篇沒有段落),已略過`);
      else out.push(d);
    });
    return out;
  }

  const allPairs = await db.allPairDistances();
  const related = await pairDistances(input.related);
  const unrelated = await pairDistances(input.unrelated);

  const queries: QueryMeasure[] = [];
  if (input.queries.length > 0) {
    // 只送查詢文字(與 Worker 的搜尋完全相同:不加標題、不加前綴)
    const vectors = await embedder.embed(input.queries.map((q) => q.query));
    for (const [i, q] of input.queries.entries()) {
      const rows = await db.queryDistances(vectors[i]!);
      const expectedIds = new Set<string>();
      const expected = q.expected.map((ref) => {
        const r = resolved.get(ref) ?? null;
        if (r) expectedIds.add(r.id);
        return { ref, title: r?.title ?? null, distance: r ? (rows.find((row) => row.id === r.id)?.distance ?? null) : null };
      });
      queries.push({ query: q.query, expected, others: rows.filter((row) => !expectedIds.has(row.id)).map((row) => row.distance) });
    }
  }

  const report = analyze({ publishedCount, allPairs, related, unrelated, queries }, { search: SEMANTIC_MAX_DISTANCE, related: RELATED_MAX_DISTANCE });
  report.warnings.push(...extraWarnings);
  return { report, text: formatReport(report) };
}

// ---------------- CLI ----------------
export interface CliDeps {
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  createDb(url: string): Promise<{ db: EvalDb; close(): Promise<void> }>;
  createEmbedder(options: { accountId: string; apiToken: string }): RestEmbedder;
  print(line: string): void;
  printError(line: string): void;
}

const HELP = `用法:npm run eval:retrieval -- --input <評測輸入.json> [--out <報告.json>]

離線評測檢索品質,用真實資料給出「搜尋」與「相關文章」距離門檻的建議值。只讀:不寫資料庫、不改任何文章。
門檻唯一的來源是 src/worker/search/constants.ts;工具只給建議,是否採用由你決定。

環境變數(都必填):
  EVAL_DATABASE_URL        Postgres 連線字串。建議用唯讀角色;工具一律在 READ ONLY 交易內執行。
                           直連是 IPv6,IPv4 網路請用 Supavisor 的 session pooler(postgres.<project-ref>@…pooler.supabase.com:5432)
  CLOUDFLARE_ACCOUNT_ID    Cloudflare 帳號 ID
  CLOUDFLARE_API_TOKEN     需要 Account → Workers AI → Read 權限(用來嵌入查詢文字;每個查詢約幾十個 token)

輸入檔格式與取樣規則見 docs/retrieval-eval.md。已發布文章少於 30 篇時,報告會警告「不建議調整預設值」。

結束碼:0 成功;1 執行失敗(資料庫 / Workers AI);2 參數、環境變數或輸入檔錯誤。`;

const ENV_NAMES = ["EVAL_DATABASE_URL", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"] as const;

/** 回傳結束碼。任何輸出(含錯誤)都不包含連線字串、密碼或令牌。 */
export async function main(argv: string[], env: Record<string, string | undefined>, deps: CliDeps): Promise<number> {
  let input: string | null = null;
  let out: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      deps.print(HELP);
      return 0;
    }
    if (arg === "--input" || arg === "--out") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        deps.printError(`${arg} 需要一個值`);
        return 2;
      }
      if (arg === "--input") input = value;
      else out = value;
      i++;
      continue;
    }
    deps.printError(`不認得的參數:${arg}(用 --help 看用法)`);
    return 2;
  }
  if (input === null) {
    deps.printError("缺少 --input <評測輸入.json>(用 --help 看用法)");
    return 2;
  }
  if (out !== null && !out.endsWith(".json")) {
    deps.printError("--out 必須是 .json 檔");
    return 2;
  }
  const missing = ENV_NAMES.filter((name) => !env[name]);
  if (missing.length > 0) {
    deps.printError(`缺少環境變數:${missing.join("、")}(用 --help 看說明)`);
    return 2;
  }

  let parsed: EvalInput;
  try {
    const raw = await deps.readFile(input).catch(() => {
      throw new EvalInputError(`讀不到輸入檔「${input}」`);
    });
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new EvalInputError("輸入檔不是合法的 JSON");
    }
    parsed = parseEvalInput(json);
  } catch (error) {
    deps.printError(error instanceof EvalInputError ? error.message : "輸入檔錯誤");
    return 2;
  }

  let handle: Awaited<ReturnType<CliDeps["createDb"]>> | null = null;
  try {
    try {
      handle = await deps.createDb(env.EVAL_DATABASE_URL!);
    } catch {
      deps.printError("無法連線到資料庫,請檢查 EVAL_DATABASE_URL 與網路(直連是 IPv6,IPv4 網路請改用 session pooler)");
      return 1;
    }
    const embedder = deps.createEmbedder({ accountId: env.CLOUDFLARE_ACCOUNT_ID!, apiToken: env.CLOUDFLARE_API_TOKEN! });
    const { report, text } = await runEval(parsed, { db: handle.db, embedder });
    deps.print(text);
    if (out !== null) await deps.writeFile(out, JSON.stringify(report, null, 2));
    return 0;
  } catch (error) {
    // 固定訊息:資料庫 / Workers AI 的錯誤用它們自己的固定文字;其他錯誤(例如 pg 的連線錯誤可能帶主機與帳號)一律通用
    deps.printError(error instanceof RestEmbeddingError || error instanceof EvalDbError ? `評測失敗:${error.message}` : "評測失敗(未預期的錯誤)");
    return 1;
  } finally {
    await handle?.close().catch(() => {});
  }
}
