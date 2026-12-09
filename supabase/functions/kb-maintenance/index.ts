// Edge Function 進入點:只做「讀環境變數、接上全域 fetch 與時鐘、交給 handleRequest」。可測的邏輯都在 handler.ts。
// 部署:不經 CI(CI 不持有 Supabase 憑證),由擁有者在本機以 CLI 部署,步驟見 docs/runbook。
// 平台的 verify_jwt 必須關閉(supabase/config.toml 的 [functions.kb-maintenance] verify_jwt = false):它對新金鑰不能單獨認證呼叫者,
// 函式在 handler.ts 內自行以 JWKS 驗證並要求呼叫者是擁有者。
import { handleRequest } from "./handler.ts";

declare const Deno: { env: { get(name: string): string | undefined }; serve(handler: (request: Request) => Response | Promise<Response>): unknown };

const read = (name: string) => Deno.env.get(name) ?? "";

Deno.serve((request) =>
  handleRequest(request, {
    env: {
      // 平台預設會注入 SUPABASE_URL;若沒有(官方文件沒說明),退回自訂的 KB_SUPABASE_URL——supabase secrets set 不允許 SUPABASE_ 開頭的名稱
      supabaseUrl: read("SUPABASE_URL") || read("KB_SUPABASE_URL"),
      ownerUserId: read("OWNER_USER_ID"),
      secretKey: read("MAINTENANCE_SECRET_KEY"),
      graceMinutes: Number(read("ORPHAN_GRACE_MINUTES") || "60"),
    },
    fetch: globalThis.fetch,
    now: () => Date.now(),
    log: (entry) => console.log(JSON.stringify(entry)),
  }),
);
