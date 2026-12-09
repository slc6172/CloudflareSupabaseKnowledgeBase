// 附件的型別與安全規則(前後端共用的純函式,不依賴 DOM 或 Workers 型別)。
// 附件類型與網址驗證,採「白名單」:
//   - 未知副檔名 → 拒絕(unsupported_extension);svg / html / js 等可被瀏覽器當文件執行的 → 明確拒絕(forbidden_extension)。
// 即使如此,伺服器端仍一律由 Worker 串流並自己決定 Content-Type(見 contentTypeFor),這些規則是第一道防線,不是唯一的。

export type AttachmentType = "code" | "photo" | "zip" | "md_file" | "office_doc" | "pdf" | "odf_doc" | "url";
export type FileAttachmentType = Exclude<AttachmentType, "url">;

export const ATTACHMENT_FILE_NAME_MAX = 255;
export const ATTACHMENT_URL_MAX = 2048;
/** 文字預覽:只有程式碼與 Markdown 可預覽,上限 1 MiB(超過只給下載) */
export const ATTACHMENT_TEXT_PREVIEW_MAX_BYTES = 1024 * 1024;
export const isTextPreviewable = (type: AttachmentType): boolean => type === "code" || type === "md_file";
/** 資料夾名稱上限;與遷移 0010 的 attachment_folders_name_check 一致 */
export const ATTACHMENT_FOLDER_NAME_MAX = 100;

const TYPE_BY_EXTENSION: Record<string, FileAttachmentType> = {
  png: "photo", jpg: "photo", jpeg: "photo", gif: "photo", webp: "photo",
  zip: "zip",
  md: "md_file",
  doc: "office_doc", docx: "office_doc", xls: "office_doc", xlsx: "office_doc", ppt: "office_doc", pptx: "office_doc",
  pdf: "pdf",
  odt: "odf_doc", ods: "odf_doc", odp: "odf_doc",
};

// 程式碼 / 純文字白名單(2026-11-11 與使用者確認)。要加新的就加在這裡,不要放寬成「未知都當 code」。
const CODE_EXTENSIONS = [
  "py", "ts", "tsx", "jsx", "json", "yaml", "yml", "toml", "ini", "sh", "bash", "sql", "txt", "log", "csv", "tsv",
  "go", "rs", "java", "kt", "c", "h", "cpp", "hpp", "cs", "rb", "php", "swift", "lua", "r", "css", "scss", "vue",
];
for (const ext of CODE_EXTENSIONS) TYPE_BY_EXTENSION[ext] = "code";

// 可被瀏覽器當成文件解析 / 執行的副檔名:明確拒絕,不論大小寫。
const FORBIDDEN_EXTENSIONS = new Set(["svg", "svgz", "html", "htm", "xhtml", "xht", "xml", "xsl", "xslt", "js", "mjs", "cjs"]);

// Content-Type 一律由這份固定清單決定(不信任上傳端宣告的 mimeType);沒在清單裡(程式碼、未知、空)→ octet-stream。
const SAFE_CONTENT_TYPES: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  zip: "application/zip",
  md: "text/markdown",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  pdf: "application/pdf",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 取出「可以安全放進物件鍵」的副檔名(不含點,保留原本大小寫)。只接受 1–10 個英數字元;
 * 其他任何情況(沒有點、只有開頭的點、點在最後、含空白 / ? / # / 斜線 / % / 非 ASCII、超過 10 字元)一律回空字串,
 * 也就是「當成沒有副檔名」。型別判斷、Content-Type、物件鍵共用這一個函式,不安全的副檔名在三處的行為一致。
 */
export function fileExtension(fileName: string): string {
  const name = String(fileName);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "";
  const ext = name.slice(dot + 1);
  return /^[A-Za-z0-9]{1,10}$/.test(ext) ? ext : "";
}

export type ClassifyResult =
  | { ok: true; type: FileAttachmentType; ext: string }
  | { ok: false; reason: "forbidden_extension" | "unsupported_extension" };

export function classifyFile(fileName: string): ClassifyResult {
  const ext = fileExtension(fileName).toLowerCase();
  if (FORBIDDEN_EXTENSIONS.has(ext)) return { ok: false, reason: "forbidden_extension" };
  const type = Object.hasOwn(TYPE_BY_EXTENSION, ext) ? TYPE_BY_EXTENSION[ext] : undefined;
  return type ? { ok: true, type, ext } : { ok: false, reason: "unsupported_extension" };
}

export function contentTypeFor(extension: string): string {
  const ext = extension.toLowerCase();
  return Object.hasOwn(SAFE_CONTENT_TYPES, ext) ? SAFE_CONTENT_TYPES[ext]! : "application/octet-stream";
}

/** 只有圖片與 PDF 可以 inline 預覽(其餘一律強制下載) */
export function isInlineable(type: AttachmentType): boolean {
  return type === "photo" || type === "pdf";
}

// 空白與控制字元(含 NUL、DEL、C1、行 / 段分隔字元)——網址與檔名都不允許
const CONTROL_OR_SPACE = /[\u0000-\u0020\u007f-\u009f\u2028\u2029]/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/**
 * 外部連結只接受 http(s) 的一般網頁連結。伺服器端絕不抓取這個 URL(只是存起來、由訪客自己點)。
 * 必須能被解析、要有主機、不可內嵌帳密(https://好站@壞站 這類混淆)、無空白 / 控制字元、長度上限。
 * 回傳修掉前後空白的原字串(不正規化,保留使用者輸入)。
 */
export function parseAttachmentUrl(input: string): { ok: true; url: string } | { ok: false } {
  if (typeof input !== "string") return { ok: false };
  const url = input.trim();
  if (url === "" || url.length > ATTACHMENT_URL_MAX || CONTROL_OR_SPACE.test(url)) return { ok: false };
  // `[^/\\?#]` 要求 :// 之後馬上是主機字元:WHATWG 解析器會把 https:///path 當成主機 path,這裡必須擋下
  if (!/^https?:\/\/[^/\\?#]/i.test(url)) return { ok: false };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false };
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.hostname === "" || parsed.username !== "" || parsed.password !== "") return { ok: false };
  return { ok: true, url };
}

/**
 * 渲染端的縱深防禦:資料庫裡的網址只有在「原樣就是乾淨的 http(s) 網址」時才可以變成連結,
 * 否則(舊資料、手動改庫、未來忘了驗證的寫入路徑)一律只顯示成文字。比 parseAttachmentUrl 更嚴:不做 trim,前後有空白就拒絕。
 */
export function safeAttachmentHref(url: string | null | undefined): string | null {
  if (typeof url !== "string") return null;
  const parsed = parseAttachmentUrl(url);
  return parsed.ok && parsed.url === url ? url : null;
}

/** 原始檔名只存資料庫、只做顯示:修空白;空、含控制字元、超長 → null */
export function sanitizeFileName(input: string): string | null {
  if (typeof input !== "string") return null;
  const name = input.trim();
  if (name === "" || name.length > ATTACHMENT_FILE_NAME_MAX || CONTROL.test(name)) return null;
  return name;
}

/** 資料夾名稱:修空白;空、含控制字元、超過 100 字、不是字串 → null */
export function sanitizeFolderName(input: string): string | null {
  if (typeof input !== "string") return null;
  const name = input.trim();
  if (name === "" || name.length > ATTACHMENT_FOLDER_NAME_MAX || CONTROL.test(name)) return null;
  return name;
}

/** 物件鍵:「文章 ID / uuid(.副檔名)」。原始檔名絕不進路徑;輸入不合法就丟錯,絕不組出可疑路徑 */
export function buildStoragePath(articleId: string, objectId: string, ext: string): string {
  if (!UUID.test(articleId) || !UUID.test(objectId)) throw new RangeError("不合法的 id");
  if (ext !== "" && !/^[a-z0-9]{1,10}$/.test(ext)) throw new RangeError("不合法的副檔名");
  return ext === "" ? `${articleId}/${objectId}` : `${articleId}/${objectId}.${ext}`;
}

/** confirm 時讀取物件開頭的位元組數(夠涵蓋下面所有簽章) */
export const MAGIC_PROBE_BYTES = 16;

const startsWith = (head: Uint8Array, signature: readonly number[], offset = 0) => head.length >= offset + signature.length && signature.every((b, i) => head[offset + i] === b);
const ascii = (text: string) => [...text].map((c) => c.charCodeAt(0));

/**
 * 魔術數字檢查(只檢查圖片與 PDF)。依「副檔名」決定要比對哪一種簽章;其他類型不檢查、一律通過。
 * 副檔名說是 png 但內容是別的 → 不通過,這是 svg / html 偽裝成圖片的最後一道防線。
 * PDF 嚴格要求 %PDF- 在位移 0(部分真實 PDF 的檔頭前有雜訊,會被誤擋;換來的是規則簡單、不會被利用)。
 */
export function hasValidMagic(extension: string, head: Uint8Array): boolean {
  switch (extension.toLowerCase()) {
    case "png":
      return startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case "jpg":
    case "jpeg":
      return startsWith(head, [0xff, 0xd8, 0xff]);
    case "gif":
      return startsWith(head, ascii("GIF87a")) || startsWith(head, ascii("GIF89a"));
    case "webp":
      return startsWith(head, ascii("RIFF")) && startsWith(head, ascii("WEBP"), 8);
    case "pdf":
      return startsWith(head, ascii("%PDF-"));
    default:
      return true;
  }
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const UPLOAD_PATH = new RegExp(`^/storage/v1/object/upload/sign/attachments/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(\\.[a-z0-9]{1,10})?$`);

/**
 * 瀏覽器要把「使用者的檔案」PUT 到 API 給的簽名上傳 URL;送出前先確認它確實長得像 Storage 的簽名上傳網址:
 * https(或本機開發的 loopback http)、無帳密、路徑正是 attachments bucket 的「文章 / 物件」鍵、只有一個安全字元組成的 token、
 * 沒有任何其他查詢參數或片段。API 出了問題(或被竄改)時,檔案不會被送去別的地方。
 */
export function isSafeUploadUrl(value: string): boolean {
  if (typeof value !== "string" || CONTROL_OR_SPACE.test(value) || value.includes("#") || !/^https?:\/\/[^/\\?#]/i.test(value)) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username !== "" || url.password !== "" || url.hostname === "" || url.hostname.includes("*")) return false;
  if (!(url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)))) return false;
  if (!UPLOAD_PATH.test(url.pathname)) return false;
  const token = url.searchParams.get("token");
  return token !== null && /^[A-Za-z0-9._-]+$/.test(token) && url.search === `?token=${token}`;
}
