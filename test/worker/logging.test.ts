import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "../../src/worker/index.ts";

const BASE = "https://kb.example";
let lines: string[];

beforeEach(() => {
  lines = [];
  vi.spyOn(console, "log").mockImplementation((line: unknown) => {
    lines.push(String(line));
  });
});
afterEach(() => vi.restoreAllMocks());

const requestLogs = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>);

it("每個請求輸出恰好一行 JSON,欄位固定,且不含查詢字串、憑證、Cookie、IP", async () => {
  const res = await exports.default.fetch(`${BASE}/api/health?token=SECRET-QUERY`, {
    headers: {
      Authorization: "Bearer SECRET-BEARER",
      Cookie: "__Host-kb_at=SECRET-COOKIE",
      "CF-Connecting-IP": "203.0.113.77",
      "User-Agent": "SECRET-UA",
    },
  });

  expect(lines).toHaveLength(1);
  const entry = requestLogs()[0]!;
  expect(Object.keys(entry).sort()).toEqual(
    ["authenticated", "cache", "latencyMs", "method", "rateLimit", "requestId", "route", "status", "ts"],
  );
  expect(entry).toMatchObject({
    route: "GET /api/health",
    method: "GET",
    status: 200,
    authenticated: false,
    cache: "bypass",
    rateLimit: "none",
  });
  expect(typeof entry.latencyMs).toBe("number");
  expect(res.headers.get("x-request-id")).toBe(entry.requestId);

  for (const secret of ["SECRET-QUERY", "SECRET-BEARER", "SECRET-COOKIE", "203.0.113.77", "SECRET-UA"]) {
    expect(lines[0]).not.toContain(secret);
  }
});

it("未匹配的路由以固定標籤記錄,原始路徑(可能夾帶 token)不進日誌", async () => {
  await exports.default.fetch(`${BASE}/api/leak/SECRET-PATH-TOKEN`);

  expect(lines).toHaveLength(1);
  expect(requestLogs()[0]).toMatchObject({ route: "unmatched", status: 404 });
  expect(lines[0]).not.toContain("SECRET-PATH-TOKEN");
});
