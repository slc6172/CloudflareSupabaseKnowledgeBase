// 前端路由:純函式(不碰 window),網址 ↔ 路由物件。首頁的篩選與分頁都放在查詢參數,所以每個畫面都有可分享的網址。
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** 搜尋文字的字數上限(與後端 QUERY_MAX_CHARS 的預設值一致;後端仍會驗證) */
export const MAX_QUERY_CHARS = 200;
const MAX_PAGE = 500;
const MAX_TAGS = 10;

/** 分類與標籤管理頁(擁有者專用) */
export const MANAGE_PATH = "/manage";
export const ADMIN_PATH = "/admin";

export interface HomeRoute {
  name: "home";
  page: number;
  category: string | null;
  tags: string[];
  /** 搜尋文字(修過空白、最多 MAX_QUERY_CHARS 字);沒有搜尋時不存在這個鍵。搜尋模式沒有分頁與分類 */
  q?: string;
}
export type Route = HomeRoute | { name: "article"; id: string } | { name: "new" } | { name: "edit"; id: string } | { name: "manage" } | { name: "admin" } | { name: "login" } | { name: "notFound" };

export function parseRoute(pathname: string, search: string): Route {
  if (pathname === "/login") return { name: "login" };
  if (pathname === "/new") return { name: "new" };
  if (pathname === MANAGE_PATH) return { name: "manage" };
  if (pathname === ADMIN_PATH) return { name: "admin" };
  const edit = /^\/edit\/([^/]+)$/.exec(pathname);
  if (edit) {
    try {
      return { name: "edit", id: decodeURIComponent(edit[1]!) };
    } catch {
      return { name: "notFound" };
    }
  }
  const article = /^\/a\/([^/]+)$/.exec(pathname);
  if (article) {
    try {
      return { name: "article", id: decodeURIComponent(article[1]!) };
    } catch {
      return { name: "notFound" };
    }
  }
  if (pathname !== "/") return { name: "notFound" };

  const params = new URLSearchParams(search);
  const rawPage = params.get("page") ?? "";
  const page = /^\d+$/.test(rawPage) && Number(rawPage) >= 1 && Number(rawPage) <= MAX_PAGE ? Number(rawPage) : 1;
  const rawCategory = params.get("category") ?? "";
  const category = UUID.test(rawCategory) ? rawCategory : null;
  const tags = [...new Set((params.get("tags") ?? "").split(",").filter((t) => UUID.test(t)))].slice(0, MAX_TAGS);
  const q = [...(params.get("q") ?? "").trim()].slice(0, MAX_QUERY_CHARS).join("").trim();
  return q === "" ? { name: "home", page, category, tags } : { name: "home", page, category, tags, q };
}

// 預設值(第 1 頁、無分類、無標籤)不寫進網址;順序固定,所以同一個畫面只有一個網址。
export function buildHomePath(route: Pick<HomeRoute, "page" | "category" | "tags" | "q">): string {
  const q = (route.q ?? "").trim();
  if (q !== "") {
    // 搜尋模式:q 在前、再來是標籤;不分頁、不分類
    const parts = [`q=${encodeURIComponent(q)}`];
    if (route.tags.length > 0) parts.push(`tags=${route.tags.join(",")}`);
    return `/?${parts.join("&")}`;
  }
  const parts: string[] = [];
  if (route.category) parts.push(`category=${route.category}`);
  if (route.tags.length > 0) parts.push(`tags=${route.tags.join(",")}`);
  if (route.page > 1) parts.push(`page=${route.page}`);
  return parts.length === 0 ? "/" : `/?${parts.join("&")}`;
}

export const articlePath = (id: string): string => `/a/${encodeURIComponent(id)}`;
export const editPath = (id: string): string => `/edit/${encodeURIComponent(id)}`;
