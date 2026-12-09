// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../src/web/api.ts";
import { maintenanceRows } from "../../src/web/admin-maintenance.ts";

// 用量頁的「清理孤立檔案」與「匯出附件」。
// 安全原則:掃描(dry-run)絕不刪;刪除要明確的二次確認;伺服器回應不合格(形狀、或掃描卻回報有刪除)一律停止,不猜。
// 迴圈要有:無前進偵測、批數上限、過期回應守衛(重新整理後舊迴圈不再送請求、不碰舊節點)、執行中停用。
interface Pending {
  path: string;
  body?: unknown;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
}
const flush = async () => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
};
const SWEEP = (over: Record<string, unknown> = {}) => ({ dryRun: true, scanned: 40, orphans: 3, deleted: 0, inGrace: 2, unexpected: 1, next: null, ...over });
const part = (count: number, next: string | null = null) => ({ blob: new Blob([`tar-${count}`]), headers: new Headers({ "x-export-count": String(count), ...(next ? { "x-export-next": next } : {}) }) });
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

let root: HTMLElement;
beforeEach(() => {
  document.body.replaceChildren();
  root = document.createElement("div");
  document.body.append(root);
});

function setup() {
  const posts: Pending[] = [];
  const blobs: Pending[] = [];
  const post = vi.fn((path: string, body?: unknown) => new Promise((resolve, reject) => posts.push({ path, body, resolve, reject })));
  const postForBlob = vi.fn((path: string, body?: unknown) => new Promise((resolve, reject) => blobs.push({ path, body, resolve, reject })));
  const confirm = vi.fn(() => true);
  const download = vi.fn();
  let current = true;
  const dl = document.createElement("dl");
  dl.append(...maintenanceRows({ api: { post, postForBlob } as never, confirm, download }, () => current));
  root.append(dl);
  const q = <T extends HTMLElement>(sel: string) => root.querySelector(sel) as T | null;
  const text = (sel: string) => q(sel)?.textContent ?? "";
  return { posts, blobs, post, postForBlob, confirm, download, q, text, stale: () => (current = false) };
}
type Setup = ReturnType<typeof setup>;
const click = async (t: Setup, sel: string) => {
  t.q<HTMLButtonElement>(sel)!.click();
  await flush();
};

describe("清理孤立檔案:掃描(不刪)", () => {
  it("一開始:掃描按鈕可按,刪除按鈕不顯示", () => {
    const t = setup();
    expect(t.q<HTMLButtonElement>("#admin-sweep")!.disabled).toBe(false);
    expect(t.q<HTMLButtonElement>("#admin-sweep-delete")!.hidden).toBe(true);
  });

  it("按下掃描 → POST /api/admin/sweep-orphans {};完成後顯示各項數量,並出現「刪除 N 個」按鈕(尚未刪任何東西)", async () => {
    const t = setup();
    await click(t, "#admin-sweep");
    expect(t.post).toHaveBeenCalledWith("/api/admin/sweep-orphans", {});
    t.posts[0]!.resolve(SWEEP());
    await flush();
    const status = t.text("#admin-sweep-status");
    expect(status).toContain("掃描完成");
    expect(status).toContain("40");
    expect(status).toMatch(/孤立 3/);
    expect(status).toMatch(/寬限期內 2/);
    expect(status).toMatch(/異常 1/);
    const del = t.q<HTMLButtonElement>("#admin-sweep-delete")!;
    expect(del.hidden).toBe(false);
    expect(del.textContent).toContain("3");
    expect(status).toContain("尚未刪除任何東西"); // 掃描完成的畫面要明說還沒刪
    expect(t.post).toHaveBeenCalledTimes(1);
    expect(t.confirm).not.toHaveBeenCalled();
  });

  it("還沒掃描(或掃描沒有孤立檔案)時,就算用程式點擊隱藏的刪除按鈕也什麼都不會發生(不跳確認、不送請求)", async () => {
    const t = setup();
    t.q<HTMLButtonElement>("#admin-sweep-delete")!.click();
    await flush();
    expect(t.confirm).not.toHaveBeenCalled();
    expect(t.post).not.toHaveBeenCalled();
    await click(t, "#admin-sweep");
    t.posts[0]!.resolve(SWEEP({ orphans: 0 }));
    await flush();
    t.q<HTMLButtonElement>("#admin-sweep-delete")!.click();
    await flush();
    expect(t.confirm).not.toHaveBeenCalled();
    expect(t.post).toHaveBeenCalledTimes(1); // 只有那一次掃描
  });

  it("多批:帶著 next 當 cursor 繼續;數量逐批累加", async () => {
    const t = setup();
    await click(t, "#admin-sweep");
    t.posts[0]!.resolve(SWEEP({ scanned: 500, orphans: 2, inGrace: 0, unexpected: 0, next: "120" }));
    await flush();
    expect(t.posts[1]!.body).toEqual({ cursor: "120" });
    expect(t.text("#admin-sweep-status")).toContain("500");
    t.posts[1]!.resolve(SWEEP({ scanned: 100, orphans: 1, inGrace: 0, unexpected: 0, next: null }));
    await flush();
    expect(t.text("#admin-sweep-status")).toContain("600");
    expect(t.text("#admin-sweep-status")).toMatch(/孤立 3/);
    expect(t.q<HTMLButtonElement>("#admin-sweep-delete")!.textContent).toContain("3");
  });

  it("沒有孤立檔案 → 說明沒有,不顯示刪除按鈕", async () => {
    const t = setup();
    await click(t, "#admin-sweep");
    t.posts[0]!.resolve(SWEEP({ orphans: 0 }));
    await flush();
    expect(t.text("#admin-sweep-status")).toContain("沒有孤立檔案");
    expect(t.q<HTMLButtonElement>("#admin-sweep-delete")!.hidden).toBe(true);
  });

  it.each([
    ["回報 dryRun: false(掃描卻說有刪除模式)", SWEEP({ dryRun: false })],
    ["回報 deleted > 0(掃描卻說刪了東西)", SWEEP({ deleted: 1 })],
  ])("掃描的回應 %s → 視為異常並停止,不出現刪除按鈕", async (_label, bad) => {
    const t = setup();
    await click(t, "#admin-sweep");
    t.posts[0]!.resolve(bad);
    await flush();
    expect(t.text("#admin-sweep-status")).toContain("異常");
    expect(t.q("#admin-sweep-status")!.getAttribute("role")).toBe("alert");
    expect(t.q<HTMLButtonElement>("#admin-sweep-delete")!.hidden).toBe(true);
    expect(t.post).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["不是物件", "ok"],
    ["缺欄位", { dryRun: true }],
    ["orphans 是負數", SWEEP({ orphans: -1 })],
    ["scanned 是小數", SWEEP({ scanned: 1.5 })],
    ["inGrace 是字串", SWEEP({ inGrace: "1" })],
    ["next 是數字", SWEEP({ next: 5 })],
    ["next 不是數字字串", SWEEP({ next: "abc" })],
    ["next 是空字串", SWEEP({ next: "" })],
  ])("回應形狀不合(%s)→ 格式錯誤並停止", async (_label, bad) => {
    const t = setup();
    await click(t, "#admin-sweep");
    t.posts[0]!.resolve(bad);
    await flush();
    expect(t.text("#admin-sweep-status")).toContain("格式不正確");
    expect(t.post).toHaveBeenCalledTimes(1);
    expect(t.q<HTMLButtonElement>("#admin-sweep-delete")!.hidden).toBe(true);
  });

  it("伺服器的錯誤訊息只用文字節點呈現(不解析 HTML),按鈕恢復", async () => {
    const t = setup();
    await click(t, "#admin-sweep");
    t.posts[0]!.reject(new ApiError(502, "maintenance_unavailable", "清理服務暫時無法使用 <img src=x onerror=alert(1)>"));
    await flush();
    expect(t.text("#admin-sweep-status")).toContain("清理服務暫時無法使用");
    expect(t.q("#admin-sweep-status img")).toBeNull();
    expect(t.q("#admin-sweep-status")!.getAttribute("role")).toBe("alert");
    expect(t.q<HTMLButtonElement>("#admin-sweep")!.disabled).toBe(false);
  });

  it("非 ApiError(斷線)→ 通用訊息", async () => {
    const t = setup();
    await click(t, "#admin-sweep");
    t.posts[0]!.reject(new TypeError("network"));
    await flush();
    expect(t.text("#admin-sweep-status")).toContain("失敗");
  });

  it("執行中兩個按鈕都停用,連點不會重複送出", async () => {
    const t = setup();
    const scan = t.q<HTMLButtonElement>("#admin-sweep")!;
    scan.click();
    await flush();
    expect(scan.disabled).toBe(true);
    expect(t.q<HTMLButtonElement>("#admin-sweep-delete")!.disabled).toBe(true);
    scan.click();
    scan.dispatchEvent(new MouseEvent("click"));
    await flush();
    expect(t.post).toHaveBeenCalledTimes(1);
  });

  it("伺服器一直回同一個 next → 偵測沒有前進並停止", async () => {
    const t = setup();
    await click(t, "#admin-sweep");
    t.posts[0]!.resolve(SWEEP({ next: "7" }));
    await flush();
    t.posts[1]!.resolve(SWEEP({ next: "7" }));
    await flush();
    expect(t.post).toHaveBeenCalledTimes(2);
    expect(t.text("#admin-sweep-status")).toContain("沒有前進");
  });

  it("批數上限:每次都回不同的 next → 200 批後停下", async () => {
    const t = setup();
    let i = 0;
    t.post.mockImplementation(() => Promise.resolve(SWEEP({ scanned: 1, orphans: 0, inGrace: 0, unexpected: 0, next: String(++i) })));
    await click(t, "#admin-sweep");
    await flush();
    expect(t.post).toHaveBeenCalledTimes(200);
    expect(t.text("#admin-sweep-status")).toContain("200");
    expect(t.q<HTMLButtonElement>("#admin-sweep")!.disabled).toBe(false);
  });

  it("過期回應守衛:頁面重新整理後,舊迴圈不再送下一批,也不改動舊節點(成功與失敗都一樣)", async () => {
    const t = setup();
    const oldStatus = t.q("#admin-sweep-status")!;
    await click(t, "#admin-sweep");
    const before = oldStatus.textContent;
    t.stale();
    t.posts[0]!.resolve(SWEEP({ next: "5" }));
    await flush();
    expect(t.post).toHaveBeenCalledTimes(1);
    expect(oldStatus.textContent).toBe(before);

    root.replaceChildren(); // 兩組共用同一個容器:先清掉第一組,否則查詢會找到它的節點
    const t2 = setup();
    const old2 = t2.q("#admin-sweep-status")!;
    await click(t2, "#admin-sweep");
    const before2 = old2.textContent;
    t2.stale();
    t2.posts[0]!.reject(new ApiError(502, "maintenance_unavailable", "x"));
    await flush();
    expect(old2.textContent).toBe(before2);
    expect(old2.getAttribute("role")).toBe("status");
  });
});

describe("清理孤立檔案:刪除(二次確認)", () => {
  async function scanned(orphans = 3) {
    const t = setup();
    await click(t, "#admin-sweep");
    t.posts[0]!.resolve(SWEEP({ orphans }));
    await flush();
    t.post.mockClear();
    t.posts.length = 0;
    return t;
  }

  it("按「刪除」→ 先跳出確認(寫明數量與無法復原);取消 → 什麼都不送", async () => {
    const t = await scanned(3);
    t.confirm.mockReturnValue(false);
    await click(t, "#admin-sweep-delete");
    expect(t.confirm).toHaveBeenCalledTimes(1);
    const message = String((t.confirm.mock.calls[0] as unknown[])[0]);
    expect(message).toContain("3");
    expect(message).toContain("無法復原");
    expect(t.post).not.toHaveBeenCalled();
    expect(t.q<HTMLButtonElement>("#admin-sweep-delete")!.hidden).toBe(false); // 還在,可以再決定
  });

  it("確認後 → POST { confirm: true };多批用 cursor 續跑;結束後顯示實際刪除的數量並收起刪除按鈕", async () => {
    const t = await scanned(3);
    await click(t, "#admin-sweep-delete");
    expect(t.post).toHaveBeenCalledWith("/api/admin/sweep-orphans", { confirm: true });
    t.posts[0]!.resolve(SWEEP({ dryRun: false, scanned: 500, orphans: 2, deleted: 2, inGrace: 0, unexpected: 0, next: "88" }));
    await flush();
    expect(t.posts[1]!.body).toEqual({ confirm: true, cursor: "88" });
    t.posts[1]!.resolve(SWEEP({ dryRun: false, scanned: 10, orphans: 1, deleted: 1, inGrace: 0, unexpected: 0, next: null }));
    await flush();
    expect(t.text("#admin-sweep-status")).toContain("已刪除 3");
    expect(t.q<HTMLButtonElement>("#admin-sweep-delete")!.hidden).toBe(true);
    expect(t.q<HTMLButtonElement>("#admin-sweep")!.disabled).toBe(false);
  });

  it("刪除的回應若是 dryRun: true(伺服器沒有真的刪)→ 異常並停止,不聲稱已刪除", async () => {
    const t = await scanned(3);
    await click(t, "#admin-sweep-delete");
    t.posts[0]!.resolve(SWEEP({ dryRun: true, deleted: 0 }));
    await flush();
    expect(t.text("#admin-sweep-status")).toContain("異常");
    expect(t.text("#admin-sweep-status")).not.toContain("已刪除");
  });

  it("刪除中途出錯 → 顯示錯誤與已刪除的數量,刪除按鈕收起(要重新掃描才能再刪)", async () => {
    const t = await scanned(3);
    await click(t, "#admin-sweep-delete");
    t.posts[0]!.resolve(SWEEP({ dryRun: false, orphans: 2, deleted: 2, next: "88" }));
    await flush();
    t.posts[1]!.reject(new ApiError(502, "maintenance_unavailable", "清理服務暫時無法使用"));
    await flush();
    expect(t.text("#admin-sweep-status")).toContain("清理服務暫時無法使用");
    expect(t.text("#admin-sweep-status")).toContain("已刪除 2");
    expect(t.q<HTMLButtonElement>("#admin-sweep-delete")!.hidden).toBe(true);
    expect(t.q("#admin-sweep-status")!.getAttribute("role")).toBe("alert");
  });

  it("再掃描一次會重置:新的掃描結果覆蓋舊的,刪除按鈕的數量隨之更新", async () => {
    const t = await scanned(3);
    await click(t, "#admin-sweep");
    t.posts[0]!.resolve(SWEEP({ orphans: 7 }));
    await flush();
    expect(t.q<HTMLButtonElement>("#admin-sweep-delete")!.textContent).toContain("7");
  });
});

describe("匯出附件", () => {
  const status = (t: Setup) => t.text("#admin-export-status");

  it("按下 → POST(postForBlob)/api/admin/export-attachments {};每份下載成 kb-attachments-001.tar;沒有下一份就結束並說明怎麼用", async () => {
    const t = setup();
    await click(t, "#admin-export");
    expect(t.postForBlob).toHaveBeenCalledWith("/api/admin/export-attachments", {});
    const result = part(2);
    t.blobs[0]!.resolve(result);
    await flush();
    expect(t.download).toHaveBeenCalledTimes(1);
    expect(t.download).toHaveBeenCalledWith(result.blob, "kb-attachments-001.tar");
    expect(status(t)).toContain("匯出完成");
    expect(status(t)).toContain("1 份");
    expect(status(t)).toContain("2 個檔案");
    expect(t.q<HTMLButtonElement>("#admin-export")!.disabled).toBe(false);
  });

  it("多份:帶著 X-Export-Next 當 after 繼續;檔名依序編號;合計檔案數", async () => {
    const t = setup();
    await click(t, "#admin-export");
    t.blobs[0]!.resolve(part(40, uuid(40)));
    await flush();
    expect(t.blobs[1]!.body).toEqual({ after: uuid(40) });
    expect(status(t)).toContain("1 份"); // 進度
    t.blobs[1]!.resolve(part(5));
    await flush();
    expect(t.download.mock.calls.map((c) => c[1])).toEqual(["kb-attachments-001.tar", "kb-attachments-002.tar"]);
    expect(status(t)).toContain("2 份");
    expect(status(t)).toContain("45 個檔案");
  });

  it("第一份就是 0 個檔案 → 說明沒有可匯出的附件,不下載任何東西", async () => {
    const t = setup();
    await click(t, "#admin-export");
    t.blobs[0]!.resolve(part(0));
    await flush();
    expect(status(t)).toContain("沒有可匯出的附件");
    expect(t.download).not.toHaveBeenCalled();
  });

  it.each([
    ["X-Export-Count 不是整數", new Headers({ "x-export-count": "abc" })],
    ["X-Export-Count 缺", new Headers()],
    ["X-Export-Count 是負數", new Headers({ "x-export-count": "-1" })],
    ["X-Export-Next 不是 UUID", new Headers({ "x-export-count": "1", "x-export-next": "../../x" })],
  ])("回應標頭不合(%s)→ 格式錯誤並停止,該份不下載", async (_label, headers) => {
    const t = setup();
    await click(t, "#admin-export");
    t.blobs[0]!.resolve({ blob: new Blob(["x"]), headers });
    await flush();
    expect(status(t)).toContain("格式不正確");
    expect(t.download).not.toHaveBeenCalled();
    expect(t.postForBlob).toHaveBeenCalledTimes(1);
  });

  it("中途失敗 → 顯示伺服器訊息與已下載的份數(已下載的檔案保留),按鈕恢復", async () => {
    const t = setup();
    await click(t, "#admin-export");
    t.blobs[0]!.resolve(part(40, uuid(40)));
    await flush();
    t.blobs[1]!.reject(new ApiError(502, "data_unavailable", "資料服務暫時無法使用 <b>x</b>"));
    await flush();
    expect(status(t)).toContain("資料服務暫時無法使用");
    expect(status(t)).toContain("已下載 1 份");
    expect(t.q("#admin-export-status b")).toBeNull();
    expect(t.q("#admin-export-status")!.getAttribute("role")).toBe("alert");
    expect(t.q<HTMLButtonElement>("#admin-export")!.disabled).toBe(false);
  });

  it("非 ApiError(斷線)→ 通用訊息", async () => {
    const t = setup();
    await click(t, "#admin-export");
    t.blobs[0]!.reject(new TypeError("network"));
    await flush();
    expect(status(t)).toContain("失敗");
  });

  it("執行中按鈕停用,連點不會重複匯出", async () => {
    const t = setup();
    const button = t.q<HTMLButtonElement>("#admin-export")!;
    button.click();
    await flush();
    expect(button.disabled).toBe(true);
    button.click();
    button.dispatchEvent(new MouseEvent("click"));
    await flush();
    expect(t.postForBlob).toHaveBeenCalledTimes(1);
  });

  it("伺服器一直回同一個 X-Export-Next → 沒有前進,停止(已下載的保留)", async () => {
    const t = setup();
    await click(t, "#admin-export");
    t.blobs[0]!.resolve(part(40, uuid(40)));
    await flush();
    t.blobs[1]!.resolve(part(40, uuid(40)));
    await flush();
    expect(t.postForBlob).toHaveBeenCalledTimes(2);
    expect(status(t)).toContain("沒有前進");
  });

  it("份數上限:每次都回不同的 next → 200 份後停下", async () => {
    const t = setup();
    let i = 0;
    t.postForBlob.mockImplementation(() => Promise.resolve(part(1, uuid(++i))));
    await click(t, "#admin-export");
    await flush();
    expect(t.postForBlob).toHaveBeenCalledTimes(200);
    expect(status(t)).toContain("200");
  });

  it("過期回應守衛:重新整理後,舊迴圈不再下載、不再送下一份、不改動舊節點", async () => {
    const t = setup();
    const oldStatus = t.q("#admin-export-status")!;
    await click(t, "#admin-export");
    const before = oldStatus.textContent;
    t.stale();
    t.blobs[0]!.resolve(part(40, uuid(40)));
    await flush();
    expect(t.download).not.toHaveBeenCalled();
    expect(t.postForBlob).toHaveBeenCalledTimes(1);
    expect(oldStatus.textContent).toBe(before);
  });

  it("過期回應守衛:舊迴圈晚到的「錯誤」也不能改動舊節點", async () => {
    const t = setup();
    const oldStatus = t.q("#admin-export-status")!;
    await click(t, "#admin-export");
    const before = oldStatus.textContent;
    t.stale();
    t.blobs[0]!.reject(new ApiError(502, "data_unavailable", "資料服務暫時無法使用"));
    await flush();
    expect(oldStatus.textContent).toBe(before);
    expect(oldStatus.getAttribute("role")).toBe("status");
    expect(t.q<HTMLButtonElement>("#admin-export")!.disabled).toBe(true); // 舊節點維持原狀,不被「恢復」
  });

  it("匯出與清理互不影響:匯出中仍可看到清理的按鈕狀態不變", async () => {
    const t = setup();
    await click(t, "#admin-export");
    expect(t.q<HTMLButtonElement>("#admin-sweep")!.disabled).toBe(false);
  });
});
