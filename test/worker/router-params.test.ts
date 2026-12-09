import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/worker/app.ts";
import { json } from "../../src/worker/http/response.ts";
import type { Route } from "../../src/worker/http/router.ts";

let logs: string[];
beforeEach(() => {
  logs = [];
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((l: unknown) => void logs.push(String(l)));
});
afterEach(() => vi.restoreAllMocks());

function setup() {
  const seen: Array<Record<string, string>> = [];
  const routes: Route[] = [
    { method: "GET", path: "/api/things/:id", handler: (_r, ctx) => (seen.push(ctx.params), json({ id: ctx.params.id })) },
    { method: "DELETE", path: "/api/things/:id", handler: () => json({ deleted: true }) },
    { method: "GET", path: "/api/things/special", handler: () => json({ special: true }) },
    { method: "GET", path: "/api/pairs/:a/items/:b", handler: (_r, ctx) => json(ctx.params) },
  ];
  const access = Object.fromEntries(routes.map((r) => [`${r.method} ${r.path}`, "public" as const]));
  const app = createApp(routes, access);
  return { app, seen };
}
const get = (app: ReturnType<typeof setup>["app"], path: string, method = "GET") =>
  app(new Request(`https://kb.example${path}`, { method, headers: method === "GET" ? {} : { "X-KB-CSRF": "1", Origin: "https://kb.example" } }));

describe("路徑參數", () => {
  it("/api/things/:id 比對單一段落,參數交給 handler(ctx.params)", async () => {
    const { app } = setup();

    const res = await get(app, "/api/things/abc-123");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: "abc-123" });
  });

  it("可以有多個參數", async () => {
    const { app } = setup();

    expect(await (await get(app, "/api/pairs/x1/items/y2")).json()).toEqual({ a: "x1", b: "y2" });
  });

  it("參數會做 URL 解碼;壞掉的編碼 → 視為不存在(404),不丟例外", async () => {
    const { app } = setup();

    expect(await (await get(app, "/api/things/a%20b")).json()).toEqual({ id: "a b" });
    expect((await get(app, "/api/things/%E0%A4%A")).status).toBe(404);
  });

  it("多一段、少一段、空段落都不比對(404)", async () => {
    const { app } = setup();

    expect((await get(app, "/api/things/abc/extra")).status).toBe(404);
    expect((await get(app, "/api/things/")).status).toBe(404);
    expect((await get(app, "/api/things")).status).toBe(404);
  });

  it("靜態路徑優先於參數路徑(/api/things/special 不會被當成 id = special)", async () => {
    const { app, seen } = setup();

    expect(await (await get(app, "/api/things/special")).json()).toEqual({ special: true });
    expect(seen).toEqual([]);
  });

  it("參數路徑用了不支援的方法 → 405 並列出該路徑允許的方法", async () => {
    const { app } = setup();

    const res = await get(app, "/api/things/abc", "PUT");

    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, HEAD, DELETE");
  });

  it("日誌的 route 是樣板(GET /api/things/:id),實際的 id 絕不進日誌", async () => {
    const { app } = setup();

    await get(app, "/api/things/SECRET-ID-VALUE");

    const entry = logs.map((l) => JSON.parse(l)).find((e) => e.route);
    expect(entry.route).toBe("GET /api/things/:id");
    expect(logs.join("\n")).not.toContain("SECRET-ID-VALUE");
  });

  it("存取清單以樣板登記:樣板沒登記 → 組裝即失敗", () => {
    const routes: Route[] = [{ method: "GET", path: "/api/things/:id", handler: () => json({}) }];

    expect(() => createApp(routes, {})).toThrow(/GET \/api\/things\/:id/);
  });
});
