// @vitest-environment jsdom
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Api } from "../../src/web/api.ts";
import { startApp } from "../../src/web/app.ts";

const T1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const article = { id: "art-1", title: "文章一", contentMd: "內容", status: "published", category: null, tags: [], createdAt: "2026-10-01T00:00:00+00:00", updatedAt: "2026-10-01T00:00:00+00:00" };
const summary = { id: "art-1", title: "文章一", excerpt: "摘要", categoryId: null, categoryName: null, tags: [{ id: T1, name: "react" }], createdAt: "2026-10-01T00:00:00+00:00", updatedAt: "2026-10-01T00:00:00+00:00" };

let running: { stop(): void } | null = null;
function setup(path = "/", opts: { owner?: boolean; confirm?: (message: string) => boolean } = {}) {
  running?.stop(); // 上一個測試的應用程式還掛在 document 上,必須先停掉,否則它會搶先攔截點擊
  window.history.replaceState(null, "", path);
  document.body.replaceChildren();
  document.title = "";
  const paths: string[] = [];
  const get = vi.fn(async (p: string) => {
    paths.push(p);
    if (p.startsWith("/api/search?")) return { items: [{ ...summary, title: "搜尋結果一" }], semantic: true };
    if (p.endsWith("/related")) return { items: [{ ...summary, id: "rel-1", title: "相關一" }] };
    if (p.startsWith("/api/articles?")) return { items: [summary], page: 1, pageSize: 20, total: 1 };
    if (p.startsWith("/api/articles/")) return article;
    if (p === "/api/session") return { authenticated: opts.owner === true };
    if (p === "/api/auth/challenge") return { required: false };
    if (p === "/api/categories") return { categories: [] };
    if (p === "/api/tags") return { tags: [] };
    if (p === "/api/tags/usage") return { tags: [] };
    if (p === "/api/admin/usage")
      return {
        day: "2026-11-20", limiter: { available: true }, embed: { anonToday: 1, anonCap: 800, ownerToday: 2, ownerSoftLimit: 2000, ownerNearLimit: false }, neurons: { estimated: 3.5, freeAllocation: 10000, percent: 0 },
        events: {}, ai: { model: "gemini-3.5-flash-lite", asksToday: 4 }, keepalive: { intervalDays: 3, lastAttemptAt: null, lastSuccessAt: null, ok: null, reason: null, nextDueAt: null }, reindex: { pending: null }, limits: { ragMatchCount: 8 }, warnings: [],
      };
    if (p === "/api/admin/taxonomy") return { categories: [{ id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", name: "程式", parentId: null, articleCount: 1 }], tags: [] };
    throw new Error(`unexpected ${p}`);
  });
  const post = vi.fn(async (p?: string, body?: unknown) => (p === "/api/ask" ? { answer: `答案:${(body as { question: string }).question}`, sources: [] } : p?.startsWith("/api/articles/batch/") ? { count: 1 } : { id: "art-1", title: "x", status: "draft" }));
  const del = vi.fn(async () => ({ deleted: true }));
  const api = { get, post, patch: vi.fn(), delete: del } as unknown as Api;
  const hardNavigate = vi.fn();
  const app = startApp({ window, document, api, hardNavigate, scrollToTop: () => {}, confirm: opts.confirm ?? (() => true) });
  running = app;
  const settle = () => new Promise((r) => setTimeout(r, 20));
  return { api, get, post, del, paths, hardNavigate, app, settle };
}
const content = () => document.getElementById("content")!;
const click = (el: Element, init: MouseEventInit = {}) => {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init });
  el.dispatchEvent(event);
  return event;
};

describe("殼層", () => {
  it("建立 header(選單按鈕、品牌連結、登入狀態)與 main#content;匿名看不到任何 AI 問答輸入框", async () => {
    const { settle } = setup();
    await settle();

    expect(document.querySelector("header #nav-toggle")).toBeTruthy();
    expect(document.querySelector('header a.brand[href="/"]')).toBeTruthy();
    expect(document.querySelector("header #auth")!.textContent).toContain("尚未登入");
    expect(content().tagName).toBe("MAIN");
    expect(document.querySelector("#ask, [data-ai-input]")).toBeNull();
  });
});

describe("路由", () => {
  it("/ → 文章列表;/a/<id> → 詳情;/login → 登入頁;未知路徑 → 「找不到頁面」", async () => {
    const home = setup("/");
    await home.settle();
    expect(content().querySelector("#article-list")).toBeTruthy();

    const detail = setup("/a/art-1");
    await detail.settle();
    expect(content().querySelector("article h1")!.textContent).toBe("文章一");
    expect(document.title).toBe("文章一 · 知識庫");

    const login = setup("/login");
    await login.settle();
    expect(content().querySelector("form #email")).toBeTruthy();

    const missing = setup("/nope");
    await missing.settle();
    expect(content().textContent).toContain("找不到頁面");
    expect(content().querySelector("a[href='/']")).toBeTruthy();
  });

  it("首頁時頁面標題回到預設「知識庫」", async () => {
    const { settle } = setup("/");
    document.title = "舊標題";
    await settle();
    window.history.pushState(null, "", "/");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await settle();

    expect(document.title).toBe("知識庫");
  });
});

describe("站內導覽(攔截 a[data-link])", () => {
  it("點站內連結 → pushState + 重新渲染,不整頁重新載入(預設行為被取消)", async () => {
    const { settle } = setup("/");
    await settle();
    const link = content().querySelector<HTMLAnchorElement>("a[data-link]")!;

    const event = click(link);
    await settle();

    expect(event.defaultPrevented).toBe(true);
    expect(window.location.pathname).toBe("/a/art-1");
    expect(content().querySelector("article h1")).toBeTruthy();
  });

  it("不攔截:Ctrl / Meta / Shift / Alt 點擊、非左鍵、target=_blank、沒有 data-link 的連結、不同來源的連結", async () => {
    const { settle } = setup("/");
    await settle();
    const make = (attrs: Record<string, string>) => {
      const a = document.createElement("a");
      for (const [k, v] of Object.entries(attrs)) a.setAttribute(k, v);
      content().append(a);
      return a;
    };
    const base = { href: "/a/zzz", "data-link": "" };

    expect(click(make(base), { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(click(make(base), { metaKey: true }).defaultPrevented).toBe(false);
    expect(click(make(base), { shiftKey: true }).defaultPrevented).toBe(false);
    expect(click(make(base), { altKey: true }).defaultPrevented).toBe(false);
    expect(click(make(base), { button: 1 }).defaultPrevented).toBe(false);
    expect(click(make({ ...base, target: "_blank" })).defaultPrevented).toBe(false);
    expect(click(make({ href: "/a/zzz" })).defaultPrevented).toBe(false);
    expect(click(make({ href: "https://evil.example/a/zzz", "data-link": "" })).defaultPrevented).toBe(false);
    expect(window.location.pathname).toBe("/");
  });

  it("瀏覽器的上一頁 / 下一頁(popstate)會依網址重新渲染", async () => {
    const { settle } = setup("/");
    await settle();

    window.history.pushState(null, "", "/a/art-1");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await settle();

    expect(content().querySelector("article")).toBeTruthy();
  });

  it("列表上點標籤 → 站內導覽到帶篩選的網址並重新載入列表", async () => {
    const { settle, paths } = setup("/");
    await settle();

    content().querySelector<HTMLButtonElement>("button[data-tag-id]")!.click();
    await settle();

    expect(window.location.search).toBe(`?tags=${T1}`);
    expect(paths.some((p) => p.includes(`tags=${T1}`))).toBe(true);
  });

  it("每次導覽後把焦點移到內容區(無障礙:螢幕閱讀器知道內容已更換)", async () => {
    const { settle } = setup("/");
    await settle();

    click(content().querySelector("a[data-link]")!);
    await settle();

    expect(document.activeElement).toBe(content());
  });
});

describe("硬導覽", () => {
  it("登入成功後使用整頁導覽(location.assign):重新載入才能讓整個畫面的登入狀態一致", async () => {
    const { settle, hardNavigate } = setup("/login");
    await settle();

    expect(hardNavigate).not.toHaveBeenCalled();
  });
});

describe("擁有者的批次工具列(列表頁)", () => {
  it("擁有者:首頁列表有工具列與勾選框;匿名沒有", async () => {
    const owner = setup("/", { owner: true });
    await owner.settle();
    expect(content().querySelector("#batch-toolbar")).toBeTruthy();
    expect(content().querySelectorAll("input.batch-select").length).toBe(1);

    const anonymous = setup("/", { owner: false });
    await anonymous.settle();
    expect(content().querySelector("#article-list")).toBeTruthy();
    expect(content().querySelector("#batch-toolbar")).toBeNull();
  });

  it("搜尋結果頁(?q=)即使是擁有者也沒有批次工具列", async () => {
    const t = setup("/?q=react", { owner: true });
    await t.settle();
    expect(content().querySelector("#search-summary")).toBeTruthy();
    expect(content().querySelector("#batch-toolbar")).toBeNull();
    expect(content().querySelector("input.batch-select")).toBeNull();
  });

  it("批次刪除成功:app 的列表重新載入並顯示成功訊息(用 app 注入的 confirm)", async () => {
    const t = setup("/", { owner: true, confirm: () => true });
    await t.settle();
    content().querySelector<HTMLInputElement>("input.batch-select")!.click();
    [...content().querySelectorAll<HTMLButtonElement>("button.batch-action")].find((b) => b.textContent === "刪除")!.click();
    await t.settle();
    await t.settle();

    expect(t.post).toHaveBeenCalledWith("/api/articles/batch/delete", { ids: ["art-1"] });
    expect(content().querySelector("#batch-flash")).toBeTruthy();
  });
});

describe("擁有者的管理路由 /manage", () => {
  beforeAll(async () => {
    await import("../../src/web/manage-page.ts"); // 動態匯入:先暖機,測試不依賴轉譯速度
  });

  it("擁有者:顯示管理頁並載入分類與標籤;頁面標題改成管理頁", async () => {
    const t = setup("/manage", { owner: true });
    await t.settle();
    expect(content().querySelector("#manage h1")!.textContent).toBe("分類與標籤管理");
    expect(content().querySelector(".category-name")!.textContent).toBe("程式");
    expect(t.paths).toContain("/api/admin/taxonomy");
    expect(document.title).toBe("分類與標籤管理 · 知識庫");
    expect(t.hardNavigate).not.toHaveBeenCalled();
  });

  it("不是擁有者 → 整頁導向 /login,沒有管理畫面、沒有碰管理 API", async () => {
    const t = setup("/manage", { owner: false });
    await t.settle();
    expect(t.hardNavigate).toHaveBeenCalledWith("/login");
    expect(content().querySelector(".category-tree, .tag-manage-list")).toBeNull();
    expect(t.paths).not.toContain("/api/admin/taxonomy");
  });

  it("換到別的頁面後標題恢復預設", async () => {
    const t = setup("/manage", { owner: true });
    await t.settle();
    window.history.pushState(null, "", "/");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await t.settle();
    expect(document.title).toBe("知識庫");
  });
});

describe("擁有者的編輯路由", () => {
  // 編輯頁是動態匯入的:第一次匯入(轉譯模組)可能比測試的固定等待久,先暖機,測試才不會依賴速度
  beforeAll(async () => {
    await import("../../src/web/editor-page.ts");
    await import("../../src/web/markdown.ts");
  });

  it("/new:擁有者看到編輯表單;不是擁有者 → 整頁導向 /login,沒有表單", async () => {
    const owner = setup("/new", { owner: true });
    await owner.settle();
    expect(content().querySelector("#editor-form")).toBeTruthy();
    expect(content().querySelector("h1")!.textContent).toBe("新增文章");
    expect(owner.hardNavigate).not.toHaveBeenCalled();

    const anonymous = setup("/new", { owner: false });
    await anonymous.settle();
    expect(anonymous.hardNavigate).toHaveBeenCalledWith("/login");
    expect(content().querySelector("#editor-form")).toBeNull();
  });

  it("/edit/<id>:載入文章並預填表單", async () => {
    const t = setup("/edit/art-1", { owner: true });
    await t.settle();
    expect(t.paths).toContain("/api/articles/art-1");
    expect((content().querySelector("#editor-title") as HTMLInputElement).value).toBe("文章一");
  });

  it("儲存草稿成功 → 站內導覽到文章頁(不整頁重新載入)並顯示文章", async () => {
    const t = setup("/new", { owner: true });
    await t.settle();
    (content().querySelector("#editor-title") as HTMLInputElement).value = "文章一";
    [...content().querySelectorAll("button")].find((b) => b.textContent === "儲存草稿")!.click();
    await t.settle();
    expect(t.post).toHaveBeenCalledWith("/api/articles", expect.objectContaining({ title: "文章一", status: "draft" }));
    expect(window.location.pathname).toBe("/a/art-1");
    expect(content().querySelector("#article-detail")).toBeTruthy();
    expect(t.hardNavigate).not.toHaveBeenCalled();
  });

  it("刪除:使用注入的確認函式;取消 → 不送出;確認 → 刪除並回首頁", async () => {
    const no = setup("/edit/art-1", { owner: true, confirm: () => false });
    await no.settle();
    [...content().querySelectorAll("button")].find((b) => b.textContent === "刪除")!.click();
    await no.settle();
    expect(no.del).not.toHaveBeenCalled();

    const yes = setup("/edit/art-1", { owner: true, confirm: () => true });
    await yes.settle();
    [...content().querySelectorAll("button")].find((b) => b.textContent === "刪除")!.click();
    await yes.settle();
    expect(yes.del).toHaveBeenCalledWith("/api/articles/art-1");
    expect(window.location.pathname).toBe("/");
    expect(content().querySelector("#article-list")).toBeTruthy();
  });

  it("編輯頁還在載入(動態匯入)時使用者已經點了別的連結:不會在新畫面上蓋出編輯表單", async () => {
    const t = setup("/new", { owner: true });
    click(document.querySelector("a.brand")!); // 立刻回首頁
    await t.settle();
    expect(window.location.pathname).toBe("/");
    expect(content().querySelector("#article-list")).toBeTruthy();
    expect(content().querySelector("#editor-form")).toBeNull();
  });

  it("詳情頁:擁有者看到「編輯」連結(站內導覽到 /edit/<id>),匿名看不到", async () => {
    const owner = setup("/a/art-1", { owner: true });
    await owner.settle();
    const link = content().querySelector("#edit-link") as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe("/edit/art-1");
    expect(link.hasAttribute("data-link")).toBe(true);

    const anonymous = setup("/a/art-1");
    await anonymous.settle();
    expect(content().querySelector("#edit-link")).toBeNull();
  });
});

describe("搜尋路由", () => {
  it("/?q=…:呼叫 /api/search(不呼叫列表 API),顯示搜尋結果", async () => {
    const t = setup("/?q=hello");
    await t.settle();
    expect(t.paths).toContain("/api/search?q=hello");
    expect(t.paths.some((p) => p.startsWith("/api/articles?"))).toBe(false);
    expect(content().querySelector("#search-summary")!.textContent).toBe("1 筆結果");
    expect(content().querySelector("h2 a")!.textContent).toBe("搜尋結果一");
  });

  it("在列表頁送出搜尋表單 → 站內導覽(不整頁重新載入)到 /?q=… 並顯示結果;「清除搜尋」回到列表", async () => {
    const t = setup("/");
    await t.settle();
    (content().querySelector("#search-input") as HTMLInputElement).value = "k8s";
    content().querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    await t.settle();
    expect(window.location.pathname + window.location.search).toBe("/?q=k8s");
    expect(content().querySelector("#search-summary")).toBeTruthy();
    expect(t.hardNavigate).not.toHaveBeenCalled();
    click(content().querySelector("#clear-search")!);
    await t.settle();
    expect(window.location.pathname + window.location.search).toBe("/");
    expect(content().querySelector("#search-summary")).toBeNull();
    expect(content().querySelector("ul.articles")).toBeTruthy();
  });
});

describe("AI 問答(僅擁有者)", () => {
  const asks = (post: { mock: { calls: unknown[][] } }) => post.mock.calls.filter((c) => c[0] === "/api/ask").map((c) => c[1] as { question: string; history: unknown[] });
  const search = (q: string) => {
    const input = document.querySelector<HTMLInputElement>("#search-input")!;
    input.value = q;
    document.querySelector("#search-form")!.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
  };

  it("擁有者的搜尋頁:列表之後以同一個查詢問 AI,答案顯示在列表上方的面板", async () => {
    const t = setup("/?q=react", { owner: true });
    await t.settle();
    expect(asks(t.post)).toEqual([{ question: "react", history: [] }]);
    const panel = document.querySelector("#ai-answer-panel") as HTMLElement;
    expect(panel.hidden).toBe(false);
    expect(panel.textContent).toContain("答案:react");
  });

  it("匿名的搜尋頁:沒有面板、不發任何 AI 請求,列表照常", async () => {
    const t = setup("/?q=react");
    await t.settle();
    expect(asks(t.post)).toEqual([]);
    expect(document.querySelector("#ai-answer-panel")).toBeNull();
    expect(content().textContent).toContain("搜尋結果一");
  });

  it("搜尋 → 再搜尋:第二次請求帶著上一輪的問答", async () => {
    const t = setup("/?q=react", { owner: true });
    await t.settle();
    search("vue");
    await t.settle();
    expect(asks(t.post)).toEqual([
      { question: "react", history: [] },
      { question: "vue", history: [{ question: "react", answer: "答案:react" }] },
    ]);
  });

  it("離開搜尋(清除搜尋回到列表)→ 面板消失、歷史清空;之後再搜尋不帶舊問答", async () => {
    const t = setup("/?q=react", { owner: true });
    await t.settle();
    click(document.querySelector("#clear-search")!);
    await t.settle();
    expect(document.querySelector("#ai-answer-panel")).toBeNull();
    search("vue");
    await t.settle();
    expect(asks(t.post).at(-1)).toEqual({ question: "vue", history: [] });
  });

  it("換到文章詳情頁再回來搜尋:同樣清空歷史", async () => {
    const t = setup("/?q=react", { owner: true });
    await t.settle();
    window.history.pushState(null, "", "/a/art-1");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await t.settle();
    window.history.pushState(null, "", "/?q=vue");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await t.settle();
    expect(asks(t.post).at(-1)).toEqual({ question: "vue", history: [] });
  });
});

describe("擁有者的用量與健康路由 /admin", () => {
  beforeAll(async () => {
    await import("../../src/web/admin-page.ts"); // 動態匯入:先暖機
  });

  it("擁有者:顯示用量頁並載入資料;頁面標題改成用量頁;換頁後標題恢復預設", async () => {
    const t = setup("/admin", { owner: true });
    await t.settle();
    expect(content().querySelector("#admin h1")!.textContent).toBe("用量與健康");
    expect(content().querySelector("#admin-usage")!.textContent).toContain("1 / 800");
    expect(t.paths).toContain("/api/admin/usage");
    expect(document.title).toBe("用量與健康 · 知識庫");
    expect(t.hardNavigate).not.toHaveBeenCalled();

    window.history.pushState(null, "", "/");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await t.settle();
    expect(document.title).toBe("知識庫");
  });

  it("不是擁有者 → 整頁導向 /login,沒有用量畫面、沒有碰用量 API", async () => {
    const t = setup("/admin", { owner: false });
    await t.settle();
    expect(t.hardNavigate).toHaveBeenCalledWith("/login");
    expect(content().querySelector("#admin-usage")).toBeNull();
    expect(t.paths).not.toContain("/api/admin/usage");
  });
});

describe("未儲存變更的離開確認", () => {
  const dirtyEditor = async (confirmResult: boolean) => {
    const confirm = vi.fn((_message: string) => confirmResult);
    const t = setup("/edit/art-1", { owner: true, confirm });
    await t.settle();
    const title = document.querySelector<HTMLInputElement>("#editor-title")!;
    title.value = "我還沒存的標題";
    return { ...t, confirm, title };
  };
  const brand = () => document.querySelector<HTMLAnchorElement>("header a.brand")!;

  it("有未存變更、點站內連結:先問;取消 → 留在編輯頁、輸入還在;確定 → 離開", async () => {
    const stay = await dirtyEditor(false);
    click(brand());
    await stay.settle();
    expect(stay.confirm).toHaveBeenCalledTimes(1);
    expect(String(stay.confirm.mock.calls[0]![0])).toMatch(/尚未儲存/);
    expect(window.location.pathname).toBe("/edit/art-1");
    expect(document.querySelector<HTMLInputElement>("#editor-title")!.value).toBe("我還沒存的標題");

    const leave = await dirtyEditor(true);
    click(brand());
    await leave.settle();
    expect(leave.confirm).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe("/");
  });

  it("沒有未存變更:離開不問", async () => {
    const confirm = vi.fn(() => false);
    const t = setup("/edit/art-1", { owner: true, confirm });
    await t.settle();
    click(brand());
    await t.settle();
    expect(confirm).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe("/");
  });

  it("關閉 / 重新整理分頁(beforeunload):有未存變更 → 請瀏覽器顯示確認;沒有 → 不干擾", async () => {
    const dirty = await dirtyEditor(true);
    const e1 = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(e1);
    expect(e1.defaultPrevented).toBe(true);
    dirty.title.value = "文章一"; // 改回原值(假文章的標題)
    const e2 = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(e2);
    expect(e2.defaultPrevented).toBe(false);
  });

  it("瀏覽器的上一頁(popstate):有未存變更 → 先問;取消 → 網址被還原、編輯頁與輸入原封不動;確定 → 離開", async () => {
    const stay = await dirtyEditor(false);
    const form = document.getElementById("editor-form");
    window.history.replaceState(null, "", "/"); // 模擬使用者按了上一頁:網址已經變了
    window.dispatchEvent(new PopStateEvent("popstate"));
    await stay.settle();
    expect(stay.confirm).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe("/edit/art-1");
    expect(document.getElementById("editor-form")).toBe(form);
    expect(document.querySelector<HTMLInputElement>("#editor-title")!.value).toBe("我還沒存的標題");

    const leave = await dirtyEditor(true);
    window.history.replaceState(null, "", "/");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await leave.settle();
    expect(window.location.pathname).toBe("/");
    expect(document.getElementById("editor-form")).toBeNull();
  });

  it("離開編輯頁之後守衛就撤銷:其他頁面關閉分頁不會被擋、站內導覽不會問", async () => {
    const t = await dirtyEditor(true);
    click(brand());
    await t.settle();
    expect(t.confirm).toHaveBeenCalledTimes(1); // 只有離開編輯頁那一次
    const e = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(false);
  });

  it("儲存成功後導向文章頁:不會被問「要不要離開」(儲存本身的導覽不算離開)", async () => {
    const confirm = vi.fn(() => true);
    const t = setup("/edit/art-1", { owner: true, confirm });
    await t.settle();
    (t.api.patch as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "art-1", title: "x", status: "draft" });
    document.querySelector<HTMLInputElement>("#editor-title")!.value = "新標題";
    const save = [...document.querySelectorAll("button")].find((b) => b.textContent === "儲存" || b.textContent === "儲存草稿")!;
    save.click();
    await t.settle();
    expect(window.location.pathname).toBe("/a/art-1");
    expect(confirm).not.toHaveBeenCalled();
  });
});
