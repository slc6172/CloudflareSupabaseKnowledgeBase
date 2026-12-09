import { describe, expect, it } from "vitest";
import { securityHeaders } from "../../src/worker/http/security-headers.ts";
import { runSmoke } from "../../src/smoke/smoke.ts";

type Handler = (path: string) => Response | Promise<Response>;

// 一個「健康的網站」:首頁來自靜態資產(帶 _headers 的標頭),/api/* 來自 Worker。
function healthySite(overrides: Record<string, Handler> = {}): typeof fetch {
  const routes: Record<string, Handler> = {
    "/": () => new Response("<!doctype html><title>知識庫</title>", { headers: { "content-type": "text/html; charset=utf-8", ...securityHeaders() } }),
    "/api/health": () => Response.json({ status: "ok" }, { headers: securityHeaders() }),
    "/login": () => new Response("<!doctype html><title>知識庫</title>", { headers: { "content-type": "text/html; charset=utf-8", ...securityHeaders() } }),
    "/api/session": () => Response.json({ authenticated: false }, { headers: securityHeaders() }),
    "/api/auth/challenge": () => Response.json({ required: false }, { headers: securityHeaders() }),
    "/api/articles": () => Response.json({ items: [], page: 1, pageSize: 1, total: 0 }, { headers: securityHeaders() }),
    "/api/search": () => Response.json({ items: [], semantic: true }, { headers: securityHeaders() }),
    "/a/00000000-0000-4000-8000-000000000000": () => new Response("<!doctype html><title>知識庫</title>", { headers: { "content-type": "text/html; charset=utf-8", ...securityHeaders() } }),
    // 附件清單(匿名、不存在的文章 → 空清單;證明遷移 0010 與 RLS 在線上生效)與自託管的 pdf.js CMap(靜態資產)
    "/api/articles/00000000-0000-4000-8000-000000000000/attachments": () => Response.json({ folders: [], attachments: [] }, { headers: securityHeaders() }),
    "/pdfjs/cmaps/UniCNS-UTF16-H.bcmap": () => new Response(new Uint8Array([1, 2, 3, 4]), { headers: { "content-type": "application/octet-stream", ...securityHeaders() } }),
    // 分類與標籤的唯讀路徑(匿名可讀;/api/tags/usage 走遷移 0007 的 tag_usage RPC)
    "/api/categories": () => Response.json({ categories: [] }, { headers: securityHeaders() }),
    "/api/tags": () => Response.json({ tags: [] }, { headers: securityHeaders() }),
    "/api/tags/usage": () => Response.json({ tags: [] }, { headers: securityHeaders() }),
    "/api/__smoke_unknown__": () => Response.json({ code: "not_found", message: "找不到資源" }, { status: 404, headers: securityHeaders() }),
    ...overrides,
  };
  return (async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    const handler = routes[path];
    return handler ? handler(path) : new Response("missing", { status: 500 });
  }) as typeof fetch;
}

const BASE = "https://kb.example.workers.dev";

describe("runSmoke", () => {
  it("健康的網站 → ok,沒有任何失敗項", async () => {
    const result = await runSmoke({ baseUrl: BASE, fetch: healthySite() });

    expect(result).toEqual({ ok: true, failures: [] });
  });

  describe("分類與標籤的唯讀路徑", () => {
    const failuresOf = async (overrides: Record<string, Handler>) => (await runSmoke({ baseUrl: BASE, fetch: healthySite(overrides) })).failures.join("\n");
    const bad502 = () => Response.json({ code: "data_unavailable", message: "x" }, { status: 502, headers: securityHeaders() });

    it("三個端點都回 502(資料表不存在 / 遷移沒套用)→ 各自失敗,並提示看遷移", async () => {
      const failures = await failuresOf({ "/api/categories": bad502, "/api/tags": bad502, "/api/tags/usage": bad502 });
      expect(failures).toMatch(/分類.*狀態碼 502/);
      expect(failures).toMatch(/標籤.*狀態碼 502/);
      expect(failures).toMatch(/標籤用量.*狀態碼 502/);
      expect(failures).toMatch(/0007/); // tag_usage RPC
    });

    it("形狀不對(舊 Worker 或 RPC 回錯格式)→ 失敗", async () => {
      expect(await failuresOf({ "/api/categories": () => Response.json({ items: [] }, { headers: securityHeaders() }) })).toMatch(/分類.*categories/);
      expect(await failuresOf({ "/api/tags": () => Response.json({ tags: {} }, { headers: securityHeaders() }) })).toMatch(/標籤.*tags/);
      expect(await failuresOf({ "/api/tags/usage": () => Response.json({ tags: "x" }, { headers: securityHeaders() }) })).toMatch(/標籤用量.*tags/);
    });

    it("安全標頭缺失 → 失敗(Worker 回應也要帶標頭)", async () => {
      const { "X-Content-Type-Options": _dropped, ...rest } = securityHeaders();
      expect(await failuresOf({ "/api/tags/usage": () => Response.json({ tags: [] }, { headers: rest }) })).toMatch(/標籤用量.*X-Content-Type-Options/);
    });
  });

  describe("附件清單與自託管資產", () => {
    const ATT_PATH = "/api/articles/00000000-0000-4000-8000-000000000000/attachments";
    const CMAP_PATH = "/pdfjs/cmaps/UniCNS-UTF16-H.bcmap";
    const failuresOf = async (overrides: Record<string, Handler>) => (await runSmoke({ baseUrl: BASE, fetch: healthySite(overrides) })).failures.join("\n");

    it("附件清單回 502(資料夾資料表不存在:遷移 0010 沒套用)→ 失敗,並提示看遷移", async () => {
      const failures = await failuresOf({ [ATT_PATH]: () => Response.json({ code: "data_unavailable", message: "x" }, { status: 502, headers: securityHeaders() }) });
      expect(failures).toMatch(/附件清單.*狀態碼 502/);
      expect(failures).toMatch(/0010/);
    });

    it("附件清單是舊形狀(沒有 folders)或不是陣列 → 失敗", async () => {
      expect(await failuresOf({ [ATT_PATH]: () => Response.json({ attachments: [] }, { headers: securityHeaders() }) })).toMatch(/附件清單.*folders/);
      expect(await failuresOf({ [ATT_PATH]: () => Response.json({ folders: {}, attachments: [] }, { headers: securityHeaders() }) })).toMatch(/附件清單/);
    });

    it("附件清單的安全標頭缺失 → 失敗(Worker 回應也要帶標頭)", async () => {
      const { "X-Content-Type-Options": _dropped, ...rest } = securityHeaders();
      expect(await failuresOf({ [ATT_PATH]: () => Response.json({ folders: [], attachments: [] }, { headers: rest }) })).toMatch(/附件清單.*X-Content-Type-Options/);
    });

    it("CMap 靜態資產:404、被 SPA 回退吃成 HTML、空內容 → 都失敗;安全標頭缺失也失敗(_headers 要涵蓋 /pdfjs/)", async () => {
      expect(await failuresOf({ [CMAP_PATH]: () => new Response("nope", { status: 404, headers: securityHeaders() }) })).toMatch(/pdf\.js.*狀態碼 404/);
      expect(await failuresOf({ [CMAP_PATH]: () => new Response("<!doctype html>", { headers: { "content-type": "text/html", ...securityHeaders() } }) })).toMatch(/pdf\.js.*HTML/);
      expect(await failuresOf({ [CMAP_PATH]: () => new Response(new Uint8Array(), { headers: { "content-type": "application/octet-stream", ...securityHeaders() } }) })).toMatch(/pdf\.js.*空/);
      const { "Strict-Transport-Security": _dropped, ...rest } = securityHeaders();
      expect(await failuresOf({ [CMAP_PATH]: () => new Response(new Uint8Array([1]), { headers: { "content-type": "application/octet-stream", ...rest } }) })).toMatch(/pdf\.js.*Strict-Transport-Security/);
    });
  });

  it("/api/health 不是 200 或內容不對 → 失敗", async () => {
    const result = await runSmoke({
      baseUrl: BASE,
      fetch: healthySite({ "/api/health": () => Response.json({ status: "degraded" }, { headers: securityHeaders() }) }),
    });

    expect(result.ok).toBe(false);
    expect(result.failures.join("\n")).toMatch(/\/api\/health/);
  });

  it("首頁(靜態資產)缺任何一個安全標頭 → 失敗,並指出是哪個標頭(_headers 沒生效的情境)", async () => {
    const { "X-Content-Type-Options": _dropped, ...rest } = securityHeaders();
    const result = await runSmoke({
      baseUrl: BASE,
      fetch: healthySite({ "/": () => new Response("<html></html>", { headers: { "content-type": "text/html", ...rest } }) }),
    });

    expect(result.ok).toBe(false);
    expect(result.failures.join("\n")).toMatch(/首頁.*X-Content-Type-Options/);
  });

  it("標頭值被改動(例如 CSP 變寬鬆)也算失敗,不只檢查存在", async () => {
    const result = await runSmoke({
      baseUrl: BASE,
      fetch: healthySite({
        "/api/health": () =>
          Response.json({ status: "ok" }, { headers: { ...securityHeaders(), "Content-Security-Policy": "default-src *" } }),
      }),
    });

    expect(result.ok).toBe(false);
    expect(result.failures.join("\n")).toMatch(/Content-Security-Policy/);
  });

  it("未知的 /api 路徑若回 HTML(被 SPA 回退吃掉,run_worker_first 設定錯誤)→ 失敗", async () => {
    const result = await runSmoke({
      baseUrl: BASE,
      fetch: healthySite({
        "/login": () => new Response("<!doctype html><title>知識庫</title>", { headers: { "content-type": "text/html; charset=utf-8", ...securityHeaders() } }),
    "/api/session": () => Response.json({ authenticated: false }, { headers: securityHeaders() }),
    "/api/auth/challenge": () => Response.json({ required: false }, { headers: securityHeaders() }),
    "/api/articles": () => Response.json({ items: [], page: 1, pageSize: 1, total: 0 }, { headers: securityHeaders() }),
    "/a/00000000-0000-4000-8000-000000000000": () => new Response("<!doctype html><title>知識庫</title>", { headers: { "content-type": "text/html; charset=utf-8", ...securityHeaders() } }),
    "/api/__smoke_unknown__": () => new Response("<html>spa</html>", { headers: { "content-type": "text/html", ...securityHeaders() } }),
      }),
    });

    expect(result.ok).toBe(false);
    expect(result.failures.join("\n")).toMatch(/__smoke_unknown__/);
  });

  it("連線例外不會讓腳本崩潰,而是回報失敗", async () => {
    const result = await runSmoke({
      baseUrl: BASE,
      fetch: (async () => {
        throw new TypeError("fetch failed");
      }) as typeof fetch,
    });

    expect(result.ok).toBe(false);
    expect(result.failures.length).toBeGreaterThan(0);
  });

  it("/api/session 不是 200(例如 wrangler.jsonc 的公開 vars 沒填 → 503 server_misconfigured)→ 失敗,並提示去檢查設定", async () => {
    const result = await runSmoke({
      baseUrl: BASE,
      fetch: healthySite({
        "/api/session": () => Response.json({ code: "server_misconfigured", message: "x" }, { status: 503, headers: securityHeaders() }),
      }),
    });

    expect(result.ok).toBe(false);
    expect(result.failures.join("\n")).toMatch(/工作階段.*\/api\/session/);
    expect(result.failures.join("\n")).toMatch(/503/);
  });

  it("/api/session 回 200 但不是未登入的預期主體 → 失敗(煙霧測試沒有 cookie,不應該看到已登入)", async () => {
    const result = await runSmoke({
      baseUrl: BASE,
      fetch: healthySite({ "/api/session": () => Response.json({ authenticated: true }, { headers: securityHeaders() }) }),
    });

    expect(result.ok).toBe(false);
  });

  it("/login(單頁應用回退)回的不是 HTML、或缺安全標頭 → 失敗", async () => {
    const notHtml = await runSmoke({
      baseUrl: BASE,
      fetch: healthySite({ "/login": () => new Response("not found", { status: 404, headers: securityHeaders() }) }),
    });
    expect(notHtml.ok).toBe(false);
    expect(notHtml.failures.join("\n")).toMatch(/登入頁.*\/login/);

    const { "Content-Security-Policy": _csp, ...rest } = securityHeaders();
    const noCsp = await runSmoke({
      baseUrl: BASE,
      fetch: healthySite({ "/login": () => new Response("<html></html>", { headers: { "content-type": "text/html", ...rest } }) }),
    });
    expect(noCsp.failures.join("\n")).toMatch(/登入頁.*Content-Security-Policy/);
  });

  it("/login 回 404 但內容型別是 HTML(例如自訂 404 頁)→ 仍然失敗:狀態碼必須獨立被檢查", async () => {
    const result = await runSmoke({
      baseUrl: BASE,
      fetch: healthySite({
        "/login": () => new Response("<html>nope</html>", { status: 404, headers: { "content-type": "text/html", ...securityHeaders() } }),
      }),
    });

    expect(result.ok).toBe(false);
    expect(result.failures.join("\n")).toMatch(/登入頁.*404/);
  });

  it("/api/auth/challenge 回 required: true(新來的連線不該被要求驗證:代表 Limiter Durable Object 讀不到 / 沒綁定)→ 失敗,並提示檢查 Limiter", async () => {
    const result = await runSmoke({
      baseUrl: BASE,
      fetch: healthySite({ "/api/auth/challenge": () => Response.json({ required: true, siteKey: "k" }, { headers: securityHeaders() }) }),
    });

    expect(result.ok).toBe(false);
    expect(result.failures.join("\n")).toMatch(/登入防護.*\/api\/auth\/challenge/);
    expect(result.failures.join("\n")).toMatch(/Limiter|Durable Object/);
  });

  it("/api/auth/challenge 回 503(vars / secrets 沒設)或不是 200 → 失敗", async () => {
    const result = await runSmoke({
      baseUrl: BASE,
      fetch: healthySite({
        "/api/auth/challenge": () => Response.json({ code: "server_misconfigured", message: "x" }, { status: 503, headers: securityHeaders() }),
      }),
    });

    expect(result.ok).toBe(false);
    expect(result.failures.join("\n")).toMatch(/登入防護.*503/);
  });

  it("/api/articles?pageSize=1 不是 200(Supabase 不可用 / 遷移沒套用 / 金鑰錯誤 → 502 或 503)→ 失敗,並指出是資料讀取", async () => {
    for (const status of [502, 503]) {
      const result = await runSmoke({
        baseUrl: BASE,
        fetch: healthySite({ "/api/articles": () => Response.json({ code: "data_unavailable", message: "x" }, { status, headers: securityHeaders() }) }),
      });

      expect(result.ok).toBe(false);
      expect(result.failures.join("\n")).toMatch(new RegExp(`文章列表.*\\/api\\/articles.*${status}`));
    }
  });

  it("/api/articles 回 200 但形狀不對(沒有 items 陣列或 total 數字)→ 失敗", async () => {
    for (const body of [{}, { items: "x", total: 0 }, { items: [], total: "0" }]) {
      const result = await runSmoke({
        baseUrl: BASE,
        fetch: healthySite({ "/api/articles": () => Response.json(body, { headers: securityHeaders() }) }),
      });
      expect(result.ok).toBe(false);
    }
  });

  it("文章網址(單頁應用回退)不是 200 HTML → 失敗:/a/<id> 的分享連結會打不開", async () => {
    const result = await runSmoke({
      baseUrl: BASE,
      fetch: healthySite({ "/a/00000000-0000-4000-8000-000000000000": () => new Response("nope", { status: 404, headers: securityHeaders() }) }),
    });

    expect(result.ok).toBe(false);
    expect(result.failures.join("\n")).toMatch(/文章頁.*\/a\//);
  });
  describe("搜尋:真的走到 Workers AI", () => {
    it("請求 /api/search?q=smoke;回 200 且 semantic: true → 通過", async () => {
      const seen: string[] = [];
      const base = healthySite();
      const result = await runSmoke({ baseUrl: BASE, fetch: (async (input: RequestInfo | URL, init?: RequestInit) => (seen.push(String(input)), base(input, init))) as typeof fetch });
      expect(result.ok).toBe(true);
      expect(seen).toContain(`${BASE}/api/search?q=smoke`);
    });

    it.each(["rate", "quota", "challenge"])("semantic: false(降級 %s)→ 失敗,並指出是語意搜尋 / AI binding 與降級原因", async (degraded) => {
      const result = await runSmoke({
        baseUrl: BASE,
        fetch: healthySite({ "/api/search": () => Response.json({ items: [], semantic: false, degraded }, { headers: securityHeaders() }) }),
      });
      expect(result.ok).toBe(false);
      const text = result.failures.join("\n");
      expect(text).toMatch(/搜尋.*\/api\/search/);
      expect(text).toContain("semantic");
      expect(text).toContain(degraded);
    });

    it.each([502, 503, 400])("狀態碼 %i → 失敗", async (status) => {
      const result = await runSmoke({
        baseUrl: BASE,
        fetch: healthySite({ "/api/search": () => Response.json({ code: "x", message: "x" }, { status, headers: securityHeaders() }) }),
      });
      expect(result.ok).toBe(false);
      expect(result.failures.join("\n")).toMatch(new RegExp(`搜尋.*${status}`));
    });

    it.each([{}, { items: "x", semantic: true }, { semantic: true }])("200 但形狀不對(%j)→ 失敗", async (body) => {
      const result = await runSmoke({ baseUrl: BASE, fetch: healthySite({ "/api/search": () => Response.json(body, { headers: securityHeaders() }) }) });
      expect(result.ok).toBe(false);
    });

    it("搜尋回應缺任何安全標頭 → 失敗", async () => {
      const { "X-Content-Type-Options": _d, ...rest } = securityHeaders();
      const result = await runSmoke({ baseUrl: BASE, fetch: healthySite({ "/api/search": () => Response.json({ items: [], semantic: true }, { headers: rest }) }) });
      expect(result.ok).toBe(false);
      expect(result.failures.join("\n")).toMatch(/搜尋.*X-Content-Type-Options/);
    });
  });
});

// 設定了 SUPABASE_URL 時,線上(靜態資產的 _headers 與 Worker 回應)的 CSP 會帶 Supabase origin。
// 煙霧測試必須用「同一個 origin」計算預期值,否則每次部署都會誤報 CSP 不符。
describe("runSmoke:帶 Supabase origin 的 CSP", () => {
  const ORIGIN = "https://abcdefgh.supabase.co";
  const withOrigin = securityHeaders({ supabaseOrigin: ORIGIN });
  const siteWith = (headers: Record<string, string>) => {
    const html = () => new Response("<!doctype html><title>知識庫</title>", { headers: { "content-type": "text/html; charset=utf-8", ...headers } });
    const json = (body: unknown, status = 200) => () => Response.json(body, { status, headers });
    return healthySite({
      "/": html, "/login": html, "/a/00000000-0000-4000-8000-000000000000": html,
      "/api/health": json({ status: "ok" }), "/api/session": json({ authenticated: false }), "/api/auth/challenge": json({ required: false }),
      "/api/articles": json({ items: [], page: 1, pageSize: 1, total: 0 }), "/api/search": json({ items: [], semantic: true }),
      "/api/__smoke_unknown__": json({ code: "not_found", message: "找不到資源" }, 404),
      "/api/articles/00000000-0000-4000-8000-000000000000/attachments": json({ folders: [], attachments: [] }),
      "/api/categories": json({ categories: [] }), "/api/tags": json({ tags: [] }), "/api/tags/usage": json({ tags: [] }),
      "/pdfjs/cmaps/UniCNS-UTF16-H.bcmap": () => new Response(new Uint8Array([1, 2, 3, 4]), { headers: { "content-type": "application/octet-stream", ...headers } }),
    });
  };

  it("線上的 CSP 帶 origin,而且測試也被告知同一個 origin → 通過", async () => {
    expect(await runSmoke({ baseUrl: BASE, fetch: siteWith(withOrigin), supabaseOrigin: ORIGIN })).toEqual({ ok: true, failures: [] });
  });

  it("沒有設定 origin(預設)時,線上的 CSP 也沒有 origin → 通過(既有行為不變)", async () => {
    expect(await runSmoke({ baseUrl: BASE, fetch: siteWith(securityHeaders()) })).toEqual({ ok: true, failures: [] });
  });

  it("預期有 origin,線上卻沒有(建置時沒帶到 SUPABASE_URL → 直傳會被 CSP 擋下)→ 失敗,指出 Content-Security-Policy", async () => {
    const result = await runSmoke({ baseUrl: BASE, fetch: siteWith(securityHeaders()), supabaseOrigin: ORIGIN });
    expect(result.ok).toBe(false);
    expect(result.failures.join("\\n")).toMatch(/Content-Security-Policy/);
  });

  it("預期沒有 origin,線上卻帶了別的來源 → 失敗(connect-src 不能默默放寬)", async () => {
    const result = await runSmoke({ baseUrl: BASE, fetch: siteWith(withOrigin) });
    expect(result.ok).toBe(false);
    expect(result.failures.join("\\n")).toMatch(/Content-Security-Policy/);
  });

  it("origin 不合格(萬用字元)→ 當成沒設定,預期的 CSP 沒有額外來源", async () => {
    expect(await runSmoke({ baseUrl: BASE, fetch: siteWith(securityHeaders()), supabaseOrigin: "https://*.supabase.co" })).toEqual({ ok: true, failures: [] });
  });
});
