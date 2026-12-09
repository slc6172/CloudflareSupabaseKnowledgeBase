// Cloudflare Turnstile 伺服器端驗證(Siteverify)。前端的小工具本身不保護任何東西:令牌可以偽造,
// 所以必須由這裡驗證。fetch 以參數注入,可以不連網測試。
// - 令牌最長 2048 字元、300 秒有效、單次使用(重放回 timeout-or-duplicate)。
// - success 之外還要驗 action 與 hostname,避免別的頁面 / 別的網站的令牌被拿來重用。
// - 「令牌的問題」(invalid)與「我們這邊或 Turnstile 的問題」(unavailable)分開:後者一律不放行,
//   但呼叫端可以據此回不同的訊息,也不會把使用者的操作算成一次失敗。
export type TurnstileFailure = "invalid" | "unavailable";
export type TurnstileResult = { ok: true } | { ok: false; reason: TurnstileFailure };

export interface TurnstileExpectation {
  action: string;
  hostname: string;
  remoteIp?: string;
}
export interface TurnstileVerifier {
  verify(token: unknown, expected: TurnstileExpectation): Promise<TurnstileResult>;
}

const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const MAX_TOKEN_LENGTH = 2048;
// 這些錯誤碼代表「我們的設定錯誤或 Turnstile 自己出錯」,不是使用者的令牌有問題。
const SERVICE_ERROR_CODES = new Set(["invalid-input-secret", "missing-input-secret", "internal-error"]);

export function createTurnstileVerifier(options: { secret: string; fetch: typeof fetch; timeoutMs?: number }): TurnstileVerifier {
  const timeoutMs = options.timeoutMs ?? 5000;
  const unavailable: TurnstileResult = { ok: false, reason: "unavailable" };
  const invalid: TurnstileResult = { ok: false, reason: "invalid" };

  return {
    async verify(token, expected) {
      if (typeof token !== "string" || token.trim() === "" || token.length > MAX_TOKEN_LENGTH) return invalid;

      const form = new URLSearchParams({ secret: options.secret, response: token });
      if (expected.remoteIp) form.set("remoteip", expected.remoteIp);

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await options.fetch(SITEVERIFY_URL, { method: "POST", body: form, signal: controller.signal });
        if (!response.ok) return unavailable;
        const body = (await response.json().catch(() => null)) as {
          success?: unknown;
          action?: unknown;
          hostname?: unknown;
          "error-codes"?: unknown;
        } | null;
        if (typeof body?.success !== "boolean") return unavailable;
        if (!body.success) {
          const codes = Array.isArray(body["error-codes"]) ? (body["error-codes"] as unknown[]) : [];
          return codes.some((c) => typeof c === "string" && SERVICE_ERROR_CODES.has(c)) ? unavailable : invalid;
        }
        return body.action === expected.action && body.hostname === expected.hostname ? { ok: true } : invalid;
      } catch {
        return unavailable;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
