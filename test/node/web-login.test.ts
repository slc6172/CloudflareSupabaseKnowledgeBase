// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Api } from "../../src/web/api.ts";
import { renderLoginPage } from "../../src/web/login.ts";

let root: HTMLElement;
beforeEach(() => {
  document.body.replaceChildren();
  root = document.createElement("div");
  document.body.append(root);
});

function setup(post: (...args: never[]) => Promise<unknown> = async () => ({ authenticated: true })) {
  const api: Api = { get: vi.fn() as never, post: vi.fn(post) as never, patch: vi.fn() as never, delete: vi.fn() as never, postForBlob: vi.fn() as never };
  const navigate = vi.fn();
  renderLoginPage(root, { api, navigate });
  const q = <T extends HTMLElement>(sel: string) => root.querySelector(sel) as T;
  const fill = (email: string, password: string, publicComputer = false) => {
    q<HTMLInputElement>("#email").value = email;
    q<HTMLInputElement>("#password").value = password;
    q<HTMLInputElement>("#public-computer").checked = publicComputer;
  };
  const submit = () => q<HTMLFormElement>("form").dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
  const settle = () => new Promise((r) => setTimeout(r, 0));
  return { api, navigate, q, fill, submit, settle };
}

describe("登入頁結構", () => {
  it("有 email / 密碼 / 公用電腦勾選 / 送出;欄位有對應的 label 與正確的 autocomplete / type", () => {
    const { q } = setup();

    expect(q<HTMLInputElement>("#email").type).toBe("email");
    expect(q<HTMLInputElement>("#email").autocomplete).toBe("username");
    expect(q<HTMLInputElement>("#email").required).toBe(true);
    expect(q<HTMLInputElement>("#password").type).toBe("password");
    expect(q<HTMLInputElement>("#password").autocomplete).toBe("current-password");
    expect(q<HTMLInputElement>("#password").required).toBe(true);
    expect(q<HTMLInputElement>("#public-computer").type).toBe("checkbox");
    expect(root.querySelector('label[for="email"]')?.textContent).toBeTruthy();
    expect(root.querySelector('label[for="password"]')?.textContent).toBeTruthy();
    expect(root.querySelector('label[for="public-computer"]')?.textContent).toContain("公用或不安全的電腦");
    expect(q<HTMLButtonElement>('button[type="submit"]')).toBeTruthy();
  });

  it("勾選公用電腦的說明文字講清楚後果(30 分鐘後自動登出、不會記住登入)", () => {
    const { q } = setup();

    expect(q("#public-computer-hint").textContent).toMatch(/自動登出|不會記住/);
  });
});

describe("登入流程", () => {
  it("送出 → POST /api/auth/login,payload 只有 email / password / publicComputer;成功後導向首頁", async () => {
    const { api, navigate, fill, submit, settle } = setup();
    fill("owner@example.com", "pa55word");

    submit();
    await settle();

    expect(api.post).toHaveBeenCalledWith(
      "/api/auth/login",
      { email: "owner@example.com", password: "pa55word", publicComputer: false },
      { unauthorizedIsExpected: true },
    );
    expect(navigate).toHaveBeenCalledWith("/");
  });

  it("勾選公用電腦 → publicComputer: true", async () => {
    const { api, fill, submit, settle } = setup();
    fill("owner@example.com", "pa55word", true);

    submit();
    await settle();

    expect((api.post as ReturnType<typeof vi.fn>).mock.calls[0]![1]).toMatchObject({ publicComputer: true });
  });

  it("登入失敗 → 在 role=alert 顯示訊息、清掉密碼並把焦點放回密碼欄、保留 email、不導向", async () => {
    const { navigate, q, fill, submit, settle } = setup(async () => {
      throw new ApiError(401, "invalid_credentials", "電子郵件或密碼錯誤");
    });
    fill("owner@example.com", "wrong");

    submit();
    await settle();

    expect(q('[role="alert"]').textContent).toBe("電子郵件或密碼錯誤");
    expect(q<HTMLInputElement>("#password").value).toBe("");
    expect(q<HTMLInputElement>("#email").value).toBe("owner@example.com");
    expect(document.activeElement).toBe(q("#password"));
    expect(navigate).not.toHaveBeenCalled();
    expect(q<HTMLButtonElement>('button[type="submit"]').disabled).toBe(false);
  });

  it("網路失敗或服務不可用 → 顯示該錯誤的訊息,不導向", async () => {
    const { navigate, q, fill, submit, settle } = setup(async () => {
      throw new ApiError(0, "network_error", "網路連線失敗,請檢查連線後再試");
    });
    fill("owner@example.com", "x");

    submit();
    await settle();

    expect(q('[role="alert"]').textContent).toContain("網路連線失敗");
    expect(navigate).not.toHaveBeenCalled();
  });

  it("送出期間按鈕停用、連點不會重複送出", async () => {
    let release: () => void = () => {};
    const { api, q, fill, submit, settle } = setup(
      () => new Promise((resolve) => (release = () => resolve({ authenticated: true }))) as never,
    );
    fill("owner@example.com", "x");

    submit();
    submit();
    submit();
    expect(q<HTMLButtonElement>('button[type="submit"]').disabled).toBe(true);
    expect(api.post).toHaveBeenCalledTimes(1);
    release();
    await settle();
  });

  it("錯誤訊息一律以純文字呈現:含 HTML 的訊息不會變成元素(不使用 innerHTML)", async () => {
    const { q, fill, submit, settle } = setup(async () => {
      throw new ApiError(400, "bad_request", '<img src=x onerror="alert(1)">');
    });
    fill("owner@example.com", "x");

    submit();
    await settle();

    expect(q('[role="alert"]').textContent).toBe('<img src=x onerror="alert(1)">');
    expect(root.querySelector("img")).toBeNull();
  });

  it("再次送出時,舊的錯誤訊息會先被清掉", async () => {
    let fail = true;
    const { q, fill, submit, settle } = setup(async () => {
      if (fail) throw new ApiError(401, "invalid_credentials", "電子郵件或密碼錯誤");
      return { authenticated: true };
    });
    fill("owner@example.com", "x");
    submit();
    await settle();
    expect(q('[role="alert"]').textContent).toBeTruthy();

    fail = false;
    fill("owner@example.com", "right");
    submit();
    await settle();

    expect(q('[role="alert"]').textContent).toBe("");
  });
});
