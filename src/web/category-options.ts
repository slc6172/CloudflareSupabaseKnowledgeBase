import { el } from "./dom.ts";

export interface CategoryNode {
  id: string;
  name: string;
  parentId: string | null;
}

// 分類選項的唯一來源(編輯頁、管理頁的搬移目標、批次工具列的改分類共用)。
// 大分類在前,每個大分類後面緊跟著它的子分類;父分類不存在的孤兒不顯示。名稱一律以文字節點呈現。
export function orderedCategories<T extends CategoryNode>(categories: readonly T[]): Array<{ category: T; child: boolean }> {
  const out: Array<{ category: T; child: boolean }> = [];
  for (const root of categories.filter((c) => c.parentId === null)) {
    out.push({ category: root, child: false });
    for (const c of categories.filter((x) => x.parentId === root.id)) out.push({ category: c, child: true });
  }
  return out;
}

export interface CategoryOptionsConfig {
  /** 空值選項的文字;null = 不要空值選項。預設「(未分類)」 */
  emptyLabel?: string | null;
  /** 只列大分類(搬移目標) */
  topLevelOnly?: boolean;
  /** 排除這些分類 id(例如搬移時不能選自己) */
  exclude?: readonly string[];
}

export function categoryOptions(categories: readonly CategoryNode[], config: CategoryOptionsConfig = {}): HTMLOptionElement[] {
  const emptyLabel = config.emptyLabel === undefined ? "(未分類)" : config.emptyLabel;
  const options: HTMLOptionElement[] = emptyLabel === null ? [] : [el("option", { value: "" }, emptyLabel)];
  for (const { category, child } of orderedCategories(categories)) {
    if ((config.topLevelOnly && child) || config.exclude?.includes(category.id)) continue;
    options.push(el("option", { value: category.id }, child ? `└ ${category.name}` : category.name));
  }
  return options;
}
