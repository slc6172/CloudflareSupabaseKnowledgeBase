// 認證測試輔助:現場產生金鑰、簽發各種 JWT、提供假 JWKS 與假時鐘。不使用任何真實金鑰。
import { SignJWT, exportJWK, type JWK } from "jose";

export const SUPABASE_URL = "https://abcdefgh.supabase.co";
export const ISSUER = `${SUPABASE_URL}/auth/v1`;
export const OWNER_ID = "11111111-1111-4111-8111-111111111111";
export const OTHER_ID = "22222222-2222-4222-8222-222222222222";

export interface TestKey {
  kid: string;
  alg: "ES256" | "RS256";
  privateKey: CryptoKey;
  publicJwk: JWK;
}

export async function makeKey(kid: string, alg: "ES256" | "RS256" = "ES256"): Promise<TestKey> {
  const pair = (await crypto.subtle.generateKey(
    alg === "ES256"
      ? { name: "ECDSA", namedCurve: "P-256" }
      : { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const publicJwk = { ...(await exportJWK(pair.publicKey)), kid, alg, use: "sig" };
  return { kid, alg, privateKey: pair.privateKey, publicJwk };
}

/** 假時鐘(毫秒)。 */
export function makeClock(startSeconds = 1_800_000_000) {
  let nowMs = startSeconds * 1000;
  return {
    now: () => nowMs,
    seconds: () => Math.floor(nowMs / 1000),
    advance: (seconds: number) => void (nowMs += seconds * 1000),
  };
}

export interface MintOptions {
  key: TestKey;
  nowSeconds: number;
  sub?: string;
  role?: string;
  iss?: string;
  aud?: string;
  expiresInSeconds?: number;
  iatSeconds?: number;
  omitExp?: boolean;
}

export async function mintToken(o: MintOptions): Promise<string> {
  const iat = o.iatSeconds ?? o.nowSeconds;
  const jwt = new SignJWT({ role: o.role ?? "authenticated", session_id: "sess-1" })
    .setProtectedHeader({ alg: o.key.alg, kid: o.key.kid })
    .setSubject(o.sub ?? OWNER_ID)
    .setIssuer(o.iss ?? ISSUER)
    .setAudience(o.aud ?? "authenticated")
    .setIssuedAt(iat);
  if (!o.omitExp) jwt.setExpirationTime(iat + (o.expiresInSeconds ?? 3600));
  return jwt.sign(o.key.privateKey);
}

/** 假的 JWKS 端點:可隨時換內容、可讓它失敗,並記錄被呼叫幾次。 */
export function makeJwksFetch(initial: TestKey[]) {
  const state = { keys: initial, calls: 0, fail: false };
  const impl = (async (input: RequestInfo | URL) => {
    state.calls++;
    if (!String(input).endsWith("/auth/v1/.well-known/jwks.json")) return new Response("not found", { status: 404 });
    if (state.fail) throw new TypeError("jwks down");
    return Response.json({ keys: state.keys.map((k) => k.publicJwk) });
  }) as typeof fetch;
  return { state, impl };
}

const b64url = (data: string) => btoa(data).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

/** 沒有簽章的 alg:none 令牌。 */
export function unsignedToken(nowSeconds: number, sub = OWNER_ID): string {
  const header = b64url(JSON.stringify({ alg: "none", typ: "JWT" }));
  const payload = b64url(
    JSON.stringify({ sub, role: "authenticated", iss: ISSUER, aud: "authenticated", iat: nowSeconds, exp: nowSeconds + 3600 }),
  );
  return `${header}.${payload}.`;
}

/** 演算法混淆攻擊:以「公鑰內容」當 HMAC 密鑰簽出 HS256 令牌。 */
export async function hs256ForgedWithPublicKey(key: TestKey, nowSeconds: number, sub = OWNER_ID): Promise<string> {
  const secret = new TextEncoder().encode(JSON.stringify(key.publicJwk));
  return new SignJWT({ role: "authenticated" })
    .setProtectedHeader({ alg: "HS256", kid: key.kid })
    .setSubject(sub)
    .setIssuer(ISSUER)
    .setAudience("authenticated")
    .setIssuedAt(nowSeconds)
    .setExpirationTime(nowSeconds + 3600)
    .sign(secret);
}
