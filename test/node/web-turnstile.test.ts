// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TURNSTILE_SCRIPT_URL, createTurnstileRenderer } from "../../src/web/turnstile.ts";

interface FakeTurnstile {
  render: ReturnType<typeof vi.fn>;
  reset: ReturnType<typeof vi.fn>;
  remove: ReturnType<typeof vi.fn>;
}
const fakeApi = (): FakeTurnstile => ({ render: vi.fn(() => "widget-1"), reset: vi.fn(), remove: vi.fn() });

let win: Window & { turnstile?: FakeTurnstile; trustedTypes?: unknown };
let container: HTMLElement;
beforeEach(() => {
  document.head.replaceChildren();
  document.body.replaceChildren();
  container = document.createElement("div");
  document.body.append(container);
  win = window as typeof win;
  delete win.turnstile;
  delete win.trustedTypes;
});

const scripts = () => [...document.querySelectorAll("script")];
/** 模擬外部腳本載入完成:定義 window.turnstile 並觸發 load */
function finishLoad(api = fakeApi()) {
  win.turnstile = api;
  scripts().at(-1)!.dispatchEvent(new Event("load"));
  return api;
}

describe("腳本載入", () => {
  it("動態插入一個 <script>:網址固定、async / defer、explicit 渲染模式;載入完成後 resolve", async () => {
    const render = createTurnstileRenderer({ document, window: win });

    const pending = render(container, "site-key", { onToken: vi.fn(), onExpire: vi.fn(), onError: vi.fn() });
    expect(scripts()).toHaveLength(1);
    expect(scripts()[0]!.getAttribute("src")).toBe(TURNSTILE_SCRIPT_URL);
    expect(TURNSTILE_SCRIPT_URL).toBe("https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit");
    expect(scripts()[0]!.async).toBe(true);
    expect(scripts()[0]!.defer).toBe(true);
    finishLoad();

    await expect(pending).resolves.toBeDefined();
  });

  it("多次渲染只載入一次腳本", async () => {
    const render = createTurnstileRenderer({ document, window: win });
    const handlers = { onToken: vi.fn(), onExpire: vi.fn(), onError: vi.fn() };

    const first = render(container, "k", handlers);
    const second = render(document.createElement("div"), "k", handlers);
    finishLoad();
    await Promise.all([first, second]);

    expect(scripts()).toHaveLength(1);
  });

  it("腳本載入失敗 → 拒絕,並移除失敗的 <script>,下一次可以重試", async () => {
    const render = createTurnstileRenderer({ document, window: win });
    const handlers = { onToken: vi.fn(), onExpire: vi.fn(), onError: vi.fn() };

    const failed = render(container, "k", handlers);
    scripts()[0]!.dispatchEvent(new Event("error"));
    await expect(failed).rejects.toThrow();
    expect(scripts()).toHaveLength(0);

    const retry = render(container, "k", handlers);
    expect(scripts()).toHaveLength(1);
    finishLoad();
    await expect(retry).resolves.toBeDefined();
  });

  it("Trusted Types:有支援時以政策建立腳本網址,政策只放行那一個網址(其他網址一律丟錯)", async () => {
    const policies: Array<{ name: string; options: { createScriptURL: (url: string) => string } }> = [];
    win.trustedTypes = {
      createPolicy: (name: string, options: { createScriptURL: (url: string) => string }) => {
        policies.push({ name, options });
        return { createScriptURL: (url: string) => options.createScriptURL(url) };
      },
    };
    const render = createTurnstileRenderer({ document, window: win });

    const pending = render(container, "k", { onToken: vi.fn(), onExpire: vi.fn(), onError: vi.fn() });
    finishLoad();
    await pending;

    expect(policies).toHaveLength(1);
    expect(policies[0]!.options.createScriptURL(TURNSTILE_SCRIPT_URL)).toBe(TURNSTILE_SCRIPT_URL);
    expect(() => policies[0]!.options.createScriptURL("https://evil.example/x.js")).toThrow();
    expect(() => policies[0]!.options.createScriptURL("https://challenges.cloudflare.com/turnstile/v0/other.js")).toThrow();
  });
});

describe("小工具渲染", () => {
  it("可指定 action(搜尋用 search);沒指定就是 login;只接受 login / search", async () => {
    const render = createTurnstileRenderer({ document, window: win });
    const pending = render(container, "k", { onToken: vi.fn(), onExpire: vi.fn(), onError: vi.fn() }, "search");
    const api = finishLoad();
    await pending;
    expect(api.render.mock.calls[0]![1]).toMatchObject({ action: "search" });
    await expect(render(container, "k", { onToken: vi.fn(), onExpire: vi.fn(), onError: vi.fn() }, "evil" as never)).rejects.toThrow();
  });

  it("以 site key、action: login 與三個回呼渲染;回呼把令牌 / 過期 / 錯誤轉給呼叫端", async () => {
    const render = createTurnstileRenderer({ document, window: win });
    const handlers = { onToken: vi.fn(), onExpire: vi.fn(), onError: vi.fn() };

    const pending = render(container, "my-site-key", handlers);
    const api = finishLoad();
    await pending;

    expect(api.render).toHaveBeenCalledTimes(1);
    const [target, options] = api.render.mock.calls[0]!;
    expect(target).toBe(container);
    expect(options).toMatchObject({ sitekey: "my-site-key", action: "login" });
    options.callback("token-abc");
    options["expired-callback"]();
    options["error-callback"]();
    expect(handlers.onToken).toHaveBeenCalledWith("token-abc");
    expect(handlers.onExpire).toHaveBeenCalledTimes(1);
    expect(handlers.onError).toHaveBeenCalledTimes(1);
  });

  it("handle.reset() 重設這個小工具(令牌單次使用,每次失敗後都要重設);handle.remove() 移除它", async () => {
    const render = createTurnstileRenderer({ document, window: win });
    const pending = render(container, "k", { onToken: vi.fn(), onExpire: vi.fn(), onError: vi.fn() });
    const api = finishLoad();
    const handle = await pending;

    handle.reset();
    handle.remove();

    expect(api.reset).toHaveBeenCalledWith("widget-1");
    expect(api.remove).toHaveBeenCalledWith("widget-1");
  });

  it("腳本載入完成但 window.turnstile 不存在 → 拒絕(不假裝成功)", async () => {
    const render = createTurnstileRenderer({ document, window: win });

    const pending = render(container, "k", { onToken: vi.fn(), onExpire: vi.fn(), onError: vi.fn() });
    scripts()[0]!.dispatchEvent(new Event("load")); // 沒有定義 window.turnstile

    await expect(pending).rejects.toThrow();
  });
});
