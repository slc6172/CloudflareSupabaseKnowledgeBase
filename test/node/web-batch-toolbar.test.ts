// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Api } from "../../src/web/api.ts";
import { renderArticleItems, type Summary } from "../../src/web/article-items.ts";
import { mountBatchToolbar } from "../../src/web/batch-toolbar.ts";

const A1 = "a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1";
const A2 = "a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2";
const A3 = "a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3";
const CAT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const SUB = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const T1 = "11111111-1111-4111-8111-111111111111";
const T2 = "22222222-2222-4222-8222-222222222222";

const item = (id: string, title: string): Summary => ({ id, title, excerpt: "摘要", categoryId: null, categoryName: null, tags: [], createdAt: "2026-10-01T00:00:00+00:00" });
const ITEMS = [item(A1, "文章一"), item(A2, "文章二"), item(A3, "文章三")];

let host: HTMLElement;
beforeEach(() => {
  document.body.replaceChildren();
  host = document.createElement("div");
  document.body.append(host);
});

interface Opts {
  items?: Summary[];
  confirm?: (message: string) => boolean;
  taxonomy?: { categories?: unknown; tags?: unknown } | Error;
  post?: (path: string, body: unknown) => unknown | Promise<unknown>;
  isCurrent?: () => boolean;
}
function setup(o: Opts = {}) {
  const items = o.items ?? ITEMS;
  const get = vi.fn(async (path: string) => {
    if (o.taxonomy instanceof Error) throw o.taxonomy;
    if (path === "/api/categories") return { categories: o.taxonomy?.categories ?? [{ id: CAT, name: "程式", parentId: null }, { id: SUB, name: "前端", parentId: CAT }] };
    if (path === "/api/tags") return { tags: o.taxonomy?.tags ?? [{ id: T1, name: "react" }, { id: T2, name: "vue" }] };
    throw new Error(`unexpected ${path}`);
  });
  const post = vi.fn(async (path: string, body: unknown) => (o.post ? o.post(path, body) : { count: 0 }));
  const api = { get, post } as unknown as Api;
  const list = renderArticleItems(items, { name: "home", page: 1, category: null, tags: [] }, vi.fn());
  host.append(list);
  const confirm = vi.fn(o.confirm ?? (() => true));
  const onDone = vi.fn();
  const toolbar = mountBatchToolbar(list, items, { api, confirm, onDone, isCurrent: o.isCurrent ?? (() => true) });
  const q = <T extends HTMLElement>(sel: string) => toolbar.querySelector(sel) as T;
  const box = (id: string) => list.querySelector<HTMLInputElement>(`input.batch-select[data-id="${id}"]`)!;
  const selectAll = () => q<HTMLInputElement>("#batch-select-all");
  const settle = () => new Promise((r) => setTimeout(r, 0));
  return { api, get, post, confirm, onDone, list, toolbar, q, box, selectAll, settle };
}

describe("骨架與選取", () => {
  it("工具列緊接在列表前面,是 role=toolbar;每一篇文章前有勾選框(id 與無障礙名稱含標題)", () => {
    const t = setup();
    expect(t.list.previousElementSibling).toBe(t.toolbar);
    expect(t.toolbar.getAttribute("role")).toBe("toolbar");
    expect(t.toolbar.getAttribute("aria-label")).toBe("批次操作");
    expect([...t.list.querySelectorAll<HTMLInputElement>("input.batch-select")].map((b) => [b.dataset.id, b.getAttribute("aria-label")])).toEqual([
      [A1, "選取「文章一」"], [A2, "選取「文章二」"], [A3, "選取「文章三」"],
    ]);
    // 勾選框在各自那一篇的 li 裡
    expect(t.list.children[1]!.contains(t.box(A2))).toBe(true);
  });

  it("標題一律是文字:含 HTML 字元的標題不會變成標記", () => {
    const evil = '"><img src=x onerror=alert(1)>';
    const t = setup({ items: [item(A1, evil)] });
    expect(t.box(A1).getAttribute("aria-label")).toBe(`選取「${evil}」`);
    expect(t.toolbar.querySelector("img")).toBeNull();
    expect(t.list.querySelector("img")).toBeNull();
  });

  it("一開始:已選 0 篇、三個動作按鈕都停用、全選未勾、工具列非作用中", () => {
    const t = setup();
    expect(t.q("#batch-count").textContent).toBe("已選 0 篇");
    expect(t.toolbar.querySelectorAll<HTMLButtonElement>("button.batch-action")).toHaveLength(3);
    expect([...t.toolbar.querySelectorAll<HTMLButtonElement>("button.batch-action")].every((b) => b.disabled)).toBe(true);
    expect(t.selectAll().checked).toBe(false);
    expect(t.toolbar.getAttribute("data-active")).toBe("false");
  });

  it("勾選一篇:計數與按鈕啟用;全選框變成「部分選取」(indeterminate),不是已勾", () => {
    const t = setup();
    t.box(A2).click();
    expect(t.q("#batch-count").textContent).toBe("已選 1 篇");
    expect([...t.toolbar.querySelectorAll<HTMLButtonElement>("button.batch-action")].every((b) => !b.disabled)).toBe(true);
    expect(t.selectAll().indeterminate).toBe(true);
    expect(t.selectAll().checked).toBe(false);
    expect(t.toolbar.getAttribute("data-active")).toBe("true");
  });

  it("全部手動勾滿 → 全選框變成已勾;取消其中一篇 → 回到部分選取", () => {
    const t = setup();
    for (const id of [A1, A2, A3]) t.box(id).click();
    expect(t.selectAll().checked).toBe(true);
    expect(t.selectAll().indeterminate).toBe(false);
    t.box(A3).click();
    expect(t.selectAll().checked).toBe(false);
    expect(t.selectAll().indeterminate).toBe(true);
  });

  it("全選本頁:選取所有;再按一次 → 全部取消", () => {
    const t = setup();
    t.selectAll().click();
    expect([A1, A2, A3].every((id) => t.box(id).checked)).toBe(true);
    expect(t.q("#batch-count").textContent).toBe("已選 3 篇");
    t.selectAll().click();
    expect([A1, A2, A3].some((id) => t.box(id).checked)).toBe(false);
    expect(t.q("#batch-count").textContent).toBe("已選 0 篇");
    expect(t.toolbar.getAttribute("data-active")).toBe("false");
  });

  it("沒有任何文章時:全選框停用(不會出現「已全選 0 篇」的怪狀態)", () => {
    const t = setup({ items: [] });
    expect(t.selectAll().disabled).toBe(true);
    expect(t.selectAll().checked).toBe(false);
  });
});

import { ApiError } from "../../src/web/api.ts";
const action = (t: ReturnType<typeof setup>, label: string) => [...t.toolbar.querySelectorAll<HTMLButtonElement>("button.batch-action")].find((b) => b.textContent === label)!;

describe("批次刪除", () => {
  it("確認框列出標題與篇數;同意 → POST batch/delete(id 依列表順序)→ onDone 帶成功訊息", async () => {
    const t = setup({ post: () => ({ count: 2 }) });
    t.box(A3).click(); // 刻意先選後面的:送出的順序仍依列表
    t.box(A1).click();
    action(t, "刪除").click();
    await t.settle();

    expect(t.confirm).toHaveBeenCalledTimes(1);
    const text = t.confirm.mock.calls[0]![0];
    expect(text).toContain("2 篇");
    expect(text).toContain("文章一");
    expect(text).toContain("文章三");
    expect(text).not.toContain("文章二");
    expect(text).toContain("無法復原");
    expect(t.post).toHaveBeenCalledTimes(1);
    expect(t.post).toHaveBeenCalledWith("/api/articles/batch/delete", { ids: [A1, A3] });
    expect(t.onDone).toHaveBeenCalledWith("已刪除 2 篇文章");
  });

  it("選很多篇:確認框只列前 5 篇標題,其餘用「等共 N 篇」帶過", async () => {
    const many = Array.from({ length: 8 }, (_, i) => item(`a0000000-0000-4000-8000-00000000000${i}`, `標題${i}`));
    const t = setup({ items: many });
    t.selectAll().click();
    action(t, "刪除").click();
    await t.settle();

    const text = t.confirm.mock.calls[0]![0];
    expect(text).toContain("標題0");
    expect(text).toContain("標題4");
    expect(text).not.toContain("標題5");
    expect(text).toContain("共 8 篇");
  });

  it("不同意 → 完全不呼叫 API,選取保留", async () => {
    const t = setup({ confirm: () => false });
    t.box(A1).click();
    action(t, "刪除").click();
    await t.settle();

    expect(t.post).not.toHaveBeenCalled();
    expect(t.onDone).not.toHaveBeenCalled();
    expect(t.q("#batch-count").textContent).toBe("已選 1 篇");
  });

  it("後端拒絕 → 工具列內顯示後端訊息(role=alert),選取保留、按鈕恢復、不呼叫 onDone", async () => {
    const t = setup({ post: () => { throw new ApiError(400, "bad_request", "請求內容不正確"); } });
    t.box(A1).click();
    action(t, "刪除").click();
    await t.settle();

    expect(t.q("#batch-message").textContent).toBe("請求內容不正確");
    expect(t.q("#batch-message").getAttribute("role")).toBe("alert");
    expect(t.q("#batch-count").textContent).toBe("已選 1 篇");
    expect(action(t, "刪除").disabled).toBe(false);
    expect(t.onDone).not.toHaveBeenCalled();
  });

  it("非 ApiError 的失敗 → 通用訊息,不洩漏原始錯誤文字", async () => {
    const t = setup({ post: () => { throw new Error("SECRET-INTERNAL"); } });
    t.box(A1).click();
    action(t, "刪除").click();
    await t.settle();

    expect(t.q("#batch-message").textContent).toBe("操作失敗,請稍後再試");
    expect(t.toolbar.textContent).not.toContain("SECRET-INTERNAL");
  });

  it("進行中:按鈕與勾選框全部停用,連點只送出一次;失敗後恢復", async () => {
    let release!: (v: unknown) => void;
    const t = setup({ post: () => new Promise((r) => (release = r)) });
    t.box(A1).click();
    action(t, "刪除").click();
    await t.settle();

    expect([...t.toolbar.querySelectorAll<HTMLButtonElement>("button.batch-action")].every((b) => b.disabled)).toBe(true);
    expect(t.box(A1).disabled).toBe(true);
    expect(t.selectAll().disabled).toBe(true);
    action(t, "刪除").click();
    await t.settle();
    expect(t.post).toHaveBeenCalledTimes(1);

    release({ count: 1 });
    await t.settle();
    expect(t.onDone).toHaveBeenCalledTimes(1);
  });

  it("操作完成時列表畫面已被取代(過期)→ 不呼叫 onDone、不寫訊息", async () => {
    let release!: (v: unknown) => void;
    let current = true;
    const t = setup({ post: () => new Promise((r) => (release = r)), isCurrent: () => current });
    t.box(A1).click();
    action(t, "刪除").click();
    await t.settle();

    current = false;
    release({ count: 1 });
    await t.settle();

    expect(t.onDone).not.toHaveBeenCalled();
    expect(t.q("#batch-message").textContent).toBe("");
  });

  it.each([["缺少 count", { nope: 1 }], ["負數", { count: -1 }], ["小數", { count: 1.5 }], ["字串", { count: "2" }], ["null", null]])("回應形狀不對(%s)→ 當成失敗,不對使用者說出編造的筆數、不呼叫 onDone", async (_label, bad) => {
    const t = setup({ post: () => bad });
    t.box(A1).click();
    action(t, "刪除").click();
    await t.settle();

    expect(t.q("#batch-message").textContent).toBe("操作失敗,請稍後再試");
    expect(t.onDone).not.toHaveBeenCalled();
  });

  it("回傳的筆數與選取數不同時,訊息用後端實際筆數", async () => {
    const t = setup({ post: () => ({ count: 1 }) });
    t.box(A1).click();
    t.box(A2).click();
    action(t, "刪除").click();
    await t.settle();
    expect(t.onDone).toHaveBeenCalledWith("已刪除 1 篇文章");
  });
});

const panel = (t: ReturnType<typeof setup>) => t.toolbar.querySelector<HTMLElement>("#batch-panel");

describe("批次改分類", () => {
  it("第一次開面板才載入分類;選項含「(未分類)」與階層;套用 → POST batch/category → onDone 帶分類名稱", async () => {
    const t = setup({ post: () => ({ count: 2 }) });
    expect(t.get).not.toHaveBeenCalled(); // 擁有者進列表頁不會白白多兩個請求
    t.box(A1).click();
    t.box(A2).click();
    action(t, "改分類").click();
    await t.settle();

    expect(t.get.mock.calls.map((c) => c[0])).toEqual(["/api/categories"]);
    const select = panel(t)!.querySelector<HTMLSelectElement>("select")!;
    expect([...select.options].map((o) => [o.value, o.textContent])).toEqual([["", "(未分類)"], [CAT, "程式"], [SUB, "└ 前端"]]);

    select.value = SUB;
    panel(t)!.querySelector<HTMLButtonElement>("button[type=submit]")!.click();
    await t.settle();

    expect(t.post).toHaveBeenCalledWith("/api/articles/batch/category", { ids: [A1, A2], categoryId: SUB });
    expect(t.onDone).toHaveBeenCalledWith("已將 2 篇文章改為「前端」");
  });

  it("選「(未分類)」→ categoryId 送 null,訊息是「改為未分類」", async () => {
    const t = setup({ post: () => ({ count: 1 }) });
    t.box(A1).click();
    action(t, "改分類").click();
    await t.settle();
    panel(t)!.querySelector<HTMLButtonElement>("button[type=submit]")!.click();
    await t.settle();

    expect(t.post).toHaveBeenCalledWith("/api/articles/batch/category", { ids: [A1], categoryId: null });
    expect(t.onDone).toHaveBeenCalledWith("已將 1 篇文章改為未分類");
  });

  it("取消 / Escape:收起面板、不呼叫 API、焦點回到「改分類」按鈕;再開不會重複載入分類", async () => {
    const t = setup();
    t.box(A1).click();
    action(t, "改分類").click();
    await t.settle();
    panel(t)!.querySelector<HTMLButtonElement>(".btn-cancel")!.click();
    expect(panel(t)).toBeNull();
    expect(document.activeElement).toBe(action(t, "改分類"));

    action(t, "改分類").click();
    await t.settle();
    panel(t)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(panel(t)).toBeNull();
    expect(t.post).not.toHaveBeenCalled();
    expect(t.get).toHaveBeenCalledTimes(1);
  });

  it("載入分類失敗 → 顯示訊息(role=alert)、不開面板;再按一次會重試", async () => {
    const t = setup({ taxonomy: new ApiError(502, "data_unavailable", "資料服務暫時無法使用") });
    t.box(A1).click();
    action(t, "改分類").click();
    await t.settle();
    expect(t.q("#batch-message").textContent).toBe("資料服務暫時無法使用");
    expect(panel(t)).toBeNull();

    action(t, "改分類").click();
    await t.settle();
    expect(t.get).toHaveBeenCalledTimes(2);
  });

  it("後端拒絕(整批回滾)→ 顯示訊息、面板與選取保留", async () => {
    const t = setup({ post: () => { throw new ApiError(400, "bad_request", "請求內容不正確"); } });
    t.box(A1).click();
    action(t, "改分類").click();
    await t.settle();
    panel(t)!.querySelector<HTMLButtonElement>("button[type=submit]")!.click();
    await t.settle();

    expect(t.q("#batch-message").textContent).toBe("請求內容不正確");
    expect(panel(t)).toBeTruthy();
    expect(t.q("#batch-count").textContent).toBe("已選 1 篇");
    expect(t.onDone).not.toHaveBeenCalled();
  });

  it("選取被清空時面板自動收起(沒有對象就不能套用)", async () => {
    const t = setup();
    t.box(A1).click();
    action(t, "改分類").click();
    await t.settle();
    t.box(A1).click();
    expect(panel(t)).toBeNull();
  });
});

describe("批次加標籤", () => {
  const checkboxes = (t: ReturnType<typeof setup>) => [...panel(t)!.querySelectorAll<HTMLInputElement>("input.batch-tag")];

  it("面板列出所有標籤的核取方塊(名稱是文字);套用 → POST batch/tags(依標籤清單順序)→ onDone 帶標籤數", async () => {
    const t = setup({ post: () => ({ count: 2 }) });
    t.box(A1).click();
    t.box(A2).click();
    action(t, "加標籤").click();
    await t.settle();

    expect(t.get.mock.calls.map((c) => c[0])).toEqual(["/api/tags"]);
    expect(checkboxes(t).map((c) => [c.value, c.parentElement!.textContent!.trim()])).toEqual([[T1, "react"], [T2, "vue"]]);
    checkboxes(t)[1]!.click();
    checkboxes(t)[0]!.click();
    panel(t)!.querySelector<HTMLButtonElement>("button[type=submit]")!.click();
    await t.settle();

    expect(t.post).toHaveBeenCalledWith("/api/articles/batch/tags", { ids: [A1, A2], tagIds: [T1, T2] });
    expect(t.onDone).toHaveBeenCalledWith("已為 2 篇文章加上 2 個標籤");
  });

  it("一個標籤都沒勾 → 提示「請選擇標籤」,不呼叫 API,面板保留", async () => {
    const t = setup();
    t.box(A1).click();
    action(t, "加標籤").click();
    await t.settle();
    panel(t)!.querySelector<HTMLButtonElement>("button[type=submit]")!.click();
    await t.settle();

    expect(t.post).not.toHaveBeenCalled();
    expect(t.q("#batch-message").textContent).toBe("請選擇標籤");
    expect(t.q("#batch-message").getAttribute("role")).toBe("alert");
    expect(panel(t)).toBeTruthy();
  });

  it("勾超過 20 個 → 提示一次最多 20 個,不呼叫 API;剛好 20 個可以", async () => {
    const tags = Array.from({ length: 21 }, (_, i) => ({ id: `b0000000-0000-4000-8000-0000000000${String(i).padStart(2, "0")}`, name: `標籤${i}` }));
    const t = setup({ taxonomy: { tags }, post: () => ({ count: 1 }) });
    t.box(A1).click();
    action(t, "加標籤").click();
    await t.settle();
    for (const c of checkboxes(t)) c.click();
    panel(t)!.querySelector<HTMLButtonElement>("button[type=submit]")!.click();
    await t.settle();
    expect(t.post).not.toHaveBeenCalled();
    expect(t.q("#batch-message").textContent).toBe("一次最多選 20 個標籤");

    checkboxes(t)[20]!.click();
    panel(t)!.querySelector<HTMLButtonElement>("button[type=submit]")!.click();
    await t.settle();
    expect((t.post.mock.calls[0]![1] as { tagIds: string[] }).tagIds).toHaveLength(20);
  });

  it("還沒有任何標籤 → 面板只說明,沒有套用按鈕", async () => {
    const t = setup({ taxonomy: { tags: [] } });
    t.box(A1).click();
    action(t, "加標籤").click();
    await t.settle();

    expect(panel(t)!.textContent).toContain("還沒有標籤");
    expect(panel(t)!.querySelector("button[type=submit]")).toBeNull();
  });

  it("改分類與加標籤的面板同時只開一個", async () => {
    const t = setup();
    t.box(A1).click();
    action(t, "改分類").click();
    await t.settle();
    action(t, "加標籤").click();
    await t.settle();

    expect(t.toolbar.querySelectorAll("#batch-panel")).toHaveLength(1);
    expect(panel(t)!.querySelector("input.batch-tag")).toBeTruthy();
  });

  it("進行中:面板的按鈕也停用,連點只送出一次", async () => {
    let release!: (v: unknown) => void;
    const t = setup({ post: () => new Promise((r) => (release = r)) });
    t.box(A1).click();
    action(t, "加標籤").click();
    await t.settle();
    checkboxes(t)[0]!.click();
    const submit = panel(t)!.querySelector<HTMLButtonElement>("button[type=submit]")!;
    submit.click();
    await t.settle();

    expect(submit.disabled).toBe(true);
    submit.click();
    panel(t)!.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    await t.settle();
    expect(t.post).toHaveBeenCalledTimes(1);
    release({ count: 1 });
    await t.settle();
  });
});
