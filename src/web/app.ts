import { createAiConversation } from "./ai-answer.ts";
import type { Api } from "./api.ts";
import { renderAuthArea } from "./auth-area.ts";
import { renderArticleDetail } from "./detail.ts";
import { el } from "./dom.ts";
import { renderArticleList } from "./list.ts";
import { renderSearchResults } from "./search.ts";
import { renderLoginPage } from "./login.ts";
import { renderNav } from "./nav.ts";
import type { LeaveGuard } from "./editor-page.ts";
import { parseRoute, type HomeRoute } from "./router.ts";
import type { TurnstileRenderer } from "./turnstile.ts";

const DEFAULT_TITLE = "知識庫";

// 應用程式殼層:header(選單、品牌、登入狀態)+ main#content;依網址渲染列表 / 詳情 / 登入 / 找不到頁面。
// - 站內連結(a[data-link])以 History API 導覽,不整頁重新載入;Ctrl / Meta / Shift / Alt 點擊、非左鍵、target=_blank、不同來源的連結不攔截。
// - 登入 / 登出 / 401 導向用整頁導覽(hardNavigate):重新載入才能讓整個畫面的登入狀態一致。
export function startApp(options: {
  window: Window & typeof globalThis;
  document: Document;
  api: Api;
  root?: HTMLElement;
  hardNavigate?: (path: string) => void;
  scrollToTop?: () => void;
  renderTurnstile?: TurnstileRenderer;
  /** 破壞性操作的二次確認;預設是 window.confirm */
  confirm?: (message: string) => boolean;
}): { render: () => Promise<void>; stop: () => void } {
  const { window: win, document: doc, api } = options;
  const controller = new AbortController(); // 全域監聽器統一由它移除(stop())
  const hardNavigate = options.hardNavigate ?? ((path: string) => win.location.assign(path));
  const scrollToTop = options.scrollToTop ?? (() => win.scrollTo(0, 0));
  const confirm = options.confirm ?? ((message: string) => win.confirm(message));

  const navRoot = el("div", { id: "nav-root" });
  const auth = el("div", { id: "auth", class: "auth-area" });
  const content = el("main", { id: "content", tabindex: "-1" });
  (options.root ?? doc.body).replaceChildren(
    el("header", { class: "site-header" }, navRoot, el("a", { class: "brand", href: "/", "data-link": true }, DEFAULT_TITLE), auth),
    content,
  );

  // AI 問答(僅擁有者):對話只存在記憶體,跨「搜尋 → 再搜尋」保留;離開搜尋頁(任何其他畫面)就清空
  const ai = createAiConversation({ api, navigate: (path) => softNavigate(path) });

  // 未存變更的離開確認:編輯頁載入完成後登記守衛;任何一次重新渲染都先撤銷(換頁了)。
  let leaveGuard: LeaveGuard | null = null;
  let currentUrl = win.location.pathname + win.location.search;
  const confirmLeave = (): boolean => !(leaveGuard?.isDirty() ?? false) || confirm(leaveGuard!.message);
  let renderToken = 0; // 動態匯入(編輯頁)期間使用者可能已經換頁:匯入完成後以它判斷這次渲染是否仍是最新的
  const currentRoute = () => parseRoute(win.location.pathname, win.location.search);
  const homeRoute = (): HomeRoute => {
    const route = currentRoute();
    return route.name === "home" ? route : { name: "home", page: 1, category: null, tags: [] };
  };

  async function render(focus = false): Promise<void> {
    const route = currentRoute();
    const token = ++renderToken;
    leaveGuard = null;
    currentUrl = win.location.pathname + win.location.search;
    if (route.name !== "article" && route.name !== "new" && route.name !== "edit" && route.name !== "manage" && route.name !== "admin") doc.title = DEFAULT_TITLE;
    if (!(route.name === "home" && route.q !== undefined)) ai.reset();
    const deps = { api, navigate: softNavigate };
    let pending: Promise<void> = Promise.resolve();
    switch (route.name) {
      case "home":
        pending = route.q === undefined ? renderArticleList(content, deps, route, { isOwner, confirm }) : renderSearchResults(content, { ...deps, renderTurnstile: options.renderTurnstile, isOwner, ai }, { ...route, q: route.q });
        break;
      case "article":
        pending = renderArticleDetail(content, deps, route.id, isOwner);
        break;
      case "new":
      case "edit":
        // 編輯頁(含它的相依)只有擁有者才會用到,動態載入,不計入初始路由體積
        pending = import("./editor-page.ts").then(({ renderEditor }) => {
          if (token !== renderToken) return;
          return renderEditor(
            content,
            {
              api,
              navigate: softNavigate,
              goToLogin: () => hardNavigate("/login"),
              isOwner,
              confirm,
              renderPreview: async (markdown) => (await import("./markdown.ts")).renderMarkdownSafe(markdown),
              setLeaveGuard: (guard) => void (leaveGuard = guard),
            },
            route.name === "new" ? { mode: "new" } : { mode: "edit", id: route.id },
          );
        });
        break;
      case "manage":
        // 管理頁同樣只有擁有者會用到,動態載入
        doc.title = `分類與標籤管理 · ${DEFAULT_TITLE}`;
        pending = import("./manage-page.ts").then(({ renderManagePage }) => {
          if (token !== renderToken) return;
          return renderManagePage(content, { api, goToLogin: () => hardNavigate("/login"), isOwner, confirm });
        });
        break;
      case "admin":
        // 用量與健康頁同樣只有擁有者會用到,動態載入
        doc.title = `用量與健康 · ${DEFAULT_TITLE}`;
        pending = import("./admin-page.ts").then(({ renderAdminPage }) => {
          if (token !== renderToken) return;
          return renderAdminPage(content, { api, goToLogin: () => hardNavigate("/login"), isOwner });
        });
        break;
      case "login":
        renderLoginPage(content, { api, navigate: hardNavigate, renderTurnstile: options.renderTurnstile });
        break;
      case "notFound":
        content.replaceChildren(el("section", {}, el("p", {}, "找不到頁面。"), el("a", { href: "/", "data-link": true }, "回首頁")));
        break;
    }
    if (focus) {
      scrollToTop();
      content.focus(); // 無障礙:導覽後讓螢幕閱讀器知道內容已更換
    }
    await pending;
  }

  function softNavigate(path: string): void {
    if (!confirmLeave()) return;
    win.history.pushState(null, "", path);
    void render(true);
  }

  doc.addEventListener("click", (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = (event.target as Element | null)?.closest?.("a[data-link]") as HTMLAnchorElement | null;
    if (!anchor || anchor.getAttribute("target") === "_blank") return;
    const url = new URL(anchor.href, win.location.href);
    if (url.origin !== win.location.origin) return;
    event.preventDefault();
    softNavigate(url.pathname + url.search);
  }, { signal: controller.signal });
  win.addEventListener(
    "popstate",
    () => {
      // 上一頁 / 下一頁:網址已經變了,取消的做法是把網址推回去(編輯頁與輸入原封不動,不重新渲染)
      if (!confirmLeave()) {
        win.history.pushState(null, "", currentUrl);
        return;
      }
      void render(true);
    },
    { signal: controller.signal },
  );
  // 關閉 / 重新整理分頁:有未存變更才請瀏覽器顯示它自己的確認(文字由瀏覽器決定)
  win.addEventListener(
    "beforeunload",
    (event) => {
      if (!leaveGuard?.isDirty()) return;
      event.preventDefault();
      (event as BeforeUnloadEvent).returnValue = "";
    },
    { signal: controller.signal },
  );

  renderNav(navRoot, { api, navigate: softNavigate }, homeRoute, controller.signal);
  const authenticated = renderAuthArea(auth, { api, navigate: hardNavigate });
  const isOwner = () => authenticated;
  const first = render();
  return { render: () => first, stop: () => controller.abort() };
}
