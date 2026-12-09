// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Api } from "../../src/web/api.ts";
import { renderArticleList } from "../../src/web/list.ts";
import type { HomeRoute } from "../../src/web/router.ts";

const U1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const U2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const home = (over: Partial<HomeRoute> = {}): HomeRoute => ({ name: "home", page: 1, category: null, tags: [], ...over });
const item = (over: Record<string, unknown> = {}) => ({
  id: "art-1",
  title: "第一篇",
  excerpt: "這是摘要",
  categoryId: U1,
  categoryName: "程式",
  tags: [{ id: U2, name: "react" }],
  createdAt: "2026-10-01T00:00:00+00:00",
  updatedAt: "2026-10-02T00:00:00+00:00",
  ...over,
});
const page = (items: unknown[], total = items.length, p = 1) => ({ items, page: p, pageSize: 20, total });

let root: HTMLElement;
beforeEach(() => {
  document.body.replaceChildren();
  root = document.createElement("div");
  document.body.append(root);
});

function setup(responder: (path: string) => unknown | Promise<unknown>) {
  const get = vi.fn(async (path: string) => {
    const r = await responder(path);
    if (r instanceof Error) throw r;
    return r;
  });
  const api = { get, post: vi.fn() } as unknown as Api;
  const navigate = vi.fn();
  const render = (route: HomeRoute) => renderArticleList(root, { api, navigate }, route);
  const q = <T extends Element>(sel: string) => root.querySelector(sel) as T | null;
  return { get, navigate, render, q };
}

describe("載入與請求", () => {
  it("依路由組出查詢:page、pageSize、category、tags", async () => {
    const { get, render } = setup(() => page([]));

    await render(home());
    await render(home({ page: 2, category: U1, tags: [U1, U2] }));

    // 標籤篩選膠囊會另外載入標籤名稱(/api/tags);這裡只看文章列表的查詢
    const articleCalls = get.mock.calls.map((c) => c[0] as string).filter((path) => path.startsWith("/api/articles"));
    expect(articleCalls[0]).toBe("/api/articles?page=1&pageSize=20");
    expect(articleCalls[1]).toBe(`/api/articles?page=2&pageSize=20&category=${U1}&tags=${U1},${U2}`);
  });

  it("載入期間顯示「載入中…」;完成後清掉", async () => {
    let release: (v: unknown) => void = () => {};
    const { render, q } = setup(() => new Promise((r) => (release = r)));

    const pending = render(home());
    expect(q("#list-status")!.textContent).toBe("載入中…");
    release(page([item()]));
    await pending;

    expect(q("#list-status")!.textContent).toBe("");
  });
});

describe("渲染", () => {
  it("每篇文章:標題連結(/a/<id>,data-link)、摘要、分類、日期、標籤;全部以純文字呈現", async () => {
    const { render, q } = setup(() => page([item({ title: "<img src=x onerror=alert(1)>標題", excerpt: "<b>摘要</b>" })]));

    await render(home());

    const link = q<HTMLAnchorElement>("#article-list li a[data-link]")!;
    expect(link.getAttribute("href")).toBe("/a/art-1");
    expect(link.textContent).toBe("<img src=x onerror=alert(1)>標題");
    expect(root.querySelector("img")).toBeNull();
    expect(q("#article-list li .excerpt")!.textContent).toBe("<b>摘要</b>");
    expect(q("#article-list li .category")!.textContent).toBe("程式");
    expect(q("#article-list li time")!.getAttribute("datetime")).toBe("2026-10-01T00:00:00+00:00");
    expect(q('#article-list li button[data-tag-id]')!.textContent).toBe("react");
  });

  it("沒有分類的文章不顯示分類;沒有文章 → 「目前沒有文章」", async () => {
    const { render, q } = setup(() => page([item({ categoryId: null, categoryName: null })]));
    await render(home());
    expect(q("#article-list li .category")).toBeNull();

    const empty = setup(() => page([]));
    document.body.replaceChildren((root = document.createElement("div")));
    await empty.render(home());
    expect(root.textContent).toContain("目前沒有文章");
  });

  it("重新渲染會清掉舊內容(不會疊加)", async () => {
    const { render } = setup(() => page([item()]));

    await render(home());
    await render(home());

    expect(root.querySelectorAll("#article-list")).toHaveLength(1);
    expect(root.querySelectorAll("#article-list li")).toHaveLength(1);
  });
});

describe("篩選", () => {
  it("點標籤 → 導向「加入該標籤、回到第 1 頁」的網址;再點已選的標籤 → 移除", async () => {
    const { render, q, navigate } = setup(() => page([item()]));

    await render(home({ page: 3, tags: [U1] }));
    q<HTMLButtonElement>("button[data-tag-id]")!.click();
    expect(navigate).toHaveBeenLastCalledWith(`/?tags=${U1},${U2}`);

    await render(home({ tags: [U2] }));
    q<HTMLButtonElement>("button[data-tag-id]")!.click();
    expect(navigate).toHaveBeenLastCalledWith("/");
  });

  it("有篩選時顯示「清除篩選」連結(回到 /);沒有篩選時不顯示", async () => {
    const { render, q } = setup(() => page([item()]));

    await render(home());
    expect(q("#clear-filters")).toBeNull();
    await render(home({ category: U1 }));
    expect(q<HTMLAnchorElement>("#clear-filters")!.getAttribute("href")).toBe("/");
  });
});

describe("分頁", () => {
  it("第 2 頁(共 3 頁):有上一頁與下一頁連結,顯示「第 2 / 3 頁」;保留篩選", async () => {
    const { render, q } = setup(() => page([item()], 45, 2));

    await render(home({ page: 2, category: U1 }));

    expect(q("#pagination")!.textContent).toContain("第 2 / 3 頁");
    expect(q<HTMLAnchorElement>("#pagination a[rel=prev]")!.getAttribute("href")).toBe(`/?category=${U1}`);
    expect(q<HTMLAnchorElement>("#pagination a[rel=next]")!.getAttribute("href")).toBe(`/?category=${U1}&page=3`);
  });

  it("第一頁沒有上一頁連結、最後一頁沒有下一頁連結;只有一頁時不顯示分頁", async () => {
    const first = setup(() => page([item()], 45, 1));
    await first.render(home());
    expect(first.q("#pagination a[rel=prev]")).toBeNull();
    expect(first.q("#pagination a[rel=next]")).toBeTruthy();

    document.body.replaceChildren((root = document.createElement("div")));
    const last = setup(() => page([item()], 45, 3));
    await last.render(home({ page: 3 }));
    expect(last.q("#pagination a[rel=next]")).toBeNull();

    document.body.replaceChildren((root = document.createElement("div")));
    const single = setup(() => page([item()], 5, 1));
    await single.render(home());
    expect(single.q("#pagination")).toBeNull();
  });

  it("超出範圍的頁(items 為空且 page > 1)→ 提示並提供回第 1 頁的連結", async () => {
    const { render, q } = setup(() => page([], 0, 9));

    await render(home({ page: 9 }));

    expect(root.textContent).toContain("這一頁沒有文章");
    expect(q<HTMLAnchorElement>("#back-to-first")!.getAttribute("href")).toBe("/");
  });
});

describe("錯誤與過期回應", () => {
  it("API 錯誤 → role=alert 顯示該訊息,清掉載入中", async () => {
    const { render, q } = setup(() => new ApiError(502, "data_unavailable", "資料暫時無法讀取,請稍後再試"));

    await render(home());

    expect(q('[role="alert"]')!.textContent).toBe("資料暫時無法讀取,請稍後再試");
    expect(q("#list-status")!.textContent).toBe("");
  });

  it("非預期的錯誤 → 通用訊息,不顯示錯誤內容", async () => {
    const { render, q } = setup(() => {
      throw new TypeError("SECRET internal detail");
    });

    await render(home());

    expect(q('[role="alert"]')!.textContent).not.toContain("SECRET");
  });

  it("過期回應守衛:慢的舊請求比新請求晚回來,畫面仍然是新請求的結果", async () => {
    const releases: Record<string, (v: unknown) => void> = {};
    const { render, q } = setup((path) => new Promise((r) => (releases[path] = r)));

    const slow = render(home({ page: 1 }));
    const fast = render(home({ page: 2 }));
    releases["/api/articles?page=2&pageSize=20"]!(page([item({ id: "new", title: "新的" })], 25, 2));
    await fast;
    releases["/api/articles?page=1&pageSize=20"]!(page([item({ id: "old", title: "舊的" })]));
    await slow;

    expect(root.textContent).toContain("新的");
    expect(root.textContent).not.toContain("舊的");
    expect(q("#pagination")!.textContent).toContain("第 2");
  });

  it("過期的錯誤也不會蓋掉新的結果", async () => {
    const releases: Array<(v: unknown) => void> = [];
    const { render } = setup(() => new Promise((r) => releases.push(r)));

    const first = render(home({ page: 1 }));
    const second = render(home({ page: 2 }));
    releases[1]!(page([item({ title: "新的" })], 25, 2));
    await second;
    releases[0]!(new ApiError(502, "data_unavailable", "舊的錯誤"));
    await first;

    expect(root.textContent).toContain("新的");
    expect(root.textContent).not.toContain("舊的錯誤");
  });
  it("列表頁有搜尋表單(帶入目前的標籤篩選);載入失敗時表單仍在;送出 → 導覽到搜尋網址", async () => {
    const t = setup(() => new ApiError(500, "x", "壞了"));
    await t.render(home({ tags: [U2] }));
    const form = t.q<HTMLFormElement>("form#search-form")!;
    expect(form).not.toBeNull();
    expect(t.q('[role="alert"]')).not.toBeNull();
    (form.querySelector("input") as HTMLInputElement).value = "k8s";
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(t.navigate).toHaveBeenCalledWith(`/?q=k8s&tags=${U2}`);
  });
});

describe("擁有者的批次工具列", () => {
  const ARTICLES = [item({ id: "a0000000-0000-4000-8000-000000000001", title: "第一篇" }), item({ id: "a0000000-0000-4000-8000-000000000002", title: "第二篇" })];
  function ownerSetup(owner: boolean | Error, responder: (path: string) => unknown = () => page(ARTICLES)) {
    const get = vi.fn(async (path: string) => responder(path));
    const post = vi.fn(async () => ({ count: 1 }));
    const api = { get, post } as unknown as Api;
    const confirm = vi.fn(() => true);
    const isOwner = vi.fn(async () => {
      if (owner instanceof Error) throw owner;
      return owner;
    });
    const render = (route: HomeRoute = home(), flash?: string) => renderArticleList(root, { api, navigate: vi.fn() }, route, { isOwner, confirm }, flash);
    const q = <T extends Element>(sel: string) => root.querySelector(sel) as T | null;
    const settle = () => new Promise((r) => setTimeout(r, 0));
    return { get, post, confirm, isOwner, render, q, settle };
  }

  it("擁有者:列表前出現工具列,每篇文章有勾選框;進頁面不會多打分類 / 標籤的請求", async () => {
    const t = ownerSetup(true);
    await t.render();

    expect(t.q("#batch-toolbar")).toBeTruthy();
    expect(t.q("#batch-toolbar")!.nextElementSibling).toBe(t.q("ul.articles"));
    expect(root.querySelectorAll("input.batch-select")).toHaveLength(2);
    expect(t.get.mock.calls.map((c) => c[0])).toEqual(["/api/articles?page=1&pageSize=20"]);
  });

  it.each([["不是擁有者", false], ["判斷擁有者失敗", new Error("boom")]])("%s → 沒有工具列、沒有勾選框", async (_label, owner) => {
    const t = ownerSetup(owner);
    await t.render();
    expect(t.q("#batch-toolbar")).toBeNull();
    expect(root.querySelector("input.batch-select")).toBeNull();
  });

  it("沒有提供擁有者工具(例如匿名的呼叫端)→ 沒有工具列", async () => {
    const { render, q } = setup(() => page(ARTICLES));
    await render(home());
    expect(q("#batch-toolbar")).toBeNull();
  });

  it("這一頁沒有文章 → 沒有工具列,也不必查擁有者", async () => {
    const t = ownerSetup(true, () => page([]));
    await t.render();
    expect(t.q("#batch-toolbar")).toBeNull();
    expect(t.isOwner).not.toHaveBeenCalled();
  });

  it("批次操作成功 → 以同一個路由重新載入列表、選取清空,並在新畫面顯示成功訊息", async () => {
    const t = ownerSetup(true);
    const route = home({ page: 2, category: U1 });
    await t.render(route);
    root.querySelector<HTMLInputElement>("input.batch-select")!.click();
    [...root.querySelectorAll<HTMLButtonElement>("button.batch-action")].find((b) => b.textContent === "刪除")!.click();
    await t.settle();
    await t.settle();

    expect(t.post).toHaveBeenCalledTimes(1);
    expect(t.get.mock.calls.map((c) => c[0])).toEqual([`/api/articles?page=2&pageSize=20&category=${U1}`, `/api/articles?page=2&pageSize=20&category=${U1}`]);
    expect(t.q("#batch-flash")!.textContent).toBe("已刪除 1 篇文章");
    expect(t.q("#batch-flash")!.getAttribute("role")).toBe("status");
    expect([...root.querySelectorAll<HTMLInputElement>("input.batch-select")].some((b) => b.checked)).toBe(false);
    expect(t.q("#batch-toolbar")).toBeTruthy();
  });

  it("刪光這一頁 → 重新載入後顯示「這一頁沒有文章」與回第 1 頁連結,成功訊息仍在", async () => {
    let calls = 0;
    const t = ownerSetup(true, () => (++calls === 1 ? page(ARTICLES, 21, 2) : page([], 19, 2)));
    await t.render(home({ page: 2 }));
    root.querySelector<HTMLInputElement>("#batch-select-all")!.click();
    [...root.querySelectorAll<HTMLButtonElement>("button.batch-action")].find((b) => b.textContent === "刪除")!.click();
    await t.settle();
    await t.settle();

    expect(t.q("#back-to-first")).toBeTruthy();
    expect(t.q("#batch-flash")!.textContent).toBe("已刪除 1 篇文章");
  });

  it("flash 訊息一律是文字,不被當成 HTML", async () => {
    const t = ownerSetup(false);
    await t.render(home(), "<img src=x onerror=alert(1)>");
    expect(t.q("#batch-flash")!.textContent).toBe("<img src=x onerror=alert(1)>");
    expect(root.querySelector("img")).toBeNull();
  });
});
