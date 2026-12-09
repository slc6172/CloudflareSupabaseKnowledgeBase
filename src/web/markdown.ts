import DOMPurify from "dompurify";
import { marked } from "marked";

// 文章內容一律經這裡渲染:marked 轉成 HTML → DOMPurify 消毒 → 回傳 DocumentFragment(完全不用 innerHTML)。
// DOMPurify 在支援 Trusted Types 的瀏覽器會自動建立名為 dompurify 的內部政策(依 DOMPurify 官方文件);
// 我們的 CSP 沒有 trusted-types 允許清單,所以不衝突。將來若加入允許清單,必須同時列入 dompurify 與 kb-turnstile。
// 規則:
// - 連結協定只允許 http / https / mailto、站內路徑(/ 開頭但不是 //)與錨點;javascript: / data: / 協定相對網址一律移除 href。
// - 所有連結 rel="noopener noreferrer"。
// - 圖片只允許站內 /api/ 的附件;其他(外部、data:、協定相對)整個 <img> 移除,避免追蹤與外洩。
// - 移除 style 屬性與 <style> / <iframe> / <form> / <svg> 等(內嵌樣式會被 CSP 擋下並產生違規)。
// Trusted Types(DOMPurify 官方文件):未指定 TRUSTED_TYPES_POLICY 時 DOMPurify 會建立內部政策 `dompurify`;CSP 目前只有
// require-trusted-types-for 'script'、沒有 trusted-types 允許清單,所以不衝突。不要傳 TRUSTED_TYPES_POLICY: null——強制 Trusted Types 下
// DOMPurify 解析輸入需要這個政策包裝。將來若加 trusted-types 允許清單,必須同時列入 `dompurify` 與 `kb-turnstile`。
const ALLOWED_URI = /^(?:https?:|mailto:|\/(?!\/)|#)/i;

DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (!(node instanceof Element)) return;
  if (node.tagName === "A") node.setAttribute("rel", "noopener noreferrer");
  if (node.tagName === "IMG" && !(node.getAttribute("src") ?? "").startsWith("/api/")) node.remove();
});

export function renderMarkdownSafe(markdown: string): DocumentFragment {
  const html = marked.parse(markdown, { async: false, gfm: true }) as string;
  const fragment = DOMPurify.sanitize(html, {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_URI_REGEXP: ALLOWED_URI,
    FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select", "iframe", "object", "embed", "svg", "math", "link", "meta", "base"],
    FORBID_ATTR: ["style"],
  });
  // DOMPurify 3.5.1 起,RETURN_DOM_FRAGMENT 的型別含 null(輸入無法解析時,例如格式錯誤的 XHTML;預設的 HTML 模式幾乎不會發生)。
  // fail closed:回空的 fragment——不退回原始 HTML、不讓呼叫端拿到 null 而崩潰。
  return fragment ?? document.createDocumentFragment();
}
