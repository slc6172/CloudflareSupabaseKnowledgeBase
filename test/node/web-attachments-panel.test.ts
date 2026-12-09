// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Api } from "../../src/web/api.ts";
import { createPutFile, formatFileSize, renderAttachmentsPanel } from "../../src/web/attachments-panel.ts";

const ART = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const A1 = "a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1";
const A2 = "a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2";
const A3 = "a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3";
const F1 = "f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f1f1";
const F2 = "f2f2f2f2-f2f2-4f2f-8f2f-f2f2f2f2f2f2";
type Obj = Record<string, unknown>;

const photo = (over: Obj = {}) => ({ id: A1, type: "photo", fileName: "圖.png", fileSize: 1536, url: null, status: "ready", createdAt: "2026-11-11T00:00:00+00:00", folderId: null, ...over });
const link = (over: Obj = {}) => ({ id: A2, type: "url", fileName: "官網", fileSize: null, url: "https://example.com/doc", status: "ready", createdAt: "2026-11-11T00:00:00+00:00", folderId: null, ...over });
const pdf = (over: Obj = {}) => ({ id: A3, type: "pdf", fileName: "報告.pdf", fileSize: 3 * 1024 * 1024, url: null, status: "pending", createdAt: "2026-11-11T00:00:00+00:00", folderId: null, ...over });

let root: HTMLElement;
beforeEach(() => {
  document.body.replaceChildren();
  root = document.createElement("div");
  document.body.append(root);
});

interface Opts {
  list?: unknown | (() => unknown);
  confirm?: (m: string) => boolean;
  post?: (path: string, body: unknown) => unknown | Promise<unknown>;
  del?: (path: string) => unknown | Promise<unknown>;
  patch?: (path: string, body: unknown) => unknown | Promise<unknown>;
  putFile?: (upload: { uploadUrl: string; apikey: string }, file: File) => Promise<void>;
}
function setup(o: Opts = {}) {
  const get = vi.fn(async (_path: string) => (typeof o.list === "function" ? (o.list as () => unknown)() : (o.list ?? { folders: [], attachments: [] })));
  const post = vi.fn(async (path: string, body: unknown) => (o.post ? o.post(path, body) : {}));
  const del = vi.fn(async (path: string) => (o.del ? o.del(path) : { deleted: true }));
  const confirm = vi.fn(o.confirm ?? (() => true));
  const putFile = vi.fn(o.putFile ?? (async () => undefined));
  const patch = vi.fn(async (path: string, body: unknown) => (o.patch ? o.patch(path, body) : {}));
  const api = { get, post, patch, delete: del } as unknown as Api;
  const done = renderAttachmentsPanel(root, { api, confirm, putFile }, ART);
  const q = <T extends HTMLElement>(sel: string) => root.querySelector(sel) as T;
  const qa = <T extends HTMLElement>(sel: string) => [...root.querySelectorAll(sel)] as T[];
  return { get, post, patch, del, confirm, putFile, done, q, qa };
}
const settle = () => new Promise((r) => setTimeout(r, 0));
const item = (id: string) => `li.attachment-item[data-id="${id}"]`;

describe("編輯面板:連結的渲染端縱深防禦(與公開附件區同一條規則)", () => {
  it.each([[" https://leading-space.example.com"], ["https://trailing-space.example.com "]])("網址前後有空白(%j)→ 不是連結,只顯示文字", async (url) => {
    const t = setup({ list: { folders: [], attachments: [link({ url })] } });
    await t.done;
    expect(t.q(`${item(A2)} a.attachment-open`)).toBeNull();
    expect(t.q(item(A2)).querySelector("[href]")).toBeNull();
    expect(t.q(`${item(A2)} .attachment-url`).textContent).toBe(url);
  });
});

describe("formatFileSize", () => {
  it.each([[0, "0 B"], [1, "1 B"], [1023, "1023 B"], [1024, "1.0 KB"], [1536, "1.5 KB"], [1048575, "1024.0 KB"], [1048576, "1.0 MB"], [3 * 1024 * 1024, "3.0 MB"], [20 * 1024 * 1024, "20.0 MB"]])("%d → %s", (bytes, text) => {
    expect(formatFileSize(bytes)).toBe(text);
  });
});

describe("載入與呈現", () => {
  it("只呼叫一次 GET /api/articles/<id>/attachments;依回傳順序列出;檔名與中繼資料都是文字", async () => {
    const t = setup({ list: { folders: [], attachments: [photo(), link(), pdf()] } });
    await t.done;

    expect(t.get.mock.calls.map((c) => c[0])).toEqual([`/api/articles/${ART}/attachments`]);
    expect(t.qa("li.attachment-item").map((li) => li.dataset.id)).toEqual([A1, A2, A3]);
    expect(t.q(`${item(A1)} .attachment-name`).textContent).toBe("圖.png");
    expect(t.q(`${item(A1)} .attachment-meta`).textContent).toBe("圖片 · 1.5 KB");
    expect(t.q(`${item(A2)} .attachment-meta`).textContent).toBe("連結");
    expect(t.q(`${item(A3)} .attachment-meta`).textContent).toBe("PDF · 3.0 MB · 未完成");
    expect(t.q("#attachments-status").textContent).toBe("");
  });

  it("檔案(ready)有同源的下載連結;連結附件有外部連結(新分頁、noopener noreferrer);pending 沒有下載連結", async () => {
    const t = setup({ list: { folders: [], attachments: [photo(), link(), pdf()] } });
    await t.done;

    const download = t.q<HTMLAnchorElement>(`${item(A1)} a.attachment-download`);
    expect(download.getAttribute("href")).toBe(`/api/attachments/${A1}/content`);
    expect(download.hasAttribute("download")).toBe(true);
    const open = t.q<HTMLAnchorElement>(`${item(A2)} a.attachment-open`);
    expect(open.getAttribute("href")).toBe("https://example.com/doc");
    expect(open.getAttribute("target")).toBe("_blank");
    expect(open.getAttribute("rel")).toBe("noopener noreferrer");
    expect(t.q(`${item(A2)} a.attachment-download`)).toBeNull();
    expect(t.q(`${item(A3)} a.attachment-download`)).toBeNull();
  });

  it("資料庫裡的連結即使不是 http(s)(深度防禦)也不會變成可點的連結,只顯示成文字", async () => {
    const t = setup({ list: { folders: [], attachments: [link({ url: "javascript:alert(1)" }), link({ id: A3, url: "https://u:p@example.com/" })] } });
    await t.done;
    expect(t.qa("a.attachment-open")).toEqual([]);
    expect(t.q(`${item(A2)} .attachment-url`).textContent).toBe("javascript:alert(1)");
  });

  it("沒有附件 → 空狀態文字", async () => {
    const t = setup();
    await t.done;
    expect(t.q("#attachment-list").textContent).toContain("還沒有附件");
    expect(t.qa("li.attachment-item")).toEqual([]);
  });

  it("名稱一律以文字呈現,不被當成 HTML", async () => {
    const evil = "<img src=x onerror=alert(1)>.png";
    const t = setup({ list: { folders: [], attachments: [photo({ fileName: evil })] } });
    await t.done;
    expect(t.q(".attachment-name").textContent).toBe(evil);
    expect(root.querySelector("img")).toBeNull();
  });

  it("API 錯誤 → 顯示它的訊息(role=alert);非 ApiError → 通用訊息,不洩漏原始錯誤文字", async () => {
    const a = setup({ list: () => { throw new ApiError(502, "data_unavailable", "資料服務暫時無法使用"); } });
    await a.done;
    expect(a.q("[role=alert]").textContent).toBe("資料服務暫時無法使用");
    const b = setup({ list: () => { throw new Error("SECRET-INTERNAL"); } });
    await b.done;
    expect(b.q("[role=alert]").textContent).toBe("載入失敗,請稍後再試");
    expect(root.textContent).not.toContain("SECRET-INTERNAL");
  });

  it.each([
    ["不是物件", "nope"], ["attachments 不是陣列", { folders: [], attachments: {} }], ["缺 id", { folders: [], attachments: [{ ...photo(), id: undefined }] }], ["type 未知", { folders: [], attachments: [photo({ type: "exe" })] }],
    ["size 是字串", { folders: [], attachments: [photo({ fileSize: "5" })] }], ["size 是負數", { folders: [], attachments: [photo({ fileSize: -1 })] }], ["status 未知", { folders: [], attachments: [photo({ status: "weird" })] }], ["名稱不是字串", { folders: [], attachments: [photo({ fileName: 5 })] }],
  ])("回應形狀不對(%s)→ 通用錯誤訊息,不畫任何項目", async (_label, bad) => {
    const t = setup({ list: bad });
    await t.done;
    expect(t.q("[role=alert]").textContent).toBe("載入失敗,請稍後再試");
    expect(t.qa("li.attachment-item")).toEqual([]);
  });

  it("過期回應守衛:同一個容器又渲染了一次,較早、較慢的回應不能蓋掉新畫面", async () => {
    let release!: (v: unknown) => void;
    const slow = new Promise((r) => (release = r));
    const deps = (list: () => unknown) => ({ api: { get: vi.fn(async () => list()) } as unknown as Api, confirm: () => true, putFile: async () => undefined });
    const first = renderAttachmentsPanel(root, deps(() => slow), ART);
    const second = renderAttachmentsPanel(root, deps(() => ({ folders: [], attachments: [pdf()] })), ART);
    await second;
    release({ folders: [], attachments: [photo()] });
    await first;
    expect(root.querySelectorAll("li.attachment-item")).toHaveLength(1);
    expect(root.querySelector("li.attachment-item")!.getAttribute("data-id")).toBe(A3);
  });
});

describe("刪除", () => {
  it("確認框寫明名稱;同意 → DELETE → 該項消失、成功訊息;最後一個刪掉回到空狀態", async () => {
    const t = setup({ list: { folders: [], attachments: [photo()] } });
    await t.done;

    t.q<HTMLButtonElement>(`${item(A1)} .btn-delete`).click();
    await settle();

    expect(t.confirm).toHaveBeenCalledTimes(1);
    expect(t.confirm.mock.calls[0]![0]).toContain("圖.png");
    expect(t.del).toHaveBeenCalledWith(`/api/attachments/${A1}`);
    expect(t.qa("li.attachment-item")).toEqual([]);
    expect(t.q("#attachments-message").textContent).toBe("已刪除附件「圖.png」");
    expect(t.q("#attachment-list").textContent).toContain("還沒有附件");
  });

  it("不同意 → 完全不呼叫 API", async () => {
    const t = setup({ list: { folders: [], attachments: [photo()] }, confirm: () => false });
    await t.done;
    t.q<HTMLButtonElement>(`${item(A1)} .btn-delete`).click();
    await settle();
    expect(t.del).not.toHaveBeenCalled();
    expect(t.qa("li.attachment-item")).toHaveLength(1);
  });

  it("失敗 → 顯示後端訊息(role=alert),項目保留;非 ApiError → 通用訊息", async () => {
    const t = setup({ list: { folders: [], attachments: [photo()] }, del: () => { throw new ApiError(404, "attachment_not_found", "找不到這個附件"); } });
    await t.done;
    t.q<HTMLButtonElement>(`${item(A1)} .btn-delete`).click();
    await settle();
    expect(t.q("#attachments-message").textContent).toBe("找不到這個附件");
    expect(t.q("#attachments-message").getAttribute("role")).toBe("alert");
    expect(t.qa("li.attachment-item")).toHaveLength(1);

    const u = setup({ list: { folders: [], attachments: [photo()] }, del: () => { throw new Error("SECRET-INTERNAL"); } });
    await u.done;
    u.q<HTMLButtonElement>(`${item(A1)} .btn-delete`).click();
    await settle();
    expect(u.q("#attachments-message").textContent).toBe("操作失敗,請稍後再試");
  });

  it("進行中:所有按鈕停用,連點只送出一次;完成後恢復", async () => {
    let release!: (v: unknown) => void;
    const t = setup({ list: { folders: [], attachments: [photo(), pdf()] }, del: () => new Promise((r) => (release = r)) });
    await t.done;
    const button = t.q<HTMLButtonElement>(`${item(A1)} .btn-delete`);
    button.click();
    await settle();
    expect(t.qa<HTMLButtonElement>("button").every((b) => b.disabled)).toBe(true);
    button.click();
    t.q<HTMLButtonElement>(`${item(A3)} .btn-delete`).click();
    await settle();
    expect(t.del).toHaveBeenCalledTimes(1);
    release({ deleted: true });
    await settle();
    expect(t.qa<HTMLButtonElement>("button").some((b) => b.disabled)).toBe(false);
  });

  it("操作中畫面被重新渲染:舊畫面的結果不寫進新畫面", async () => {
    let release!: (v: unknown) => void;
    const t = setup({ list: { folders: [], attachments: [photo()] }, del: () => new Promise((r) => (release = r)) });
    await t.done;
    t.q<HTMLButtonElement>(`${item(A1)} .btn-delete`).click();
    await settle();
    await renderAttachmentsPanel(root, { api: { get: async () => ({ folders: [], attachments: [pdf()] }) } as unknown as Api, confirm: () => true, putFile: async () => undefined }, ART);
    release({ deleted: true });
    await settle();
    expect(root.querySelector("#attachments-message")!.textContent).toBe("");
    expect(root.querySelectorAll("li.attachment-item")).toHaveLength(1);
  });
});

const fill = (input: HTMLInputElement, value: string) => {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
};
const submitLink = (t: ReturnType<typeof setup>) => t.q<HTMLButtonElement>("#add-link-form button[type=submit]").click();

describe("加入外部連結", () => {
  it("送出前端先驗證過的網址(修空白)與名稱 → POST /api/attachments → 新項目加到清單、輸入框清空、成功訊息", async () => {
    const t = setup({ post: () => link({ id: A2, fileName: "官網文件" }) });
    await t.done;
    fill(t.q("#new-link-url"), "  https://example.com/doc ");
    fill(t.q("#new-link-name"), " 官網文件 ");

    submitLink(t);
    await settle();

    expect(t.post).toHaveBeenCalledTimes(1);
    expect(t.post).toHaveBeenCalledWith("/api/attachments", { articleId: ART, url: "https://example.com/doc", name: "官網文件" });
    expect(t.qa("li.attachment-item").map((li) => li.dataset.id)).toEqual([A2]);
    expect(t.q<HTMLInputElement>("#new-link-url").value).toBe("");
    expect(t.q<HTMLInputElement>("#new-link-name").value).toBe("");
    expect(t.q("#attachments-message").textContent).toBe("已加入連結「官網文件」");
  });

  it("名稱留空 → 不送 name(由後端用網址的主機名稱)", async () => {
    const t = setup({ post: () => link() });
    await t.done;
    fill(t.q("#new-link-url"), "https://example.com/doc");
    submitLink(t);
    await settle();
    expect(t.post).toHaveBeenCalledWith("/api/attachments", { articleId: ART, url: "https://example.com/doc" });
  });

  it("輸入框有字數上限(網址 2048、名稱 255),與後端規則一致", async () => {
    const t = setup();
    await t.done;
    expect(t.q("#new-link-url").getAttribute("maxlength")).toBe("2048");
    expect(t.q("#new-link-name").getAttribute("maxlength")).toBe("255");
  });

  it.each([
    ["空白", "   "], ["javascript:", "javascript:alert(1)"], ["data:", "data:text/html,x"], ["ftp:", "ftp://example.com/"], ["沒有協定", "example.com"],
    ["內嵌帳密", "https://user:pw@example.com/"], ["含空白", "https://exa mple.com/"],
  ])("網址不合法(%s)→ 提示、不呼叫 API", async (_label, value) => {
    const t = setup();
    await t.done;
    fill(t.q("#new-link-url"), value);
    submitLink(t);
    await settle();

    expect(t.post).not.toHaveBeenCalled();
    expect(t.q("#attachments-message").textContent).toBe("連結只接受 http(s) 網址,且不可含帳號密碼或空白");
    expect(t.q("#attachments-message").getAttribute("role")).toBe("alert");
  });

  it("名稱含控制字元 → 提示、不呼叫 API", async () => {
    const t = setup();
    await t.done;
    fill(t.q("#new-link-url"), "https://example.com/");
    fill(t.q("#new-link-name"), "a\u0001b"); // 換行會被文字輸入框自己剝掉(HTML 的 value 淨化),所以用不會被剝的控制字元
    submitLink(t);
    await settle();
    expect(t.post).not.toHaveBeenCalled();
    expect(t.q("#attachments-message").textContent).toBe("名稱不可含換行或控制字元");
  });

  it("已經有 50 個附件 → 提示每篇最多 50 個,不呼叫 API", async () => {
    const many = Array.from({ length: 50 }, (_, i) => photo({ id: `b0000000-0000-4000-8000-${String(i).padStart(12, "0")}` }));
    const t = setup({ list: { folders: [], attachments: many } });
    await t.done;
    fill(t.q("#new-link-url"), "https://example.com/");
    submitLink(t);
    await settle();
    expect(t.post).not.toHaveBeenCalled();
    expect(t.q("#attachments-message").textContent).toBe("每篇文章最多 50 個附件");
  });

  it("後端拒絕(例如 attachment_limit / invalid_url)→ 顯示後端訊息,輸入內容保留,不新增項目", async () => {
    const t = setup({ post: () => { throw new ApiError(409, "attachment_limit", "每篇文章最多 50 個附件"); } });
    await t.done;
    fill(t.q("#new-link-url"), "https://example.com/");
    submitLink(t);
    await settle();
    expect(t.q("#attachments-message").textContent).toBe("每篇文章最多 50 個附件");
    expect(t.q<HTMLInputElement>("#new-link-url").value).toBe("https://example.com/");
    expect(t.qa("li.attachment-item")).toEqual([]);
  });

  it("非 ApiError 或回應形狀不對 → 通用訊息,不洩漏原始錯誤、不新增項目", async () => {
    const a = setup({ post: () => { throw new Error("SECRET-INTERNAL"); } });
    await a.done;
    fill(a.q("#new-link-url"), "https://example.com/");
    submitLink(a);
    await settle();
    expect(a.q("#attachments-message").textContent).toBe("操作失敗,請稍後再試");
    expect(root.textContent).not.toContain("SECRET-INTERNAL");

    const b = setup({ post: () => ({ nope: 1 }) });
    await b.done;
    fill(b.q("#new-link-url"), "https://example.com/");
    submitLink(b);
    await settle();
    expect(b.q("#attachments-message").textContent).toBe("操作失敗,請稍後再試");
    expect(b.qa("li.attachment-item")).toEqual([]);
  });

  it("進行中:按鈕停用,連點與繞過 disabled 的 submit 事件都只送出一次;完成後恢復", async () => {
    let release!: (v: unknown) => void;
    const t = setup({ post: () => new Promise((r) => (release = r)) });
    await t.done;
    fill(t.q("#new-link-url"), "https://example.com/");
    const button = t.q<HTMLButtonElement>("#add-link-form button[type=submit]");
    button.click();
    await settle();
    expect(button.disabled).toBe(true);
    button.click();
    t.q<HTMLFormElement>("#add-link-form").dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    await settle();
    expect(t.post).toHaveBeenCalledTimes(1);
    release(link());
    await settle();
    expect(t.q<HTMLButtonElement>("#add-link-form button[type=submit]").disabled).toBe(false);
  });

  it("操作中畫面被重新渲染:舊畫面的結果不寫進新畫面", async () => {
    let release!: (v: unknown) => void;
    const t = setup({ post: () => new Promise((r) => (release = r)) });
    await t.done;
    fill(t.q("#new-link-url"), "https://example.com/");
    submitLink(t);
    await settle();
    await renderAttachmentsPanel(root, { api: { get: async () => ({ folders: [], attachments: [] }) } as unknown as Api, confirm: () => true, putFile: async () => undefined }, ART);
    release(link());
    await settle();
    expect(root.querySelector("#attachments-message")!.textContent).toBe("");
    expect(root.querySelectorAll("li.attachment-item")).toHaveLength(0);
  });
});

// ---- 上傳檔案(多檔依序直傳)----
const OBJ = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const GOOD_URL = `https://abcdefgh.supabase.co/storage/v1/object/upload/sign/attachments/${ART}/${OBJ}.png?token=TOK123`;
const KEY = "sb_publishable_TESTKEY";
const ticket = (over: Obj = {}) => ({ id: A1, type: "photo", fileName: "pic.png", uploadUrl: GOOD_URL, apikey: KEY, ...over });
const makeFile = (name: string, size = 10) => {
  const file = new File([new Uint8Array(Math.min(size, 16))], name);
  Object.defineProperty(file, "size", { value: size }); // 不真的配置 21 MiB 的記憶體
  return file;
};
const choose = (t: ReturnType<typeof setup>, files: File[]) => {
  const input = t.q<HTMLInputElement>("#attachment-files");
  Object.defineProperty(input, "files", { value: files, configurable: true });
  input.dispatchEvent(new Event("change", { bubbles: true }));
};
const statusLines = (t: ReturnType<typeof setup>) => t.qa("#upload-status li").map((li) => li.textContent);
// 等到有 n 行狀態,而且每一行都已結束(不是「上傳中…」)——只等「行數」會在剛開始時就成立,斷言會跑得太早
const finished = (t: ReturnType<typeof setup>, n: number) => vi.waitFor(() => { expect(statusLines(t)).toHaveLength(n); expect(statusLines(t).some((l) => l?.endsWith("上傳中…"))).toBe(false); });
// 依路徑回應:upload-url → 票;confirm → ready 項目
const router = (o: { ticket?: (n: number) => unknown; confirm?: (id: string) => unknown } = {}) => {
  let n = 0;
  return (path: string) => {
    if (path === "/api/attachments/upload-url") return (o.ticket ?? (() => ticket()))(n++);
    const m = /^\/api\/attachments\/([^/]+)\/confirm$/.exec(path);
    if (m) return (o.confirm ?? ((id: string) => photo({ id, fileName: "pic.png", fileSize: 10 })))(m[1]!);
    throw new Error(`unexpected ${path}`);
  };
};

describe("上傳檔案", () => {
  it("檔案輸入框可多選;每個檔案:簽發 → 直傳 → 確認 → 加到清單;狀態列與輸入框恢復", async () => {
    const t = setup({ post: router() });
    await t.done;
    expect(t.q("#attachment-files").hasAttribute("multiple")).toBe(true);
    const file = makeFile("pic.png", 10);

    choose(t, [file]);
    await vi.waitFor(() => expect(statusLines(t)).toEqual(["pic.png:完成"]));

    expect(t.post.mock.calls.map((c) => c[0])).toEqual(["/api/attachments/upload-url", `/api/attachments/${A1}/confirm`]);
    expect(t.post.mock.calls[0]![1]).toEqual({ articleId: ART, fileName: "pic.png", size: 10 });
    expect(t.putFile).toHaveBeenCalledTimes(1);
    expect(t.putFile).toHaveBeenCalledWith({ uploadUrl: GOOD_URL, apikey: KEY }, file);
    expect(t.qa("li.attachment-item").map((li) => li.dataset.id)).toEqual([A1]);
    expect(t.q<HTMLInputElement>("#attachment-files").disabled).toBe(false);
    expect(t.qa<HTMLButtonElement>("button").some((b) => b.disabled)).toBe(false);
  });

  it("多個檔案依序處理(上一個確認完才簽發下一個),各有自己的狀態列", async () => {
    const order: string[] = [];
    const route = router({ ticket: (n) => ticket({ id: n === 0 ? A1 : A2, uploadUrl: GOOD_URL }), confirm: (id) => photo({ id, fileName: id === A1 ? "a.png" : "b.png" }) });
    const t = setup({
      post: (path) => { order.push(`post:${path}`); return route(path); },
      putFile: async (_u, file) => void order.push(`put:${file.name}`),
    });
    await t.done;
    choose(t, [makeFile("a.png"), makeFile("b.png")]);
    await vi.waitFor(() => expect(statusLines(t)).toEqual(["a.png:完成", "b.png:完成"]));

    expect(order).toEqual([
      "post:/api/attachments/upload-url", "put:a.png", `post:/api/attachments/${A1}/confirm`,
      "post:/api/attachments/upload-url", "put:b.png", `post:/api/attachments/${A2}/confirm`,
    ]);
    expect(t.qa("li.attachment-item").map((li) => li.dataset.id)).toEqual([A1, A2]);
  });

  it.each([
    ["svg", "evil.svg", 10, "這種檔案類型不能上傳"], ["html", "x.HTML", 10, "這種檔案類型不能上傳"], ["js", "x.js", 10, "這種檔案類型不能上傳"],
    ["未知副檔名", "tool.exe", 10, "不支援這種副檔名"], ["沒有副檔名", "Makefile", 10, "不支援這種副檔名"],
    ["空檔案", "a.png", 0, "檔案是空的"], ["超過 20 MiB", "big.zip", 20 * 1024 * 1024 + 1, "超過 20 MiB 上限"], ["檔名含控制字元", "a\u0001.png", 10, "檔名不可含換行或控制字元"],
  ])("預檢不通過(%s)→ 狀態列顯示原因,完全不呼叫 API 與直傳", async (_label, name, size, reason) => {
    const t = setup({ post: router() });
    await t.done;
    choose(t, [makeFile(name, size)]);
    await finished(t, 1);

    expect(statusLines(t)[0]).toBe(`${name}:失敗(${reason})`);
    expect(t.post).not.toHaveBeenCalled();
    expect(t.putFile).not.toHaveBeenCalled();
  });

  it("剛好 20 MiB 可以;預檢失敗的檔案不影響同一批裡其他合格的檔案", async () => {
    const t = setup({ post: router() });
    await t.done;
    choose(t, [makeFile("bad.exe"), makeFile("ok.png", 20 * 1024 * 1024)]);
    await finished(t, 2);
    expect(statusLines(t)).toEqual(["bad.exe:失敗(不支援這種副檔名)", "ok.png:完成"]);
    expect(t.post.mock.calls[0]![1]).toMatchObject({ size: 20 * 1024 * 1024 });
  });

  it("已經有 50 個附件 → 每個檔案都提示每篇最多 50 個,不呼叫 API", async () => {
    const many = Array.from({ length: 50 }, (_, i) => photo({ id: `b0000000-0000-4000-8000-${String(i).padStart(12, "0")}` }));
    const t = setup({ list: { folders: [], attachments: many }, post: router() });
    await t.done;
    choose(t, [makeFile("a.png")]);
    await finished(t, 1);
    expect(statusLines(t)[0]).toBe("a.png:失敗(每篇文章最多 50 個附件)");
    expect(t.post).not.toHaveBeenCalled();
  });

  it("簽發被拒(例如後端驗證不過)→ 狀態列顯示後端訊息,不直傳、不需清理", async () => {
    const t = setup({ post: () => { throw new ApiError(400, "forbidden_type", "這種檔案類型不能上傳"); } });
    await t.done;
    choose(t, [makeFile("a.png")]);
    await finished(t, 1);
    expect(statusLines(t)[0]).toBe("a.png:失敗(這種檔案類型不能上傳)");
    expect(t.putFile).not.toHaveBeenCalled();
    expect(t.del).not.toHaveBeenCalled();
  });

  it.each([
    ["不是 Storage 簽名網址", ticket({ uploadUrl: "https://evil.example/steal?token=T" })],
    ["http(非本機)", ticket({ uploadUrl: GOOD_URL.replace("https:", "http:") })],
    ["apikey 含不安全字元", ticket({ apikey: "bad key\n" })],
    ["缺 uploadUrl", { id: A1, apikey: KEY }],
    ["id 不是字串", ticket({ id: 5 })],
  ])("API 給的簽名資料不可信(%s)→ 絕不把檔案送出去;已建立的 pending 列盡力清掉", async (_label, bad) => {
    const t = setup({ post: router({ ticket: () => bad }) });
    await t.done;
    choose(t, [makeFile("a.png")]);
    await finished(t, 1);

    expect(statusLines(t)[0]).toBe("a.png:失敗(上傳失敗,請稍後再試)");
    expect(t.putFile).not.toHaveBeenCalled();
    if (typeof (bad as Obj).id === "string") expect(t.del).toHaveBeenCalledWith(`/api/attachments/${A1}`);
  });

  it("直傳失敗 → 清掉 pending 列(盡力而為,清不掉也不影響),狀態列顯示通用訊息,繼續處理下一個檔案", async () => {
    let calls = 0;
    const t = setup({
      post: router({ ticket: (n) => ticket({ id: n === 0 ? A1 : A2 }), confirm: (id) => photo({ id, fileName: "b.png" }) }),
      putFile: async () => { if (++calls === 1) throw new Error("SECRET-INTERNAL"); },
      del: () => { throw new ApiError(502, "x", "清不掉"); },
    });
    await t.done;
    choose(t, [makeFile("a.png"), makeFile("b.png")]);
    await finished(t, 2);

    expect(statusLines(t)).toEqual(["a.png:失敗(上傳失敗,請稍後再試)", "b.png:完成"]);
    expect(t.del).toHaveBeenCalledWith(`/api/attachments/${A1}`);
    expect(root.textContent).not.toContain("SECRET-INTERNAL");
  });

  it("確認被拒絕(422 upload_rejected)→ 狀態列顯示後端原因;伺服器已經清掉,前端不再刪;不加到清單", async () => {
    const t = setup({ post: router({ confirm: () => { throw new ApiError(422, "upload_rejected", "檔案內容與副檔名不符"); } }) });
    await t.done;
    choose(t, [makeFile("fake.png")]);
    await finished(t, 1);
    expect(statusLines(t)[0]).toBe("fake.png:失敗(檔案內容與副檔名不符)");
    expect(t.del).not.toHaveBeenCalled();
    expect(t.qa("li.attachment-item")).toEqual([]);
  });

  it.each([
    ["upload_incomplete(物件沒到)", new ApiError(409, "upload_incomplete", "檔案還沒有上傳完成,請稍後再確認"), "檔案還沒有上傳完成,請稍後再確認"],
    ["storage_unavailable", new ApiError(502, "storage_unavailable", "檔案儲存服務暫時無法使用"), "檔案儲存服務暫時無法使用"],
    ["非 ApiError", new Error("SECRET-INTERNAL"), "上傳失敗,請稍後再試"],
  ])("確認失敗(%s)→ 清掉 pending 列、狀態列顯示原因", async (_label, error, shown) => {
    const t = setup({ post: router({ confirm: () => { throw error; } }) });
    await t.done;
    choose(t, [makeFile("a.png")]);
    await finished(t, 1);
    expect(statusLines(t)[0]).toBe(`a.png:失敗(${shown})`);
    expect(t.del).toHaveBeenCalledWith(`/api/attachments/${A1}`);
    expect(root.textContent).not.toContain("SECRET-INTERNAL");
  });

  it("確認回應的形狀不對 → 當成失敗並清掉 pending 列", async () => {
    const t = setup({ post: router({ confirm: () => ({ nope: 1 }) }) });
    await t.done;
    choose(t, [makeFile("a.png")]);
    await finished(t, 1);
    expect(statusLines(t)[0]).toBe("a.png:失敗(上傳失敗,請稍後再試)");
    expect(t.del).toHaveBeenCalledWith(`/api/attachments/${A1}`);
    expect(t.qa("li.attachment-item")).toEqual([]);
  });

  it("上傳進行中:檔案輸入框與所有按鈕停用;結束後恢復,選取的檔案被清掉(同一個檔案可以再選一次)", async () => {
    let release!: () => void;
    const t = setup({ post: router(), putFile: () => new Promise<void>((r) => (release = r)) });
    await t.done;
    choose(t, [makeFile("a.png")]);
    await vi.waitFor(() => expect(t.putFile).toHaveBeenCalled());

    expect(t.q<HTMLInputElement>("#attachment-files").disabled).toBe(true);
    expect(t.qa<HTMLButtonElement>("button").every((b) => b.disabled)).toBe(true);
    expect(statusLines(t)).toEqual(["a.png:上傳中…"]);
    release();
    await vi.waitFor(() => expect(statusLines(t)).toEqual(["a.png:完成"]));
    expect(t.q<HTMLInputElement>("#attachment-files").disabled).toBe(false);
    expect(t.q<HTMLInputElement>("#attachment-files").value).toBe("");
  });

  it("進行中又選了檔案(繞過 disabled)→ 忽略,不會平行上傳", async () => {
    let release!: () => void;
    const t = setup({ post: router(), putFile: () => new Promise<void>((r) => (release = r)) });
    await t.done;
    choose(t, [makeFile("a.png")]);
    await vi.waitFor(() => expect(t.putFile).toHaveBeenCalled());
    choose(t, [makeFile("b.png")]);
    await settle();
    expect(t.post.mock.calls.filter((c) => c[0] === "/api/attachments/upload-url")).toHaveLength(1);
    release();
    await vi.waitFor(() => expect(statusLines(t)).toEqual(["a.png:完成"]));
  });

  it("上傳中畫面被重新渲染(過期):舊畫面不再往下處理後面的檔案、不寫進新畫面", async () => {
    let release!: () => void;
    const t = setup({ post: router(), putFile: () => new Promise<void>((r) => (release = r)) });
    await t.done;
    choose(t, [makeFile("a.png"), makeFile("b.png")]);
    await vi.waitFor(() => expect(t.putFile).toHaveBeenCalled());
    await renderAttachmentsPanel(root, { api: { get: async () => ({ folders: [], attachments: [] }) } as unknown as Api, confirm: () => true, putFile: async () => undefined }, ART);

    release();
    await settle();
    await settle();

    // 只有第一個檔案的簽發:直傳完成後舊畫面不再 confirm、也沒有開始處理第二個檔案
    expect(t.post.mock.calls.map((c) => c[0])).toEqual(["/api/attachments/upload-url"]);
    expect(root.querySelectorAll("li.attachment-item")).toHaveLength(0);
    expect(root.querySelector("#upload-status")!.textContent).toBe("");
  });

  it("簽發請求進行中畫面就被取代:舊畫面拿到簽名資料後不再直傳、不再確認(不會偷偷在背景把檔案傳出去)", async () => {
    let release!: (v: unknown) => void;
    const t = setup({ post: () => new Promise((r) => (release = r)) });
    await t.done;
    choose(t, [makeFile("a.png")]);
    await vi.waitFor(() => expect(t.post).toHaveBeenCalledTimes(1));
    await renderAttachmentsPanel(root, { api: { get: async () => ({ folders: [], attachments: [] }) } as unknown as Api, confirm: () => true, putFile: async () => undefined }, ART);

    release(ticket());
    await settle();
    await settle();

    expect(t.putFile).not.toHaveBeenCalled();
    expect(t.post).toHaveBeenCalledTimes(1); // 沒有 confirm
  });

  it("確認請求進行中畫面被取代:舊畫面不再繼續處理同一批裡後面的檔案(不會在背景繼續上傳)", async () => {
    let releaseConfirm!: (v: unknown) => void;
    const t = setup({
      post: (path) => (path === "/api/attachments/upload-url" ? ticket() : new Promise((r) => (releaseConfirm = r))),
    });
    await t.done;
    choose(t, [makeFile("a.png"), makeFile("b.png")]);
    await vi.waitFor(() => expect(t.post.mock.calls.map((c) => c[0])).toContain(`/api/attachments/${A1}/confirm`));
    await renderAttachmentsPanel(root, { api: { get: async () => ({ folders: [], attachments: [] }) } as unknown as Api, confirm: () => true, putFile: async () => undefined }, ART);

    releaseConfirm(photo({ id: A1, fileName: "a.png" }));
    await settle();
    await settle();

    expect(t.post.mock.calls.filter((c) => c[0] === "/api/attachments/upload-url")).toHaveLength(1); // b.png 沒有被處理
    expect(t.putFile).toHaveBeenCalledTimes(1);
    expect(root.querySelectorAll("li.attachment-item")).toHaveLength(0);
  });

  it("檔名在狀態列一律是文字,不被當成 HTML", async () => {
    const evil = "<img src=x onerror=alert(1)>.exe";
    const t = setup({ post: router() });
    await t.done;
    choose(t, [makeFile(evil)]);
    await finished(t, 1);
    expect(root.querySelector("img")).toBeNull();
    expect(statusLines(t)[0]).toContain(evil);
  });
});

describe("createPutFile(直傳 Storage 的傳輸格式,依 storage-js 2.119.0 的原始碼)", () => {
  const upload = { uploadUrl: GOOD_URL, apikey: KEY };
  const calls = () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: RequestInfo | URL, init: RequestInit = {}) => {
      seen.push({ url: String(url), init });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    return { seen, fetchImpl };
  };

  it("PUT 到簽名 URL;標頭 apikey 與 x-upsert: false;主體是 FormData(cacheControl + 空名稱的檔案欄位);不帶 cookie", async () => {
    const { seen, fetchImpl } = calls();
    const file = new File(["hello"], "pic.png", { type: "image/png" });

    await createPutFile(fetchImpl)(upload, file);

    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(GOOD_URL);
    expect(seen[0]!.init.method).toBe("PUT");
    const headers = new Headers(seen[0]!.init.headers);
    expect(headers.get("apikey")).toBe(KEY);
    expect(headers.get("x-upsert")).toBe("false");
    expect(headers.get("content-type")).toBeNull(); // 讓瀏覽器自己帶 multipart 的 boundary
    expect(seen[0]!.init.credentials).toBe("omit");
    const form = seen[0]!.init.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect(form.get("cacheControl")).toBe("3600");
    expect((form.get("") as File).name).toBe("pic.png");
  });

  it("回應不是 2xx、或 fetch 丟錯 → 丟錯(呼叫端會清理)", async () => {
    await expect(createPutFile((async () => new Response("", { status: 403 })) as typeof fetch)(upload, new File(["x"], "a.png"))).rejects.toThrow();
    await expect(createPutFile((async () => { throw new TypeError("network"); }) as typeof fetch)(upload, new File(["x"], "a.png"))).rejects.toThrow();
  });

  it.each([["不是 Storage 簽名網址", { ...upload, uploadUrl: "https://evil.example/x?token=T" }], ["apikey 含不安全字元", { ...upload, apikey: "bad key" }], ["apikey 是空的", { ...upload, apikey: "" }]])("簽名資料不可信(%s)→ 丟錯,而且完全不送出請求", async (_label, bad) => {
    const { seen, fetchImpl } = calls();
    await expect(createPutFile(fetchImpl)(bad, new File(["x"], "a.png"))).rejects.toThrow();
    expect(seen).toEqual([]);
  });
});

// ================= 資料夾管理 =================
const folder = (id: string, name: string) => ({ id, name });
const folderResp = (id: string, name: string) => ({ id, articleId: ART, name, createdAt: "2026-11-17T00:00:00+00:00" });
const fli = (id: string) => `li.folder-item[data-id="${id}"]`;
const sel = (id: string) => `${item(id)} select.attachment-folder-select`;

describe("資料夾:載入與呈現", () => {
  it("資料夾區列出每個資料夾(名稱是文字)與其中的附件數;沒有資料夾顯示提示", async () => {
    const t = setup({ list: { folders: [folder(F1, "講義"), folder(F2, "<b>參考</b>")], attachments: [photo({ folderId: F1 }), link({ folderId: F1 }), pdf()] } });
    await t.done;
    expect(t.qa("li.folder-item").map((li) => li.dataset.id)).toEqual([F1, F2]);
    expect(t.q(`${fli(F1)} .folder-name`).textContent).toBe("講義");
    expect(t.q(`${fli(F1)} .folder-count`).textContent).toBe("(2)");
    expect(t.q(`${fli(F2)} .folder-count`).textContent).toBe("(0)");
    expect(t.q(`${fli(F2)} .folder-name`).textContent).toBe("<b>參考</b>");
    expect(root.querySelector("b")).toBeNull();

    const none = setup({ list: { folders: [], attachments: [] } });
    await none.done;
    expect(none.q("#folder-list .folder-empty").textContent).toBe("還沒有資料夾");
  });

  it("每個附件有資料夾下拉選單:第一項「未分類」,其後是各資料夾;選取項目與所屬資料夾一致", async () => {
    const t = setup({ list: { folders: [folder(F1, "講義"), folder(F2, "參考")], attachments: [photo({ folderId: F2 }), link()] } });
    await t.done;
    const photoSelect = t.q<HTMLSelectElement>(sel(A1));
    expect([...photoSelect.options].map((o) => [o.value, o.textContent])).toEqual([["", "未分類"], [F1, "講義"], [F2, "參考"]]);
    expect(photoSelect.value).toBe(F2);
    expect(t.q<HTMLSelectElement>(sel(A2)).value).toBe("");
    expect(photoSelect.getAttribute("aria-label")).toBe("資料夾");
  });

  it.each([
    ["缺 folders", { attachments: [] }],
    ["folders 不是陣列", { folders: {}, attachments: [] }],
    ["資料夾缺名稱", { folders: [{ id: F1 }], attachments: [] }],
    ["資料夾 id 不是字串", { folders: [{ id: 5, name: "x" }], attachments: [] }],
    ["附件 folderId 型別不對", { folders: [], attachments: [photo({ folderId: 5 })] }],
    ["附件缺 folderId", { folders: [], attachments: [{ ...photo(), folderId: undefined }] }],
  ])("回應形狀不對(%s)→ 整份丟掉,顯示通用錯誤", async (_label, bad) => {
    const t = setup({ list: bad });
    await t.done;
    expect(t.q("#attachments-message").textContent).toBe("載入失敗,請稍後再試");
    expect(t.q("li.folder-item")).toBeNull();
  });
});

describe("資料夾:建立", () => {
  const create = (t: ReturnType<typeof setup>, name: string) => {
    t.q<HTMLInputElement>("#new-folder-name").value = name;
    t.q<HTMLFormElement>("#add-folder-form").dispatchEvent(new Event("submit", { cancelable: true }));
  };

  it("POST /api/articles/<id>/folders 只送 name(修過空白);成功後出現在資料夾區與所有下拉選單、輸入框清空", async () => {
    const t = setup({ list: { folders: [], attachments: [photo()] }, post: () => folderResp(F1, "講義") });
    await t.done;
    create(t, "  講義 ");
    await settle();

    expect(t.post).toHaveBeenCalledWith(`/api/articles/${ART}/folders`, { name: "講義" });
    expect(t.q(`${fli(F1)} .folder-name`).textContent).toBe("講義");
    expect([...t.q<HTMLSelectElement>(sel(A1)).options].map((o) => o.value)).toEqual(["", F1]);
    expect(t.q<HTMLInputElement>("#new-folder-name").value).toBe("");
    expect(t.q("#attachments-message").textContent).toBe("已建立資料夾「講義」");
  });

  it("不合法的名稱(空白、控制字元、超過 100 字)→ 顯示錯誤、不送請求", async () => {
    const t = setup({ list: { folders: [], attachments: [] } });
    await t.done;
    // 換行不在這裡測:<input type=text> 的值本來就會剝掉換行;用輸入框能保留的控制字元
    for (const bad of ["", "   ", "a\u0001b", "a\u0085b", "a".repeat(101)]) {
      create(t, bad);
      await settle();
      expect(t.q("#attachments-message").getAttribute("role")).toBe("alert");
    }
    expect(t.post).not.toHaveBeenCalled();
  });

  it("同名(不分大小寫)→ 顯示「已經有同名的資料夾」、不送請求;滿 20 個 → 顯示上限、不送請求", async () => {
    const t = setup({ list: { folders: [folder(F1, "Notes")], attachments: [] } });
    await t.done;
    create(t, " notes ");
    await settle();
    expect(t.q("#attachments-message").textContent).toBe("已經有同名的資料夾");
    expect(t.post).not.toHaveBeenCalled();

    const full = setup({ list: { folders: Array.from({ length: 20 }, (_, i) => folder(`f0000000-0000-4000-8000-${String(i).padStart(12, "0")}`, `f${i}`)), attachments: [] } });
    await full.done;
    create(full, "新的");
    await settle();
    expect(full.q("#attachments-message").textContent).toBe("每篇文章最多 20 個資料夾");
    expect(full.post).not.toHaveBeenCalled();
  });

  it("伺服器拒絕:顯示後端訊息(非 ApiError 顯示通用訊息);回應形狀不對也是通用訊息;畫面不變", async () => {
    const t = setup({ list: { folders: [], attachments: [] }, post: () => { throw new ApiError(409, "folder_exists", "已經有同名的資料夾"); } });
    await t.done;
    create(t, "講義");
    await settle();
    expect(t.q("#attachments-message").textContent).toBe("已經有同名的資料夾");
    expect(t.q("li.folder-item")).toBeNull();

    const generic = setup({ list: { folders: [], attachments: [] }, post: () => { throw new Error("SECRET-INTERNAL"); } });
    await generic.done;
    create(generic, "講義");
    await settle();
    expect(generic.q("#attachments-message").textContent).toBe("操作失敗,請稍後再試");
    expect(root.textContent).not.toContain("SECRET");

    const bad = setup({ list: { folders: [], attachments: [] }, post: () => ({ id: F1 }) });
    await bad.done;
    create(bad, "講義");
    await settle();
    expect(bad.q("#attachments-message").textContent).toBe("操作失敗,請稍後再試");
    expect(bad.q("li.folder-item")).toBeNull();
  });
});

describe("資料夾:改名", () => {
  const startRename = (t: ReturnType<typeof setup>, id: string) => t.q<HTMLButtonElement>(`${fli(id)} button.folder-rename`).click();
  const submitRename = (t: ReturnType<typeof setup>, id: string, name: string) => {
    t.q<HTMLInputElement>(`${fli(id)} input.folder-rename-input`).value = name;
    t.q<HTMLFormElement>(`${fli(id)} form.folder-rename-form`).dispatchEvent(new Event("submit", { cancelable: true }));
  };
  const two = () => ({ folders: [folder(F1, "講義"), folder(F2, "參考")], attachments: [photo({ folderId: F1 })] });

  it("按「改名」變成輸入框(帶目前名稱)與儲存 / 取消;送出 → PATCH /api/folders/<id> 只送 name;名稱與下拉選單都更新", async () => {
    const t = setup({ list: two(), patch: () => folderResp(F1, "第一章") });
    await t.done;
    startRename(t, F1);
    expect(t.q<HTMLInputElement>(`${fli(F1)} input.folder-rename-input`).value).toBe("講義");
    submitRename(t, F1, " 第一章 ");
    await settle();

    expect(t.patch).toHaveBeenCalledWith(`/api/folders/${F1}`, { name: "第一章" });
    expect(t.q(`${fli(F1)} .folder-name`).textContent).toBe("第一章");
    expect(t.q(`${fli(F1)} input`)).toBeNull();
    expect([...t.q<HTMLSelectElement>(sel(A1)).options].map((o) => o.textContent)).toEqual(["未分類", "第一章", "參考"]);
    expect(t.q<HTMLSelectElement>(sel(A1)).value).toBe(F1);
    expect(t.q("#attachments-message").textContent).toBe("已改名為「第一章」");
  });

  it("取消 → 回到原本的名稱、不送請求;名稱沒變 → 不送請求、直接結束編輯", async () => {
    const t = setup({ list: two() });
    await t.done;
    startRename(t, F1);
    t.q<HTMLButtonElement>(`${fli(F1)} button.folder-rename-cancel`).click();
    expect(t.q(`${fli(F1)} .folder-name`).textContent).toBe("講義");
    startRename(t, F1);
    submitRename(t, F1, "  講義 ");
    await settle();
    expect(t.q(`${fli(F1)} input`)).toBeNull();
    expect(t.patch).not.toHaveBeenCalled();
  });

  it("不合法或與別的資料夾同名(不分大小寫)→ 顯示錯誤、不送請求、仍在編輯狀態;只改大小寫是允許的", async () => {
    const t = setup({ list: two(), patch: () => folderResp(F1, "講義".toUpperCase()) });
    await t.done;
    startRename(t, F1);
    submitRename(t, F1, "   ");
    await settle();
    expect(t.q("#attachments-message").getAttribute("role")).toBe("alert");
    submitRename(t, F1, "參考");
    await settle();
    expect(t.q("#attachments-message").textContent).toBe("已經有同名的資料夾");
    expect(t.patch).not.toHaveBeenCalled();
    expect(t.q(`${fli(F1)} input.folder-rename-input`)).not.toBeNull();

    const caseOnly = setup({ list: { folders: [folder(F1, "notes")], attachments: [] }, patch: () => folderResp(F1, "Notes") });
    await caseOnly.done;
    startRename(caseOnly, F1);
    submitRename(caseOnly, F1, "Notes");
    await settle();
    expect(caseOnly.patch).toHaveBeenCalledTimes(1);
  });

  it("伺服器拒絕(同名 409 等)→ 顯示後端訊息,維持編輯狀態、名稱不變", async () => {
    const t = setup({ list: two(), patch: () => { throw new ApiError(409, "folder_exists", "已經有同名的資料夾"); } });
    await t.done;
    startRename(t, F1);
    submitRename(t, F1, "新名");
    await settle();
    expect(t.q("#attachments-message").textContent).toBe("已經有同名的資料夾");
    expect(t.q(`${fli(F1)} input.folder-rename-input`)).not.toBeNull();
  });
});

describe("資料夾:刪除", () => {
  const del = (t: ReturnType<typeof setup>, id: string) => t.q<HTMLButtonElement>(`${fli(id)} button.folder-delete`).click();
  const list = () => ({ folders: [folder(F1, "講義"), folder(F2, "參考")], attachments: [photo({ folderId: F1 }), link({ folderId: F1 }), pdf({ folderId: F2 })] });

  it("確認框寫明資料夾名稱與附件張數、附件不會被刪除;確定後 DELETE /api/folders/<id>,附件回到「未分類」,資料夾消失", async () => {
    const t = setup({ list: list() });
    await t.done;
    del(t, F1);
    expect(t.confirm).toHaveBeenCalledWith("刪除資料夾「講義」?裡面的 2 個附件不會被刪除,會移到「未分類」。");
    await settle();

    expect(t.del).toHaveBeenCalledWith(`/api/folders/${F1}`);
    expect(t.q(fli(F1))).toBeNull();
    expect(t.q<HTMLSelectElement>(sel(A1)).value).toBe("");
    expect(t.q<HTMLSelectElement>(sel(A2)).value).toBe("");
    expect(t.q<HTMLSelectElement>(sel(A3)).value).toBe(F2); // 別的資料夾不受影響
    expect([...t.q<HTMLSelectElement>(sel(A1)).options].map((o) => o.value)).toEqual(["", F2]);
    expect(t.qa("li.attachment-item")).toHaveLength(3); // 附件一個都沒少
    expect(t.q("#attachments-message").textContent).toBe("已刪除資料夾「講義」");
  });

  it("空的資料夾:確認框不提附件", async () => {
    const t = setup({ list: { folders: [folder(F1, "空的")], attachments: [] } });
    await t.done;
    del(t, F1);
    expect(t.confirm).toHaveBeenCalledWith("刪除資料夾「空的」?");
  });

  it("取消確認 → 什麼都不做;伺服器失敗 → 顯示訊息、資料夾與附件分組都不變", async () => {
    const t = setup({ list: list(), confirm: () => false });
    await t.done;
    del(t, F1);
    expect(t.del).not.toHaveBeenCalled();

    const fail = setup({ list: list(), del: () => { throw new ApiError(404, "folder_not_found", "找不到這個資料夾"); } });
    await fail.done;
    del(fail, F1);
    await settle();
    expect(fail.q("#attachments-message").textContent).toBe("找不到這個資料夾");
    expect(fail.q(fli(F1))).not.toBeNull();
    expect(fail.q<HTMLSelectElement>(sel(A1)).value).toBe(F1);
  });
});

describe("資料夾:指派附件", () => {
  const choose = (t: ReturnType<typeof setup>, id: string, value: string) => {
    const select = t.q<HTMLSelectElement>(sel(id));
    select.value = value;
    select.dispatchEvent(new Event("change"));
  };
  const list = () => ({ folders: [folder(F1, "講義"), folder(F2, "參考")], attachments: [photo(), link({ folderId: F2 })] });

  it("選資料夾 → PATCH /api/attachments/<id> 只送 folderId;資料夾的附件數更新;顯示「已移到」", async () => {
    const t = setup({ list: list(), patch: () => ({ id: A1, folderId: F1 }) });
    await t.done;
    choose(t, A1, F1);
    await settle();
    expect(t.patch).toHaveBeenCalledWith(`/api/attachments/${A1}`, { folderId: F1 });
    expect(t.q<HTMLSelectElement>(sel(A1)).value).toBe(F1);
    expect(t.q(`${fli(F1)} .folder-count`).textContent).toBe("(1)");
    expect(t.q("#attachments-message").textContent).toBe("已移到資料夾「講義」");
  });

  it("選「未分類」→ 送 folderId: null;顯示「已移出資料夾」;數量減少", async () => {
    const t = setup({ list: list(), patch: () => ({ id: A2, folderId: null }) });
    await t.done;
    choose(t, A2, "");
    await settle();
    expect(t.patch).toHaveBeenCalledWith(`/api/attachments/${A2}`, { folderId: null });
    expect(t.q(`${fli(F2)} .folder-count`).textContent).toBe("(0)");
    expect(t.q("#attachments-message").textContent).toBe("已移出資料夾");
  });

  it("失敗 → 下拉選單退回原本的選擇、顯示訊息;回應形狀不對也退回(不相信上游)", async () => {
    const t = setup({ list: list(), patch: () => { throw new ApiError(400, "folder_mismatch", "資料夾與附件不在同一篇文章"); } });
    await t.done;
    choose(t, A1, F1);
    await settle();
    expect(t.q<HTMLSelectElement>(sel(A1)).value).toBe("");
    expect(t.q("#attachments-message").textContent).toBe("資料夾與附件不在同一篇文章");

    const bad = setup({ list: list(), patch: () => ({ id: A1, folderId: 5 }) });
    await bad.done;
    choose(bad, A1, F1);
    await settle();
    expect(bad.q<HTMLSelectElement>(sel(A1)).value).toBe("");
    expect(bad.q("#attachments-message").textContent).toBe("操作失敗,請稍後再試");
  });

  it("進行中全部控制項停用(防重送),完成後恢復", async () => {
    let release!: (v: unknown) => void;
    const t = setup({ list: list(), patch: () => new Promise((r) => (release = r)) });
    await t.done;
    choose(t, A1, F1);
    expect(t.q<HTMLSelectElement>(sel(A2)).disabled).toBe(true);
    expect(t.q<HTMLButtonElement>(`${fli(F1)} button.folder-delete`).disabled).toBe(true);
    release({ id: A1, folderId: F1 });
    await settle();
    expect(t.q<HTMLSelectElement>(sel(A2)).disabled).toBe(false);
  });
});
