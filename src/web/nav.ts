import type { Api } from "./api.ts";
import { el } from "./dom.ts";
import { buildHomePath, type HomeRoute } from "./router.ts";

interface Category {
  id: string;
  name: string;
  parentId: string | null;
  /** 大分類 = 直接文章 + 直接子分類的文章;子分類 = 直接文章(由 /api/categories/usage 計算,與點選分類時的查詢一致) */
  articleCount: number;
}
interface TagUsage {
  id: string;
  name: string;
  articleCount: number;
}

// 導覽抽屜:手機是由底部滑出的抽屜,桌面是側欄(版面由 CSS 決定,行為相同)。
// - 延遲載入:第一次開啟才載入分類與標籤用量(匿名訪客不一定會開,不浪費請求與限流額度);失敗下次開啟會重試。
// - 鍵盤與焦點:開啟時焦點進抽屜、Escape / 遮罩 / 點連結關閉、關閉時焦點還給按鈕、aria-expanded / aria-controls。
// - 分類與標籤都顯示篇數;篇數為 0 的分類 / 標籤不列出(大分類的篇數已含子分類,所以只有子分類有文章時大分類仍會顯示)。
// - 大分類預設收合:獨立的 <button>(與大分類連結分開,不會誤觸連結)控制子分類清單,aria-expanded / aria-controls;
//   目前瀏覽的是某個子分類時,其大分類會自動展開。沒有可顯示子分類的大分類沒有按鈕。
// - 所有名稱以純文字呈現。
export function renderNav(
  root: HTMLElement,
  deps: { api: Api; navigate: (path: string) => void },
  getRoute: () => HomeRoute,
  signal?: AbortSignal,
): void {
  const toggle = el("button", { id: "nav-toggle", type: "button", class: "btn nav-toggle", "aria-expanded": "false", "aria-controls": "nav-drawer" }, "選單");
  const backdrop = el("div", { id: "nav-backdrop", class: "nav-backdrop", hidden: true });
  const drawer = el("nav", { id: "nav-drawer", class: "nav-drawer", "aria-label": "分類與標籤", hidden: true });
  root.replaceChildren(toggle, backdrop, drawer);

  let open = false;
  let loaded = false;
  let loading = false;

  const setOpen = (next: boolean) => {
    open = next;
    toggle.setAttribute("aria-expanded", String(next));
    drawer.hidden = !next;
    backdrop.hidden = !next;
  };
  const close = () => {
    if (!open) return;
    setOpen(false);
    toggle.focus();
  };

  async function load(): Promise<void> {
    if (loaded || loading) return;
    loading = true;
    drawer.replaceChildren(el("p", { role: "status" }, "載入中…"));
    try {
      const [categories, usage] = await Promise.all([
        deps.api.get<{ categories: Category[] }>("/api/categories/usage"),
        deps.api.get<{ tags: TagUsage[] }>("/api/tags/usage"),
      ]);
      render(categories.categories, usage.tags.filter((t) => t.articleCount > 0));
      loaded = true;
    } catch {
      drawer.replaceChildren(el("p", { role: "alert", class: "form-error" }, "無法載入分類與標籤,請稍後再試"));
    } finally {
      loading = false;
    }
    if (open) (drawer.querySelector("a") as HTMLElement | null)?.focus();
  }

  function render(categories: Category[], tags: TagUsage[]): void {
    const route = getRoute();
    const label = (name: string, count: number) => `${name} (${count})`;
    const link = (text: string, href: string, current: boolean) => {
      const a = el("a", { href, "data-link": true }, text);
      if (current) a.setAttribute("aria-current", "page");
      return a;
    };
    drawer.replaceChildren();
    if (categories.every((c) => c.articleCount <= 0) && tags.length === 0) {
      drawer.append(el("p", {}, "還沒有分類或標籤"));
      return;
    }
    const visible = categories.filter((c) => c.articleCount > 0);
    if (visible.length > 0) {
      const list = el("ul", { class: "categories" });
      for (const top of visible.filter((c) => c.parentId === null)) {
        const row = el("div", { class: "category-row" }, link(label(top.name, top.articleCount), buildHomePath({ page: 1, category: top.id, tags: [] }), route.category === top.id));
        const item = el("li", {}, row);
        const children = visible.filter((c) => c.parentId === top.id);
        if (children.length > 0) {
          const subId = `nav-sub-${top.id}`;
          const sub = el(
            "ul",
            { id: subId, class: "subcategories", hidden: true },
            ...children.map((c) => el("li", {}, link(label(c.name, c.articleCount), buildHomePath({ page: 1, category: c.id, tags: [] }), route.category === c.id))),
          );
          const button = el("button", { type: "button", class: "category-toggle", "aria-expanded": "false", "aria-controls": subId, "aria-label": `展開「${top.name}」的子分類` });
          button.append(el("span", { "aria-hidden": "true", class: "category-toggle-icon" }));
          const setExpanded = (next: boolean) => {
            button.setAttribute("aria-expanded", String(next));
            button.setAttribute("aria-label", `${next ? "收合" : "展開"}「${top.name}」的子分類`);
            sub.hidden = !next;
          };
          button.addEventListener("click", () => setExpanded(sub.hidden));
          row.append(button);
          item.append(sub);
          // 正在瀏覽其中一個子分類 → 自動展開
          if (route.category !== null && children.some((c) => c.id === route.category)) setExpanded(true);
        }
        list.append(item);
      }
      drawer.append(el("h2", {}, "分類"), list);
    }
    if (tags.length > 0) {
      drawer.append(
        el("h2", {}, "標籤"),
        el(
          "ul",
          { class: "tag-list" },
          ...tags.map((t) => el("li", {}, link(`${t.name} (${t.articleCount})`, buildHomePath({ page: 1, category: null, tags: [t.id] }), route.tags.includes(t.id)))),
        ),
      );
    }
  }

  toggle.addEventListener("click", () => {
    if (open) return close();
    setOpen(true);
    void load().then(() => {
      if (open) (drawer.querySelector("a") as HTMLElement | null)?.focus();
    });
  });
  backdrop.addEventListener("click", close);
  drawer.addEventListener("click", (event) => {
    if ((event.target as Element).closest("a")) close();
  });
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape") close();
    },
    { signal },
  );
}
