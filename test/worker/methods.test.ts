import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import "../../src/worker/index.ts";

const URL_HEALTH = "https://kb.example/api/health";

it("已知路徑用不允許的方法 → 405,帶 Allow,錯誤格式固定", async () => {
  const res = await exports.default.fetch(URL_HEALTH, { method: "POST", body: "{}" });

  expect(res.status).toBe(405);
  expect(res.headers.get("allow")).toBe("GET, HEAD");
  expect(await res.json()).toEqual({ code: "method_not_allowed", message: expect.any(String) });
});

it("OPTIONS 不是 CORS 預檢入口:405,且任何回應都沒有 access-control-* 標頭", async () => {
  const res = await exports.default.fetch(URL_HEALTH, {
    method: "OPTIONS",
    headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "GET" },
  });

  expect(res.status).toBe(405);
  const names = [...res.headers].map(([name]) => name).filter((n) => n.startsWith("access-control-"));
  expect(names).toEqual([]);
});

it("HEAD 等同 GET 的狀態與標頭,但沒有主體", async () => {
  const res = await exports.default.fetch(URL_HEALTH, { method: "HEAD" });

  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("application/json");
  expect(await res.text()).toBe("");
});
