// 編輯器工具列的格式化:純函式(文字、選取起訖、種類)→ 新文字與新的選取範圍,不碰 DOM,所以能完整單元測試。
// 全部都是「切換」:已經套用的格式再按一次就還原。選取範圍超出或顛倒時先修正,不丟錯。
export type FormatKind = "bold" | "italic" | "code" | "link" | "heading" | "quote" | "ul" | "ol";
export interface Edit {
  value: string;
  start: number;
  end: number;
}

const clamp = (n: number, max: number) => Math.min(Math.max(n, 0), max);

// 行內:用標記包住選取;已經被包住就拆掉;沒有選取就插入佔位文字並選取它
function wrap(value: string, start: number, end: number, mark: string, placeholder: string): Edit {
  if (start === end) {
    return { value: value.slice(0, start) + mark + placeholder + mark + value.slice(end), start: start + mark.length, end: start + mark.length + placeholder.length };
  }
  if (value.slice(start - mark.length, start) === mark && value.slice(end, end + mark.length) === mark) {
    return { value: value.slice(0, start - mark.length) + value.slice(start, end) + value.slice(end + mark.length), start: start - mark.length, end: end - mark.length };
  }
  return { value: value.slice(0, start) + mark + value.slice(start, end) + mark + value.slice(end), start: start + mark.length, end: end + mark.length };
}

const PREFIX: Record<"heading" | "quote" | "ul" | "ol", { has: RegExp; add: (index: number) => string }> = {
  heading: { has: /^## /, add: () => "## " },
  quote: { has: /^> /, add: () => "> " },
  ul: { has: /^- /, add: () => "- " },
  ol: { has: /^\d+\. /, add: (index) => `${index}. ` },
};
const STRIP: Record<"heading" | "quote" | "ul" | "ol", RegExp> = { heading: /^#{1,6} /, quote: /^> /, ul: /^- /, ol: /^\d+\. / };

// 行首:處理選取觸及的所有行;全部(非空白)行都已有該格式 → 還原,否則補齊;空白行不加前綴(整段都是空白行時照加)
function linePrefix(value: string, start: number, end: number, kind: "heading" | "quote" | "ul" | "ol"): Edit {
  const lineStart = start === 0 ? 0 : value.lastIndexOf("\n", start - 1) + 1;
  const effectiveEnd = end > start && value[end - 1] === "\n" ? end - 1 : end; // 選取到下一行行首時,不處理多出來的那一行
  const found = value.indexOf("\n", effectiveEnd);
  const lineEnd = found === -1 ? value.length : found;

  const lines = value.slice(lineStart, lineEnd).split("\n");
  const rule = PREFIX[kind];
  const content = lines.filter((line) => line !== "");
  const allApplied = content.length > 0 && content.every((line) => rule.has.test(line));

  let counter = 0;
  const next = lines.map((line) => {
    if (line === "" && content.length > 0) return line;
    if (allApplied) return line.replace(STRIP[kind], "");
    counter += 1;
    const body = kind === "heading" ? line.replace(STRIP.heading, "") : rule.has.test(line) ? line.replace(STRIP[kind], "") : line;
    return rule.add(counter) + body;
  });
  const block = next.join("\n");
  return { value: value.slice(0, lineStart) + block + value.slice(lineEnd), start: lineStart, end: lineStart + block.length };
}

export function applyFormat(value: string, rawStart: number, rawEnd: number, kind: FormatKind): Edit {
  let start = clamp(rawStart, value.length);
  let end = clamp(rawEnd, value.length);
  if (start > end) [start, end] = [end, start];

  switch (kind) {
    case "bold":
      return wrap(value, start, end, "**", "粗體");
    case "italic":
      return wrap(value, start, end, "_", "斜體");
    case "code": {
      if (value.slice(start, end).includes("\n")) {
        const selected = value.slice(start, end);
        return { value: value.slice(0, start) + "```\n" + selected + "\n```" + value.slice(end), start: start + 4, end: start + 4 + selected.length };
      }
      return wrap(value, start, end, "`", "程式碼");
    }
    case "link": {
      const text = start === end ? "連結文字" : value.slice(start, end);
      const urlStart = start + 1 + text.length + 2;
      return { value: value.slice(0, start) + `[${text}](https://)` + value.slice(end), start: urlStart, end: urlStart + "https://".length };
    }
    default:
      return linePrefix(value, start, end, kind);
  }
}
