import { ApiError, type Api } from "./api.ts";
import { renderAttachmentsPanel, type AttachmentsDeps } from "./attachments-panel.ts";
import { categoryOptions } from "./category-options.ts";
import { el } from "./dom.ts";
import { createMarkdownEditor } from "./markdown-editor.ts";
import { articlePath } from "./router.ts";

// 擁有者的編輯頁(新增 / 編輯)。伺服器端一律強制 owner 存取等級與 RLS;這裡的「不是擁有者就導向登入」只是體驗。
// - 所有文字(標題、分類、標籤、內文)只經由 value / textContent,不使用 innerHTML。
// - 送出期間所有動作按鈕停用(防重複送出);失敗保留使用者輸入、顯示伺服器給的固定訊息(沒有就用通用訊息)。
// - 過期回應守衛:載入與送出的回應只有在「這個畫面仍是目前畫面」時才生效。
export interface EditorDeps {
  api: Api;
  /** 站內導覽(不重新載入頁面) */
  navigate: (path: string) => void;
  /** 整頁導向登入(登入狀態變更需要整頁重新載入) */
  goToLogin: () => void;
  isOwner: () => Promise<boolean>;
  /** 破壞性操作的二次確認(正式環境是 window.confirm) */
  confirm: (message: string) => boolean;
  /** Markdown 預覽(正式環境是動態載入的 renderMarkdownSafe) */
  renderPreview: (markdown: string) => Promise<Node>;
  /** 附件直傳 Storage 的函式(不提供就用預設實作;注入是為了測試) */
  putFile?: AttachmentsDeps["putFile"];
  /** 登記 / 撤銷離開守衛(殼層提供;沒提供就沒有「未存變更」的離開確認) */
  setLeaveGuard?: (guard: LeaveGuard | null) => void;
}
export type EditorTarget = { mode: "new" } | { mode: "edit"; id: string };

/** 離開守衛:由 app 殼層在站內導覽 / 上一頁 / 關閉分頁時詢問;編輯頁只負責回答「有沒有未存的變更」。 */
export interface LeaveGuard {
  isDirty: () => boolean;
  message: string;
}

interface Category {
  id: string;
  name: string;
  parentId: string | null;
}
interface Tag {
  id: string;
  name: string;
}
interface Article {
  id: string;
  title: string;
  contentMd: string;
  status: "draft" | "published";
  category: { id: string } | null;
  tags: Array<{ id: string }>;
  /** 載入時的 updated_at(原樣字串):儲存時帶回去做並行控制;舊版 Worker 沒有這個欄位就不帶 */
  updatedAt?: string;
}

const MAX_TITLE = 200;
const generations = new WeakMap<HTMLElement, number>();
type Action = "draft" | "publish" | "save" | "unpublish";

const isArticle = (v: unknown): v is Article => {
  const a = v as Article | null;
  return typeof a?.title === "string" && typeof a.contentMd === "string" && (a.status === "draft" || a.status === "published") && Array.isArray(a.tags);
};
export async function renderEditor(root: HTMLElement, deps: EditorDeps, target: EditorTarget): Promise<void> {
  const generation = (generations.get(root) ?? 0) + 1;
  generations.set(root, generation);
  const isCurrent = () => generations.get(root) === generation;

  root.replaceChildren(el("section", { id: "editor" }, el("p", { id: "editor-status", role: "status" }, "載入中…")));
  const section = root.firstElementChild as HTMLElement;

  const owner = await deps.isOwner().catch(() => false);
  if (!isCurrent()) return;
  if (!owner) {
    deps.goToLogin();
    return;
  }

  let categories: Category[];
  let tags: Tag[];
  let article: Article | null = null;
  try {
    const [c, t, a] = await Promise.all([
      deps.api.get<{ categories: Category[] }>("/api/categories"),
      deps.api.get<{ tags: Tag[] }>("/api/tags"),
      target.mode === "edit" ? deps.api.get<unknown>(`/api/articles/${encodeURIComponent(target.id)}`) : Promise.resolve(null),
    ]);
    if (!Array.isArray(c?.categories) || !Array.isArray(t?.tags)) throw new Error("bad shape");
    if (a !== null && !isArticle(a)) throw new Error("bad shape");
    categories = c.categories;
    tags = t.tags;
    article = a;
  } catch (error) {
    if (!isCurrent()) return;
    section.replaceChildren(
      el("p", { role: "alert", class: "form-error" }, error instanceof ApiError ? error.message : "載入失敗,請稍後再試"),
      el("a", { id: "back-home", href: "/", "data-link": true }, "回首頁"),
    );
    return;
  }
  if (!isCurrent()) return;
  document.title = `${target.mode === "new" ? "新增文章" : "編輯文章"} · 知識庫`;

  // --- 表單 ---
  const title = el("input", { id: "editor-title", name: "title", type: "text", maxlength: String(MAX_TITLE + 50), autocomplete: "off" });
  title.value = article?.title ?? "";
  const category = el("select", { id: "editor-category", name: "category" }, ...categoryOptions(categories));
  category.value = article?.category?.id ?? "";
  if (category.value !== (article?.category?.id ?? "")) category.value = "";

  const selected = new Set((article?.tags ?? []).map((t) => t.id));
  const tagEntry = (t: Tag, checked: boolean) => {
    const box = el("input", { type: "checkbox", name: "tag", value: t.id });
    box.checked = checked;
    return { box, name: t.name, label: el("label", { class: "tag chip" }, box, " ", t.name) };
  };
  const tagBoxes = tags.map((t) => tagEntry(t, selected.has(t.id)));

  const errorBox = el("div", { id: "editor-error" });
  const showError = (message: string) => errorBox.replaceChildren(el("p", { role: "alert", class: "form-error" }, message));
  const editorHost = el("div", { id: "editor-host" });
  const editor = createMarkdownEditor(editorHost, {
    initial: article?.contentMd ?? "",
    renderPreview: deps.renderPreview,
    inputId: "editor-content",
    labelledBy: "editor-content-label",
  });

  // 未存變更:拿「現在表單的內容」跟「載入 / 上次儲存時的內容」比(不是「有沒有動過」:改回原值就不算髒)。
  const snapshot = () => JSON.stringify([title.value.trim(), editor.getValue(), category.value, tagBoxes.filter((t) => t.box.checked).map((t) => t.box.value).sort()]);
  let baseline = snapshot();
  const markClean = () => void (baseline = snapshot());

  const status = el("p", { id: "editor-status", role: "status" });
  const buttons: HTMLButtonElement[] = [];
  const actionButton = (label: string, kind: "primary" | "ghost" | "danger", run: () => void): HTMLButtonElement => {
    const b = el("button", { type: "button", class: `btn btn-${kind}` }, label);
    b.addEventListener("click", run);
    buttons.push(b);
    return b;
  };
  let pending = false;
  const setPending = (value: boolean, message = "") => {
    pending = value;
    for (const b of buttons) b.disabled = value;
    status.textContent = message;
  };

  async function submit(action: Action): Promise<void> {
    if (pending) return;
    errorBox.replaceChildren();
    const text = title.value.trim();
    if (text === "" || text.length > MAX_TITLE) {
      showError(`請輸入標題(最多 ${MAX_TITLE} 字)`);
      title.focus();
      return;
    }
    const body: Record<string, unknown> = {
      title: text,
      contentMd: editor.getValue(),
      categoryId: category.value === "" ? null : category.value,
      tagIds: tagBoxes.filter((t) => t.box.checked).map((t) => t.box.value),
    };
    // 並行控制:帶上「載入時的 updatedAt」,別處已改過就會收到 409(不會靜默覆蓋);新增沒有舊版本,不帶
    if (target.mode === "edit" && typeof article?.updatedAt === "string" && article.updatedAt !== "") body.updatedAt = article.updatedAt;
    if (action === "draft" || action === "unpublish") body.status = "draft";
    if (action === "publish") body.status = "published";

    setPending(true, "儲存中…");
    try {
      const saved = target.mode === "new" ? await deps.api.post<{ id?: unknown }>("/api/articles", body) : await deps.api.patch<{ id?: unknown }>(`/api/articles/${encodeURIComponent(target.id)}`, body);
      if (!isCurrent()) return;
      if (typeof saved?.id !== "string") throw new Error("bad shape");
      markClean(); // 儲存本身的導覽不算「離開未存的變更」
      deps.navigate(articlePath(saved.id));
    } catch (error) {
      if (!isCurrent()) return;
      setPending(false);
      showError(error instanceof ApiError ? error.message : "儲存失敗,請稍後再試");
    }
  }

  async function remove(): Promise<void> {
    if (pending || target.mode !== "edit") return;
    if (!deps.confirm("確定要刪除這篇文章嗎?此動作無法復原。")) return;
    errorBox.replaceChildren();
    setPending(true, "刪除中…");
    try {
      await deps.api.delete(`/api/articles/${encodeURIComponent(target.id)}`);
      if (!isCurrent()) return;
      markClean();
      deps.navigate("/");
    } catch (error) {
      if (!isCurrent()) return;
      setPending(false);
      showError(error instanceof ApiError ? error.message : "刪除失敗,請稍後再試");
    }
  }

  // ---- 新增標籤:輸入時以 datalist 建議既有名稱;同名(不分大小寫)直接勾選,否則建立後以「已勾選」加入 ----
  const newTag = el("input", { id: "editor-new-tag", type: "text", list: "editor-tag-suggestions", maxlength: "50", autocomplete: "off" });
  const suggestions = el("datalist", { id: "editor-tag-suggestions" }, ...tagBoxes.map((t) => el("option", { value: t.name })));
  const tagPicker = el("fieldset", { class: "tag-picker" }, el("legend", {}, "標籤"), ...tagBoxes.map((t) => t.label));

  async function addTag(): Promise<void> {
    if (pending) return;
    errorBox.replaceChildren();
    const name = newTag.value.trim();
    if (name === "") return showError("請輸入標籤名稱");
    const existing = tagBoxes.find((t) => t.name.toLowerCase() === name.toLowerCase());
    if (existing) {
      existing.box.checked = true;
      newTag.value = "";
      status.textContent = `標籤「${existing.name}」已存在,已為你勾選`;
      return;
    }
    setPending(true, "新增標籤中…");
    try {
      const created = await deps.api.post<{ id?: unknown; name?: unknown }>("/api/tags", { name });
      if (!isCurrent()) return;
      if (typeof created?.id !== "string" || typeof created.name !== "string") throw new Error("bad shape");
      const entry = tagEntry({ id: created.id, name: created.name }, true);
      tagBoxes.push(entry);
      tagPicker.insertBefore(entry.label, tagAdd);
      suggestions.append(el("option", { value: entry.name }));
      newTag.value = "";
      setPending(false, `已新增標籤「${entry.name}」`);
    } catch (error) {
      if (!isCurrent()) return;
      setPending(false);
      showError(error instanceof ApiError ? error.message : "新增標籤失敗,請稍後再試");
    }
  }
  const addTagButton = actionButton("新增標籤", "ghost", () => void addTag());
  newTag.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault(); // Enter 只新增標籤,不送出文章
    void addTag();
  });
  const tagAdd = el("div", { class: "tag-add" }, el("label", { for: "editor-new-tag" }, "新增標籤"), " ", newTag, suggestions, " ", addTagButton);
  tagPicker.append(tagAdd);

  const actions = el("div", { class: "editor-actions" });
  if (article?.status === "published") {
    actions.append(actionButton("儲存", "primary", () => void submit("save")), actionButton("取消發布", "ghost", () => void submit("unpublish")));
  } else {
    actions.append(actionButton("儲存草稿", "ghost", () => void submit("draft")), actionButton("發布", "primary", () => void submit("publish")));
  }
  if (target.mode === "edit") actions.append(actionButton("刪除", "danger", () => void remove()));

  const form = el(
    "form",
    { id: "editor-form", novalidate: true },
    el("label", { for: "editor-title" }, "標題"),
    title,
    el("label", { for: "editor-category" }, "分類"),
    category,
    tagPicker,
    el("span", { id: "editor-content-label", class: "field-label" }, "內文"),
    editorHost,
    errorBox,
    status,
    actions,
  );
  form.addEventListener("submit", (event) => event.preventDefault()); // Enter 不會意外送出
  // 附件要掛在「已存在的文章」上:新文章先儲存草稿才有附件區;編輯既有文章時在表單之後載入(失敗不影響編輯)
  const attachmentsHost = el("div", { id: "attachments-host" });
  section.replaceChildren(
    el("h1", {}, target.mode === "new" ? "新增文章" : "編輯文章"),
    form,
    target.mode === "edit" ? attachmentsHost : el("p", { id: "attachments-hint" }, "先儲存草稿,才能加附件"),
  );
  deps.setLeaveGuard?.({ isDirty: () => snapshot() !== baseline, message: "有尚未儲存的變更,確定要離開嗎?" });
  if (target.mode === "edit") void renderAttachmentsPanel(attachmentsHost, { api: deps.api, confirm: deps.confirm, putFile: deps.putFile }, target.id);
}
