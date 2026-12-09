import { contentTypeFor, isInlineable, type AttachmentType } from "../../shared/attachment-rules.ts";

// 附件下載的回應標頭。附件位元組一律由 Worker 串流(瀏覽器永遠不直連 Storage),所以標頭完全由這裡決定:
// - Content-Type 由副檔名的固定安全清單決定,不採用 Storage 記錄的值(它來自上傳端);
// - 預設強制下載;只有圖片與 PDF 在呼叫端要求 inline 時才 inline;
// - 一律 nosniff、private no-store、CSP sandbox(附件即使被直接開啟也不能執行任何東西)。
export interface DownloadHeaderInput {
  type: AttachmentType;
  ext: string;
  fileName: string | null;
  inline: boolean;
  /** 位元組數;null = 不帶 Content-Length(讓串流自己決定) */
  contentLength: number | null;
}

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

// RFC 6266:ASCII 後備名(只留安全字元)+ RFC 5987 的 filename*(UTF-8 百分號編碼)。
function contentDisposition(kind: "inline" | "attachment", fileName: string | null): string {
  const cleaned = (fileName ?? "").replace(CONTROL, "");
  if (cleaned.trim() === "") return `${kind}; filename="attachment"`;
  const fallback = [...cleaned].map((c) => (/[A-Za-z0-9 ._()+,-]/.test(c) ? c : "_")).join("");
  const encoded = encodeURIComponent(cleaned).replace(/['()*!]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${kind}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

export function downloadHeaders(input: DownloadHeaderInput): Headers {
  const headers = new Headers();
  headers.set("content-type", contentTypeFor(input.ext));
  headers.set("content-disposition", contentDisposition(input.inline && isInlineable(input.type) ? "inline" : "attachment", input.fileName));
  headers.set("x-content-type-options", "nosniff");
  headers.set("cache-control", "private, no-store");
  headers.set("content-security-policy", "default-src 'none'; sandbox");
  if (input.contentLength !== null && Number.isSafeInteger(input.contentLength) && input.contentLength >= 0) headers.set("content-length", String(input.contentLength));
  return headers;
}

// 文字預覽(程式碼 / Markdown):前端用 fetch 讀來顯示,所以一律 text/plain;不論副檔名絕不當成網頁。
// 其餘安全標頭與下載完全一致(nosniff、private no-store、CSP sandbox);直接開啟時仍是強制下載。
export function textHeaders(input: { fileName: string | null; contentLength: number | null }): Headers {
  const headers = downloadHeaders({ type: "code", ext: "txt", fileName: input.fileName, inline: false, contentLength: input.contentLength });
  headers.set("content-type", "text/plain; charset=utf-8");
  return headers;
}
