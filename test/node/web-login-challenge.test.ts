// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Api } from "../../src/web/api.ts";
import { renderLoginPage } from "../../src/web/login.ts";
import type { TurnstileHandlers, TurnstileRenderer } from "../../src/web/turnstile.ts";

let root: HTMLElement;
beforeEach(() => {
  document.body.replaceChildren();
  root = document.createElement("div");
  document.body.append(root);
});

type Challenge = { required: boolean; siteKey?: string } | Error;
interface Rendered {
  container: HTMLElement;
  siteKey: string;
  handlers: TurnstileHandlers;
  handle: { reset: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> };
}

function setup(options: { challenges?: Challenge[]; post?: (...args: never[]) => Promise<unknown>; rendererFails?: boolean } = {}) {
  const challenges = [...(options.challenges ?? [{ required: false }])];
  const rendered: Rendered[] = [];
  const get = vi.fn(async (path: string) => {
    if (path !== "/api/auth/challenge") throw new Error(`unexpected GET ${path}`);
    const next = challenges.length > 1 ? challenges.shift()! : challenges[0]!;
    if (next instanceof Error) throw next;
    return next;
  });
  const post = vi.fn(options.post ?? (async () => ({ authenticated: true })));
  const api = { get, post } as unknown as Api;
  const renderTurnstile: TurnstileRenderer = vi.fn(async (container, siteKey, handlers) => {
    if (options.rendererFails) throw new Error("script failed");
    const handle = { reset: vi.fn(), remove: vi.fn() };
    rendered.push({ container, siteKey, handlers, handle });
    return handle;
  });
  const navigate = vi.fn();
  renderLoginPage(root, { api, navigate, renderTurnstile });
  const q = <T extends HTMLElement>(sel: string) => root.querySelector(sel) as T | null;
  const settle = () => new Promise((r) => setTimeout(r, 0));
  const fill = () => {
    q<HTMLInputElement>("#email")!.value = "owner@example.com";
    q<HTMLInputElement>("#password")!.value = "pa55word";
  };
  const submit = () => q<HTMLFormElement>("form")!.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
  return { api, get, post, navigate, rendered, renderTurnstile, q, settle, fill, submit };
}
const payloadOf = (post: ReturnType<typeof vi.fn>, call = 0) => post.mock.calls[call]![1] as Record<string, unknown>;

describe("登入頁的人機驗證", () => {
  it("載入時詢問 /api/auth/challenge;不需要 → 不顯示小工具、不載入 Turnstile、送出的內容沒有 turnstileToken", async () => {
    const { get, renderTurnstile, q, settle, fill, submit, post } = setup({ challenges: [{ required: false }] });
    await settle();

    expect(get).toHaveBeenCalledWith("/api/auth/challenge");
    expect(q("#turnstile")).toBeNull();
    expect(renderTurnstile).not.toHaveBeenCalled();
    fill();
    submit();
    await settle();
    expect(payloadOf(post)).not.toHaveProperty("turnstileToken");
  });

  it("需要 → 在表單內顯示小工具容器,以伺服器給的 site key 渲染", async () => {
    const { rendered, q, settle } = setup({ challenges: [{ required: true, siteKey: "site-xyz" }] });
    await settle();

    expect(q("#turnstile")).toBeTruthy();
    expect(q("form")!.contains(q("#turnstile"))).toBe(true);
    expect(rendered).toHaveLength(1);
    expect(rendered[0]!.siteKey).toBe("site-xyz");
    expect(rendered[0]!.container).toBe(q("#turnstile"));
  });

  it("需要驗證但還沒取得令牌 → 不送出請求,提示先完成驗證(伺服器端仍會強制,這裡只是不浪費一次請求)", async () => {
    const { post, q, settle, fill, submit } = setup({ challenges: [{ required: true, siteKey: "k" }] });
    await settle();
    fill();

    submit();
    await settle();

    expect(post).not.toHaveBeenCalled();
    expect(q('[role="alert"]')!.textContent).toMatch(/驗證/);
  });

  it("取得令牌後送出:payload 帶 turnstileToken", async () => {
    const { post, rendered, settle, fill, submit, navigate } = setup({ challenges: [{ required: true, siteKey: "k" }] });
    await settle();
    rendered[0]!.handlers.onToken("tok-123");
    fill();

    submit();
    await settle();

    expect(payloadOf(post)).toMatchObject({ email: "owner@example.com", password: "pa55word", turnstileToken: "tok-123" });
    expect(navigate).toHaveBeenCalledWith("/");
  });

  it("令牌過期或小工具出錯 → 令牌被清掉,必須重新驗證才能送出", async () => {
    const { post, rendered, q, settle, fill, submit } = setup({ challenges: [{ required: true, siteKey: "k" }] });
    await settle();
    fill();

    rendered[0]!.handlers.onToken("tok-1");
    rendered[0]!.handlers.onExpire();
    submit();
    await settle();
    expect(post).not.toHaveBeenCalled();

    rendered[0]!.handlers.onToken("tok-2");
    rendered[0]!.handlers.onError();
    submit();
    await settle();
    expect(post).not.toHaveBeenCalled();
    expect(q('[role="alert"]')!.textContent).toBeTruthy();
  });

  it("登入失敗後:小工具重設、令牌作廢(令牌單次使用),下一次送出必須重新驗證", async () => {
    const { post, rendered, settle, fill, submit } = setup({
      challenges: [{ required: true, siteKey: "k" }],
      post: async () => {
        throw new ApiError(401, "invalid_credentials", "電子郵件或密碼錯誤");
      },
    });
    await settle();
    rendered[0]!.handlers.onToken("tok-1");
    fill();

    submit();
    await settle();
    expect(post).toHaveBeenCalledTimes(1);
    expect(rendered[0]!.handle.reset).toHaveBeenCalledTimes(1);

    fill();
    submit();
    await settle();
    expect(post).toHaveBeenCalledTimes(1); // 沒有新令牌 → 不會再送
  });

  it("失敗後仍然需要驗證 → 沿用同一個小工具(只重設),畫面上不會長出第二個", async () => {
    const { rendered, q, settle, fill, submit } = setup({
      challenges: [{ required: true, siteKey: "k" }],
      post: async () => {
        throw new ApiError(401, "invalid_credentials", "電子郵件或密碼錯誤");
      },
    });
    await settle();
    rendered[0]!.handlers.onToken("tok-1");
    fill();

    submit();
    await settle();
    rendered[0]!.handlers.onToken("tok-2");
    fill();
    submit();
    await settle();

    expect(rendered).toHaveLength(1);
    expect(root.querySelectorAll("#turnstile")).toHaveLength(1);
    expect(q("form")!.querySelectorAll("#turnstile")).toHaveLength(1);
  });

  it("原本不需要,失敗後伺服器說需要了 → 失敗後重新詢問並顯示小工具", async () => {
    const { rendered, q, settle, fill, submit } = setup({
      challenges: [{ required: false }, { required: true, siteKey: "k2" }],
      post: async () => {
        throw new ApiError(401, "invalid_credentials", "電子郵件或密碼錯誤");
      },
    });
    await settle();
    expect(q("#turnstile")).toBeNull();
    fill();

    submit();
    await settle();

    expect(q("#turnstile")).toBeTruthy();
    expect(rendered).toHaveLength(1);
    expect(rendered[0]!.siteKey).toBe("k2");
    expect(q('[role="alert"]')!.textContent).toBe("電子郵件或密碼錯誤");
  });

  it.each(["challenge_required", "challenge_failed"])("伺服器回 %s → 顯示該訊息,並確保小工具存在", async (code) => {
    const { rendered, q, settle, fill, submit } = setup({
      challenges: [{ required: false }, { required: true, siteKey: "k" }],
      post: async () => {
        throw new ApiError(401, code, "請完成人機驗證(伺服器訊息)");
      },
    });
    await settle();
    fill();

    submit();
    await settle();

    expect(q('[role="alert"]')!.textContent).toBe("請完成人機驗證(伺服器訊息)");
    expect(q("#turnstile")).toBeTruthy();
    expect(rendered).toHaveLength(1);
  });

  it("Turnstile 腳本載入失敗 → 顯示明確訊息,而且仍然不送出(fail closed;伺服器端也會擋)", async () => {
    const { post, q, settle, fill, submit } = setup({ challenges: [{ required: true, siteKey: "k" }], rendererFails: true });
    await settle();
    fill();

    submit();
    await settle();

    expect(q('[role="alert"]')!.textContent).toMatch(/載入|驗證/);
    expect(post).not.toHaveBeenCalled();
  });

  it("查詢 challenge 失敗(網路)→ 不顯示小工具,登入照常嘗試(是否需要驗證由伺服器決定)", async () => {
    const { post, q, settle, fill, submit } = setup({ challenges: [new ApiError(0, "network_error", "x")] });
    await settle();
    fill();

    submit();
    await settle();

    expect(q("#turnstile")).toBeNull();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("沒有注入 renderTurnstile 時(舊的呼叫方式)也能正常登入,不會因為缺少它而壞掉", async () => {
    document.body.replaceChildren((root = document.createElement("div")));
    const api = { get: vi.fn(async () => ({ required: false })), post: vi.fn(async () => ({ authenticated: true })) } as unknown as Api;
    const navigate = vi.fn();
    renderLoginPage(root, { api, navigate });
    await new Promise((r) => setTimeout(r, 0));
    (root.querySelector("#email") as HTMLInputElement).value = "a@b.c";
    (root.querySelector("#password") as HTMLInputElement).value = "x";

    root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    await new Promise((r) => setTimeout(r, 0));

    expect(navigate).toHaveBeenCalledWith("/");
  });
});
