// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Api } from "../../src/web/api.ts";
import { createAiConversation } from "../../src/web/ai-answer.ts";
import type { HomeRoute } from "../../src/web/router.ts";
import { renderSearchResults } from "../../src/web/search.ts";

//搜尋時「文章列表回來之後才發 AI 問答請求」,
// 讓列表請求先把查詢向量放進伺服器端快取、AI 請求直接取用,一次搜尋只嵌入一次。
// 另外:匿名(或判斷不出是不是擁有者)看不到入口,也不會發任何 AI 請求。
const T1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const item = (id: string) => ({ id, title: `文章 ${id.slice(0, 4)}`, excerpt: "摘要", categoryId: null, categoryName: null, tags: [], createdAt: "2026-10-01T00:00:00+00:00" });
const route = (q: string): HomeRoute & { q: string } => ({ name: "home", page: 1, category: null, tags: [], q });

let root: HTMLElement;
beforeEach(() => {
  document.body.replaceChildren();
  root = document.createElement("div");
  document.body.append(root);
});

interface Deferred {
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
}
function setup(owner: boolean | "throws" = true) {
  const gets: Array<Deferred & { path: string }> = [];
  const posts: Array<Deferred & { body: unknown }> = [];
  const log: string[] = [];
  const api = {
    get: vi.fn((path: string) => new Promise((resolve, reject) => (log.push(`get ${path}`), gets.push({ path, resolve, reject })))),
    post: vi.fn((path: string, body?: unknown) => new Promise((resolve, reject) => (log.push(`post ${path}`), posts.push({ body: JSON.parse(JSON.stringify(body)), resolve, reject })))),
  };
  const navigate = vi.fn();
  const ai = createAiConversation({ api: api as unknown as Api, navigate });
  const isOwner = owner === "throws" ? () => Promise.reject(new Error("x")) : () => Promise.resolve(owner);
  const render = (q: string) => renderSearchResults(root, { api: api as unknown as Api, navigate, isOwner, ai }, route(q));
  return { api, gets, posts, log, render, ai, navigate };
}
const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};
const list = (ids: string[]) => ({ items: ids.map(item), semantic: true });

describe("擁有者:文章列表先、AI 請求後", () => {
  it("剛開始搜尋時只有列表請求,還沒有 AI 請求;容器已在頁面上但隱藏", async () => {
    const s = setup();
    void s.render("k8s");
    await flush();
    expect(s.log).toEqual(["get /api/search?q=k8s"]);
    const panel = root.querySelector<HTMLElement>("#ai-answer-panel")!;
    expect(panel).not.toBeNull();
    expect(panel.hidden).toBe(true);
    // 在列表之前(畫面最上方,搜尋表單之後)
    expect(root.querySelector("#search-form")!.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("列表成功 → 先畫出列表,再以同一個查詢發 AI 請求(歷史為空)", async () => {
    const s = setup();
    const done = s.render("k8s");
    await flush();
    s.gets[0]!.resolve(list([T1]));
    await flush();

    expect(root.querySelector("#search-summary")?.textContent).toBe("1 筆結果");
    expect(s.log).toEqual(["get /api/search?q=k8s", "post /api/ask"]);
    expect(s.posts[0]!.body).toEqual({ question: "k8s", history: [] });
    s.posts[0]!.resolve({ answer: "答案", sources: [] });
    await done;
  });

  it("列表失敗 → 先顯示錯誤,AI 請求仍會發出", async () => {
    const s = setup();
    void s.render("k8s");
    await flush();
    s.gets[0]!.reject(new ApiError(502, "data_unavailable", "資料服務暫時無法使用"));
    await flush();
    expect(root.querySelector("[role=alert]")?.textContent).toBe("資料服務暫時無法使用");
    expect(s.log).toEqual(["get /api/search?q=k8s", "post /api/ask"]);
  });

  it("列表降級(語意搜尋不可用)→ AI 請求仍會發出", async () => {
    const s = setup();
    void s.render("k8s");
    await flush();
    s.gets[0]!.resolve({ items: [item(T1)], semantic: false, degraded: "quota" });
    await flush();
    expect(s.log).toEqual(["get /api/search?q=k8s", "post /api/ask"]);
  });

  it("被較新的搜尋取代的列表請求,不論成功或失敗,都不會觸發它的 AI 請求", async () => {
    const s = setup();
    void s.render("舊的");
    await flush();
    void s.render("新的");
    await flush();
    s.gets[0]!.resolve(list([T1])); // 舊的成功
    await flush();
    expect(s.log).toEqual(["get /api/search?q=%E8%88%8A%E7%9A%84", "get /api/search?q=%E6%96%B0%E7%9A%84"]);
    s.gets[1]!.resolve(list([T1]));
    await flush();
    expect(s.posts).toHaveLength(1);
    expect((s.posts[0]!.body as { question: string }).question).toBe("新的");
  });

  it("舊搜尋的列表失敗也不會觸發 AI 請求", async () => {
    const s = setup();
    void s.render("舊的");
    await flush();
    void s.render("新的");
    await flush();
    s.gets[0]!.reject(new ApiError(502, "data_unavailable", "x"));
    await flush();
    expect(s.posts).toEqual([]);
  });
});

describe("匿名或判斷不出身分:沒有入口、沒有 AI 請求", () => {
  it.each([[false], ["throws" as const]])("isOwner = %s", async (owner) => {
    const s = setup(owner);
    const done = s.render("k8s");
    await flush();
    s.gets[0]!.resolve(list([T1]));
    await done;
    await flush();
    expect(root.querySelector("#ai-answer-panel")).toBeNull();
    expect(s.api.post).not.toHaveBeenCalled();
    expect(root.querySelector("#search-summary")?.textContent).toBe("1 筆結果"); // 列表照常
  });

  it("同一個對話物件先在擁有者的搜尋頁掛上容器,之後身分變成匿名的搜尋頁(例如工作階段過期)也不會發 AI 請求", async () => {
    const s = setup(true);
    const first = s.render("k8s");
    await flush();
    s.gets[0]!.resolve(list([T1]));
    await flush();
    expect(s.posts).toHaveLength(1); // 擁有者:有發
    s.posts[0]!.resolve({ answer: "答案", sources: [] });
    await first;

    const anonymous = renderSearchResults(root, { api: s.api as unknown as Api, navigate: s.navigate, isOwner: () => Promise.resolve(false), ai: s.ai }, route("vue"));
    await flush();
    s.gets[1]!.resolve(list([T1]));
    await anonymous;
    await flush();
    expect(s.posts).toHaveLength(1); // 匿名:沒有新的請求
  });

  it("沒有注入 ai / isOwner(例如舊的呼叫端)→ 同樣沒有入口", async () => {
    const get = vi.fn(async () => list([T1]));
    await renderSearchResults(root, { api: { get } as unknown as Api, navigate: vi.fn() }, route("k8s"));
    expect(root.querySelector("#ai-answer-panel")).toBeNull();
  });
});
