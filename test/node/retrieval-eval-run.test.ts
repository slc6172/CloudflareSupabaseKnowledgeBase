import { describe, expect, it, vi } from "vitest";
import { RELATED_MAX_DISTANCE, SEMANTIC_MAX_DISTANCE } from "../../src/worker/search/constants.ts";
import { EMBEDDING_DIMENSIONS } from "../../src/worker/embedding/constants.ts";
import { EvalDbError, type EvalDb } from "../../scripts/lib/retrieval-eval-db.ts";
import { main, runEval, type CliDeps } from "../../scripts/lib/retrieval-eval-run.ts";
import { RestEmbeddingError, type RestEmbedder } from "../../scripts/lib/workers-ai-rest.ts";

const vecFor = (text: string) => Array.from({ length: EMBEDDING_DIMENSIONS }, (_, k) => (k === text.length ? 1 : 0));

// 假資料庫:5 篇文章 a..e,每個查詢的距離表由 distances[查詢向量中 1 所在的索引(= 查詢字數)] 決定
function fakeDb(over: Partial<EvalDb> & { published?: number } = {}) {
  const byId: Record<string, string> = { "id-a": "文章 A", "id-b": "文章 B", "id-c": "文章 C", "id-d": "文章 D", "id-e": "文章 E" };
  const calls: string[] = [];
  const db: EvalDb = {
    publishedCount: async () => (calls.push("count"), over.published ?? 40),
    resolveArticles: async (refs) => {
      calls.push("resolve");
      const map = new Map<string, { id: string; title: string } | null>();
      for (const ref of new Set(refs)) {
        const id = byId[ref] ? ref : Object.keys(byId).find((k) => byId[k] === ref);
        map.set(ref, id ? { id, title: byId[id]! } : null);
      }
      return map;
    },
    allPairDistances: async () => (calls.push("allPairs"), [0.1, 0.2, 0.5, 0.6, 0.7]),
    pairDistances: async (pairs) => (calls.push("pairs"), pairs.map((_, i) => 0.1 + i * 0.01)),
    queryDistances: async (vector) => {
      calls.push("query");
      const len = vector.indexOf(1); // = 查詢文字長度
      return [
        { id: "id-a", title: "文章 A", distance: 0.1 + len * 0.01 },
        { id: "id-b", title: "文章 B", distance: 0.5 },
        { id: "id-c", title: "文章 C", distance: 0.6 },
      ];
    },
    ...over,
  };
  return { db, calls };
}
const fakeEmbedder = () => {
  const texts: string[][] = [];
  const embedder: RestEmbedder = { embed: async (t) => (texts.push(t), t.map(vecFor)) };
  return { embedder, texts };
};

describe("runEval", () => {
  it("一次嵌入全部查詢(只送查詢文字)→ 每個查詢取距離表 → 預期文章與其他文章分開 → 用目前的門檻常數產生報告", async () => {
    const { db } = fakeDb();
    const { embedder, texts } = fakeEmbedder();
    const { report, text } = await runEval({ queries: [{ query: "ab", expected: ["id-a"] }, { query: "abc", expected: ["文章 B"] }], related: [], unrelated: [] }, { db, embedder });
    expect(texts).toEqual([["ab", "abc"]]);
    const [q1, q2] = report.queries;
    expect(q1!.expected[0]).toMatchObject({ ref: "id-a", title: "文章 A", rank: 1, passes: true });
    expect(q1!.expected[0]!.distance).toBeCloseTo(0.12, 6);
    expect(q2!.expected[0]).toMatchObject({ ref: "文章 B", title: "文章 B", distance: 0.5, passes: false });
    expect(report.current).toEqual({ search: SEMANTIC_MAX_DISTANCE, related: RELATED_MAX_DISTANCE });
    expect(text).toContain(SEMANTIC_MAX_DISTANCE.toFixed(3));
    expect(report.sample.publishedCount).toBe(40);
  });

  it("預期文章不在距離表裡(未發布 / 不存在 / 沒有段落)→ 距離 null 並警告;其他文章的距離不含預期文章", async () => {
    const { db } = fakeDb();
    const { embedder } = fakeEmbedder();
    const { report } = await runEval({ queries: [{ query: "x", expected: ["id-a", "不存在的文章"] }], related: [], unrelated: [] }, { db, embedder });
    const q = report.queries[0]!;
    expect(q.expected.map((e) => [e.ref, e.distance === null])).toEqual([["id-a", false], ["不存在的文章", true]]);
    expect(report.warnings.some((w) => w.includes("不存在的文章"))).toBe(true);
    expect(report.nonExpectedDistances!.count).toBe(2); // B、C(A 是預期文章,不算「其他」)
  });

  it("相關 / 不相干文章對:解析成 id → 取距離;有一邊解析不到的對略過並警告;距離為 null 的對略過並警告", async () => {
    const calls: Array<Array<[string, string]>> = [];
    const { db } = fakeDb({ pairDistances: async (pairs) => (calls.push(pairs), pairs.map((p) => (p[0] === "id-c" ? null : 0.2))) });
    const { embedder } = fakeEmbedder();
    const { report } = await runEval(
      { queries: [], related: [["id-a", "id-b"], ["id-a", "找不到"], ["id-c", "id-a"]], unrelated: [["id-a", "id-e"]] },
      { db, embedder },
    );
    expect(calls).toEqual([[["id-a", "id-b"], ["id-c", "id-a"]], [["id-a", "id-e"]]].map((c) => c) as never);
    expect(report.pairs.related!.count).toBe(1);
    expect(report.pairs.unrelated!.count).toBe(1);
    expect(report.warnings.filter((w) => w.includes("找不到")).length).toBe(1);
    expect(report.warnings.some((w) => w.includes("id-c") && w.includes("沒有距離"))).toBe(true);
  });

  it("沒有查詢 → 不呼叫嵌入;全部資料庫查詢都是讀取(count / resolve / allPairs / pairs / query)", async () => {
    const { db, calls } = fakeDb();
    const { embedder, texts } = fakeEmbedder();
    await runEval({ queries: [], related: [["id-a", "id-b"]], unrelated: [] }, { db, embedder });
    expect(texts).toEqual([]);
    expect(calls).not.toContain("query");
    expect(new Set(calls)).toEqual(new Set(["count", "resolve", "allPairs", "pairs"]));
  });

  it("樣本不足(< 30 篇)的警告在報告最前面", async () => {
    const { db } = fakeDb({ published: 12 });
    const { embedder } = fakeEmbedder();
    const { report, text } = await runEval({ queries: [{ query: "x", expected: ["id-a"] }], related: [], unrelated: [] }, { db, embedder });
    expect(report.warnings[0]).toContain("樣本不足");
    expect(text.split("\n")[0]).toContain("樣本不足");
  });

  it("嵌入或資料庫失敗 → 原樣往上丟(CLI 負責把它轉成固定訊息)", async () => {
    const { db } = fakeDb();
    const failing: RestEmbedder = { embed: async () => { throw new RestEmbeddingError("auth", "token 無效"); } };
    await expect(runEval({ queries: [{ query: "x", expected: ["id-a"] }], related: [], unrelated: [] }, { db, embedder: failing })).rejects.toThrow(RestEmbeddingError);
    const bad = fakeDb({ allPairDistances: async () => { throw new EvalDbError("壞了"); } });
    await expect(runEval({ queries: [], related: [["id-a", "id-b"]], unrelated: [] }, { db: bad.db, embedder: fakeEmbedder().embedder })).rejects.toThrow(EvalDbError);
  });
});

// ---- CLI ----
const SECRET_URL = "postgres://eval:SECRET-PASSWORD@db.example.supabase.co:5432/postgres";
const SECRET_TOKEN = "SECRET-CF-TOKEN";
const ENV = { EVAL_DATABASE_URL: SECRET_URL, CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef", CLOUDFLARE_API_TOKEN: SECRET_TOKEN };
const INPUT = JSON.stringify({ queries: [{ query: "ab", expected: ["id-a"] }] });

function cli(over: Partial<CliDeps> & { files?: Record<string, string> } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const written: Record<string, string> = {};
  const created = { db: 0, embedder: 0 };
  const deps: CliDeps = {
    readFile: async (p) => {
      const content = (over.files ?? { "eval.json": INPUT })[p];
      if (content === undefined) throw new Error(`ENOENT ${p}`);
      return content;
    },
    writeFile: async (p, c) => void (written[p] = c),
    createDb: async () => (created.db++, { db: fakeDb().db, close: async () => {} }),
    createEmbedder: () => (created.embedder++, fakeEmbedder().embedder),
    print: (line) => out.push(line),
    printError: (line) => err.push(line),
    ...over,
  };
  return { deps, out, err, written, created, run: (argv: string[], env: Record<string, string | undefined> = ENV) => main(argv, env, deps) };
}

describe("main(CLI)", () => {
  it("成功 → 印出報告、結束碼 0;--out 另存 JSON 報告(不含任何環境變數的值)", async () => {
    const c = cli();
    expect(await c.run(["--input", "eval.json", "--out", "eval-output/report.json"])).toBe(0);
    expect(c.out.join("\n")).toContain("已發布文章 40 篇");
    const saved = JSON.parse(c.written["eval-output/report.json"]!);
    expect(saved.sample.publishedCount).toBe(40);
    for (const secret of [SECRET_URL, "SECRET-PASSWORD", SECRET_TOKEN]) {
      expect(c.out.join("\n") + c.err.join("\n") + c.written["eval-output/report.json"]).not.toContain(secret);
    }
  });

  it("缺少環境變數 → 結束碼 2,列出缺哪些(只有名稱),不建立資料庫連線或嵌入器", async () => {
    const c = cli();
    expect(await c.run(["--input", "eval.json"], { EVAL_DATABASE_URL: SECRET_URL })).toBe(2);
    expect(c.err.join("\n")).toContain("CLOUDFLARE_ACCOUNT_ID");
    expect(c.err.join("\n")).toContain("CLOUDFLARE_API_TOKEN");
    expect(c.err.join("\n")).not.toContain(SECRET_URL);
    expect(c.created).toEqual({ db: 0, embedder: 0 });
  });

  it.each<[string, string[], string]>([
    ["沒有 --input", [], "--input"],
    ["未知參數", ["--input", "eval.json", "--nope"], "--nope"],
    ["--out 不是 .json", ["--input", "eval.json", "--out", "report.txt"], ".json"],
    ["--input 缺值", ["--input"], "--input"],
  ])("參數錯誤:%s → 結束碼 2,說明哪裡錯,不做任何網路或資料庫動作", async (_n, argv, mention) => {
    const c = cli();
    expect(await c.run(argv)).toBe(2);
    expect(c.err.join("\n")).toContain(mention);
    expect(c.created).toEqual({ db: 0, embedder: 0 });
  });

  it("輸入檔讀不到、不是 JSON、格式不對 → 結束碼 2 與明確訊息(不做網路或資料庫動作)", async () => {
    for (const [files, mention] of [[{}, "eval.json"], [{ "eval.json": "{ not json" }, "JSON"], [{ "eval.json": '{"queries":"x"}' }, "queries"]] as const) {
      const c = cli({ files: files as Record<string, string> });
      expect(await c.run(["--input", "eval.json"])).toBe(2);
      expect(c.err.join("\n")).toContain(mention);
      expect(c.created).toEqual({ db: 0, embedder: 0 });
    }
  });

  it("--help → 結束碼 0 並說明用法、環境變數與取樣規則", async () => {
    const c = cli();
    expect(await c.run(["--help"])).toBe(0);
    const text = c.out.join("\n");
    for (const needle of ["--input", "EVAL_DATABASE_URL", "CLOUDFLARE_API_TOKEN", "Workers AI", "唯讀"]) expect(text).toContain(needle);
  });

  it("執行中失敗 → 結束碼 1 與固定訊息(嵌入 / 資料庫的錯誤用它們自己的固定文字;未預期的錯誤一律通用),任何輸出都不含連線字串、密碼或令牌;連線一定關閉", async () => {
    const closes = vi.fn(async () => {});
    for (const failure of [new RestEmbeddingError("auth", "token 無效(固定訊息)"), new EvalDbError("資料庫錯誤(固定訊息)"), new Error(`connect failed ${SECRET_URL} ${SECRET_TOKEN}`)]) {
      const c = cli({
        createDb: async () => ({ db: { ...fakeDb().db, publishedCount: async () => { throw failure; } }, close: closes }),
      });
      expect(await c.run(["--input", "eval.json"])).toBe(1);
      const all = c.out.join("\n") + c.err.join("\n");
      for (const secret of [SECRET_URL, "SECRET-PASSWORD", SECRET_TOKEN]) expect(all).not.toContain(secret);
      if (failure instanceof Error && failure.message.includes("固定訊息")) expect(all).toContain("固定訊息");
    }
    expect(closes).toHaveBeenCalledTimes(3);
  });

  it("連線字串連不上(createDb 丟錯)→ 結束碼 1,訊息不含連線字串", async () => {
    const c = cli({ createDb: async () => { throw new Error(`ECONNREFUSED ${SECRET_URL}`); } });
    expect(await c.run(["--input", "eval.json"])).toBe(1);
    expect(c.out.join("\n") + c.err.join("\n")).not.toContain("SECRET-PASSWORD");
  });
});
