import { ApiError, type Api } from "./api.ts";
import { el } from "./dom.ts";
import type { TurnstileRenderer, WidgetHandle } from "./turnstile.ts";

export interface PageDeps {
  api: Api;
  navigate: (path: string) => void;
  /** 沒有注入時,登入頁不會顯示人機驗證(伺服器端仍會強制) */
  renderTurnstile?: TurnstileRenderer;
}

export function renderLoginPage(root: HTMLElement, deps: PageDeps): void {
  const email = el("input", { id: "email", name: "email", type: "email", autocomplete: "username", required: true, maxlength: "254" });
  const password = el("input", { id: "password", name: "password", type: "password", autocomplete: "current-password", required: true, maxlength: "1024" });
  const publicComputer = el("input", { id: "public-computer", name: "publicComputer", type: "checkbox", "aria-describedby": "public-computer-hint" });
  const error = el("p", { id: "login-error", role: "alert", class: "form-error" });
  const submit = el("button", { type: "submit", class: "btn btn-primary" }, "登入");

  const form = el(
    "form",
    { novalidate: false, autocomplete: "on" },
    el("h1", {}, "登入"),
    el("div", { class: "field" }, el("label", { for: "email" }, "電子郵件"), email),
    el("div", { class: "field" }, el("label", { for: "password" }, "密碼"), password),
    el(
      "div",
      { class: "field field-check" },
      publicComputer,
      el("label", { for: "public-computer" }, "這是公用或不安全的電腦"),
      el("p", { id: "public-computer-hint", class: "hint" }, "勾選後不會記住這次登入,並會在短時間內自動登出。"),
    ),
    error,
    submit,
  );

  // 人機驗證:只在伺服器說「這個 IP 現在需要」時才顯示(失敗次數達門檻)。令牌單次使用,所以每次失敗後都要重設。
  let required = false;
  let token: string | null = null;
  let widget: WidgetHandle | null = null;
  let container: HTMLElement | null = null;
  let widgetFailed = false;

  async function showWidget(siteKey: string): Promise<void> {
    if (container || !deps.renderTurnstile) return;
    required = true;
    container = el("div", { id: "turnstile", class: "turnstile" });
    form.insertBefore(container, error);
    try {
      widget = await deps.renderTurnstile(container, siteKey, {
        onToken: (t) => {
          token = t;
          error.textContent = "";
        },
        onExpire: () => {
          token = null;
        },
        onError: () => {
          token = null;
          error.textContent = "人機驗證發生錯誤,請重新驗證";
        },
      });
    } catch {
      widgetFailed = true;
      error.textContent = "人機驗證載入失敗,請重新整理頁面後再試";
    }
  }

  async function refreshChallenge(): Promise<void> {
    let status: { required?: boolean; siteKey?: string } | undefined;
    try {
      status = await deps.api.get<{ required?: boolean; siteKey?: string }>("/api/auth/challenge");
    } catch {
      return; // 查詢失敗:不顯示小工具,是否需要驗證交給伺服器決定
    }
    if (status?.required === true && typeof status.siteKey === "string") await showWidget(status.siteKey);
  }
  void refreshChallenge();

  let pending = false;
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (pending) return;
    if (required && token === null) {
      error.textContent = widgetFailed ? "人機驗證載入失敗,請重新整理頁面後再試" : "請先完成人機驗證";
      return;
    }
    pending = true;
    submit.disabled = true;
    error.textContent = "";
    void (async () => {
      try {
        await deps.api.post(
          "/api/auth/login",
          {
            email: email.value,
            password: password.value,
            publicComputer: publicComputer.checked,
            ...(required && token !== null ? { turnstileToken: token } : {}),
          },
          { unauthorizedIsExpected: true },
        );
        deps.navigate("/"); // 成功:保持停用,等待導向
      } catch (e) {
        error.textContent = e instanceof ApiError ? e.message : "登入失敗,請稍後再試";
        password.value = "";
        password.focus();
        // 令牌已經用掉:作廢並重設小工具;失敗次數可能剛好達到門檻,所以重新詢問是否需要驗證
        token = null;
        widget?.reset();
        await refreshChallenge();
        pending = false;
        submit.disabled = false;
      }
    })();
  });

  root.replaceChildren(el("main", { class: "card" }, form));
}
