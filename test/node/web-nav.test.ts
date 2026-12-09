// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Api } from "../../src/web/api.ts";
import { renderNav } from "../../src/web/nav.ts";
import type { HomeRoute } from "../../src/web/router.ts";

const C1 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const C2 = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const C3 = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const T1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const T2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

let root: HTMLElement;
beforeEach(() => {
  document.body.replaceChildren();
  root = document.createElement("div");
  document.body.append(root);
});

function setup(options: { categories?: unknown; tags?: unknown; route?: HomeRoute } = {}) {
  const responses: Record<string, unknown> = {
    "/api/categories/usage": options.categories ?? { categories: [] },
    "/api/tags/usage": options.tags ?? { tags: [] },
  };
  const get = vi.fn(async (path: string) => {
    const r = responses[path];
    if (r instanceof Error) throw r;
    return r;
  });
  const api = { get, post: vi.fn() } as unknown as Api;
  renderNav(root, { api, navigate: vi.fn() }, () => options.route ?? { name: "home", page: 1, category: null, tags: [] });
  const q = <T extends HTMLElement>(sel: string) => root.querySelector(sel) as T;
  const toggle = () => q<HTMLButtonElement>("#nav-toggle");
  const settle = () => new Promise((r) => setTimeout(r, 0));
  return { get, q, toggle, settle, responses };
}
const full = {
  categories: {
    categories: [
      { id: C1, name: "程式", parentId: null, articleCount: 7 },
      { id: C2, name: "前端", parentId: C1, articleCount: 4 },
      { id: C3, name: "料理", parentId: null, articleCount: 2 },
    ],
  },
  tags: { tags: [{ id: T1, name: "react", articleCount: 3 }, { id: T2, name: "冷門", articleCount: 0 }] },
};

describe("開關", () => {
  it("一開始是關閉的:抽屜與遮罩隱藏、按鈕 aria-expanded=false、aria-controls 指向抽屜", () => {
    const { q, toggle } = setup();

    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(toggle().getAttribute("aria-controls")).toBe("nav-drawer");
    expect(q("#nav-drawer").hidden).toBe(true);
    expect(q("#nav-backdrop").hidden).toBe(true);
  });

  it("按漢堡按鈕開啟(aria-expanded=true、抽屜與遮罩顯示),再按一次關閉並把焦點還給按鈕", async () => {
    const { q, toggle, settle } = setup(full);

    toggle().click();
    await settle();
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(q("#nav-drawer").hidden).toBe(false);
    expect(q("#nav-backdrop").hidden).toBe(false);

    toggle().click();
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(q("#nav-drawer").hidden).toBe(true);
    expect(document.activeElement).toBe(toggle());
  });

  it("開啟後焦點移進抽屜(第一個連結)", async () => {
    const { q, toggle, settle } = setup(full);

    toggle().click();
    await settle();

    expect(document.activeElement).toBe(q("#nav-drawer a"));
  });

  it("按 Escape 關閉並還焦點;已關閉時按 Escape 不做事", async () => {
    const { q, toggle, settle } = setup(full);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(q("#nav-drawer").hidden).toBe(true);

    toggle().click();
    await settle();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));

    expect(q("#nav-drawer").hidden).toBe(true);
    expect(document.activeElement).toBe(toggle());
  });

  it("點遮罩關閉;點抽屜裡的連結也關閉(導向由全域連結攔截處理)", async () => {
    const { q, toggle, settle } = setup(full);

    toggle().click();
    await settle();
    q("#nav-backdrop").click();
    expect(q("#nav-drawer").hidden).toBe(true);

    toggle().click();
    await settle();
    q("#nav-drawer a").click();
    expect(q("#nav-drawer").hidden).toBe(true);
  });
});

describe("內容", () => {
  it("延遲載入:渲染時不呼叫 API;第一次開啟才載入分類與標籤用量;之後再開不重複載入", async () => {
    const { get, toggle, settle } = setup(full);
    expect(get).not.toHaveBeenCalled();

    toggle().click();
    await settle();
    toggle().click();
    toggle().click();
    await settle();

    expect(get.mock.calls.map((c) => c[0]).sort()).toEqual(["/api/categories/usage", "/api/tags/usage"]);
  });

  it("分類以樹狀呈現(子分類在父分類底下),連結是 /?category=<id>(data-link)", async () => {
    const { q, toggle, settle } = setup(full);

    toggle().click();
    await settle();

    const top = [...q("#nav-drawer").querySelectorAll(":scope .categories > li > .category-row > a")].map((a) => a.textContent);
    expect(top).toEqual(["程式 (7)", "料理 (2)"]);
    const child = q("#nav-drawer .categories > li ul a");
    expect(child.textContent).toBe("前端 (4)");
    expect(child.getAttribute("href")).toBe(`/?category=${C2}`);
    expect(child.hasAttribute("data-link")).toBe(true);
  });

  it("標籤只列有文章的(用量 > 0),顯示篇數,連結是 /?tags=<id>", async () => {
    const { q, toggle, settle } = setup(full);

    toggle().click();
    await settle();

    const tags = [...q("#nav-drawer").querySelectorAll(".tag-list a")];
    expect(tags.map((a) => a.textContent)).toEqual(["react (3)"]);
    expect(tags[0]!.getAttribute("href")).toBe(`/?tags=${T1}`);
  });

  it("目前選取的分類 / 標籤標上 aria-current=page", async () => {
    const { q, toggle, settle } = setup({ ...full, route: { name: "home", page: 1, category: C2, tags: [T1] } });

    toggle().click();
    await settle();

    expect(q(`#nav-drawer a[href="/?category=${C2}"]`).getAttribute("aria-current")).toBe("page");
    expect(q(`#nav-drawer a[href="/?tags=${T1}"]`).getAttribute("aria-current")).toBe("page");
    expect(q(`#nav-drawer a[href="/?category=${C3}"]`).hasAttribute("aria-current")).toBe(false);
  });

  it("名稱以純文字呈現(不解析 HTML)", async () => {
    const { q, toggle, settle } = setup({ categories: { categories: [{ id: C1, name: "<img src=x onerror=alert(1)>", parentId: null, articleCount: 1 }] } });

    toggle().click();
    await settle();

    expect(q("#nav-drawer .categories a").textContent).toBe("<img src=x onerror=alert(1)> (1)");
    expect(root.querySelector("img")).toBeNull();
  });

  it("沒有任何分類與標籤 → 提示文字", async () => {
    const { q, toggle, settle } = setup();

    toggle().click();
    await settle();

    expect(q("#nav-drawer").textContent).toContain("還沒有分類或標籤");
  });

  it("載入失敗 → 顯示訊息(role=alert);下次開啟會重試,成功後恢復", async () => {
    const { q, toggle, settle, responses } = setup();
    responses["/api/categories/usage"] = new ApiError(502, "data_unavailable", "x");

    toggle().click();
    await settle();
    expect(q('#nav-drawer [role="alert"]').textContent).toContain("無法載入");

    responses["/api/categories/usage"] = full.categories;
    responses["/api/tags/usage"] = full.tags;
    toggle().click();
    toggle().click();
    await settle();
    expect(q("#nav-drawer .categories")).toBeTruthy();
    expect(root.querySelector('#nav-drawer [role="alert"]')).toBeNull();
  });
});

const cat = (id: string, name: string, parentId: string | null, articleCount: number) => ({ id, name, parentId, articleCount });
const C4 = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const C5 = "99999999-9999-4999-8999-999999999999";

describe("分類篇數與零篇數隱藏", () => {
  it("大分類與子分類都以「名稱 (篇數)」呈現(半形括號),大分類顯示 API 給的累計篇數", async () => {
    const { q, toggle, settle } = setup({ categories: { categories: [cat(C1, "程式設計", null, 125), cat(C2, "前端開發", C1, 48), cat(C4, "後端開發", C1, 67)] } });
    toggle().click();
    await settle();

    expect(q(".categories > li > .category-row > a").textContent).toBe("程式設計 (125)");
    expect([...root.querySelectorAll(".subcategories a")].map((a) => a.textContent)).toEqual(["前端開發 (48)", "後端開發 (67)"]);
  });

  it("大分類自身沒有文章、只有子分類有 → 大分類仍顯示(篇數為累計)", async () => {
    const { q, toggle, settle } = setup({ categories: { categories: [cat(C1, "程式設計", null, 5), cat(C2, "前端開發", C1, 5)] } });
    toggle().click();
    await settle();

    expect(q(".categories > li > .category-row > a").textContent).toBe("程式設計 (5)");
  });

  it("篇數為 0 的子分類隱藏;只剩零篇子分類時大分類沒有展開按鈕", async () => {
    const { q, toggle, settle } = setup({ categories: { categories: [cat(C1, "程式設計", null, 3), cat(C2, "前端開發", C1, 0), cat(C4, "後端開發", C1, 3), cat(C3, "料理", null, 2), cat(C5, "烘焙", C3, 0)] } });
    toggle().click();
    await settle();

    expect([...root.querySelectorAll(".subcategories a")].map((a) => a.textContent)).toEqual(["後端開發 (3)"]);
    expect(root.textContent).not.toContain("前端開發");
    expect(root.textContent).not.toContain("烘焙");
    const items = [...root.querySelectorAll(".categories > li")];
    expect(items[0]!.querySelector(".category-toggle")).not.toBeNull();
    expect(items[1]!.querySelector(".category-toggle")).toBeNull();
    expect(items[1]!.querySelector(".subcategories")).toBeNull();
  });

  it("大分類及其子分類累計都是 0 → 整個大分類隱藏;全部為 0 且沒有標籤 → 提示文字", async () => {
    const { q, toggle, settle } = setup({ categories: { categories: [cat(C1, "程式設計", null, 0), cat(C2, "前端開發", C1, 0), cat(C3, "料理", null, 1)] } });
    toggle().click();
    await settle();
    expect([...root.querySelectorAll(".categories > li > .category-row > a")].map((a) => a.textContent)).toEqual(["料理 (1)"]);
    expect(root.textContent).not.toContain("程式設計");

    document.body.replaceChildren();
    root = document.createElement("div");
    document.body.append(root);
    const again = setup({ categories: { categories: [cat(C1, "程式設計", null, 0), cat(C2, "前端開發", C1, 0)] } });
    again.toggle().click();
    await again.settle();
    expect(again.q("#nav-drawer").textContent).toContain("還沒有分類或標籤");
  });

  it("標籤原有的篇數顯示與零篇數隱藏不變", async () => {
    const { q, toggle, settle } = setup(full);
    toggle().click();
    await settle();

    expect([...q("#nav-drawer").querySelectorAll(".tag-list a")].map((a) => a.textContent)).toEqual(["react (3)"]);
    expect(q("#nav-drawer").textContent).not.toContain("冷門");
  });
});

describe("子分類摺疊", () => {
  const tree = { categories: [cat(C1, "程式", null, 7), cat(C2, "前端", C1, 4), cat(C3, "料理", null, 2)] };

  it("預設收合:子分類清單 hidden、按鈕 aria-expanded=false、aria-controls 指向子分類清單", async () => {
    const { q, toggle, settle } = setup({ categories: tree });
    toggle().click();
    await settle();

    const button = q<HTMLButtonElement>(".category-toggle");
    const sub = q(".subcategories");
    expect(button.tagName).toBe("BUTTON");
    expect(button.type).toBe("button");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(button.getAttribute("aria-controls")).toBe(sub.id);
    expect(sub.hidden).toBe(true);
  });

  it("點按鈕展開、再點收合,aria-expanded 與 aria-label 同步", async () => {
    const { q, toggle, settle } = setup({ categories: tree });
    toggle().click();
    await settle();
    const button = q<HTMLButtonElement>(".category-toggle");

    button.click();
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(q(".subcategories").hidden).toBe(false);
    expect(button.getAttribute("aria-label")).toContain("收合");

    button.click();
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(q(".subcategories").hidden).toBe(true);
    expect(button.getAttribute("aria-label")).toContain("展開");
  });

  it("展開按鈕不是連結、不在連結裡面:點它不會關閉抽屜、不會觸發大分類連結", async () => {
    const { q, toggle, settle } = setup({ categories: tree });
    toggle().click();
    await settle();
    const topLink = q<HTMLAnchorElement>(".categories > li > .category-row > a");
    const onLinkClick = vi.fn((e: Event) => e.preventDefault());
    topLink.addEventListener("click", onLinkClick);
    const button = q<HTMLButtonElement>(".category-toggle");

    button.click();

    expect(onLinkClick).not.toHaveBeenCalled();
    expect(button.closest("a")).toBeNull();
    expect(topLink.contains(button)).toBe(false);
    expect(q("#nav-drawer").hidden).toBe(false);
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
  });

  it("大分類名稱仍是連結(/?category=<id>、data-link);點它會關閉抽屜", async () => {
    const { q, toggle, settle } = setup({ categories: tree });
    toggle().click();
    await settle();
    const topLink = q<HTMLAnchorElement>(".categories > li > .category-row > a");

    expect(topLink.getAttribute("href")).toBe(`/?category=${C1}`);
    expect(topLink.hasAttribute("data-link")).toBe(true);
    topLink.click();
    expect(q("#nav-drawer").hidden).toBe(true);
  });

  it("沒有子分類的大分類沒有展開按鈕", async () => {
    const { toggle, settle } = setup({ categories: tree });
    toggle().click();
    await settle();

    const items = [...root.querySelectorAll(".categories > li")];
    expect(items[0]!.querySelector(".category-toggle")).not.toBeNull();
    expect(items[1]!.querySelector(".category-toggle")).toBeNull();
  });

  it("目前在某個子分類 → 其大分類自動展開(其他大分類維持收合),子分類連結標 aria-current", async () => {
    const two = { categories: [...tree.categories, cat(C4, "後端", C3, 1)] };
    const { q, toggle, settle } = setup({ categories: two, route: { name: "home", page: 1, category: C2, tags: [] } });
    toggle().click();
    await settle();

    const items = [...root.querySelectorAll(".categories > li")];
    expect(items[0]!.querySelector<HTMLButtonElement>(".category-toggle")!.getAttribute("aria-expanded")).toBe("true");
    expect(items[0]!.querySelector<HTMLElement>(".subcategories")!.hidden).toBe(false);
    expect(items[1]!.querySelector<HTMLButtonElement>(".category-toggle")!.getAttribute("aria-expanded")).toBe("false");
    expect(items[1]!.querySelector<HTMLElement>(".subcategories")!.hidden).toBe(true);
    expect(q(`a[href="/?category=${C2}"]`).getAttribute("aria-current")).toBe("page");
  });

  it("目前在大分類本身 → 不自動展開", async () => {
    const { q, toggle, settle } = setup({ categories: tree, route: { name: "home", page: 1, category: C1, tags: [] } });
    toggle().click();
    await settle();

    expect(q(".subcategories").hidden).toBe(true);
  });

  it("鍵盤:按鈕可 Tab 聚焦;Escape 仍可關閉抽屜並還焦點;開啟後焦點仍先進第一個連結", async () => {
    const { q, toggle, settle } = setup({ categories: tree });
    toggle().click();
    await settle();
    expect(document.activeElement).toBe(q("#nav-drawer a"));

    const button = q<HTMLButtonElement>(".category-toggle");
    button.focus();
    expect(document.activeElement).toBe(button);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));

    expect(q("#nav-drawer").hidden).toBe(true);
    expect(document.activeElement).toBe(toggle());
  });
});
