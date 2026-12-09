import { readFileSync } from "node:fs";
import { supabaseOriginFromUrl } from "../../src/worker/http/security-headers.ts";
import { parseJsonc } from "./jsonc.ts";

// 建置時決定頁面 CSP 的 connect-src 要不要放行 Supabase(瀏覽器直傳 Storage)。
// 來源優先序:環境變數 SUPABASE_URL(CI 覆寫)> wrangler.jsonc 的 vars.SUPABASE_URL(擁有者填寫,與 Worker 讀的是同一個值)。
// - 沒填 → origin null(只是還沒設定;CSP 維持只有 'self',直傳會被擋下 = fail closed)。
// - 填了但不合格 → origin null,並回報 problem(建置時警告;訊息不回顯設定值),不退回別的來源:明確的設定就是明確的。
export interface SupabaseOriginResult {
  origin: string | null;
  source: "env" | "wrangler" | null;
  problem: string | null;
}

export function resolveSupabaseOrigin(options: { wranglerPath: string; env: Record<string, string | undefined> }): SupabaseOriginResult {
  const fromEnv = options.env.SUPABASE_URL?.trim() ?? "";
  if (fromEnv !== "") return resolveValue(fromEnv, "env");
  const fromWrangler = readWranglerValue(options.wranglerPath);
  return fromWrangler === "" ? { origin: null, source: null, problem: null } : resolveValue(fromWrangler, "wrangler");
}

function resolveValue(value: string, source: "env" | "wrangler"): SupabaseOriginResult {
  const origin = supabaseOriginFromUrl(value);
  if (origin) return { origin, source, problem: null };
  const where = source === "env" ? "環境變數" : "wrangler.jsonc 的 vars";
  return { origin: null, source, problem: `SUPABASE_URL(${where})不是合格的 https 網址(本機開發可用 http://localhost),Supabase Storage 直傳會被 CSP 擋下` };
}

function readWranglerValue(path: string): string {
  try {
    const config = parseJsonc(readFileSync(path, "utf8")) as { vars?: { SUPABASE_URL?: unknown } } | null;
    const value = config?.vars?.SUPABASE_URL;
    return typeof value === "string" ? value.trim() : "";
  } catch {
    return "";
  }
}
