// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Api } from "../../src/web/api.ts";
import { renderAuthArea } from "../../src/web/auth-area.ts";

let area: HTMLElement;
beforeEach(() => {
  document.body.replaceChildren();
  area = document.createElement("div");
  area.id = "auth";
  document.body.append(area);
});

function setup(session: unknown, post: (...args: never[]) => Promise<unknown> = async () => ({ authenticated: false })) {
  const api = {
    get: vi.fn(async () => {
      if (session instanceof Error) throw session;
      return session;
    }),
    post: vi.fn(post),
  } as unknown as Api;
  const navigate = vi.fn();
  const done = renderAuthArea(area, { api, navigate });
  const q = <T extends HTMLElement>(sel: string) => area.querySelector(sel) as T | null;
  return { api, navigate, q, done };
}
const authed = (mode = "default") => ({ authenticated: true, expiresAt: "2030-01-01T00:00:00.000Z", mode });

describe("renderAuthArea", () => {
  it("未登入 → 「尚未登入」與指向 /login 的連結,沒有登出按鈕", async () => {
    const { q, done } = setup({ authenticated: false });
    await done;

    expect(area.textContent).toContain("尚未登入");
    expect(q<HTMLAnchorElement>('a[href="/login"]')).toBeTruthy();
    expect(q("#logout")).toBeNull();
  });

  it("已登入 → 「已登入」與登出按鈕;公用電腦模式會註明", async () => {
    const normal = setup(authed());
    await normal.done;
    expect(area.textContent).toContain("已登入");
    expect(area.textContent).not.toContain("公用電腦");
    expect(normal.q("#logout")).toBeTruthy();

    area.replaceChildren();
    const short = setup(authed("short"));
    await short.done;
    expect(area.textContent).toContain("公用電腦模式");
  });

  it("按登出 → POST /api/auth/logout,完成後導向 /login;請求失敗也導向(伺服器端一定會清 cookie,不能讓使用者卡住)", async () => {
    const ok = setup(authed());
    await ok.done;
    ok.q<HTMLButtonElement>("#logout")!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(ok.api.post).toHaveBeenCalledWith("/api/auth/logout", {}, { unauthorizedIsExpected: true });
    expect(ok.navigate).toHaveBeenCalledWith("/login");

    area.replaceChildren();
    const failing = setup(authed(), async () => {
      throw new ApiError(0, "network_error", "x");
    });
    await failing.done;
    failing.q<HTMLButtonElement>("#logout")!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(failing.navigate).toHaveBeenCalledWith("/login");
  });

  it("無法取得工作階段 → 「無法確認登入狀態」,不假裝已登入或未登入", async () => {
    const { q, done } = setup(new ApiError(0, "network_error", "x"));
    await done;

    expect(area.textContent).toContain("無法確認登入狀態");
    expect(q("#logout")).toBeNull();
  });
  it("已登入:header 有「新增文章」連結(站內導覽,指向 /new);未登入沒有;回傳值是「是否已登入」", async () => {
    const authedCase = setup(authed());
    expect(await authedCase.done).toBe(true);
    const link = authedCase.q<HTMLAnchorElement>("a#new-article");
    expect(link!.getAttribute("href")).toBe("/new");
    expect(link!.hasAttribute("data-link")).toBe(true);
    expect(link!.textContent).toBe("新增文章");

    const anonymousCase = setup({ authenticated: false });
    expect(await anonymousCase.done).toBe(false);
    expect(anonymousCase.q("a#new-article")).toBeNull();

    const failedCase = setup(new ApiError(500, "x", "x"));
    expect(await failedCase.done).toBe(false);
  });
  it("已登入:header 有「用量」連結(站內導覽,指向 /admin),在「管理」之後;未登入或查不到都沒有", async () => {
    const authedCase = setup(authed());
    await authedCase.done;
    const link = authedCase.q<HTMLAnchorElement>("a#admin-link");
    expect(link!.getAttribute("href")).toBe("/admin");
    expect(link!.hasAttribute("data-link")).toBe(true);
    expect(link!.textContent).toBe("用量");
    const order = [...area.querySelectorAll("a")].map((a) => a.id);
    expect(order.indexOf("admin-link")).toBeGreaterThan(order.indexOf("manage-link"));

    const anonymousCase = setup({ authenticated: false });
    await anonymousCase.done;
    expect(anonymousCase.q("a#admin-link")).toBeNull();
    const failedCase = setup(new ApiError(500, "x", "x"));
    await failedCase.done;
    expect(failedCase.q("a#admin-link")).toBeNull();
  });

  it("已登入:header 有「管理」連結(站內導覽,指向 /manage),在「新增文章」之後;未登入或查不到都沒有", async () => {
    const authedCase = setup(authed());
    await authedCase.done;
    const link = authedCase.q<HTMLAnchorElement>("a#manage-link");
    expect(link!.getAttribute("href")).toBe("/manage");
    expect(link!.hasAttribute("data-link")).toBe(true);
    expect(link!.textContent).toBe("管理");
    const order = [...area.querySelectorAll("a")].map((a) => a.id);
    expect(order.indexOf("manage-link")).toBeGreaterThan(order.indexOf("new-article"));

    const anonymousCase = setup({ authenticated: false });
    await anonymousCase.done;
    expect(anonymousCase.q("a#manage-link")).toBeNull();
    const failedCase = setup(new ApiError(500, "x", "x"));
    await failedCase.done;
    expect(failedCase.q("a#manage-link")).toBeNull();
  });
});
