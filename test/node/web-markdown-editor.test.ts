// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMarkdownEditor } from "../../src/web/markdown-editor.ts";

let host: HTMLElement;
beforeEach(() => {
  document.body.replaceChildren();
  host = document.createElement("div");
  document.body.append(host);
});

const textNode = (t: string) => document.createTextNode(t);
function setup(over: { initial?: string; renderPreview?: (md: string) => Promise<Node>; onChange?: () => void } = {}) {
  const renderPreview = over.renderPreview ?? vi.fn(async (md: string) => textNode(`預覽:${md}`));
  const onChange = over.onChange ?? vi.fn();
  const editor = createMarkdownEditor(host, { initial: over.initial ?? "", renderPreview, onChange, inputId: "content", labelledBy: "content-label" });
  const q = <T extends HTMLElement>(sel: string) => host.querySelector(sel) as T;
  const input = q<HTMLTextAreaElement>("textarea");
  const button = (label: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === label) as HTMLButtonElement;
  return { editor, input, q, button, renderPreview, onChange };
}
const select = (input: HTMLTextAreaElement, start: number, end: number) => {
  input.focus();
  input.setSelectionRange(start, end);
};

describe("編輯器:基本", () => {
  it("一個 textarea(帶 id 與 aria-labelledby)+ 格式工具列 + 編輯 / 預覽切換;初始內容放進 textarea", () => {
    const { input, q } = setup({ initial: "# hi" });
    expect(input.value).toBe("# hi");
    expect(input.id).toBe("content");
    expect(input.getAttribute("aria-labelledby")).toBe("content-label");
    expect(q('[role="toolbar"]').getAttribute("aria-label")).toBe("格式");
    expect([...host.querySelectorAll('[role="toolbar"] button')].map((b) => b.textContent)).toEqual(["粗體", "斜體", "標題", "引用", "清單", "編號", "程式碼", "連結"]);
    for (const b of host.querySelectorAll("button")) expect(b.getAttribute("type")).toBe("button"); // 不會意外送出表單
  });

  it("getValue / setValue;setValue 不觸發 onChange(那是程式在改,不是使用者)", () => {
    const { editor, input, onChange } = setup();
    editor.setValue("新內容");
    expect(input.value).toBe("新內容");
    expect(editor.getValue()).toBe("新內容");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("使用者輸入 → onChange", () => {
    const { input, onChange } = setup();
    input.value = "x";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});

describe("編輯器:工具列套用到目前選取", () => {
  it("粗體:包住選取、更新選取範圍、焦點回到 textarea、觸發 onChange", () => {
    const { input, button, onChange } = setup({ initial: "hello world" });
    select(input, 0, 5);
    button("粗體").focus(); // 真實瀏覽器點按鈕時焦點會移到按鈕上;jsdom 的 click() 不會,所以明確模擬
    expect(document.activeElement).not.toBe(input);
    button("粗體").click();
    expect(input.value).toBe("**hello** world");
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 7]);
    expect(document.activeElement).toBe(input);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["斜體", "_a_"],
    ["標題", "## a"],
    ["引用", "> a"],
    ["清單", "- a"],
    ["編號", "1. a"],
    ["程式碼", "`a`"],
    ["連結", "[a](https://)"],
  ])("%s", (label, expected) => {
    const { input, button } = setup({ initial: "a" });
    select(input, 0, 1);
    button(label).click();
    expect(input.value).toBe(expected);
  });
});

describe("編輯器:預覽", () => {
  it("切到預覽:顯示渲染結果、隱藏 textarea、停用工具列、aria-pressed 反映狀態;切回編輯 → 還原且內容不變", async () => {
    const { input, q, button, editor } = setup({ initial: "**x**" });
    button("預覽").click();
    await vi.waitFor(() => expect(q(".md-preview").textContent).toBe("預覽:**x**"));
    expect(input.hidden).toBe(true);
    expect(q(".md-preview").hidden).toBe(false);
    expect(button("預覽").getAttribute("aria-pressed")).toBe("true");
    expect(button("編輯").getAttribute("aria-pressed")).toBe("false");
    for (const b of host.querySelectorAll<HTMLButtonElement>('[role="toolbar"] button')) expect(b.disabled).toBe(true);

    button("編輯").click();
    expect(input.hidden).toBe(false);
    expect(q(".md-preview").hidden).toBe(true);
    expect(q(".md-preview").childNodes).toHaveLength(0); // 預覽內容被清掉(不留著舊的渲染結果)
    expect(editor.getValue()).toBe("**x**");
    for (const b of host.querySelectorAll<HTMLButtonElement>('[role="toolbar"] button')) expect(b.disabled).toBe(false);
  });

  it("預覽載入期間先顯示「預覽載入中…」", async () => {
    let release: (n: Node) => void = () => {};
    const { q, button } = setup({ renderPreview: () => new Promise<Node>((r) => (release = r)) });
    button("預覽").click();
    expect(q(".md-preview").textContent).toBe("預覽載入中…");
    release(textNode("完成"));
    await vi.waitFor(() => expect(q(".md-preview").textContent).toBe("完成"));
  });

  it("過期回應守衛:預覽 → 編輯 → 再預覽,先發出的慢回應不會蓋掉後來的結果", async () => {
    const releases: Array<(n: Node) => void> = [];
    const { q, button, input } = setup({ initial: "v1", renderPreview: () => new Promise<Node>((r) => releases.push(r)) });
    button("預覽").click();
    button("編輯").click();
    input.value = "v2";
    button("預覽").click();
    releases[1]!(textNode("結果 v2"));
    await vi.waitFor(() => expect(q(".md-preview").textContent).toBe("結果 v2"));
    releases[0]!(textNode("過期 v1"));
    await Promise.resolve();
    await Promise.resolve();
    expect(q(".md-preview").textContent).toBe("結果 v2");
  });

  it("切回編輯後才抵達的預覽回應不會再把預覽區填進內容(預覽區仍是隱藏、且是空的)", async () => {
    let release: (n: Node) => void = () => {};
    const { q, button } = setup({ renderPreview: () => new Promise<Node>((r) => (release = r)) });
    button("預覽").click();
    button("編輯").click();
    release(textNode("遲到"));
    await Promise.resolve();
    await Promise.resolve();
    expect(q(".md-preview").textContent).not.toContain("遲到");
  });

  it("切回編輯後才抵達的「預覽失敗」回應也不會把錯誤訊息填進預覽區", async () => {
    let fail: (e: Error) => void = () => {};
    const { q, button } = setup({ renderPreview: () => new Promise<Node>((_r, rej) => (fail = rej)) });
    button("預覽").click();
    button("編輯").click();
    fail(new Error("遲到的失敗"));
    await Promise.resolve();
    await Promise.resolve();
    expect(q(".md-preview").childNodes).toHaveLength(0);
    expect(q('.md-preview [role="alert"]')).toBeNull();
  });

  it("預覽渲染失敗 → 顯示固定訊息(role=alert),不丟出未處理的錯誤、不洩漏錯誤文字", async () => {
    const { q, button } = setup({ renderPreview: async () => { throw new Error("SECRET-INTERNAL"); } });
    button("預覽").click();
    await vi.waitFor(() => expect(q('.md-preview [role="alert"]')).not.toBeNull());
    expect(q(".md-preview").textContent).toBe("預覽失敗,請稍後再試");
    expect(host.textContent).not.toContain("SECRET-INTERNAL");
  });
});
