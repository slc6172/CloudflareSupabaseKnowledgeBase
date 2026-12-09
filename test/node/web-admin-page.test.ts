// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderAdminPage } from "../../src/web/admin-page.ts";
import { ApiError } from "../../src/web/api.ts";

const EVENTS = ["csrf_rejected", "jwt_invalid", "login_failed", "login_locked", "auth_upstream_error", "rate_limited", "quota_exhausted", "challenge_required", "turnstile_failed", "upload_rejected"];
const LIMITS = {
  anonEmbedDailyCap: 800, anonIpEmbedPerMinute: 10, geminiModel: "gemini-3.5-flash-lite", keepaliveIntervalDays: 3, loginFailureWindowMinutes: 15, loginTurnstileAfterFailures: 3, ownerEmbedDailySoftLimit: 2000,
  publicCacheTtlSeconds: 60, queryMaxChars: 200, queryVectorCacheTtlSeconds: 600, ragExcerptMaxChars: 1500, ragHistoryMaxChars: 20000, ragMatchCount: 8, sessionDefaultDays: 7, sessionShortMinutes: 30,
  turnstileAfterIpEmbedsPerMinute: 5, turnstilePassMinutes: 10,
};
const usage = (over: Record<string, unknown> = {}) => ({
  day: "2026-11-20",
  limiter: { available: true },
  embed: { anonToday: 100, anonCap: 800, ownerToday: 400, ownerSoftLimit: 2000, ownerNearLimit: false },
  neurons: { estimated: 666.5, freeAllocation: 10000, percent: 7 },
  events: { ...Object.fromEntries(EVENTS.map((e) => [e, 0])), login_failed: 3, csrf_rejected: 1 },
  ai: { model: "gemini-3.5-flash-lite", asksToday: 5 },
  keepalive: { intervalDays: 3, lastAttemptAt: "2026-11-19T03:23:00.000Z", lastSuccessAt: "2026-11-19T03:23:00.000Z", ok: true, reason: null, nextDueAt: "2026-11-22T03:23:00.000Z" },
  reindex: { pending: null },
  limits: LIMITS,
  warnings: [] as string[],
  ...over,
});

let root: HTMLElement;
beforeEach(() => {
  document.body.replaceChildren();
  root = document.createElement("div");
  document.body.append(root);
});

interface Pending {
  path: string;
  body?: unknown;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
}
function setup(owner: boolean | "throws" = true) {
  const pending: Pending[] = [];
  const get = vi.fn((path: string) => new Promise((resolve, reject) => pending.push({ path, resolve, reject })));
  const posts: Pending[] = [];
  const post = vi.fn((path: string, body?: unknown) => new Promise((resolve, reject) => posts.push({ path, body, resolve, reject })));
  const goToLogin = vi.fn();
  const isOwner = owner === "throws" ? () => Promise.reject(new Error("x")) : () => Promise.resolve(owner);
  const render = () => renderAdminPage(root, { api: { get, post } as never, goToLogin, isOwner, confirm: () => true });
  return { pending, get, posts, post, goToLogin, render };
}
const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};
const q = <T extends Element = HTMLElement>(sel: string) => root.querySelector<T>(sel);
const click = (sel: string) => q<HTMLButtonElement>(sel)!.click();
// 用量載入後還會有一個獨立的容量請求:依路徑取「用量」請求,不依到達順序
const usageRequests = (t: { pending: Array<{ path: string; resolve: (v: unknown) => void }> }) => t.pending.filter((p) => p.path === "/api/admin/usage");
const text = (sel: string) => q(sel)?.textContent ?? "";
async function loaded(data: unknown = usage(), owner: boolean | "throws" = true) {
  const t = setup(owner);
  const done = t.render();
  await flush();
  t.pending[0]!.resolve(data);
  await done;
  return t;
}

describe("身分", () => {
  it.each([[false], ["throws" as const]])("不是擁有者(isOwner = %s)→ 整頁導向登入,不發任何 API 請求,畫面沒有資料", async (owner) => {
    const t = setup(owner);
    await t.render();
    expect(t.goToLogin).toHaveBeenCalledTimes(1);
    expect(t.get).not.toHaveBeenCalled();
    expect(q("#admin")!.children).toHaveLength(0);
  });
});

describe("載入與內容", () => {
  it("載入中顯示狀態;GET /api/admin/usage;完成後標題、各區塊都在", async () => {
    const t = setup();
    const done = t.render();
    await flush();
    expect(text("#admin h1")).toBe("用量與健康");
    expect(q("#admin-status")!.textContent).toMatch(/載入中/);
    expect(t.get).toHaveBeenCalledWith("/api/admin/usage");
    t.pending[0]!.resolve(usage());
    await done;
    expect(q("#admin-status")).toBeNull();
    for (const id of ["admin-warnings", "admin-usage", "admin-keepalive", "admin-events", "admin-limits", "admin-actions"]) expect(q(`#${id}`), id).not.toBeNull();
  });

  it("沒有警示 → 「目前沒有警示」", async () => {
    await loaded();
    expect(text("#admin-warnings")).toContain("目前沒有警示");
    expect(q("#admin-warnings [role=alert]")).toBeNull();
  });

  it("警示依代碼顯示成中文訊息(每個一條);未知的代碼只顯示代碼文字", async () => {
    await loaded(usage({ warnings: ["owner_embed_near_limit", "neurons_near_limit", "keepalive_failed", "keepalive_overdue", "limiter_unavailable", "something_new"] }));
    const items = [...document.querySelectorAll("#admin-warnings li")].map((li) => li.textContent);
    expect(items).toHaveLength(6);
    expect(items[0]).toContain("擁有者今日嵌入");
    expect(items[1]).toContain("Workers AI");
    expect(items[2]).toContain("保活失敗");
    expect(items[3]).toContain("保活已逾期");
    expect(items[4]).toContain("Limiter");
    expect(items[5]).toContain("something_new");
    expect(q("#admin-warnings")!.getAttribute("role")).toBe("alert");
  });

  it("今日用量:匿名與擁有者嵌入(含百分比)、估計 neurons、AI 問答次數與模型;標示 UTC 日期", async () => {
    await loaded();
    const t = text("#admin-usage");
    expect(t).toContain("2026-11-20");
    expect(t).toContain("100 / 800");
    expect(t).toContain("400 / 2000");
    expect(t).toContain("20%"); // 400 / 2000
    expect(t).toContain("666.5");
    expect(t).toContain("10000");
    expect(t).toContain("7%");
    expect(t).toContain("5 次");
    expect(t).toContain("gemini-3.5-flash-lite");
  });

  it("保活:上次成功、上次結果、下次到期(UTC)、間隔;從沒執行過 → 「尚未執行」;失敗 → 顯示失敗類別", async () => {
    await loaded();
    const t = text("#admin-keepalive");
    expect(t).toContain("2026-11-19 03:23 UTC");
    expect(t).toContain("2026-11-22 03:23 UTC");
    expect(t).toContain("3 天");
    expect(t).toContain("成功");

    document.body.replaceChildren(); root = document.createElement("div"); document.body.append(root);
    await loaded(usage({ keepalive: { intervalDays: 3, lastAttemptAt: null, lastSuccessAt: null, ok: null, reason: null, nextDueAt: null } }));
    expect(text("#admin-keepalive")).toContain("尚未執行");

    document.body.replaceChildren(); root = document.createElement("div"); document.body.append(root);
    await loaded(usage({ keepalive: { intervalDays: 3, lastAttemptAt: "2026-11-20T03:23:00.000Z", lastSuccessAt: "2026-11-17T03:23:00.000Z", ok: false, reason: "upstream_error", nextDueAt: "2026-11-20T03:23:00.000Z" } }));
    expect(text("#admin-keepalive")).toContain("失敗");
    expect(text("#admin-keepalive")).toContain("upstream_error");
  });

  it("安全事件:十種事件各一列(中文名稱 + 今日次數),順序固定", async () => {
    await loaded();
    const rows = [...document.querySelectorAll("#admin-events tbody tr")];
    expect(rows).toHaveLength(10);
    expect(rows.map((r) => r.querySelectorAll("td")[1]!.textContent)).toEqual(["1", "0", "3", "0", "0", "0", "0", "0", "0", "0"]);
    expect(rows[0]!.querySelector("th")!.textContent).toMatch(/CSRF/);
    expect(rows[2]!.querySelector("th")!.textContent).toMatch(/登入失敗/);
  });

  it("生效限額:每個設定一列(名稱與目前值)", async () => {
    await loaded();
    const t = text("#admin-limits");
    expect(t).toContain("2000"); // ownerEmbedDailySoftLimit
    expect(t).toContain("gemini-3.5-flash-lite");
    expect(document.querySelectorAll("#admin-limits tbody tr")).toHaveLength(Object.keys(LIMITS).length);
  });

  it("維運動作區:待重建向量顯示筆數(取不到顯示「—」);清理孤立檔案與匯出附件的按鈕就位", async () => {
    await loaded(usage({ reindex: { pending: 7 } }));
    expect(text("#admin-actions")).toContain("待重建向量筆數");
    expect(text("#admin-reindex-pending")).toBe("7");
    // 附件維護的預留位置換成真的動作(清理孤立檔案、匯出附件)
    expect(text("#admin-actions")).not.toContain("尚未提供");
    expect(q<HTMLButtonElement>("#admin-sweep")).not.toBeNull();
    expect(q<HTMLButtonElement>("#admin-export")).not.toBeNull();
    expect(q<HTMLButtonElement>("#admin-sweep-delete")!.hidden).toBe(true);
    root.replaceChildren();
    await loaded(usage({ reindex: { pending: null } }));
    expect(text("#admin-reindex-pending")).toBe("—");
  });
});

describe("降級與錯誤", () => {
  it("Limiter 不可用 → 顯示警示橫幅;所有計數顯示「—」(不是 0,也不是 null 字樣)", async () => {
    await loaded(
      usage({
        limiter: { available: false },
        embed: { anonToday: null, anonCap: 800, ownerToday: null, ownerSoftLimit: 2000, ownerNearLimit: false },
        neurons: { estimated: null, freeAllocation: 10000, percent: null },
        events: Object.fromEntries(EVENTS.map((e) => [e, null])),
        ai: { model: "gemini-3.5-flash-lite", asksToday: null },
        keepalive: { intervalDays: 3, lastAttemptAt: null, lastSuccessAt: null, ok: null, reason: null, nextDueAt: null },
        warnings: ["limiter_unavailable"],
      }),
    );
    expect(text("#admin-warnings")).toContain("Limiter");
    expect(text("#admin-usage")).not.toMatch(/null|undefined|NaN/);
    expect(text("#admin-usage")).toContain("— / 800");
    const counts = [...document.querySelectorAll("#admin-events tbody tr")].map((r) => r.querySelectorAll("td")[1]!.textContent);
    expect(counts.every((c) => c === "—")).toBe(true);
    expect(text("#admin-limits")).toContain("2000"); // 生效限額照常
  });

  it("API 失敗 → 以 role=alert 顯示伺服器的訊息(只用 textContent);不畫任何區塊", async () => {
    const t = setup();
    const done = t.render();
    await flush();
    t.pending[0]!.reject(new ApiError(503, "server_misconfigured", "伺服器設定不完整"));
    await done;
    expect(q("#admin-error[role=alert]")!.textContent).toBe("伺服器設定不完整");
    expect(q("#admin-usage")).toBeNull();
    expect(q("#admin-status")).toBeNull();
  });

  it.each([
    ["不是物件", "x"],
    ["缺少 warnings", { ...usage(), warnings: undefined }],
    ["events 不是物件", usage({ events: [] })],
    ["limits 缺欄位型別", usage({ limits: "x" })],
    ["keepalive 不是物件", usage({ keepalive: null })],
  ])("回應形狀不對(%s)→ 通用錯誤訊息,不畫一半的畫面", async (_label, data) => {
    await loaded(data);
    expect(q("#admin-error[role=alert]")!.textContent).toBe("用量資料格式不正確");
    expect(q("#admin-usage")).toBeNull();
  });
});

describe("純文字與守衛", () => {
  it("資料中的標記只當文字:模型名稱含 <img> 不會變成元素", async () => {
    await loaded(usage({ ai: { model: "<img src=x onerror=alert(1)>", asksToday: 1 } }));
    expect(root.querySelector("img")).toBeNull();
    expect(text("#admin-usage")).toContain("<img src=x onerror=alert(1)>");
  });

  it("「重新整理」重新載入並更新畫面", async () => {
    const t = await loaded();
    expect(text("#admin-usage")).toContain("100 / 800");
    q<HTMLButtonElement>("#admin-refresh")!.click();
    await flush();
    expect(usageRequests(t)).toHaveLength(2);
    usageRequests(t)[1]!.resolve(usage({ embed: { anonToday: 250, anonCap: 800, ownerToday: 400, ownerSoftLimit: 2000, ownerNearLimit: false } }));
    await flush();
    expect(text("#admin-usage")).toContain("250 / 800");
  });

  it("過期回應守衛:較舊的請求晚到,不會蓋掉較新的畫面(成功與失敗都一樣)", async () => {
    const t = setup();
    const first = t.render();
    await flush();
    const second = t.render();
    await flush();
    t.pending[1]!.resolve(usage({ embed: { anonToday: 250, anonCap: 800, ownerToday: 400, ownerSoftLimit: 2000, ownerNearLimit: false } }));
    await second;
    t.pending[0]!.resolve(usage());
    await first;
    expect(text("#admin-usage")).toContain("250 / 800");

    const u = setup();
    const a = u.render();
    await flush();
    const b = u.render();
    await flush();
    u.pending[1]!.resolve(usage());
    await b;
    u.pending[0]!.reject(new ApiError(502, "x", "舊的失敗"));
    await a;
    expect(q("#admin-error")).toBeNull();
    expect(q("#admin-usage")).not.toBeNull();
  });

  it("被新一次渲染換掉的舊頁面,晚到的回應(成功或失敗)連它也不碰:舊節點上不會長出錯誤訊息或區塊", async () => {
    const t = setup();
    const first = t.render();
    await flush();
    const stalePage = root.firstElementChild!;
    const second = t.render();
    await flush();
    t.pending[1]!.resolve(usage());
    await second;

    t.pending[0]!.reject(new ApiError(502, "x", "舊的失敗"));
    await first;
    expect(stalePage.querySelector("#admin-error")).toBeNull();

    const u = setup();
    const a = u.render();
    await flush();
    const stale = root.firstElementChild!;
    const b = u.render();
    await flush();
    u.pending[1]!.resolve(usage());
    await b;
    u.pending[0]!.resolve(usage());
    await a;
    expect(stale.querySelector("#admin-usage")).toBeNull();
  });
});

describe("重建向量", () => {
  const BATCH = (over: Record<string, unknown> = {}) => ({ processed: 3, skipped: 0, failed: 0, pending: 0, next: null, ...over });
  const clickReindex = async () => {
    q<HTMLButtonElement>("#admin-reindex")!.click();
    await flush();
  };
  const status = () => text("#admin-reindex-status");

  it("回應缺少 reindex 或 pending 不是數字 / null → 整份丟掉(「用量資料格式不正確」)", async () => {
    for (const bad of [undefined, null, {}, { pending: "7" }, { pending: -1 }, { pending: 1.5 }]) {
      root.replaceChildren();
      const data = usage() as Record<string, unknown>;
      if (bad === undefined) delete data.reindex;
      else data.reindex = bad;
      await loaded(data);
      expect(text("#admin-error"), JSON.stringify(bad)).toContain("格式不正確");
      expect(q("#admin-reindex")).toBeNull();
    }
  });

  it("按下「重建向量」→ POST /api/admin/reindex { };完成後顯示成果、更新待重建筆數,按鈕恢復可按", async () => {
    const t = await loaded(usage({ reindex: { pending: 3 } }));
    await clickReindex();
    expect(t.post).toHaveBeenCalledWith("/api/admin/reindex", {});
    t.posts[0]!.resolve(BATCH());
    await flush();
    expect(status()).toContain("完成");
    expect(status()).toContain("3");
    expect(text("#admin-reindex-pending")).toBe("0");
    expect(q<HTMLButtonElement>("#admin-reindex")!.disabled).toBe(true); // 沒有待重建的了
  });

  it("多批:帶著 next 當 after 繼續;進度逐批更新;最後合計各批的成功 / 略過 / 失敗", async () => {
    const t = await loaded(usage({ reindex: { pending: 25 } }));
    await clickReindex();
    t.posts[0]!.resolve(BATCH({ processed: 20, pending: 5, next: "id-20" }));
    await flush();
    expect(t.post).toHaveBeenCalledTimes(2);
    expect(t.posts[1]!.body).toEqual({ after: "id-20" });
    expect(status()).toContain("20"); // 進行中的進度
    expect(text("#admin-reindex-pending")).toBe("5");
    t.posts[1]!.resolve(BATCH({ processed: 4, skipped: 1, failed: 0, pending: 0, next: null }));
    await flush();
    expect(status()).toContain("完成");
    expect(status()).toMatch(/成功 24/);
    expect(status()).toMatch(/略過 1/);
  });

  it("執行中按鈕停用,連點不會重複送出", async () => {
    const t = await loaded(usage({ reindex: { pending: 5 } }));
    const button = q<HTMLButtonElement>("#admin-reindex")!;
    button.click();
    await flush();
    expect(button.disabled).toBe(true);
    button.click();
    button.dispatchEvent(new MouseEvent("click"));
    await flush();
    expect(t.post).toHaveBeenCalledTimes(1);
  });

  it("有失敗 → 完成訊息標示失敗篇數並提示稍後再按一次;待重建筆數仍包含失敗的", async () => {
    const t = await loaded(usage({ reindex: { pending: 4 } }));
    await clickReindex();
    t.posts[0]!.resolve(BATCH({ processed: 3, failed: 1, pending: 1 }));
    await flush();
    expect(status()).toMatch(/失敗 1/);
    expect(status()).toContain("稍後");
    expect(text("#admin-reindex-pending")).toBe("1");
    expect(q<HTMLButtonElement>("#admin-reindex")!.disabled).toBe(false);
  });

  it("伺服器回錯誤(額度用完、AI 不可用、需要 schema 遷移)→ 顯示伺服器給的訊息(純文字,不解析 HTML),停止,按鈕恢復", async () => {
    const t = await loaded(usage({ reindex: { pending: 4 } }));
    await clickReindex();
    t.posts[0]!.reject(new ApiError(429, "embedding_quota_exceeded", "今日的向量額度已用完 <img src=x onerror=alert(1)>"));
    await flush();
    expect(q("#admin-reindex-status")!.getAttribute("role")).toBe("alert");
    expect(status()).toContain("今日的向量額度已用完");
    expect(q("#admin-reindex-status img")).toBeNull();
    expect(t.post).toHaveBeenCalledTimes(1);
    expect(q<HTMLButtonElement>("#admin-reindex")!.disabled).toBe(false);
  });

  it("非 ApiError(網路斷線)→ 通用訊息;之後可以再按(從頭取清單,已完成的不會重做)", async () => {
    const t = await loaded(usage({ reindex: { pending: 4 } }));
    await clickReindex();
    t.posts[0]!.reject(new TypeError("network"));
    await flush();
    expect(status()).toContain("失敗");
    await clickReindex();
    expect(t.post).toHaveBeenCalledTimes(2);
    expect(t.posts[1]!.body).toEqual({});
  });

  it.each([
    ["缺欄位", { processed: 1 }],
    ["next 不是字串", BATCH({ next: 5 })],
    ["processed 是負數", BATCH({ processed: -1 })],
    ["skipped 是負數", BATCH({ skipped: -1 })],
    ["failed 是小數", BATCH({ failed: 1.5 })],
    ["pending 是字串", BATCH({ pending: "0" })],
    ["不是物件", "ok"],
  ])("回應形狀不合(%s)→ 顯示格式錯誤並停止,不再送下一批", async (_label, bad) => {
    const t = await loaded(usage({ reindex: { pending: 4 } }));
    await clickReindex();
    t.posts[0]!.resolve(bad);
    await flush();
    expect(status()).toContain("格式不正確");
    expect(t.post).toHaveBeenCalledTimes(1);
  });

  it("伺服器一直回同一個 next(沒有前進)→ 偵測到就停下,不會無限迴圈", async () => {
    const t = await loaded(usage({ reindex: { pending: 40 } }));
    await clickReindex();
    t.posts[0]!.resolve(BATCH({ next: "same", pending: 30 }));
    await flush();
    t.posts[1]!.resolve(BATCH({ next: "same", pending: 30 }));
    await flush();
    expect(t.post).toHaveBeenCalledTimes(2);
    expect(status()).toContain("沒有前進");
    expect(q<HTMLButtonElement>("#admin-reindex")!.disabled).toBe(false);
  });

  it("批數上限:伺服器每次都回不同的 next(永遠說還有)→ 500 批後停下並提示可以再按一次", async () => {
    const t = await loaded(usage({ reindex: { pending: 99999 } }));
    let i = 0;
    t.post.mockImplementation(() => Promise.resolve(BATCH({ processed: 1, pending: 99999, next: `id-${++i}` })));
    await clickReindex();
    await flush();
    expect(t.post).toHaveBeenCalledTimes(500);
    expect(status()).toContain("500");
    expect(status()).toContain("再按一次");
    expect(q<HTMLButtonElement>("#admin-reindex")!.disabled).toBe(false);
  });

  it("過期回應守衛:重新整理後,舊頁面的重建迴圈不再送下一批,也不改動舊節點", async () => {
    const t = await loaded(usage({ reindex: { pending: 25 } }));
    const oldStatus = q("#admin-reindex-status")!;
    const oldPending = q("#admin-reindex-pending")!;
    await clickReindex();
    const before = [oldStatus.textContent, oldPending.textContent];
    const refresh = t.render(); // 重新整理:新一代
    await flush();
    t.posts[0]!.resolve(BATCH({ processed: 20, pending: 5, next: "id-20" })); // 舊迴圈的回應晚到
    await flush();
    expect(t.post).toHaveBeenCalledTimes(1); // 沒有第二批
    expect(oldStatus.textContent).toBe(before[0]);
    expect(oldPending.textContent).toBe(before[1]);
    usageRequests(t)[1]!.resolve(usage({ reindex: { pending: 25 } }));
    await refresh;
  });

  it("過期回應守衛:舊迴圈晚到的「錯誤」也不能改動舊節點", async () => {
    const t = await loaded(usage({ reindex: { pending: 25 } }));
    const oldStatus = q("#admin-reindex-status")!;
    await clickReindex();
    const before = oldStatus.textContent;
    const refresh = t.render();
    await flush();
    t.posts[0]!.reject(new ApiError(502, "embedding_unavailable", "AI 向量服務暫時無法使用"));
    await flush();
    expect(oldStatus.textContent).toBe(before);
    expect(oldStatus.getAttribute("role")).toBe("status");
    usageRequests(t)[1]!.resolve(usage({ reindex: { pending: 25 } }));
    await refresh;
  });

  it("待重建為 0 → 按鈕停用並說明沒有需要重建的文章;取不到筆數(—)時按鈕可按", async () => {
    await loaded(usage({ reindex: { pending: 0 } }));
    expect(q<HTMLButtonElement>("#admin-reindex")!.disabled).toBe(true);
    expect(text("#admin-actions")).toContain("沒有需要重建");
    root.replaceChildren();
    await loaded(usage({ reindex: { pending: null } }));
    expect(q<HTMLButtonElement>("#admin-reindex")!.disabled).toBe(false);
  });
});

describe("容量區塊", () => {
  const MB = 1024 * 1024;
  const capacity = (level = "ok", percent = 50) => ({
    db: { usedBytes: 250 * MB, quotaBytes: 500 * MB, percent, level, publicBytes: 40 * MB, otherBytes: 210 * MB, relations: [] },
    storage: { usedBytes: 10 * MB, quotaBytes: 1024 * MB, percent: 1, level: "ok", ready: { bytes: 10 * MB, count: 1 }, pending: { bytes: 0, count: 0 }, orphan: { bytes: 0, count: 0 } },
    thresholds: { warnPercent: 80, dangerPercent: 95 },
  });

  it("用量載入後才請求容量(獨立的第二個請求);區塊在「今日用量」之後、「保活」之前", async () => {
    const t = await loaded();
    expect(t.get.mock.calls.map((c) => c[0])).toEqual(["/api/admin/usage", "/api/admin/capacity"]);
    const ids = [...root.querySelectorAll("#admin > section")].map((n) => n.id);
    expect(ids.indexOf("admin-capacity")).toBe(ids.indexOf("admin-usage") + 1);
    expect(ids.indexOf("admin-capacity")).toBeLessThan(ids.indexOf("admin-keepalive"));
  });

  it("容量請求失敗:只有容量區塊顯示錯誤,用量頁其他區塊與「重新整理」都正常", async () => {
    const t = await loaded();
    t.pending[1]!.reject(new ApiError(502, "capacity_unavailable", "容量資料暫時無法取得"));
    await flush();
    expect(text("#admin-capacity-status")).toContain("容量資料暫時無法取得");
    expect(q("#admin-error")).toBeNull();
    expect(text("#admin-usage")).toContain("今日用量");
    expect(text("#admin-warnings")).toContain("目前沒有警示");
  });

  it("容量達警示 / 危險:狀態警示區多一行(並成為 role=alert);用量的其他警示保留", async () => {
    const t = await loaded(usage({ warnings: ["keepalive_failed"] }));
    t.pending[1]!.resolve(capacity("warn", 85));
    await flush();
    const items = [...root.querySelectorAll("#admin-warnings li")].map((li) => li.textContent);
    expect(items).toHaveLength(2);
    expect(items.join("\n")).toContain("上次保活失敗");
    expect(items.join("\n")).toContain("資料庫用量約 85%");
    expect(q("#admin-warnings")!.getAttribute("role")).toBe("alert");
  });

  it("原本沒有任何警示時:「目前沒有警示」被取代;容量正常時不加任何一行", async () => {
    const a = await loaded();
    a.pending[1]!.resolve(capacity("danger", 97));
    await flush();
    expect(text("#admin-warnings")).not.toContain("目前沒有警示");
    expect(root.querySelectorAll("#admin-warnings li")).toHaveLength(1);

    document.body.replaceChildren();
    root = document.createElement("div");
    document.body.append(root);
    const b = await loaded();
    b.pending[1]!.resolve(capacity("ok", 50));
    await flush();
    expect(text("#admin-warnings")).toContain("目前沒有警示");
    expect(root.querySelectorAll("#admin-warnings li")).toHaveLength(0);
    expect(q("#admin-warnings")!.getAttribute("role")).toBeNull();
  });

  it("重新整理(新一代):舊頁面晚到的容量回應不會把警示加到新畫面", async () => {
    const t = await loaded();
    const again = t.render();
    await flush();
    t.pending[2]!.resolve(usage());
    await again;
    t.pending[1]!.resolve(capacity("danger", 97)); // 舊一代的容量回應
    await flush();
    expect(root.querySelectorAll("#admin-warnings li")).toHaveLength(0);
  });

  it("危險等級 → 之後容量降回正常(例如刪除附件後重新載入):警示那一行被移除,恢復「目前沒有警示」", async () => {
    const t = await loaded();
    t.pending[1]!.resolve(capacity("warn", 85));
    await flush();
    expect(root.querySelectorAll("#admin-warnings li")).toHaveLength(1);
    click("#admin-capacity-scan");
    await flush();
    t.pending[2]!.resolve({ group: "file", items: [{ attachmentId: "c0000000-0000-4000-8000-000000000001", articleId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", articleTitle: "T", articleStatus: "draft", type: "pdf", fileName: "a.pdf", fileSize: MB, createdAt: "2026-11-11T00:00:00+00:00", possibleDuplicate: false }] });
    await flush();
    const box = root.querySelector<HTMLInputElement>("#admin-capacity-list input[type=checkbox]")!;
    box.checked = true;
    box.dispatchEvent(new Event("change", { bubbles: true }));
    click("#admin-capacity-delete");
    await flush();
    t.posts[0]!.resolve({ deleted: 1, notFound: 0 });
    await flush();
    t.pending[3]!.resolve(capacity("ok", 50)); // 重新載入的摘要
    await flush();
    expect(root.querySelectorAll("#admin-warnings li")).toHaveLength(0);
    expect(text("#admin-warnings")).toContain("目前沒有警示");
  });
});
