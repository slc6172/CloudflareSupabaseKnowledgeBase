import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import "../../src/worker/index.ts";

const BASE = "https://kb.example";

it("未知路由回 404,主體只有 { code, message },內容型別為 JSON", async () => {
  const res = await exports.default.fetch(`${BASE}/api/does-not-exist`);

  expect(res.status).toBe(404);
  expect(res.headers.get("content-type")).toContain("application/json");
  const body = (await res.json()) as Record<string, unknown>;
  expect(Object.keys(body).sort()).toEqual(["code", "message"]);
  expect(body.code).toBe("not_found");
  expect(typeof body.message).toBe("string");
});
