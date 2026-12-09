import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unsignedToken } from "./helpers/auth.ts";
import { OWNER_EMAIL, OWNER_PASSWORD, cookieAttrs, cookieValue, makeAuthHarness, setCookies } from "./helpers/app.ts";

type Harness = Awaited<ReturnType<typeof makeAuthHarness>>;
beforeEach(() => {
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const AT = "__Host-kb_at";
const RT = "__Host-kb_rt";
const MODE = "__Host-kb_mode";
type Jar = Record<string, string>;

async function loginJar(h: Harness, publicComputer = false): Promise<Jar> {
  const res = await h.call("POST", "/api/auth/login", { body: { email: OWNER_EMAIL, password: OWNER_PASSWORD, publicComputer } });
  return Object.fromEntries(Object.entries(setCookies(res)).filter(([, v]) => !cookieAttrs(v).includes("Max-Age=0")).map(([k, v]) => [k, cookieValue(v)]));
}
const logout = (h: Harness, jar: Jar = {}) => h.call("POST", "/api/auth/logout", { cookies: jar });
const allCleared = (res: Response) => {
  const c = setCookies(res);
  return [AT, RT, MODE].every((n) => c[n] && cookieAttrs(c[n]!).includes("Max-Age=0"));
};
const signOuts = (h: Harness) => h.supabase.calls.filter((c) => c.op === "signOut");

describe("POST /api/auth/logout", () => {
  it("已登入 → 向 Supabase 登出當前 session(scope=local,帶該 access token),清除全部三個 cookie,回 { authenticated: false }", async () => {
    const h = await makeAuthHarness();
    const jar = await loginJar(h);

    const res = await logout(h, jar);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ authenticated: false });
    expect(allCleared(res)).toBe(true);
    expect(signOuts(h)).toEqual([{ op: "signOut", arg: `local:${jar[AT]}` }]);
  });

  it("access token 已過期但還有 refresh cookie → 先透明刷新,再用新的 access token 登出,讓 refresh token 真的失效;最後回給瀏覽器的是「清除」而不是新 cookie", async () => {
    const h = await makeAuthHarness();
    const jar = await loginJar(h);
    h.clock.advance(3601);

    const res = await logout(h, jar);

    expect(h.supabase.calls.map((c) => c.op)).toEqual(["signIn", "refresh", "signOut"]);
    expect(signOuts(h)[0]!.arg).not.toContain(jar[AT]!); // 用的是刷新後的新 token
    expect(allCleared(res)).toBe(true);
  });

  it("沒有任何 cookie → 仍回 200 並下清除指令,不呼叫 Supabase", async () => {
    const h = await makeAuthHarness();

    const res = await logout(h);

    expect(res.status).toBe(200);
    expect(allCleared(res)).toBe(true);
    expect(h.supabase.calls).toEqual([]);
  });

  it("Supabase 登出失敗(網路 / 上游)→ 仍清除 cookie 並回 200:不能讓使用者卡在登入狀態", async () => {
    const h = await makeAuthHarness();
    const jar = await loginJar(h);
    h.supabase.failMode = "network";

    const res = await logout(h, jar);

    expect(res.status).toBe(200);
    expect(allCleared(res)).toBe(true);
  });

  it("偽造的 access token → 不會拿它去呼叫 Supabase,但 cookie 仍被清除", async () => {
    const h = await makeAuthHarness();

    const res = await logout(h, { [AT]: unsignedToken(h.clock.seconds()), [MODE]: "default" });

    expect(signOuts(h)).toEqual([]);
    expect(allCleared(res)).toBe(true);
  });

  it("公用電腦模式同樣清除並登出", async () => {
    const h = await makeAuthHarness();
    const jar = await loginJar(h, true);

    const res = await logout(h, jar);

    expect(allCleared(res)).toBe(true);
    expect(signOuts(h)).toHaveLength(1);
  });

  it("需要 CSRF 標頭:缺少時 403,且不會登出(防止他站用圖片 / 表單把你登出或探測登入狀態)", async () => {
    const h = await makeAuthHarness();
    const jar = await loginJar(h);

    const res = await h.call("POST", "/api/auth/logout", { cookies: jar, headers: { "X-KB-CSRF": "0" } });

    expect(res.status).toBe(403);
    expect(signOuts(h)).toEqual([]);
  });
});
