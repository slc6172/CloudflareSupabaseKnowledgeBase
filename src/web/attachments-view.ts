import { ATTACHMENT_TEXT_PREVIEW_MAX_BYTES, isTextPreviewable, safeAttachmentHref, type AttachmentType } from "../shared/attachment-rules.ts";
import { TYPE_LABELS, formatFileSize } from "./attachment-format.ts";
import { ApiError, type Api } from "./api.ts";
import { el } from "./dom.ts";

// 文章頁的公開附件區:依資料夾分組列出附件。
// - 名稱 / 資料夾名稱 / 網址一律以文字節點呈現,不經任何 HTML 解析。
// - 誰看得到哪些附件完全由後端(RLS)決定;這裡只多擋一層:訪客不需要看到 pending(上傳到一半的)。
// - 過期回應守衛:每次渲染遞增該容器的世代;晚到的回應不能寫進新畫面。
export interface AttachmentsViewDeps {
  api: Api;
  /** 取純文字內容(預設:同源 GET,只允許 /api/attachments/<id>/text)。注入是為了測試 */
  fetchText?: (path: string) => Promise<string>;
  /** 延遲載入:程式碼上色(highlight.js 只在第一次預覽程式碼時才載入,不計入初始 JS) */
  loadHighlight?: () => Promise<{ highlightToFragment: (text: string, fileName: string) => DocumentFragment | null }>;
  /** 延遲載入:PDF 預覽(自託管 pdf.js;內容不離開自己的系統) */
  loadPdf?: () => Promise<{ renderPdfPreview: (src: string) => Promise<HTMLElement> }>;
  /** 延遲載入:Markdown 渲染(marked + DOMPurify) */
  loadMarkdown?: () => Promise<{ renderMarkdownSafe: (markdown: string) => DocumentFragment }>;
}

const TEXT_PATH = /^\/api\/attachments\/[0-9a-f-]{36}\/text$/;
const PREVIEW_FAILED = "預覽載入失敗,請稍後再試";
const TOO_LARGE_NOTE = "檔案超過 1 MB,無法預覽,請下載";

/** 預設的取文字實作:同源、帶 cookie(擁有者看草稿需要)、路徑只能是附件的 /text 端點;錯誤轉成 ApiError */
export function createFetchText(fetchImpl: typeof fetch): (path: string) => Promise<string> {
  return async (path) => {
    if (!TEXT_PATH.test(path)) throw new Error(`不允許的路徑:${path}`);
    let response: Response;
    try {
      response = await fetchImpl(path, { credentials: "same-origin" });
    } catch {
      throw new ApiError(0, "network_error", "網路連線失敗,請檢查連線後再試");
    }
    if (response.ok) return response.text();
    const data = (await response.json().catch(() => undefined)) as { code?: unknown; message?: unknown } | undefined;
    if (typeof data?.code === "string" && typeof data.message === "string") throw new ApiError(response.status, data.code, data.message);
    throw new ApiError(response.status, "bad_response", "伺服器回應異常,請稍後再試");
  };
}

interface ViewItem {
  id: string;
  type: AttachmentType;
  fileName: string;
  fileSize: number | null;
  url: string | null;
  folderId: string | null;
}
interface ViewFolder {
  id: string;
  name: string;
}

const generations = new WeakMap<HTMLElement, number>();
const LOAD_FAILED = "附件載入失敗,請稍後再試";
const UNCATEGORIZED = "未分類";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// 不信任回應形狀:任何一項不合格就整份丟掉。pending 的附件在這裡直接濾掉(訪客不需要看到)。
function parseList(data: unknown): { folders: ViewFolder[]; items: ViewItem[] } | null {
  if (!isObj(data) || !Array.isArray(data.folders) || !Array.isArray(data.attachments)) return null;
  const folders: ViewFolder[] = [];
  for (const raw of data.folders) {
    if (!isObj(raw) || typeof raw.id !== "string" || typeof raw.name !== "string") return null;
    folders.push({ id: raw.id, name: raw.name });
  }
  const items: ViewItem[] = [];
  for (const raw of data.attachments) {
    if (!isObj(raw) || typeof raw.id !== "string" || typeof raw.fileName !== "string") return null;
    if (typeof raw.type !== "string" || !Object.hasOwn(TYPE_LABELS, raw.type)) return null;
    if (!(raw.fileSize === null || (typeof raw.fileSize === "number" && Number.isInteger(raw.fileSize) && raw.fileSize >= 0))) return null;
    if (!(raw.url === null || typeof raw.url === "string") || (raw.status !== "pending" && raw.status !== "ready")) return null;
    if (!(raw.folderId === null || typeof raw.folderId === "string")) return null;
    if (raw.status === "pending") continue;
    items.push({ id: raw.id, type: raw.type as AttachmentType, fileName: raw.fileName, fileSize: raw.fileSize, url: raw.url, folderId: raw.folderId });
  }
  return { folders, items };
}

export async function renderAttachmentsView(root: HTMLElement, deps: AttachmentsViewDeps, articleId: string): Promise<void> {
  const generation = (generations.get(root) ?? 0) + 1;
  generations.set(root, generation);
  const isCurrent = () => generations.get(root) === generation;
  const fetchText = deps.fetchText ?? createFetchText((input, init) => globalThis.fetch(input, init));
  const loadHighlight = deps.loadHighlight ?? (() => import("./code-highlight.ts"));
  const loadMarkdown = deps.loadMarkdown ?? (() => import("./markdown.ts"));
  const loadPdf = deps.loadPdf ?? (() => import("./pdf-preview.ts"));

  let parsed: ReturnType<typeof parseList>;
  let failure: string | null = null;
  try {
    parsed = parseList(await deps.api.get<unknown>(`/api/articles/${articleId}/attachments`));
    if (!parsed) throw new Error("bad shape");
  } catch (error) {
    parsed = null;
    failure = error instanceof ApiError ? error.message : LOAD_FAILED;
  }
  if (!isCurrent()) return;

  if (!parsed) {
    root.replaceChildren(el("section", { id: "attachments-view" }, el("h2", {}, "附件"), el("p", { role: "alert", class: "form-error" }, failure ?? LOAD_FAILED)));
    return;
  }
  const { folders, items } = parsed;
  if (items.length === 0) {
    root.replaceChildren();
    return;
  }

  // 縮圖:同源串流端點(?inline=1)、延遲載入;有「載入中 / 已載入 / 失敗」三種狀態(破圖不留在畫面上)。
  const thumbNode = (item: ViewItem): HTMLElement => {
    const src = `/api/attachments/${item.id}/content?inline=1`;
    const img = el("img", { src, alt: item.fileName, loading: "lazy", decoding: "async" });
    const note = el("span", { class: "thumb-status", role: "status" }, "載入中…");
    const box = el("div", { class: "attachment-thumb", "data-state": "loading" }, el("a", { class: "attachment-thumb-link", href: src, target: "_blank", rel: "noopener noreferrer" }, img), note);
    img.addEventListener("load", () => {
      box.setAttribute("data-state", "loaded");
      note.textContent = "";
    });
    img.addEventListener("error", () => {
      box.setAttribute("data-state", "error");
      img.hidden = true;
      note.textContent = "圖片載入失敗";
    });
    return box;
  };

  // 預覽(程式碼 / Markdown / PDF):點了才取內容、才載入對應模組;展開 / 收合不重複取;失敗可重試。
  const buildPreview = async (item: ViewItem): Promise<Node> => {
    if (item.type === "pdf") {
      const { renderPdfPreview } = await loadPdf();
      return renderPdfPreview(`/api/attachments/${item.id}/content?inline=1`);
    }
    const text = await fetchText(`/api/attachments/${item.id}/text`);
    if (item.type === "md_file") {
      const { renderMarkdownSafe } = await loadMarkdown();
      return el("div", { class: "markdown-preview" }, renderMarkdownSafe(text));
    }
    const { highlightToFragment } = await loadHighlight();
    const code = el("code", {});
    const highlighted = highlightToFragment(text, item.fileName);
    if (highlighted) code.append(highlighted);
    else code.textContent = text;
    return el("pre", { class: "code-preview" }, code);
  };

  const previewControls = (item: ViewItem, row: HTMLElement): void => {
    // 1 MB 是文字預覽(/text)的上限;PDF 走 inline 串流,上限就是上傳的 20 MiB
    if (item.type !== "pdf" && item.fileSize !== null && item.fileSize > ATTACHMENT_TEXT_PREVIEW_MAX_BYTES) {
      row.append(" ", el("span", { class: "attachment-preview-note" }, TOO_LARGE_NOTE));
      return;
    }
    const toggle = el("button", { type: "button", class: "btn attachment-preview-toggle", "aria-expanded": "false" }, "預覽");
    let panel: HTMLElement | null = null;
    let open = false;
    let loading = false;
    let loaded = false;
    const sync = () => {
      toggle.textContent = open ? "收合" : "預覽";
      toggle.setAttribute("aria-expanded", String(open));
    };
    const load = async (target: HTMLElement) => {
      loading = true;
      toggle.disabled = true;
      target.replaceChildren(el("p", { class: "preview-status", role: "status" }, "載入中…"));
      try {
        const node = await buildPreview(item);
        if (!isCurrent()) return;
        target.replaceChildren(node);
        loaded = true;
      } catch (error) {
        if (!isCurrent()) return;
        target.replaceChildren(el("p", { role: "alert", class: "form-error" }, error instanceof ApiError ? error.message : PREVIEW_FAILED));
      } finally {
        loading = false;
        toggle.disabled = false;
      }
    };
    toggle.addEventListener("click", () => {
      if (loading) return;
      if (open) {
        open = false;
        if (panel) panel.hidden = true;
        sync();
        return;
      }
      open = true;
      sync();
      if (!panel) {
        panel = el("div", { class: "attachment-preview" });
        row.append(panel);
      }
      panel.hidden = false;
      if (!loaded) void load(panel);
    });
    row.append(" ", toggle);
  };

  const itemNode = (item: ViewItem): HTMLElement => {
    const meta = item.type === "url" ? TYPE_LABELS.url : [TYPE_LABELS[item.type], ...(item.fileSize === null ? [] : [formatFileSize(item.fileSize)])].join(" · ");
    const row = el("li", { class: "attachment-item", "data-id": item.id });
    const name = el("span", { class: "attachment-name" });
    if (item.type === "url") {
      // 縱深防禦:資料庫裡的網址原樣就是乾淨的 http(s) 才變成連結;否則只顯示成文字(沒有名稱時顯示網址本身)
      const label = item.fileName !== "" ? item.fileName : (item.url ?? "");
      const href = safeAttachmentHref(item.url);
      name.append(href === null ? label : el("a", { class: "attachment-open", href, target: "_blank", rel: "noopener noreferrer" }, label));
    } else {
      name.append(item.fileName);
    }
    row.append(name, " ", el("span", { class: "attachment-meta" }, meta));
    // 檔案一律由同源的 Worker 串流下載(瀏覽器永遠不直連 Storage,也沒有任何第三方)
    if (item.type !== "url") row.append(" ", el("a", { class: "attachment-download", href: `/api/attachments/${item.id}/content`, download: "" }, "下載"));
    if (isTextPreviewable(item.type) || item.type === "pdf") previewControls(item, row);
    if (item.type === "photo") row.append(thumbNode(item));
    return row;
  };
  const listOf = (group: ViewItem[]) => el("ul", { class: "attachment-list" }, ...group.map(itemNode));

  const section = el("section", { id: "attachments-view" }, el("h2", {}, "附件"));
  if (folders.length === 0) {
    section.append(listOf(items));
  } else {
    const known = new Set(folders.map((f) => f.id));
    for (const folder of folders) {
      const group = items.filter((i) => i.folderId === folder.id);
      if (group.length > 0) section.append(el("section", { class: "attachment-folder", "data-folder-id": folder.id }, el("h3", {}, folder.name), listOf(group)));
    }
    // 沒有資料夾、或指到清單裡沒有的資料夾 → 未分類(不丟失)
    const rest = items.filter((i) => i.folderId === null || !known.has(i.folderId));
    if (rest.length > 0) section.append(el("section", { class: "attachment-folder" }, el("h3", {}, UNCATEGORIZED), listOf(rest)));
  }
  root.replaceChildren(section);
}
