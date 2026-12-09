import type { AttachmentType } from "../shared/attachment-rules.ts";

// 附件的顯示用文字。獨立成一個小模組:公開詳情頁與編輯面板共用,詳情頁不必為了這兩樣東西載入整個編輯面板。
export const TYPE_LABELS: Record<AttachmentType, string> = { photo: "圖片", pdf: "PDF", zip: "壓縮檔", md_file: "Markdown", office_doc: "Office 文件", odf_doc: "OpenDocument", code: "程式碼 / 文字", url: "連結" };

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
