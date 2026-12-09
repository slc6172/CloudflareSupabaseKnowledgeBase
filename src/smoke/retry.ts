import type { SmokeResult } from "./smoke.ts";

// 煙霧測試的重試:剛部署完的幾十秒內,線上可能新舊版本並存——同一輪測試裡有的請求打到舊版本而失敗。
// 重試只是等它收斂;每次都失敗仍然失敗(回傳最後一次的失敗),不會吞掉真正的問題。
// run 自己丟出例外是程式錯誤,不是部署時間差:原樣丟出,不重試。
export interface RetryResult extends SmokeResult {
  attempts: number;
  /** 每一次嘗試的失敗清單(通過的那次是空陣列),讓人事後看得到曾經不穩 */
  history: string[][];
}

export async function runSmokeWithRetry(options: {
  run: () => Promise<SmokeResult>;
  sleep: (ms: number) => Promise<void>;
  attempts: number;
  delayMs: number;
  log?: (line: string) => void;
}): Promise<RetryResult> {
  const { run, sleep, attempts, delayMs, log } = options;
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 10) throw new Error("attempts 必須是 1 到 10 的整數");
  if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 120_000) throw new Error("delayMs 必須是 0 到 120000 的整數(毫秒)");

  const history: string[][] = [];
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const result = await run();
    history.push(result.failures);
    if (result.ok) return { ok: true, failures: [], attempts: attempt, history };
    const last = attempt === attempts;
    if (attempts > 1) log?.(
      `第 ${attempt}/${attempts} 次煙霧測試未通過(${result.failures.length} 項)${last ? "" : `;${Math.round(delayMs / 1000)} 秒後重試(剛部署完時新舊版本可能短暫並存)`}:\n${result.failures.map((f) => `  ✗ ${f}`).join("\n")}`,
    );
    if (last) return { ok: false, failures: result.failures, attempts: attempt, history };
    await sleep(delayMs);
  }
  throw new Error("unreachable");
}
