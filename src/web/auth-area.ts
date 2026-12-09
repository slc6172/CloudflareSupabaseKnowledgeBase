import { el } from "./dom.ts";
import type { PageDeps } from "./login.ts";

interface SessionInfo {
  authenticated: boolean;
  mode?: "default" | "short";
}

// header 的登入狀態:未登入 → 前往登入;已登入 → 登出按鈕(公用電腦模式會註明);查不到 → 明說「無法確認」,不假裝。
// 回傳的 Promise 在查詢完成後 resolve,值是「是否已登入」(查不到 → false);app 用它決定要不要顯示擁有者專用的連結。
export async function renderAuthArea(area: HTMLElement, deps: Pick<PageDeps, "api" | "navigate">): Promise<boolean> {
  area.textContent = "確認登入狀態…";
  let session: SessionInfo;
  try {
    session = await deps.api.get<SessionInfo>("/api/session");
  } catch {
    area.textContent = "無法確認登入狀態";
    return false;
  }
  if (!session.authenticated) {
    area.replaceChildren("尚未登入。", el("a", { href: "/login" }, "前往登入"));
    return false;
  }
  const logout = el("button", { id: "logout", type: "button", class: "btn btn-ghost" }, "登出");
  logout.addEventListener("click", () => {
    logout.disabled = true;
    void (async () => {
      try {
        await deps.api.post("/api/auth/logout", {}, { unauthorizedIsExpected: true });
      } catch {
        // 伺服器端一定會清 cookie;失敗也要離開畫面,不能讓使用者卡住
      } finally {
        deps.navigate("/login");
      }
    })();
  });
  area.replaceChildren(`已登入${session.mode === "short" ? "(公用電腦模式)" : ""} `, el("a", { id: "new-article", href: "/new", "data-link": true }, "新增文章"), " ", el("a", { id: "manage-link", href: "/manage", "data-link": true }, "管理"), " ", el("a", { id: "admin-link", href: "/admin", "data-link": true }, "用量"), " ", logout);
  return true;
}
