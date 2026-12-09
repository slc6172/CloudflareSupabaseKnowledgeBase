// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { capacitySection, formatBytes } from "../../src/web/admin-capacity.ts";
import { ApiError } from "../../src/web/api.ts";

// 用量頁的「容量」區塊。以文字節點呈現、不信任回應形狀、過期回應守衛、刪除前確認。
const MB = 1024 * 1024;
const A1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const A2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const F1 = "c0000000-0000-4000-8000-000000000001";
const F2 = "c0000000-0000-4000-8000-000000000002";
const F3 = "c0000000-0000-4000-8000-000000000003";

const summary = (over: Record<string, unknown> = {}) => ({
  db: {
    usedBytes: 250 * MB, quotaBytes: 500 * MB, percent: 50, level: "ok", publicBytes: 40 * MB, otherBytes: 210 * MB,
    relations: [
      { name: "article_chunks", totalBytes: 30 * MB, tableBytes: 28 * MB, indexBytes: 2 * MB },
      { name: "articles", totalBytes: 5 * MB, tableBytes: 4 * MB, indexBytes: 1 * MB },
    ],
  },
  storage: {
    usedBytes: 105 * MB, quotaBytes: 1024 * MB, percent: 10, level: "ok",
    ready: { bytes: 100 * MB, count: 12 }, pending: { bytes: 0, count: 0 }, orphan: { bytes: 5 * MB, count: 2 },
  },
  thresholds: { warnPercent: 80, dangerPercent: 95 },
  ...over,
});
const fileItem = (id: string, over: Record<string, unknown> = {}) => ({
  attachmentId: id, articleId: A1, articleTitle: "草稿文章", articleStatus: "draft", type: "pdf", fileName: `${id.slice(-1)}.pdf`,
  fileSize: 5 * MB, createdAt: "2026-11-11T00:00:00+00:00", possibleDuplicate: false, ...over,
});
const articleItem = (id: string, over: Record<string, unknown> = {}) => ({ articleId: id, articleTitle: "文章 " + id.slice(0, 2), articleStatus: "published", fileCount: 3, totalBytes: 9 * MB, ...over });

interface Pending { path: string; body?: unknown; resolve: (v: unknown) => void; reject: (e: unknown) => void }
let root: HTMLElement;
beforeEach(() => {
  document.body.replaceChildren();
  root = document.createElement("div");
  document.body.append(root);
});
const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};
const q = <T extends Element = HTMLElement>(sel: string) => root.querySelector<T>(sel);
const text = (sel: string) => q(sel)?.textContent ?? "";

function setup(over: { confirm?: (m: string) => boolean; current?: () => boolean } = {}) {
  const gets: Pending[] = [];
  const posts: Pending[] = [];
  const get = vi.fn((path: string) => new Promise((resolve, reject) => gets.push({ path, resolve, reject })));
  const post = vi.fn((path: string, body?: unknown) => new Promise((resolve, reject) => posts.push({ path, body, resolve, reject })));
  const confirm = vi.fn(over.confirm ?? (() => true));
  const levels: Array<[string, string[]]> = [];
  const section = capacitySection({ api: { get, post } as never, confirm }, over.current ?? (() => true), (level, messages) => levels.push([level, messages]));
  root.append(section);
  return { gets, posts, get, post, confirm, levels };
}
async function loaded(data: unknown = summary(), over: Parameters<typeof setup>[0] = {}) {
  const t = setup(over);
  await flush();
  t.gets[0]!.resolve(data);
  await flush();
  return t;
}
const click = (sel: string) => q<HTMLButtonElement>(sel)!.click();
const setValue = (sel: string, value: string) => {
  const node = q<HTMLSelectElement>(sel)!;
  node.value = value;
  node.dispatchEvent(new Event("change", { bubbles: true }));
};
async function scanned(items: unknown[], group = "file", over: Parameters<typeof setup>[0] = {}) {
  const t = await loaded(summary(), over);
  click("#admin-capacity-scan");
  await flush();
  t.gets[1]!.resolve({ group, items });
  await flush();
  return t;
}
const checkboxes = () => [...root.querySelectorAll<HTMLInputElement>("#admin-capacity-list input[type=checkbox]")];
const tick = (box: HTMLInputElement) => {
  box.checked = !box.checked;
  box.dispatchEvent(new Event("change", { bubbles: true }));
};

describe("摘要", () => {
  it("建立區塊就開始載入 GET /api/admin/capacity(只一次);載入中有狀態文字", async () => {
    const t = setup();
    expect(t.get).toHaveBeenCalledTimes(1);
    expect(t.get).toHaveBeenCalledWith("/api/admin/capacity");
    expect(q("section#admin-capacity")).not.toBeNull();
    expect(text("#admin-capacity-status")).toContain("載入中");
  });

  it("資料庫與 Storage:已用 / 總量 / 約百分比、等級文字、進度條;載入完成後狀態文字消失", async () => {
    await loaded();
    expect(text("#admin-capacity-db-text")).toBe("已用 250.0 MB / 總量 500.0 MB(約 50%)");
    expect(text("#admin-capacity-storage-text")).toBe("已用 105.0 MB / 總量 1.0 GB(約 10%)");
    expect(text("#admin-capacity-db-level")).toBe("正常");
    const bar = q<HTMLProgressElement>("#admin-capacity-db-bar")!;
    expect(bar.tagName).toBe("PROGRESS");
    expect(bar.getAttribute("max")).toBe("100");
    expect(bar.getAttribute("value")).toBe("50");
    expect(bar.dataset.level).toBe("ok");
    expect(q("#admin-capacity-status")).toBeNull();
    expect(text("#admin-capacity")).toContain("以 Supabase Dashboard 為準");
  });

  it.each([
    ["warn", "警示(已達總量的 80%)"],
    ["danger", "危險(已達總量的 95%)"],
  ] as const)("等級 %s → 文字標示「%s」(不只靠顏色)、進度條帶 data-level", async (level, label) => {
    await loaded(summary({ db: { ...summary().db, level, percent: level === "warn" ? 85 : 97 } }));
    expect(text("#admin-capacity-db-level")).toBe(label);
    expect(q<HTMLElement>("#admin-capacity-db-bar")!.dataset.level).toBe(level);
  });

  it("百分比超過 100 時進度條的 value 夾在 100,文字仍顯示真實百分比", async () => {
    await loaded(summary({ db: { ...summary().db, usedBytes: 600 * MB, percent: 120, level: "danger" } }));
    expect(text("#admin-capacity-db-text")).toContain("約 120%");
    expect(q("#admin-capacity-db-bar")!.getAttribute("value")).toBe("100");
  });

  it("Storage 三塊:正常附件 / 等待確認 / 孤立檔案(大小與個數);孤立檔案 > 0 時有「前往清理」連結到維運動作", async () => {
    await loaded();
    expect(text("#admin-capacity-ready")).toBe("100.0 MB(12 個)");
    expect(text("#admin-capacity-pending")).toBe("0 B(0 個)");
    expect(text("#admin-capacity-orphan")).toContain("5.0 MB(2 個)");
    const link = q<HTMLAnchorElement>("#admin-capacity-orphan-link")!;
    expect(link.getAttribute("href")).toBe("#admin-actions");
    expect(link.textContent).toBe("前往清理");
  });

  it("沒有孤立檔案時不顯示「前往清理」", async () => {
    await loaded(summary({ storage: { ...summary().storage, orphan: { bytes: 0, count: 0 } } }));
    expect(q("#admin-capacity-orphan-link")).toBeNull();
  });

  it("資料庫排行:名稱、總大小、資料表、索引;最多 10 列", async () => {
    await loaded();
    const rows = [...root.querySelectorAll("#admin-capacity-relations tbody tr")].map((tr) => [...tr.children].map((c) => c.textContent));
    expect(rows).toEqual([
      ["article_chunks", "30.0 MB", "28.0 MB", "2.0 MB"],
      ["articles", "5.0 MB", "4.0 MB", "1.0 MB"],
    ]);
    expect(text("#admin-capacity-db")).toContain("其他 schema");
  });

  it("onLevel:兩者皆正常 → 'ok' 與空訊息;有警示 / 危險 → 回報最嚴重等級與逐項訊息", async () => {
    const ok = await loaded();
    expect(ok.levels).toEqual([["ok", []]]);

    document.body.replaceChildren();
    root = document.createElement("div");
    document.body.append(root);
    const bad = await loaded(summary({ db: { ...summary().db, level: "warn", percent: 85 }, storage: { ...summary().storage, level: "danger", percent: 97 } }));
    expect(bad.levels).toHaveLength(1);
    expect(bad.levels[0]![0]).toBe("danger");
    expect(bad.levels[0]![1]).toHaveLength(2);
    expect(bad.levels[0]![1].join("\n")).toContain("資料庫");
    expect(bad.levels[0]![1].join("\n")).toContain("Storage");
  });

  it("載入失敗:只在這個區塊顯示錯誤(role=alert)與「重新載入」;數字不顯示;onLevel 不呼叫", async () => {
    const t = setup();
    await flush();
    t.gets[0]!.reject(new ApiError(502, "capacity_unavailable", "容量資料暫時無法取得"));
    await flush();
    expect(q("#admin-capacity-status")!.getAttribute("role")).toBe("alert");
    expect(text("#admin-capacity-status")).toContain("容量資料暫時無法取得");
    expect(q("#admin-capacity-db-text")).toBeNull();
    expect(t.levels).toEqual([]);

    click("#admin-capacity-retry");
    await flush();
    expect(t.get).toHaveBeenCalledTimes(2);
    t.gets[1]!.resolve(summary());
    await flush();
    expect(text("#admin-capacity-db-text")).toContain("約 50%");
    expect(q("#admin-capacity-retry")).toBeNull();
  });

  it("非 ApiError 的失敗 → 通用訊息", async () => {
    const t = setup();
    await flush();
    t.gets[0]!.reject(new Error("boom"));
    await flush();
    expect(text("#admin-capacity-status")).toContain("載入容量資料失敗");
  });

  it.each([
    ["不是物件", "nope"],
    ["缺 db", { storage: summary().storage, thresholds: summary().thresholds }],
    ["等級不在白名單", summary({ db: { ...summary().db, level: "purple" } })],
    ["百分比是字串", summary({ db: { ...summary().db, percent: "50" } })],
    ["已用量是負數", summary({ db: { ...summary().db, usedBytes: -1 } })],
    ["總量是 0", summary({ db: { ...summary().db, quotaBytes: 0 } })],
    ["relations 不是陣列", summary({ db: { ...summary().db, relations: {} } })],
    ["relations 超過 10 筆", summary({ db: { ...summary().db, relations: Array.from({ length: 11 }, (_, i) => ({ name: `t${i}`, totalBytes: 1, tableBytes: 1, indexBytes: 0 })) } })],
    ["storage 缺 orphan", summary({ storage: { ...summary().storage, orphan: undefined } })],
    ["門檻順序顛倒(警示 ≥ 危險)", summary({ thresholds: { warnPercent: 95, dangerPercent: 80 } })],
    ["警示門檻是 0", summary({ thresholds: { warnPercent: 0, dangerPercent: 95 } })],
    ["危險門檻超過 100", summary({ thresholds: { warnPercent: 80, dangerPercent: 101 } })],
    ["缺 thresholds", { db: summary().db, storage: summary().storage }],
    ["storage 的筆數不是整數", summary({ storage: { ...summary().storage, ready: { bytes: 1, count: 1.5 } } })],
  ])("回應形狀不對(%s)→ 整個區塊顯示「格式不正確」,不畫任何數字", async (_label, value) => {
    const t = await loaded(value);
    expect(text("#admin-capacity-status")).toContain("格式不正確");
    expect(q("#admin-capacity-db-text")).toBeNull();
    expect(t.levels).toEqual([]);
  });

  it("過期回應守衛:頁面已換成新一代(isCurrent = false)→ 晚到的成功 / 失敗都不碰畫面、不呼叫 onLevel", async () => {
    const t = setup({ current: () => false });
    await flush();
    t.gets[0]!.resolve(summary());
    await flush();
    expect(q("#admin-capacity-db-text")).toBeNull();
    expect(t.levels).toEqual([]);
    expect(text("#admin-capacity-status")).toContain("載入中");
  });

  it("惡意字串:關係名稱只會被當成文字,不產生任何元素", async () => {
    const evil = "<img src=x onerror=alert(1)>";
    // 名稱本身不符合資料表命名 → 後端會擋;前端也只是文字節點
    await loaded(summary({ db: { ...summary().db, relations: [{ name: evil, totalBytes: 1, tableBytes: 1, indexBytes: 0 }] } }));
    expect(root.querySelector("img")).toBeNull();
  });
});

describe("formatBytes", () => {
  it.each([
    [0, "0 B"], [1023, "1023 B"], [1024, "1.0 KB"], [MB - 1, "1024.0 KB"], [MB, "1.0 MB"], [1023 * MB, "1023.0 MB"],
    [1024 * MB - 1, "1024.0 MB"], [1024 * MB, "1.0 GB"], [Math.round(2.5 * 1024 * MB), "2.5 GB"],
  ])("%i 位元組 → %s(1024 進位;邊界上不跳級也不退級)", (bytes, expected) => {
    expect(formatBytes(bytes)).toBe(expected);
  });
});

describe("掃描大檔案", () => {
  it("按下去才請求(摘要載入時不請求清單);預設依單檔、GET ?group=file", async () => {
    const t = await loaded();
    expect(t.get).toHaveBeenCalledTimes(1);
    click("#admin-capacity-scan");
    await flush();
    expect(t.get).toHaveBeenCalledTimes(2);
    expect(t.gets[1]!.path).toBe("/api/admin/capacity/attachments?group=file");
  });

  it("篩選條件轉成查詢參數(類型、最小大小、文章狀態);沒選的不帶", async () => {
    const t = await loaded();
    setValue("#admin-capacity-type", "zip");
    setValue("#admin-capacity-min", "5");
    setValue("#admin-capacity-status-filter", "published");
    click("#admin-capacity-scan");
    await flush();
    expect(t.gets[1]!.path).toBe("/api/admin/capacity/attachments?group=file&type=zip&minMb=5&status=published");
  });

  it("單檔清單:檔名、類型、大小、所屬文章(連到 /a/<id>)與狀態、下載連結、「可能重複」標記;最多 50 筆的說明", async () => {
    await scanned([fileItem(F1), fileItem(F2, { possibleDuplicate: true, articleStatus: "published", articleId: A2, articleTitle: "已發布文章" })]);
    const items = [...root.querySelectorAll("#admin-capacity-list li")];
    expect(items).toHaveLength(2);
    expect(items[0]!.textContent).toContain("1.pdf");
    expect(items[0]!.textContent).toContain("5.0 MB");
    expect(items[0]!.textContent).toContain("草稿");
    expect(items[0]!.textContent).not.toContain("可能重複");
    expect(items[1]!.textContent).toContain("已發布");
    expect(items[1]!.textContent).toContain("可能重複");
    const link = items[1]!.querySelector<HTMLAnchorElement>("a[href^='/a/']")!;
    expect(link.getAttribute("href")).toBe(`/a/${A2}`);
    expect(link.textContent).toBe("已發布文章");
    expect(items[0]!.querySelector<HTMLAnchorElement>(`a[href='/api/attachments/${F1}/content']`)?.textContent).toBe("下載");
    expect(text("#admin-capacity-list-status")).toContain("最多");
  });

  it("惡意檔名 / 標題只被當成文字", async () => {
    await scanned([fileItem(F1, { fileName: "<img src=x onerror=alert(1)>.pdf", articleTitle: "<script>alert(1)</script>" })]);
    expect(root.querySelector("#admin-capacity-list img")).toBeNull();
    expect(root.querySelector("#admin-capacity-list script")).toBeNull();
    expect(text("#admin-capacity-list")).toContain("<script>alert(1)</script>");
  });

  it("沒有符合的檔案 → 顯示「沒有符合條件的附件」", async () => {
    await scanned([]);
    expect(text("#admin-capacity-list-status")).toContain("沒有符合條件的附件");
    expect(root.querySelectorAll("#admin-capacity-list li")).toHaveLength(0);
  });

  it("重新掃描後選取狀態重置:同一個檔案再次出現時是未勾選,刪除按鈕停用(不會刪到沒看見被勾選的東西)", async () => {
    const t = await scanned([fileItem(F1), fileItem(F2)]);
    tick(checkboxes()[0]!);
    expect(q<HTMLButtonElement>("#admin-capacity-delete")!.disabled).toBe(false);
    click("#admin-capacity-scan");
    await flush();
    t.gets[2]!.resolve({ group: "file", items: [fileItem(F1), fileItem(F2)] });
    await flush();
    expect(checkboxes().every((b) => !b.checked)).toBe(true);
    expect(q<HTMLButtonElement>("#admin-capacity-delete")!.disabled).toBe(true);
    click("#admin-capacity-delete"); // 即使繞過停用,也不能送出
    await flush();
    expect(t.post).not.toHaveBeenCalled();
    tick(checkboxes()[1]!); // 再勾另一個:只算看得到、被勾的這一個(舊的選取不會偷偷算進去)
    expect(q<HTMLButtonElement>("#admin-capacity-delete")!.textContent).toBe("刪除選取的 1 個附件(約 5.0 MB)");
  });

  it("清單失敗 → 只在清單區塊顯示錯誤(role=alert),摘要不受影響", async () => {
    const t = await loaded();
    click("#admin-capacity-scan");
    await flush();
    t.gets[1]!.reject(new ApiError(400, "bad_request", "請求內容不正確"));
    await flush();
    expect(q("#admin-capacity-list-status")!.getAttribute("role")).toBe("alert");
    expect(text("#admin-capacity-list-status")).toContain("請求內容不正確");
    expect(text("#admin-capacity-db-text")).toContain("約 50%");
  });

  it.each([
    ["不是物件", "x"],
    ["群組與請求不符", { group: "article", items: [] }],
    ["items 不是陣列", { group: "file", items: {} }],
    ["超過 50 筆", { group: "file", items: Array.from({ length: 51 }, () => fileItem(F1)) }],
    ["項目缺欄位", { group: "file", items: [{ attachmentId: F1 }] }],
    ["attachmentId 不是 UUID", { group: "file", items: [fileItem("zzz")] }],
    ["類型不在白名單", { group: "file", items: [fileItem(F1, { type: "exe" })] }],
    ["大小是負數", { group: "file", items: [fileItem(F1, { fileSize: -1 })] }],
    ["狀態不合法", { group: "file", items: [fileItem(F1, { articleStatus: "x" })] }],
  ])("清單回應形狀不對(%s)→ 整份丟掉,顯示「格式不正確」", async (_label, value) => {
    const t = await loaded();
    click("#admin-capacity-scan");
    await flush();
    t.gets[1]!.resolve(value);
    await flush();
    expect(text("#admin-capacity-list-status")).toContain("格式不正確");
    expect(root.querySelectorAll("#admin-capacity-list li")).toHaveLength(0);
  });

  it("過期回應守衛:連按兩次掃描,第一次晚到的回應不能蓋掉第二次的結果", async () => {
    const t = await loaded();
    click("#admin-capacity-scan");
    await flush();
    click("#admin-capacity-scan");
    await flush();
    t.gets[2]!.resolve({ group: "file", items: [fileItem(F2)] });
    await flush();
    t.gets[1]!.resolve({ group: "file", items: [fileItem(F1)] });
    await flush();
    expect(text("#admin-capacity-list")).toContain("2.pdf");
    expect(text("#admin-capacity-list")).not.toContain("1.pdf");
  });
});

describe("依文章", () => {
  it("切換成「依文章」→ GET ?group=article;每列顯示文章(連結)、狀態、檔案數、總大小", async () => {
    const t = await loaded();
    setValue("#admin-capacity-group", "article");
    click("#admin-capacity-scan");
    await flush();
    expect(t.gets[1]!.path).toBe("/api/admin/capacity/attachments?group=article");
    t.gets[1]!.resolve({ group: "article", items: [articleItem(A1), articleItem(A2, { articleStatus: "draft", fileCount: 1, totalBytes: 2 * MB })] });
    await flush();
    const items = [...root.querySelectorAll("#admin-capacity-list li")];
    expect(items).toHaveLength(2);
    expect(items[0]!.textContent).toContain("3 個檔案");
    expect(items[0]!.textContent).toContain("9.0 MB");
    expect(items[0]!.querySelector<HTMLAnchorElement>("a[href^='/a/']")!.getAttribute("href")).toBe(`/a/${A1}`);
    expect(items[1]!.textContent).toContain("草稿");
    expect(checkboxes()).toHaveLength(0); // 文章視圖不能直接刪
  });

  it("已限定某篇文章後再切回「依文章」→ 查詢不帶 article(文章視圖永遠是全部文章)", async () => {
    const t = await loaded();
    setValue("#admin-capacity-group", "article");
    click("#admin-capacity-scan");
    await flush();
    t.gets[1]!.resolve({ group: "article", items: [articleItem(A1)] });
    await flush();
    click("#admin-capacity-list li button");
    await flush();
    t.gets[2]!.resolve({ group: "file", items: [] });
    await flush();
    setValue("#admin-capacity-group", "article");
    click("#admin-capacity-scan");
    await flush();
    expect(t.gets[3]!.path).toBe("/api/admin/capacity/attachments?group=article");
  });

  it("「只看這篇的檔案」→ 切成單檔視圖並帶 article 參數;顯示目前只看哪篇與取消鈕;取消後回到全部", async () => {
    const t = await loaded();
    setValue("#admin-capacity-group", "article");
    click("#admin-capacity-scan");
    await flush();
    t.gets[1]!.resolve({ group: "article", items: [articleItem(A1, { articleTitle: "目標文章" })] });
    await flush();

    click("#admin-capacity-list li button");
    await flush();
    expect(t.gets[2]!.path).toBe(`/api/admin/capacity/attachments?group=file&article=${A1}`);
    expect(text("#admin-capacity-article-filter")).toContain("目標文章");
    t.gets[2]!.resolve({ group: "file", items: [fileItem(F1)] });
    await flush();
    expect(q<HTMLSelectElement>("#admin-capacity-group")!.value).toBe("file");
    expect(checkboxes()).toHaveLength(1);

    click("#admin-capacity-article-filter button");
    await flush();
    expect(t.gets[3]!.path).toBe("/api/admin/capacity/attachments?group=file");
    expect(q("#admin-capacity-article-filter")!.hidden).toBe(true);
  });
});

describe("選取與刪除", () => {
  const items = () => [
    fileItem(F1, { fileSize: 5 * MB }),
    fileItem(F2, { fileSize: 3 * MB }),
    fileItem(F3, { fileSize: 1 * MB, articleStatus: "published", articleId: A2, articleTitle: "已發布文章" }),
  ];

  it("沒有選取 → 刪除按鈕停用;勾選後顯示個數與總大小", async () => {
    await scanned(items());
    const del = q<HTMLButtonElement>("#admin-capacity-delete")!;
    expect(del.disabled).toBe(true);
    tick(checkboxes()[0]!);
    tick(checkboxes()[1]!);
    expect(del.disabled).toBe(false);
    expect(del.textContent).toBe("刪除選取的 2 個附件(約 8.0 MB)");
    tick(checkboxes()[0]!);
    expect(del.textContent).toBe("刪除選取的 1 個附件(約 3.0 MB)");
    tick(checkboxes()[1]!);
    expect(del.disabled).toBe(true);
  });

  it("選到屬於已發布文章的附件 → 出現「我知道訪客會看不到」勾選框,沒勾之前刪除按鈕仍停用;取消選取後勾選框消失", async () => {
    await scanned(items());
    const ack = q<HTMLInputElement>("#admin-capacity-ack")!;
    expect(q("#admin-capacity-ack-row")!.hidden).toBe(true);
    tick(checkboxes()[0]!); // 草稿
    expect(q("#admin-capacity-ack-row")!.hidden).toBe(true);
    expect(q<HTMLButtonElement>("#admin-capacity-delete")!.disabled).toBe(false);
    tick(checkboxes()[2]!); // 已發布
    expect(q("#admin-capacity-ack-row")!.hidden).toBe(false);
    expect(q<HTMLButtonElement>("#admin-capacity-delete")!.disabled).toBe(true);
    tick(ack);
    expect(q<HTMLButtonElement>("#admin-capacity-delete")!.disabled).toBe(false);
    tick(checkboxes()[2]!);
    expect(q("#admin-capacity-ack-row")!.hidden).toBe(true);
    expect(ack.checked).toBe(false); // 取消選取後確認被清掉:下次選到已發布仍要重新確認
  });

  it("確認畫面寫明個數、總大小、所屬文章標題、「無法復原」與「不在備份內」;按「取消」→ 不送出任何請求", async () => {
    const t = await scanned(items(), "file", { confirm: () => false });
    tick(checkboxes()[0]!);
    tick(checkboxes()[2]!);
    tick(q<HTMLInputElement>("#admin-capacity-ack")!);
    click("#admin-capacity-delete");
    await flush();
    expect(t.confirm).toHaveBeenCalledTimes(1);
    const message = t.confirm.mock.calls[0]![0];
    expect(message).toContain("2 個");
    expect(message).toContain("6.0 MB");
    expect(message).toContain("草稿文章");
    expect(message).toContain("已發布文章");
    expect(message).toContain("無法復原");
    expect(message).toContain("不在備份");
    expect(t.post).not.toHaveBeenCalled();
  });

  it("確認後 POST /api/attachments/batch/delete:ids 依勾選;只有勾了確認才帶 acknowledgePublished: true", async () => {
    const t = await scanned(items());
    tick(checkboxes()[0]!);
    tick(checkboxes()[1]!);
    click("#admin-capacity-delete");
    await flush();
    expect(t.post).toHaveBeenCalledWith("/api/attachments/batch/delete", { ids: [F1, F2] });
  });

  it("含已發布附件:POST 帶 acknowledgePublished: true", async () => {
    const t = await scanned(items());
    tick(checkboxes()[2]!);
    tick(q<HTMLInputElement>("#admin-capacity-ack")!);
    click("#admin-capacity-delete");
    await flush();
    expect(t.post).toHaveBeenCalledWith("/api/attachments/batch/delete", { ids: [F3], acknowledgePublished: true });
  });

  it("執行中停用按鈕、連按不會送兩次;成功 → 顯示結果、清除選取、重新載入摘要與清單", async () => {
    const t = await scanned(items());
    tick(checkboxes()[0]!);
    click("#admin-capacity-delete");
    click("#admin-capacity-delete");
    await flush();
    expect(t.post).toHaveBeenCalledTimes(1);
    expect(q<HTMLButtonElement>("#admin-capacity-delete")!.disabled).toBe(true);

    t.posts[0]!.resolve({ deleted: 1, notFound: 0 });
    await flush();
    expect(text("#admin-capacity-delete-status")).toContain("已刪除 1 個");
    expect(t.get.mock.calls.map((c) => c[0])).toEqual([
      "/api/admin/capacity", "/api/admin/capacity/attachments?group=file", "/api/admin/capacity", "/api/admin/capacity/attachments?group=file",
    ]);
    t.gets[2]!.resolve(summary());
    t.gets[3]!.resolve({ group: "file", items: [fileItem(F2), fileItem(F3)] });
    await flush();
    expect(checkboxes()).toHaveLength(2);
    expect(checkboxes().every((b) => !b.checked)).toBe(true);
    expect(q<HTMLButtonElement>("#admin-capacity-delete")!.disabled).toBe(true);
  });

  it("防衛:即使按鈕被繞過停用,執行中再點也不會送出第二個請求", async () => {
    const t = await scanned(items());
    tick(checkboxes()[0]!);
    click("#admin-capacity-delete");
    await flush();
    q<HTMLButtonElement>("#admin-capacity-delete")!.disabled = false;
    click("#admin-capacity-delete");
    await flush();
    expect(t.post).toHaveBeenCalledTimes(1);
  });

  it("有些附件找不到(notFound > 0)→ 結果訊息一併說明", async () => {
    const t = await scanned(items());
    tick(checkboxes()[0]!);
    click("#admin-capacity-delete");
    await flush();
    t.posts[0]!.resolve({ deleted: 0, notFound: 1 });
    await flush();
    expect(text("#admin-capacity-delete-status")).toContain("1 個已不存在");
  });

  it("伺服器拒絕(409 published_ack_required 等)→ 顯示伺服器訊息(role=alert),選取保留、可重試", async () => {
    const t = await scanned(items());
    tick(checkboxes()[0]!);
    click("#admin-capacity-delete");
    await flush();
    t.posts[0]!.reject(new ApiError(409, "published_ack_required", "其中 1 個附件屬於已發布的文章"));
    await flush();
    expect(q("#admin-capacity-delete-status")!.getAttribute("role")).toBe("alert");
    expect(text("#admin-capacity-delete-status")).toContain("其中 1 個附件屬於已發布的文章");
    expect(checkboxes()[0]!.checked).toBe(true);
    expect(q<HTMLButtonElement>("#admin-capacity-delete")!.disabled).toBe(false);
    expect(t.get).toHaveBeenCalledTimes(2); // 沒有重新載入
  });

  it("非 ApiError 的失敗 → 通用訊息;回應形狀不對 → 「格式不正確」,不重新載入", async () => {
    const t = await scanned(items());
    tick(checkboxes()[0]!);
    click("#admin-capacity-delete");
    await flush();
    t.posts[0]!.reject(new Error("boom"));
    await flush();
    expect(text("#admin-capacity-delete-status")).toContain("刪除失敗");

    click("#admin-capacity-delete");
    await flush();
    t.posts[1]!.resolve({ deleted: "1" });
    await flush();
    expect(text("#admin-capacity-delete-status")).toContain("格式不正確");
    expect(t.get).toHaveBeenCalledTimes(2);
  });

  it("過期回應守衛:刪除請求回來時頁面已換成新一代 → 不碰畫面、不重新載入", async () => {
    let current = true;
    const t = await scanned(items(), "file", { current: () => current });
    tick(checkboxes()[0]!);
    click("#admin-capacity-delete");
    await flush();
    current = false;
    t.posts[0]!.resolve({ deleted: 1, notFound: 0 });
    await flush();
    expect(text("#admin-capacity-delete-status")).not.toContain("已刪除");
    expect(t.get).toHaveBeenCalledTimes(2);
  });
});
