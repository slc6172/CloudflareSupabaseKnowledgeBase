// @vitest-environment jsdom
import DOMPurify from "dompurify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderMarkdownSafe } from "../../src/web/markdown.ts";

const render = (md: string) => {
  const host = document.createElement("div");
  host.append(renderMarkdownSafe(md));
  return host;
};

describe("結構保留", () => {
  it("標題、段落、清單、程式碼、引用、表格、連結都能渲染", () => {
    const host = render("# 標題\n\n段落 **粗體** 與 `code`\n\n- 一\n- 二\n\n> 引用\n\n```js\nconst a = 1;\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n");

    expect(host.querySelector("h1")?.textContent).toBe("標題");
    expect(host.querySelector("strong")?.textContent).toBe("粗體");
    expect(host.querySelectorAll("li")).toHaveLength(2);
    expect(host.querySelector("blockquote")).toBeTruthy();
    expect(host.querySelector("pre code")?.textContent).toContain("const a = 1;");
    expect(host.querySelector("table td")?.textContent).toBe("1");
  });

  it("回傳的是 DocumentFragment;純文字中的 < 與 & 保持為文字", () => {
    expect(renderMarkdownSafe("x")).toBeInstanceOf(DocumentFragment);
    expect(render("1 < 2 & 3 > 2").textContent).toContain("1 < 2 & 3 > 2");
  });

  it("10 萬字的文章可以在合理時間內渲染", () => {
    const start = Date.now();
    render("段落內容 **粗體** 與一些文字。\n\n".repeat(4000));

    expect(Date.now() - start).toBeLessThan(5000);
  });
});

describe("XSS 防護", () => {
  it("<script>、事件處理屬性、<style>、<iframe>、<form>、<svg>、<object> 全部移除", () => {
    const host = render(
      '<script>alert(1)</script><p onclick="alert(1)">x</p><style>p{}</style><iframe src="https://evil.example"></iframe><form action="/x"><input></form><svg onload="alert(1)"></svg><object data="x"></object>\n',
    );

    for (const tag of ["script", "style", "iframe", "form", "input", "svg", "object"]) expect(host.querySelector(tag)).toBeNull();
    expect(host.querySelector("p")?.hasAttribute("onclick")).toBe(false);
  });

  it("程式碼區塊裡的 <script> 只是文字,不會變成元素", () => {
    const host = render("```html\n<script>alert(1)</script>\n```\n");

    expect(host.querySelector("script")).toBeNull();
    expect(host.querySelector("code")?.textContent).toContain("<script>alert(1)</script>");
  });

  it("style 屬性被移除(內嵌樣式會被 CSP 擋下並產生違規)", () => {
    expect(render('<p style="color:red">x</p>').querySelector("p")?.hasAttribute("style")).toBe(false);
  });

  it.each([
    ["javascript:", "[x](javascript:alert(1))"],
    ["data:", "[x](data:text/html,<script>alert(1)</script>)"],
    ["協定相對網址 //", "[x](//evil.example/path)"],
    ["vbscript:", "[x](vbscript:msgbox(1))"],
  ])("連結協定 %s → href 被移除", (_name, md) => {
    const a = render(md).querySelector("a");

    expect(a?.hasAttribute("href") ?? false).toBe(false);
  });

  it.each([
    ["https", "https://example.com/p"],
    ["http", "http://example.com/p"],
    ["mailto", "mailto:a@example.com"],
    ["站內路徑", "/a/123"],
    ["錨點", "#section"],
  ])("允許的連結 %s 保留 href", (_name, href) => {
    expect(render(`[x](${href})`).querySelector("a")?.getAttribute("href")).toBe(href);
  });

  it("所有連結都帶 rel=noopener noreferrer", () => {
    for (const a of render("[a](https://a.example) [b](/a/1) <a href=\"https://c.example\">c</a>").querySelectorAll("a")) {
      expect(a.getAttribute("rel")).toBe("noopener noreferrer");
    }
  });
});

describe("圖片:外部圖片一律移除(只有站內 /api/ 的附件圖片可以)", () => {
  it.each([
    ["外部 https", "![x](https://evil.example/x.png)"],
    ["data:", "![x](data:image/png;base64,AAAA)"],
    ["協定相對", "![x](//evil.example/x.png)"],
    ["站內但不是 /api/", "![x](/other/x.png)"],
  ])("%s → 整個 <img> 被移除", (_name, md) => {
    expect(render(md).querySelector("img")).toBeNull();
  });

  it("站內 /api/ 圖片保留;img 上的 onerror 之類屬性被移除", () => {
    const img = render('<img src="/api/attachments/abc/content" alt="圖" onerror="alert(1)">').querySelector("img");

    expect(img?.getAttribute("src")).toBe("/api/attachments/abc/content");
    expect(img?.hasAttribute("onerror")).toBe(false);
  });
});

describe("DOMPurify 回 null 時 fail closed(3.5.1 起 RETURN_DOM_FRAGMENT 的型別含 null)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("DOMPurify 無法處理輸入而回 null → 回傳空的 DocumentFragment:不拋錯、不是 null、更不會退回原始 HTML", () => {
    vi.spyOn(DOMPurify, "sanitize").mockReturnValue(null as never);

    const fragment = renderMarkdownSafe("# 標題\n\n<img src=x onerror=alert(1)>");

    expect(fragment).toBeInstanceOf(DocumentFragment);
    expect(fragment.childNodes).toHaveLength(0);
  });
});
