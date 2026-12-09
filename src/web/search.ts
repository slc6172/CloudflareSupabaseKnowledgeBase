import { renderActiveFilters } from "./active-filters.ts";
import type { AiConversation } from "./ai-answer.ts";
import { ApiError } from "./api.ts";
import { renderArticleItems, type Summary } from "./article-items.ts";
import { el } from "./dom.ts";
import type { PageDeps } from "./login.ts";
import { MAX_QUERY_CHARS, buildHomePath, type HomeRoute } from "./router.ts";
import type { WidgetHandle } from "./turnstile.ts";

// 搜尋表單(列表頁與搜尋結果共用)與搜尋結果頁。
// - 降級(後端回 degraded)時仍顯示關鍵字結果,並以固定文字說明原因;challenge 時顯示 Turnstile 小工具,
//   通過後以 X-Turnstile-Token 重新搜尋(令牌單次使用:再被要求驗證就重設同一個小工具)。
// - 小工具載入失敗、沒有渲染器或沒有 siteKey:只顯示提示(fail closed——不放行、不丟錯)。
// - 所有文字一律以 textContent / value 呈現;過期回應守衛:換頁後晚到的回應不覆蓋新畫面。
export function renderSearchForm(route: HomeRoute, deps: { navigate: (path: string) => void }): HTMLFormElement {
  const input = el("input", { id: "search-input", name: "q", type: "search", maxlength: String(MAX_QUERY_CHARS), autocomplete: "off" });
  input.value = route.q ?? "";
  const form = el("form", { id: "search-form", role: "search" }, el("label", { for: "search-input" }, "搜尋"), input, el("button", { type: "submit", class: "btn btn-primary" }, "搜尋"));
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    deps.navigate(buildHomePath({ page: 1, category: route.category, tags: route.tags, q: input.value }));
  });
  return form;
}

interface SearchResponse {
  items: Summary[];
  semantic: boolean;
  degraded?: unknown;
  siteKey?: unknown;
}

const NOTICE: Record<string, string> = {
  rate: "查詢太頻繁,已改用關鍵字搜尋;稍後再試即可使用語意搜尋。",
  quota: "語意搜尋暫時無法使用,已改用關鍵字搜尋。",
  challenge: "請先完成驗證才能使用語意搜尋;目前顯示的是關鍵字結果。",
};
const GENERIC_NOTICE = "目前以關鍵字搜尋。";

const generations = new WeakMap<HTMLElement, number>();

/** 搜尋頁的相依:AI 問答只有在同時注入 isOwner 與 ai、且 isOwner 解析為 true 時才會出現 */
export type SearchDeps = PageDeps & { isOwner?: () => Promise<boolean>; ai?: AiConversation };

export async function renderSearchResults(root: HTMLElement, deps: SearchDeps, route: HomeRoute & { q: string }): Promise<void> {
  const generation = (generations.get(root) ?? 0) + 1;
  generations.set(root, generation);
  const isCurrent = () => generations.get(root) === generation;

  const status = el("p", { id: "list-status", role: "status" }, "搜尋中…");
  const body = el("div", { id: "search-body" });
  const section = el("section", { id: "article-list" }, renderSearchForm(route, deps), renderActiveFilters(route, deps), status, body);
  root.replaceChildren(section);

  let widget: WidgetHandle | null = null;
  let challengeBox: HTMLElement | null = null;
  let widgetStarting = false;

  // AI 問答(僅擁有者):身分確認後才掛上容器;判斷不出來(失敗)一律當成匿名,沒有入口也不發請求
  const ai = deps.ai;
  const ownerCheck: Promise<boolean> = ai && deps.isOwner ? deps.isOwner().catch(() => false) : Promise.resolve(false);
  void ownerCheck.then((isOwner) => {
    if (!ai || !isOwner || !isCurrent()) return;
    const panel = el("div", { id: "ai-answer-panel", class: "ai-answer-panel", hidden: true, "aria-live": "polite" });
    section.insertBefore(panel, status);
    ai.attach(panel);
  });

  const path = `/api/search?q=${encodeURIComponent(route.q)}${route.tags.length > 0 ? `&tags=${route.tags.join(",")}` : ""}`;

  function dropWidget(): void {
    widget?.remove();
    widget = null;
    challengeBox?.remove();
    challengeBox = null;
  }

  function setNotice(text: string): void {
    let notice = body.querySelector<HTMLElement>("#search-notice");
    if (!notice) {
      notice = el("p", { id: "search-notice", role: "status", class: "notice" });
      body.prepend(notice);
    }
    notice.textContent = text;
  }

  async function showChallenge(siteKey: unknown): Promise<void> {
    if (widget) {
      widget.reset(); // 令牌單次使用:再被要求驗證 → 重設同一個小工具
      return;
    }
    if (widgetStarting || !deps.renderTurnstile || typeof siteKey !== "string" || siteKey === "") return;
    widgetStarting = true;
    const box = el("div", { id: "search-challenge" });
    challengeBox = box;
    body.querySelector("#search-notice")?.after(box);
    try {
      const handle = await deps.renderTurnstile(
        box,
        siteKey,
        {
          onToken: (token) => void load(token),
          onExpire: () => widget?.reset(),
          onError: () => setNotice("驗證元件發生錯誤,請稍後再試。"),
        },
        "search",
      );
      if (!isCurrent()) {
        handle.remove();
        return;
      }
      widget = handle;
    } catch {
      if (!isCurrent()) return;
      box.remove();
      challengeBox = null;
      setNotice("驗證元件無法載入,目前只能使用關鍵字搜尋。");
    } finally {
      widgetStarting = false;
    }
  }

  async function load(token?: string): Promise<void> {
    status.textContent = token === undefined ? "搜尋中…" : "驗證中…";
    let data: SearchResponse;
    try {
      data = await deps.api.get<SearchResponse>(path, token === undefined ? undefined : { turnstileToken: token });
      if (!Array.isArray(data?.items)) throw new Error("bad shape");
    } catch (error) {
      if (!isCurrent()) return;
      status.textContent = "";
      body.replaceChildren(el("p", { role: "alert", class: "form-error" }, error instanceof ApiError ? error.message : "搜尋失敗,請稍後再試"));
      return;
    }
    if (!isCurrent()) return;
    status.textContent = "";

    const keepChallenge = data.degraded === "challenge";
    const previousBox = keepChallenge ? challengeBox : null;
    if (!keepChallenge) dropWidget();
    body.replaceChildren();
    if (previousBox) body.append(previousBox);

    if (data.semantic !== true) {
      setNotice(typeof data.degraded === "string" && NOTICE[data.degraded] ? NOTICE[data.degraded]! : GENERIC_NOTICE);
      if (keepChallenge) await showChallenge(data.siteKey);
      if (!isCurrent()) return;
    }

    body.append(el("p", { class: "filters" }, el("a", { id: "clear-search", href: buildHomePath({ page: 1, category: route.category, tags: route.tags }), "data-link": true }, "清除搜尋")));
    if (data.items.length === 0) {
      body.append(el("p", { id: "search-summary" }, "沒有符合的文章"));
      return;
    }
    body.append(el("p", { id: "search-summary" }, `${data.items.length} 筆結果`), renderArticleItems(data.items, route, deps.navigate));
  }

  await load();
  // 「文章列表完成後才發 AI 請求」:列表請求先把查詢向量放進伺服器端快取,AI 請求直接取用,一次搜尋只嵌入一次。
  // 列表失敗或降級也照樣發;被較新的搜尋取代的(isCurrent 為 false)不發。
  if (ai && (await ownerCheck) && isCurrent()) void ai.ask(route.q);
}
