// 工作階段 cookie。三個名稱都帶 __Host- 前綴:瀏覽器強制 Secure + Path=/ + 不得有 Domain,
// 子網域或不安全來源無法覆寫它們。全部 HttpOnly + SameSite=Strict。
export const COOKIE_NAMES = {
  access: "__Host-kb_at",
  refresh: "__Host-kb_rt",
  mode: "__Host-kb_mode",
} as const;

const FIXED_ATTRIBUTES = "Path=/; HttpOnly; Secure; SameSite=Strict";

// 值一律 encodeURIComponent:分號、換行、空白都被編碼,無法夾帶屬性或 Set-Cookie 標頭。
export function serializeCookie(name: string, value: string, options: { maxAge?: number } = {}): string {
  const maxAge = options.maxAge === undefined ? "" : `; Max-Age=${Math.max(0, Math.floor(options.maxAge))}`;
  return `${name}=${encodeURIComponent(value)}; ${FIXED_ATTRIBUTES}${maxAge}`;
}

// 清除要用與設定時相同的屬性,否則瀏覽器不會把它當成同一個 cookie。
export function clearCookie(name: string): string {
  return `${name}=; ${FIXED_ATTRIBUTES}; Max-Age=0`;
}

export function parseCookies(header: string | null): Record<string, string> {
  // 無原型的物件:cookie 名稱是客戶端決定的,不能讓 "constructor" / "__proto__" 之類的名稱碰到 Object.prototype。
  const result: Record<string, string> = Object.create(null) as Record<string, string>;
  if (!header) return result;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    if (name === "" || Object.hasOwn(result, name)) continue;
    try {
      result[name] = decodeURIComponent(part.slice(idx + 1).trim());
    } catch {
      // 壞掉的編碼:忽略該項
    }
  }
  return result;
}
