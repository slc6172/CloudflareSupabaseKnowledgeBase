import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp } from "../../src/worker/app.ts";

let lines: string[];
beforeEach(() => {
  lines = [];
  vi.spyOn(console, "log").mockImplementation((l: unknown) => void lines.push(String(l)));
  vi.spyOn(console, "error").mockImplementation((l: unknown) => void lines.push(String(l)));
});
afterEach(() => vi.restoreAllMocks());

const boom = createApp(
  [
    {
      method: "GET",
      path: "/api/boom",
      handler: () => {
        throw new Error("connect ECONNREFUSED db.internal:5432 password=SECRET-DB-PASSWORD");
      },
    },
  ],
  { "GET /api/boom": "public" },
);

it("路由丟出例外 → 通用 500;主體不含錯誤原文,且仍帶安全標頭與 request id", async () => {
  const res = await boom(new Request("https://kb.example/api/boom"));

  expect(res.status).toBe(500);
  expect(await res.json()).toEqual({ code: "internal_error", message: expect.any(String) });
  expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
  expect(res.headers.get("x-request-id")).toBeTruthy();
});

it("日誌只記錯誤類別,不含錯誤訊息、堆疊或其中的機密", async () => {
  await boom(new Request("https://kb.example/api/boom"));

  const all = lines.join("\n");
  expect(all).not.toContain("SECRET-DB-PASSWORD");
  expect(all).not.toContain("ECONNREFUSED");
  const errorLine = lines.map((l) => JSON.parse(l)).find((e) => e.event === "unhandled_error");
  expect(errorLine).toMatchObject({ level: "error", event: "unhandled_error", errorName: "Error" });
  expect(Object.keys(errorLine).sort()).toEqual(["errorName", "event", "level", "requestId", "route"]);
});
