// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { categoryOptions, orderedCategories } from "../../src/web/category-options.ts";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const D = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const ORPHAN = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

// 資料刻意亂序:子分類排在父分類前面、兩個大分類交錯
const cats = [
  { id: C, name: "前端", parentId: A },
  { id: B, name: "料理", parentId: null },
  { id: A, name: "程式", parentId: null },
  { id: D, name: "後端", parentId: A },
];
const pairs = (options: HTMLOptionElement[]) => options.map((o) => [o.value, o.textContent]);

describe("orderedCategories", () => {
  it("大分類在前,每個大分類後面緊跟著它自己的子分類(child 標記);保留原本的相對順序", () => {
    expect(orderedCategories(cats).map((x) => [x.category.id, x.child])).toEqual([[B, false], [A, false], [C, true], [D, true]]);
  });

  it("父分類不存在的孤兒子分類不顯示(資料庫外鍵不會讓它發生,但不能讓它變成頂層選項)", () => {
    expect(orderedCategories([...cats, { id: ORPHAN, name: "孤兒", parentId: "ffffffff-ffff-4fff-8fff-ffffffffffff" }]).map((x) => x.category.id)).not.toContain(ORPHAN);
  });
});

describe("categoryOptions", () => {
  it("第一個是空值選項(預設「(未分類)」),接著依階層排序,子分類加「└ 」前綴", () => {
    expect(pairs(categoryOptions(cats))).toEqual([["", "(未分類)"], [B, "料理"], [A, "程式"], [C, "└ 前端"], [D, "└ 後端"]]);
  });

  it("emptyLabel 可自訂;emptyLabel: null 表示不要空值選項", () => {
    expect(pairs(categoryOptions(cats, { emptyLabel: "最上層" }))[0]).toEqual(["", "最上層"]);
    expect(pairs(categoryOptions(cats, { emptyLabel: null }))[0]).toEqual([B, "料理"]);
  });

  it("topLevelOnly:只列大分類(搬移目標用)", () => {
    expect(pairs(categoryOptions(cats, { emptyLabel: "最上層", topLevelOnly: true }))).toEqual([["", "最上層"], [B, "料理"], [A, "程式"]]);
  });

  it("exclude:排除指定的分類(例如搬移時不能選自己);被排除的大分類不影響其他分類", () => {
    expect(pairs(categoryOptions(cats, { emptyLabel: null, topLevelOnly: true, exclude: [A] }))).toEqual([[B, "料理"]]);
  });

  it("名稱一律是文字,不被當成 HTML", () => {
    const [, option] = categoryOptions([{ id: A, name: "<img src=x onerror=alert(1)>", parentId: null }]);
    expect(option!.textContent).toBe("<img src=x onerror=alert(1)>");
    expect(option!.children).toHaveLength(0);
  });
});
