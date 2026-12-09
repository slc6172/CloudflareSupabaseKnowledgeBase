import { ApiError, type Api } from "./api.ts";
import { capacitySection, type CapacityLevel } from "./admin-capacity.ts";
import { defaultDownload, maintenanceRows } from "./admin-maintenance.ts";
import { el } from "./dom.ts";

// 用量與健康頁(擁有者專用;由 app 動態載入,不計入初始路由體積)。
// - 全是觀測資料:計數來自 Limiter DO(盡力而為),Limiter 不可用時伺服器回 200 並把計數設成 null,這裡一律顯示「—」(不是 0)。
// - 所有值以文字節點呈現,不經任何 HTML 解析;不信任回應形狀(不合格就整份丟掉,畫一半比錯誤訊息更危險)。
// - 過期回應守衛:每次載入遞增該容器的世代;晚到的回應(成功或失敗)不能蓋掉新畫面。
export interface AdminDeps {
  api: Pick<Api, "get" | "post" | "postForBlob">;
  /** 二次確認(預設 window.confirm) */
  confirm?: (message: string) => boolean;
  /** 把 Blob 存成檔案(預設以 <a download> 觸發) */
  download?: (blob: Blob, filename: string) => void;
  /** 不是擁有者時整頁導向登入 */
  goToLogin: () => void;
  isOwner: () => Promise<boolean>;
}

const EVENT_LABELS: Array<[string, string]> = [
  ["csrf_rejected", "CSRF 被拒"],
  ["jwt_invalid", "令牌無效"],
  ["login_failed", "登入失敗"],
  ["login_locked", "登入被鎖定"],
  ["auth_upstream_error", "認證服務錯誤"],
  ["rate_limited", "被限流"],
  ["quota_exhausted", "額度用完"],
  ["challenge_required", "要求人機驗證"],
  ["turnstile_failed", "人機驗證失敗"],
  ["upload_rejected", "上傳被拒"],
];

const LIMIT_LABELS: Record<string, string> = {
  anonEmbedDailyCap: "匿名每日嵌入上限(全站)",
  anonIpEmbedPerMinute: "匿名每分鐘嵌入上限(每 IP)",
  geminiModel: "AI 問答模型",
  keepaliveIntervalDays: "保活間隔(天)",
  loginFailureWindowMinutes: "登入失敗計算視窗(分鐘)",
  loginTurnstileAfterFailures: "登入失敗幾次後要求人機驗證",
  ownerEmbedDailySoftLimit: "擁有者每日嵌入軟上限",
  publicCacheTtlSeconds: "公開資料快取(秒)",
  queryMaxChars: "查詢長度上限(字)",
  queryVectorCacheTtlSeconds: "查詢向量快取(秒)",
  ragExcerptMaxChars: "AI 問答每篇節錄字數上限",
  ragHistoryMaxChars: "AI 問答歷史總字數上限",
  ragMatchCount: "AI 問答最多取幾篇文章",
  sessionDefaultDays: "工作階段時效(天)",
  sessionShortMinutes: "公用電腦模式時效(分鐘)",
  turnstileAfterIpEmbedsPerMinute: "每 IP 每分鐘嵌入幾次後要求人機驗證",
  turnstilePassMinutes: "人機驗證通行有效時間(分鐘)",
};

const WARNING_MESSAGES: Record<string, string> = {
  limiter_unavailable: "計數服務(Limiter)目前無法使用,下方的計數無法顯示。",
  owner_embed_near_limit: "擁有者今日嵌入次數已達軟上限的 80%。",
  neurons_near_limit: "Workers AI 的估計用量已達免費額度的 80%。",
  keepalive_failed: "上次保活失敗。",
  keepalive_overdue: "保活已逾期:距離上次成功已超過設定的間隔。",
};

const DASH = "—";
const generations = new WeakMap<HTMLElement, number>();
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const numOrNull = (v: unknown): v is number | null => v === null || (typeof v === "number" && Number.isFinite(v));
// 筆數:非負整數或 null(取不到)
const countOrNull = (v: unknown): v is number | null => v === null || (typeof v === "number" && Number.isInteger(v) && v >= 0);
const strOrNull = (v: unknown): v is string | null => v === null || typeof v === "string";

interface Usage {
  day: string;
  limiterAvailable: boolean;
  embed: { anonToday: number | null; anonCap: number; ownerToday: number | null; ownerSoftLimit: number };
  neurons: { estimated: number | null; freeAllocation: number; percent: number | null };
  events: Map<string, number | null>;
  ai: { model: string; asksToday: number | null };
  keepalive: { intervalDays: number; lastSuccessAt: string | null; ok: boolean | null; reason: string | null; nextDueAt: string | null };
  reindex: { pending: number | null };
  limits: Array<[string, string | number]>;
  warnings: string[];
}

function parseUsage(data: unknown): Usage | null {
  if (!isObj(data)) return null;
  const { day, limiter, embed, neurons, events, ai, keepalive, reindex, limits, warnings } = data;
  if (typeof day !== "string" || !isObj(limiter) || typeof limiter.available !== "boolean") return null;
  if (!isObj(embed) || !numOrNull(embed.anonToday) || typeof embed.anonCap !== "number" || !numOrNull(embed.ownerToday) || typeof embed.ownerSoftLimit !== "number") return null;
  if (!isObj(neurons) || !numOrNull(neurons.estimated) || typeof neurons.freeAllocation !== "number" || !numOrNull(neurons.percent)) return null;
  if (!isObj(events)) return null;
  const eventMap = new Map<string, number | null>();
  for (const [key] of EVENT_LABELS) {
    const v = events[key];
    if (v !== undefined && !numOrNull(v)) return null;
    eventMap.set(key, v === undefined ? null : v);
  }
  if (!isObj(ai) || typeof ai.model !== "string" || !numOrNull(ai.asksToday)) return null;
  if (!isObj(keepalive) || typeof keepalive.intervalDays !== "number" || !strOrNull(keepalive.lastSuccessAt) || !strOrNull(keepalive.reason) || !strOrNull(keepalive.nextDueAt)) return null;
  if (!(keepalive.ok === null || typeof keepalive.ok === "boolean")) return null;
  if (!isObj(reindex) || !countOrNull(reindex.pending)) return null;
  if (!isObj(limits)) return null;
  const limitRows: Array<[string, string | number]> = [];
  for (const [k, v] of Object.entries(limits)) {
    if (typeof v !== "string" && typeof v !== "number") return null;
    limitRows.push([k, v]);
  }
  if (!Array.isArray(warnings) || warnings.some((w) => typeof w !== "string")) return null;
  return {
    day,
    limiterAvailable: limiter.available,
    embed: { anonToday: embed.anonToday, anonCap: embed.anonCap, ownerToday: embed.ownerToday, ownerSoftLimit: embed.ownerSoftLimit },
    neurons: { estimated: neurons.estimated, freeAllocation: neurons.freeAllocation, percent: neurons.percent },
    events: eventMap,
    ai: { model: ai.model, asksToday: ai.asksToday },
    keepalive: { intervalDays: keepalive.intervalDays, lastSuccessAt: keepalive.lastSuccessAt, ok: keepalive.ok, reason: keepalive.reason, nextDueAt: keepalive.nextDueAt },
    reindex: { pending: reindex.pending },
    limits: limitRows,
    warnings: warnings as string[],
  };
}

const n = (v: number | null) => (v === null ? DASH : String(v));
// 時間一律以 UTC 顯示(與伺服器的「每日」切換、cron 的排程一致,也不受瀏覽器時區影響)
const utc = (iso: string | null) => (iso !== null && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(iso) ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : DASH);

const row = (label: string, value: string) => el("div", { class: "admin-row" }, el("dt", {}, label), el("dd", {}, value));
const section = (id: string, title: string, ...children: Array<Node | string>) => el("section", { id, class: "admin-section" }, el("h2", {}, title), ...children);

function table(id: string, head: string[], rows: Array<{ th: string; tds: string[] }>): HTMLElement {
  const body = el("tbody", {});
  for (const r of rows) body.append(el("tr", {}, el("th", { scope: "row" }, r.th), ...r.tds.map((t) => el("td", {}, t))));
  return el("div", { class: "admin-table-wrap" }, el("table", { id, class: "admin-table" }, el("thead", {}, el("tr", {}, ...head.map((h) => el("th", { scope: "col" }, h)))), body));
}

// ---- 重建向量 ----
// 按下去後依序呼叫 POST /api/admin/reindex:每批回報 { processed, skipped, failed, pending, next },next 非 null 就帶著它當 after 繼續。
// - 不信任回應形狀(不合格就停,不猜);伺服器一直回同一個 next(沒有前進)就停,避免無限迴圈;批數另有上限。
// - 過期回應守衛:頁面被重新整理(新一代)後,舊迴圈不再送下一批,也不再碰任何舊節點。
// - 錯誤訊息(額度用完、AI 不可用、需要 schema 遷移)是伺服器給使用者的文字,以文字節點呈現。
const MAX_BATCHES = 500;

interface BatchResult {
  processed: number;
  skipped: number;
  failed: number;
  pending: number | null;
  next: string | null;
}
function parseBatch(data: unknown): BatchResult | null {
  if (!isObj(data)) return null;
  const { processed, skipped, failed, pending, next } = data;
  const count = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
  if (!count(processed) || !count(skipped) || !count(failed) || !countOrNull(pending)) return null;
  if (!(next === null || (typeof next === "string" && next !== ""))) return null;
  return { processed, skipped, failed, pending, next };
}

function reindexRows(initialPending: number | null, deps: AdminDeps, isCurrent: () => boolean): HTMLElement[] {
  const pendingNode = el("dd", { id: "admin-reindex-pending" }, n(initialPending));
  const button = el("button", { id: "admin-reindex", type: "button", class: "btn" }, "重建向量") as HTMLButtonElement;
  const status = el("p", { id: "admin-reindex-status", role: "status", class: "admin-note" }, initialPending === 0 ? "目前沒有需要重建的文章。" : "");
  let pending = initialPending;
  let running = false;
  button.disabled = pending === 0;

  const show = (message: string, isError = false) => {
    status.textContent = message;
    status.setAttribute("role", isError ? "alert" : "status");
    status.classList.toggle("form-error", isError);
  };
  const setPending = (value: number | null) => {
    pending = value;
    pendingNode.textContent = n(value);
  };
  const finish = () => {
    running = false;
    button.disabled = pending === 0;
  };

  button.addEventListener("click", () => {
    if (running) return;
    running = true;
    button.disabled = true;
    void (async () => {
      const totals = { processed: 0, skipped: 0, failed: 0 };
      const seen = new Set<string>();
      let after: string | null = null;
      show("重建中…");
      for (let batch = 0; batch < MAX_BATCHES; batch++) {
        let data: unknown;
        try {
          data = await deps.api.post("/api/admin/reindex", after === null ? {} : { after });
        } catch (error) {
          if (!isCurrent()) return;
          show(error instanceof ApiError ? error.message : "重建向量失敗,請稍後再試(已完成的文章不會重做)", true);
          return finish();
        }
        if (!isCurrent()) return; // 舊頁面:不再送下一批,也不碰舊節點
        const result = parseBatch(data);
        if (result === null) {
          show("伺服器回應的格式不正確,已停止", true);
          return finish();
        }
        totals.processed += result.processed;
        totals.skipped += result.skipped;
        totals.failed += result.failed;
        setPending(result.pending);
        if (result.next === null) {
          const failedNote = totals.failed > 0 ? `。有 ${totals.failed} 篇失敗,稍後再按一次「重建向量」重試` : "";
          show(`完成:成功 ${totals.processed} 篇、略過 ${totals.skipped} 篇、失敗 ${totals.failed} 篇${failedNote}`);
          return finish();
        }
        if (seen.has(result.next)) {
          show("伺服器的進度沒有前進,已停止(請稍後再試)", true);
          return finish();
        }
        seen.add(result.next);
        after = result.next;
        show(`重建中…已成功 ${totals.processed} 篇`);
      }
      show(`已處理 ${MAX_BATCHES} 批仍未結束,已停止;請再按一次「重建向量」繼續`, true);
      finish();
    })();
  });

  return [
    el("div", { class: "admin-row" }, el("dt", {}, "待重建向量筆數"), pendingNode),
    el("div", { class: "admin-row" }, el("dt", {}, "重建向量"), el("dd", {}, button, status)),
  ];
}

function view(u: Usage, deps: AdminDeps, isCurrent: () => boolean): HTMLElement[] {
  const pct = (v: number | null, of: number) => (v === null || of <= 0 ? "" : `(${Math.round((v * 100) / of)}%)`);
  const warnings = el("section", { id: "admin-warnings", class: "admin-section", ...(u.warnings.length > 0 ? { role: "alert" } : {}) }, el("h2", {}, "狀態警示"));
  if (u.warnings.length === 0) warnings.append(el("p", {}, "目前沒有警示。"));
  else warnings.append(el("ul", {}, ...u.warnings.map((w) => el("li", {}, WARNING_MESSAGES[w] ?? `未知的警示(${w})`))));

  // 容量區塊自己載入、自己處理失敗;達警示 / 危險時在這裡多一行(每次重新載入摘要都先清掉舊的那幾行)
  // (過期回應守衛在 capacitySection 裡:頁面換成新一代後,它不會再呼叫這個函式)
  const setCapacityWarnings = (_level: CapacityLevel, messages: string[]) => {
    warnings.querySelectorAll("li[data-source=capacity]").forEach((li) => li.remove());
    let list = warnings.querySelector("ul");
    if (messages.length > 0) {
      if (list === null) {
        warnings.querySelector("p")?.remove();
        list = el("ul", {});
        warnings.append(list);
      }
      for (const message of messages) list.append(el("li", { "data-source": "capacity" }, message));
    }
    if (list !== null && list.children.length === 0) {
      list.remove();
      warnings.append(el("p", {}, "目前沒有警示。"));
    }
    if (warnings.querySelector("li") !== null) warnings.setAttribute("role", "alert");
    else warnings.removeAttribute("role");
  };
  const capacity = capacitySection({ api: deps.api, confirm: deps.confirm ?? ((message) => window.confirm(message)) }, isCurrent, setCapacityWarnings);

  const usage = section(
    "admin-usage",
    "今日用量",
    el(
      "dl",
      {},
      row("UTC 日期", u.day),
      row("匿名嵌入(全站每日)", `${n(u.embed.anonToday)} / ${u.embed.anonCap}`),
      row("擁有者嵌入(每日軟上限)", `${n(u.embed.ownerToday)} / ${u.embed.ownerSoftLimit}${pct(u.embed.ownerToday, u.embed.ownerSoftLimit)}`),
      row("估計 Workers AI 用量(neurons)", `${n(u.neurons.estimated)} / ${u.neurons.freeAllocation}${u.neurons.percent === null ? "" : `(${u.neurons.percent}%)`}`),
      row("AI 問答", `${n(u.ai.asksToday)} 次(模型 ${u.ai.model})`),
    ),
    el("p", { class: "admin-note" }, "計數為盡力而為的觀測值;neurons 以「1 字 = 1 token」保守估計,免費額度每日 00:00 UTC 重置。"),
  );

  const k = u.keepalive;
  const result = k.ok === null ? (u.limiterAvailable ? "尚未執行" : DASH) : k.ok ? "成功" : `失敗(${k.reason ?? "未知"})`;
  const keepalive = section("admin-keepalive", "保活", el("dl", {}, row("間隔", `${k.intervalDays} 天`), row("上次結果", result), row("上次成功", utc(k.lastSuccessAt)), row("下次到期", utc(k.nextDueAt))));

  const events = section("admin-events", "安全事件(今日)", table("admin-events-table", ["事件", "代碼", "今日次數"], EVENT_LABELS.map(([key, label]) => ({ th: label, tds: [key, n(u.events.get(key) ?? null)] }))));
  const limits = section("admin-limits", "生效限額", table("admin-limits-table", ["設定", "目前值", "名稱"], u.limits.map(([key, value]) => ({ th: LIMIT_LABELS[key] ?? key, tds: [String(value), key] }))));
  const actions = section("admin-actions", "維運動作", el("dl", {}, ...reindexRows(u.reindex.pending, deps, isCurrent), ...maintenanceRows({ api: deps.api, confirm: deps.confirm ?? ((message) => window.confirm(message)), download: deps.download ?? defaultDownload }, isCurrent)));
  return [warnings, usage, capacity, keepalive, events, limits, actions];
}

export async function renderAdminPage(root: HTMLElement, deps: AdminDeps): Promise<void> {
  const generation = (generations.get(root) ?? 0) + 1;
  generations.set(root, generation);
  const isCurrent = () => generations.get(root) === generation;

  const status = el("p", { id: "admin-status", role: "status" }, "載入中…");
  const page = el("section", { id: "admin" }, el("h1", {}, "用量與健康"), status);
  root.replaceChildren(page);

  const owner = await deps.isOwner().catch(() => false);
  if (!isCurrent()) return;
  if (!owner) {
    page.replaceChildren();
    deps.goToLogin();
    return;
  }

  const refresh = el("button", { id: "admin-refresh", type: "button", class: "btn" }, "重新整理");
  refresh.addEventListener("click", () => void renderAdminPage(root, deps));
  page.insertBefore(refresh, status);

  let data: unknown;
  try {
    data = await deps.api.get("/api/admin/usage");
  } catch (error) {
    if (!isCurrent()) return;
    status.replaceWith(el("p", { id: "admin-error", role: "alert", class: "form-error" }, error instanceof ApiError ? error.message : "載入用量資料失敗,請稍後再試"));
    return;
  }
  if (!isCurrent()) return;
  const usage = parseUsage(data);
  if (usage === null) {
    status.replaceWith(el("p", { id: "admin-error", role: "alert", class: "form-error" }, "用量資料格式不正確"));
    return;
  }
  status.remove();
  page.append(...view(usage, deps, isCurrent));
}
