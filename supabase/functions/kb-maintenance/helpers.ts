// 測試輔助(只給 *_test.ts 用,不會被 index.ts 引入、不會部署)。只用 Web 標準 API,Node 與 Deno 都能跑。
import type { Deps } from "./handler.ts";

export const SUPABASE_URL = "https://abcdefgh.supabase.co";
export const ISSUER = `${SUPABASE_URL}/auth/v1`;
export const JWKS_URL = `${ISSUER}/.well-known/jwks.json`;
export const OWNER_ID = "11111111-1111-4111-8111-111111111111";
export const OTHER_ID = "22222222-2222-4222-8222-222222222222";
// 測試用的假密鑰(執行時拼接,避免密鑰掃描器誤判);真的值只存在 Supabase 的函式密鑰設定
export const SECRET_KEY = ["sb", "secret", "test_only_not_a_real_key_0123456789"].join("_");
export const NOW_MS = 1_800_000_000_000;
export const NOW_S = NOW_MS / 1000;

const enc = new TextEncoder();
export const b64url = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const json = (v: unknown) => b64url(enc.encode(JSON.stringify(v)));

export interface TestKey {
  kid: string;
  alg: "ES256" | "RS256";
  privateKey: CryptoKey;
  publicJwk: JsonWebKey & { kid: string; alg: string; use: string };
}

export async function makeKey(kid: string, alg: "ES256" | "RS256" = "ES256"): Promise<TestKey> {
  const pair =
    alg === "ES256"
      ? await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])
      : await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const publicJwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid, alg, use: "sig" };
  return { kid, alg, privateKey: pair.privateKey, publicJwk };
}

export interface Claims {
  iss?: string;
  aud?: string | string[];
  sub?: string;
  role?: string;
  iat?: number;
  exp?: number;
  [key: string]: unknown;
}

export const goodClaims = (over: Claims = {}): Claims => ({ iss: ISSUER, aud: "authenticated", sub: OWNER_ID, role: "authenticated", iat: NOW_S - 60, exp: NOW_S + 3600, ...over });

/** 以指定金鑰簽出令牌;headerOver 可改 alg / kid 等標頭(用來做攻擊測試) */
export async function mintToken(key: TestKey, claims: Claims = goodClaims(), headerOver: Record<string, unknown> = {}): Promise<string> {
  const header = { alg: key.alg, typ: "JWT", kid: key.kid, ...headerOver };
  const data = `${json(header)}.${json(claims)}`;
  const params = key.alg === "ES256" ? { name: "ECDSA", hash: "SHA-256" } : { name: "RSASSA-PKCS1-v1_5" };
  const signature = new Uint8Array(await crypto.subtle.sign(params, key.privateKey, enc.encode(data)));
  return `${data}.${b64url(signature)}`;
}

export const unsignedToken = (claims: Claims = goodClaims()): string => `${json({ alg: "none", typ: "JWT" })}.${json(claims)}.`;

/** 演算法混淆:以公鑰內容當 HMAC 密鑰簽 HS256 */
export async function hs256ForgedWithPublicKey(key: TestKey, claims: Claims = goodClaims()): Promise<string> {
  const data = `${json({ alg: "HS256", typ: "JWT", kid: key.kid })}.${json(claims)}`;
  const hmac = await crypto.subtle.importKey("raw", enc.encode(JSON.stringify(key.publicJwk)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `${data}.${b64url(new Uint8Array(await crypto.subtle.sign("HMAC", hmac, enc.encode(data))))}`;
}

export interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: string | null;
}
export type Route = (call: Call) => Response | Promise<Response>;

/** 假的上游:JWKS + 自訂路由(依「方法 網址前綴」比對);記錄每個呼叫 */
export function makeFetch(options: { keys: TestKey[]; routes?: Array<[string, Route]>; jwks?: string }) {
  const jwksUrl = options.jwks ?? JWKS_URL;
  const calls: Call[] = [];
  const state = { keys: options.keys, jwksDown: false };
  const routes = options.routes ?? [];
  const impl = (async (input: Request | URL | string, init?: RequestInit) => {
    const request = new Request(input as RequestInfo, init);
    const call: Call = { url: request.url, method: request.method, headers: request.headers, body: request.method === "GET" || request.method === "HEAD" ? null : await request.text() };
    calls.push(call);
    if (call.url === jwksUrl) {
      if (state.jwksDown) throw new TypeError("network down");
      return new Response(JSON.stringify({ keys: state.keys.map((k) => k.publicJwk) }), { status: 200, headers: { "content-type": "application/json" } });
    }
    for (const [pattern, route] of routes) {
      const [method, prefix] = pattern.split(" ");
      if (call.method === method && call.url.startsWith(prefix!)) return route(call);
    }
    return new Response(JSON.stringify({ message: `unrouted ${call.method} ${call.url}` }), { status: 599 });
  }) as typeof fetch;
  return { impl, calls, state };
}

export function makeDeps(over: { fetch: typeof fetch; now?: () => number; env?: Partial<Deps["env"]>; logs?: Array<Record<string, unknown>> }): Deps {
  return {
    env: { supabaseUrl: SUPABASE_URL, ownerUserId: OWNER_ID, secretKey: SECRET_KEY, graceMinutes: 60, ...over.env },
    fetch: over.fetch,
    now: over.now ?? (() => NOW_MS),
    log: (entry) => void over.logs?.push(entry),
  };
}

export const ARTICLE_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const ARTICLE_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
export const ARTICLE_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
export const objectId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
/** 距離測試的「現在」多久以前(分鐘) */
export const ago = (minutes: number): string => new Date(NOW_MS - minutes * 60_000).toISOString();

export interface FakeObject {
  path: string;
  createdAt: string | null;
}

/** 假的 Storage(列舉 / 刪除)與假的 PostgREST(attachments 比對):記錄每個呼叫,並可注入失敗 */
export function makeBackend(options: { objects: FakeObject[]; rows: string[] }) {
  const state = {
    objects: [...options.objects],
    rows: new Set(options.rows),
    deleted: [] as string[][],
    listCalls: [] as Array<{ prefix: string; limit: number; offset: number }>,
    failStorageList: false,
    failDb: false,
    failDelete: false,
    badListShape: false,
    /** 刪除回應只回報這麼多個(模擬「有些物件已經不存在」);undefined = 全部 */
    deleteReturnsOnly: undefined as number | undefined,
    badDeleteShape: false,
    failDeleteAfterBatches: undefined as number | undefined,
  };
  const base = `${SUPABASE_URL}`;
  const routes: Array<[string, Route]> = [
    [
      `POST ${base}/storage/v1/object/list/attachments`,
      (c) => {
        const { prefix, limit, offset } = JSON.parse(c.body ?? "{}") as { prefix: string; limit: number; offset: number };
        state.listCalls.push({ prefix, limit, offset });
        if (state.failStorageList) return new Response(JSON.stringify({ message: "internal secret detail" }), { status: 500 });
        if (state.badListShape) return new Response(JSON.stringify({ not: "an array" }), { status: 200 });
        let entries: Array<{ name: string; id: string | null; created_at: string | null }>;
        if (prefix === "") {
          const folders = [...new Set(state.objects.filter((o) => o.path.includes("/")).map((o) => o.path.split("/")[0]!))].sort();
          const rootFiles = state.objects.filter((o) => !o.path.includes("/")).map((o) => ({ name: o.path, id: "root-file", created_at: o.createdAt }));
          entries = [...folders.map((name) => ({ name, id: null, created_at: null })), ...rootFiles];
        } else {
          entries = state.objects
            .filter((o) => o.path.startsWith(`${prefix}/`))
            .map((o) => ({ name: o.path.slice(prefix.length + 1), id: "file-id", created_at: o.createdAt }))
            .sort((a, b) => (a.name < b.name ? -1 : 1));
        }
        return new Response(JSON.stringify(entries.slice(offset, offset + limit)), { status: 200, headers: { "content-type": "application/json" } });
      },
    ],
    [
      `GET ${base}/rest/v1/attachments`,
      (c) => {
        if (state.failDb) return new Response(JSON.stringify({ message: "db secret detail" }), { status: 500 });
        const filter = new URL(c.url).searchParams.get("storage_path") ?? "";
        const asked = [...filter.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
        return new Response(JSON.stringify(asked.filter((p) => state.rows.has(p)).map((storage_path) => ({ storage_path }))), { status: 200, headers: { "content-type": "application/json" } });
      },
    ],
    [
      `DELETE ${base}/storage/v1/object/attachments`,
      (c) => {
        const { prefixes } = JSON.parse(c.body ?? "{}") as { prefixes: string[] };
        if (state.failDelete || (state.failDeleteAfterBatches !== undefined && state.deleted.length >= state.failDeleteAfterBatches)) return new Response("nope secret detail", { status: 500 });
        if (state.badDeleteShape) return new Response(JSON.stringify({ not: "an array" }), { status: 200 });
        state.deleted.push(prefixes);
        state.objects = state.objects.filter((o) => !prefixes.includes(o.path));
        const reported = state.deleteReturnsOnly === undefined ? prefixes : prefixes.slice(0, state.deleteReturnsOnly);
        return new Response(JSON.stringify(reported.map((name) => ({ name }))), { status: 200, headers: { "content-type": "application/json" } });
      },
    ],
  ];
  return { routes, state };
}

export const call = (deps: Deps, handle: (request: Request, deps: Deps) => Promise<Response>, init: { method?: string; token?: string | null; body?: unknown; headers?: Record<string, string> } = {}) =>
  handle(
    new Request("https://abcdefgh.supabase.co/functions/v1/kb-maintenance", {
      method: init.method ?? "POST",
      headers: { "content-type": "application/json", ...(init.token === null || init.token === undefined ? {} : { authorization: `Bearer ${init.token}` }), ...init.headers },
      body: init.method === "GET" ? undefined : JSON.stringify(init.body ?? {}),
    }),
    deps,
  );
