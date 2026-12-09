import { describe, expect, it } from "vitest";
import { createTurnstileVerifier } from "../../src/worker/auth/turnstile.ts";

const SECRET = "turnstile-secret-never-leak-0123456789";
const EXPECT = { action: "login", hostname: "kb.example.workers.dev", remoteIp: "203.0.113.7" };

function setup(respond: (init: RequestInit) => Response | Promise<Response>, timeoutMs?: number) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const impl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    return respond(init);
  }) as typeof fetch;
  return { calls, verifier: createTurnstileVerifier({ secret: SECRET, fetch: impl, timeoutMs }) };
}
const reply = (body: unknown, status = 200) => () => Response.json(body, { status });
const good = { success: true, action: "login", hostname: "kb.example.workers.dev", challenge_ts: "2026-10-18T00:00:00Z" };

describe("createTurnstileVerifier", () => {
  it("以 POST 呼叫 siteverify:secret / response / remoteip 在表單主體,不在網址", async () => {
    const { calls, verifier } = setup(reply(good));

    const result = await verifier.verify("token-123", EXPECT);

    expect(result).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    expect(calls[0]!.init.method).toBe("POST");
    const body = new URLSearchParams(String(calls[0]!.init.body));
    expect(body.get("secret")).toBe(SECRET);
    expect(body.get("response")).toBe("token-123");
    expect(body.get("remoteip")).toBe("203.0.113.7");
    expect(calls[0]!.url).not.toContain("token-123");
    expect(calls[0]!.url).not.toContain(SECRET);
  });

  it("沒有 remoteIp 時不送 remoteip 欄位", async () => {
    const { calls, verifier } = setup(reply(good));

    await verifier.verify("t", { action: "login", hostname: "kb.example.workers.dev" });

    expect(new URLSearchParams(String(calls[0]!.init.body)).has("remoteip")).toBe(false);
  });

  it("success 為 true,但 action 或 hostname 不符(別的頁面 / 別的網站的令牌被拿來重用)→ invalid", async () => {
    expect(await setup(reply({ ...good, action: "search" })).verifier.verify("t", EXPECT)).toEqual({ ok: false, reason: "invalid" });
    expect(await setup(reply({ ...good, hostname: "evil.example" })).verifier.verify("t", EXPECT)).toEqual({ ok: false, reason: "invalid" });
    expect(await setup(reply({ success: true })).verifier.verify("t", EXPECT)).toEqual({ ok: false, reason: "invalid" });
  });

  it.each(["timeout-or-duplicate", "invalid-input-response", "missing-input-response", "bad-request"])(
    "success 為 false,錯誤碼 %s(令牌重放、過期、無效)→ invalid",
    async (code) => {
      const { verifier } = setup(reply({ success: false, "error-codes": [code] }));

      expect(await verifier.verify("t", EXPECT)).toEqual({ ok: false, reason: "invalid" });
    },
  );

  it.each(["invalid-input-secret", "missing-input-secret", "internal-error"])(
    "錯誤碼 %s(我們的 secret 設定錯誤或 Turnstile 自己出錯,不是使用者的錯)→ unavailable,不放行",
    async (code) => {
      const { verifier } = setup(reply({ success: false, "error-codes": [code] }));

      expect(await verifier.verify("t", EXPECT)).toEqual({ ok: false, reason: "unavailable" });
    },
  );

  it.each([undefined, null, 123, {}, "", "   ", "x".repeat(2049)])("令牌格式不合(%j)→ invalid,而且根本不會送出請求", async (token) => {
    const { calls, verifier } = setup(reply(good));

    expect(await verifier.verify(token, EXPECT)).toEqual({ ok: false, reason: "invalid" });
    expect(calls).toEqual([]);
  });

  it("長度剛好 2048 的令牌可以送出", async () => {
    const { calls, verifier } = setup(reply(good));

    await verifier.verify("x".repeat(2048), EXPECT);

    expect(calls).toHaveLength(1);
  });

  it("連線例外、HTTP 非 2xx、回應不是 JSON、缺 success 欄位 → 全部是 unavailable(不放行)", async () => {
    const down = createTurnstileVerifier({ secret: SECRET, fetch: (async () => { throw new TypeError(`boom ${SECRET}`); }) as typeof fetch });
    expect(await down.verify("t", EXPECT)).toEqual({ ok: false, reason: "unavailable" });
    expect(await setup(reply({ success: true }, 500)).verifier.verify("t", EXPECT)).toEqual({ ok: false, reason: "unavailable" });
    expect(await setup(() => new Response("<html>bad gateway</html>")).verifier.verify("t", EXPECT)).toEqual({ ok: false, reason: "unavailable" });
    expect(await setup(reply({ hello: "world" })).verifier.verify("t", EXPECT)).toEqual({ ok: false, reason: "unavailable" });
  });

  it("逾時 → unavailable(不會讓登入請求無限等待)", async () => {
    const { verifier } = setup(
      (init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
      20,
    );

    expect(await verifier.verify("t", EXPECT)).toEqual({ ok: false, reason: "unavailable" });
  });

  it("任何結果都不含 secret", async () => {
    const outcomes = [
      await setup(reply(good)).verifier.verify("t", EXPECT),
      await setup(reply({ success: false, "error-codes": ["invalid-input-secret"] })).verifier.verify("t", EXPECT),
      await createTurnstileVerifier({ secret: SECRET, fetch: (async () => { throw new Error(SECRET); }) as typeof fetch }).verify("t", EXPECT),
    ];

    expect(JSON.stringify(outcomes)).not.toContain(SECRET);
  });
});
