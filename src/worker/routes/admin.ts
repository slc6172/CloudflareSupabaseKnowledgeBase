import { EMBEDDING_MODEL } from "../embedding/constants.ts";
import { SECURITY_EVENTS, type SecurityEvent } from "../http/log.ts";
import { json } from "../http/response.ts";
import type { Route } from "../http/router.ts";
import { errorResponse } from "../http/response.ts";
import type { KeepaliveState } from "../limiter/usage.ts";
import type { DataAuth } from "../supabase/data.ts";

// 用量與健康頁的資料(僅擁有者;存取等級由 access-list.ts 登記)。全是觀測資料:
// 計數來自 Limiter DO(盡力而為,可能少記),所以 Limiter 不可用時回 200 並標示降級,而不是 500。
const DAY_MS = 86_400_000;

// Workers AI 當日 neurons 的估計(查證:2026-11-19,Cloudflare 定價頁):bge-m3 約 1,075 neurons / 百萬輸入 token,
// 免費額度 10,000 neurons / 日(UTC 00:00 重置)。我們只有「嵌入次數」沒有 token 數,所以用保守的上界估計:
// 假設 1 字 = 1 token;匿名一次嵌入 = 一個查詢(≤ 200 字),擁有者的計數單位是段(≤ 1,500 字)。
const NEURONS_PER_MILLION_TOKENS = 1075;
const FREE_NEURONS_PER_DAY = 10_000;
const ANON_TOKENS_PER_EMBED = 200;
const OWNER_TOKENS_PER_EMBED = 1500;

// 逼近上限的警示門檻:80%(以整數運算比較,避免浮點誤差)
const NEAR_NUM = 4;
const NEAR_DEN = 5;

type Warning = "limiter_unavailable" | "owner_embed_near_limit" | "neurons_near_limit" | "keepalive_failed" | "keepalive_overdue";

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

const usage: Route = {
  method: "GET",
  path: "/api/admin/usage",
  async handler(_request, ctx) {
    const services = ctx.services;
    if (!services) return errorResponse(503, "server_misconfigured", "服務尚未設定完成");
    const { config } = services;
    // 待重建向量的文章數:以擁有者身分呼叫;取不到(失敗、非非負整數)→ null,頁面顯示「—」,不影響其他資料
    const auth: DataAuth = ctx.session ? { kind: "user", accessToken: ctx.session.accessToken } : { kind: "anon" };
    const pendingReindex = services.data
      .rpc<unknown>("count_articles_needing_reindex", { p_model: EMBEDDING_MODEL }, auth)
      .then((r) => (r.ok && typeof r.data === "number" && Number.isInteger(r.data) && r.data >= 0 ? r.data : null))
      .catch(() => null);
    const now = services.now();
    const warnings: Warning[] = [];

    const [snapshotResult, keepaliveResult] = services.usage
      ? await Promise.allSettled([services.usage.snapshot(), services.usage.getKeepalive()])
      : [{ status: "rejected" as const, reason: null }, { status: "rejected" as const, reason: null }];
    const snapshot = snapshotResult.status === "fulfilled" ? snapshotResult.value : null;
    const keepalive: KeepaliveState | null = keepaliveResult.status === "fulfilled" ? keepaliveResult.value : null;
    if (snapshot === null) warnings.push("limiter_unavailable");

    const ownerNearLimit = snapshot !== null && snapshot.ownerEmbeds * NEAR_DEN >= config.ownerEmbedDailySoftLimit * NEAR_NUM;
    if (ownerNearLimit) warnings.push("owner_embed_near_limit");

    const estimated =
      snapshot === null ? null : ((snapshot.anonEmbeds * ANON_TOKENS_PER_EMBED + snapshot.ownerEmbeds * OWNER_TOKENS_PER_EMBED) * NEURONS_PER_MILLION_TOKENS) / 1_000_000;
    if (estimated !== null && estimated * NEAR_DEN >= FREE_NEURONS_PER_DAY * NEAR_NUM) warnings.push("neurons_near_limit");

    if (keepalive !== null) {
      if (!keepalive.ok) warnings.push("keepalive_failed");
      if (keepalive.lastSuccessAt === null || now - keepalive.lastSuccessAt > (config.keepaliveIntervalDays + 1) * DAY_MS) warnings.push("keepalive_overdue");
    }

    const lastSuccessAt = keepalive?.lastSuccessAt ?? null;
    return json({
      day: new Date(now).toISOString().slice(0, 10),
      limiter: { available: snapshot !== null },
      embed: {
        anonToday: snapshot?.anonEmbeds ?? null,
        anonCap: config.anonEmbedDailyCap,
        ownerToday: snapshot?.ownerEmbeds ?? null,
        ownerSoftLimit: config.ownerEmbedDailySoftLimit,
        ownerNearLimit,
      },
      neurons: {
        estimated: estimated === null ? null : Math.round(estimated * 10) / 10,
        freeAllocation: FREE_NEURONS_PER_DAY,
        percent: estimated === null ? null : Math.round((estimated / FREE_NEURONS_PER_DAY) * 100),
      },
      events: Object.fromEntries(SECURITY_EVENTS.map((e) => [e, snapshot?.events[e as SecurityEvent] ?? null])),
      ai: { model: config.geminiModel, asksToday: snapshot?.asks ?? null },
      keepalive: {
        intervalDays: config.keepaliveIntervalDays,
        lastAttemptAt: iso(keepalive?.lastAttemptAt ?? null),
        lastSuccessAt: iso(keepalive?.lastSuccessAt ?? null),
        ok: keepalive?.ok ?? null,
        reason: keepalive?.reason ?? null,
        nextDueAt: lastSuccessAt === null ? null : iso(lastSuccessAt + config.keepaliveIntervalDays * DAY_MS),
      },
      reindex: { pending: await pendingReindex },
      // 目前生效的非機密設定(User Story 18:不必翻 wrangler.jsonc 就知道限額是多少)
      limits: {
        anonEmbedDailyCap: config.anonEmbedDailyCap,
        anonIpEmbedPerMinute: config.anonIpEmbedPerMinute,
        geminiModel: config.geminiModel,
        keepaliveIntervalDays: config.keepaliveIntervalDays,
        loginFailureWindowMinutes: config.loginFailureWindowMinutes,
        loginTurnstileAfterFailures: config.loginTurnstileAfterFailures,
        ownerEmbedDailySoftLimit: config.ownerEmbedDailySoftLimit,
        publicCacheTtlSeconds: config.publicCacheTtlSeconds,
        queryMaxChars: config.queryMaxChars,
        queryVectorCacheTtlSeconds: config.queryVectorCacheTtlSeconds,
        ragExcerptMaxChars: config.ragExcerptMaxChars,
        ragHistoryMaxChars: config.ragHistoryMaxChars,
        ragMatchCount: config.ragMatchCount,
        sessionDefaultDays: config.sessionDefaultDays,
        sessionShortMinutes: config.sessionShortMinutes,
        turnstileAfterIpEmbedsPerMinute: config.turnstileAfterIpEmbedsPerMinute,
        turnstilePassMinutes: config.turnstilePassMinutes,
      },
      warnings,
    });
  },
};

export const adminRoutes: readonly Route[] = [usage];
