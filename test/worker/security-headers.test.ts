import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import "../../src/worker/index.ts";

const BASE = "https://kb.example";

const responses: Array<[string, () => Promise<Response>]> = [
  ["200 成功", () => exports.default.fetch(`${BASE}/api/health`)],
  ["404 未知路由", () => exports.default.fetch(`${BASE}/api/nope`)],
  ["405 方法不符", () => exports.default.fetch(`${BASE}/api/health`, { method: "POST" })],
];

describe.each(responses)("安全標頭:%s", (_name, send) => {
  it("帶齊 HSTS、nosniff、Referrer-Policy、COOP、CORP、Permissions-Policy", async () => {
    const h = (await send()).headers;

    expect(h.get("strict-transport-security")).toMatch(/max-age=\d{8,}; includeSubDomains/);
    expect(h.get("x-content-type-options")).toBe("nosniff");
    expect(h.get("referrer-policy")).toBe("no-referrer");
    expect(h.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(h.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(h.get("permissions-policy")).toContain("camera=()");
  });

  it("CSP 以 default-src 'none' 起手,且不含 unsafe-inline / unsafe-eval", async () => {
    const csp = (await send()).headers.get("content-security-policy") ?? "";
    const directives = csp.split(";").map((d) => d.trim());

    expect(directives[0]).toBe("default-src 'none'");
    expect(directives).toContain("frame-ancestors 'none'");
    expect(directives).toContain("object-src 'none'");
    expect(directives).toContain("base-uri 'none'");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("unsafe-eval");
  });

  it("API 回應預設 Cache-Control: no-store", async () => {
    expect((await send()).headers.get("cache-control")).toBe("no-store");
  });

  it("CSP 只為 Turnstile 放寬兩處:script-src 與 frame-src 的 https://challenges.cloudflare.com;其餘來源與指令都沒有放寬", async () => {
    const csp = (await send()).headers.get("content-security-policy") ?? "";
    const directives: Record<string, string[]> = Object.fromEntries(
      csp.split(";").map((d) => d.trim().split(" ")).map(([name, ...sources]) => [name as string, sources as string[]]),
    );

    expect(directives["script-src"]).toEqual(["'self'", "https://challenges.cloudflare.com"]);
    expect(directives["frame-src"]).toEqual(["https://challenges.cloudflare.com"]);
    // 其他指令維持嚴格
    expect(directives["default-src"]).toEqual(["'none'"]);
    expect(directives["connect-src"]).toEqual(["'self'"]);
    expect(directives["style-src"]).toEqual(["'self'"]);
    expect(directives["img-src"]).toEqual(["'self'", "data:"]);
    expect(directives["frame-ancestors"]).toEqual(["'none'"]);
    // 任何指令都不得出現萬用字元或其他外部主機
    const hosts = Object.values(directives).flat().filter((v) => /^https?:|\*/.test(v));
    expect(hosts.every((h) => h === "https://challenges.cloudflare.com")).toBe(true);
  });
});
