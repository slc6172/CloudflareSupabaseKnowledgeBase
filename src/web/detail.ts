import { ApiError } from "./api.ts";
import { renderAttachmentsView } from "./attachments-view.ts";
import { el } from "./dom.ts";
import type { PageDeps } from "./login.ts";
import type { Summary } from "./article-items.ts";
import { articlePath, buildHomePath, editPath } from "./router.ts";

interface Article {
  id: string;
  title: string;
  contentMd: string;
  status: "draft" | "published";
  category: { id: string; name: string; parentId: string | null } | null;
  tags: Array<{ id: string; name: string }>;
  createdAt: string;
}

const generations = new WeakMap<HTMLElement, number>(); // 過期回應守衛(同 list.ts)

// 標題、分類、標籤一律純文字;文章內文只經由 renderMarkdownSafe(動態載入:列表頁不需要 marked 與 DOMPurify,不計入初始 JS)。
// isOwner(選用):確認是擁有者才顯示「編輯」連結;不等它,文章內容照常先顯示(確認失敗一律當作不是擁有者)。
export async function renderArticleDetail(root: HTMLElement, deps: PageDeps, id: string, isOwner?: () => Promise<boolean>): Promise<void> {
  const generation = (generations.get(root) ?? 0) + 1;
  generations.set(root, generation);
  const isCurrent = () => generations.get(root) === generation;

  const status = el("p", { id: "detail-status", role: "status" }, "載入中…");
  root.replaceChildren(el("section", { id: "article-detail" }, status));
  const section = root.firstElementChild as HTMLElement;

  let article: Article;
  try {
    article = await deps.api.get<Article>(`/api/articles/${encodeURIComponent(id)}`);
    if (typeof article?.title !== "string" || typeof article.contentMd !== "string") throw new Error("bad shape");
  } catch (error) {
    if (!isCurrent()) return;
    status.textContent = "";
    // 草稿、不存在、格式錯誤的 id 在伺服器端都是同一個 404,這裡也是同一個畫面
    section.append(
      el("p", { role: "alert", class: "form-error" }, error instanceof ApiError ? error.message : "載入失敗,請稍後再試"),
      el("a", { id: "back-home", href: "/", "data-link": true }, "回首頁"),
    );
    return;
  }
  if (!isCurrent()) return;
  status.textContent = "";

  const meta = el("p", { class: "meta" });
  if (article.category) {
    meta.append(
      el("a", { class: "category", href: buildHomePath({ page: 1, category: article.category.id, tags: [] }), "data-link": true }, article.category.name),
      " ",
    );
  }
  meta.append(el("time", { datetime: article.createdAt }, new Date(article.createdAt).toLocaleDateString("zh-TW")));
  for (const tag of article.tags) {
    meta.append(" ", el("a", { class: "tag chip", href: buildHomePath({ page: 1, category: null, tags: [tag.id] }), "data-link": true }, tag.name));
  }
  const body = el("div", { class: "article-body" });
  const heading = el("h1", {}, article.title);
  if (article.status === "draft") heading.append(" ", el("span", { class: "draft-badge" }, "草稿"));
  const actions = el("p", { class: "article-actions" });
  // 附件區:附加功能,不阻擋閱讀;自己處理載入失敗(只在附件區顯示錯誤)。預覽用的 pdf.js / highlight.js 都是點了才載入。
  const attachments = el("div", { id: "article-attachments" });
  section.append(el("article", {}, heading, meta, actions, body), attachments);
  void renderAttachmentsView(attachments, { api: deps.api }, encodeURIComponent(id));
  void isOwner?.().then(
    (owner) => {
      if (owner && isCurrent()) actions.append(el("a", { id: "edit-link", class: "btn btn-ghost", href: editPath(article.id), "data-link": true }, "編輯"));
    },
    () => {},
  );
  document.title = `${article.title} · 知識庫`;

  // 相關文章:附加功能,不阻擋閱讀;失敗、沒有結果、形狀不對都靜靜地不顯示(沒有錯誤訊息)。過期回應守衛同上。
  void deps.api.get<{ items?: unknown }>(`/api/articles/${encodeURIComponent(id)}/related`).then(
    (related) => {
      if (!isCurrent() || !Array.isArray(related?.items) || related.items.length === 0) return;
      const list = el("ul", { class: "related-list" });
      for (const item of related.items as Summary[]) {
        if (typeof item?.id !== "string" || typeof item.title !== "string") continue;
        list.append(el("li", {}, el("a", { href: articlePath(item.id), "data-link": true }, item.title)));
      }
      if (list.childElementCount > 0) section.append(el("section", { id: "related" }, el("h2", {}, "相關文章"), list));
    },
    () => {},
  );

  const { renderMarkdownSafe } = await import("./markdown.ts");
  if (!isCurrent()) return;
  body.replaceChildren(renderMarkdownSafe(article.contentMd));
}
