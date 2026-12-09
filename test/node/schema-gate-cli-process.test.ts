import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { listMigrations, requiredSchemaVersion } from "../../scripts/lib/migrations.ts";

// 以真實的 node 程序執行部署前的資料庫版本閘門 CLI,對一個本機 HTTP 伺服器(模擬 Supabase)。
// 重點:Supabase 暫停或網路黑洞時,請求不能掛到 Node 預設的 5 分鐘(整個 deploy 都在等這一關)。
const root = resolve(import.meta.dirname, "../..");
const REQUIRED = requiredSchemaVersion(listMigrations(resolve(root, "supabase/migrations")));

let server: Server;
let supabaseUrl: string;
let behavior: "version" | "hang" = "version";
let reportedVersion = REQUIRED;
const sockets = new Set<Socket>();

beforeAll(async () => {
  server = createServer((req, res) => {
    if (behavior === "hang") return; // 接受連線、收到請求,卻什麼都不回
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reportedVersion));
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  supabaseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(
  () =>
    new Promise<void>((r) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => r());
    }),
);
afterEach(() => {
  behavior = "version";
  reportedVersion = REQUIRED;
  for (const socket of sockets) socket.destroy();
});

const run = (env: Record<string, string> = {}, killAfterMs = 45_000) =>
  new Promise<{ status: number | null; out: string }>((done) => {
    const child = spawn("node", ["scripts/schema-gate-cli.ts"], {
      cwd: root,
      env: { PATH: process.env.PATH ?? "", SUPABASE_URL: supabaseUrl, SUPABASE_PUBLISHABLE_KEY: "sb_publishable_TESTKEY", ...env },
    });
    const killer = setTimeout(() => child.kill("SIGKILL"), killAfterMs); // CLI 掛住時殺掉並以 status null 回報,不留孤兒程序
    child.on("close", () => clearTimeout(killer));
    let out = "";
    child.stdout.on("data", (d) => (out += String(d)));
    child.stderr.on("data", (d) => (out += String(d)));
    child.on("close", (status) => done({ status, out }));
  });

describe("版本閘門 CLI(真實 node 程序)", () => {
  it("資料庫版本符合 → 結束碼 0", async () => {
    const r = await run();
    expect(r.status).toBe(0);
    expect(r.out).toContain(`資料庫版本 ${REQUIRED}`);
  });

  it("資料庫版本太舊 → 結束碼 1(擋下部署)", async () => {
    reportedVersion = REQUIRED - 1;
    const r = await run();
    expect(r.status).toBe(1);
    expect(r.out).toContain("低於此版本需要的");
  });

  it("Supabase 接受連線卻永遠不回應 → 每個請求有逾時,閘門有上限地失敗,不是掛到 Node 預設的 5 分鐘", async () => {
    behavior = "hang";
    const started = Date.now();
    const r = await run({ SCHEMA_GATE_REQUEST_TIMEOUT_MS: "500" }, 25_000);
    expect(r.status).toBe(1); // null = 被測試的保險殺掉,也就是 CLI 掛住了
    expect(r.out).toContain("無法連線到 Supabase(TimeoutError)");
    expect(Date.now() - started).toBeLessThan(20_000);
  }, 40_000);

  it.each(["50", "abc", "-1", "999999", "1.5"])("SCHEMA_GATE_REQUEST_TIMEOUT_MS = %s 不合法 → 結束碼 2(不要默默用預設值)", async (value) => {
    const r = await run({ SCHEMA_GATE_REQUEST_TIMEOUT_MS: value });
    expect(r.status).toBe(2);
    expect(r.out).toContain("SCHEMA_GATE_REQUEST_TIMEOUT_MS");
  });
});
