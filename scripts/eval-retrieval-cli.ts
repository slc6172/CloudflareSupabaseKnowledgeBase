// 用法:npm run eval:retrieval -- --input eval.json [--out eval-output/report.json]
// 離線檢索品質評測。真實的資料庫與 Workers AI 只在這裡接上;邏輯與錯誤處理都在 scripts/lib/retrieval-eval-run.ts(有單元測試)。
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import pg from "pg";
import { createPgEvalDb } from "./lib/retrieval-eval-db.ts";
import { main } from "./lib/retrieval-eval-run.ts";
import { createRestEmbedder } from "./lib/workers-ai-rest.ts";

const code = await main(process.argv.slice(2), process.env, {
  readFile: (path) => readFile(path, "utf8"),
  writeFile: async (path, content) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  },
  createDb: async (url) => {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    return { db: createPgEvalDb(client), close: () => client.end() };
  },
  createEmbedder: (options) => createRestEmbedder(options),
  print: (line) => console.log(line),
  printError: (line) => console.error(line),
});
process.exit(code);
