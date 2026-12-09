// 把 test/support/mock-supabase.ts 包成本機 HTTP 伺服器,給 Playwright 與 wrangler dev 使用。
// 用法:node e2e/mock-supabase-server.ts
import { createServer } from "node:http";
import { handleRequest as maintenanceHandler } from "../supabase/functions/kb-maintenance/handler.ts";
import { createMockSupabase } from "../test/support/mock-supabase.ts";
import { E2E } from "./constants.ts";

const mock = await createMockSupabase({
  baseUrl: E2E.supabaseUrl,
  publishableKey: E2E.publishableKey,
  ownerId: E2E.ownerId,
  ownerEmail: E2E.ownerEmail,
  ownerPassword: E2E.ownerPassword,
  secretKey: E2E.maintenanceSecretKey,
});

// 孤立檔案清理 Edge Function:把「真正的」handler 跑在這裡。它會用 fetch 驗證 JWKS、列舉 Storage、比對資料表、刪除物件——
// 這些全部在行程內轉給上面的假 Supabase(不走網路)。所以 e2e 實際跑到:JWT 驗證(用假 Supabase 的金鑰)、sb_secret_ 的 apikey 身分、
// Storage 列舉 / 刪除與 PostgREST 比對;Worker → 函式的呼叫是真的 HTTP(workerd → 這個伺服器)。
const maintenanceDeps = {
  env: { supabaseUrl: E2E.supabaseUrl, ownerUserId: E2E.ownerId, secretKey: E2E.maintenanceSecretKey, graceMinutes: E2E.orphanGraceMinutes },
  fetch: ((input: RequestInfo | URL, init?: RequestInit) => mock.handle(new Request(input, init))) as typeof fetch,
  now: () => Date.now(),
  log: (entry: Record<string, unknown>) => console.log(JSON.stringify(entry)),
};

createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const isMaintenance = req.url?.startsWith("/functions/v1/kb-maintenance") === true;
  const incoming = new Request(`${E2E.supabaseUrl}${req.url}`, {
    method: req.method,
    headers: req.headers as Record<string, string>,
    body: hasBody ? Buffer.concat(chunks) : undefined,
  });
  const response = isMaintenance ? await maintenanceHandler(incoming, maintenanceDeps) : await mock.handle(incoming);
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}).listen(E2E.supabasePort, "127.0.0.1", () => console.log(`mock supabase listening on ${E2E.supabaseUrl}`));
