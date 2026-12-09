import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/worker/app.ts";
import type { Route } from "../../src/worker/http/router.ts";

const ORIGIN = "https://kb.example";
let warnings: string[];
beforeEach(() => {
  warnings = [];
  vi.spyOn(console, "warn").mockImplementation((l: unknown) => void warnings.push(String(l)));
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

function setup() {
  const hits: string[] = [];
  const handler = (name: string) => () => {
    hits.push(name);
    return new Response("ok");
  };
  const routes: Route[] = [
    { method: "GET", path: "/api/thing", handler: handler("GET") },
    { method: "POST", path: "/api/thing", handler: handler("POST") },
    { method: "PUT", path: "/api/thing", handler: handler("PUT") },
    { method: "DELETE", path: "/api/thing", handler: handler("DELETE") },
  ];
  const access = Object.fromEntries(routes.map((r) => [`${r.method} ${r.path}`, "public" as const]));
  return { app: createApp(routes, access), hits };
}
const send = (app: ReturnType<typeof setup>["app"], method: string, headers: Record<string, string> = {}) =>
  app(new Request(`${ORIGIN}/api/thing`, { method, headers, body: method === "GET" || method === "HEAD" ? undefined : "{}" }));

describe("CSRF(所有非 GET / HEAD 請求)", () => {
  it.each(["POST", "PUT", "DELETE"])("%s 缺 X-KB-CSRF 標頭 → 403 csrf_rejected,handler 不會被執行", async (method) => {
    const { app, hits } = setup();

    const res = await send(app, method, { Origin: ORIGIN });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ code: "csrf_rejected", message: expect.any(String) });
    expect(hits).toEqual([]);
  });

  it("有標頭但 Origin 與部署主機不一致,或根本沒有 Origin → 403", async () => {
    const { app, hits } = setup();

    expect((await send(app, "POST", { "X-KB-CSRF": "1", Origin: "https://evil.example" })).status).toBe(403);
    expect((await send(app, "POST", { "X-KB-CSRF": "1" })).status).toBe(403);
    expect((await send(app, "POST", { "X-KB-CSRF": "1", Origin: "null" })).status).toBe(403);
    expect((await send(app, "POST", { "X-KB-CSRF": "1", Origin: `${ORIGIN}.evil.example` })).status).toBe(403);
    expect(hits).toEqual([]);
  });

  it("標頭值不是 1 → 403", async () => {
    const { app } = setup();

    expect((await send(app, "POST", { "X-KB-CSRF": "0", Origin: ORIGIN })).status).toBe(403);
  });

  it("標頭正確且 Origin 一致 → 放行", async () => {
    const { app, hits } = setup();

    for (const method of ["POST", "PUT", "DELETE"]) {
      expect((await send(app, method, { "X-KB-CSRF": "1", Origin: ORIGIN })).status).toBe(200);
    }
    expect(hits).toEqual(["POST", "PUT", "DELETE"]);
  });

  it("GET / HEAD 不需要 CSRF 標頭", async () => {
    const { app, hits } = setup();

    expect((await send(app, "GET")).status).toBe(200);
    expect((await send(app, "HEAD")).status).toBe(200);
    expect(hits).toEqual(["GET", "GET"]);
  });

  it("被拒絕時記錄安全事件 csrf_rejected(固定欄位,不含標頭內容)", async () => {
    const { app } = setup();

    await send(app, "POST", { Origin: "https://evil.example" });

    expect(warnings).toHaveLength(1);
    const event = JSON.parse(warnings[0]!);
    expect(Object.keys(event).sort()).toEqual(["event", "level", "requestId", "route"]);
    expect(event).toMatchObject({ level: "warn", event: "csrf_rejected", route: "POST /api/thing" });
    expect(warnings[0]).not.toContain("evil.example");
  });

  it("404 與 405 不受 CSRF 影響(沒有比對到路由就沒有要保護的東西)", async () => {
    const { app } = setup();

    expect((await app(new Request(`${ORIGIN}/api/nope`, { method: "POST", body: "{}" }))).status).toBe(404);
    expect((await app(new Request(`${ORIGIN}/api/thing`, { method: "PATCH", body: "{}" }))).status).toBe(405);
  });
});
