import { describe, expect, it } from "vitest";
import { ADMIN_PATH, articlePath, buildHomePath, editPath, MANAGE_PATH, parseRoute } from "../../src/web/router.ts";

const U1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const U2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

describe("parseRoute", () => {
  it("/ → 首頁(預設第 1 頁、無篩選);/login;/a/<id>;其他 → notFound", () => {
    expect(parseRoute("/", "")).toEqual({ name: "home", page: 1, category: null, tags: [] });
    expect(parseRoute("/login", "")).toEqual({ name: "login" });
    expect(parseRoute("/a/some-id", "")).toEqual({ name: "article", id: "some-id" });
    expect(parseRoute("/nope", "")).toEqual({ name: "notFound" });
    expect(parseRoute("/a/", "")).toEqual({ name: "notFound" });
    expect(parseRoute("/a/x/y", "")).toEqual({ name: "notFound" });
  });

  it("搜尋:?q= 解析成 home 路由的 q(修空白、最多 200 字;空白 → 視為沒有搜尋);搜尋時沒有分頁與分類", () => {
    expect(parseRoute("/", "?q=kubernetes")).toEqual({ name: "home", page: 1, category: null, tags: [], q: "kubernetes" });
    expect(parseRoute("/", "?q=%20%20k8s%20網路%20")).toMatchObject({ q: "k8s 網路" });
    expect(parseRoute("/", "?q=%20%20")).toEqual({ name: "home", page: 1, category: null, tags: [] });
    expect(parseRoute("/", "?q=")).toEqual({ name: "home", page: 1, category: null, tags: [] });
    expect((parseRoute("/", `?q=${"字".repeat(300)}`) as { q: string }).q).toHaveLength(200);
    const withAll = parseRoute("/", `?q=x&page=3&category=${"c".repeat(8)}-cccc-4ccc-8ccc-cccccccccccc&tags=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`);
    expect(withAll).toMatchObject({ q: "x", tags: ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"] });
  });

  it("buildHomePath 有 q 時:q 在前、再來是標籤;頁碼與分類被丟掉(搜尋不分頁、不分類);q 以 URL 編碼;沒有 q 時行為不變", () => {
    expect(buildHomePath({ page: 1, category: null, tags: [], q: "k8s 網路" })).toBe("/?q=k8s%20%E7%B6%B2%E8%B7%AF");
    expect(buildHomePath({ page: 4, category: "cat", tags: ["t1", "t2"], q: "x" })).toBe("/?q=x&tags=t1,t2");
    expect(buildHomePath({ page: 2, category: null, tags: [], q: "  " })).toBe("/?page=2");
    expect(buildHomePath({ page: 2, category: "cat", tags: ["t"] })).toBe("/?category=cat&tags=t&page=2");
    // 往返:建出來的網址再解析會得到同一個 q
    const path = buildHomePath({ page: 1, category: null, tags: [], q: "a&b=c#d?" });
    const [pathname, search] = path.split("?");
    expect((parseRoute(pathname!, `?${search}`) as { q: string }).q).toBe("a&b=c#d?");
  });

  it("/admin → 用量與健康頁(擁有者);帶尾端路徑或其他大小寫 → notFound;查詢參數被忽略", () => {
    expect(parseRoute("/admin", "")).toEqual({ name: "admin" });
    expect(parseRoute("/admin", "?page=3&q=x")).toEqual({ name: "admin" });
    for (const bad of ["/admin/", "/admin/usage", "/Admin", "/administrator"]) expect(parseRoute(bad, "")).toEqual({ name: "notFound" });
    expect(ADMIN_PATH).toBe("/admin");
  });

  it("/manage → 分類與標籤管理頁;帶尾端路徑或其他大小寫 → notFound;查詢參數被忽略", () => {
    expect(parseRoute("/manage", "")).toEqual({ name: "manage" });
    expect(parseRoute("/manage", "?page=3&q=x")).toEqual({ name: "manage" });
    for (const bad of ["/manage/", "/manage/x", "/Manage", "/manager"]) expect(parseRoute(bad, "")).toEqual({ name: "notFound" });
    expect(MANAGE_PATH).toBe("/manage");
  });

  it("/new → 新增文章;/edit/<id> → 編輯(id 會解碼);/edit、/edit/、/edit/x/y → notFound", () => {
    expect(parseRoute("/new", "")).toEqual({ name: "new" });
    expect(parseRoute("/edit/some-id", "")).toEqual({ name: "edit", id: "some-id" });
    expect(parseRoute("/edit/a%20b", "")).toEqual({ name: "edit", id: "a b" });
    expect(parseRoute("/edit/%E0%A4%A", "")).toEqual({ name: "notFound" });
    for (const bad of ["/edit", "/edit/", "/edit/x/y", "/new/x"]) expect(parseRoute(bad, "")).toEqual({ name: "notFound" });
    expect(editPath("a b/c")).toBe("/edit/a%20b%2Fc");
  });

  it("首頁的查詢參數:page、category、tags(逗號分隔、去重);不合法的值被丟棄而不是丟錯", () => {
    expect(parseRoute("/", `?page=3&category=${U1}&tags=${U1},${U2},${U1}`)).toEqual({ name: "home", page: 3, category: U1, tags: [U1, U2] });
    expect(parseRoute("/", "?page=0")).toMatchObject({ page: 1 });
    expect(parseRoute("/", "?page=abc")).toMatchObject({ page: 1 });
    expect(parseRoute("/", "?page=9999")).toMatchObject({ page: 1 });
    expect(parseRoute("/", "?category=nope")).toMatchObject({ category: null });
    expect(parseRoute("/", `?tags=${U1},nope`)).toMatchObject({ tags: [U1] });
  });

  it("標籤最多 10 個(與伺服器一致),多的被丟棄", () => {
    const many = Array.from({ length: 12 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);

    expect((parseRoute("/", `?tags=${many.join(",")}`) as { tags: string[] }).tags).toHaveLength(10);
  });
});

describe("buildHomePath / articlePath", () => {
  it("預設值不寫進網址(/ 就是第 1 頁、無篩選);順序固定", () => {
    expect(buildHomePath({ page: 1, category: null, tags: [] })).toBe("/");
    expect(buildHomePath({ page: 2, category: null, tags: [] })).toBe("/?page=2");
    expect(buildHomePath({ page: 2, category: U1, tags: [U2] })).toBe(`/?category=${U1}&tags=${U2}&page=2`);
  });

  it("parseRoute(buildHomePath(x)) 還原出 x", () => {
    const route = { page: 4, category: U1, tags: [U1, U2] };
    const path = buildHomePath(route);
    const [pathname, search = ""] = path.split("?");

    expect(parseRoute(pathname!, search ? `?${search}` : "")).toEqual({ name: "home", ...route });
  });

  it("articlePath 對 id 做編碼", () => {
    expect(articlePath("abc")).toBe("/a/abc");
    expect(articlePath("a/b c")).toBe("/a/a%2Fb%20c");
  });
});
