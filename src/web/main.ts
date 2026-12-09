// 前端入口。Worker 對非 /api 路徑一律回 index.html(單頁應用回退),路由由 app.ts 依網址決定。
import { createApi } from "./api.ts";
import { startApp } from "./app.ts";
import { createTurnstileRenderer } from "./turnstile.ts";

const api = createApi({
  fetch: (input, init) => fetch(input, init),
  onUnauthorized: () => location.assign("/login"),
});

const root = document.getElementById("app");
if (root) startApp({ root, window, document, api, renderTurnstile: createTurnstileRenderer({ document, window }) });

export {};
