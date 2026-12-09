import { describe, expect, it } from "vitest";
import { buildCsp, renderHeadersFile, securityHeaders, supabaseOriginFromUrl, withSecurityHeaders } from "../../src/worker/http/security-headers.ts";

// 瀏覽器要直接 PUT 到 Supabase Storage(簽名上傳 URL),所以 connect-src 必須放行「這個專案的 origin」——
// 只放行它,不用萬用字元(https://*.supabase.co 會讓頁面能連到任何 Supabase 專案)。
const ORIGIN = "https://abcdefgh.supabase.co";
const directives = (csp: string) => Object.fromEntries(csp.split(";").map((d) => d.trim().split(" ")).map(([name, ...sources]) => [name, sources]));

describe("supabaseOriginFromUrl", () => {
  it.each([
    [ORIGIN, ORIGIN], [`${ORIGIN}/`, ORIGIN], [`${ORIGIN}/rest/v1?x=1#y`, ORIGIN], ["HTTPS://ABCDEFGH.SUPABASE.CO", ORIGIN],
    ["https://db.example.com:8443/x", "https://db.example.com:8443"],
    ["http://localhost:54321", "http://localhost:54321"], ["http://127.0.0.1:54321/", "http://127.0.0.1:54321"], ["http://[::1]:54321", "http://[::1]:54321"],
  ])("接受 %s → %s", (input, origin) => expect(supabaseOriginFromUrl(input)).toBe(origin));

  it.each([
    ["空字串", ""], ["全是空白", "  "], ["不是字串", 5], ["undefined", undefined], ["null", null], ["亂碼", "not a url"], ["萬用字元主機", "https://*.supabase.co"],
    ["非 https(非本機)", "http://abcdefgh.supabase.co"], ["javascript:", "javascript:alert(1)"], ["data:", "data:text/html,x"], ["ftp:", "ftp://x.example.com"], ["內嵌帳密", "https://user:pw@abcdefgh.supabase.co"],
    ["協定相對", "//abcdefgh.supabase.co"], ["沒有主機", "https:///x"], ["看起來像本機的外部主機", "http://localhost.evil.example"],
  ])("拒絕(%s)→ null(fail closed:不放行任何額外來源)", (_label, input) => expect(supabaseOriginFromUrl(input as string)).toBeNull());
});

describe("buildCsp", () => {
  it("沒有 origin:與原本的基準 CSP 完全相同(connect-src 只有 'self')", () => {
    expect(directives(buildCsp())["connect-src"]).toEqual(["'self'"]);
    expect(buildCsp()).toBe(buildCsp({}));
    expect(buildCsp()).toBe(buildCsp({ supabaseOrigin: null }));
  });

  it("有 origin:只有 connect-src 多一個來源,其他每一個指令都和基準完全相同", () => {
    const base = directives(buildCsp());
    const withOrigin = directives(buildCsp({ supabaseOrigin: ORIGIN }));
    expect(withOrigin["connect-src"]).toEqual(["'self'", ORIGIN]);
    for (const name of Object.keys(base)) if (name !== "connect-src") expect(withOrigin[name], name).toEqual(base[name]);
    expect(Object.keys(withOrigin)).toEqual(Object.keys(base));
  });

  it("img-src / frame-src / script-src 都不因 Supabase 放寬(附件一律由我們的網域串流,瀏覽器不直連 Storage 讀取)", () => {
    const d = directives(buildCsp({ supabaseOrigin: ORIGIN }));
    for (const name of ["img-src", "frame-src", "script-src", "default-src", "form-action"]) expect(d[name]!.join(" ")).not.toContain("supabase");
  });

  it("不合格的 origin(萬用字元、非 https、帳密、有路徑)一律被忽略,不會進 CSP", () => {
    for (const bad of ["https://*.supabase.co", "http://abcdefgh.supabase.co", "https://u:p@x.supabase.co", "javascript:x", "", " "]) {
      expect(buildCsp({ supabaseOrigin: bad }), bad).toBe(buildCsp());
    }
  });

  it("傳進來的是完整網址也沒關係:只取 origin(路徑與查詢不會進 CSP)", () => {
    expect(directives(buildCsp({ supabaseOrigin: `${ORIGIN}/storage/v1/object?x=1` }))["connect-src"]).toEqual(["'self'", ORIGIN]);
  });

  it("絕不出現 unsafe-inline / unsafe-eval / 萬用字元", () => {
    const csp = buildCsp({ supabaseOrigin: ORIGIN });
    expect(csp).not.toMatch(/unsafe-inline|unsafe-eval|\*/);
  });
});

describe("PDF 預覽(自託管 pdf.js)的 CSP", () => {
  it("worker-src 只有 'self':worker 檔與頁面同源載入(pdf.js 只有在 worker 網址跨來源時才需要 blob: 包裝,我們不需要)", () => {
    expect(directives(buildCsp())["worker-src"]).toEqual(["'self'"]);
    expect(directives(buildCsp({ supabaseOrigin: ORIGIN }))["worker-src"]).toEqual(["'self'"]);
    expect(buildCsp()).not.toContain("blob:");
  });

  it("縮圖與 PDF 都由我們的網域串流:img-src / connect-src / script-src 沒有因預覽而放寬(沒有 blob:、wasm-unsafe-eval)", () => {
    const d = directives(buildCsp());
    expect(d["img-src"]).toEqual(["'self'", "data:"]);
    expect(d["connect-src"]).toEqual(["'self'"]);
    expect(d["script-src"]).toEqual(["'self'", "https://challenges.cloudflare.com"]);
    expect(buildCsp()).not.toMatch(/wasm-unsafe-eval|blob:/);
  });

  it("Trusted Types:維持 require-trusted-types-for 'script';若將來加了 trusted-types 允許清單,必須同時列入 dompurify、kb-turnstile、kb-pdfjs", () => {
    const d = directives(buildCsp());
    expect(d["require-trusted-types-for"]).toEqual(["'script'"]);
    const allowed = d["trusted-types"];
    if (allowed) expect(allowed).toEqual(expect.arrayContaining(["dompurify", "kb-turnstile", "kb-pdfjs"]));
  });
});

describe("securityHeaders / renderHeadersFile 與 withSecurityHeaders 共用同一份 CSP", () => {
  it("securityHeaders 的 CSP 帶 origin;其他標頭不受影響", () => {
    const h = securityHeaders({ supabaseOrigin: ORIGIN });
    expect(h["Content-Security-Policy"]).toBe(buildCsp({ supabaseOrigin: ORIGIN }));
    expect(h["Strict-Transport-Security"]).toBe(securityHeaders()["Strict-Transport-Security"]);
  });

  it("_headers 檔案內容的 CSP 與 Worker 回應完全相同(兩邊不會各寫一份而漂移)", () => {
    const file = renderHeadersFile({ supabaseOrigin: ORIGIN });
    expect(file).toContain(`  Content-Security-Policy: ${buildCsp({ supabaseOrigin: ORIGIN })}\n`);
    expect(renderHeadersFile()).toContain(`  Content-Security-Policy: ${buildCsp()}\n`);
  });

  it("withSecurityHeaders 帶 origin", () => {
    const res = withSecurityHeaders(new Response("x"), { supabaseOrigin: ORIGIN });
    expect(directives(res.headers.get("content-security-policy")!)["connect-src"]).toEqual(["'self'", ORIGIN]);
  });

  it("路由已經自訂了 CSP(例如附件下載的 default-src 'none'; sandbox)→ 不覆蓋;其餘安全標頭照常補上", () => {
    const own = "default-src 'none'; sandbox";
    const res = withSecurityHeaders(new Response("x", { headers: { "content-security-policy": own } }), { supabaseOrigin: ORIGIN });
    expect(res.headers.get("content-security-policy")).toBe(own);
    expect(res.headers.get("strict-transport-security")).toMatch(/max-age/);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("沒有自訂 CSP → 補上頁面 CSP", () => {
    expect(withSecurityHeaders(new Response("x")).headers.get("content-security-policy")).toBe(buildCsp());
  });
});
