import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import "../../src/worker/index.ts";

const BASE = "https://kb.example";

it("GET /api/health 回 200 與 { status: 'ok' },內容型別為 JSON", async () => {
  const res = await exports.default.fetch(`${BASE}/api/health`);

  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("application/json");
  expect(await res.json()).toEqual({ status: "ok" });
});
