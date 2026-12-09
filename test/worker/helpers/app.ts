// 認證整合測試輔助:真實的 routes / ACCESS_LIST / JWT 驗證器 + 假 Supabase(含 refresh token 輪替與重用容忍窗)+ 假時鐘。
import { createApp } from "../../../src/worker/app.ts";
import { ACCESS_LIST } from "../../../src/worker/access-list.ts";
import type { AppConfig } from "../../../src/worker/config.ts";
import { routes } from "../../../src/worker/routes.ts";
import { createIpHasher } from "../../../src/worker/auth/ip.ts";
import type { TurnstileExpectation, TurnstileResult, TurnstileVerifier } from "../../../src/worker/auth/turnstile.ts";
import type { Services } from "../../../src/worker/services.ts";
import { FakeData } from "../../support/fake-data.ts";
import { FakeMaintenance } from "../../support/fake-maintenance.ts";
import { FakeStorage } from "../../support/fake-storage.ts";
import { FakeEmbedder } from "../../support/fake-embedder.ts";
import { FakeGemini } from "../../support/fake-gemini.ts";
import { FakeUsage } from "../../support/fake-usage.ts";
import { FakeEmbedQuota } from "../../support/fake-embed-quota.ts";
import { createMemoryLoginThrottle } from "../../support/memory-throttle.ts";
import type { EdgeCache } from "../../../src/worker/services.ts";
import { createJwtVerifier } from "../../../src/worker/supabase/jwt.ts";
import type { AuthResult, SignOutScope, SupabaseClient } from "../../../src/worker/supabase/client.ts";
import {
  ISSUER,
  OTHER_ID,
  OWNER_ID,
  SUPABASE_URL,
  makeClock,
  makeJwksFetch,
  makeKey,
  mintToken,
  type TestKey,
} from "./auth.ts";

export const ORIGIN = "https://kb.example";
export const OWNER_EMAIL = "owner@example.com";
export const OWNER_PASSWORD = "correct-horse-battery";
export const OTHER_EMAIL = "other@example.com";
export const OTHER_PASSWORD = "other-password-123";

type Clock = ReturnType<typeof makeClock>;

export class FakeSupabase implements SupabaseClient {
  calls: Array<{ op: "signIn" | "refresh" | "signOut"; arg?: string }> = [];
  failMode: null | "network" | "upstream" = null;
  private refreshTokens = new Map<string, { userId: string; usedAt?: number }>();
  private counter = 0;
  constructor(
    private key: TestKey,
    private clock: Clock,
    private reuseWindowSeconds = 10,
  ) {}

  /** 直接為某使用者發一組 session(測試要預先登入時用,不經 signInWithPassword)。 */
  async issue(userId: string, options: { expiresInSeconds?: number } = {}): Promise<AuthResult> {
    const expiresIn = options.expiresInSeconds ?? 3600;
    const accessToken = await mintToken({ key: this.key, nowSeconds: this.clock.seconds(), sub: userId, expiresInSeconds: expiresIn });
    const refreshToken = `rt-${++this.counter}`;
    this.refreshTokens.set(refreshToken, { userId });
    return { ok: true, session: { accessToken, refreshToken, expiresIn } };
  }

  private fail(): AuthResult | null {
    if (this.failMode === "network") return { ok: false, reason: "network_error" };
    if (this.failMode === "upstream") return { ok: false, reason: "upstream_error" };
    return null;
  }

  async signInWithPassword(email: string, password: string): Promise<AuthResult> {
    this.calls.push({ op: "signIn" });
    const failed = this.fail();
    if (failed) return failed;
    if (email === OWNER_EMAIL && password === OWNER_PASSWORD) return this.issue(OWNER_ID);
    if (email === OTHER_EMAIL && password === OTHER_PASSWORD) return this.issue(OTHER_ID);
    return { ok: false, reason: "invalid_credentials" };
  }

  /** 設了就讓刷新停在這裡直到它被 resolve:模擬「上游還在處理」的時間窗,測並行請求的合併 */
  refreshGate: Promise<void> | null = null;
  async refreshSession(refreshToken: string): Promise<AuthResult> {
    this.calls.push({ op: "refresh", arg: refreshToken });
    if (this.refreshGate) await this.refreshGate;
    const failed = this.fail();
    if (failed) return failed;
    const entry = this.refreshTokens.get(refreshToken);
    if (!entry) return { ok: false, reason: "invalid_credentials" };
    if (entry.usedAt !== undefined && this.clock.seconds() - entry.usedAt > this.reuseWindowSeconds) {
      return { ok: false, reason: "invalid_credentials" }; // 超過重用容忍窗
    }
    entry.usedAt ??= this.clock.seconds();
    return this.issue(entry.userId);
  }

  async signOut(accessToken: string, scope: SignOutScope) {
    this.calls.push({ op: "signOut", arg: `${scope}:${accessToken}` });
    const failed = this.fail();
    if (failed) return { ok: false as const, reason: failed.ok ? ("upstream_error" as const) : failed.reason };
    return { ok: true as const };
  }
}

/** 假 Turnstile:令牌單次使用(與真實行為相同,重放視為 invalid)、可模擬服務故障,並記錄每次驗證的期望值。 */
export class FakeTurnstile implements TurnstileVerifier {
  calls: Array<{ token: unknown; expected: TurnstileExpectation }> = [];
  unavailable = false;
  private valid = new Set<string>();
  private used = new Set<string>();
  private counter = 0;

  /** 發一個有效的令牌(相當於使用者通過了小工具) */
  issue(): string {
    const token = `ts-token-${++this.counter}`;
    this.valid.add(token);
    return token;
  }

  async verify(token: unknown, expected: TurnstileExpectation): Promise<TurnstileResult> {
    this.calls.push({ token, expected });
    if (this.unavailable) return { ok: false, reason: "unavailable" };
    if (typeof token !== "string" || !this.valid.has(token) || this.used.has(token)) return { ok: false, reason: "invalid" };
    this.used.add(token);
    return { ok: true };
  }
}

export async function makeAuthHarness(overrides: Partial<AppConfig> = {}) {
  const clock = makeClock();
  const key = await makeKey("kid-a");
  const jwks = makeJwksFetch([key]);
  const verifier = createJwtVerifier({
    jwksUrl: `${SUPABASE_URL}/auth/v1/.well-known/jwks.json`,
    issuer: ISSUER,
    audience: "authenticated",
    fetch: jwks.impl,
    now: clock.now,
  });
  const supabase = new FakeSupabase(key, clock);
  const config: AppConfig = {
    supabaseUrl: SUPABASE_URL,
    publishableKey: "sb_publishable_test",
    ownerUserId: OWNER_ID,
    sessionDefaultDays: 7,
    sessionShortMinutes: 30,
    turnstileSiteKey: "test-site-key",
    turnstileSecretKey: "test-turnstile-secret-0123456789",
    limiterSalt: "test-limiter-salt-0123456789",
    loginTurnstileAfterFailures: 3,
    loginFailureWindowMinutes: 15,
    publicCacheTtlSeconds: 45,
    queryMaxChars: 200,
    anonIpEmbedPerMinute: 5,
    anonEmbedDailyCap: 800,
    turnstileAfterIpEmbedsPerMinute: 3,
    turnstilePassMinutes: 10,
    queryVectorCacheTtlSeconds: 60,
    ownerEmbedDailySoftLimit: 2000,
    geminiModel: "gemini-3.5-flash-lite",
    ragMatchCount: 8,
    ragExcerptMaxChars: 1500,
    ragHistoryMaxChars: 20000,
    keepaliveIntervalDays: 3,
    dbQuotaMb: 500,
    storageQuotaMb: 1024,
    ...overrides,
  };
  const turnstile = new FakeTurnstile();
  const limiter = createMemoryLoginThrottle({ windowSeconds: config.loginFailureWindowMinutes * 60, now: clock.now });
  const ipHash = createIpHasher(config.limiterSalt);
  const data = new FakeData();
  const storage = new FakeStorage();
  const maintenance = new FakeMaintenance();
  const embedder = new FakeEmbedder();
  const embedQuota = new FakeEmbedQuota();
  const gemini = new FakeGemini();
  const usage = new FakeUsage();
  // 記憶體快取(記錄 match / put),與真實的 caches.default 介面相同
  const cacheStore = new Map<string, Response>();
  const cacheLog: string[] = [];
  const cache: EdgeCache = {
    async match(request) {
      cacheLog.push(`match ${request.url}`);
      return cacheStore.get(request.url)?.clone();
    },
    async put(request, response) {
      cacheLog.push(`put ${request.url}`);
      cacheStore.set(request.url, response.clone());
    },
  };
  // 粗略限流:預設全部放行;可關閉或模擬 binding 故障
  const rateLimitState = { allow: true, throws: false, keys: [] as string[] };
  const rateLimit = async (key: string) => {
    rateLimitState.keys.push(key);
    if (rateLimitState.throws) throw new Error("rate limit binding down");
    return rateLimitState.allow;
  };
  const services: Services = { config, supabase, verifier, now: clock.now, turnstile, throttle: limiter.throttle, ipHash, data, storage, maintenance, cache, rateLimit, embedder, embedQuota, gemini, usage };
  const app = createApp(routes, ACCESS_LIST, () => ({ ok: true, services }));

  /** 預設帶上 CSRF 標頭與 Origin(瀏覽器正常發出的非 GET 請求長這樣);可用 headers 覆寫。 */
  async function call(
    method: string,
    path: string,
    init: { body?: unknown; rawBody?: string; cookies?: Record<string, string>; headers?: Record<string, string>; contentType?: string | null; ip?: string } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = { ...(init.headers ?? {}) };
    if (method !== "GET" && method !== "HEAD") {
      headers["X-KB-CSRF"] ??= "1";
      headers["Origin"] ??= ORIGIN;
    }
    if (init.ip) headers["CF-Connecting-IP"] = init.ip;
    if (init.cookies) headers["Cookie"] = Object.entries(init.cookies).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ");
    const raw = init.rawBody ?? (init.body === undefined ? undefined : JSON.stringify(init.body));
    if (raw !== undefined && init.contentType !== null) headers["Content-Type"] = init.contentType ?? "application/json";
    // 與正式環境一樣有 ExecutionContext:waitUntil 的工作(用量計數)在回傳前等它們完成,讓測試是確定的
    const background: Array<Promise<unknown>> = [];
    const response = await app(new Request(`${ORIGIN}${path}`, { method, headers, body: raw }), undefined, { waitUntil: (p: Promise<unknown>) => void background.push(p) });
    // waitUntil 的工作絕不能 reject(用量計數是盡力而為,失敗要在內部吞掉):這裡用 Promise.all,有人 reject 測試就會失敗
    await Promise.all(background);
    return response;
  }
  /** 某個 IP 目前的失敗次數(以與正式程式相同的雜湊鍵查詢) */
  const failuresFor = async (ip: string | null) => limiter.throttle.failures(await ipHash(ip));
  /** 以擁有者身分登入,回傳 cookie(名稱 → 值),可直接放進 call 的 cookies */
  async function loginCookies(publicComputer = false): Promise<Record<string, string>> {
    const res = await call("POST", "/api/auth/login", { body: { email: OWNER_EMAIL, password: OWNER_PASSWORD, publicComputer } });
    if (res.status !== 200) throw new Error(`測試用登入失敗:${res.status}`);
    return Object.fromEntries(
      Object.entries(setCookies(res)).filter(([, v]) => !cookieAttrs(v).includes("Max-Age=0")).map(([k, v]) => [k, cookieValue(v)]),
    );
  }
  return { app, call, clock, key, jwks, supabase, config, services, turnstile, throttle: limiter.throttle, throttleState: limiter.state, ipHash, failuresFor, data, storage, maintenance, embedder, embedQuota, gemini, usage, cacheStore, cacheLog, rateLimitState, loginCookies };
}

/** 取出回應的 Set-Cookie,整理成 名稱 → 完整標頭字串。 */
export function setCookies(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  for (const header of res.headers.getSetCookie()) out[header.slice(0, header.indexOf("="))] = header;
  return out;
}
export const cookieValue = (header: string) => decodeURIComponent(header.slice(header.indexOf("=") + 1, header.indexOf(";")));
export const cookieAttrs = (header: string) => header.split(";").map((p) => p.trim()).slice(1);
