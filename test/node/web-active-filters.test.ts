// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderActiveFilters } from "../../src/web/active-filters.ts";
import { createApi, type Api } from "../../src/web/api.ts";
import type { HomeRoute } from "../../src/web/router.ts";

const T1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const T2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CAT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const route = (tags: string[], extra: Partial<HomeRoute> = {}): HomeRoute => ({ name: "home", page: 1, category: null, tags, ...extra });
const flush = () => new Promise((r) => setTimeout(r, 0));

function setup(get: (path: string) => Promise<unknown>) {
  const api = { get: vi.fn(get) } as unknown as Api & { get: ReturnType<typeof vi.fn> };
  const navigate = vi.fn();
  return { api, navigate };
}
beforeEach(() => document.body.replaceChildren());

describe("目前的標籤篩選(搜尋列底下的可移除膠囊)", () => {
  it("沒有標籤篩選 → 隱藏且不打 API", () => {
    const { api, navigate } = setup(async () => ({ tags: [] }));
    const box = renderActiveFilters(route([]), { api, navigate });
    expect(box.hidden).toBe(true);
    expect(api.get).not.toHaveBeenCalled();
  });

  it("每個標籤一顆膠囊,名稱來自 /api/tags(以文字呈現)", async () => {
    const { api, navigate } = setup(async () => ({ tags: [{ id: T1, name: "photoshop" }, { id: T2, name: "<b>x</b>" }] }));
    const box = renderActiveFilters(route([T1, T2]), { api, navigate });
    document.body.append(box);
    await flush();
    expect(box.hidden).toBe(false);
    expect([...box.querySelectorAll(".filter-chip-name")].map((n) => n.textContent)).toEqual(["photoshop", "<b>x</b>"]);
    expect(box.querySelector("b")).toBeNull();
    expect(box.querySelector(`button[data-remove-tag-id="${T1}"]`)!.getAttribute("aria-label")).toBe("移除標籤篩選:photoshop");
  });

  it("按 × 只取消那個標籤:搜尋模式保留 q 與其他標籤,回到第 1 頁", async () => {
    const { api, navigate } = setup(async () => ({ tags: [{ id: T1, name: "a" }, { id: T2, name: "b" }] }));
    const box = renderActiveFilters(route([T1, T2], { page: 1, q: "photoshop" }), { api, navigate });
    await flush();
    (box.querySelector(`button[data-remove-tag-id="${T1}"]`) as HTMLButtonElement).click();
    expect(navigate).toHaveBeenCalledWith(`/?q=photoshop&tags=${T2}`);
  });

  it("列表模式取消最後一個標籤 → 保留分類", async () => {
    const { api, navigate } = setup(async () => ({ tags: [{ id: T1, name: "a" }] }));
    const box = renderActiveFilters(route([T1], { category: CAT }), { api, navigate });
    await flush();
    (box.querySelector(".filter-chip-remove") as HTMLButtonElement).click();
    expect(navigate).toHaveBeenCalledWith(`/?category=${CAT}`);
  });

  it("兩個以上才有「全部清除」;按下去清掉所有標籤、保留 q", async () => {
    const { api, navigate } = setup(async () => ({ tags: [{ id: T1, name: "a" }, { id: T2, name: "b" }] }));
    const one = renderActiveFilters(route([T1]), { api, navigate });
    expect(one.querySelector(".filter-clear-all")).toBeNull();
    const two = renderActiveFilters(route([T1, T2], { q: "k8s" }), { api, navigate });
    await flush();
    (two.querySelector(".filter-clear-all") as HTMLButtonElement).click();
    expect(navigate).toHaveBeenCalledWith("/?q=k8s");
  });

  it("名稱載入失敗或標籤已被刪除:膠囊仍在、仍可移除", async () => {
    const failing = setup(async () => {
      throw new Error("boom");
    });
    const a = renderActiveFilters(route([T1], { q: "x" }), failing);
    await flush();
    expect(a.querySelectorAll(".filter-chip").length).toBe(1);
    (a.querySelector(".filter-chip-remove") as HTMLButtonElement).click();
    expect(failing.navigate).toHaveBeenCalledWith("/?q=x");

    const gone = setup(async () => ({ tags: [{ id: T2, name: "b" }] }));
    const b = renderActiveFilters(route([T1]), gone);
    await flush();
    expect(b.querySelector(".filter-chip-name")!.textContent).toBe("(未知的標籤)");
  });

  it("同一個 api 實例只載一次標籤;失敗不快取", async () => {
    const ok = setup(async () => ({ tags: [{ id: T1, name: "a" }] }));
    renderActiveFilters(route([T1]), ok);
    renderActiveFilters(route([T1]), ok);
    await flush();
    expect(ok.api.get).toHaveBeenCalledTimes(1);

    let fail = true;
    const flaky = setup(async () => {
      if (fail) throw new Error("x");
      return { tags: [{ id: T1, name: "a" }] };
    });
    renderActiveFilters(route([T1]), flaky);
    await flush();
    fail = false;
    const again = renderActiveFilters(route([T1]), flaky);
    await flush();
    expect(flaky.api.get).toHaveBeenCalledTimes(2);
    expect(again.querySelector(".filter-chip-name")!.textContent).toBe("a");
  });

  it("快取裡沒有的標籤(例如剛在編輯器新建的)→ 重新載入一次,顯示真名,不是「(未知的標籤)」", async () => {
    let calls = 0;
    const s = setup(async () => (++calls === 1 ? { tags: [{ id: T1, name: "a" }] } : { tags: [{ id: T1, name: "a" }, { id: T2, name: "新標籤" }] }));
    renderActiveFilters(route([T1]), s);
    await flush(); // 第一次:快取載入,只有 T1
    const box = renderActiveFilters(route([T2]), s); // 使用者之後新建了 T2 並用它篩選
    await flush();
    await flush();
    expect(box.querySelector(".filter-chip-name")!.textContent).toBe("新標籤");
    expect(s.api.get).toHaveBeenCalledTimes(2);
  });

  it("重新載入失敗:已知的標籤仍顯示真名(用舊快取),只有未知的那個顯示替代文字;膠囊都可移除", async () => {
    let calls = 0;
    const s = setup(async () => {
      if (++calls === 1) return { tags: [{ id: T1, name: "a" }] };
      throw new Error("offline");
    });
    renderActiveFilters(route([T1]), s);
    await flush();
    const box = renderActiveFilters(route([T1, T2]), s);
    await flush();
    await flush();
    expect([...box.querySelectorAll(".filter-chip-name")].map((n) => n.textContent)).toEqual(["a", "(未知的標籤)"]);
    expect(box.querySelectorAll(".filter-chip-remove").length).toBe(2);
  });

  it("標籤真的被刪了:重載一次後仍找不到 → 顯示替代文字,該次渲染總共只多 1 個請求(不迴圈)", async () => {
    const s = setup(async () => ({ tags: [{ id: T1, name: "a" }] }));
    renderActiveFilters(route([T1]), s);
    await flush();
    const box = renderActiveFilters(route([T2]), s);
    await flush();
    await flush();
    await flush();
    expect(box.querySelector(".filter-chip-name")!.textContent).toBe("(未知的標籤)");
    expect(s.api.get).toHaveBeenCalledTimes(2);
  });
});

describe("標籤被改動之後,名稱快取跟著失效(經由真實的 createApi)", () => {
  // 一個會記住標籤名稱的假伺服器:GET /api/tags 回目前名稱;PATCH /api/tags/:id 依 patchStatus 回應,成功才真的改名
  function realApi(patchStatus = 200) {
    let name = "舊名";
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      const method = init?.method ?? "GET";
      if (method === "GET" && path === "/api/tags") return new Response(JSON.stringify({ tags: [{ id: T1, name }] }), { status: 200 });
      if (method === "PATCH" && path === `/api/tags/${T1}`) {
        if (patchStatus === 200) name = "新名";
        return new Response(patchStatus === 200 ? "{}" : JSON.stringify({ code: "conflict", message: "名稱重複" }), { status: patchStatus });
      }
      return new Response("{}", { status: 200 });
    });
    const api = createApi({ fetch: fetchMock as unknown as typeof fetch, onUnauthorized: () => {} });
    const tagGets = () => fetchMock.mock.calls.filter((c) => String(c[0]) === "/api/tags" && (c[1]?.method ?? "GET") === "GET").length;
    return { api, tagGets, navigate: vi.fn() };
  }
  const nameOf = (box: HTMLElement) => box.querySelector(".filter-chip-name")!.textContent;

  it("改名成功後,同一個分頁下次渲染就顯示新名稱,不是舊快取", async () => {
    const s = realApi();
    renderActiveFilters(route([T1]), s);
    await flush();
    await s.api.patch(`/api/tags/${T1}`, { name: "新名" });
    const box = renderActiveFilters(route([T1]), s);
    await flush();
    await flush();
    expect(nameOf(box)).toBe("新名");
    expect(s.tagGets()).toBe(2);
  });

  it("改名失敗(例如名稱重複 409)→ 沒有任何東西被改,快取不失效,下次渲染不多打請求", async () => {
    const s = realApi(409);
    renderActiveFilters(route([T1]), s);
    await flush();
    await expect(s.api.patch(`/api/tags/${T1}`, { name: "重複" })).rejects.toMatchObject({ status: 409 });
    const box = renderActiveFilters(route([T1]), s);
    await flush();
    expect(nameOf(box)).toBe("舊名");
    expect(s.tagGets()).toBe(1);
  });

  it("不是標籤的變更(例如改文章)不影響標籤名稱快取", async () => {
    const s = realApi();
    renderActiveFilters(route([T1]), s);
    await flush();
    await s.api.patch("/api/articles/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", { title: "x" });
    await s.api.post("/api/categories", { name: "c" });
    renderActiveFilters(route([T1]), s);
    await flush();
    expect(s.tagGets()).toBe(1);
  });

  it.each([
    ["新增", (a: Api) => a.post("/api/tags", { name: "n" })],
    ["合併", (a: Api) => a.post(`/api/tags/${T1}/merge`, { targetId: T2 })],
    ["刪除", (a: Api) => a.delete(`/api/tags/${T1}`)],
  ])("標籤%s成功後同樣讓快取失效", async (_label, mutate) => {
    const s = realApi();
    renderActiveFilters(route([T1]), s);
    await flush();
    await mutate(s.api);
    renderActiveFilters(route([T1]), s);
    await flush();
    expect(s.tagGets()).toBe(2);
  });
});
