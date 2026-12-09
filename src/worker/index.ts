import { ACCESS_LIST } from "./access-list.ts";
import { createApp } from "./app.ts";
import { routes } from "./routes.ts";
import { createScheduled } from "./scheduled.ts";
import { createServicesFactory } from "./wiring.ts";

// Durable Object 類別必須由 Worker 的入口模組匯出,wrangler.jsonc 的 binding 才找得到。
export { Limiter } from "./limiter/limiter.ts";

const getServices = createServicesFactory({
  fetch: (input, init) => fetch(input, init),
  now: () => Date.now(),
});

export default {
  // fetch 直接是 createApp 的函式:Workers 會傳入 (request, env, ctx),ctx 用於請求結束後的用量計數(waitUntil)
  fetch: createApp(routes, ACCESS_LIST, getServices),
  scheduled: createScheduled(getServices),
} satisfies ExportedHandler<Record<string, unknown>>;
