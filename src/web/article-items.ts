import { el } from "./dom.ts";
import { articlePath, buildHomePath, type HomeRoute } from "./router.ts";

export interface Summary {
  id: string;
  title: string;
  excerpt: string;
  categoryId: string | null;
  categoryName: string | null;
  tags: Array<{ id: string; name: string }>;
  createdAt: string;
}

const MAX_TAGS = 10;

// 文章卡片列表(列表頁與搜尋結果共用)。所有文字(標題、摘要、分類、標籤)一律以 textContent 呈現,不經任何 HTML 解析。
// 標籤徽章切換篩選:保留目前的路由(搜尋模式下保留 q)。
export function renderArticleItems(items: Summary[], route: HomeRoute, navigate: (path: string) => void): HTMLElement {
  const list = el("ul", { class: "articles" });
  for (const item of items) {
    const tagButtons = item.tags.map((tag) => {
      const button = el("button", { type: "button", class: "chip", "data-tag-id": tag.id }, tag.name);
      button.addEventListener("click", () => {
        const next = route.tags.includes(tag.id) ? route.tags.filter((t) => t !== tag.id) : [...route.tags, tag.id].slice(0, MAX_TAGS);
        navigate(buildHomePath({ page: 1, category: route.category, tags: next, q: route.q }));
      });
      return button;
    });
    const meta = el("p", { class: "meta" });
    if (item.categoryName) meta.append(el("span", { class: "category" }, item.categoryName), " ");
    meta.append(el("time", { datetime: item.createdAt }, new Date(item.createdAt).toLocaleDateString("zh-TW")), " ", ...tagButtons);
    list.append(
      el(
        "li",
        {},
        el("h2", {}, el("a", { href: articlePath(item.id), "data-link": true }, item.title)),
        el("p", { class: "excerpt" }, item.excerpt),
        meta,
      ),
    );
  }
  return list;
}
