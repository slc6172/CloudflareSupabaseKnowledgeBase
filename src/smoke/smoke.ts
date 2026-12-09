import { securityHeaders } from "../worker/http/security-headers.ts";

export interface SmokeResult {
  ok: boolean;
  failures: string[];
}

// 部署後煙霧測試:對「真的部署出去的網址」確認三件事,任何一項失敗,部署就算失敗。
//  1. 首頁(來自靜態資產)可開,且安全標頭齊全且值正確(證明 _headers 在線上生效)。
//  2. /api/health(來自 Worker)回 { status: "ok" },且安全標頭齊全且值正確。
//  3. /api/session(來自 Worker)回 { authenticated: false }:證明公開 vars 已填且 auth 服務可用
//     (設定漏填時回 503 server_misconfigured,部署會因此失敗,而不是上線後才發現)。
//  4. /login(單頁應用回退)回 HTML 且安全標頭正確。
//  4b. /api/auth/challenge 回 { required: false }:證明 Limiter Durable Object 可用
//      (新來的連線不該被要求驗證;讀不到 Limiter 時端點會 fail closed 回 required: true,所以這項會抓到它)。
//  4c. /api/articles?pageSize=1 回 { items: [...], total: 數字 }:真的走到 Supabase Data API 與 list_articles RPC,
//      所以資料庫不可用、遷移沒套用、金鑰錯誤都會讓部署失敗(而不是上線後才發現列表是空白)。
//  4c2. /api/search?q=smoke 回 { items: [...], semantic: true }:真的呼叫正式環境的 Workers AI binding 並走到 hybrid_search_articles,
//      所以 AI binding 沒綁、額度用完、遷移 0006 沒套用都會讓部署失敗(semantic: false 的 degraded 值會寫進失敗訊息)。
//  4d. /a/<id>(單頁應用回退)回 HTML:文章的分享連結可以直接開啟。
//  4e. /api/articles/<不存在的 id>/attachments 回 { folders: [], attachments: [] }:匿名、不存在的文章本來就是空清單;
//      但它真的會讀 attachment_folders 資料表與 RLS,所以遷移 0010 沒套用會回 502 而讓部署失敗。
//  4f. /pdfjs/cmaps/UniCNS-UTF16-H.bcmap 回非空的非 HTML 內容:自託管的 pdf.js 資產真的隨靜態資產部署了,
//      沒有被 SPA 回退吃成 HTML,而且 _headers 的安全標頭也涵蓋這個路徑。
//  4g. /api/categories、/api/tags、/api/tags/usage 回 { categories | tags: [...] }:匿名唯讀路徑真的走到 Supabase 與
//      tag_usage RPC,所以遷移 0002 / 0007 沒套用會讓部署失敗。
//  5. 未知的 /api 路徑回 JSON 404,不是被 SPA 回退吃成 HTML(證明 run_worker_first 設定正確)。
// fetch 以參數注入,所以判定邏輯可以不連網單元測試。
//
// 設定了 SUPABASE_URL 時,頁面 CSP 的 connect-src 會多一個 Supabase origin(建置時寫進 _headers、Worker 回應也一樣)。
// supabaseOrigin 是「預期的」origin(由呼叫端用與建置、Worker 相同的來源解析);沒給或不合格 = 預期沒有額外來源。
export async function runSmoke(options: { baseUrl: string; fetch: typeof fetch; supabaseOrigin?: string | null }): Promise<SmokeResult> {
  const failures: string[] = [];
  const url = (path: string) => new URL(path, options.baseUrl).toString();

  const headerProblems = (response: Response): string[] =>
    Object.entries(securityHeaders({ supabaseOrigin: options.supabaseOrigin ?? null }))
      .filter(([name, value]) => response.headers.get(name) !== value)
      .map(([name]) => name);

  const check = async (label: string, path: string, verify: (response: Response) => Promise<string[]>) => {
    try {
      const response = await options.fetch(url(path), { redirect: "manual" });
      const problems = [...(await verify(response))];
      const bad = headerProblems(response);
      if (bad.length > 0) problems.push(`缺少或不符的安全標頭:${bad.join(", ")}`);
      for (const problem of problems) failures.push(`${label}(${path}):${problem}`);
    } catch (error) {
      failures.push(`${label}(${path}):請求失敗 ${error instanceof Error ? error.name : "NonError"}`);
    }
  };

  await check("首頁", "/", async (response) => {
    const problems: string[] = [];
    if (response.status !== 200) problems.push(`狀態碼 ${response.status},預期 200`);
    if (!(response.headers.get("content-type") ?? "").includes("text/html")) problems.push("內容型別不是 text/html");
    return problems;
  });

  await check("健康檢查", "/api/health", async (response) => {
    const problems: string[] = [];
    if (response.status !== 200) problems.push(`狀態碼 ${response.status},預期 200`);
    const body: unknown = await response.json().catch(() => null);
    if (JSON.stringify(body) !== JSON.stringify({ status: "ok" })) problems.push("主體不是 { status: \"ok\" }");
    return problems;
  });

  await check("工作階段", "/api/session", async (response) => {
    const problems: string[] = [];
    if (response.status !== 200) problems.push(`狀態碼 ${response.status},預期 200(503 代表 wrangler.jsonc 的公開 vars 或 wrangler secrets 沒設 / 不合法,看 Workers Logs 的 config_invalid,它會列出缺哪一項)`);
    const body: unknown = await response.json().catch(() => null);
    if (JSON.stringify(body) !== JSON.stringify({ authenticated: false })) problems.push("主體不是 { authenticated: false }");
    return problems;
  });

  await check("登入頁", "/login", async (response) => {
    const problems: string[] = [];
    if (response.status !== 200) problems.push(`狀態碼 ${response.status},預期 200(單頁應用回退)`);
    if (!(response.headers.get("content-type") ?? "").includes("text/html")) problems.push("內容型別不是 text/html");
    return problems;
  });

  await check("登入防護", "/api/auth/challenge", async (response) => {
    const problems: string[] = [];
    if (response.status !== 200) {
      problems.push(`狀態碼 ${response.status},預期 200(503 代表 vars / secrets 沒設:TURNSTILE_SITE_KEY、TURNSTILE_SECRET_KEY、LIMITER_SALT、LIMITER 綁定)`);
    }
    const body: unknown = await response.json().catch(() => null);
    if (JSON.stringify(body) !== JSON.stringify({ required: false })) {
      problems.push("主體不是 { required: false }(required: true 代表 Limiter Durable Object 讀不到或沒綁定:檢查 wrangler.jsonc 的 durable_objects 與 migrations)");
    }
    return problems;
  });

  await check("文章列表", "/api/articles?pageSize=1", async (response) => {
    const problems: string[] = [];
    if (response.status !== 200) problems.push(`狀態碼 ${response.status},預期 200(502 / 503 代表 Supabase 不可用、遷移沒套用或金鑰錯誤,看 Workers Logs 的 data_upstream_error)`);
    const body = (await response.json().catch(() => null)) as { items?: unknown; total?: unknown } | null;
    if (!Array.isArray(body?.items) || typeof body?.total !== "number") problems.push("主體不是 { items: [...], total: 數字 }");
    return problems;
  });

  await check("搜尋", "/api/search?q=smoke", async (response) => {
    const problems: string[] = [];
    if (response.status !== 200) problems.push(`狀態碼 ${response.status},預期 200(502 / 503:Supabase 不可用或遷移 0006 沒套用;看 Workers Logs)`);
    const body = (await response.json().catch(() => null)) as { items?: unknown; semantic?: unknown; degraded?: unknown } | null;
    if (!Array.isArray(body?.items) || typeof body?.semantic !== "boolean") {
      problems.push("主體不是 { items: [...], semantic: 布林 }");
    } else if (body.semantic !== true) {
      problems.push(`semantic 不是 true(降級原因:${String(body.degraded)};rate / quota 通常是 Workers AI binding 沒綁定或失敗、額度用完;challenge 代表來源 IP 的每分鐘次數已超過軟門檻;看 Workers Logs 的 embedding_error / rate_limited / quota_exhausted)`);
    }
    return problems;
  });

  await check("文章頁", "/a/00000000-0000-4000-8000-000000000000", async (response) => {
    const problems: string[] = [];
    if (response.status !== 200) problems.push(`狀態碼 ${response.status},預期 200(單頁應用回退;分享連結 /a/<id> 會打不開)`);
    if (!(response.headers.get("content-type") ?? "").includes("text/html")) problems.push("內容型別不是 text/html");
    return problems;
  });

  await check("附件清單", "/api/articles/00000000-0000-4000-8000-000000000000/attachments", async (response) => {
    const problems: string[] = [];
    if (response.status !== 200) problems.push(`狀態碼 ${response.status},預期 200(502 / 503:Supabase 不可用或遷移 0010(附件資料夾)沒套用;看 Workers Logs 的 data_upstream_error)`);
    const body = (await response.json().catch(() => null)) as { folders?: unknown; attachments?: unknown } | null;
    if (!Array.isArray(body?.folders) || !Array.isArray(body?.attachments)) problems.push("主體不是 { folders: [...], attachments: [...] }(沒有 folders:Worker 還是舊版本?)");
    return problems;
  });

  await check("pdf.js 自託管資產", "/pdfjs/cmaps/UniCNS-UTF16-H.bcmap", async (response) => {
    const problems: string[] = [];
    if (response.status !== 200) problems.push(`狀態碼 ${response.status},預期 200(建置沒有輸出 /pdfjs/,或 run_worker_first 設定錯誤)`);
    if ((response.headers.get("content-type") ?? "").includes("text/html")) problems.push("回的是 HTML(被 SPA 回退吃掉:資產沒有部署)");
    else if ((await response.arrayBuffer().catch(() => new ArrayBuffer(0))).byteLength === 0) problems.push("內容是空的");
    return problems;
  });

  // 分類與標籤是匿名可讀的唯讀路徑;/api/tags/usage 走遷移 0007 的 tag_usage RPC。
  const taxonomyCheck = (label: string, path: string, key: "categories" | "tags", hint: string) =>
    check(label, path, async (response) => {
      const problems: string[] = [];
      if (response.status !== 200) problems.push(`狀態碼 ${response.status},預期 200(502 / 503:${hint};看 Workers Logs 的 data_upstream_error)`);
      const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      if (!Array.isArray(body?.[key])) problems.push(`主體不是 { ${key}: [...] }`);
      return problems;
    });
  await taxonomyCheck("分類", "/api/categories", "categories", "Supabase 不可用或遷移 0002 沒套用");
  await taxonomyCheck("標籤", "/api/tags", "tags", "Supabase 不可用或遷移 0002 沒套用");
  await taxonomyCheck("標籤用量", "/api/tags/usage", "tags", "Supabase 不可用或遷移 0007(tag_usage)沒套用");

  await check("未知 API 路徑", "/api/__smoke_unknown__", async (response) => {
    const problems: string[] = [];
    if (response.status !== 404) problems.push(`狀態碼 ${response.status},預期 404`);
    if (!(response.headers.get("content-type") ?? "").includes("application/json")) {
      problems.push("內容型別不是 JSON(可能被 SPA 回退吃掉,檢查 run_worker_first)");
    }
    return problems;
  });

  return { ok: failures.length === 0, failures };
}
