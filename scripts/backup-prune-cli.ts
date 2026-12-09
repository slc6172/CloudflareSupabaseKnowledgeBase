// 刪除超過份數的舊備份(backup.yml 的 prune 工作)。環境變數:GITHUB_TOKEN、GITHUB_REPOSITORY(內建)、KEEP。
import { parseKeep, runPrune } from "./lib/backup-prune.ts";

try {
  const keep = parseKeep(process.env.KEEP);
  const deleted = await runPrune({ fetch, token: process.env.GITHUB_TOKEN ?? "", repo: process.env.GITHUB_REPOSITORY ?? "", keep });
  console.log(`保留最近 ${keep} 份,刪除 ${deleted.length} 份舊備份`);
} catch (error) {
  console.error(`backup-prune: ${error instanceof Error ? error.message : "失敗"}`);
  process.exit(1);
}
