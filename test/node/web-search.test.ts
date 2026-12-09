// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Api } from "../../src/web/api.ts";
import type { HomeRoute } from "../../src/web/router.ts";
import { renderSearchForm, renderSearchResults } from "../../src/web/search.ts";
import type { TurnstileHandlers, WidgetHandle } from "../../src/web/turnstile.ts";

const T1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const T2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const item = (id: string, over: Record<string, unknown> = {}) => ({
  id, title: `文章 ${id}`, excerpt: `摘要 ${id}`, categoryId: null, categoryName: null, tags: [{ id: T1, name: "react" }], createdAt: "2026-10-01T00:00:00+00:00", ...over,
});
const route = (q: string, tags: string[] = []): HomeRoute & { q: string } => ({ name: "home", page: 1, category: null, tags, q });

let root: HTMLElement;
beforeEach(() => {
  document.body.replaceChildren();
  root = document.createElement("div");
  document.body.append(root);
});

function setup(handler: (path: string, options?: { turnstileToken?: string }) => unknown | Promise<unknown>) {
  const get = vi.fn(async (path: string, options?: { turnstileToken?: string }) => handler(path, options));
  const navigate = vi.fn();
  const handle: WidgetHandle = { reset: vi.fn(), remove: vi.fn() };
  let handlers!: TurnstileHandlers;
  const renderTurnstile = vi.fn(async (_c: HTMLElement, _k: string, h: TurnstileHandlers, _a?: string) => {
    handlers = h;
    return handle;
  });
  const deps = { api: { get } as unknown as Api, navigate, renderTurnstile };
  const q = <T extends HTMLElement>(sel: string) => root.querySelector(sel) as T | null;
  return { get, navigate, handle, renderTurnstile, deps, q, handlers: () => handlers, render: (r: HomeRoute & { q: string }, d: object = deps) => renderSearchResults(root, d as never, r) };
}

describe("搜尋表單", () => {
  it("有標籤的搜尋欄(label、maxlength 200、帶入目前的 q);送出 → 站內導覽到搜尋網址(保留標籤、回到第 1 頁)", () => {
    const navigate = vi.fn();
    const form = renderSearchForm({ name: "home", page: 3, category: null, tags: [T1], q: "舊的" }, { navigate });
    document.body.append(form);
    const input = form.querySelector("input") as HTMLInputElement;
    expect(form.getAttribute("role")).toBe("search");
    expect(form.querySelector("label")!.textContent).toBe("搜尋");
    expect(input.getAttribute("maxlength")).toBe("200");
    expect(input.value).toBe("舊的");
    input.value = "  k8s 網路  ";
    const event = new Event("submit", { cancelable: true, bubbles: true });
    form.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(navigate).toHaveBeenCalledWith(`/?q=k8s%20%E7%B6%B2%E8%B7%AF&tags=${T1}`);
  });

  it("送出空白 → 離開搜尋模式(回到列表,保留標籤與分類);只有空白不算搜尋", () => {
    const navigate = vi.fn();
    const form = renderSearchForm({ name: "home", page: 1, category: null, tags: [T1] }, { navigate });
    (form.querySelector("input") as HTMLInputElement).value = "   ";
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(navigate).toHaveBeenCalledWith(`/?tags=${T1}`);
  });

  it("q 只被當成文字放進 input 的 value,不會被解析成 HTML", () => {
    const form = renderSearchForm({ name: "home", page: 1, category: null, tags: [], q: '"><img src=x onerror=alert(1)>' }, { navigate: vi.fn() });
    document.body.append(form);
    expect(form.querySelector("img")).toBeNull();
    expect((form.querySelector("input") as HTMLInputElement).value).toBe('"><img src=x onerror=alert(1)>');
  });
});

describe("搜尋結果", () => {
  it("呼叫 /api/search(q 以 URL 編碼、標籤以逗號相接,沒有頁碼與分類);結果以文字呈現並連到文章頁;語意搜尋成功時沒有提示", async () => {
    const t = setup(() => ({ items: [item("a", { title: '<img src=x onerror="window.__p=1">', excerpt: "<script>window.__p=2</script>" })], semantic: true }));
    await t.render(route("k8s 網路", [T1, T2]));
    expect(t.get).toHaveBeenCalledWith(`/api/search?q=k8s%20%E7%B6%B2%E8%B7%AF&tags=${T1},${T2}`, undefined);
    expect(root.querySelector("img, script")).toBeNull();
    expect(t.q("h2 a")!.textContent).toContain("<img");
    expect(t.q("h2 a")!.getAttribute("href")).toBe("/a/a");
    expect(t.q("#search-notice")).toBeNull();
    expect(t.q("#list-status")!.textContent).toBe("");
    expect(t.q("#search-summary")!.textContent).toBe("1 筆結果");
    expect(t.q("form#search-form")).not.toBeNull();
  });

  it("沒有結果 → 「沒有符合的文章」;有「清除搜尋」連結回到列表", async () => {
    const t = setup(() => ({ items: [], semantic: true }));
    await t.render(route("zzz"));
    expect(root.textContent).toContain("沒有符合的文章");
    const clear = t.q<HTMLAnchorElement>("#clear-search")!;
    expect(clear.getAttribute("href")).toBe("/");
    expect(clear.hasAttribute("data-link")).toBe(true);
  });

  it("標籤徽章在搜尋模式下切換標籤:保留 q、不帶頁碼", async () => {
    const t = setup(() => ({ items: [item("a")], semantic: true }));
    await t.render(route("x", []));
    (t.q(`button[data-tag-id="${T1}"]`) as HTMLButtonElement).click();
    expect(t.navigate).toHaveBeenCalledWith(`/?q=x&tags=${T1}`);
  });

  it("載入失敗 → 固定訊息(ApiError 用它的訊息,其他一律通用);形狀不對也是通用訊息", async () => {
    const a = setup(() => { throw new ApiError(400, "query_too_long", "查詢最多 200 字"); });
    await a.render(route("x"));
    expect(a.q('[role="alert"]')!.textContent).toBe("查詢最多 200 字");
    const b = setup(() => { throw new Error("SECRET-INTERNAL"); });
    await b.render(route("x"));
    expect(b.q('[role="alert"]')!.textContent).toBe("搜尋失敗,請稍後再試");
    expect(root.textContent).not.toContain("SECRET-INTERNAL");
    const c = setup(() => ({ items: "oops" }));
    await c.render(route("x"));
    expect(c.q('[role="alert"]')!.textContent).toBe("搜尋失敗,請稍後再試");
  });
});

describe("降級提示", () => {
  it.each([
    ["rate", "查詢太頻繁,已改用關鍵字搜尋;稍後再試即可使用語意搜尋。"],
    ["quota", "語意搜尋暫時無法使用,已改用關鍵字搜尋。"],
  ])("%s:顯示固定提示(role=status),仍顯示關鍵字結果,沒有驗證小工具", async (degraded, text) => {
    const t = setup(() => ({ items: [item("a")], semantic: false, degraded }));
    await t.render(route("x"));
    expect(t.q("#search-notice")!.textContent).toBe(text);
    expect(t.q("#search-notice")!.getAttribute("role")).toBe("status");
    expect(t.q("h2 a")).not.toBeNull();
    expect(t.renderTurnstile).not.toHaveBeenCalled();
  });

  it("沒有 degraded 也沒有語意(舊格式或未知值)→ 只顯示通用的關鍵字提示,不出錯", async () => {
    const t = setup(() => ({ items: [item("a")], semantic: false, degraded: "something-new" }));
    await t.render(route("x"));
    expect(t.q("#search-notice")!.textContent).toBe("目前以關鍵字搜尋。");
  });
});

describe("challenge:要求人機驗證", () => {
  const challenge = (siteKey: unknown = "site-key") => ({ items: [item("kw")], semantic: false, degraded: "challenge", siteKey });

  it("顯示提示與小工具(以回應的 siteKey、action: search 渲染);關鍵字結果照常顯示", async () => {
    const t = setup(() => challenge());
    await t.render(route("x"));
    expect(t.q("#search-notice")!.textContent).toContain("完成驗證");
    expect(t.renderTurnstile).toHaveBeenCalledTimes(1);
    const [container, siteKey, , action] = t.renderTurnstile.mock.calls[0]!;
    expect(container).toBe(t.q("#search-challenge"));
    expect(siteKey).toBe("site-key");
    expect(action).toBe("search");
    expect(t.q("h2 a")).not.toBeNull();
  });

  it("通過驗證 → 以令牌重新搜尋(X-Turnstile-Token);語意成功後移除小工具與提示,結果換成語意結果", async () => {
    let call = 0;
    const t = setup((_p, options) => (++call === 1 ? challenge() : (expect(options).toEqual({ turnstileToken: "tok-1" }), { items: [item("sem1"), item("sem2")], semantic: true })));
    await t.render(route("x"));
    t.handlers().onToken("tok-1");
    await vi.waitFor(() => expect(t.q("#search-summary")!.textContent).toBe("2 筆結果"));
    expect(t.get).toHaveBeenCalledTimes(2);
    expect(t.get.mock.calls[1]![0]).toBe(t.get.mock.calls[0]![0]);
    expect(t.handle.remove).toHaveBeenCalledTimes(1);
    expect(t.q("#search-challenge")).toBeNull();
    expect(t.q("#search-notice")).toBeNull();
  });

  it("令牌是單次使用:再次被要求驗證 → 重設同一個小工具(不重複渲染第二個)", async () => {
    const t = setup(() => challenge());
    await t.render(route("x"));
    t.handlers().onToken("tok-1");
    await vi.waitFor(() => expect(t.get).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(t.handle.reset).toHaveBeenCalledTimes(1));
    expect(t.renderTurnstile).toHaveBeenCalledTimes(1);
    expect(root.querySelectorAll("#search-challenge")).toHaveLength(1);
  });

  it("沒有渲染器、沒有 siteKey、或小工具載入失敗 / 回報錯誤 → 固定的提示(fail closed:不放行、不丟錯),仍有關鍵字結果", async () => {
    const noRenderer = setup(() => challenge());
    await noRenderer.render(route("x"), { api: noRenderer.deps.api, navigate: vi.fn() });
    expect(noRenderer.q("#search-notice")!.textContent).toContain("完成驗證");
    expect(noRenderer.q("#search-challenge")).toBeNull();

    const noKey = setup(() => challenge(null));
    await noKey.render(route("x"));
    expect(noKey.renderTurnstile).not.toHaveBeenCalled();

    const failing = setup(() => challenge());
    failing.renderTurnstile.mockRejectedValueOnce(new Error("SECRET-LOAD"));
    await failing.render(route("x"));
    expect(failing.q("#search-notice")!.textContent).toBe("驗證元件無法載入,目前只能使用關鍵字搜尋。");
    expect(root.textContent).not.toContain("SECRET-LOAD");

    const errored = setup(() => challenge());
    await errored.render(route("x"));
    errored.handlers().onError();
    expect(errored.q("#search-notice")!.textContent).toBe("驗證元件發生錯誤,請稍後再試。");
  });

  it("令牌過期(onExpire)→ 重設小工具,不送出請求", async () => {
    const t = setup(() => challenge());
    await t.render(route("x"));
    t.handlers().onExpire();
    expect(t.handle.reset).toHaveBeenCalledTimes(1);
    expect(t.get).toHaveBeenCalledTimes(1);
  });
});

describe("過期回應守衛", () => {
  it("先搜 A 再搜 B,A 晚到的回應不會蓋掉 B", async () => {
    const releases: Record<string, (v: unknown) => void> = {};
    const t = setup((path) => new Promise((r) => (releases[path] = r)));
    const a = t.render(route("a"));
    const b = t.render(route("b"));
    releases["/api/search?q=b"]!({ items: [item("B")], semantic: true });
    await b;
    releases["/api/search?q=a"]!({ items: [item("A")], semantic: true });
    await a;
    expect(root.textContent).toContain("文章 B");
    expect(root.textContent).not.toContain("文章 A");
  });

  it("換頁後才抵達的「令牌重新搜尋」回應不會蓋掉新畫面(也不會動到舊的小工具)", async () => {
    let finish: (v: unknown) => void = () => {};
    let call = 0;
    const t = setup(() => (++call === 1 ? { items: [item("kw")], semantic: false, degraded: "challenge", siteKey: "k" } : new Promise((r) => (finish = r))));
    await t.render(route("x"));
    t.handlers().onToken("tok");
    await vi.waitFor(() => expect(t.get).toHaveBeenCalledTimes(2));
    const other = setup(() => ({ items: [item("NEW")], semantic: true }));
    await other.render(route("y"));
    finish({ items: [item("LATE")], semantic: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(root.textContent).toContain("文章 NEW");
    expect(root.textContent).not.toContain("文章 LATE");
  });
  it("過期的 challenge 回應(使用者已經換了搜尋)不會再渲染小工具(不留下孤兒小工具)", async () => {
    const releases: Record<string, (v: unknown) => void> = {};
    const t = setup((path) => new Promise((r) => (releases[path] = r)));
    const a = t.render(route("a"));
    const b = t.render(route("b"));
    releases["/api/search?q=b"]!({ items: [], semantic: true });
    await b;
    releases["/api/search?q=a"]!({ items: [item("kw")], semantic: false, degraded: "challenge", siteKey: "k" });
    await a;
    expect(t.renderTurnstile).not.toHaveBeenCalled();
  });

  it("小工具還在載入時使用者已經離開 → 載入完成後立刻移除它(不殘留),也不寫入新畫面", async () => {
    let finishRender: (h: WidgetHandle) => void = () => {};
    const t = setup(() => ({ items: [item("kw")], semantic: false, degraded: "challenge", siteKey: "k" }));
    t.renderTurnstile.mockImplementationOnce(() => new Promise<WidgetHandle>((r) => (finishRender = r)));
    const first = t.render(route("x"));
    await vi.waitFor(() => expect(t.renderTurnstile).toHaveBeenCalledTimes(1));
    const other = setup(() => ({ items: [item("NEW")], semantic: true }));
    await other.render(route("y")); // 換了搜尋(同一個 root)
    finishRender(t.handle);
    await first;
    expect(t.handle.remove).toHaveBeenCalledTimes(1);
    expect(root.textContent).toContain("文章 NEW");
  });
});
