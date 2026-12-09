import { ApiError, type Api } from "./api.ts";
import type { Summary } from "./article-items.ts";
import { categoryOptions, type CategoryNode } from "./category-options.ts";
import { el } from "./dom.ts";

// 列表頁的批次工具列(擁有者專用)。
// - 每篇文章前一個勾選框;「全選本頁」只管目前這一頁(列表一頁最多 20 篇,遠低於後端的 100 篇上限)。
// - 所有名稱 / 標題以文字節點或屬性值呈現,不經任何 HTML 解析。
// - 選取狀態只存在於這個工具列;列表重新渲染(換頁、換篩選、操作成功)時整個重建,選取自然清空。
export interface BatchDeps {
  api: Api;
  confirm: (message: string) => boolean;
  /** 操作成功後由呼叫端重新載入列表,並把訊息顯示在新畫面 */
  onDone: (message: string) => void;
  /** 列表畫面是否還是最新的(過期回應守衛) */
  isCurrent: () => boolean;
}

const ACTION_FAILED = "操作失敗,請稍後再試";
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const MAX_TITLES_IN_CONFIRM = 5;
const MAX_BATCH_TAGS = 20; // 與後端 batch_add_tags 的上限一致

interface TagItem {
  id: string;
  name: string;
}

// 後端回 { count };不信任形狀,任何不是非負整數的值都當成失敗(不要對使用者說出一個編造的筆數)
function countOf(result: unknown): number {
  const count = typeof result === "object" && result !== null ? (result as { count?: unknown }).count : undefined;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 0) throw new Error("bad shape");
  return count;
}

export function mountBatchToolbar(list: HTMLElement, items: readonly Summary[], deps: BatchDeps): HTMLElement {
  const selected = new Set<string>();

  const selectAll = el("input", { id: "batch-select-all", type: "checkbox" });
  selectAll.disabled = items.length === 0;
  const count = el("span", { id: "batch-count", role: "status" }, "已選 0 篇");
  const actions = ["改分類", "加標籤", "刪除"].map((label) => {
    const button = el("button", { type: "button", class: "btn batch-action" }, label);
    button.disabled = true;
    return button;
  });
  const message = el("p", { id: "batch-message", role: "status" });
  const toolbar = el(
    "div",
    { id: "batch-toolbar", role: "toolbar", "aria-label": "批次操作", "data-active": "false" },
    el("label", { class: "batch-select-all" }, selectAll, " 全選本頁"),
    count,
    ...actions,
    message,
  );
  const [categoryButton, tagButton, deleteButton] = actions as [HTMLButtonElement, HTMLButtonElement, HTMLButtonElement];
  let busy = false;

  const boxes: HTMLInputElement[] = [];
  items.forEach((item, index) => {
    const box = el("input", { type: "checkbox", class: "batch-select", "data-id": item.id, "aria-label": `選取「${item.title}」` });
    box.addEventListener("change", () => {
      if (box.checked) selected.add(item.id);
      else selected.delete(item.id);
      sync();
    });
    boxes.push(box);
    list.children[index]?.prepend(box);
  });

  selectAll.addEventListener("change", () => {
    for (const box of boxes) box.checked = selectAll.checked;
    selected.clear();
    if (selectAll.checked) for (const item of items) selected.add(item.id);
    sync();
  });

  function sync(): void {
    count.textContent = `已選 ${selected.size} 篇`;
    selectAll.checked = items.length > 0 && selected.size === items.length;
    selectAll.indeterminate = selected.size > 0 && selected.size < items.length;
    selectAll.disabled = busy || items.length === 0;
    toolbar.setAttribute("data-active", String(selected.size > 0));
    for (const button of actions) button.disabled = busy || selected.size === 0;
    for (const box of boxes) box.disabled = busy;
    if (selected.size === 0) closePanel(false); // 沒有對象就不能套用
    for (const control of panel?.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>("button, input, select") ?? []) control.disabled = busy;
  }

  const selectedIds = () => items.filter((item) => selected.has(item.id)).map((item) => item.id);
  const setMessage = (text: string, kind: "status" | "alert") => {
    message.textContent = text;
    message.setAttribute("role", kind);
    message.className = kind === "alert" ? "form-error" : "";
  };

  /** 所有批次動作都經過這裡:防重送(進行中全部停用)、錯誤顯示;成功交給 onDone;畫面已過期就什麼都不做 */
  async function run(work: () => Promise<string>): Promise<void> {
    if (busy || selected.size === 0) return;
    busy = true;
    setMessage("", "status");
    sync();
    try {
      const done = await work();
      if (deps.isCurrent()) deps.onDone(done);
    } catch (error) {
      if (deps.isCurrent()) setMessage(error instanceof ApiError ? error.message : ACTION_FAILED, "alert");
    } finally {
      busy = false;
      if (deps.isCurrent()) sync();
    }
  }

  deleteButton.addEventListener("click", () => {
    if (busy || selected.size === 0) return;
    const ids = selectedIds();
    const titles = items.filter((item) => selected.has(item.id)).map((item) => `・${item.title}`);
    const shown = titles.slice(0, MAX_TITLES_IN_CONFIRM).join("\n");
    const more = titles.length > MAX_TITLES_IN_CONFIRM ? `\n…等共 ${titles.length} 篇` : "";
    if (!deps.confirm(`刪除這 ${ids.length} 篇文章?\n${shown}${more}\n此操作無法復原。`)) return;
    void run(async () => `已刪除 ${countOf(await deps.api.post("/api/articles/batch/delete", { ids }))} 篇文章`);
  });

  // ---- 改分類 / 加標籤的面板(同時只開一個)----
  let panel: HTMLElement | null = null;
  let panelOpener: HTMLButtonElement | null = null;
  let loading = false;

  function closePanel(refocus: boolean): void {
    panel?.remove();
    if (refocus) panelOpener?.focus();
    panel = null;
    panelOpener = null;
  }
  function openPanel(content: Array<Node | string>, opener: HTMLButtonElement, focusEl: HTMLElement): HTMLFormElement {
    closePanel(false);
    const cancel = el("button", { type: "button", class: "btn btn-cancel" }, "取消");
    cancel.addEventListener("click", () => closePanel(true));
    const form = el("form", {}, ...content, el("button", { type: "submit", class: "btn" }, "套用"), cancel);
    panel = el("div", { id: "batch-panel" }, form);
    panelOpener = opener;
    panel.addEventListener("keydown", (event) => {
      if (event.key === "Escape") closePanel(true);
    });
    toolbar.append(panel);
    focusEl.focus();
    return form;
  }

  // 分類 / 標籤只在第一次需要時載入(擁有者進列表頁不會白白多兩個請求);失敗不快取,下次再按會重試
  let categories: CategoryNode[] | null = null;
  let tags: TagItem[] | null = null;
  async function loadCategories(): Promise<CategoryNode[]> {
    if (categories) return categories;
    const data = await deps.api.get<{ categories?: unknown }>("/api/categories");
    if (!Array.isArray(data?.categories) || !data.categories.every((c) => isRecord(c) && typeof c.id === "string" && typeof c.name === "string" && (c.parentId === null || typeof c.parentId === "string"))) throw new Error("bad shape");
    return (categories = data.categories as CategoryNode[]);
  }
  async function loadTags(): Promise<TagItem[]> {
    if (tags) return tags;
    const data = await deps.api.get<{ tags?: unknown }>("/api/tags");
    if (!Array.isArray(data?.tags) || !data.tags.every((t) => isRecord(t) && typeof t.id === "string" && typeof t.name === "string")) throw new Error("bad shape");
    return (tags = data.tags as TagItem[]);
  }
  /** 載入資料並開面板;過程中重複點擊忽略;載入完成時畫面已過期或選取已清空就不開 */
  async function withLoaded<T>(load: () => Promise<T>, failText: string, open: (data: T) => void): Promise<void> {
    if (busy || loading || selected.size === 0) return;
    loading = true;
    setMessage("", "status");
    try {
      const data = await load();
      if (deps.isCurrent() && selected.size > 0) open(data);
    } catch (error) {
      if (deps.isCurrent()) setMessage(error instanceof ApiError ? error.message : failText, "alert");
    } finally {
      loading = false;
    }
  }

  categoryButton.addEventListener("click", () => {
    void withLoaded(loadCategories, "無法載入分類,請稍後再試", (all) => {
      const select = el("select", { "aria-label": "改到分類" }, ...categoryOptions(all));
      const form = openPanel([el("label", {}, "改到分類 ", select), " "], categoryButton, select);
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        const ids = selectedIds();
        const target = select.value === "" ? null : select.value;
        const name = target === null ? null : (all.find((c) => c.id === target)?.name ?? null);
        void run(async () => {
          const done = countOf(await deps.api.post("/api/articles/batch/category", { ids, categoryId: target }));
          return name === null ? `已將 ${done} 篇文章改為未分類` : `已將 ${done} 篇文章改為「${name}」`;
        });
      });
    });
  });

  tagButton.addEventListener("click", () => {
    void withLoaded(loadTags, "無法載入標籤,請稍後再試", (all) => {
      if (all.length === 0) {
        openPanel([el("p", {}, "還沒有標籤,請先到管理頁新增")], tagButton, tagButton).querySelector("button[type=submit]")!.remove();
        return;
      }
      const checks = all.map((tag) => ({ tag, box: el("input", { type: "checkbox", class: "batch-tag", value: tag.id }) }));
      const group = el("fieldset", { class: "batch-tags" }, el("legend", {}, "加上標籤"), ...checks.map(({ tag, box }) => el("label", { class: "batch-tag-option" }, box, ` ${tag.name}`)));
      const form = openPanel([group], tagButton, checks[0]!.box);
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        if (busy) return;
        const tagIds = checks.filter(({ box }) => box.checked).map(({ tag }) => tag.id);
        if (tagIds.length === 0) return setMessage("請選擇標籤", "alert");
        if (tagIds.length > MAX_BATCH_TAGS) return setMessage(`一次最多選 ${MAX_BATCH_TAGS} 個標籤`, "alert");
        const ids = selectedIds();
        void run(async () => `已為 ${countOf(await deps.api.post("/api/articles/batch/tags", { ids, tagIds }))} 篇文章加上 ${tagIds.length} 個標籤`);
      });
    });
  });

  list.before(toolbar);
  return toolbar;
}
