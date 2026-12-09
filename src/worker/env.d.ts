// 讓 `exports.default`、`env`(cloudflare:workers / cloudflare:test)在測試中有正確型別;等同 `wrangler types` 的輸出。
declare namespace Cloudflare {
  interface GlobalProps {
    mainModule: typeof import("./index.ts");
  }
  interface Env {
    LIMITER: DurableObjectNamespace<import("./limiter/limiter.ts").Limiter>;
    API_RATE_LIMITER: RateLimit;
  }
}
