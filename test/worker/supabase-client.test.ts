import { describe, expect, it } from "vitest";
import { createSupabaseClient } from "../../src/worker/supabase/client.ts";

const URL_BASE = "https://abcdefgh.supabase.co";
const KEY = "sb_publishable_TESTKEY_never_leak";

interface Call {
  url: string;
  init: RequestInit;
}
function setup(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const impl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call = { url: String(input), init };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { calls, client: createSupabaseClient({ url: URL_BASE, publishableKey: KEY, fetch: impl }) };
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const tokenBody = { access_token: "AT", refresh_token: "RT", expires_in: 3600, token_type: "bearer", user: { id: "u" } };

describe("signInWithPassword", () => {
  it("以 POST /auth/v1/token?grant_type=password 登入:只有 grant_type 在網址,帳密在 JSON 主體,標頭帶 apikey", async () => {
    const { calls, client } = setup(() => json(tokenBody));

    const result = await client.signInWithPassword("owner@example.com", "pa55word");

    expect(result).toEqual({ ok: true, session: { accessToken: "AT", refreshToken: "RT", expiresIn: 3600 } });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${URL_BASE}/auth/v1/token?grant_type=password`);
    expect(calls[0]!.init.method).toBe("POST");
    expect(new Headers(calls[0]!.init.headers).get("apikey")).toBe(KEY);
    expect(new Headers(calls[0]!.init.headers).get("content-type")).toContain("application/json");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ email: "owner@example.com", password: "pa55word" });
    expect(calls[0]!.url).not.toContain("pa55word");
    expect(calls[0]!.url).not.toContain("owner@example.com");
  });

  it.each([400, 422])("上游回 %i(帳密錯誤或格式不合) → invalid_credentials,不帶任何上游文字", async (status) => {
    const { client } = setup(() => json({ error: "invalid_grant", error_description: "Invalid login credentials FOR owner@example.com" }, status));

    const result = await client.signInWithPassword("owner@example.com", "wrong");

    expect(result).toEqual({ ok: false, reason: "invalid_credentials" });
  });

  it.each([401, 403, 429, 500, 503])("上游回 %i(金鑰被閘道拒絕、限流或故障:不是使用者的帳密問題) → upstream_error", async (status) => {
    const { client } = setup(() => json({ msg: "boom" }, status));

    expect(await client.signInWithPassword("a@b.c", "x")).toEqual({ ok: false, reason: "upstream_error" });
  });

  it("成功但回應缺欄位或型別不對 → upstream_error(不信任上游形狀)", async () => {
    for (const body of [{}, { access_token: "AT" }, { access_token: 1, refresh_token: "RT", expires_in: 3600 }, { ...tokenBody, expires_in: "3600" }]) {
      const { client } = setup(() => json(body));
      expect(await client.signInWithPassword("a@b.c", "x")).toEqual({ ok: false, reason: "upstream_error" });
    }
  });

  it("連線例外 → network_error;結果與錯誤都不含密碼、金鑰", async () => {
    const client = createSupabaseClient({
      url: URL_BASE,
      publishableKey: KEY,
      fetch: (async () => {
        throw new TypeError(`fetch failed ${KEY} pa55word`);
      }) as typeof fetch,
    });

    const result = await client.signInWithPassword("owner@example.com", "pa55word");

    expect(result).toEqual({ ok: false, reason: "network_error" });
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(JSON.stringify(result)).not.toContain("pa55word");
  });
});

describe("refreshSession", () => {
  it("以 POST /auth/v1/token?grant_type=refresh_token 刷新:refresh token 在 JSON 主體,不在網址", async () => {
    const { calls, client } = setup(() => json({ ...tokenBody, access_token: "AT2", refresh_token: "RT2" }));

    const result = await client.refreshSession("RT-OLD");

    expect(result).toEqual({ ok: true, session: { accessToken: "AT2", refreshToken: "RT2", expiresIn: 3600 } });
    expect(calls[0]!.url).toBe(`${URL_BASE}/auth/v1/token?grant_type=refresh_token`);
    expect(new Headers(calls[0]!.init.headers).get("apikey")).toBe(KEY);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ refresh_token: "RT-OLD" });
    expect(calls[0]!.url).not.toContain("RT-OLD");
  });

  it("上游拒絕(refresh token 已用過 / 不存在) → invalid_credentials;5xx → upstream_error;連線例外 → network_error", async () => {
    expect(await setup(() => json({ error: "invalid_grant" }, 400)).client.refreshSession("x")).toEqual({ ok: false, reason: "invalid_credentials" });
    // 401:閘道拒絕我們的金鑰(設定問題)。必須是 upstream_error,否則呼叫端會把使用者無端登出
    expect(await setup(() => json({ message: "Invalid API key" }, 401)).client.refreshSession("x")).toEqual({ ok: false, reason: "upstream_error" });
    expect(await setup(() => json({}, 502)).client.refreshSession("x")).toEqual({ ok: false, reason: "upstream_error" });
    const down = createSupabaseClient({ url: URL_BASE, publishableKey: KEY, fetch: (async () => { throw new TypeError("x"); }) as typeof fetch });
    expect(await down.refreshSession("x")).toEqual({ ok: false, reason: "network_error" });
  });
});

describe("signOut", () => {
  it("以 POST /auth/v1/logout?scope=local 登出:Authorization 帶該 access token,apikey 帶 publishable key", async () => {
    const { calls, client } = setup(() => new Response(null, { status: 204 }));

    const result = await client.signOut("AT-123", "local");

    expect(result).toEqual({ ok: true });
    expect(calls[0]!.url).toBe(`${URL_BASE}/auth/v1/logout?scope=local`);
    expect(calls[0]!.init.method).toBe("POST");
    const h = new Headers(calls[0]!.init.headers);
    expect(h.get("authorization")).toBe("Bearer AT-123");
    expect(h.get("apikey")).toBe(KEY);
  });

  it("access token 已失效(401/403) → 不是成功,但也不丟錯(呼叫端仍要清 cookie);連線例外 → network_error", async () => {
    expect(await setup(() => json({ msg: "expired" }, 401)).client.signOut("AT", "local")).toEqual({ ok: false, reason: "invalid_credentials" });
    expect(await setup(() => json({ msg: "forbidden" }, 403)).client.signOut("AT", "local")).toEqual({ ok: false, reason: "invalid_credentials" });
    const down = createSupabaseClient({ url: URL_BASE, publishableKey: KEY, fetch: (async () => { throw new TypeError("x"); }) as typeof fetch });
    expect(await down.signOut("AT", "local")).toEqual({ ok: false, reason: "network_error" });
  });
});
