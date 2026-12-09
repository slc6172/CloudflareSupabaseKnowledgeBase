import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL } from "../embedding/constants.ts";
import { EmbeddingError } from "../embedding/workers-ai.ts";
import { logEmbeddingError, logQueryVectorCache, logSecurityEvent } from "../http/log.ts";
import type { RequestContext } from "../http/router.ts";
import type { Services } from "../services.ts";

// 把查詢文字變成向量,並決定「現在能不能花 Workers AI 的額度」。
// 降級(degraded):
//   rate      每 IP 每分鐘硬上限、或 Limiter 不可用(額度型資源 fail closed → 關鍵字搜尋)
//   challenge 超過軟門檻而沒有通行證、令牌無效或驗證服務不可用(不放行)
//   quota     全站 / 擁有者每日上限用完,或 Workers AI 失敗(含免費額度用完;官方沒說明該錯誤的形狀,所以不細分)
// 只有「快取未命中、真的要呼叫 AI 之前」才計數;快取命中不耗任何額度。
export type Degraded = "rate" | "challenge" | "quota";
export type QueryVector = { ok: true; vector: number[] } | { ok: false; degraded: Degraded };

const hex = (buffer: ArrayBuffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");

// 快取鍵是「模型 + 查詢文字」的雜湊:鍵裡看不到查詢文字,換模型不會讀到舊向量。
async function cacheRequest(query: string): Promise<Request> {
  const digest = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${EMBEDDING_MODEL}\n${query}`)));
  return new Request(`https://query-vector.internal/v1/${digest}`);
}

const isVector = (v: unknown): v is number[] => Array.isArray(v) && v.length === EMBEDDING_DIMENSIONS && v.every((n) => typeof n === "number" && Number.isFinite(n));

async function readCache(services: Services, query: string): Promise<number[] | null> {
  const cache = services.cache;
  if (cache === null || services.config.queryVectorCacheTtlSeconds <= 0) return null;
  try {
    const hit = await cache.match(await cacheRequest(query));
    if (!hit) return null;
    const body = (await hit.json()) as { model?: unknown; vector?: unknown };
    return body.model === EMBEDDING_MODEL && isVector(body.vector) ? body.vector : null;
  } catch {
    return null; // 快取故障或內容損毀:當作沒命中
  }
}

async function writeCache(services: Services, query: string, vector: number[]): Promise<void> {
  const cache = services.cache;
  if (cache === null || services.config.queryVectorCacheTtlSeconds <= 0) return;
  try {
    await cache.put(
      await cacheRequest(query),
      new Response(JSON.stringify({ model: EMBEDDING_MODEL, vector }), {
        headers: { "content-type": "application/json", "cache-control": `public, max-age=${services.config.queryVectorCacheTtlSeconds}` },
      }),
    );
  } catch {
    // 寫入失敗:忽略
  }
}

export async function resolveQueryVector(args: { ctx: RequestContext; services: Services; request: Request; route: string; query: string }): Promise<QueryVector> {
  const { ctx, services, request, route, query } = args;
  const { config } = services;
  const cacheEnabled = services.cache !== null && config.queryVectorCacheTtlSeconds > 0;

  const cached = await readCache(services, query);
  if (cacheEnabled) logQueryVectorCache({ requestId: ctx.requestId, route, hit: cached !== null });
  if (cached) return { ok: true, vector: cached };

  // --- 額度閘門 ---
  try {
    if (ctx.session !== null) {
      // 擁有者:不受匿名的每 IP / 全站額度與 Turnstile 限制,但有自己的每日上限
      if ((await services.embedQuota.hitOwnerDaily(1)) > config.ownerEmbedDailySoftLimit) {
        logSecurityEvent({ event: "quota_exhausted", requestId: ctx.requestId, route, reason: "owner_daily" });
        return { ok: false, degraded: "quota" };
      }
    } else {
      const rawIp = request.headers.get("cf-connecting-ip")?.trim() || undefined;
      const ipKey = await services.ipHash(rawIp);
      const count = await services.embedQuota.hitIp(ipKey);
      if (count > config.anonIpEmbedPerMinute) {
        logSecurityEvent({ event: "rate_limited", requestId: ctx.requestId, route, reason: "embed_ip" });
        return { ok: false, degraded: "rate" };
      }
      if (count > config.turnstileAfterIpEmbedsPerMinute && !(await services.embedQuota.hasPass(ipKey))) {
        const token = request.headers.get("x-turnstile-token")?.trim();
        const check = token ? await services.turnstile.verify(token, { action: "search", hostname: new URL(request.url).hostname, remoteIp: rawIp }) : null;
        if (!check || !check.ok) {
          if (check === null) logSecurityEvent({ event: "challenge_required", requestId: ctx.requestId, route, reason: "no_token" });
          else logSecurityEvent({ event: "turnstile_failed", requestId: ctx.requestId, route, reason: check.reason });
          return { ok: false, degraded: "challenge" };
        }
        await services.embedQuota.grantPass(ipKey);
      }
      if ((await services.embedQuota.hitDaily()) > config.anonEmbedDailyCap) {
        logSecurityEvent({ event: "quota_exhausted", requestId: ctx.requestId, route, reason: "anon_daily" });
        return { ok: false, degraded: "quota" };
      }
    }
  } catch {
    logSecurityEvent({ event: "rate_limited", requestId: ctx.requestId, route, reason: "limiter_unavailable" });
    return { ok: false, degraded: "rate" };
  }

  // --- 嵌入 ---
  const embedder = services.embedder;
  if (!embedder) {
    logEmbeddingError({ requestId: ctx.requestId, route, reason: "not_configured" });
    return { ok: false, degraded: "quota" };
  }
  try {
    const [vector] = await embedder.embed([query]);
    if (!vector) throw new EmbeddingError("invalid_response");
    await writeCache(services, query, vector);
    return { ok: true, vector };
  } catch (error) {
    logEmbeddingError({ requestId: ctx.requestId, route, reason: error instanceof EmbeddingError ? error.kind : "unknown" });
    return { ok: false, degraded: "quota" };
  }
}
