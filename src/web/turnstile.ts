// Cloudflare Turnstile 小工具的載入與渲染。前端的小工具本身不保護任何東西(令牌必須由伺服器驗證),
// 這裡只負責把它顯示出來並把令牌交給登入表單。
// - 腳本在需要時才動態載入(只有被要求驗證的登入頁),不放進每個頁面。
// - 動態設定 <script src> 在 Trusted Types 下需要 TrustedScriptURL:以只放行那一個網址的政策建立。
//   (Turnstile 自己內部的 DOM 操作是否相容 Trusted Types,官方文件沒有說明,需在真實瀏覽器實測;
//    不相容時依設計把 require-trusted-types-for 降級為 report-only。)
export const TURNSTILE_SCRIPT_URL = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

export interface TurnstileHandlers {
  onToken(token: string): void;
  onExpire(): void;
  onError(): void;
}
export interface WidgetHandle {
  reset(): void;
  remove(): void;
}
export type TurnstileAction = "login" | "search";
/** action 要與後端驗證時比對的 action 一致(登入 login、搜尋 search);預設 login */
export type TurnstileRenderer = (container: HTMLElement, siteKey: string, handlers: TurnstileHandlers, action?: TurnstileAction) => Promise<WidgetHandle>;

interface TurnstileApi {
  render(container: HTMLElement, options: Record<string, unknown>): string;
  reset(widgetId: string): void;
  remove(widgetId: string): void;
}
interface TrustedTypesLike {
  createPolicy(name: string, options: { createScriptURL: (url: string) => string }): { createScriptURL(url: string): unknown };
}
type TurnstileWindow = Window & { turnstile?: TurnstileApi; trustedTypes?: TrustedTypesLike };

const POLICY_NAME = "kb-turnstile";

export function createTurnstileRenderer(deps: { document: Document; window: Window }): TurnstileRenderer {
  const win = deps.window as TurnstileWindow;
  let loading: Promise<TurnstileApi> | null = null;
  let policy: { createScriptURL(url: string): unknown } | undefined;

  function scriptSource(): unknown {
    if (!win.trustedTypes) return TURNSTILE_SCRIPT_URL;
    policy ??= win.trustedTypes.createPolicy(POLICY_NAME, {
      createScriptURL: (url) => {
        if (url !== TURNSTILE_SCRIPT_URL) throw new Error("不允許的腳本網址");
        return url;
      },
    });
    return policy.createScriptURL(TURNSTILE_SCRIPT_URL);
  }

  function load(): Promise<TurnstileApi> {
    loading ??= new Promise<TurnstileApi>((resolve, reject) => {
      const script = deps.document.createElement("script");
      script.async = true;
      script.defer = true;
      const fail = (message: string) => {
        script.remove();
        loading = null; // 讓下一次可以重試
        reject(new Error(message));
      };
      script.addEventListener("load", () => (win.turnstile ? resolve(win.turnstile) : fail("Turnstile 載入後不可用")));
      script.addEventListener("error", () => fail("Turnstile 腳本載入失敗"));
      try {
        // Trusted Types 下 src 必須是 TrustedScriptURL;型別在此刻意放寬
        (script as unknown as { src: unknown }).src = scriptSource();
      } catch {
        fail("Turnstile 腳本網址被拒絕");
        return;
      }
      deps.document.head.append(script);
    });
    return loading;
  }

  return async (container, siteKey, handlers, action = "login") => {
    if (action !== "login" && action !== "search") throw new Error("不允許的 action");
    const api = await load();
    const widgetId = api.render(container, {
      sitekey: siteKey,
      action,
      callback: (token: string) => handlers.onToken(token),
      "expired-callback": () => handlers.onExpire(),
      "error-callback": () => handlers.onError(),
    });
    return { reset: () => api.reset(widgetId), remove: () => api.remove(widgetId) };
  };
}
