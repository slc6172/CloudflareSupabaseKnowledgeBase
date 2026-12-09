import { createLocalJWKSet, decodeProtectedHeader, errors, jwtVerify, type JSONWebKeySet } from "jose";

// 以 Supabase 的 JWKS 驗證使用者 access token。
// 安全重點:
// - 只允許非對稱演算法(ES256 / RS256),所以 alg: none 與「用公鑰內容當 HMAC 密鑰」的演算法混淆攻擊在驗證前就被擋掉。
// - 驗 iss、aud、exp,必須有 exp / iat / sub,且 role 必須是 authenticated。
// - JWKS 快取:TTL 內不重抓;遇到未知 kid 才重抓(金鑰輪替),且有冷卻,攻擊者連送亂 kid 打不到 Supabase。
// - 從沒成功抓過 JWKS → fail closed(jwks_unavailable);已有快取時,上游暫時抖動不會讓已知金鑰的令牌失效。
// 時間以注入的 now() 為準,測試不依賴系統時鐘。
const ALGORITHMS = ["ES256", "RS256"];
const JWKS_TTL_MS = 10 * 60 * 1000;
const UNKNOWN_KID_COOLDOWN_MS = 30 * 1000;

export interface TokenClaims {
  sub: string;
  role: string;
  exp: number;
  iat: number;
}
export type VerifyFailure = "expired" | "invalid" | "jwks_unavailable";
export type VerifyResult = { ok: true; claims: TokenClaims } | { ok: false; reason: VerifyFailure };

export interface JwtVerifier {
  verify(token: string): Promise<VerifyResult>;
}

export function createJwtVerifier(options: {
  jwksUrl: string;
  issuer: string;
  audience: string;
  fetch: typeof fetch;
  now: () => number;
}): JwtVerifier {
  let jwks: JSONWebKeySet | null = null;
  let keySet: ReturnType<typeof createLocalJWKSet> | null = null;
  let fetchedAt = 0;
  let lastAttempt = 0;
  let inflight: Promise<boolean> | null = null;

  async function refresh(): Promise<boolean> {
    if (inflight) return inflight;
    lastAttempt = options.now();
    inflight = (async () => {
      try {
        const response = await options.fetch(options.jwksUrl);
        if (!response.ok) return false;
        const body: unknown = await response.json();
        const keys = (body as { keys?: unknown } | null)?.keys;
        if (!Array.isArray(keys) || keys.some((k) => typeof k !== "object" || k === null)) return false;
        jwks = { keys: keys as JSONWebKeySet["keys"] };
        keySet = createLocalJWKSet(jwks);
        fetchedAt = options.now();
        return true;
      } catch {
        return false;
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  async function ensureKeys(kid: string | undefined): Promise<boolean> {
    const now = options.now();
    if (jwks === null) return refresh();
    if (now - fetchedAt > JWKS_TTL_MS && now - lastAttempt >= UNKNOWN_KID_COOLDOWN_MS) await refresh(); // 失敗就沿用舊快取
    const known = kid !== undefined && jwks.keys.some((k) => k.kid === kid);
    if (!known && now - lastAttempt >= UNKNOWN_KID_COOLDOWN_MS) await refresh();
    return jwks !== null;
  }

  return {
    async verify(token) {
      let header;
      try {
        header = decodeProtectedHeader(token);
      } catch {
        return { ok: false, reason: "invalid" };
      }
      if (typeof header.alg !== "string" || !ALGORITHMS.includes(header.alg)) return { ok: false, reason: "invalid" };

      if (!(await ensureKeys(typeof header.kid === "string" ? header.kid : undefined)) || keySet === null) {
        return { ok: false, reason: "jwks_unavailable" };
      }
      try {
        const { payload } = await jwtVerify(token, keySet, {
          issuer: options.issuer,
          audience: options.audience,
          algorithms: ALGORITHMS,
          currentDate: new Date(options.now()),
          requiredClaims: ["exp", "iat", "sub"],
        });
        if (
          payload.role !== "authenticated" ||
          typeof payload.sub !== "string" ||
          typeof payload.exp !== "number" ||
          typeof payload.iat !== "number"
        ) {
          return { ok: false, reason: "invalid" };
        }
        return { ok: true, claims: { sub: payload.sub, role: payload.role, exp: payload.exp, iat: payload.iat } };
      } catch (error) {
        return { ok: false, reason: error instanceof errors.JWTExpired ? "expired" : "invalid" };
      }
    },
  };
}
