// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Api } from "../../src/web/api.ts";
import { renderManagePage } from "../../src/web/manage-page.ts";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"; // 程式(大)
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"; // 料理(大,空)
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"; // 前端(A 的子)
const T1 = "11111111-1111-4111-8111-111111111111";
const T2 = "22222222-2222-4222-8222-222222222222";

const taxonomy = () => ({
  categories: [
    { id: C, name: "前端", parentId: A, articleCount: 2 },
    { id: B, name: "料理", parentId: null, articleCount: 0 },
    { id: A, name: "程式", parentId: null, articleCount: 1 },
  ],
  tags: [
    { id: T1, name: "react", articleCount: 3 },
    { id: T2, name: "冷門", articleCount: 0 },
  ],
});

let root: HTMLElement;
beforeEach(() => {
  document.body.replaceChildren();
  root = document.createElement("div");
  document.body.append(root);
});

interface Opts {
  owner?: boolean | Error;
  get?: (path: string) => unknown | Promise<unknown>;
  confirm?: (message: string) => boolean;
  post?: (path: string, body: unknown) => unknown | Promise<unknown>;
  patch?: (path: string, body: unknown) => unknown | Promise<unknown>;
  del?: (path: string) => unknown | Promise<unknown>;
}
function setup(o: Opts = {}) {
  const get = vi.fn(async (path: string) => (o.get ? o.get(path) : path === "/api/admin/taxonomy" ? taxonomy() : undefined));
  const post = vi.fn(async (path: string, body: unknown) => (o.post ? o.post(path, body) : { ok: true }));
  const patch = vi.fn(async (path: string, body: unknown) => (o.patch ? o.patch(path, body) : { ok: true }));
  const del = vi.fn(async (path: string) => (o.del ? o.del(path) : { deleted: true }));
  const api = { get, post, patch, delete: del } as unknown as Api;
  const goToLogin = vi.fn();
  const confirm = vi.fn(o.confirm ?? (() => true));
  const isOwner = vi.fn(async () => {
    if (o.owner instanceof Error) throw o.owner;
    return o.owner ?? true;
  });
  const done = renderManagePage(root, { api, goToLogin, isOwner, confirm });
  const q = <T extends HTMLElement>(sel: string) => root.querySelector(sel) as T;
  const qa = <T extends HTMLElement>(sel: string) => [...root.querySelectorAll(sel)] as T[];
  return { get, post, patch, del, goToLogin, confirm, done, q, qa };
}

describe("閘門", () => {
  it("不是擁有者 → 整頁導向登入,沒有任何 API 呼叫、沒有管理畫面", async () => {
    const t = setup({ owner: false });
    await t.done;
    expect(t.goToLogin).toHaveBeenCalledTimes(1);
    expect(t.get).not.toHaveBeenCalled();
    expect(root.querySelector("#manage")).toBeTruthy(); // 只剩殼層
    expect(t.qa("ul, table, form")).toEqual([]);
  });

  it("判斷擁有者本身失敗(例如網路錯誤)→ 視為不是擁有者", async () => {
    const t = setup({ owner: new Error("boom") });
    await t.done;
    expect(t.goToLogin).toHaveBeenCalledTimes(1);
    expect(t.get).not.toHaveBeenCalled();
  });
});

describe("載入與呈現", () => {
  it("只呼叫一次 GET /api/admin/taxonomy;載入完成後狀態文字清空", async () => {
    const t = setup();
    expect(t.q("#manage-status").textContent).toBe("載入中…");
    await t.done;
    expect(t.get.mock.calls.map((c) => c[0])).toEqual(["/api/admin/taxonomy"]);
    expect(t.q("#manage-status").textContent).toBe("");
  });

  it("分類樹:大分類在前、子分類巢狀在它底下;每列顯示名稱與篇數", async () => {
    const t = setup();
    await t.done;
    const tops = t.qa("ul.category-tree > li.category-node");
    expect(tops.map((li) => li.dataset.id)).toEqual([B, A]);
    expect(tops[0]!.querySelector(".category-name")!.textContent).toBe("料理");
    expect(tops[0]!.querySelector(".category-count")!.textContent).toBe("0 篇");
    const sub = tops[1]!.querySelectorAll("ul > li.category-node");
    expect([...sub].map((li) => (li as HTMLElement).dataset.id)).toEqual([C]);
    expect(sub[0]!.querySelector(".category-name")!.textContent).toBe("前端");
    expect(sub[0]!.querySelector(".category-count")!.textContent).toBe("2 篇");
  });

  it("標籤列:名稱與篇數", async () => {
    const t = setup();
    await t.done;
    const rows = t.qa("ul.tag-manage-list > li.tag-node");
    expect(rows.map((li) => li.dataset.id)).toEqual([T1, T2]);
    expect(rows[0]!.querySelector(".tag-name")!.textContent).toBe("react");
    expect(rows[0]!.querySelector(".tag-count")!.textContent).toBe("3 篇");
  });

  it("沒有分類 / 沒有標籤 → 各自顯示空狀態文字", async () => {
    const t = setup({ get: () => ({ categories: [], tags: [] }) });
    await t.done;
    expect(t.q("#manage-categories").textContent).toContain("還沒有分類");
    expect(t.q("#manage-tags").textContent).toContain("還沒有標籤");
    expect(t.qa("li")).toEqual([]);
  });

  it("名稱一律以文字呈現,不被當成 HTML", async () => {
    const evil = "<img src=x onerror=alert(1)>";
    const t = setup({ get: () => ({ categories: [{ id: A, name: evil, parentId: null, articleCount: 0 }], tags: [{ id: T1, name: evil, articleCount: 0 }] }) });
    await t.done;
    expect(t.q(".category-name").textContent).toBe(evil);
    expect(t.q(".tag-name").textContent).toBe(evil);
    expect(root.querySelector("img")).toBeNull();
  });
});

describe("失敗", () => {
  it("API 錯誤 → 顯示它的訊息(role=alert),沒有分類樹與標籤列", async () => {
    const t = setup({ get: () => { throw new ApiError(502, "data_unavailable", "資料服務暫時無法使用"); } });
    await t.done;
    expect(t.q("[role=alert]").textContent).toBe("資料服務暫時無法使用");
    expect(t.qa("li")).toEqual([]);
    expect(t.q("#manage-status").textContent).toBe("");
  });

  it("非 ApiError(網路等)→ 通用訊息,不洩漏原始錯誤文字", async () => {
    const t = setup({ get: () => { throw new Error("SECRET-INTERNAL"); } });
    await t.done;
    expect(t.q("[role=alert]").textContent).toBe("載入失敗,請稍後再試");
    expect(root.textContent).not.toContain("SECRET-INTERNAL");
  });

  it.each([
    ["不是物件", "nope"],
    ["categories 不是陣列", { categories: {}, tags: [] }],
    ["分類缺名稱", { categories: [{ id: A, parentId: null, articleCount: 0 }], tags: [] }],
    ["標籤篇數不是數字", { categories: [], tags: [{ id: T1, name: "x", articleCount: "3" }] }],
  ])("回應形狀不對(%s)→ 通用錯誤訊息,不畫任何列", async (_label, bad) => {
    const t = setup({ get: () => bad });
    await t.done;
    expect(t.q("[role=alert]").textContent).toBe("載入失敗,請稍後再試");
    expect(t.qa("li")).toEqual([]);
  });
});

describe("篇數必須是非負整數(不信任上游形狀)", () => {
  it.each([["負數", -1], ["小數", 1.5], ["字串", "3"], ["null", null], ["缺少", undefined]])("分類的 articleCount 是%s → 通用錯誤訊息,不畫任何列", async (_label, bad) => {
    const t = setup({ get: () => ({ categories: [{ id: A, name: "程式", parentId: null, articleCount: bad }], tags: [] }) });
    await t.done;
    expect(t.q("[role=alert]").textContent).toBe("載入失敗,請稍後再試");
    expect(t.qa("li")).toEqual([]);
  });

  it.each([["負數", -1], ["小數", 1.5], ["null", null]])("標籤的 articleCount 是%s → 通用錯誤訊息", async (_label, bad) => {
    const t = setup({ get: () => ({ categories: [], tags: [{ id: T1, name: "x", articleCount: bad }] }) });
    await t.done;
    expect(t.q("[role=alert]").textContent).toBe("載入失敗,請稍後再試");
    expect(t.qa("li")).toEqual([]);
  });
});

describe("過期回應守衛", () => {
  it("同一個容器又渲染了一次:較早、較慢的回應不能蓋掉新畫面", async () => {
    let releaseSlow!: (v: unknown) => void;
    const slow = new Promise((r) => (releaseSlow = r));
    // 兩次渲染各用自己的 api,結果與「誰先呼叫」無關
    const deps = (get: () => unknown) => ({ api: { get: vi.fn(async () => get()) } as unknown as Api, goToLogin: vi.fn(), isOwner: async () => true, confirm: () => true });
    const first = renderManagePage(root, deps(() => slow));
    const second = renderManagePage(root, deps(() => ({ categories: [], tags: [{ id: T2, name: "新的", articleCount: 0 }] })));
    await second;
    expect(root.querySelector(".tag-name")!.textContent).toBe("新的");

    releaseSlow(taxonomy());
    await first;

    expect(root.querySelector(".tag-name")!.textContent).toBe("新的");
    expect(root.querySelectorAll("li.category-node")).toHaveLength(0);
  });
});

const submit = (button: HTMLElement) => button.click();
const settle = () => new Promise((r) => setTimeout(r, 0));
const fill = (input: HTMLInputElement | HTMLSelectElement, value: string) => {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

describe("新增分類", () => {
  it("大分類:送出修過空白的名稱(不帶 parentId)→ 重新載入清單 → 顯示成功訊息並清空輸入框", async () => {
    const t = setup();
    await t.done;
    const name = t.q<HTMLInputElement>("#new-category-name");
    fill(name, "  新分類 ");

    submit(t.q("#add-category-form button[type=submit]"));
    await settle();

    expect(t.post).toHaveBeenCalledTimes(1);
    expect(t.post).toHaveBeenCalledWith("/api/categories", { name: "新分類" });
    expect(t.get.mock.calls.map((c) => c[0])).toEqual(["/api/admin/taxonomy", "/api/admin/taxonomy"]);
    expect(t.q("#manage-message").textContent).toBe("已新增分類「新分類」");
    expect(t.q("#manage-message").getAttribute("role")).toBe("status");
    expect(t.q<HTMLInputElement>("#new-category-name").value).toBe("");
  });

  it("子分類:父分類選單只列大分類(第一個是「(大分類)」),選了就帶 parentId", async () => {
    const t = setup();
    await t.done;
    const parent = t.q<HTMLSelectElement>("#new-category-parent");
    expect([...parent.options].map((o) => [o.value, o.textContent])).toEqual([["", "(大分類)"], [B, "料理"], [A, "程式"]]);

    fill(t.q("#new-category-name"), "後端");
    fill(parent, A);
    submit(t.q("#add-category-form button[type=submit]"));
    await settle();

    expect(t.post).toHaveBeenCalledWith("/api/categories", { name: "後端", parentId: A });
  });

  it("名稱是空白 → 不呼叫 API,顯示提示(role=alert)", async () => {
    const t = setup();
    await t.done;
    fill(t.q("#new-category-name"), "   ");
    submit(t.q("#add-category-form button[type=submit]"));
    await settle();

    expect(t.post).not.toHaveBeenCalled();
    expect(t.q("#manage-message").textContent).toBe("請輸入名稱");
    expect(t.q("#manage-message").getAttribute("role")).toBe("alert");
  });

  it("輸入框有字數上限屬性(分類 100、標籤 50),與後端規則一致", async () => {
    const t = setup();
    await t.done;
    expect(t.q("#new-category-name").getAttribute("maxlength")).toBe("100");
    expect(t.q("#new-tag-name").getAttribute("maxlength")).toBe("50");
  });

  it("後端拒絕(例如 category_depth)→ 顯示它的訊息、不重新載入、輸入內容保留", async () => {
    const t = setup({ post: () => { throw new ApiError(409, "category_depth", "分類最多只能有 2 層:父分類必須是大分類"); } });
    await t.done;
    fill(t.q("#new-category-name"), "太深");
    submit(t.q("#add-category-form button[type=submit]"));
    await settle();

    expect(t.q("#manage-message").textContent).toBe("分類最多只能有 2 層:父分類必須是大分類");
    expect(t.q("#manage-message").getAttribute("role")).toBe("alert");
    expect(t.get).toHaveBeenCalledTimes(1);
    expect(t.q<HTMLInputElement>("#new-category-name").value).toBe("太深");
  });

  it("非 ApiError 的失敗 → 通用訊息,不洩漏原始錯誤文字", async () => {
    const t = setup({ post: () => { throw new Error("SECRET-INTERNAL"); } });
    await t.done;
    fill(t.q("#new-category-name"), "x");
    submit(t.q("#add-category-form button[type=submit]"));
    await settle();

    expect(t.q("#manage-message").textContent).toBe("操作失敗,請稍後再試");
    expect(root.textContent).not.toContain("SECRET-INTERNAL");
  });

  it("送出期間按鈕停用,連點只會送出一次;完成後恢復", async () => {
    let release!: (v: unknown) => void;
    const t = setup({ post: () => new Promise((r) => (release = r)) });
    await t.done;
    fill(t.q("#new-category-name"), "x");
    const button = t.q<HTMLButtonElement>("#add-category-form button[type=submit]");

    submit(button);
    await settle();
    expect(button.disabled).toBe(true);
    submit(button);
    t.q<HTMLFormElement>("#add-category-form").dispatchEvent(new Event("submit", { cancelable: true, bubbles: true })); // 繞過 disabled 的連點
    await settle();
    expect(t.post).toHaveBeenCalledTimes(1);

    release({ ok: true });
    await settle();
    expect(t.q<HTMLButtonElement>("#add-category-form button[type=submit]").disabled).toBe(false);
  });
});

describe("新增標籤", () => {
  it("送出修過空白的名稱 → POST /api/tags → 重新載入 → 成功訊息", async () => {
    const t = setup();
    await t.done;
    fill(t.q("#new-tag-name"), " vue ");
    submit(t.q("#add-tag-form button[type=submit]"));
    await settle();

    expect(t.post).toHaveBeenCalledWith("/api/tags", { name: "vue" });
    expect(t.get).toHaveBeenCalledTimes(2);
    expect(t.q("#manage-message").textContent).toBe("已新增標籤「vue」");
    expect(t.q<HTMLInputElement>("#new-tag-name").value).toBe("");
  });

  it("重名(tag_exists)→ 顯示後端訊息;空白名稱 → 提示且不呼叫 API", async () => {
    const t = setup({ post: () => { throw new ApiError(409, "tag_exists", "已經有同名的標籤(不分大小寫)"); } });
    await t.done;
    fill(t.q("#new-tag-name"), "REACT");
    submit(t.q("#add-tag-form button[type=submit]"));
    await settle();
    expect(t.q("#manage-message").textContent).toBe("已經有同名的標籤(不分大小寫)");

    t.post.mockClear();
    fill(t.q("#new-tag-name"), " ");
    submit(t.q("#add-tag-form button[type=submit]"));
    await settle();
    expect(t.post).not.toHaveBeenCalled();
    expect(t.q("#manage-message").textContent).toBe("請輸入名稱");
  });
});

describe("擁有者檢查晚到(過期回應守衛)", () => {
  it("舊畫面的擁有者檢查晚到且是 false:不導向登入、不載入資料,新畫面不受影響", async () => {
    let releaseOwner!: (v: boolean) => void;
    const slowOwner = new Promise<boolean>((r) => (releaseOwner = r));
    const oldGoToLogin = vi.fn();
    const oldGet = vi.fn(async () => taxonomy());
    const first = renderManagePage(root, { api: { get: oldGet } as unknown as Api, goToLogin: oldGoToLogin, isOwner: () => slowOwner, confirm: () => true });
    const newGet = vi.fn(async () => ({ categories: [], tags: [{ id: T2, name: "新的", articleCount: 0 }] }));
    await renderManagePage(root, { api: { get: newGet } as unknown as Api, goToLogin: vi.fn(), isOwner: async () => true, confirm: () => true });

    releaseOwner(false);
    await first;

    expect(oldGoToLogin).not.toHaveBeenCalled();
    expect(oldGet).not.toHaveBeenCalled();
    expect(root.querySelector(".tag-name")!.textContent).toBe("新的");
  });
});

describe("操作中途頁面被重新渲染(過期回應守衛)", () => {
  it("舊畫面的操作晚到:不重新載入、不寫訊息到新畫面", async () => {
    let release!: (v: unknown) => void;
    const t = setup({ post: () => new Promise((r) => (release = r)) });
    await t.done;
    fill(t.q("#new-tag-name"), "x");
    submit(t.q("#add-tag-form button[type=submit]"));
    await settle();

    const get2 = vi.fn(async () => ({ categories: [], tags: [] }));
    await renderManagePage(root, { api: { get: get2 } as unknown as Api, goToLogin: vi.fn(), isOwner: async () => true, confirm: () => true });
    release({ ok: true });
    await settle();

    expect(get2).toHaveBeenCalledTimes(1); // 只有新畫面自己的載入
    expect(t.get).toHaveBeenCalledTimes(1); // 舊畫面也不能再多發一次重新載入的請求(結果會被丟掉,純屬浪費)
    expect(root.querySelector("#manage-message")!.textContent).toBe("");
  });
});

// ---- 改名(就地編輯)----
describe.each([
  { kind: "分類", rowSel: `li.category-node[data-id="${B}"] > .category-node__row`, id: B, name: "料理", path: `/api/categories/${B}`, nameSel: ".category-name" },
  { kind: "標籤", rowSel: `li.tag-node[data-id="${T1}"] > .tag-node__row`, id: T1, name: "react", path: `/api/tags/${T1}`, nameSel: ".tag-name" },
])("改名:$kind", ({ kind, rowSel, name, path, nameSel }) => {
  const open = (t: ReturnType<typeof setup>) => {
    t.q<HTMLButtonElement>(`${rowSel} .btn-rename`).click();
    return { input: t.q<HTMLInputElement>(`${rowSel} .rename-input`), form: t.q<HTMLFormElement>(`${rowSel} form.rename-form`) };
  };

  it("按「改名」→ 該列出現預填目前名稱的輸入框(有字數上限、取得焦點),原本的名稱文字與按鈕先隱藏", async () => {
    const t = setup();
    await t.done;
    const { input } = open(t);
    expect(input.value).toBe(name);
    expect(input.getAttribute("maxlength")).toBe(kind === "分類" ? "100" : "50");
    expect(document.activeElement).toBe(input);
    expect(t.q<HTMLElement>(`${rowSel} ${nameSel}`).hidden).toBe(true);
  });

  it("儲存:PATCH 只送修過空白的新名稱 → 重新載入 → 成功訊息,編輯框消失", async () => {
    const t = setup();
    await t.done;
    const { input, form } = open(t);
    fill(input, "  新名字 ");
    form.requestSubmit();
    await settle();

    expect(t.patch).toHaveBeenCalledTimes(1);
    expect(t.patch).toHaveBeenCalledWith(path, { name: "新名字" });
    expect(t.get).toHaveBeenCalledTimes(2);
    expect(t.q("#manage-message").textContent).toBe(`已將${kind}「${name}」改名為「新名字」`);
    expect(root.querySelector("form.rename-form")).toBeNull();
  });

  it("名稱沒變(含只差空白)→ 不呼叫 API,直接收起編輯框", async () => {
    const t = setup();
    await t.done;
    const { input, form } = open(t);
    fill(input, ` ${name} `);
    form.requestSubmit();
    await settle();

    expect(t.patch).not.toHaveBeenCalled();
    expect(root.querySelector("form.rename-form")).toBeNull();
    expect(t.q<HTMLElement>(`${rowSel} ${nameSel}`).hidden).toBe(false);
  });

  it("空白名稱 → 提示「請輸入名稱」且不呼叫 API,編輯框保留", async () => {
    const t = setup();
    await t.done;
    const { input, form } = open(t);
    fill(input, "  ");
    form.requestSubmit();
    await settle();

    expect(t.patch).not.toHaveBeenCalled();
    expect(t.q("#manage-message").textContent).toBe("請輸入名稱");
    expect(root.querySelector("form.rename-form")).toBeTruthy();
  });

  it("取消按鈕與 Escape:不呼叫 API、收起編輯框、焦點回到「改名」按鈕", async () => {
    const t = setup();
    await t.done;
    open(t);
    t.q<HTMLButtonElement>(`${rowSel} .btn-cancel`).click();
    expect(root.querySelector("form.rename-form")).toBeNull();
    expect(document.activeElement).toBe(t.q(`${rowSel} .btn-rename`));

    const { input } = open(t);
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(root.querySelector("form.rename-form")).toBeNull();
    expect(document.activeElement).toBe(t.q(`${rowSel} .btn-rename`));
    expect(t.patch).not.toHaveBeenCalled();
  });

  it("後端拒絕(例如重名)→ 顯示後端訊息,編輯框保留、輸入內容保留", async () => {
    const t = setup({ patch: () => { throw new ApiError(409, "tag_exists", "已經有同名的標籤(不分大小寫)"); } });
    await t.done;
    const { input, form } = open(t);
    fill(input, "dup");
    form.requestSubmit();
    await settle();

    expect(t.q("#manage-message").textContent).toBe("已經有同名的標籤(不分大小寫)");
    expect(t.q("#manage-message").getAttribute("role")).toBe("alert");
    expect(t.q<HTMLInputElement>(`${rowSel} .rename-input`).value).toBe("dup");
  });

  it("同時只開一個編輯框:開第二個會收起第一個", async () => {
    const t = setup();
    await t.done;
    open(t);
    t.q<HTMLButtonElement>(`li.tag-node[data-id="${T2}"] .btn-rename, li.category-node[data-id="${A}"] > .category-node__row .btn-rename`).click();
    expect(root.querySelectorAll("form.rename-form")).toHaveLength(1);
  });
});

// ---- 搬移分類(兩段式)----
describe("搬移分類", () => {
  const rowOf = (id: string) => `li.category-node[data-id="${id}"] > .category-node__row`;
  const open = (t: ReturnType<typeof setup>, id: string) => {
    t.q<HTMLButtonElement>(`${rowOf(id)} .btn-move`).click();
    return { select: t.q<HTMLSelectElement>(`${rowOf(id)} .move-target`), form: t.q<HTMLFormElement>(`${rowOf(id)} form.move-form`) };
  };
  const opts = (select: HTMLSelectElement) => [...select.options].map((o) => [o.value, o.textContent]);

  it("子分類:目標選單 = 「(最上層)」+ 大分類(不含自己),預設選目前的父分類", async () => {
    const t = setup();
    await t.done;
    const { select } = open(t, C);
    expect(opts(select)).toEqual([["", "(最上層)"], [B, "料理"], [A, "程式"]]);
    expect(select.value).toBe(A);
  });

  it("沒有子分類的大分類也能搬(變成別人的子分類):目標不含自己,預設是「(最上層)」", async () => {
    const t = setup();
    await t.done;
    const { select } = open(t, B);
    expect(opts(select)).toEqual([["", "(最上層)"], [A, "程式"]]);
    expect(select.value).toBe("");
  });

  it("有子分類的大分類沒有「搬移」按鈕(只能留在最上層)", async () => {
    const t = setup();
    await t.done;
    expect(root.querySelector(`${rowOf(A)} .btn-move`)).toBeNull();
  });

  it("確定:PATCH 只送 parentId → 重新載入 → 成功訊息", async () => {
    const t = setup();
    await t.done;
    const { select, form } = open(t, B);
    fill(select, A);
    form.requestSubmit();
    await settle();

    expect(t.patch).toHaveBeenCalledTimes(1);
    expect(t.patch).toHaveBeenCalledWith(`/api/categories/${B}`, { parentId: A });
    expect(t.get).toHaveBeenCalledTimes(2);
    expect(t.q("#manage-message").textContent).toBe("已將分類「料理」移到「程式」");
    expect(root.querySelector("form.move-form")).toBeNull();
  });

  it("搬到最上層:送 parentId: null,訊息是「移到最上層」", async () => {
    const t = setup();
    await t.done;
    const { select, form } = open(t, C);
    fill(select, "");
    form.requestSubmit();
    await settle();

    expect(t.patch).toHaveBeenCalledWith(`/api/categories/${C}`, { parentId: null });
    expect(t.q("#manage-message").textContent).toBe("已將分類「前端」移到最上層");
  });

  it("目標沒變 → 不呼叫 API,直接收起;取消與 Escape 同樣不呼叫 API 並把焦點還給按鈕", async () => {
    const t = setup();
    await t.done;
    open(t, C).form.requestSubmit();
    await settle();
    expect(t.patch).not.toHaveBeenCalled();
    expect(root.querySelector("form.move-form")).toBeNull();

    open(t, C);
    t.q<HTMLButtonElement>(`${rowOf(C)} .btn-cancel`).click();
    expect(root.querySelector("form.move-form")).toBeNull();
    expect(document.activeElement).toBe(t.q(`${rowOf(C)} .btn-move`));

    open(t, C).select.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(root.querySelector("form.move-form")).toBeNull();
    expect(t.patch).not.toHaveBeenCalled();
  });

  it("後端拒絕(category_has_children 等)→ 顯示後端訊息,表單保留", async () => {
    const t = setup({ patch: () => { throw new ApiError(409, "category_depth", "分類最多只能有 2 層:父分類必須是大分類"); } });
    await t.done;
    const { select, form } = open(t, B);
    fill(select, A);
    form.requestSubmit();
    await settle();

    expect(t.q("#manage-message").textContent).toBe("分類最多只能有 2 層:父分類必須是大分類");
    expect(root.querySelector("form.move-form")).toBeTruthy();
  });
});

// ---- 合併標籤(兩段式 + 二次確認)----
describe("合併標籤", () => {
  const rowOf = (id: string) => `li.tag-node[data-id="${id}"] > .tag-node__row`;
  const open = (t: ReturnType<typeof setup>, id: string) => {
    t.q<HTMLButtonElement>(`${rowOf(id)} .btn-merge`).click();
    return { select: t.q<HTMLSelectElement>(`${rowOf(id)} .merge-target`), form: t.q<HTMLFormElement>(`${rowOf(id)} form.merge-form`) };
  };

  it("目標選單 = 「(選擇目標標籤)」+ 其他標籤(不含自己)", async () => {
    const t = setup();
    await t.done;
    expect([...open(t, T1).select.options].map((o) => [o.value, o.textContent])).toEqual([["", "(選擇目標標籤)"], [T2, "冷門"]]);
  });

  it("只有一個標籤時沒有「合併」按鈕", async () => {
    const t = setup({ get: () => ({ categories: [], tags: [{ id: T1, name: "react", articleCount: 1 }] }) });
    await t.done;
    expect(root.querySelector(".btn-merge")).toBeNull();
  });

  it("沒選目標 → 提示且不確認、不呼叫 API", async () => {
    const t = setup();
    await t.done;
    open(t, T1).form.requestSubmit();
    await settle();

    expect(t.confirm).not.toHaveBeenCalled();
    expect(t.post).not.toHaveBeenCalled();
    expect(t.q("#manage-message").textContent).toBe("請選擇目標標籤");
  });

  it("確認框寫明來源、目標與受影響篇數;同意 → POST merge → 重新載入 → 成功訊息", async () => {
    const t = setup();
    await t.done;
    const { select, form } = open(t, T1);
    fill(select, T2);
    form.requestSubmit();
    await settle();

    expect(t.confirm).toHaveBeenCalledTimes(1);
    const text = t.confirm.mock.calls[0]![0];
    expect(text).toContain("react");
    expect(text).toContain("冷門");
    expect(text).toContain("3 篇");
    expect(t.post).toHaveBeenCalledWith(`/api/tags/${T1}/merge`, { targetId: T2 });
    expect(t.get).toHaveBeenCalledTimes(2);
    expect(t.q("#manage-message").textContent).toBe("已將標籤「react」合併到「冷門」");
  });

  it("不同意 → 完全不呼叫 API,表單保留", async () => {
    const t = setup({ confirm: () => false });
    await t.done;
    const { select, form } = open(t, T1);
    fill(select, T2);
    form.requestSubmit();
    await settle();

    expect(t.confirm).toHaveBeenCalledTimes(1);
    expect(t.post).not.toHaveBeenCalled();
    expect(root.querySelector("form.merge-form")).toBeTruthy();
  });

  it("後端回 404(目標已被刪)→ 顯示後端訊息", async () => {
    const t = setup({ post: () => { throw new ApiError(404, "tag_not_found", "找不到這個標籤"); } });
    await t.done;
    const { select, form } = open(t, T1);
    fill(select, T2);
    form.requestSubmit();
    await settle();

    expect(t.q("#manage-message").textContent).toBe("找不到這個標籤");
  });

  it("合併、改名、搬移的編輯框同時只開一個", async () => {
    const t = setup();
    await t.done;
    t.q<HTMLButtonElement>(`${rowOf(T1)} .btn-rename`).click();
    open(t, T1);
    expect(root.querySelectorAll("form.rename-form, form.merge-form, form.move-form")).toHaveLength(1);
    expect(root.querySelector("form.merge-form")).toBeTruthy();
  });
});

// ---- 刪除(二次確認,確認框顯示影響篇數)----
describe("刪除分類", () => {
  const rowOf = (id: string) => `li.category-node[data-id="${id}"] > .category-node__row`;
  const click = (t: ReturnType<typeof setup>, id: string) => t.q<HTMLButtonElement>(`${rowOf(id)} .btn-delete`).click();

  it("有文章:確認框寫明名稱與篇數,並說明文章會變成「未分類」;同意 → DELETE → 重新載入 → 成功訊息", async () => {
    const t = setup();
    await t.done;
    click(t, C); // 前端:2 篇
    await settle();

    expect(t.confirm).toHaveBeenCalledTimes(1);
    const text = t.confirm.mock.calls[0]![0];
    expect(text).toContain("前端");
    expect(text).toContain("2 篇");
    expect(text).toContain("未分類");
    expect(t.del).toHaveBeenCalledWith(`/api/categories/${C}`);
    expect(t.get).toHaveBeenCalledTimes(2);
    expect(t.q("#manage-message").textContent).toBe("已刪除分類「前端」");
  });

  it("沒有文章:確認框不提篇數", async () => {
    const t = setup();
    await t.done;
    click(t, B); // 料理:0 篇
    await settle();

    const text = t.confirm.mock.calls[0]![0];
    expect(text).toContain("料理");
    expect(text).not.toContain("篇");
    expect(t.del).toHaveBeenCalledWith(`/api/categories/${B}`);
  });

  it("不同意 → 完全不呼叫 API、沒有訊息", async () => {
    const t = setup({ confirm: () => false });
    await t.done;
    click(t, C);
    await settle();

    expect(t.confirm).toHaveBeenCalledTimes(1);
    expect(t.del).not.toHaveBeenCalled();
    expect(t.q("#manage-message").textContent).toBe("");
  });

  it("底下還有子分類 → 不確認、不呼叫 API,直接提示請先移動或刪除子分類", async () => {
    const t = setup();
    await t.done;
    click(t, A);
    await settle();

    expect(t.confirm).not.toHaveBeenCalled();
    expect(t.del).not.toHaveBeenCalled();
    expect(t.q("#manage-message").textContent).toBe("這個分類底下還有子分類,請先移動或刪除它們");
    expect(t.q("#manage-message").getAttribute("role")).toBe("alert");
  });

  it("後端拒絕 / 失敗 → 顯示訊息,列表不重新載入", async () => {
    const t = setup({ del: () => { throw new ApiError(404, "category_not_found", "找不到這個分類"); } });
    await t.done;
    click(t, C);
    await settle();

    expect(t.q("#manage-message").textContent).toBe("找不到這個分類");
    expect(t.get).toHaveBeenCalledTimes(1);
  });
});

describe("刪除標籤", () => {
  const click = (t: ReturnType<typeof setup>, id: string) => t.q<HTMLButtonElement>(`li.tag-node[data-id="${id}"] .btn-delete`).click();

  it("確認框寫明名稱與篇數(會從這些文章移除);同意 → DELETE → 重新載入 → 成功訊息", async () => {
    const t = setup();
    await t.done;
    click(t, T1); // react:3 篇
    await settle();

    const text = t.confirm.mock.calls[0]![0];
    expect(text).toContain("react");
    expect(text).toContain("3 篇");
    expect(t.del).toHaveBeenCalledWith(`/api/tags/${T1}`);
    expect(t.get).toHaveBeenCalledTimes(2);
    expect(t.q("#manage-message").textContent).toBe("已刪除標籤「react」");
  });

  it("沒有文章:確認框不提篇數;不同意 → 不呼叫 API", async () => {
    const t = setup({ confirm: () => false });
    await t.done;
    click(t, T2); // 冷門:0 篇
    await settle();

    expect(t.confirm.mock.calls[0]![0]).not.toContain("篇");
    expect(t.del).not.toHaveBeenCalled();
  });

  it("送出期間所有按鈕停用:操作進行中不能再按另一個刪除", async () => {
    let release!: (v: unknown) => void;
    const t = setup({ del: () => new Promise((r) => (release = r)) });
    await t.done;
    click(t, T1);
    await settle();

    expect(t.qa<HTMLButtonElement>("button").every((b) => b.disabled)).toBe(true);
    release({ deleted: true });
    await settle();
    expect(t.qa<HTMLButtonElement>("button").some((b) => b.disabled)).toBe(false);
  });
});
