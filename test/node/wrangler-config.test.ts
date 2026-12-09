import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseJsonc } from "./helpers/jsonc.ts";

const root = resolve(import.meta.dirname, "../..");
const config = parseJsonc(readFileSync(resolve(root, "wrangler.jsonc"), "utf8")) as {
  main: string;
  compatibility_date: string;
  workers_dev: boolean;
  preview_urls: boolean;
  placement?: { mode?: string };
  assets?: { directory?: string; not_found_handling?: string; run_worker_first?: unknown };
  observability?: { enabled?: boolean };
  vars?: Record<string, unknown>;
  durable_objects?: { bindings?: Array<{ name: string; class_name: string }> };
  ai?: { binding: string; remote?: boolean };
  ratelimits?: Array<{ name: string; namespace_id: string; simple: { limit: number; period: number } }>;
  migrations?: Array<{ tag: string; new_sqlite_classes?: string[]; new_classes?: string[] }>;
};

describe("wrangler.jsonc(單一事實來源)", () => {
  it("只用 workers.dev 並關閉 preview URLs", () => {
    expect(config.workers_dev).toBe(true);
    expect(config.preview_urls).toBe(false);
  });

  it("靜態資產:單頁應用回退,且只有 /api/* 先進 Worker(否則 API 404 會被 SPA 吃成 HTML)", () => {
    expect(config.assets?.not_found_handling).toBe("single-page-application");
    expect(config.assets?.run_worker_first).toEqual(["/api/*"]);
  });

  it("資產目錄就是 Vite 的輸出目錄", () => {
    expect(resolve(root, config.assets?.directory ?? "")).toBe(resolve(root, "dist"));
  });

  it("啟用 Smart Placement 與 Workers Logs", () => {
    expect(config.placement?.mode).toBe("smart");
    expect(config.observability?.enabled).toBe(true);
  });

  it("入口檔存在,compatibility_date 是合法日期且不在未來", () => {
    expect(existsSync(resolve(root, config.main))).toBe(true);
    expect(config.compatibility_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(new Date(config.compatibility_date).getTime()).toBeLessThanOrEqual(Date.now());
  });

  it("vars 不得放任何機密(機密一律 wrangler secret put);唯一名稱含 KEY 的是公開的 publishable key", () => {
    const publicNames = ["SUPABASE_PUBLISHABLE_KEY", "TURNSTILE_SITE_KEY"];
    const suspicious = Object.keys(config.vars ?? {}).filter(
      (k) => /key|secret|token|password|salt/i.test(k) && !publicNames.includes(k),
    );
    expect(suspicious).toEqual([]);
  });

  it("必要的公開 vars 都已宣告(值留空時 auth 端點 fail closed 回 503,由擁有者填入後部署);Turnstile secret 與 LIMITER_SALT 是機密,不在這裡", () => {
    expect(Object.keys(config.vars ?? {}).sort()).toEqual([
      "ANON_EMBED_DAILY_CAP",
      "ANON_IP_EMBED_PER_MINUTE",
      "DB_QUOTA_MB",
      "GEMINI_MODEL",
      "KEEPALIVE_INTERVAL_DAYS",
      "LOGIN_FAILURE_WINDOW_MINUTES",
      "LOGIN_TURNSTILE_AFTER_FAILURES",
      "OWNER_EMBED_DAILY_SOFT_LIMIT",
      "OWNER_USER_ID",
      "PUBLIC_CACHE_TTL_SECONDS",
      "QUERY_MAX_CHARS",
      "QUERY_VECTOR_CACHE_TTL_SECONDS",
      "RAG_EXCERPT_MAX_CHARS",
      "RAG_HISTORY_MAX_CHARS",
      "RAG_MATCH_COUNT",
      "SESSION_DEFAULT_DAYS",
      "SESSION_SHORT_MINUTES",
      "STORAGE_QUOTA_MB",
      "SUPABASE_PUBLISHABLE_KEY",
      "SUPABASE_URL",
      "TURNSTILE_AFTER_IP_EMBEDS_PER_MINUTE",
      "TURNSTILE_PASS_MINUTES",
      "TURNSTILE_SITE_KEY",
    ]);
  });

  it("搜尋與嵌入額度的 vars以 wrangler.jsonc 為準:預設值與程式碼內的預設相同(單一事實來源,不分叉)", () => {
    expect(config.vars).toMatchObject({
      QUERY_MAX_CHARS: "200",
      ANON_IP_EMBED_PER_MINUTE: "5",
      ANON_EMBED_DAILY_CAP: "800",
      TURNSTILE_AFTER_IP_EMBEDS_PER_MINUTE: "3",
      TURNSTILE_PASS_MINUTES: "10",
      QUERY_VECTOR_CACHE_TTL_SECONDS: "60",
      OWNER_EMBED_DAILY_SOFT_LIMIT: "2000",
    });
  });

  it("AI 問答的 vars以 wrangler.jsonc 為準;GEMINI_API_KEY 是機密,不在 vars", () => {
    expect(config.vars).toMatchObject({
      GEMINI_MODEL: "gemini-3.5-flash-lite",
      RAG_MATCH_COUNT: "8",
      RAG_EXCERPT_MAX_CHARS: "1500",
      RAG_HISTORY_MAX_CHARS: "20000",
    });
    expect(Object.keys(config.vars ?? {})).not.toContain("GEMINI_API_KEY");
  });

  it("Limiter Durable Object:binding 名稱 LIMITER;免費方案只能用 SQLite 後端(new_sqlite_classes,不得用 new_classes);類別由入口模組匯出", () => {
    expect(config.durable_objects?.bindings).toEqual([{ name: "LIMITER", class_name: "Limiter" }]);
    expect(config.migrations?.every((m) => m.new_classes === undefined)).toBe(true);
    expect(config.migrations?.flatMap((m) => m.new_sqlite_classes ?? [])).toContain("Limiter");
    expect(readFileSync(resolve(root, config.main), "utf8")).toMatch(/export \{ Limiter \}/);
  });

  it("SUPABASE_PUBLISHABLE_KEY 只能是空值或 sb_publishable_ 開頭:不得是 sb_secret_ 或 legacy JWT 型金鑰(那兩種不能公開)", () => {
    const value = String(config.vars?.SUPABASE_PUBLISHABLE_KEY ?? "");

    expect(value === "" || value.startsWith("sb_publishable_")).toBe(true);
  });

  it("粗略限流:Workers Rate Limiting binding(不是 Durable Object);period 只能是 10 或 60 秒(官方限制),每 IP 每分鐘上限在這裡設定", () => {
    const binding = config.ratelimits?.find((r) => r.name === "API_RATE_LIMITER");

    expect(binding).toBeDefined();
    expect([10, 60]).toContain(binding!.simple.period);
    expect(binding!.simple.limit).toBeGreaterThanOrEqual(30);
    expect(binding!.simple.limit).toBeLessThanOrEqual(600);
    expect(binding!.namespace_id).toMatch(/^\d+$/);
    expect(config.ratelimits).toHaveLength(1);
  });

  it("Workers AI:binding 名稱是 AI;不設 remote: false(官方說明本機開發也一定連帳號,設 false 會直接報錯)", () => {
    expect(config.ai?.binding).toBe("AI");
    expect(config.ai?.remote).not.toBe(false);
  });

  it("容量總量:預設是免費方案(資料庫 500 MB、Storage 1024 MB),與程式碼內的預設相同(單一事實來源,不分叉)", () => {
    expect(config.vars).toMatchObject({ DB_QUOTA_MB: "500", STORAGE_QUOTA_MB: "1024" });
  });

  it("保活:KEEPALIVE_INTERVAL_DAYS 預設 3;每日一次的 cron,數量不超過免費方案的 5 個,且格式是五欄的 cron 運算式", () => {
    expect(config.vars).toMatchObject({ KEEPALIVE_INTERVAL_DAYS: "3" });
    const crons = (config as { triggers?: { crons?: string[] } }).triggers?.crons;
    expect(crons).toBeDefined();
    expect(crons!.length).toBeGreaterThanOrEqual(1);
    expect(crons!.length).toBeLessThanOrEqual(5); // Workers Free:每帳號 5 個 Cron Trigger(2026-11-19 查證)
    for (const c of crons!) expect(c).toMatch(/^\S+ \S+ \S+ \S+ \S+$/);
    expect(crons).toContain("23 3 * * *"); // 每日 03:23 UTC(避開整點)
  });
});

