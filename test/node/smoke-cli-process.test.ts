import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { securityHeaders } from "../../src/worker/http/security-headers.ts";
import { resolveSupabaseOrigin } from "../../scripts/lib/supabase-origin.ts";

// 以真實的 node 程序執行部署後煙霧測試 CLI,對一個本機 HTTP 伺服器(模擬「線上」)。
// 重點:CLI 必須用與建置、Worker 相同的來源解析 Supabase origin,算出「預期的」CSP;否則每次部署都會誤報。
const root = resolve(import.meta.dirname, "../..");
const ORIGIN = "https://abcdefgh.supabase.co";

let server: Server;
let baseUrl: string;
let served: Record<string, string> = securityHeaders();
// 模擬「部署後新舊版本並存」:第一輪檢查結束、CLI 進入重試等待(請求之間出現明顯的空檔)之後,改送另一組標頭。
// 不用時鐘(「150 毫秒後換」):CI 上 node 程序啟動可能比那還慢,第一輪就已經看到新標頭,測試變得時好時壞。
let flipOnGap: { gapMs: number; to: Record<string, string> } | null = null;
let flipped = false;
let lastRequestAt = 0;
// 模擬「線上沒有回應」:這些路徑收到請求後什麼都不回(連線保持開著)
const hangPaths = new Set<string>();
const sockets = new Set<import("node:net").Socket>();

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const html = () => ({ status: 200, type: "text/html; charset=utf-8", body: "<!doctype html><title>知識庫</title>" });
    const json = (body: unknown, status = 200) => ({ status, type: "application/json", body: JSON.stringify(body) });
    const routes: Record<string, () => { status: number; type: string; body: string }> = {
      "/": html, "/login": html, "/a/00000000-0000-4000-8000-000000000000": html,
      "/api/health": () => json({ status: "ok" }), "/api/session": () => json({ authenticated: false }), "/api/auth/challenge": () => json({ required: false }),
      "/api/articles": () => json({ items: [], page: 1, pageSize: 1, total: 0 }), "/api/search": () => json({ items: [], semantic: true }),
      "/api/categories": () => json({ categories: [] }), "/api/tags": () => json({ tags: [] }), "/api/tags/usage": () => json({ tags: [] }),
      "/api/__smoke_unknown__": () => json({ code: "not_found", message: "找不到資源" }, 404),
      "/api/articles/00000000-0000-4000-8000-000000000000/attachments": () => json({ folders: [], attachments: [] }),
      "/pdfjs/cmaps/UniCNS-UTF16-H.bcmap": () => ({ status: 200, type: "application/octet-stream", body: "bcmap" }),
    };
    if (hangPaths.has(path)) return;
    const route = routes[path];
    if (!route) {
      res.writeHead(500).end("missing");
      return;
    }
    const { status, type, body } = route();
    const now = Date.now();
    if (flipOnGap && lastRequestAt > 0 && now - lastRequestAt >= flipOnGap.gapMs) flipped = true;
    lastRequestAt = now;
    res.writeHead(status, { "content-type": type, ...(flipOnGap && flipped ? flipOnGap.to : served) }).end(body);
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => {
  for (const socket of sockets) socket.destroy();
  server.close(() => r());
}));
// 不論測試成功或失敗都還原,失敗不能連累後面的測試(曾經因此一個失敗變三個)
afterEach(() => {
  flipOnGap = null;
  flipped = false;
  lastRequestAt = 0;
  hangPaths.clear();
  for (const socket of sockets) socket.destroy();
});

// 預設不等待(CLI 預設會在失敗後等 20 秒重試,測試不能真的等)
const FAST = { SMOKE_RETRY_DELAY_MS: "0" };
const run = (env: Record<string, string> = {}, killAfterMs = 45_000) =>
  new Promise<{ status: number | null; out: string }>((done) => {
    const child = spawn("node", ["scripts/smoke-cli.ts", baseUrl], { cwd: root, env: { PATH: process.env.PATH ?? "", ...FAST, ...env } });
    const killer = setTimeout(() => child.kill("SIGKILL"), killAfterMs); // CLI 掛住時:殺掉並以 status null 回報,而不是留下孤兒程序
    child.on("close", () => clearTimeout(killer));
    let out = "";
    child.stdout.on("data", (d) => (out += String(d)));
    child.stderr.on("data", (d) => (out += String(d)));
    child.on("close", (status) => done({ status, out }));
  });

describe("煙霧測試 CLI(真實 node 程序)", () => {
  it("沒設環境變數 SUPABASE_URL:預期的 CSP 來自 wrangler.jsonc(留空時沒有額外來源),線上一致 → 通過", async () => {
    const configured = resolveSupabaseOrigin({ wranglerPath: resolve(root, "wrangler.jsonc"), env: {} }).origin;
    served = securityHeaders({ supabaseOrigin: configured });
    const r = await run();
    expect(r.out).toContain("煙霧測試通過");
    expect(r.status).toBe(0);
  });

  it("環境變數 SUPABASE_URL 合格,線上的 CSP 帶同一個 origin → 通過(CLI 把 origin 傳給 runSmoke)", async () => {
    served = securityHeaders({ supabaseOrigin: ORIGIN });
    const r = await run({ SUPABASE_URL: ORIGIN });
    expect(r.out).toContain("煙霧測試通過");
    expect(r.status).toBe(0);
  });

  it("預期有 origin,線上的 CSP 卻沒有 → 結束碼 1,訊息指出 Content-Security-Policy", async () => {
    served = securityHeaders();
    const r = await run({ SUPABASE_URL: ORIGIN });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/Content-Security-Policy/);
  });

  it("SUPABASE_URL 填了但不合格 → 警告(不回顯值),並當成沒設定", async () => {
    served = securityHeaders();
    const r = await run({ SUPABASE_URL: "https://*.supabase.co" });
    expect(r.out).toMatch(/警告.*SUPABASE_URL/);
    expect(r.out).not.toContain("*.supabase.co");
    expect(r.status).toBe(0);
  });

  it("沒給網址 → 結束碼 2", async () => {
    const result = await new Promise<number | null>((done) => {
      const child = spawn("node", ["scripts/smoke-cli.ts"], { cwd: root, env: { PATH: process.env.PATH ?? "" } });
      child.on("close", done);
    });
    expect(result).toBe(2);
  });

  it("線上一開始不對、之後變對(部署後新舊版本並存)→ 重試後通過,結束碼 0,並說明曾經失敗", async () => {
    served = securityHeaders();
    flipOnGap = { gapMs: 300, to: securityHeaders({ supabaseOrigin: ORIGIN }) };
    const r = await run({ SUPABASE_URL: ORIGIN, SMOKE_RETRY_DELAY_MS: "900" });
    expect(r.out).toMatch(/第 1\/3 次/);
    expect(r.out).toContain("煙霧測試通過");
    expect(r.status).toBe(0);
  });

  it("一直不對 → 跑滿 3 次後結束碼 1(重試不會吞掉真正的問題),列出最後一次的失敗", async () => {
    served = securityHeaders();
    const r = await run({ SUPABASE_URL: ORIGIN });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/第 3\/3 次/);
    expect(r.out).toMatch(/Content-Security-Policy/);
  });

  it("SMOKE_ATTEMPTS = 1 → 不重試", async () => {
    served = securityHeaders();
    const r = await run({ SUPABASE_URL: ORIGIN, SMOKE_ATTEMPTS: "1" });
    expect(r.status).toBe(1);
    expect(r.out).not.toMatch(/第 \d\/\d 次/);
  });

  it.each([["SMOKE_ATTEMPTS", "0"], ["SMOKE_ATTEMPTS", "abc"], ["SMOKE_ATTEMPTS", "11"], ["SMOKE_RETRY_DELAY_MS", "-5"], ["SMOKE_RETRY_DELAY_MS", "x"], ["SMOKE_REQUEST_TIMEOUT_MS", "50"], ["SMOKE_REQUEST_TIMEOUT_MS", "abc"], ["SMOKE_REQUEST_TIMEOUT_MS", "999999"]])(
    "%s = %s 不合法 → 結束碼 2(不要默默用預設值)",
    async (name, value) => {
      const r = await run({ [name]: value });
      expect(r.status).toBe(2);
      expect(r.out).toContain(name);
    },
  );

  it("線上完全沒有回應(連線建立了、卻永遠不回)→ 每個請求有自己的逾時,CLI 有上限地以失敗結束,不是掛到 Node 預設的 5 分鐘", async () => {
    hangPaths.add("/api/health");
    const started = Date.now();
    const { status, out } = await run({ SMOKE_ATTEMPTS: "1", SMOKE_REQUEST_TIMEOUT_MS: "500" }, 25_000);
    expect(status).toBe(1); // null = 被測試的保險殺掉,也就是 CLI 掛住了
    expect(out).toContain("健康檢查(/api/health):請求失敗 TimeoutError");
    expect(Date.now() - started).toBeLessThan(20_000);
  }, 40_000);
});
