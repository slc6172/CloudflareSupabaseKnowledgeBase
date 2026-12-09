// 用法:
//   node scripts/migrations-cli.ts required-version        印出此版本需要的資料庫版本(最新遷移編號)
//   node scripts/migrations-cli.ts bundle <輸出檔>          產生 apply bundle(自上一個 v* 標籤以來新增的遷移)
//   node scripts/migrations-cli.ts bundle <輸出檔> --all    產生「全部遷移」的 bundle(第一次建置資料庫用;不看標籤)
//   node scripts/migrations-cli.ts check-immutable          已發布(被 v* 標籤包含)的遷移檔不得被修改或刪除
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildBundle,
  bundleSincePreviousTag,
  findModifiedPublishedMigrations,
  lintMigration,
  listMigrations,
  requiredSchemaVersion,
} from "./lib/migrations.ts";

const repoDir = process.cwd();
const migrationsDir = resolve(repoDir, "supabase/migrations");
const [command, arg, flag] = process.argv.slice(2);

switch (command) {
  case "required-version": {
    console.log(requiredSchemaVersion(listMigrations(migrationsDir)));
    break;
  }
  case "bundle": {
    if (!arg) throw new Error("缺少輸出檔參數");
    const problems = listMigrations(migrationsDir).flatMap(lintMigration);
    if (problems.length > 0) {
      for (const p of problems) console.error(`✗ ${p}`);
      process.exit(1);
    }
    if (flag !== undefined && flag !== "--all") throw new Error(`不認得的參數:${flag}(只接受 --all)`);
    if (flag === "--all") {
      // 第一次建置資料庫:全新 clone 通常帶有上游的 v* 標籤,「自上一個標籤以來」會變成空的(或缺前面的遷移),所以不看標籤,輸出全部。
      const all = listMigrations(migrationsDir);
      writeFileSync(arg, buildBundle(all, 0));
      console.error(`apply bundle 已寫入 ${arg}(全部遷移,預期資料庫目前版本 0)`);
      break;
    }
    const { bundle, appliedThrough, previousTag } = bundleSincePreviousTag({ repoDir, migrationsDir });
    writeFileSync(arg, bundle);
    console.error(`apply bundle 已寫入 ${arg}(相對於 ${previousTag ?? "無標籤"},預期資料庫目前版本 ${appliedThrough})`);
    break;
  }
  case "check-immutable": {
    const problems = findModifiedPublishedMigrations({ repoDir });
    if (problems.length > 0) {
      for (const p of problems) console.error(`✗ ${p}`);
      process.exit(1);
    }
    console.log("已發布的遷移檔皆未被修改");
    break;
  }
  default:
    console.error("用法:migrations-cli.ts <required-version | bundle <輸出檔> [--all] | check-immutable>");
    process.exit(2);
}
