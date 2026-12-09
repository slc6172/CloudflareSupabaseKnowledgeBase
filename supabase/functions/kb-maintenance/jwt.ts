// 以 Supabase 的 JWKS 驗證呼叫者的 access token(Edge Function 自己驗證:平台的 verify_jwt 在新金鑰下不能單獨認證呼叫者)。
// 只用 Web 標準 API(crypto.subtle、fetch、URL),所以 Node 與 Deno 都能跑。與 Worker 的 src/worker/supabase/jwt.ts 規則相同,
// 但部署邊界讓兩邊不能共用程式碼,所以各自一份,用同一組攻擊測試守住:
// - 只允許 ES256 / RS256:alg: none 與「以公鑰內容當 HMAC 密鑰」的演算法混淆在驗簽前就被擋掉。
// - 先驗簽章,再信任內容;驗 iss、aud、exp,必須有 iat / sub,role 必須是 authenticated。
// - JWKS 快取:TTL 內不重抓;未知 kid 才重抓(金鑰輪替),且有冷卻;從沒成功抓過 → fail closed。
const ALGORITHMS = new Set(["ES256", "RS256"]);
const JWKS_TTL_MS = 10 * 60 * 1000;
const UNKNOWN_KID_COOLDOWN_MS = 30 * 1000;

export interface TokenClaims {
  sub: string;
  exp: number;
  iat: number;
  role: string;
}
export type VerifyResult = { ok: true; claims: TokenClaims } | { ok: false; reason: "invalid" | "expired" | "jwks_unavailable" };

interface Jwk extends JsonWebKey {
  kid?: string;
  alg?: string;
}
interface Cache {
  keys: Map<string, Jwk>;
  fetchedAt: number;
  lastRefreshAttempt: number;
}

// 以 fetch 函式為鍵:正式環境用同一個全域 fetch(快取跨請求保留),測試每個案例用自己的假 fetch(互不影響)
const caches = new WeakMap<typeof fetch, Cache>();

const decoder = new TextDecoder();
function decodeSegment(segment: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(segment)) return null;
  const padded = segment.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (segment.length % 4)) % 4);
  try {
    return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}
function decodeJson(segment: string): Record<string, unknown> | null {
  const bytes = decodeSegment(segment);
  if (!bytes) return null;
  try {
    const value: unknown = JSON.parse(decoder.decode(bytes));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function createVerifier(options: { supabaseUrl: string; fetch: typeof fetch; now: () => number }) {
  const issuer = `${options.supabaseUrl.replace(/\/+$/, "")}/auth/v1`;
  const jwksUrl = `${issuer}/.well-known/jwks.json`;
  let cache = caches.get(options.fetch);
  if (!cache) {
    cache = { keys: new Map(), fetchedAt: 0, lastRefreshAttempt: 0 };
    caches.set(options.fetch, cache);
  }
  const state = cache;

  async function refresh(): Promise<boolean> {
    state.lastRefreshAttempt = options.now();
    try {
      const response = await options.fetch(jwksUrl, { headers: { accept: "application/json" } });
      if (!response.ok) return false;
      const data: unknown = await response.json();
      const list = typeof data === "object" && data !== null ? (data as { keys?: unknown }).keys : null;
      if (!Array.isArray(list)) return false;
      const next = new Map<string, Jwk>();
      for (const item of list) {
        if (typeof item === "object" && item !== null && typeof (item as Jwk).kid === "string") next.set((item as Jwk).kid as string, item as Jwk);
      }
      state.keys = next;
      state.fetchedAt = options.now();
      return true;
    } catch {
      return false;
    }
  }

  async function keyFor(kid: string | undefined): Promise<Jwk | "jwks_unavailable" | null> {
    const now = options.now();
    if (state.fetchedAt === 0 || now - state.fetchedAt > JWKS_TTL_MS) {
      if (!(await refresh()) && state.fetchedAt === 0) return "jwks_unavailable";
    }
    if (kid === undefined) return null;
    const known = state.keys.get(kid);
    if (known) return known;
    // 未知 kid:可能是金鑰輪替;冷卻內不重抓,攻擊者連送亂 kid 打不到 Supabase
    if (options.now() - state.lastRefreshAttempt >= UNKNOWN_KID_COOLDOWN_MS) await refresh();
    return state.keys.get(kid) ?? null;
  }

  async function verify(token: string): Promise<VerifyResult> {
    const parts = token.split(".");
    if (parts.length !== 3) return { ok: false, reason: "invalid" };
    const [h, p, s] = parts as [string, string, string];
    const header = decodeJson(h);
    if (!header || typeof header.alg !== "string" || !ALGORITHMS.has(header.alg) || typeof header.kid !== "string") return { ok: false, reason: "invalid" };

    const jwk = await keyFor(header.kid);
    if (jwk === "jwks_unavailable") return { ok: false, reason: "jwks_unavailable" };
    if (!jwk || (jwk.alg !== undefined && jwk.alg !== header.alg)) return { ok: false, reason: "invalid" };

    const signature = decodeSegment(s);
    if (!signature) return { ok: false, reason: "invalid" };
    try {
      const importParams = header.alg === "ES256" ? { name: "ECDSA", namedCurve: "P-256" } : { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
      const verifyParams = header.alg === "ES256" ? { name: "ECDSA", hash: "SHA-256" } : { name: "RSASSA-PKCS1-v1_5" };
      const publicKey = await crypto.subtle.importKey("jwk", jwk, importParams, false, ["verify"]);
      if (!(await crypto.subtle.verify(verifyParams, publicKey, signature, new TextEncoder().encode(`${h}.${p}`)))) return { ok: false, reason: "invalid" };
    } catch {
      return { ok: false, reason: "invalid" };
    }

    const payload = decodeJson(p);
    if (!payload) return { ok: false, reason: "invalid" };
    const audience = payload.aud;
    const audOk = audience === "authenticated" || (Array.isArray(audience) && audience.includes("authenticated"));
    if (payload.iss !== issuer || !audOk || payload.role !== "authenticated") return { ok: false, reason: "invalid" };
    if (typeof payload.sub !== "string" || payload.sub === "" || typeof payload.exp !== "number" || typeof payload.iat !== "number") return { ok: false, reason: "invalid" };
    if (payload.exp * 1000 <= options.now()) return { ok: false, reason: "expired" };
    return { ok: true, claims: { sub: payload.sub, exp: payload.exp, iat: payload.iat, role: payload.role } };
  }

  return { verify };
}
