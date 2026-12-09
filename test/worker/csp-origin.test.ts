import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SUPABASE_URL } from "./helpers/auth.ts";
import { makeAuthHarness } from "./helpers/app.ts";

beforeEach(() => {
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

const connectSrc = (res: Response) => (res.headers.get("content-security-policy") ?? "").split(";").map((d) => d.trim()).find((d) => d.startsWith("connect-src"));

// Worker 回應的 CSP 與建置出的 _headers 同源:設定合法時 connect-src 帶專案的 Supabase origin。
describe("Worker 回應的 CSP 帶 Supabase origin", () => {
  it("設定合法:所有回應(成功 / 404 / 405)的 connect-src 都是 'self' 加專案 origin", async () => {
    const h = await makeAuthHarness();
    for (const res of [await h.call("GET", "/api/session"), await h.call("GET", "/api/nope"), await h.call("PUT", "/api/session")]) {
      expect(connectSrc(res)).toBe(`connect-src 'self' ${SUPABASE_URL}`);
    }
  });

  it("只有 connect-src 變:其餘指令與基準相同", async () => {
    const h = await makeAuthHarness();
    const csp = (await h.call("GET", "/api/session")).headers.get("content-security-policy")!;
    expect(csp.replace(` ${SUPABASE_URL}`, "")).toBe((await import("../../src/worker/http/security-headers.ts")).buildCsp());
  });
});
