// 最小的 DOM 建構輔助。全站不使用 innerHTML / insertAdjacentHTML / document.write:
// 一律以 createElement + setAttribute + 文字節點建構,所以任何字串都只會被當成「文字」(也是 Trusted Types 的前提)。
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | boolean> = {},
  ...children: Array<Node | string>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value === true) node.setAttribute(name, "");
    else if (value !== false) node.setAttribute(name, value);
  }
  for (const child of children) node.append(typeof child === "string" ? document.createTextNode(child) : child);
  return node;
}
