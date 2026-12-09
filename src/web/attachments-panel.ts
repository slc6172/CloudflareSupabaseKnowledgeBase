import { ATTACHMENT_FILE_NAME_MAX, ATTACHMENT_FOLDER_NAME_MAX, ATTACHMENT_URL_MAX, classifyFile, isSafeUploadUrl, parseAttachmentUrl, safeAttachmentHref, sanitizeFileName, sanitizeFolderName, type AttachmentType } from "../shared/attachment-rules.ts";
import { ApiError, type Api } from "./api.ts";
import { TYPE_LABELS, formatFileSize } from "./attachment-format.ts";
import { el } from "./dom.ts";

export { formatFileSize };

// 編輯頁的「附件」區:列出、刪除、加外部連結、多檔依序直傳。
// - 所有名稱 / 網址以文字節點呈現,不經任何 HTML 解析;連結只在確實是 http(s) 時才變成可點的 <a>(深度防禦)。
// - 過期回應守衛:每次渲染遞增該容器的世代;晚到的回應 / 操作結果不能寫進新畫面。
// - 位元組永遠不經過我們的 Worker:上傳是瀏覽器直傳 Storage(簽名 URL),下載由 Worker 串流(同源 /api/attachments/<id>/content)。
export interface UploadTicket {
  uploadUrl: string;
  apikey: string;
}
export interface AttachmentsDeps {
  api: Api;
  /** 破壞性操作的二次確認 */
  confirm: (message: string) => boolean;
  /** 直傳到 Storage(失敗就丟錯);不提供就用預設實作。注入是為了測試 */
  putFile?: (upload: UploadTicket, file: File) => Promise<void>;
}

interface AttachmentItem {
  id: string;
  type: AttachmentType;
  fileName: string;
  fileSize: number | null;
  url: string | null;
  status: "pending" | "ready";
  createdAt: string;
  folderId: string | null;
}
interface FolderItem {
  id: string;
  name: string;
}

const generations = new WeakMap<HTMLElement, number>();
const MAX_FOLDERS_PER_ARTICLE = 20; // 與後端 / 遷移 0010 一致
const MAX_ATTACHMENTS_PER_ARTICLE = 50; // 與後端 / 遷移 0009 一致;前端先擋是為了不要白打請求
const MAX_FILE_BYTES = 20 * 1024 * 1024; // 與後端 / bucket 的單檔上限一致
const API_KEY = /^[A-Za-z0-9._-]{1,2048}$/;
const UPLOAD_FAILED = "上傳失敗,請稍後再試";
const LOAD_FAILED = "載入失敗,請稍後再試";
const ACTION_FAILED = "操作失敗,請稍後再試";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const errorText = (error: unknown, fallback: string) => (error instanceof ApiError ? error.message : fallback);

/**
 * 直傳 Storage(位元組不經過我們的 Worker)。格式依 @supabase/storage-js 2.119.0 的原始碼:PUT 簽名 URL、
 * 標頭 apikey 與 x-upsert: false、主體是 FormData(cacheControl + 空名稱的檔案欄位)。
 * 不帶 cookie(credentials: omit);送出前再驗一次簽名資料,API 出問題時檔案不會被送去別的地方。
 */
export function createPutFile(fetchImpl: typeof fetch): (upload: UploadTicket, file: File) => Promise<void> {
  return async (upload, file) => {
    if (!isSafeUploadUrl(upload.uploadUrl) || !API_KEY.test(upload.apikey)) throw new Error("unsafe upload ticket");
    const form = new FormData();
    form.append("cacheControl", "3600");
    form.append("", file);
    const response = await fetchImpl(upload.uploadUrl, { method: "PUT", headers: { apikey: upload.apikey, "x-upsert": "false" }, body: form, credentials: "omit" });
    if (!response.ok) throw new Error(`upload failed: ${response.status}`);
  };
}

// 不信任回應形狀:任何一項不合格就整份丟掉。
// strictFolder:清單回應一定帶 folderId(缺了就是壞形狀);建立 / 確認上傳的回應不含 folderId(新附件一定未分類),缺了就當 null。
function parseItem(raw: unknown, strictFolder = false): AttachmentItem | null {
  if (!isObj(raw) || typeof raw.id !== "string" || typeof raw.fileName !== "string" || typeof raw.createdAt !== "string") return null;
  if (typeof raw.type !== "string" || !Object.hasOwn(TYPE_LABELS, raw.type)) return null;
  if (!(raw.fileSize === null || (typeof raw.fileSize === "number" && Number.isInteger(raw.fileSize) && raw.fileSize >= 0))) return null;
  if (!(raw.url === null || typeof raw.url === "string") || (raw.status !== "pending" && raw.status !== "ready")) return null;
  const folderId = raw.folderId === undefined && !strictFolder ? null : raw.folderId;
  if (!(folderId === null || typeof folderId === "string")) return null;
  return { id: raw.id, type: raw.type as AttachmentType, fileName: raw.fileName, fileSize: raw.fileSize, url: raw.url, status: raw.status, createdAt: raw.createdAt, folderId };
}
function parseFolder(raw: unknown): FolderItem | null {
  return isObj(raw) && typeof raw.id === "string" && typeof raw.name === "string" ? { id: raw.id, name: raw.name } : null;
}
function parseList(data: unknown): { folders: FolderItem[]; items: AttachmentItem[] } | null {
  if (!isObj(data) || !Array.isArray(data.folders) || !Array.isArray(data.attachments)) return null;
  const folders: FolderItem[] = [];
  for (const raw of data.folders) {
    const folder = parseFolder(raw);
    if (!folder) return null;
    folders.push(folder);
  }
  const items: AttachmentItem[] = [];
  for (const raw of data.attachments) {
    const item = parseItem(raw, true);
    if (!item) return null;
    items.push(item);
  }
  return { folders, items };
}
const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase(); // 與資料庫的唯一索引(lower(btrim(name)))一致

export async function renderAttachmentsPanel(root: HTMLElement, deps: AttachmentsDeps, articleId: string): Promise<void> {
  const generation = (generations.get(root) ?? 0) + 1;
  generations.set(root, generation);
  const isCurrent = () => generations.get(root) === generation;

  const status = el("p", { id: "attachments-status", role: "status" }, "載入中…");
  const message = el("p", { id: "attachments-message", role: "status" });
  const list = el("ul", { id: "attachment-list", class: "attachment-list" });
  const body = el("div", { id: "attachments-body" });
  const section = el("section", { id: "attachments" }, el("h2", {}, "附件"), status, message, body);
  root.replaceChildren(section);

  const setMessage = (text: string, kind: "status" | "alert") => {
    message.textContent = text;
    message.setAttribute("role", kind);
    message.className = kind === "alert" ? "form-error" : "";
  };

  let items: AttachmentItem[];
  let folders: FolderItem[];
  try {
    const parsed = parseList(await deps.api.get<unknown>(`/api/articles/${articleId}/attachments`));
    if (!parsed) throw new Error("bad shape");
    items = parsed.items;
    folders = parsed.folders;
  } catch (error) {
    if (!isCurrent()) return;
    status.textContent = "";
    setMessage(errorText(error, LOAD_FAILED), "alert");
    return;
  }
  if (!isCurrent()) return;
  status.textContent = "";

  let busy = false;
  const setBusy = (next: boolean) => {
    busy = next;
    for (const control of section.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>("button, input[type=file], select")) control.disabled = next;
  };

  /** 狀態變了(附件或資料夾)就整個重畫:資料夾區、每個附件的下拉選單、各資料夾的附件數都要一起更新 */
  function drawAll(): void {
    drawFolders();
    draw();
  }

  function draw(): void {
    if (items.length === 0) {
      list.replaceChildren(el("li", { class: "attachment-empty" }, "還沒有附件"));
      return;
    }
    list.replaceChildren(...items.map(itemNode));
  }

  function itemNode(item: AttachmentItem): HTMLElement {
    const meta = [TYPE_LABELS[item.type], ...(item.fileSize === null ? [] : [formatFileSize(item.fileSize)]), ...(item.status === "pending" ? ["未完成"] : [])];
    // 連結附件的 meta 只有「連結」;檔案附件是「類型 · 大小(· 未完成)」
    const metaText = item.type === "url" ? TYPE_LABELS.url : meta.join(" · ");
    const row = el("li", { class: "attachment-item", "data-id": item.id }, el("span", { class: "attachment-name" }, item.fileName), " ", el("span", { class: "attachment-meta" }, metaText));
    if (item.type === "url" && item.url !== null) {
      row.append(" ", el("span", { class: "attachment-url" }, item.url));
      const href = safeAttachmentHref(item.url); // 原樣就是乾淨的 http(s) 才可點(渲染端縱深防禦)
      if (href !== null) row.append(" ", el("a", { class: "attachment-open", href, target: "_blank", rel: "noopener noreferrer" }, "開啟"));
    } else if (item.status === "ready") {
      row.append(" ", el("a", { class: "attachment-download", href: `/api/attachments/${item.id}/content`, download: "" }, "下載"));
    }
    const select = el("select", { class: "attachment-folder-select", "aria-label": "資料夾" }, el("option", { value: "" }, "未分類"), ...folders.map((f) => el("option", { value: f.id }, f.name)));
    select.value = item.folderId !== null && folders.some((f) => f.id === item.folderId) ? item.folderId : "";
    select.addEventListener("change", () => assignFolder(item, select));
    row.append(" ", select);
    const remove = el("button", { type: "button", class: "btn btn-delete" }, "刪除");
    remove.addEventListener("click", () => void removeItem(item));
    row.append(" ", remove);
    return row;
  }

  /**
   * 所有會改資料的動作都經過這裡:防重送(進行中全部停用)、錯誤一律顯示後端訊息(非 ApiError 只顯示通用訊息);
   * work 先做網路請求,回傳一個「提交函式」;畫面還是最新的才執行它(改狀態、重畫、回傳成功訊息),過期就什麼都不做。
   */
  async function run(work: () => Promise<() => string>): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      const commit = await work();
      if (isCurrent()) setMessage(commit(), "status");
    } catch (error) {
      if (isCurrent()) setMessage(errorText(error, ACTION_FAILED), "alert");
    } finally {
      if (isCurrent()) setBusy(false);
    }
  }

  function removeItem(item: AttachmentItem): void {
    if (busy) return;
    if (!deps.confirm(`刪除附件「${item.fileName}」?此操作無法復原。`)) return;
    void run(async () => {
      await deps.api.delete(`/api/attachments/${item.id}`);
      return () => {
        items = items.filter((x) => x.id !== item.id);
        draw();
        return `已刪除附件「${item.fileName}」`;
      };
    });
  }

  // ---- 資料夾:建立 / 改名 / 刪除 / 指派。名稱一律文字節點;重名與上限先在前端擋(後端與資料庫是最終防線)----
  const folderList = el("ul", { id: "folder-list", class: "folder-list" });
  let renamingId: string | null = null;

  function folderRow(folder: FolderItem): HTMLElement {
    const count = items.filter((i) => i.folderId === folder.id).length;
    const row = el("li", { class: "folder-item", "data-id": folder.id });
    if (renamingId === folder.id) {
      const input = el("input", { class: "folder-rename-input", type: "text", maxlength: String(ATTACHMENT_FOLDER_NAME_MAX), autocomplete: "off", "aria-label": "資料夾名稱" });
      input.value = folder.name;
      const form = el("form", { class: "folder-rename-form" }, input, " ", el("button", { type: "submit", class: "btn" }, "儲存"), " ", el("button", { type: "button", class: "btn btn-ghost folder-rename-cancel" }, "取消"));
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        renameFolder(folder, input.value);
      });
      form.querySelector(".folder-rename-cancel")!.addEventListener("click", () => {
        renamingId = null;
        drawFolders();
      });
      row.append(form);
      queueMicrotask(() => input.focus());
      return row;
    }
    const rename = el("button", { type: "button", class: "btn folder-rename" }, "改名");
    rename.addEventListener("click", () => {
      if (busy) return;
      renamingId = folder.id;
      drawFolders();
    });
    const remove = el("button", { type: "button", class: "btn btn-delete folder-delete" }, "刪除");
    remove.addEventListener("click", () => removeFolder(folder));
    row.append(el("span", { class: "folder-name" }, folder.name), " ", el("span", { class: "folder-count" }, `(${count})`), " ", rename, " ", remove);
    return row;
  }

  function drawFolders(): void {
    folderList.replaceChildren(...(folders.length === 0 ? [el("li", { class: "folder-empty" }, "還沒有資料夾")] : folders.map(folderRow)));
  }

  const folderName = el("input", { id: "new-folder-name", type: "text", maxlength: String(ATTACHMENT_FOLDER_NAME_MAX), autocomplete: "off", placeholder: "資料夾名稱" });
  const folderForm = el("form", { id: "add-folder-form" }, el("label", { for: "new-folder-name" }, "新增資料夾"), folderName, el("button", { type: "submit", class: "btn" }, "建立資料夾"));
  folderForm.addEventListener("submit", (event) => {
    event.preventDefault();
    if (busy) return;
    const name = sanitizeFolderName(folderName.value);
    if (name === null) return setMessage(`資料夾名稱不可空白、不可含換行或控制字元,最多 ${ATTACHMENT_FOLDER_NAME_MAX} 字`, "alert");
    if (folders.some((f) => sameName(f.name, name))) return setMessage("已經有同名的資料夾", "alert");
    if (folders.length >= MAX_FOLDERS_PER_ARTICLE) return setMessage(`每篇文章最多 ${MAX_FOLDERS_PER_ARTICLE} 個資料夾`, "alert");
    void run(async () => {
      const created = parseFolder(await deps.api.post<unknown>(`/api/articles/${articleId}/folders`, { name }));
      if (!created) throw new Error("bad shape");
      return () => {
        folders = [...folders, created];
        drawAll();
        folderName.value = "";
        return `已建立資料夾「${created.name}」`;
      };
    });
  });

  function renameFolder(folder: FolderItem, input: string): void {
    if (busy) return;
    const name = sanitizeFolderName(input);
    if (name === null) return setMessage(`資料夾名稱不可空白、不可含換行或控制字元,最多 ${ATTACHMENT_FOLDER_NAME_MAX} 字`, "alert");
    if (name === folder.name) {
      renamingId = null;
      return drawFolders();
    }
    if (folders.some((f) => f.id !== folder.id && sameName(f.name, name))) return setMessage("已經有同名的資料夾", "alert");
    void run(async () => {
      const updated = parseFolder(await deps.api.patch<unknown>(`/api/folders/${folder.id}`, { name }));
      if (!updated || updated.id !== folder.id) throw new Error("bad shape");
      return () => {
        folders = folders.map((f) => (f.id === folder.id ? updated : f));
        renamingId = null;
        drawAll();
        return `已改名為「${updated.name}」`;
      };
    });
  }

  function removeFolder(folder: FolderItem): void {
    if (busy) return;
    const count = items.filter((i) => i.folderId === folder.id).length;
    if (!deps.confirm(`刪除資料夾「${folder.name}」?${count > 0 ? `裡面的 ${count} 個附件不會被刪除,會移到「未分類」。` : ""}`)) return;
    void run(async () => {
      await deps.api.delete(`/api/folders/${folder.id}`);
      return () => {
        folders = folders.filter((f) => f.id !== folder.id);
        items = items.map((i) => (i.folderId === folder.id ? { ...i, folderId: null } : i)); // 附件一個都不刪,回到未分類(後端由 on delete set null 保證)
        if (renamingId === folder.id) renamingId = null;
        drawAll();
        return `已刪除資料夾「${folder.name}」`;
      };
    });
  }

  function assignFolder(item: AttachmentItem, select: HTMLSelectElement): void {
    const previous = item.folderId !== null && folders.some((f) => f.id === item.folderId) ? item.folderId : "";
    const target = select.value === "" ? null : select.value;
    if (busy || select.value === previous) {
      select.value = previous;
      return;
    }
    void run(async () => {
      let result: unknown;
      try {
        result = await deps.api.patch<unknown>(`/api/attachments/${item.id}`, { folderId: target });
        // 不相信上游:回來的必須是這個附件、而且資料夾就是我們要求的(不分大小寫)
        if (!isObj(result) || result.id !== item.id || !(result.folderId === null || typeof result.folderId === "string") || (result.folderId?.toLowerCase() ?? null) !== (target?.toLowerCase() ?? null)) throw new Error("bad shape");
      } catch (error) {
        if (isCurrent()) select.value = previous; // 失敗就退回原本的選擇
        throw error;
      }
      return () => {
        items = items.map((i) => (i.id === item.id ? { ...i, folderId: target } : i));
        drawAll();
        return target === null ? "已移出資料夾" : `已移到資料夾「${folders.find((f) => f.id === target)?.name ?? ""}」`;
      };
    });
  }

  const foldersSection = el("section", { id: "folders" }, el("h3", {}, "資料夾"), folderList, folderForm);

  // ---- 加外部連結(伺服器絕不抓取這個網址,只是存起來讓訪客自己點)----
  const linkUrl = el("input", { id: "new-link-url", type: "text", maxlength: String(ATTACHMENT_URL_MAX), autocomplete: "off", placeholder: "貼上 http 或 https 開頭的網址" });
  const linkName = el("input", { id: "new-link-name", type: "text", maxlength: String(ATTACHMENT_FILE_NAME_MAX), autocomplete: "off", placeholder: "名稱(可留空)" });
  const linkForm = el(
    "form",
    { id: "add-link-form" },
    el("label", { for: "new-link-url" }, "加入連結"),
    linkUrl,
    el("label", { for: "new-link-name" }, "名稱"),
    linkName,
    el("button", { type: "submit", class: "btn" }, "加入連結"),
  );
  linkForm.addEventListener("submit", (event) => {
    event.preventDefault();
    if (busy) return;
    const parsed = parseAttachmentUrl(linkUrl.value);
    if (!parsed.ok) return setMessage("連結只接受 http(s) 網址,且不可含帳號密碼或空白", "alert");
    const rawName = linkName.value.trim();
    if (rawName !== "" && sanitizeFileName(rawName) === null) return setMessage("名稱不可含換行或控制字元", "alert");
    if (items.length >= MAX_ATTACHMENTS_PER_ARTICLE) return setMessage(`每篇文章最多 ${MAX_ATTACHMENTS_PER_ARTICLE} 個附件`, "alert");
    void run(async () => {
      const created = parseItem(await deps.api.post<unknown>("/api/attachments", rawName === "" ? { articleId, url: parsed.url } : { articleId, url: parsed.url, name: rawName }));
      if (!created) throw new Error("bad shape");
      return () => {
        items = [...items, created];
        draw();
        linkUrl.value = "";
        linkName.value = "";
        return `已加入連結「${created.fileName}」`;
      };
    });
  });

  // ---- 上傳檔案:多檔依序處理;每個檔案 預檢 → 簽發 → 直傳 → 確認,各有自己的狀態列 ----
  const putFile = deps.putFile ?? createPutFile((input, init) => globalThis.fetch(input, init));
  const fileInput = el("input", { id: "attachment-files", type: "file", multiple: true });
  const uploadStatus = el("ul", { id: "upload-status", class: "upload-status" });
  fileInput.addEventListener("change", () => void uploadFiles([...(fileInput.files ?? [])]));

  function precheck(file: File): string | null {
    if (sanitizeFileName(file.name) === null) return "檔名不可含換行或控制字元";
    const classified = classifyFile(file.name.trim());
    if (!classified.ok) return classified.reason === "forbidden_extension" ? "這種檔案類型不能上傳" : "不支援這種副檔名";
    if (file.size === 0) return "檔案是空的";
    if (file.size > MAX_FILE_BYTES) return "超過 20 MiB 上限";
    if (items.length >= MAX_ATTACHMENTS_PER_ARTICLE) return `每篇文章最多 ${MAX_ATTACHMENTS_PER_ARTICLE} 個附件`;
    return null;
  }

  /** 處理一個檔案;回傳 false 表示畫面已過期,呼叫端要停止 */
  async function uploadOne(file: File, line: HTMLElement): Promise<boolean> {
    const show = (state: string) => void (line.textContent = `${file.name}:${state}`);
    const problem = precheck(file);
    if (problem) {
      show(`失敗(${problem})`);
      return true;
    }
    show("上傳中…");
    let pendingId: string | null = null; // 簽發成功後才有;之後任何失敗都要盡力清掉這個 pending 列
    try {
      const raw = await deps.api.post<unknown>("/api/attachments/upload-url", { articleId, fileName: file.name.trim(), size: file.size });
      if (!isCurrent()) return false;
      if (isObj(raw) && typeof raw.id === "string") pendingId = raw.id;
      if (!isObj(raw) || pendingId === null || typeof raw.uploadUrl !== "string" || typeof raw.apikey !== "string") throw new Error("bad ticket");
      // API 給的簽名資料不可信就絕不把檔案送出去(createPutFile 內部還會再驗一次;這裡驗是因為 putFile 可以被注入)
      if (!isSafeUploadUrl(raw.uploadUrl) || !API_KEY.test(raw.apikey)) throw new Error("unsafe upload ticket");
      await putFile({ uploadUrl: raw.uploadUrl, apikey: raw.apikey }, file);
      if (!isCurrent()) return false;
      const confirmed = parseItem(await deps.api.post<unknown>(`/api/attachments/${pendingId}/confirm`));
      if (!isCurrent()) return false;
      if (!confirmed) throw new Error("bad shape");
      items = [...items, confirmed];
      draw();
      show("完成");
      return true;
    } catch (error) {
      if (!isCurrent()) return false;
      show(`失敗(${errorText(error, UPLOAD_FAILED)})`);
      // 伺服器拒絕內容(upload_rejected)時已經自己清掉了;其餘情況盡力清掉 pending 列(清不掉也沒關係,TTL 會清)
      if (pendingId !== null && !(error instanceof ApiError && error.code === "upload_rejected")) await deps.api.delete(`/api/attachments/${pendingId}`).catch(() => undefined);
      return isCurrent();
    }
  }

  async function uploadFiles(files: File[]): Promise<void> {
    if (busy || files.length === 0) return;
    setBusy(true);
    uploadStatus.replaceChildren();
    setMessage("", "status");
    try {
      for (const file of files) {
        const line = el("li", {});
        uploadStatus.append(line);
        if (!(await uploadOne(file, line))) return;
      }
    } finally {
      if (isCurrent()) {
        setBusy(false);
        fileInput.value = ""; // 同一個檔案可以再選一次
      }
    }
  }

  body.append(foldersSection, list, el("div", { class: "attachment-upload" }, el("label", { for: "attachment-files" }, "上傳檔案"), " ", fileInput), uploadStatus, linkForm);
  drawAll();
}
