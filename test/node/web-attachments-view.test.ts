// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Api } from "../../src/web/api.ts";
import { createFetchText, renderAttachmentsView } from "../../src/web/attachments-view.ts";

const ART = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const A1 = "a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1";
const A2 = "a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2";
const A3 = "a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3";
const A4 = "a4a4a4a4-a4a4-4a4a-8a4a-a4a4a4a4a4a4";
const F1 = "f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f1f1";
const F2 = "f2f2f2f2-f2f2-4f2f-8f2f-f2f2f2f2f2f2";
type Obj = Record<string, unknown>;

const base = { fileSize: 1536, url: null, status: "ready", createdAt: "2026-11-17T00:00:00+00:00", folderId: null };
const photo = (over: Obj = {}) => ({ id: A1, type: "photo", fileName: "圖.png", ...base, ...over });
const zip = (over: Obj = {}) => ({ id: A2, type: "zip", fileName: "資料.zip", ...base, ...over });
const link = (over: Obj = {}) => ({ id: A3, type: "url", fileName: "官網", ...base, fileSize: null, url: "https://example.com/doc", ...over });
const doc = (over: Obj = {}) => ({ id: A4, type: "office_doc", fileName: "報告.docx", ...base, ...over });

let root: HTMLElement;
beforeEach(() => {
  document.body.replaceChildren();
  root = document.createElement("div");
  document.body.append(root);
});

interface Opts {
  list?: unknown | (() => unknown | Promise<unknown>);
  fetchText?: (path: string) => Promise<string>;
  highlight?: (text: string, fileName: string) => DocumentFragment | null;
  loadHighlight?: () => Promise<unknown>;
  renderPdfPreview?: (src: string) => Promise<HTMLElement>;
  loadPdf?: () => Promise<unknown>;
}
function setup(o: Opts = {}) {
  const get = vi.fn(async (_path: string) => {
    const r = typeof o.list === "function" ? await (o.list as () => unknown)() : (o.list ?? { folders: [], attachments: [] });
    if (r instanceof Error) throw r;
    return r;
  });
  const api = { get, post: vi.fn(), patch: vi.fn(), delete: vi.fn() } as unknown as Api;
  const fetchText = vi.fn(o.fetchText ?? (async () => "print(1)\n"));
  const highlightToFragment = vi.fn(o.highlight ?? (() => null));
  const loadHighlight = vi.fn((o.loadHighlight as never) ?? (async () => ({ highlightToFragment })));
  const renderMarkdownSafe = vi.fn((text: string) => {
    const frag = document.createDocumentFragment();
    const p = document.createElement("p");
    p.className = "rendered-md";
    p.textContent = text;
    frag.append(p);
    return frag;
  });
  const loadMarkdown = vi.fn(async () => ({ renderMarkdownSafe }));
  const renderPdfPreview = vi.fn(
    o.renderPdfPreview ??
      (async (src: string) => {
        const box = document.createElement("div");
        box.className = "pdf-viewer";
        box.textContent = `PDF:${src}`;
        return box;
      }),
  );
  const loadPdf = vi.fn((o.loadPdf as never) ?? (async () => ({ renderPdfPreview })));
  const render = () => renderAttachmentsView(root, { api, fetchText, loadHighlight, loadMarkdown, loadPdf }, ART);
  const q = <T extends HTMLElement>(sel: string) => root.querySelector(sel) as T;
  const qa = <T extends HTMLElement>(sel: string) => [...root.querySelectorAll(sel)] as T[];
  return { get, render, q, qa, fetchText, highlightToFragment, loadHighlight, renderMarkdownSafe, loadMarkdown, renderPdfPreview, loadPdf };
}
const item = (id: string) => `li.attachment-item[data-id="${id}"]`;

describe("公開附件區:載入與呈現", () => {
  it("只呼叫一次 GET /api/articles/<id>/attachments;依回傳順序列出;檔名與中繼資料都是文字", async () => {
    const t = setup({ list: { folders: [], attachments: [zip(), doc()] } });
    await t.render();

    expect(t.get.mock.calls.map((c) => c[0])).toEqual([`/api/articles/${ART}/attachments`]);
    expect(t.qa("li.attachment-item").map((li) => li.dataset.id)).toEqual([A2, A4]);
    expect(t.q(`${item(A2)} .attachment-name`).textContent).toBe("資料.zip");
    expect(t.q(`${item(A2)} .attachment-meta`).textContent).toBe("壓縮檔 · 1.5 KB");
    expect(t.q("#attachments-view h2").textContent).toBe("附件");
  });

  it("沒有附件 → 什麼都不顯示(連「附件」標題都沒有)", async () => {
    const t = setup({ list: { folders: [], attachments: [] } });
    await t.render();
    expect(root.childElementCount).toBe(0);
  });

  it("只顯示 ready 的附件(pending 是上傳到一半的,訪客不該看到);全部都是 pending 就等於沒有附件", async () => {
    const t = setup({ list: { folders: [], attachments: [zip({ status: "pending" })] } });
    await t.render();
    expect(root.childElementCount).toBe(0);

    const u = setup({ list: { folders: [], attachments: [zip({ status: "pending" }), doc()] } });
    await u.render();
    expect(u.qa("li.attachment-item").map((li) => li.dataset.id)).toEqual([A4]);
  });

  it("完全是文字:檔名裡的 HTML 不會被解析成元素", async () => {
    const t = setup({ list: { folders: [], attachments: [zip({ fileName: "<img src=x onerror=alert(1)>.zip" })] } });
    await t.render();
    expect(t.q(`${item(A2)} .attachment-name`).textContent).toBe("<img src=x onerror=alert(1)>.zip");
    expect(root.querySelector("img")).toBeNull();
  });
});

describe("公開附件區:資料夾分組", () => {
  it("有資料夾:每個資料夾一個區塊(標題是資料夾名稱,文字),附件放進所屬資料夾,沒有資料夾的放在「未分類」", async () => {
    const t = setup({
      list: { folders: [{ id: F1, name: "講義" }, { id: F2, name: "參考" }], attachments: [zip({ folderId: F1 }), doc({ folderId: F2 }), link()] },
    });
    await t.render();

    const groups = t.qa("section.attachment-folder");
    expect(groups.map((g) => g.dataset.folderId ?? "none")).toEqual([F1, F2, "none"]);
    expect(groups.map((g) => g.querySelector("h3")!.textContent)).toEqual(["講義", "參考", "未分類"]);
    expect(t.qa(`section[data-folder-id="${F1}"] li.attachment-item`).map((li) => li.dataset.id)).toEqual([A2]);
    expect(t.qa(`section[data-folder-id="${F2}"] li.attachment-item`).map((li) => li.dataset.id)).toEqual([A4]);
    expect(t.qa("section.attachment-folder:not([data-folder-id]) li.attachment-item").map((li) => li.dataset.id)).toEqual([A3]);
  });

  it("資料夾順序照回傳順序(後端已排序);同一資料夾內照附件順序", async () => {
    const t = setup({ list: { folders: [{ id: F2, name: "B" }, { id: F1, name: "A" }], attachments: [zip({ folderId: F1 }), doc({ folderId: F1, id: A4 }), link({ folderId: F2 })] } });
    await t.render();
    expect(t.qa("section.attachment-folder").map((g) => g.dataset.folderId)).toEqual([F2, F1]);
    expect(t.qa(`section[data-folder-id="${F1}"] li.attachment-item`).map((li) => li.dataset.id)).toEqual([A2, A4]);
  });

  it("沒有任何資料夾:單一平面清單,沒有「未分類」標題", async () => {
    const t = setup({ list: { folders: [], attachments: [zip(), doc()] } });
    await t.render();
    expect(t.qa("section.attachment-folder")).toHaveLength(0);
    expect(t.qa("#attachments-view h3")).toHaveLength(0);
    expect(t.qa("li.attachment-item")).toHaveLength(2);
  });

  it("空資料夾(只有擁有者看得到)不顯示;資料夾名稱是文字", async () => {
    const t = setup({ list: { folders: [{ id: F1, name: "空的" }, { id: F2, name: "<b>粗</b>" }], attachments: [zip({ folderId: F2 })] } });
    await t.render();
    expect(t.qa("section.attachment-folder")).toHaveLength(1);
    expect(t.q("section.attachment-folder h3").textContent).toBe("<b>粗</b>");
    expect(root.querySelector("b")).toBeNull();
  });

  it("附件指到清單裡沒有的資料夾 → 放進「未分類」,不丟失", async () => {
    const t = setup({ list: { folders: [{ id: F1, name: "講義" }], attachments: [zip({ folderId: F2 })] } });
    await t.render();
    expect(t.qa("section.attachment-folder:not([data-folder-id]) li.attachment-item").map((li) => li.dataset.id)).toEqual([A2]);
  });
});

describe("公開附件區:錯誤與過期回應", () => {
  it("載入失敗 → 顯示後端訊息(非 ApiError 顯示通用訊息),不丟例外,頁面其餘部分不受影響", async () => {
    const a = setup({ list: new ApiError(502, "data_unavailable", "資料服務暫時無法使用") });
    await a.render();
    expect(a.q("#attachments-view [role=alert]").textContent).toBe("資料服務暫時無法使用");

    const b = setup({ list: new Error("boom: internal detail") });
    await b.render();
    expect(b.q("#attachments-view [role=alert]").textContent).toBe("附件載入失敗,請稍後再試");
    expect(root.textContent).not.toContain("boom");
  });

  it.each([
    ["不是物件", "oops"],
    ["沒有 attachments 陣列", { folders: [] }],
    ["沒有 folders 陣列", { attachments: [] }],
    ["附件缺欄位", { folders: [], attachments: [{ id: A1 }] }],
    ["附件類型未知", { folders: [], attachments: [zip({ type: "exe" })] }],
    ["folderId 型別不對", { folders: [], attachments: [zip({ folderId: 5 })] }],
    ["資料夾缺名稱", { folders: [{ id: F1 }], attachments: [] }],
  ])("回應形狀不對(%s)→ 整份丟掉,顯示通用錯誤", async (_label, bad) => {
    const t = setup({ list: bad });
    await t.render();
    expect(t.q("#attachments-view [role=alert]").textContent).toBe("附件載入失敗,請稍後再試");
    expect(root.querySelector("li.attachment-item")).toBeNull();
  });

  it("過期回應守衛:第二次渲染開始後,第一次晚到的回應不能蓋掉新畫面", async () => {
    let release!: (v: unknown) => void;
    const slow = new Promise((resolve) => (release = resolve));
    let n = 0;
    const t = setup({ list: () => (++n === 1 ? slow : { folders: [], attachments: [doc()] }) });
    const first = t.render();
    await t.render();
    release({ folders: [], attachments: [zip()] });
    await first;
    expect(t.qa("li.attachment-item").map((li) => li.dataset.id)).toEqual([A4]);
  });
});

describe("公開附件區:下載與外部連結(AttachmentUrlRender)", () => {
  it("檔案附件有同源的下載連結(download 屬性);沒有任何外部主機", async () => {
    const t = setup({ list: { folders: [], attachments: [zip(), doc()] } });
    await t.render();
    for (const id of [A2, A4]) {
      const a = t.q<HTMLAnchorElement>(`${item(id)} a.attachment-download`);
      expect(a.getAttribute("href")).toBe(`/api/attachments/${id}/content`);
      expect(a.hasAttribute("download")).toBe(true);
    }
    expect([...root.querySelectorAll("[href],[src]")].every((n) => (n.getAttribute("href") ?? n.getAttribute("src"))!.startsWith("/"))).toBe(true);
  });

  it("https 連結:變成新分頁開啟的連結(noopener noreferrer),連結文字是名稱;沒有下載連結", async () => {
    const t = setup({ list: { folders: [], attachments: [link()] } });
    await t.render();
    const a = t.q<HTMLAnchorElement>(`${item(A3)} a`);
    expect(a.getAttribute("href")).toBe("https://example.com/doc");
    expect(a.getAttribute("target")).toBe("_blank");
    expect(a.getAttribute("rel")).toBe("noopener noreferrer");
    expect(a.textContent).toBe("官網");
    expect(t.q(`${item(A3)} a.attachment-download`)).toBeNull();
    expect(t.qa(`${item(A3)} a`)).toHaveLength(1);
  });

  it("http 連結也是連結(一般網頁連結允許)", async () => {
    const t = setup({ list: { folders: [], attachments: [link({ url: "http://example.com/" })] } });
    await t.render();
    expect(t.q(`${item(A3)} a`)).not.toBeNull();
  });

  it.each([
    ["javascript:alert(1)"],
    ["JaVaScRiPt:alert(1)"],
    ["data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg=="],
    ["vbscript:msgbox(1)"],
    [" https://leading-space.example.com"],
    ["//example.com/protocol-relative"],
    ["file:///etc/passwd"],
  ])("資料庫裡的值不是乾淨的 http(s) 網址(%s)→ 只顯示成文字,絕不是連結(連 href 屬性都沒有)", async (badUrl) => {
    const t = setup({ list: { folders: [], attachments: [link({ url: badUrl, fileName: "可疑連結" })] } });
    await t.render();
    const li = t.q(item(A3));
    expect(li.querySelector("a")).toBeNull();
    expect(li.querySelector("[href]")).toBeNull();
    expect(li.textContent).toContain("可疑連結");
  });

  it("沒有名稱時:不安全的網址本身顯示成文字(仍然不是連結);安全的網址則用網址當連結文字", async () => {
    const bad = setup({ list: { folders: [], attachments: [link({ url: "javascript:alert(1)", fileName: "" })] } });
    await bad.render();
    expect(bad.q(item(A3)).querySelector("a")).toBeNull();
    expect(bad.q(item(A3)).textContent).toContain("javascript:alert(1)");

    const good = setup({ list: { folders: [], attachments: [link({ fileName: "" })] } });
    await good.render();
    expect(good.q<HTMLAnchorElement>(`${item(A3)} a`).textContent).toBe("https://example.com/doc");
  });

  it("連結附件沒有 url(資料異常)→ 只顯示名稱,不丟例外", async () => {
    const t = setup({ list: { folders: [], attachments: [link({ url: null })] } });
    await t.render();
    expect(t.q(item(A3)).querySelector("a")).toBeNull();
    expect(t.q(`${item(A3)} .attachment-name`).textContent).toBe("官網");
  });
});

describe("公開附件區:圖片縮圖與載入狀態", () => {
  const thumbOf = (t: ReturnType<typeof setup>, id = A1) => t.q(`${item(id)} .attachment-thumb`);

  it("圖片附件顯示縮圖:<img> 指向同源串流端點(?inline=1),延遲載入,alt 是檔名;初始狀態是載入中", async () => {
    const t = setup({ list: { folders: [], attachments: [photo()] } });
    await t.render();

    const img = thumbOf(t).querySelector("img")!;
    expect(img.getAttribute("src")).toBe(`/api/attachments/${A1}/content?inline=1`);
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(img.getAttribute("decoding")).toBe("async");
    expect(img.getAttribute("alt")).toBe("圖.png");
    expect(thumbOf(t).getAttribute("data-state")).toBe("loading");
    expect(thumbOf(t).textContent).toContain("載入中");
  });

  it("縮圖外面是連到原圖(同一個同源端點)的連結,新分頁開啟、noopener noreferrer;下載連結仍在", async () => {
    const t = setup({ list: { folders: [], attachments: [photo()] } });
    await t.render();
    const open = t.q<HTMLAnchorElement>(`${item(A1)} a.attachment-thumb-link`);
    expect(open.getAttribute("href")).toBe(`/api/attachments/${A1}/content?inline=1`);
    expect(open.getAttribute("target")).toBe("_blank");
    expect(open.getAttribute("rel")).toBe("noopener noreferrer");
    expect(open.contains(thumbOf(t).querySelector("img"))).toBe(true);
    expect(t.q(`${item(A1)} a.attachment-download`).getAttribute("href")).toBe(`/api/attachments/${A1}/content`);
  });

  it("載入完成 → 狀態變 loaded,「載入中」文字消失", async () => {
    const t = setup({ list: { folders: [], attachments: [photo()] } });
    await t.render();
    thumbOf(t).querySelector("img")!.dispatchEvent(new Event("load"));
    expect(thumbOf(t).getAttribute("data-state")).toBe("loaded");
    expect(thumbOf(t).textContent).not.toContain("載入中");
  });

  it("載入失敗 → 狀態變 error,顯示「圖片載入失敗」並收起破圖;下載連結仍可用", async () => {
    const t = setup({ list: { folders: [], attachments: [photo()] } });
    await t.render();
    const img = thumbOf(t).querySelector("img")!;
    img.dispatchEvent(new Event("error"));
    expect(thumbOf(t).getAttribute("data-state")).toBe("error");
    expect(thumbOf(t).textContent).toContain("圖片載入失敗");
    expect(img.hidden).toBe(true);
    expect(t.q(`${item(A1)} a.attachment-download`)).not.toBeNull();
  });

  it("非圖片(zip、Office、連結)沒有縮圖,也沒有任何 <img>", async () => {
    const t = setup({ list: { folders: [], attachments: [zip(), doc(), link()] } });
    await t.render();
    expect(root.querySelector("img")).toBeNull();
    expect(root.querySelector(".attachment-thumb")).toBeNull();
  });

  it("頁面上所有 <img> 都只指向同源路徑(沒有任何外部主機)", async () => {
    const t = setup({ list: { folders: [], attachments: [photo(), photo({ id: A2, fileName: "b.png" })] } });
    await t.render();
    const srcs = [...root.querySelectorAll("img")].map((i) => i.getAttribute("src")!);
    expect(srcs).toHaveLength(2);
    expect(srcs.every((s) => /^\/api\/attachments\/[0-9a-f-]{36}\/content\?inline=1$/.test(s))).toBe(true);
  });
});

describe("公開附件區:文字預覽(程式碼與 Markdown)", () => {
  const MIB = 1024 * 1024;
  const code = (over: Obj = {}) => ({ id: A1, type: "code", fileName: "解題.py", ...base, fileSize: 12, ...over });
  const md = (over: Obj = {}) => ({ id: A2, type: "md_file", fileName: "筆記.md", ...base, fileSize: 30, ...over });
  const toggle = (t: ReturnType<typeof setup>, id = A1) => t.q<HTMLButtonElement>(`${item(id)} button.attachment-preview-toggle`);
  const panel = (t: ReturnType<typeof setup>, id = A1) => t.q(`${item(id)} .attachment-preview`);
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it("程式碼與 Markdown 附件有「預覽」按鈕(未展開);一開始不取內容、也不載入 highlight / markdown 模組", async () => {
    const t = setup({ list: { folders: [], attachments: [code(), md()] } });
    await t.render();
    for (const id of [A1, A2]) {
      expect(toggle(t, id).textContent).toBe("預覽");
      expect(toggle(t, id).getAttribute("aria-expanded")).toBe("false");
      expect(t.q(`${item(id)} .attachment-preview`)).toBeNull();
    }
    expect(t.fetchText).not.toHaveBeenCalled();
    expect(t.loadHighlight).not.toHaveBeenCalled();
    expect(t.loadMarkdown).not.toHaveBeenCalled();
  });

  it("其他類型(圖片、zip、Office、連結)沒有文字預覽按鈕", async () => {
    const t = setup({ list: { folders: [], attachments: [photo(), zip(), doc(), link()] } });
    await t.render();
    expect(root.querySelector("button.attachment-preview-toggle")).toBeNull();
  });

  it("點「預覽」(程式碼):先顯示載入中,取 /api/attachments/<id>/text,內容放進 <pre><code>(純文字);按鈕變「收合」", async () => {
    const t = setup({ list: { folders: [], attachments: [code()] }, fetchText: async () => "x = 1\nprint(x)\n" });
    await t.render();
    toggle(t).click();
    expect(panel(t).textContent).toContain("載入中");
    await settle();

    expect(t.fetchText).toHaveBeenCalledWith(`/api/attachments/${A1}/text`);
    expect(t.q(`${item(A1)} pre.code-preview code`).textContent).toBe("x = 1\nprint(x)\n");
    expect(toggle(t).textContent).toBe("收合");
    expect(toggle(t).getAttribute("aria-expanded")).toBe("true");
    expect(panel(t).textContent).not.toContain("載入中");
  });

  it("有 highlight 結果就用它(語言由檔名決定);沒有語言(null)就是純文字", async () => {
    const frag = document.createDocumentFragment();
    const span = document.createElement("span");
    span.className = "hljs-keyword";
    span.textContent = "print";
    frag.append(span);
    const hl = setup({ list: { folders: [], attachments: [code()] }, highlight: () => frag });
    await hl.render();
    toggle(hl).click();
    await settle();
    expect(hl.highlightToFragment).toHaveBeenCalledWith("print(1)\n", "解題.py");
    expect(hl.q(`${item(A1)} code .hljs-keyword`).textContent).toBe("print");

    const plain = setup({ list: { folders: [], attachments: [code()] }, highlight: () => null });
    await plain.render();
    toggle(plain).click();
    await settle();
    expect(plain.q(`${item(A1)} code`).textContent).toBe("print(1)\n");
  });

  it("檔案內容裡的 HTML 不會被解析(純文字節點)", async () => {
    const t = setup({ list: { folders: [], attachments: [code()] }, fetchText: async () => "<img src=x onerror=alert(1)><script>alert(2)</script>" });
    await t.render();
    toggle(t).click();
    await settle();
    expect(t.q(`${item(A1)} code`).textContent).toBe("<img src=x onerror=alert(1)><script>alert(2)</script>");
    expect(root.querySelector("img[src=x], script")).toBeNull();
  });

  it("Markdown 附件:經 renderMarkdownSafe 渲染(不用 <pre>)", async () => {
    const t = setup({ list: { folders: [], attachments: [md()] }, fetchText: async () => "# 標題" });
    await t.render();
    toggle(t, A2).click();
    await settle();
    expect(t.fetchText).toHaveBeenCalledWith(`/api/attachments/${A2}/text`);
    expect(t.renderMarkdownSafe).toHaveBeenCalledWith("# 標題");
    expect(t.q(`${item(A2)} .markdown-preview .rendered-md`).textContent).toBe("# 標題");
    expect(t.q(`${item(A2)} pre`)).toBeNull();
    expect(t.loadHighlight).not.toHaveBeenCalled();
  });

  it("再點一次收起(內容保留、不再取);再點又展開,全程只取一次、只載入一次模組", async () => {
    const t = setup({ list: { folders: [], attachments: [code()] } });
    await t.render();
    toggle(t).click();
    await settle();
    toggle(t).click();
    expect(panel(t).hidden).toBe(true);
    expect(toggle(t).textContent).toBe("預覽");
    expect(toggle(t).getAttribute("aria-expanded")).toBe("false");
    toggle(t).click();
    expect(panel(t).hidden).toBe(false);
    expect(t.q(`${item(A1)} code`).textContent).toBe("print(1)\n");
    expect(t.fetchText).toHaveBeenCalledTimes(1);
    expect(t.loadHighlight).toHaveBeenCalledTimes(1);
  });

  it("載入中再點不會重複請求(按鈕停用)", async () => {
    let release!: (v: string) => void;
    const t = setup({ list: { folders: [], attachments: [code()] }, fetchText: () => new Promise<string>((r) => (release = r)) });
    await t.render();
    toggle(t).click();
    expect(toggle(t).disabled).toBe(true);
    toggle(t).click();
    release("x");
    await settle();
    expect(t.fetchText).toHaveBeenCalledTimes(1);
    expect(toggle(t).disabled).toBe(false);
  });

  it("檔案超過 1 MB:沒有預覽按鈕,顯示「請下載」說明,完全不取內容;剛好 1 MiB 還可以預覽", async () => {
    const t = setup({ list: { folders: [], attachments: [code({ fileSize: MIB + 1 }), md({ fileSize: MIB })] } });
    await t.render();
    expect(toggle(t, A1)).toBeNull();
    expect(t.q(`${item(A1)} .attachment-preview-note`).textContent).toBe("檔案超過 1 MB,無法預覽,請下載");
    expect(t.q(`${item(A1)} a.attachment-download`)).not.toBeNull();
    expect(toggle(t, A2)).not.toBeNull();
    expect(t.fetchText).not.toHaveBeenCalled();
  });

  it("取內容失敗:顯示後端訊息(非 ApiError 顯示通用訊息);再點可以重試,成功後才會被快取", async () => {
    let n = 0;
    const t = setup({
      list: { folders: [], attachments: [code()] },
      fetchText: async () => {
        n++;
        if (n === 1) throw new ApiError(413, "too_large", "檔案太大,無法預覽,請下載");
        if (n === 2) throw new Error("boom: internal detail");
        return "ok";
      },
    });
    await t.render();
    toggle(t).click();
    await settle();
    expect(t.q(`${item(A1)} .attachment-preview [role=alert]`).textContent).toBe("檔案太大,無法預覽,請下載");
    toggle(t).click(); // 收合
    toggle(t).click(); // 失敗後再展開 = 重試
    await settle();
    expect(t.q(`${item(A1)} .attachment-preview [role=alert]`).textContent).toBe("預覽載入失敗,請稍後再試");
    expect(root.textContent).not.toContain("boom");
    toggle(t).click();
    toggle(t).click();
    await settle();
    expect(t.q(`${item(A1)} code`).textContent).toBe("ok");
    expect(t.q(`${item(A1)} [role=alert]`)).toBeNull();
    expect(n).toBe(3);
  });

  it("highlight / markdown 模組載入失敗 → 通用錯誤訊息,不丟例外", async () => {
    const t = setup({ list: { folders: [], attachments: [code()] }, loadHighlight: async () => { throw new Error("chunk failed"); } });
    await t.render();
    toggle(t).click();
    await settle();
    expect(t.q(`${item(A1)} [role=alert]`).textContent).toBe("預覽載入失敗,請稍後再試");
  });

  it("過期回應守衛:預覽載入中重新渲染,晚到的內容不會出現在新畫面", async () => {
    let release!: (v: string) => void;
    let first = true;
    const t = setup({ list: { folders: [], attachments: [code()] }, fetchText: () => (first ? new Promise<string>((r) => { first = false; release = r; }) : Promise.resolve("new")) });
    await t.render();
    toggle(t).click();
    const oldPanel = t.q(`${item(A1)} .attachment-preview`); // 舊畫面的預覽區(重新渲染後已脫離頁面)
    await t.render();
    release("STALE");
    await settle();
    expect(root.textContent).not.toContain("STALE");
    expect(oldPanel.textContent).not.toContain("STALE"); // 守衛:過期的回應連舊節點都不寫
    expect(toggle(t).getAttribute("aria-expanded")).toBe("false");
  });
});

describe("公開附件區:PDF 預覽(自託管 pdf.js,延遲載入)", () => {
  const pdf = (over: Obj = {}) => ({ id: A1, type: "pdf", fileName: "報告.pdf", ...base, fileSize: 3 * 1024 * 1024, ...over });
  const toggle = (t: ReturnType<typeof setup>, id = A1) => t.q<HTMLButtonElement>(`${item(id)} button.attachment-preview-toggle`);
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it("PDF 有「預覽」按鈕;一開始不載入 pdf.js 模組,也不請求檔案", async () => {
    const t = setup({ list: { folders: [], attachments: [pdf()] } });
    await t.render();
    expect(toggle(t).textContent).toBe("預覽");
    expect(t.loadPdf).not.toHaveBeenCalled();
    expect(t.renderPdfPreview).not.toHaveBeenCalled();
    expect(t.q(`${item(A1)} a.attachment-download`).getAttribute("href")).toBe(`/api/attachments/${A1}/content`);
  });

  it("點「預覽」:載入中 → 以同源 inline 端點渲染 → 結果放進預覽區;不經過文字取內容", async () => {
    const t = setup({ list: { folders: [], attachments: [pdf()] } });
    await t.render();
    toggle(t).click();
    expect(t.q(`${item(A1)} .attachment-preview`).textContent).toContain("載入中");
    await settle();

    expect(t.renderPdfPreview).toHaveBeenCalledWith(`/api/attachments/${A1}/content?inline=1`);
    expect(t.q(`${item(A1)} .attachment-preview .pdf-viewer`)).not.toBeNull();
    expect(t.fetchText).not.toHaveBeenCalled();
    expect(toggle(t).textContent).toBe("收合");
  });

  it("收合 / 再展開不重複渲染;模組只載入一次", async () => {
    const t = setup({ list: { folders: [], attachments: [pdf()] } });
    await t.render();
    toggle(t).click();
    await settle();
    toggle(t).click();
    expect(t.q<HTMLElement>(`${item(A1)} .attachment-preview`).hidden).toBe(true);
    toggle(t).click();
    expect(t.q<HTMLElement>(`${item(A1)} .attachment-preview`).hidden).toBe(false);
    expect(t.renderPdfPreview).toHaveBeenCalledTimes(1);
    expect(t.loadPdf).toHaveBeenCalledTimes(1);
  });

  it("模組載入失敗或渲染失敗 → 通用錯誤訊息(不外洩內部錯誤文字),可以重試", async () => {
    let n = 0;
    const t = setup({
      list: { folders: [], attachments: [pdf()] },
      renderPdfPreview: async () => {
        n++;
        if (n === 1) throw new Error("InvalidPDFException: internal detail");
        const box = document.createElement("div");
        box.className = "pdf-viewer";
        return box;
      },
    });
    await t.render();
    toggle(t).click();
    await settle();
    expect(t.q(`${item(A1)} [role=alert]`).textContent).toBe("預覽載入失敗,請稍後再試");
    expect(root.textContent).not.toContain("InvalidPDF");
    toggle(t).click();
    toggle(t).click();
    await settle();
    expect(t.q(`${item(A1)} .pdf-viewer`)).not.toBeNull();
    expect(t.q(`${item(A1)} [role=alert]`)).toBeNull();

    const broken = setup({ list: { folders: [], attachments: [pdf()] }, loadPdf: async () => { throw new Error("chunk failed"); } });
    await broken.render();
    toggle(broken).click();
    await settle();
    expect(broken.q(`${item(A1)} [role=alert]`).textContent).toBe("預覽載入失敗,請稍後再試");
  });

  it("PDF 沒有「超過 1 MB」限制(那是文字預覽的限制;PDF 上限是上傳的 20 MiB)", async () => {
    const t = setup({ list: { folders: [], attachments: [pdf({ fileSize: 20 * 1024 * 1024 })] } });
    await t.render();
    expect(toggle(t)).not.toBeNull();
    expect(t.q(`${item(A1)} .attachment-preview-note`)).toBeNull();
  });

  it("Office / ODF / Zip / 連結不提供預覽:沒有預覽按鈕、不載入任何預覽模組", async () => {
    const t = setup({ list: { folders: [], attachments: [zip(), doc(), link(), { id: "a5a5a5a5-a5a5-4a5a-8a5a-a5a5a5a5a5a5", type: "odf_doc", fileName: "x.odt", ...base }] } });
    await t.render();
    expect(root.querySelector("button.attachment-preview-toggle")).toBeNull();
    expect(t.loadPdf).not.toHaveBeenCalled();
    expect(t.loadHighlight).not.toHaveBeenCalled();
    expect(t.loadMarkdown).not.toHaveBeenCalled();
  });
});

describe("createFetchText:預設的取文字實作(同源、只允許附件的 /text 端點)", () => {
  const ID = "a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1";
  const PATH = `/api/attachments/${ID}/text`;
  const make = (impl: (input: string, init?: RequestInit) => Promise<Response>) => {
    const fetchImpl = vi.fn(impl);
    return { fetchText: createFetchText(fetchImpl as unknown as typeof fetch), fetchImpl };
  };

  it("成功:以同源憑證請求,回傳文字內容", async () => {
    const { fetchText, fetchImpl } = make(async () => new Response("print(1)\n", { status: 200 }));
    expect(await fetchText(PATH)).toBe("print(1)\n");
    expect(fetchImpl).toHaveBeenCalledWith(PATH, { credentials: "same-origin" });
  });

  it.each([
    ["外部網址", "https://evil.example.com/api/attachments/" + ID + "/text"],
    ["協定相對", "//evil.example.com/x"],
    ["別的 API", "/api/articles"],
    ["下載端點(不是 /text)", `/api/attachments/${ID}/content`],
    ["id 不是 UUID", "/api/attachments/zzz/text"],
    ["多一段路徑", `${PATH}/extra`],
    ["帶查詢字串", `${PATH}?x=1`],
    ["javascript:", "javascript:alert(1)"],
  ])("路徑不在允許範圍(%s)→ 丟錯,完全不發請求", async (_label, path) => {
    const { fetchText, fetchImpl } = make(async () => new Response("x"));
    await expect(fetchText(path)).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("非 2xx 且有標準錯誤格式 → ApiError(狀態碼、code、訊息照後端);沒有標準格式 → 通用 ApiError", async () => {
    const tooLarge = make(async () => Response.json({ code: "too_large", message: "檔案太大,無法預覽,請下載" }, { status: 413 }));
    await expect(tooLarge.fetchText(PATH)).rejects.toMatchObject({ status: 413, code: "too_large", message: "檔案太大,無法預覽,請下載" });
    const html = make(async () => new Response("<html>oops</html>", { status: 500 }));
    await expect(html.fetchText(PATH)).rejects.toMatchObject({ status: 500, code: "bad_response", message: "伺服器回應異常,請稍後再試" });
    const partial = make(async () => Response.json({ code: 5, message: "x" }, { status: 502 }));
    await expect(partial.fetchText(PATH)).rejects.toMatchObject({ code: "bad_response" });
  });

  it("網路失敗 → ApiError network_error,不外洩原始錯誤文字", async () => {
    const { fetchText } = make(async () => { throw new TypeError("Failed to fetch: SECRET-INTERNAL"); });
    const error = await fetchText(PATH).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: "network_error", message: "網路連線失敗,請檢查連線後再試" });
    expect(String((error as Error).message)).not.toContain("SECRET");
  });
});
