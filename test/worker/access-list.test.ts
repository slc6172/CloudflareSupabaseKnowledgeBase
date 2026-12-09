import { describe, expect, it } from "vitest";
import { createApp } from "../../src/worker/app.ts";
import { ACCESS_LIST } from "../../src/worker/access-list.ts";
import type { Route } from "../../src/worker/http/router.ts";
import { routes } from "../../src/worker/routes.ts";

const ok = () => new Response("ok");
const route = (method: Route["method"], path: string): Route => ({ method, path, handler: ok });

describe("路由存取清單(fail closed)", () => {
  it("路由表有、存取清單沒有 → 組裝時就丟錯,錯誤訊息指出是哪條路由", () => {
    expect(() => createApp([route("GET", "/api/secret")], {})).toThrow(/GET \/api\/secret/);
  });

  it("存取清單有、路由表沒有(殘留項目) → 同樣丟錯", () => {
    expect(() => createApp([], { "GET /api/ghost": "public" })).toThrow(/GET \/api\/ghost/);
  });

  it("同一路徑不同方法要分別登記", () => {
    const access = { "GET /api/a": "public" } as const;
    expect(() => createApp([route("GET", "/api/a"), route("POST", "/api/a")], access)).toThrow(/POST \/api/);
  });

  it("所有 /api/admin/* 路由都是 owner(新增管理端點時寫成 public 或誤放寬 → 這裡變紅;handler 裡的 401 只是第二道防線)", () => {
    const admin = Object.entries(ACCESS_LIST).filter(([key]) => /^\w+ \/api\/admin\//.test(key));
    expect(admin.length).toBeGreaterThanOrEqual(4);
    for (const [key, level] of admin) expect(level, key).toBe("owner");
    for (const key of ["GET /api/admin/usage", "POST /api/admin/reindex", "POST /api/admin/sweep-orphans", "POST /api/admin/export-attachments"]) expect(ACCESS_LIST, key).toHaveProperty([key], "owner");
  });

  it("實際的路由表與存取清單完全一致", () => {
    expect(() => createApp(routes, ACCESS_LIST)).not.toThrow();
    expect(Object.keys(ACCESS_LIST).sort()).toEqual(routes.map((r) => `${r.method} ${r.path}`).sort());
  });
});
