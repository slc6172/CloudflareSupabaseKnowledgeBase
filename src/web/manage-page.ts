import { ApiError, type Api } from "./api.ts";
import { categoryOptions, orderedCategories } from "./category-options.ts";
import { el } from "./dom.ts";

// 分類與標籤管理頁(擁有者專用;由 app 動態載入,不計入初始路由體積)。
// - 所有名稱以文字節點呈現,不經任何 HTML 解析。
// - 過期回應守衛:每次渲染遞增該容器的世代;晚到的回應不能蓋掉新畫面。
export interface ManageDeps {
  api: Api;
  /** 不是擁有者時整頁導向登入 */
  goToLogin: () => void;
  isOwner: () => Promise<boolean>;
  /** 破壞性操作的二次確認 */
  confirm: (message: string) => boolean;
}

interface CategoryRow {
  id: string;
  name: string;
  parentId: string | null;
  articleCount: number;
}
interface TagRow {
  id: string;
  name: string;
  articleCount: number;
}
interface Taxonomy {
  categories: CategoryRow[];
  tags: TagRow[];
}

const generations = new WeakMap<HTMLElement, number>();
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

// 不信任回應形狀:任何一列不合格就整份丟掉(畫一半的管理畫面比錯誤訊息更危險)
function parseTaxonomy(data: unknown): Taxonomy | null {
  if (!isObj(data) || !Array.isArray(data.categories) || !Array.isArray(data.tags)) return null;
  const categories: CategoryRow[] = [];
  for (const c of data.categories) {
    if (!isObj(c) || typeof c.id !== "string" || typeof c.name !== "string" || !(c.parentId === null || typeof c.parentId === "string") || !isCount(c.articleCount)) return null;
    categories.push({ id: c.id, name: c.name, parentId: c.parentId, articleCount: c.articleCount });
  }
  const tags: TagRow[] = [];
  for (const t of data.tags) {
    if (!isObj(t) || typeof t.id !== "string" || typeof t.name !== "string" || !isCount(t.articleCount)) return null;
    tags.push({ id: t.id, name: t.name, articleCount: t.articleCount });
  }
  return { categories, tags };
}

const MAX_CATEGORY_NAME = 100;
const MAX_TAG_NAME = 50;
const LOAD_FAILED = "載入失敗,請稍後再試";
const ACTION_FAILED = "操作失敗,請稍後再試";
const errorText = (error: unknown, fallback: string) => (error instanceof ApiError ? error.message : fallback);

export async function renderManagePage(root: HTMLElement, deps: ManageDeps): Promise<void> {
  const generation = (generations.get(root) ?? 0) + 1;
  generations.set(root, generation);
  const isCurrent = () => generations.get(root) === generation;

  const status = el("p", { id: "manage-status", role: "status" }, "載入中…");
  const message = el("p", { id: "manage-message", role: "status" });
  const body = el("div", { id: "manage-body" });
  const section = el("section", { id: "manage" }, el("h1", {}, "分類與標籤管理"), status, message, body);
  root.replaceChildren(section);

  const owner = await deps.isOwner().catch(() => false);
  if (!isCurrent()) return;
  if (!owner) {
    section.replaceChildren();
    deps.goToLogin();
    return;
  }

  const setMessage = (text: string, kind: "status" | "alert") => {
    message.textContent = text;
    message.setAttribute("role", kind);
    message.className = kind === "alert" ? "form-error" : "";
  };

  // ---- 新增表單(只建一次;重新載入只重畫下面的列表)----
  const categoryName = el("input", { id: "new-category-name", name: "name", type: "text", maxlength: String(MAX_CATEGORY_NAME), autocomplete: "off" });
  const categoryParent = el("select", { id: "new-category-parent", name: "parent" });
  const categoryForm = el(
    "form",
    { id: "add-category-form" },
    el("label", { for: "new-category-name" }, "新增分類"),
    categoryName,
    el("label", { for: "new-category-parent" }, "父分類"),
    categoryParent,
    el("button", { type: "submit", class: "btn" }, "新增分類"),
  );
  const tagName = el("input", { id: "new-tag-name", name: "name", type: "text", maxlength: String(MAX_TAG_NAME), autocomplete: "off" });
  const tagForm = el("form", { id: "add-tag-form" }, el("label", { for: "new-tag-name" }, "新增標籤"), tagName, el("button", { type: "submit", class: "btn" }, "新增標籤"));
  const lists = el("div", { id: "manage-lists" });

  let busy = false;
  const setBusy = (next: boolean) => {
    busy = next;
    for (const button of section.querySelectorAll("button")) button.disabled = next;
  };

  // ---- 列內動作 ----
  let current: Taxonomy = { categories: [], tags: [] };
  let closeEditor: ((refocus: boolean) => void) | null = null;

  /** 掛上列內編輯框:同時只開一個(開新的會收起舊的);取消按鈕與 Escape 收起並把焦點還給觸發按鈕 */
  function mountEditor(form: HTMLFormElement, place: (form: HTMLFormElement) => void, button: HTMLButtonElement, focusEl: HTMLElement, hide?: HTMLElement): void {
    closeEditor?.(false);
    const close = (refocus: boolean) => {
      form.remove();
      if (hide) hide.hidden = false;
      if (closeEditor === close) closeEditor = null;
      if (refocus) button.focus();
    };
    closeEditor = close;
    form.querySelector(".btn-cancel")!.addEventListener("click", () => close(true));
    form.addEventListener("keydown", (event) => {
      if (event.key === "Escape") close(true);
    });
    if (hide) hide.hidden = true;
    place(form);
    focusEl.focus();
  }
  const cancelButton = () => el("button", { type: "button", class: "btn btn-cancel" }, "取消");
  const actionButton = (cls: string, text: string) => el("button", { type: "button", class: `btn ${cls}` }, text);

  function startRename(kind: "分類" | "標籤", currentName: string, max: number, nameEl: HTMLElement, button: HTMLButtonElement, save: (name: string) => Promise<unknown>): void {
    const input = el("input", { class: "rename-input", type: "text", maxlength: String(max), autocomplete: "off", "aria-label": `${kind}名稱` });
    input.value = currentName;
    const form = el("form", { class: "rename-form" }, input, el("button", { type: "submit", class: "btn" }, "儲存"), cancelButton());
    mountEditor(form, (f) => nameEl.after(f), button, input, nameEl);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (busy) return;
      const name = input.value.trim();
      if (name === "") return setMessage("請輸入名稱", "alert");
      if (name === currentName) return closeEditor?.(true);
      void run(async () => {
        await save(name);
        return `已將${kind}「${currentName}」改名為「${name}」`;
      });
    });
  }

  function startMove(c: CategoryRow, row: HTMLElement, button: HTMLButtonElement): void {
    const select = el("select", { class: "move-target", "aria-label": "移到" }, ...categoryOptions(current.categories, { emptyLabel: "(最上層)", topLevelOnly: true, exclude: [c.id] }));
    select.value = c.parentId ?? "";
    const form = el("form", { class: "move-form" }, select, el("button", { type: "submit", class: "btn" }, "確定"), cancelButton());
    mountEditor(form, (f) => row.append(f), button, select);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (busy) return;
      const target = select.value;
      if (target === (c.parentId ?? "")) return closeEditor?.(true);
      const targetName = current.categories.find((x) => x.id === target)?.name;
      void run(async () => {
        await deps.api.patch(`/api/categories/${c.id}`, { parentId: target === "" ? null : target });
        return targetName === undefined ? `已將分類「${c.name}」移到最上層` : `已將分類「${c.name}」移到「${targetName}」`;
      });
    });
  }

  function startMerge(t: TagRow, row: HTMLElement, button: HTMLButtonElement): void {
    const select = el(
      "select",
      { class: "merge-target", "aria-label": "合併到" },
      el("option", { value: "" }, "(選擇目標標籤)"),
      ...current.tags.filter((x) => x.id !== t.id).map((x) => el("option", { value: x.id }, x.name)),
    );
    const form = el("form", { class: "merge-form" }, select, el("button", { type: "submit", class: "btn" }, "合併"), cancelButton());
    mountEditor(form, (f) => row.append(f), button, select);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (busy) return;
      const target = current.tags.find((x) => x.id === select.value);
      if (!target) return setMessage("請選擇目標標籤", "alert");
      if (!deps.confirm(`將標籤「${t.name}」(${t.articleCount} 篇)合併到「${target.name}」?\n「${t.name}」會被刪除,它的文章會改為使用「${target.name}」。此操作無法復原。`)) return;
      void run(async () => {
        await deps.api.post(`/api/tags/${t.id}/merge`, { targetId: target.id });
        return `已將標籤「${t.name}」合併到「${target.name}」`;
      });
    });
  }

  function categoryNode(c: CategoryRow, children: CategoryRow[] = []): HTMLElement {
    const name = el("span", { class: "category-name" }, c.name);
    const rename = actionButton("btn-rename", "改名");
    const row = el("div", { class: "category-node__row" }, name, " ", el("span", { class: "category-count" }, `${c.articleCount} 篇`), " ", rename);
    rename.addEventListener("click", () => startRename("分類", c.name, MAX_CATEGORY_NAME, name, rename, (next) => deps.api.patch(`/api/categories/${c.id}`, { name: next })));
    if (children.length === 0) {
      // 有子分類的大分類不能搬到別人底下(只能留在最上層),所以不提供「搬移」
      const move = actionButton("btn-move", "搬移");
      move.addEventListener("click", () => startMove(c, row, move));
      row.append(" ", move);
    }
    const del = actionButton("btn-delete", "刪除");
    del.addEventListener("click", () => {
      if (busy) return;
      // 規則的最終防線在資料庫;這裡先提示,免得讓人確認完才被拒絕
      if (children.length > 0) return setMessage("這個分類底下還有子分類,請先移動或刪除它們", "alert");
      const affected = c.articleCount > 0 ? `這個分類有 ${c.articleCount} 篇文章,刪除後它們會變成「未分類」。` : "";
      if (!deps.confirm(`刪除分類「${c.name}」?${affected}此操作無法復原。`)) return;
      void run(async () => {
        await deps.api.delete(`/api/categories/${c.id}`);
        return `已刪除分類「${c.name}」`;
      });
    });
    row.append(" ", del);
    const item = el("li", { class: "category-node", "data-id": c.id }, row);
    if (children.length > 0) item.append(el("ul", { class: "category-children" }, ...children.map((child) => categoryNode(child))));
    return item;
  }

  function tagNode(t: TagRow): HTMLElement {
    const name = el("span", { class: "tag-name" }, t.name);
    const rename = actionButton("btn-rename", "改名");
    const row = el("div", { class: "tag-node__row" }, name, " ", el("span", { class: "tag-count" }, `${t.articleCount} 篇`), " ", rename);
    rename.addEventListener("click", () => startRename("標籤", t.name, MAX_TAG_NAME, name, rename, (next) => deps.api.patch(`/api/tags/${t.id}`, { name: next })));
    if (current.tags.length > 1) {
      const merge = actionButton("btn-merge", "合併");
      merge.addEventListener("click", () => startMerge(t, row, merge));
      row.append(" ", merge);
    }
    const del = actionButton("btn-delete", "刪除");
    del.addEventListener("click", () => {
      if (busy) return;
      const affected = t.articleCount > 0 ? `它會從 ${t.articleCount} 篇文章移除。` : "";
      if (!deps.confirm(`刪除標籤「${t.name}」?${affected}此操作無法復原。`)) return;
      void run(async () => {
        await deps.api.delete(`/api/tags/${t.id}`);
        return `已刪除標籤「${t.name}」`;
      });
    });
    row.append(" ", del);
    return el("li", { class: "tag-node", "data-id": t.id }, row);
  }

  function draw(taxonomy: Taxonomy): void {
    current = taxonomy;
    closeEditor = null; // 列表整個重畫,編輯框隨之消失
    categoryParent.replaceChildren(...categoryOptions(taxonomy.categories, { emptyLabel: "(大分類)", topLevelOnly: true }));
    const tree = el("ul", { class: "category-tree" });
    for (const { category, child } of orderedCategories(taxonomy.categories)) {
      if (child) continue;
      tree.append(categoryNode(category, taxonomy.categories.filter((c) => c.parentId === category.id)));
    }
    lists.replaceChildren(
      el("section", { id: "manage-categories" }, el("h2", {}, "分類"), taxonomy.categories.length === 0 ? el("p", {}, "還沒有分類") : tree),
      el(
        "section",
        { id: "manage-tags" },
        el("h2", {}, "標籤"),
        taxonomy.tags.length === 0 ? el("p", {}, "還沒有標籤") : el("ul", { class: "tag-manage-list" }, ...taxonomy.tags.map(tagNode)),
      ),
    );
  }

  async function fetchTaxonomy(): Promise<Taxonomy> {
    const parsed = parseTaxonomy(await deps.api.get<unknown>("/api/admin/taxonomy"));
    if (!parsed) throw new Error("bad shape");
    return parsed;
  }

  /** 重新載入列表;失敗顯示訊息並保留現有畫面 */
  async function refresh(): Promise<void> {
    try {
      const taxonomy = await fetchTaxonomy();
      if (isCurrent()) draw(taxonomy);
    } catch (error) {
      if (isCurrent()) setMessage(errorText(error, LOAD_FAILED), "alert");
    }
  }

  /** 所有會改資料的動作都經過這裡:防重送、錯誤顯示、成功後重新載入;畫面已被重新渲染就什麼都不做 */
  async function run(work: () => Promise<string>, onSuccess?: () => void): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      const text = await work();
      if (!isCurrent()) return;
      onSuccess?.();
      setMessage(text, "status");
      await refresh();
    } catch (error) {
      if (isCurrent()) setMessage(errorText(error, ACTION_FAILED), "alert");
    } finally {
      if (isCurrent()) setBusy(false);
    }
  }

  categoryForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const name = categoryName.value.trim();
    if (busy) return;
    if (name === "") return setMessage("請輸入名稱", "alert");
    const parentId = categoryParent.value;
    void run(
      async () => {
        await deps.api.post("/api/categories", parentId === "" ? { name } : { name, parentId });
        return `已新增分類「${name}」`;
      },
      () => {
        categoryName.value = "";
      },
    );
  });
  tagForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const name = tagName.value.trim();
    if (busy) return;
    if (name === "") return setMessage("請輸入名稱", "alert");
    void run(
      async () => {
        await deps.api.post("/api/tags", { name });
        return `已新增標籤「${name}」`;
      },
      () => {
        tagName.value = "";
      },
    );
  });

  let initial: Taxonomy;
  try {
    initial = await fetchTaxonomy();
  } catch (error) {
    if (!isCurrent()) return;
    status.textContent = "";
    setMessage(errorText(error, LOAD_FAILED), "alert");
    return;
  }
  if (!isCurrent()) return;
  status.textContent = "";
  body.append(categoryForm, tagForm, lists);
  draw(initial);
}
