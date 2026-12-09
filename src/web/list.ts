import { renderActiveFilters } from "./active-filters.ts";
import { ApiError } from "./api.ts";
import { mountBatchToolbar } from "./batch-toolbar.ts";
import { el } from "./dom.ts";
import type { PageDeps } from "./login.ts";
import { renderArticleItems, type Summary } from "./article-items.ts";
import { buildHomePath, type HomeRoute } from "./router.ts";
import { renderSearchForm } from "./search.ts";

const PAGE_SIZE = 20;

interface ListResponse {
  items: Summary[];
  total: number;
}

// 過期回應守衛:每次渲染遞增該容器的世代;非同步結果回來時世代已變(使用者又點了別的)就丟掉,
// 不讓慢的舊請求蓋掉新的畫面。
const generations = new WeakMap<HTMLElement, number>();

function queryFor(route: HomeRoute): string {
  const parts = [`page=${route.page}`, `pageSize=${PAGE_SIZE}`];
  if (route.category) parts.push(`category=${route.category}`);
  if (route.tags.length > 0) parts.push(`tags=${route.tags.join(",")}`);
  return `/api/articles?${parts.join("&")}`;
}

/** 擁有者專用的批次工具所需的能力;沒提供(或不是擁有者)就只是一般的唯讀列表 */
export interface OwnerTools {
  isOwner: () => Promise<boolean>;
  confirm: (message: string) => boolean;
}

// 所有文字(標題、摘要、分類、標籤)一律以 textContent 呈現,不經任何 HTML 解析。
// flash:批次操作成功後重新載入時帶入的成功訊息(顯示在新畫面,選取已隨整個列表重建而清空)。
export async function renderArticleList(root: HTMLElement, deps: PageDeps, route: HomeRoute, owner?: OwnerTools, flash?: string): Promise<void> {
  const generation = (generations.get(root) ?? 0) + 1;
  generations.set(root, generation);
  const isCurrent = () => generations.get(root) === generation;

  const status = el("p", { id: "list-status", role: "status" }, "載入中…");
  const section = el("section", { id: "article-list" }, renderSearchForm(route, deps), renderActiveFilters(route, deps), status);
  if (flash !== undefined) section.append(el("p", { id: "batch-flash", role: "status" }, flash));
  root.replaceChildren(section);

  let data: ListResponse;
  try {
    data = await deps.api.get<ListResponse>(queryFor(route));
    if (!Array.isArray(data?.items)) throw new Error("bad shape");
  } catch (error) {
    if (!isCurrent()) return;
    status.textContent = "";
    section.append(el("p", { role: "alert", class: "form-error" }, error instanceof ApiError ? error.message : "載入失敗,請稍後再試"));
    return;
  }
  if (!isCurrent()) return;
  status.textContent = "";

  if (route.category || route.tags.length > 0) {
    section.append(el("p", { class: "filters" }, el("a", { id: "clear-filters", href: "/", "data-link": true }, "清除篩選")));
  }

  if (data.items.length === 0) {
    if (route.page > 1) {
      section.append(
        el("p", {}, "這一頁沒有文章。"),
        el("a", { id: "back-to-first", href: buildHomePath({ ...route, page: 1 }), "data-link": true }, "回第 1 頁"),
      );
    } else {
      section.append(el("p", {}, "目前沒有文章"));
    }
    return;
  }

  const list = renderArticleItems(data.items, route, deps.navigate);
  section.append(list);

  const totalPages = Math.max(1, Math.ceil(data.total / PAGE_SIZE));
  if (totalPages > 1) {
    const nav = el("nav", { id: "pagination", "aria-label": "分頁" });
    if (route.page > 1) nav.append(el("a", { rel: "prev", href: buildHomePath({ ...route, page: route.page - 1 }), "data-link": true }, "上一頁"));
    nav.append(el("span", { class: "page-info" }, ` 第 ${route.page} / ${totalPages} 頁 `));
    if (route.page < totalPages) nav.append(el("a", { rel: "next", href: buildHomePath({ ...route, page: route.page + 1 }), "data-link": true }, "下一頁"));
    section.append(nav);
  }

  // 列表已經顯示了;確認是擁有者之後才加上批次工具列(不拖慢一般訪客,也不多打請求)
  if (owner && (await owner.isOwner().catch(() => false)) && isCurrent()) {
    mountBatchToolbar(list, data.items, {
      api: deps.api,
      confirm: owner.confirm,
      isCurrent,
      onDone: (message) => void renderArticleList(root, deps, route, owner, message),
    });
  }
}
