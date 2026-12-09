import type { Api } from "./api.ts";
import { el } from "./dom.ts";
import { buildHomePath, type HomeRoute } from "./router.ts";
import { resolveTagNames } from "./tag-names.ts";

// 搜尋列底下「目前的標籤篩選」:每個標籤一顆可移除的小膠囊(名稱 + ×),按 × 就取消那個標籤並留在同一個畫面
// (搜尋模式保留 q,列表模式保留分類)。做法參考 Gmail 搜尋 / Material 的 input chip。
// - 標籤網址裡只有 id,名稱來自 GET /api/tags(每個 api 實例只載一次,失敗不快取);載入失敗或標籤已被刪除,
//   膠囊仍然顯示(固定的替代文字)而且可以移除——使用者永遠有辦法取消篩選。
// - 沒有標籤篩選時元素是 hidden 的,不佔版面。所有文字一律以 textContent 呈現。
const UNKNOWN_TAG = "(未知的標籤)";

export function renderActiveFilters(route: HomeRoute, deps: { api: Api; navigate: (path: string) => void }): HTMLElement {
  const box = el("div", { id: "active-filters", class: "active-filters", role: "group", "aria-label": "目前的標籤篩選", hidden: route.tags.length === 0 });
  if (route.tags.length === 0) return box;

  const go = (tags: string[]) => deps.navigate(buildHomePath({ page: 1, category: route.category, tags, q: route.q }));

  function draw(names: Map<string, string> | null): void {
    box.replaceChildren(el("span", { class: "active-filters-label" }, "標籤篩選"));
    for (const id of route.tags) {
      const name = names?.get(id) ?? (names === null ? "標籤" : UNKNOWN_TAG);
      const remove = el("button", { type: "button", class: "filter-chip-remove", "data-remove-tag-id": id, "aria-label": `移除標籤篩選:${name}` }, el("span", { "aria-hidden": "true" }, "×"));
      remove.addEventListener("click", () => go(route.tags.filter((t) => t !== id)));
      box.append(el("span", { class: "filter-chip" }, el("span", { class: "filter-chip-name" }, name), remove));
    }
    if (route.tags.length > 1) {
      const clear = el("button", { type: "button", class: "filter-clear-all" }, "全部清除");
      clear.addEventListener("click", () => go([]));
      box.append(clear);
    }
  }

  draw(null); // 名稱還沒回來就先給可用的膠囊(固定文字「標籤」),回來後換成真名
  void resolveTagNames(deps.api, route.tags).then(draw, () => draw(new Map()));
  return box;
}
