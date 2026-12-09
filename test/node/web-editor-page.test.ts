// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Api } from "../../src/web/api.ts";
import { renderEditor } from "../../src/web/editor-page.ts";

const CAT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const SUB = "cccccccc-cccc-4ccc-8ccc-dddddddddddd";
const TAG1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TAG2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ART = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const article = (over: Record<string, unknown> = {}) => ({
  id: ART, title: "舊標題", contentMd: "舊內文", status: "draft",
  category: { id: SUB, name: "Frontend", parentId: CAT }, tags: [{ id: TAG1, name: "react" }],
  createdAt: "2026-10-01T00:00:00+00:00", updatedAt: "2026-10-02T00:00:00+00:00", ...over,
});

let root: HTMLElement;
beforeEach(() => {
  document.body.replaceChildren();
  document.title = "";
  root = document.createElement("div");
  document.body.append(root);
});

interface Opts {
  owner?: boolean;
  article?: unknown;
  getError?: (path: string) => Error | undefined;
  post?: (path: string, body: unknown) => unknown | Promise<unknown>;
  patch?: (path: string, body: unknown) => unknown | Promise<unknown>;
  del?: (path: string) => unknown | Promise<unknown>;
  confirm?: boolean;
  attachments?: unknown;
  putFile?: (upload: { uploadUrl: string; apikey: string }, file: File) => Promise<void>;
}
function setup(target: { mode: "new" } | { mode: "edit"; id: string }, o: Opts = {}) {
  const get = vi.fn(async (path: string) => {
    const err = o.getError?.(path);
    if (err) throw err;
    if (path === "/api/categories") return { categories: [{ id: CAT, name: "Programming", parentId: null }, { id: SUB, name: "Frontend", parentId: CAT }] };
    if (path === "/api/tags") return { tags: [{ id: TAG1, name: "react" }, { id: TAG2, name: "vue" }] };
    if (path.endsWith("/attachments")) return o.attachments ?? { folders: [], attachments: [] };
    if (path.startsWith("/api/articles/")) return o.article ?? article();
    throw new Error(`unexpected GET ${path}`);
  });
  const post = vi.fn(async (path: string, body: unknown) => (o.post ? o.post(path, body) : { id: ART, title: "x", status: "draft" }));
  const patch = vi.fn(async (path: string, body: unknown) => (o.patch ? o.patch(path, body) : { id: ART, title: "x", status: "draft" }));
  const del = vi.fn(async (path: string) => (o.del ? o.del(path) : { deleted: true }));
  const api = { get, post, patch, delete: del } as unknown as Api;
  const navigate = vi.fn();
  const goToLogin = vi.fn();
  const confirm = vi.fn(() => o.confirm ?? true);
  const renderPreview = vi.fn(async (md: string) => document.createTextNode(md));
  const putFile = vi.fn(o.putFile ?? (async () => undefined));
  const setLeaveGuard = vi.fn();
  const deps = { api, navigate, goToLogin, isOwner: async () => o.owner ?? true, confirm, renderPreview, putFile, setLeaveGuard };
  const render = (t = target) => renderEditor(root, deps, t);
  const q = <T extends HTMLElement>(sel: string) => root.querySelector(sel) as T | null;
  const btn = (label: string) => [...root.querySelectorAll("button")].find((b) => b.textContent === label) as HTMLButtonElement | undefined;
  const labels = () => [...root.querySelectorAll("button")].map((b) => b.textContent).filter((t) => !["粗體", "斜體", "標題", "引用", "清單", "編號", "程式碼", "連結", "編輯", "預覽", "新增標籤", "加入連結", "建立資料夾"].includes(t ?? ""));
  const fill = (title: string, content?: string) => {
    const t = q<HTMLInputElement>("#editor-title")!;
    t.value = title;
    if (content !== undefined) q<HTMLTextAreaElement>("textarea")!.value = content;
  };
  /** 最後一次登記的離開守卫(null = 已撤銷或從未登記) */
  const guard = () => (setLeaveGuard.mock.calls.at(-1)?.[0] ?? null) as { isDirty: () => boolean; message: string } | null;
  return { get, post, patch, del, navigate, goToLogin, confirm, renderPreview, putFile, setLeaveGuard, guard, render, q, btn, labels, fill };
}

describe("存取", () => {
  it("不是擁有者 → 導向登入,不載入任何資料、不畫表單", async () => {
    const t = setup({ mode: "new" }, { owner: false });
    await t.render();
    expect(t.goToLogin).toHaveBeenCalledTimes(1);
    expect(t.get).not.toHaveBeenCalled();
    expect(t.q("form")).toBeNull();
  });
});

describe("新增", () => {
  it("表單:標題、分類(含子分類縮排與「未分類」)、標籤核取方塊、編輯器;只有「儲存草稿」與「發布」,沒有刪除", async () => {
    const t = setup({ mode: "new" });
    await t.render();
    expect(document.title).toBe("新增文章 · 知識庫");
    expect(t.q("h1")!.textContent).toBe("新增文章");
    expect([...t.q<HTMLSelectElement>("#editor-category")!.options].map((o) => [o.value, o.textContent])).toEqual([["", "(未分類)"], [CAT, "Programming"], [SUB, "└ Frontend"]]);
    expect([...root.querySelectorAll<HTMLInputElement>('input[name="tag"]')].map((i) => [i.value, i.checked])).toEqual([[TAG1, false], [TAG2, false]]);
    expect(t.q("label[for='editor-title']")!.textContent).toBe("標題");
    expect(t.q("textarea")).not.toBeNull();
    expect(t.labels()).toEqual(["儲存草稿", "發布"]);
  });

  it("儲存草稿:POST /api/articles(標題修空白、分類空 → null、標籤為勾選的),成功後導向文章頁", async () => {
    const t = setup({ mode: "new" }, { post: () => ({ id: ART, title: "x", status: "draft" }) });
    await t.render();
    t.fill("  新標題  ", "# 內文");
    t.q<HTMLInputElement>(`input[value="${TAG2}"]`)!.checked = true;
    t.btn("儲存草稿")!.click();
    await vi.waitFor(() => expect(t.navigate).toHaveBeenCalled());
    expect(t.post).toHaveBeenCalledWith("/api/articles", { title: "新標題", contentMd: "# 內文", categoryId: null, tagIds: [TAG2], status: "draft" });
    expect(t.navigate).toHaveBeenCalledWith(`/a/${ART}`);
  });

  it("發布:status 為 published;選了分類就帶 categoryId", async () => {
    const t = setup({ mode: "new" });
    await t.render();
    t.fill("T");
    t.q<HTMLSelectElement>("#editor-category")!.value = SUB;
    t.btn("發布")!.click();
    await vi.waitFor(() => expect(t.post).toHaveBeenCalled());
    expect(t.post.mock.calls[0]![1]).toMatchObject({ categoryId: SUB, status: "published" });
  });
});

describe("編輯", () => {
  it("載入文章並預填(標題、內文、分類、標籤);草稿有「儲存草稿 / 發布 / 刪除」", async () => {
    const t = setup({ mode: "edit", id: ART });
    await t.render();
    expect(t.get).toHaveBeenCalledWith(`/api/articles/${ART}`);
    expect(document.title).toBe("編輯文章 · 知識庫");
    expect(t.q<HTMLInputElement>("#editor-title")!.value).toBe("舊標題");
    expect(t.q<HTMLTextAreaElement>("textarea")!.value).toBe("舊內文");
    expect(t.q<HTMLSelectElement>("#editor-category")!.value).toBe(SUB);
    expect(t.q<HTMLInputElement>(`input[value="${TAG1}"]`)!.checked).toBe(true);
    expect(t.q<HTMLInputElement>(`input[value="${TAG2}"]`)!.checked).toBe(false);
    expect(t.labels()).toEqual(["儲存草稿", "發布", "刪除"]);
  });

  it("已發布的文章:「儲存」(不帶 status,維持發布)、「取消發布」、「刪除」", async () => {
    const t = setup({ mode: "edit", id: ART }, { article: article({ status: "published" }) });
    await t.render();
    expect(t.labels()).toEqual(["儲存", "取消發布", "刪除"]);
    t.btn("儲存")!.click();
    await vi.waitFor(() => expect(t.patch).toHaveBeenCalled());
    expect(t.patch).toHaveBeenCalledWith(`/api/articles/${ART}`, { title: "舊標題", contentMd: "舊內文", categoryId: SUB, tagIds: [TAG1], updatedAt: "2026-10-02T00:00:00+00:00" });
    expect(t.navigate).toHaveBeenCalledWith(`/a/${ART}`);
  });

  it.each([
    ["草稿 → 儲存草稿", "draft", "儲存草稿", "draft"],
    ["草稿 → 發布", "draft", "發布", "published"],
    ["已發布 → 取消發布", "published", "取消發布", "draft"],
  ])("%s:PATCH 帶 status=%s 的對應值", async (_name, current, label, expected) => {
    const t = setup({ mode: "edit", id: ART }, { article: article({ status: current }) });
    await t.render();
    t.btn(label)!.click();
    await vi.waitFor(() => expect(t.patch).toHaveBeenCalled());
    expect((t.patch.mock.calls[0]![1] as { status?: string }).status).toBe(expected);
  });

  it("文章載入失敗(404 / 草稿 / 格式錯誤)→ 固定訊息與回首頁連結,沒有表單", async () => {
    const t = setup({ mode: "edit", id: ART }, { getError: (p) => (p.startsWith("/api/articles/") ? new ApiError(404, "not_found", "找不到這篇文章") : undefined) });
    await t.render();
    expect(t.q('[role="alert"]')!.textContent).toBe("找不到這篇文章");
    expect(t.q("form")).toBeNull();
    expect(t.q("#back-home")).not.toBeNull();
  });

  it("分類或標籤載入失敗 → 「載入失敗」,不顯示底層錯誤文字", async () => {
    const t = setup({ mode: "new" }, { getError: (p) => (p === "/api/tags" ? new Error("SECRET-INTERNAL") : undefined) });
    await t.render();
    expect(t.q('[role="alert"]')!.textContent).toBe("載入失敗,請稍後再試");
    expect(root.textContent).not.toContain("SECRET-INTERNAL");
    expect(t.q("form")).toBeNull();
  });

  it("文章內容只被當成文字:標題裡的 HTML 不會變成元素", async () => {
    const t = setup({ mode: "edit", id: ART }, { article: article({ title: '<img src=x onerror="window.__pwned=1">', contentMd: "<script>window.__pwned=2</script>" }) });
    await t.render();
    expect(t.q<HTMLInputElement>("#editor-title")!.value).toContain("<img");
    expect(root.querySelector("img, script")).toBeNull();
  });
});

describe("驗證與送出", () => {
  it.each([["空白", "   "], ["超過 200 字", "字".repeat(201)]])("標題%s → 顯示錯誤、焦點回到標題、不送出任何請求", async (_name, title) => {
    const t = setup({ mode: "new" });
    await t.render();
    t.fill(title);
    t.btn("發布")!.click();
    expect(t.q('[role="alert"]')!.textContent).toMatch(/標題/);
    expect(document.activeElement).toBe(t.q("#editor-title"));
    expect(t.post).not.toHaveBeenCalled();
  });

  it("送出期間所有動作按鈕停用、重複點擊只送一次;失敗後恢復並保留使用者輸入", async () => {
    let fail: (e: Error) => void = () => {};
    const t = setup({ mode: "new" }, { post: () => new Promise((_r, rej) => (fail = rej)) });
    await t.render();
    t.fill("T", "內文");
    t.btn("發布")!.click();
    expect(t.btn("發布")!.disabled).toBe(true);
    expect(t.btn("儲存草稿")!.disabled).toBe(true);
    t.btn("發布")!.click();
    t.btn("儲存草稿")!.click();
    expect(t.post).toHaveBeenCalledTimes(1);
    fail(new ApiError(502, "embedding_unavailable", "AI 向量服務暫時無法使用,草稿可以儲存,稍後再發布"));
    await vi.waitFor(() => expect(t.q('[role="alert"]')).not.toBeNull());
    expect(t.q('[role="alert"]')!.textContent).toBe("AI 向量服務暫時無法使用,草稿可以儲存,稍後再發布");
    expect(t.btn("發布")!.disabled).toBe(false);
    expect(t.q<HTMLInputElement>("#editor-title")!.value).toBe("T");
    expect(t.q<HTMLTextAreaElement>("textarea")!.value).toBe("內文");
    expect(t.navigate).not.toHaveBeenCalled();
  });

  it("不是 ApiError 的失敗 → 通用訊息,不洩漏底層文字", async () => {
    const t = setup({ mode: "new" }, { post: () => { throw new Error("SECRET-INTERNAL"); } });
    await t.render();
    t.fill("T");
    t.btn("儲存草稿")!.click();
    await vi.waitFor(() => expect(t.q('[role="alert"]')).not.toBeNull());
    expect(t.q('[role="alert"]')!.textContent).toBe("儲存失敗,請稍後再試");
  });

  it("伺服器回傳的形狀不對(沒有 id)→ 通用錯誤,不導向", async () => {
    const t = setup({ mode: "new" }, { post: () => ({ unexpected: true }) });
    await t.render();
    t.fill("T");
    t.btn("儲存草稿")!.click();
    await vi.waitFor(() => expect(t.q('[role="alert"]')).not.toBeNull());
    expect(t.navigate).not.toHaveBeenCalled();
  });

  it("在標題欄按 Enter(瀏覽器會觸發表單的 submit)不會整頁送出:submit 事件被取消,也沒有任何請求", async () => {
    const t = setup({ mode: "new" });
    await t.render();
    t.fill("T");
    const event = new Event("submit", { cancelable: true, bubbles: true });
    t.q("form")!.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(t.post).not.toHaveBeenCalled();
  });

  it("預覽使用注入的渲染器(顯示目前 textarea 的內容)", async () => {
    const t = setup({ mode: "new" });
    await t.render();
    t.fill("T", "**x**");
    t.btn("預覽")!.click();
    await vi.waitFor(() => expect(t.renderPreview).toHaveBeenCalledWith("**x**"));
  });
});

describe("刪除(破壞性操作二次確認)", () => {
  it("使用者取消確認 → 什麼都不發生", async () => {
    const t = setup({ mode: "edit", id: ART }, { confirm: false });
    await t.render();
    t.btn("刪除")!.click();
    expect(t.confirm).toHaveBeenCalledTimes(1);
    expect(t.del).not.toHaveBeenCalled();
    expect(t.navigate).not.toHaveBeenCalled();
  });

  it("確認後 DELETE,成功回首頁;失敗顯示錯誤並恢復按鈕", async () => {
    const t = setup({ mode: "edit", id: ART });
    await t.render();
    t.btn("刪除")!.click();
    await vi.waitFor(() => expect(t.navigate).toHaveBeenCalledWith("/"));
    expect(t.del).toHaveBeenCalledWith(`/api/articles/${ART}`);

    const f = setup({ mode: "edit", id: ART }, { del: () => { throw new ApiError(404, "not_found", "找不到這篇文章"); } });
    document.body.replaceChildren(root);
    await f.render();
    f.btn("刪除")!.click();
    await vi.waitFor(() => expect(f.q('[role="alert"]')).not.toBeNull());
    expect(f.btn("刪除")!.disabled).toBe(false);
  });
});

describe("過期回應守衛", () => {
  it("先開文章 A 再開 B(A 的載入已在途中),A 晚到的回應不會蓋掉 B;連續快速開啟時 A 根本不會發出請求", async () => {
    const releases: Record<string, (v: unknown) => void> = {};
    const t = setup({ mode: "edit", id: "a" });
    t.get.mockImplementation((path: string) => {
      if (path === "/api/categories") return Promise.resolve({ categories: [] });
      if (path === "/api/tags") return Promise.resolve({ tags: [] });
      return new Promise((r) => (releases[path] = r as (v: unknown) => void));
    });
    const a = t.render({ mode: "edit", id: "a" });
    await vi.waitFor(() => expect(releases["/api/articles/a"]).toBeDefined()); // A 的載入已經在途中
    const b = t.render({ mode: "edit", id: "b" });
    await vi.waitFor(() => expect(releases["/api/articles/b"]).toBeDefined());
    releases["/api/articles/b"]!(article({ id: "b", title: "文章 B" }));
    await b;
    releases["/api/articles/a"]!(article({ id: "a", title: "文章 A" }));
    await a;
    expect(t.q<HTMLInputElement>("#editor-title")!.value).toBe("文章 B");
  });

  it("連續快速開啟 A、B:A 在檢查擁有者後就作廢,不發出文章請求", async () => {
    const t = setup({ mode: "edit", id: "a" });
    void t.render({ mode: "edit", id: "a" });
    await t.render({ mode: "edit", id: "b" });
    expect(t.get.mock.calls.map((c) => c[0])).not.toContain("/api/articles/a");
    expect(t.get.mock.calls.map((c) => c[0])).toContain("/api/articles/b");
  });

  it("送出後使用者已經離開這個頁面:晚到的成功回應不再導向", async () => {
    let finish: (v: unknown) => void = () => {};
    const t = setup({ mode: "new" }, { post: () => new Promise((r) => (finish = r)) });
    await t.render();
    t.fill("T");
    t.btn("儲存草稿")!.click();
    await t.render({ mode: "new" }); // 使用者導覽到(或重新開啟)另一個畫面
    finish({ id: ART, title: "T", status: "draft" });
    await Promise.resolve();
    await Promise.resolve();
    expect(t.navigate).not.toHaveBeenCalled();
  });
});

describe("新增標籤(輸入時建議)", () => {
  const TAG3 = "cccccccc-cccc-4ccc-8ccc-eeeeeeeeeeee";
  const input = (t: ReturnType<typeof setup>) => t.q<HTMLInputElement>("#editor-new-tag")!;
  const type = (t: ReturnType<typeof setup>, value: string) => {
    input(t).value = value;
    input(t).dispatchEvent(new Event("input", { bubbles: true }));
  };
  const chips = (t: ReturnType<typeof setup>) => [...root.querySelectorAll<HTMLInputElement>('input[name="tag"]')];

  it("輸入框綁定 datalist:建議清單就是目前所有標籤的名稱;輸入框有 50 字上限", async () => {
    const t = setup({ mode: "new" });
    await t.render();
    const list = t.q<HTMLDataListElement>(`#${input(t).getAttribute("list")}`)!;
    expect([...list.options].map((o) => o.value)).toEqual(["react", "vue"]);
    expect(input(t).getAttribute("maxlength")).toBe("50");
    expect(t.q("label[for=editor-new-tag]")).toBeTruthy();
  });

  it("輸入新名稱 → POST /api/tags(修空白)→ 新標籤以「已勾選」加入標籤區與建議清單,輸入框清空", async () => {
    const t = setup({ mode: "new" }, { post: () => ({ id: TAG3, name: "svelte" }) });
    await t.render();
    type(t, "  svelte ");
    t.btn("新增標籤")!.click();
    await vi.waitFor(() => expect(chips(t)).toHaveLength(3));

    expect(t.post).toHaveBeenCalledTimes(1);
    expect(t.post).toHaveBeenCalledWith("/api/tags", { name: "svelte" });
    const added = chips(t).find((c) => c.value === TAG3)!;
    expect(added.checked).toBe(true);
    expect(added.parentElement!.textContent!.trim()).toBe("svelte");
    expect([...t.q<HTMLDataListElement>(`#${input(t).getAttribute("list")}`)!.options].map((o) => o.value)).toContain("svelte");
    expect(input(t).value).toBe("");
    expect(t.q("#editor-status")!.textContent).toBe("已新增標籤「svelte」");
  });

  it("新增的標籤會被帶進之後儲存的 tagIds", async () => {
    const t = setup({ mode: "new" }, { post: (path) => (path === "/api/tags" ? { id: TAG3, name: "svelte" } : { id: ART, title: "x", status: "draft" }) });
    await t.render();
    type(t, "svelte");
    t.btn("新增標籤")!.click();
    await vi.waitFor(() => expect(chips(t)).toHaveLength(3));
    t.fill("T");
    t.btn("儲存草稿")!.click();
    await vi.waitFor(() => expect(t.post).toHaveBeenCalledTimes(2));

    expect(t.post.mock.calls[1]![1]).toMatchObject({ tagIds: [TAG3] });
  });

  it("名稱與既有標籤相同(不分大小寫、修空白)→ 不呼叫 API,直接勾選該標籤並告知", async () => {
    const t = setup({ mode: "new" });
    await t.render();
    type(t, "  REACT ");
    t.btn("新增標籤")!.click();
    await Promise.resolve();

    expect(t.post).not.toHaveBeenCalled();
    expect(chips(t).find((c) => c.value === TAG1)!.checked).toBe(true);
    expect(chips(t)).toHaveLength(2);
    expect(t.q("#editor-status")!.textContent).toBe("標籤「react」已存在,已為你勾選");
    expect(input(t).value).toBe("");
  });

  it("空白名稱 → 提示請輸入標籤名稱,不呼叫 API", async () => {
    const t = setup({ mode: "new" });
    await t.render();
    type(t, "   ");
    t.btn("新增標籤")!.click();
    await Promise.resolve();

    expect(t.post).not.toHaveBeenCalled();
    expect(t.q("#editor-error [role=alert]")!.textContent).toBe("請輸入標籤名稱");
  });

  it("Enter 等同按下「新增標籤」,而且不會送出文章", async () => {
    const t = setup({ mode: "new" }, { post: () => ({ id: TAG3, name: "svelte" }) });
    await t.render();
    type(t, "svelte");
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    input(t).dispatchEvent(enter);
    await vi.waitFor(() => expect(chips(t)).toHaveLength(3));

    expect(enter.defaultPrevented).toBe(true);
    expect(t.post).toHaveBeenCalledTimes(1);
    expect(t.post).toHaveBeenCalledWith("/api/tags", { name: "svelte" });
  });

  it("後端拒絕(例如別處剛建立了同名標籤 → 409)→ 顯示後端訊息,輸入內容保留,沒有新增標籤", async () => {
    const t = setup({ mode: "new" }, { post: () => { throw new ApiError(409, "tag_exists", "已經有同名的標籤(不分大小寫)"); } });
    await t.render();
    type(t, "newtag");
    t.btn("新增標籤")!.click();
    await vi.waitFor(() => expect(t.q("#editor-error [role=alert]")).toBeTruthy());

    expect(t.q("#editor-error [role=alert]")!.textContent).toBe("已經有同名的標籤(不分大小寫)");
    expect(input(t).value).toBe("newtag");
    expect(chips(t)).toHaveLength(2);
  });

  it("回應形狀不對 → 通用錯誤訊息,不新增標籤", async () => {
    const t = setup({ mode: "new" }, { post: () => ({ nope: 1 }) });
    await t.render();
    type(t, "x");
    t.btn("新增標籤")!.click();
    await vi.waitFor(() => expect(t.q("#editor-error [role=alert]")).toBeTruthy());

    expect(t.q("#editor-error [role=alert]")!.textContent).toBe("新增標籤失敗,請稍後再試");
    expect(chips(t)).toHaveLength(2);
  });

  it("新增標籤進行中:所有按鈕(含儲存 / 發布)停用,避免標籤還沒建好就送出文章;完成後恢復", async () => {
    let release!: (v: unknown) => void;
    const t = setup({ mode: "new" }, { post: () => new Promise((r) => (release = r)) });
    await t.render();
    type(t, "svelte");
    t.btn("新增標籤")!.click();
    await Promise.resolve();

    expect(t.btn("發布")!.disabled).toBe(true);
    expect(t.btn("新增標籤")!.disabled).toBe(true);
    release({ id: TAG3, name: "svelte" });
    await vi.waitFor(() => expect(chips(t)).toHaveLength(3));
    expect(t.btn("發布")!.disabled).toBe(false);
    expect(t.btn("新增標籤")!.disabled).toBe(false);
  });

  it("進行中再按 Enter(Enter 繞過按鈕的 disabled)→ 不會重複送出", async () => {
    let release!: (v: unknown) => void;
    const t = setup({ mode: "new" }, { post: () => new Promise((r) => (release = r)) });
    await t.render();
    type(t, "svelte");
    t.btn("新增標籤")!.click();
    await Promise.resolve();
    input(t).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await Promise.resolve();

    expect(t.post).toHaveBeenCalledTimes(1);
    release({ id: TAG3, name: "svelte" });
    await vi.waitFor(() => expect(chips(t)).toHaveLength(3));
  });

  it("儲存文章進行中按 Enter 新增標籤 → 忽略(標籤會漏掉在這次儲存之外)", async () => {
    let release!: (v: unknown) => void;
    const t = setup({ mode: "new" }, { post: () => new Promise((r) => (release = r)) });
    await t.render();
    t.fill("T");
    t.btn("儲存草稿")!.click();
    await Promise.resolve();
    type(t, "svelte");
    input(t).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await Promise.resolve();

    expect(t.post).toHaveBeenCalledTimes(1); // 只有儲存那一次
    expect(t.post.mock.calls[0]![0]).toBe("/api/articles");
    release({ id: ART, title: "x", status: "draft" });
    await Promise.resolve();
  });

  it("標籤名稱一律是文字,不被當成 HTML", async () => {
    const evil = "<img src=x onerror=alert(1)>";
    const t = setup({ mode: "new" }, { post: () => ({ id: TAG3, name: evil }) });
    await t.render();
    type(t, evil);
    t.btn("新增標籤")!.click();
    await vi.waitFor(() => expect(chips(t)).toHaveLength(3));

    expect(root.querySelector("img")).toBeNull();
    expect(chips(t).find((c) => c.value === TAG3)!.parentElement!.textContent!.trim()).toBe(evil);
  });
});

describe("附件區", () => {
  const OBJ = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const GOOD_URL = `https://abcdefgh.supabase.co/storage/v1/object/upload/sign/attachments/${ART}/${OBJ}.png?token=TOK`;

  it("編輯既有文章:表單之後出現附件區,並載入這篇文章的附件;擁有者專用頁面本來就只有擁有者看得到", async () => {
    const t = setup({ mode: "edit", id: ART }, { attachments: { folders: [], attachments: [{ id: "a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1", type: "pdf", fileName: "報告.pdf", fileSize: 2048, url: null, status: "ready", createdAt: "2026-11-11T00:00:00+00:00", folderId: null }] } });
    await t.render();
    await vi.waitFor(() => expect(root.querySelector("#attachments .attachment-item")).toBeTruthy());

    expect(t.get.mock.calls.map((c) => c[0])).toContain(`/api/articles/${ART}/attachments`);
    expect(root.querySelector("#attachments .attachment-name")!.textContent).toBe("報告.pdf");
    expect(root.querySelector("#editor-form")!.nextElementSibling).toBe(root.querySelector("#attachments-host"));
    expect(root.querySelector("#attachments-hint")).toBeNull();
  });

  it("新增文章:沒有附件區、不載入附件,只有提示「先儲存草稿」(附件要掛在已存在的文章上)", async () => {
    const t = setup({ mode: "new" });
    await t.render();
    expect(root.querySelector("#attachments")).toBeNull();
    expect(root.querySelector("#attachments-hint")!.textContent).toBe("先儲存草稿,才能加附件");
    expect(t.get.mock.calls.map((c) => c[0]).filter((p) => p.endsWith("/attachments"))).toEqual([]);
  });

  it("附件載入失敗不影響編輯:附件區顯示錯誤,表單與按鈕照常可用", async () => {
    const t = setup({ mode: "edit", id: ART }, { getError: (path) => (path.endsWith("/attachments") ? new ApiError(502, "data_unavailable", "資料服務暫時無法使用") : undefined) });
    await t.render();
    await vi.waitFor(() => expect(root.querySelector("#attachments-message")!.textContent).toBe("資料服務暫時無法使用"));
    expect(t.btn("儲存草稿")).toBeTruthy(); // 預設的文章是草稿
    expect(t.q("#editor-title")).toBeTruthy();
  });

  it("編輯器傳進來的直傳函式會用在附件區(上傳的位元組不經過編輯器本身)", async () => {
    const t = setup(
      { mode: "edit", id: ART },
      { post: (path) => (path === "/api/attachments/upload-url" ? { id: "a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1", type: "photo", fileName: "p.png", uploadUrl: GOOD_URL, apikey: "sb_publishable_x" } : { id: "a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1", type: "photo", fileName: "p.png", fileSize: 3, url: null, status: "ready", createdAt: "2026-11-11T00:00:00+00:00" }) },
    );
    await t.render();
    await vi.waitFor(() => expect(root.querySelector("#attachment-files")).toBeTruthy());
    const input = root.querySelector<HTMLInputElement>("#attachment-files")!;
    const file = new File([new Uint8Array(3)], "p.png");
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(root.querySelector("#upload-status li")?.textContent).toBe("p.png:完成"));
    expect(t.putFile).toHaveBeenCalledTimes(1);
  });
});

describe("並行控制:updatedAt", () => {
  it("編輯:PATCH 帶著載入時的 updatedAt(原樣字串);新增:POST 沒有 updatedAt", async () => {
    const edit = setup({ mode: "edit", id: ART }, { article: article({ updatedAt: "2026-10-02T00:00:00.123456+00:00" }) });
    await edit.render();
    edit.btn("儲存草稿")!.click();
    await vi.waitFor(() => expect(edit.patch).toHaveBeenCalled());
    expect((edit.patch.mock.calls[0]![1] as Record<string, unknown>).updatedAt).toBe("2026-10-02T00:00:00.123456+00:00");

    const created = setup({ mode: "new" });
    await created.render();
    created.fill("新文章", "內文");
    created.btn("儲存草稿")!.click();
    await vi.waitFor(() => expect(created.post).toHaveBeenCalled());
    expect(Object.keys(created.post.mock.calls[0]![1] as object)).not.toContain("updatedAt");
  });

  it.each([["沒有這個欄位(舊版 Worker)", undefined], ["空字串", ""], ["不是字串", 12345]])("詳情回應的 updatedAt:%s → PATCH 不帶 updatedAt(不送 undefined / 空字串 / 數字)", async (_name, value) => {
    const t = setup({ mode: "edit", id: ART }, { article: article({ updatedAt: value }) });
    await t.render();
    t.btn("儲存草稿")!.click();
    await vi.waitFor(() => expect(t.patch).toHaveBeenCalled());
    expect(Object.keys(t.patch.mock.calls[0]![1] as object)).not.toContain("updatedAt");
  });

  it("409 article_stale:顯示伺服器的訊息、保留使用者輸入、不導覽、按鈕恢復可按(使用者可以複製內容再重新載入)", async () => {
    const message = "這篇文章在別處已被修改,請重新載入後再編輯";
    const t = setup({ mode: "edit", id: ART }, { patch: () => Promise.reject(new ApiError(409, "article_stale", message)) });
    await t.render();
    t.fill("我改的標題", "我改的內文");
    t.btn("儲存草稿")!.click();
    await vi.waitFor(() => expect(t.q("#editor-error [role=alert]")?.textContent).toBe(message));
    expect(t.navigate).not.toHaveBeenCalled();
    expect(t.q<HTMLInputElement>("#editor-title")!.value).toBe("我改的標題");
    expect(t.q<HTMLTextAreaElement>("textarea")!.value).toBe("我改的內文");
    expect(t.btn("儲存草稿")!.disabled).toBe(false);
  });
});

describe("未儲存變更的離開守衛", () => {
  it("載入完成後登記守衛;一開始不是髒的(新增 / 編輯都一樣)", async () => {
    for (const target of [{ mode: "new" } as const, { mode: "edit", id: ART } as const]) {
      const t = setup(target);
      await t.render();
      const g = t.guard();
      expect(g, JSON.stringify(target)).not.toBeNull();
      expect(g!.isDirty()).toBe(false);
      expect(g!.message).toMatch(/尚未儲存/);
    }
  });

  it("改標題 / 內文 / 分類 / 標籤任一項 → 髒;改回原值 → 不髒(比對的是內容,不是「有沒有動過」)", async () => {
    const t = setup({ mode: "edit", id: ART });
    await t.render();
    const g = t.guard()!;
    const title = t.q<HTMLInputElement>("#editor-title")!;
    const content = t.q<HTMLTextAreaElement>("textarea")!;
    const category = t.q<HTMLSelectElement>("#editor-category")!;
    const tag2 = t.q<HTMLInputElement>(`input[value="${TAG2}"]`)!;

    title.value = "別的標題";
    expect(g.isDirty()).toBe(true);
    title.value = "舊標題";
    expect(g.isDirty()).toBe(false);

    content.value = "別的內文";
    expect(g.isDirty()).toBe(true);
    content.value = "舊內文";
    expect(g.isDirty()).toBe(false);

    category.value = CAT;
    expect(g.isDirty()).toBe(true);
    category.value = SUB;
    expect(g.isDirty()).toBe(false);

    tag2.checked = true;
    expect(g.isDirty()).toBe(true);
    tag2.checked = false;
    expect(g.isDirty()).toBe(false);
  });

  it("標題只差前後空白不算髒(送出時本來就會修空白)", async () => {
    const t = setup({ mode: "edit", id: ART });
    await t.render();
    t.q<HTMLInputElement>("#editor-title")!.value = "  舊標題  ";
    expect(t.guard()!.isDirty()).toBe(false);
  });

  it("儲存成功、導覽到文章頁的那一刻不是髒的(否則儲存後離開還會被問『要不要離開』)", async () => {
    const t = setup({ mode: "edit", id: ART });
    await t.render();
    const g = t.guard()!;
    let dirtyAtNavigation: boolean | null = null;
    t.navigate.mockImplementation(() => void (dirtyAtNavigation = g.isDirty()));
    t.fill("新標題", "新內文");
    expect(g.isDirty()).toBe(true);
    t.btn("儲存草稿")!.click();
    await vi.waitFor(() => expect(t.navigate).toHaveBeenCalled());
    expect(dirtyAtNavigation).toBe(false);
  });

  it("刪除成功、導覽回首頁的那一刻也不是髒的", async () => {
    const t = setup({ mode: "edit", id: ART });
    await t.render();
    const g = t.guard()!;
    let dirtyAtNavigation: boolean | null = null;
    t.navigate.mockImplementation(() => void (dirtyAtNavigation = g.isDirty()));
    t.fill("改了但是要刪掉");
    t.btn("刪除")!.click();
    await vi.waitFor(() => expect(t.navigate).toHaveBeenCalledWith("/"));
    expect(dirtyAtNavigation).toBe(false);
  });

  it("儲存失敗(例如 409):仍然是髒的(使用者的輸入還沒有存下來)", async () => {
    const t = setup({ mode: "edit", id: ART }, { patch: () => Promise.reject(new ApiError(409, "article_stale", "別處已修改")) });
    await t.render();
    t.fill("我的版本");
    t.btn("儲存草稿")!.click();
    await vi.waitFor(() => expect(t.q("#editor-error [role=alert]")).not.toBeNull());
    expect(t.guard()!.isDirty()).toBe(true);
  });

  it("不是擁有者(導向登入)與載入失敗:不登記守衛", async () => {
    const denied = setup({ mode: "new" }, { owner: false });
    await denied.render();
    expect(denied.guard()).toBeNull();
    const broken = setup({ mode: "edit", id: ART }, { getError: (path) => (path === "/api/categories" ? new ApiError(502, "x", "壞了") : undefined) });
    await broken.render();
    expect(broken.guard()).toBeNull();
  });
});
