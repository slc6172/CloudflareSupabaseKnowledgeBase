import { el } from "./dom.ts";
import { applyFormat, type FormatKind } from "./markdown-format.ts";

// 自己的 Markdown 編輯器:textarea + 格式工具列 + 編輯 / 預覽切換。
// 為什麼不用 EasyMDE:它沒有 Trusted Types 支援(原始碼有 15 處 innerHTML 賦值,包括每個工具列分隔線與狀態列),
// 而本站 CSP 強制 require-trusted-types-for 'script';官方文件也完全沒提 CSP。原生 textarea 在手機上的輸入體驗也比 CodeMirror 5 好,
// 而且零第三方依賴、能在 jsdom 完整測試。預覽一律由呼叫端注入的 renderPreview 產生(正式環境是 renderMarkdownSafe,回傳經過 DOMPurify 的 DocumentFragment)。
// 要換成別的編輯器時,只需要實作這個檔案匯出的 MarkdownEditor 介面。
export interface MarkdownEditor {
  getValue(): string;
  /** 程式端設定內容(載入文章時):不觸發 onChange */
  setValue(value: string): void;
  focus(): void;
}

const TOOLBAR: Array<[string, FormatKind]> = [
  ["粗體", "bold"],
  ["斜體", "italic"],
  ["標題", "heading"],
  ["引用", "quote"],
  ["清單", "ul"],
  ["編號", "ol"],
  ["程式碼", "code"],
  ["連結", "link"],
];

export function createMarkdownEditor(
  host: HTMLElement,
  options: { initial: string; renderPreview: (markdown: string) => Promise<Node>; onChange?: () => void; inputId?: string; labelledBy?: string },
): MarkdownEditor {
  const input = el("textarea", { class: "md-input", rows: "18", spellcheck: "false", ...(options.inputId ? { id: options.inputId } : {}), ...(options.labelledBy ? { "aria-labelledby": options.labelledBy } : {}) });
  input.value = options.initial;
  const preview = el("div", { class: "md-preview article-body", hidden: true });
  const toolbar = el("div", { class: "md-toolbar", role: "toolbar", "aria-label": "格式" });
  const toolbarButtons = TOOLBAR.map(([label, kind]) => {
    const button = el("button", { type: "button", class: "btn btn-ghost" }, label);
    button.addEventListener("click", () => {
      input.focus();
      const edit = applyFormat(input.value, input.selectionStart ?? 0, input.selectionEnd ?? 0, kind);
      input.value = edit.value;
      input.setSelectionRange(edit.start, edit.end);
      options.onChange?.();
    });
    toolbar.append(button);
    return button;
  });

  const editTab = el("button", { type: "button", class: "btn btn-ghost", "aria-pressed": "true" }, "編輯");
  const previewTab = el("button", { type: "button", class: "btn btn-ghost", "aria-pressed": "false" }, "預覽");
  const tabs = el("div", { class: "md-tabs", role: "group", "aria-label": "檢視" }, editTab, previewTab);

  let generation = 0; // 過期回應守衛:每次切換 +1,晚到的預覽回應不會蓋掉現在的畫面
  function showEdit(): void {
    generation += 1;
    preview.hidden = true;
    preview.replaceChildren();
    input.hidden = false;
    for (const b of toolbarButtons) b.disabled = false;
    editTab.setAttribute("aria-pressed", "true");
    previewTab.setAttribute("aria-pressed", "false");
  }
  function showPreview(): void {
    const mine = ++generation;
    input.hidden = true;
    preview.hidden = false;
    preview.replaceChildren("預覽載入中…");
    for (const b of toolbarButtons) b.disabled = true;
    editTab.setAttribute("aria-pressed", "false");
    previewTab.setAttribute("aria-pressed", "true");
    options.renderPreview(input.value).then(
      (node) => {
        if (mine === generation) preview.replaceChildren(node);
      },
      () => {
        // 固定訊息:不顯示底層錯誤文字
        if (mine === generation) preview.replaceChildren(el("p", { role: "alert", class: "form-error" }, "預覽失敗,請稍後再試"));
      },
    );
  }
  editTab.addEventListener("click", showEdit);
  previewTab.addEventListener("click", showPreview);
  input.addEventListener("input", () => options.onChange?.());

  host.replaceChildren(el("div", { class: "md-editor" }, tabs, toolbar, input, preview));
  return {
    getValue: () => input.value,
    setValue: (value) => {
      input.value = value;
    },
    focus: () => input.focus(),
  };
}
