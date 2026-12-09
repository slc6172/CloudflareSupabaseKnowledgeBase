import { beforeAll, describe, expect, it } from "vitest";
import { createJwtVerifier } from "../../src/worker/supabase/jwt.ts";
import {
  ISSUER,
  OWNER_ID,
  SUPABASE_URL,
  hs256ForgedWithPublicKey,
  makeClock,
  makeJwksFetch,
  makeKey,
  mintToken,
  unsignedToken,
  type TestKey,
} from "./helpers/auth.ts";

let keyA: TestKey;
let keyB: TestKey;
let rsaKey: TestKey;
beforeAll(async () => {
  keyA = await makeKey("kid-a");
  keyB = await makeKey("kid-b");
  rsaKey = await makeKey("kid-rsa", "RS256");
});

function setup(keys: TestKey[]) {
  const clock = makeClock();
  const jwks = makeJwksFetch(keys);
  const verifier = createJwtVerifier({
    jwksUrl: `${SUPABASE_URL}/auth/v1/.well-known/jwks.json`,
    issuer: ISSUER,
    audience: "authenticated",
    fetch: jwks.impl,
    now: clock.now,
  });
  return { clock, jwks, verifier };
}

describe("createJwtVerifier", () => {
  it("有效的 ES256 令牌 → ok,回傳 sub / role / exp / iat", async () => {
    const { clock, verifier } = setup([keyA]);
    const token = await mintToken({ key: keyA, nowSeconds: clock.seconds() });

    const result = await verifier.verify(token);

    expect(result).toEqual({
      ok: true,
      claims: { sub: OWNER_ID, role: "authenticated", exp: clock.seconds() + 3600, iat: clock.seconds() },
    });
  });

  it("RS256(Supabase 另一種非對稱選項)也可驗證", async () => {
    const { clock, verifier } = setup([rsaKey]);

    expect((await verifier.verify(await mintToken({ key: rsaKey, nowSeconds: clock.seconds() }))).ok).toBe(true);
  });

  it("過期 → expired(以注入的時鐘判斷,不是系統時間)", async () => {
    const { clock, verifier } = setup([keyA]);
    const token = await mintToken({ key: keyA, nowSeconds: clock.seconds(), expiresInSeconds: 60 });
    clock.advance(61);

    expect(await verifier.verify(token)).toEqual({ ok: false, reason: "expired" });
  });

  it.each([
    ["issuer 不對", { iss: "https://evil.example/auth/v1" }],
    ["audience 不對", { aud: "service" }],
    ["role 不是 authenticated(例如匿名金鑰換來的令牌)", { role: "anon" }],
    ["沒有 exp", { omitExp: true }],
  ])("%s → invalid", async (_name, overrides) => {
    const { clock, verifier } = setup([keyA]);
    const token = await mintToken({ key: keyA, nowSeconds: clock.seconds(), ...overrides });

    expect(await verifier.verify(token)).toEqual({ ok: false, reason: "invalid" });
  });

  it("亂碼、空字串、缺段落 → invalid,不丟例外", async () => {
    const { verifier } = setup([keyA]);
    for (const bad of ["", "abc", "a.b", "a.b.c", "....", " ".repeat(10)]) {
      expect(await verifier.verify(bad)).toEqual({ ok: false, reason: "invalid" });
    }
  });

  it("alg: none 的無簽章令牌 → invalid", async () => {
    const { clock, verifier } = setup([keyA]);

    expect(await verifier.verify(unsignedToken(clock.seconds()))).toEqual({ ok: false, reason: "invalid" });
  });

  it("演算法混淆:用公鑰內容當 HS256 密鑰偽造的令牌 → invalid", async () => {
    const { clock, verifier } = setup([keyA]);

    expect(await verifier.verify(await hs256ForgedWithPublicKey(keyA, clock.seconds()))).toEqual({ ok: false, reason: "invalid" });
  });

  it("用不在 JWKS 內的金鑰簽的令牌 → invalid", async () => {
    const { clock, verifier } = setup([keyA]);

    expect(await verifier.verify(await mintToken({ key: keyB, nowSeconds: clock.seconds() }))).toEqual({ ok: false, reason: "invalid" });
  });
});

describe("JWKS 快取與金鑰輪替", () => {
  it("連續驗證多個令牌只抓一次 JWKS", async () => {
    const { clock, jwks, verifier } = setup([keyA]);
    for (let i = 0; i < 3; i++) await verifier.verify(await mintToken({ key: keyA, nowSeconds: clock.seconds() }));

    expect(jwks.state.calls).toBe(1);
  });

  it("輪替:遇到未知 kid 且冷卻期已過 → 重新抓 JWKS,新金鑰簽的令牌即可通過", async () => {
    const { clock, jwks, verifier } = setup([keyA]);
    await verifier.verify(await mintToken({ key: keyA, nowSeconds: clock.seconds() })); // 填快取
    jwks.state.keys = [keyA, keyB]; // Supabase 輪替:新增 key B
    clock.advance(60);

    expect((await verifier.verify(await mintToken({ key: keyB, nowSeconds: clock.seconds() }))).ok).toBe(true);
    expect(jwks.state.calls).toBe(2);
  });

  it("未知 kid 的重新抓取有冷卻:攻擊者連送亂 kid 不會打爆 Supabase", async () => {
    const { clock, jwks, verifier } = setup([keyA]);
    await verifier.verify(await mintToken({ key: keyA, nowSeconds: clock.seconds() }));
    const callsAfterWarmup = jwks.state.calls;

    for (let i = 0; i < 10; i++) {
      await verifier.verify(await mintToken({ key: keyB, nowSeconds: clock.seconds() }));
    }

    expect(jwks.state.calls - callsAfterWarmup).toBeLessThanOrEqual(1);
  });

  it("沒有任何快取且 JWKS 抓不到 → jwks_unavailable(fail closed,不放行)", async () => {
    const { clock, jwks, verifier } = setup([keyA]);
    jwks.state.fail = true;

    expect(await verifier.verify(await mintToken({ key: keyA, nowSeconds: clock.seconds() }))).toEqual({
      ok: false,
      reason: "jwks_unavailable",
    });
  });

  it("已有快取時,即使之後 JWKS 暫時抓不到,已知金鑰簽的令牌仍可驗證(不因上游抖動而全面登出)", async () => {
    const { clock, jwks, verifier } = setup([keyA]);
    await verifier.verify(await mintToken({ key: keyA, nowSeconds: clock.seconds() }));
    jwks.state.fail = true;
    clock.advance(3600); // 快取已過期,重抓會失敗

    expect((await verifier.verify(await mintToken({ key: keyA, nowSeconds: clock.seconds() }))).ok).toBe(true);
  });
});
