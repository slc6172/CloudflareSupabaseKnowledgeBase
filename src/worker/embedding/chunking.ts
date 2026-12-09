// 文章切段(純函式,不碰網路與資料庫)。測試見 test/worker/chunking.test.ts。
//
// 為什麼要切段:嵌入模型單筆輸入有上限,整篇只算一個向量,長文後半段對檢索而言就不存在。
// 切成多段、每段各算一個向量,搜尋才看得到文章的每個位置。
//
// 規則:
// - 每段最多 CHUNK_MAX_CHARS 字(JavaScript 字串長度)。
// - 不重疊。優先在段落(空行)邊界切;單一段落仍過長 → 換行;再不行 → 句末標點;最後才硬切(硬切不切斷代理對)。相鄰的小單位盡量打包在同一段。
// - 1,500 字以內是單段;內容空白仍是單段(空字串),讓文章至少能以標題被找到。
// - 段數上限 CHUNK_MAX_COUNT:超過就不能發布(呼叫端在呼叫嵌入之前檢查)。
export const CHUNK_MAX_CHARS = 1500;
export const CHUNK_MAX_COUNT = 40;

// 句末:全形句號 / 驚嘆號 / 問號、半形 !? 、以及「後面接空白或字串結尾」的半形句點(避免把 3.14 這類中間的點當成句子結束)。標點留在前一句。
const SENTENCE_PATTERN = /[\s\S]*?(?:[。！？!?]+|\.+(?=\s|$))|[\s\S]+$/g;

const splitSentences = (text: string): string[] => text.match(SENTENCE_PATTERN) ?? [text];

// 由粗到細的切點。joiner 是「把相鄰小單位打包回同一段」時接回去的字串。
const SPLITTERS: Array<{ split: (text: string) => string[]; joiner: string }> = [
  { split: (text) => text.split(/\n{2,}/), joiner: "\n\n" },
  { split: (text) => text.split("\n"), joiner: "\n" },
  { split: splitSentences, joiner: "" },
];

function hardCut(text: string, max: number): string[] {
  const out: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + max, text.length);
    if (end < text.length) {
      // 切點前一個字元是高代理(表情符號等的前半)→ 往前退一格,不把一個字劈成兩半
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    out.push(text.slice(start, end));
    start = end;
  }
  return out;
}

function splitAtLevel(text: string, level: number): string[] {
  if (text.length <= CHUNK_MAX_CHARS) return [text];
  if (level >= SPLITTERS.length) return hardCut(text, CHUNK_MAX_CHARS);

  const splitter = SPLITTERS[level]!;
  const out: string[] = [];
  let current = "";
  for (const part of splitter.split(text)) {
    if (part.trim() === "") continue;
    if (part.length > CHUNK_MAX_CHARS) {
      // 這個單位本身就太長:先把手上打包到一半的收掉,再交給更細的切點處理。
      // 細切出來的片段各自成段,不再和鄰居打包(才不會需要猜它們原本是怎麼接的)。
      if (current !== "") {
        out.push(current);
        current = "";
      }
      out.push(...splitAtLevel(part, level + 1));
      continue;
    }
    if (current === "") {
      current = part;
    } else if (current.length + splitter.joiner.length + part.length <= CHUNK_MAX_CHARS) {
      current += splitter.joiner + part;
    } else {
      out.push(current);
      current = part;
    }
  }
  if (current !== "") out.push(current);
  return out;
}

/** 回傳段落文字陣列(至少一個元素)。切點兩側的空白會被修掉,其餘內容不遺漏、不重複。 */
export function splitIntoChunks(contentMd: string | null | undefined): string[] {
  const text = contentMd === undefined || contentMd === null ? "" : String(contentMd);
  if (text.trim() === "") return [""];
  if (text.length <= CHUNK_MAX_CHARS) return [text];
  return splitAtLevel(text, 0)
    .map((chunk) => chunk.replace(/^\s+|\s+$/g, ""))
    .filter((chunk) => chunk !== "");
}

export const exceedsChunkLimit = (chunks: readonly string[]): boolean => chunks.length > CHUNK_MAX_COUNT;

/** 送去嵌入的文字:標題 + 空行 + 段落,讓每一段的向量都帶著文章主題的脈絡。資料庫存的段落文字只含該段本身(不含標題)。 */
export const buildChunkEmbeddingText = (title: string, chunkText: string): string => `${title}\n\n${chunkText}`;
