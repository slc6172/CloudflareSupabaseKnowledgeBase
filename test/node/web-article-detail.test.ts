// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Api } from "../../src/web/api.ts";
import { renderArticleDetail } from "../../src/web/detail.ts";

const CAT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const TAG = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const article = (over: Record<string, unknown> = {}) => ({
  id: "art-1",
  title: "文章標題",
  contentMd: "## 小標\n\n內容 **粗體**",
  status: "published",
  category: { id: CAT, name: "程式", parentId: null },
  tags: [{ id: TAG, name: "react" }],
  createdAt: "2026-10-01T00:00:00+00:00",
  updatedAt: "2026-10-02T00:00:00+00:00",
  ...over,
});

let root: HTMLElement;
beforeEach(() => {
  document.body.replaceChildren();
  document.title = "";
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
  const render = (id: string, isOwner?: () => Promise<boolean>) => renderArticleDetail(root, { api, navigate: vi.fn() }, id, isOwner);
  const q = <T extends Element>(sel: string) => root.querySelector(sel) as T | null;
  return { get, render, q };
}

describe("文章詳情", () => {
  it("請求 /api/articles/<id>(id 會編碼);渲染標題、分類連結、標籤連結、日期、Markdown 內容;更新頁面標題", async () => {
    const { get, render, q } = setup(() => article());

    await render("art-1");

    expect(get).toHaveBeenCalledWith("/api/articles/art-1");
    expect(q("article h1")!.textContent).toBe("文章標題");
    expect(q<HTMLAnchorElement>("article a.category")!.getAttribute("href")).toBe(`/?category=${CAT}`);
    expect(q<HTMLAnchorElement>("article a.tag")!.getAttribute("href")).toBe(`/?tags=${TAG}`);
    expect(q("article time")!.getAttribute("datetime")).toBe("2026-10-01T00:00:00+00:00");
    expect(q(".article-body h2")!.textContent).toBe("小標");
    expect(q(".article-body strong")!.textContent).toBe("粗體");
    expect(document.title).toBe("文章標題 · 知識庫");
  });

  it("內容一律經過消毒:<script> 與事件屬性不會出現在畫面;標題以純文字呈現", async () => {
    const { render, q } = setup(() => article({ title: "<img src=x onerror=alert(1)>", contentMd: '<script>alert(1)</script><p onclick="x()">hi</p>' }));

    await render("art-1");

    expect(root.querySelector("script")).toBeNull();
    expect(root.querySelector("img")).toBeNull();
    expect(q(".article-body p")!.hasAttribute("onclick")).toBe(false);
    expect(q("article h1")!.textContent).toBe("<img src=x onerror=alert(1)>");
  });

  it("草稿(只有擁有者看得到)顯示「草稿」標記;已發布沒有", async () => {
    const draft = setup(() => article({ status: "draft" }));
    await draft.render("art-1");
    expect(draft.q(".draft-badge")!.textContent).toBe("草稿");

    document.body.replaceChildren((root = document.createElement("div")));
    const published = setup(() => article());
    await published.render("art-1");
    expect(published.q(".draft-badge")).toBeNull();
  });

  it("沒有分類 / 沒有標籤時不顯示對應區塊", async () => {
    const { render, q } = setup(() => article({ category: null, tags: [] }));

    await render("art-1");

    expect(q("a.category")).toBeNull();
    expect(q("a.tag")).toBeNull();
  });

  it("404 → 在頁面內顯示「找不到這篇文章」與回首頁連結(草稿、不存在、格式錯誤的 id 都是同一個畫面)", async () => {
    const { render, q } = setup(() => new ApiError(404, "not_found", "找不到這篇文章"));

    await render("whatever");

    expect(q('[role="alert"]')!.textContent).toContain("找不到這篇文章");
    expect(q<HTMLAnchorElement>("a#back-home")!.getAttribute("href")).toBe("/");
    expect(q("article")).toBeNull();
  });

  it("其他錯誤 → 顯示該錯誤的訊息;非預期的錯誤 → 通用訊息", async () => {
    const api502 = setup(() => new ApiError(502, "data_unavailable", "資料暫時無法讀取,請稍後再試"));
    await api502.render("x");
    expect(api502.q('[role="alert"]')!.textContent).toBe("資料暫時無法讀取,請稍後再試");

    document.body.replaceChildren((root = document.createElement("div")));
    const boom = setup(() => {
      throw new TypeError("SECRET internal");
    });
    await boom.render("x");
    expect(boom.q('[role="alert"]')!.textContent).not.toContain("SECRET");
  });

  it("過期回應守衛:先點 A 再點 B,A 比較晚回來也不會蓋掉 B", async () => {
    const releases: Record<string, (v: unknown) => void> = {};
    const { render } = setup((path) => new Promise((r) => (releases[path] = r)));

    const a = render("a");
    const b = render("b");
    releases["/api/articles/b"]!(article({ id: "b", title: "文章 B" }));
    await b;
    releases["/api/articles/a"]!(article({ id: "a", title: "文章 A" }));
    await a;

    expect(root.textContent).toContain("文章 B");
    expect(root.textContent).not.toContain("文章 A");
    expect(document.title).toBe("文章 B · 知識庫");
  });
  it("擁有者看到「編輯」連結(/edit/<id>,站內導覽);不是擁有者、或確認擁有者失敗 → 沒有連結", async () => {
    const owner = setup(() => article());
    await owner.render("art-1", async () => true);
    await vi.waitFor(() => expect(owner.q("#edit-link")).not.toBeNull());
    expect(owner.q<HTMLAnchorElement>("#edit-link")!.getAttribute("href")).toBe("/edit/art-1");
    expect(owner.q("#edit-link")!.hasAttribute("data-link")).toBe(true);

    for (const isOwner of [async () => false, async () => { throw new Error("boom"); }, undefined]) {
      const other = setup(() => article());
      await other.render("art-1", isOwner);
      await Promise.resolve();
      await Promise.resolve();
      expect(other.q("#edit-link")).toBeNull();
    }
  });
  describe("相關文章", () => {
    const rel = (id: string, title: string) => ({ id, title, excerpt: "摘要", categoryId: null, categoryName: null, tags: [], createdAt: "2026-10-01T00:00:00+00:00" });
    // 詳情頁也會請求附件清單:這組測試只關心相關文章,所以附件回空清單
    const withRelated = (items: unknown) => (path: string) => (path.endsWith("/related") ? items : path.endsWith("/attachments") ? { folders: [], attachments: [] } : article());

    it("文章顯示之後請求 /api/articles/<id>/related,有結果就在底部顯示「相關文章」(連到文章頁、只當文字);沒有就不顯示", async () => {
      const t = setup(withRelated({ items: [rel("r-1", "相關一"), rel("r-2", '<img src=x onerror="window.__p=1">')] }));
      await t.render("art-1");
      await vi.waitFor(() => expect(t.q("#related")).not.toBeNull());
      expect(t.get).toHaveBeenCalledWith("/api/articles/art-1/related");
      expect(t.q("#related h2")!.textContent).toBe("相關文章");
      const links = [...root.querySelectorAll<HTMLAnchorElement>("#related li a")];
      expect(links.map((a) => [a.getAttribute("href"), a.hasAttribute("data-link")])).toEqual([["/a/r-1", true], ["/a/r-2", true]]);
      expect(links[1]!.textContent).toContain("<img");
      expect(root.querySelector("#related img")).toBeNull();
      expect(root.querySelector("article")).not.toBeNull(); // 文章本身在相關文章之前就已顯示
    });

    it.each([["沒有相關文章", { items: [] }], ["形狀不對", { items: "oops" }], ["請求失敗(ApiError)", new ApiError(502, "x", "壞了")], ["請求失敗(其他)", new Error("SECRET")]])("%s → 沒有相關文章區塊,也沒有錯誤訊息(相關文章是附加功能,失敗不影響閱讀)", async (_n, response) => {
      const t = setup(withRelated(response));
      await t.render("art-1");
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
      expect(t.q("#related")).toBeNull();
      expect(t.q('[role="alert"]')).toBeNull();
      expect(root.textContent).not.toContain("SECRET");
    });

    it("相關文章還在載入時,文章內容已經可讀(不等它)", async () => {
      const t = setup((path) => (path.endsWith("/related") ? new Promise(() => {}) : article()));
      await t.render("art-1");
      expect(t.q(".article-body")!.textContent).toContain("內容");
    });

    it("過期回應守衛:換到另一篇之後,上一篇晚到的相關文章不會出現", async () => {
      const releases: Record<string, (v: unknown) => void> = {};
      const t = setup((path) => (path.endsWith("/related") ? new Promise((r) => (releases[path] = r)) : article()));
      await t.render("art-1");
      await t.render("art-2");
      releases["/api/articles/art-1/related"]!({ items: [rel("late", "遲到的相關")] });
      await Promise.resolve();
      await Promise.resolve();
      expect(root.textContent).not.toContain("遲到的相關");
    });
  });
});

describe("文章詳情:附件區", () => {
  const ATT_FILE = { id: "a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2", type: "zip", fileName: "資料.zip", fileSize: 1536, url: null, status: "ready", createdAt: "2026-11-17T00:00:00+00:00", folderId: null };
  const withAttachments = (attachments: unknown) => (path: string) => (path.endsWith("/attachments") ? attachments : path.endsWith("/related") ? { items: [] } : article());

  it("文章顯示後請求 /api/articles/<id>/attachments,有附件就在文章下方顯示「附件」區", async () => {
    const t = setup(withAttachments({ folders: [], attachments: [ATT_FILE] }));
    await t.render("art-1");
    await vi.waitFor(() => expect(t.q("#attachments-view")).not.toBeNull());

    expect(t.get).toHaveBeenCalledWith("/api/articles/art-1/attachments");
    expect(t.q("#attachments-view li.attachment-item .attachment-name")!.textContent).toBe("資料.zip");
    expect(t.q("#article-detail #article-attachments #attachments-view")).not.toBeNull();
  });

  it("沒有附件 → 不顯示任何附件區;文章內容照常顯示", async () => {
    const t = setup(withAttachments({ folders: [], attachments: [] }));
    await t.render("art-1");
    await vi.waitFor(() => expect(t.get).toHaveBeenCalledWith("/api/articles/art-1/attachments"));
    await new Promise((r) => setTimeout(r, 0));
    expect(t.q("#attachments-view")).toBeNull();
    expect(t.q("article h1")!.textContent).toBe("文章標題");
  });

  it("附件載入失敗 → 只在附件區顯示錯誤,不影響文章內容(標題、內文都在)", async () => {
    const t = setup((path) => (path.endsWith("/attachments") ? new ApiError(502, "data_unavailable", "資料服務暫時無法使用") : path.endsWith("/related") ? { items: [] } : article()));
    await t.render("art-1");
    await vi.waitFor(() => expect(t.q("#attachments-view [role=alert]")).not.toBeNull());
    expect(t.q("#attachments-view [role=alert]")!.textContent).toBe("資料服務暫時無法使用");
    expect(t.q("article h1")!.textContent).toBe("文章標題");
    expect(t.q(".article-body h2")!.textContent).toBe("小標");
  });

  it("文章本身載入失敗(404 / 草稿)→ 不請求附件", async () => {
    const t = setup(() => new ApiError(404, "not_found", "找不到這篇文章"));
    await t.render("art-1");
    expect(t.get).not.toHaveBeenCalledWith("/api/articles/art-1/attachments");
  });
});
