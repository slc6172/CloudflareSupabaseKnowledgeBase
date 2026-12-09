// 安全標頭的單一事實來源。
// - Worker 回應:由 withSecurityHeaders() 套用。
// - 靜態資產回應:Cloudflare 的 `_headers` 檔不會套用到 Worker 產生的回應(反之亦然),
//   所以建置時由同一份來源產生 `_headers`(見 vite.config.ts),兩邊不會各寫一份而漂移。
// 此檔刻意沒有任何 import,讓 Node 腳本(建置、煙霧測試)與 Worker 都能直接載入。

// 基準 CSP:以 default-src 'none' 起手,只開空殼首頁需要的最小來源。
// 之後各票只能「附帶測試」地放寬:05(編輯器)、09(Supabase 直傳)、10(pdf.js worker:worker-src 'self')。
// 已為 Turnstile 放寬兩處(已依 Cloudflare 官方文件查證):script-src 與 frame-src 的 challenges.cloudflare.com。
export const CSP_DIRECTIVES: Readonly<Record<string, readonly string[]>> = {
  "default-src": ["'none'"],
  "script-src": ["'self'", "https://challenges.cloudflare.com"],
  "style-src": ["'self'"],
  "img-src": ["'self'", "data:"],
  "font-src": ["'self'"],
  "connect-src": ["'self'"],
  "frame-src": ["https://challenges.cloudflare.com"],
  // 自託管 pdf.js 的 worker 檔與頁面同源('self');同源時 pdf.js 不需要 blob: 包裝。
  "worker-src": ["'self'"],
  "manifest-src": ["'self'"],
  "base-uri": ["'none'"],
  "form-action": ["'self'"],
  "frame-ancestors": ["'none'"],
  "object-src": ["'none'"],
  "require-trusted-types-for": ["'script'"],
};

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

// 只接受「看得出是一個明確主機」的 https origin(本機開發 / e2e 的 http 僅限 loopback);萬用字元、帳密、不合格的一律 null。
// 回傳 origin(路徑、查詢、片段都會被丟掉)。瀏覽器直傳 Supabase Storage,connect-src 只放行這個專案的 origin。
export function supabaseOriginFromUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  // 協定後的 :// 之後要馬上是主機字元(WHATWG 解析器會把 https:///x 當成主機 x)
  if (!/^https?:\/\/[^/\\?#]/i.test(text)) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.username !== "" || url.password !== "" || url.hostname === "" || url.hostname.includes("*")) return null;
  if (url.protocol === "https:") return url.origin;
  return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname) ? url.origin : null;
}

export interface SecurityHeaderOptions {
  /** 專案的 Supabase 網址(只取 origin);不合格或沒給 → connect-src 維持只有 'self' */
  supabaseOrigin?: string | null;
}

export function buildCsp(options: SecurityHeaderOptions = {}): string {
  const origin = supabaseOriginFromUrl(options.supabaseOrigin);
  return Object.entries(CSP_DIRECTIVES)
    .map(([name, sources]) => `${name} ${(name === "connect-src" && origin ? [...sources, origin] : sources).join(" ")}`)
    .join("; ");
}

const PERMISSIONS_POLICY = [
  "accelerometer", "camera", "geolocation", "gyroscope", "magnetometer",
  "microphone", "payment", "usb",
]
  .map((feature) => `${feature}=()`)
  .join(", ");

export function securityHeaders(options: SecurityHeaderOptions = {}): Record<string, string> {
  return {
    "Content-Security-Policy": buildCsp(options),
    "Strict-Transport-Security": "max-age=63072000; includeSubDomains",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Permissions-Policy": PERMISSIONS_POLICY,
  };
}

export function withSecurityHeaders(response: Response, options: SecurityHeaderOptions = {}): Response {
  const wrapped = new Response(response.body, response);
  for (const [name, value] of Object.entries(securityHeaders(options))) {
    // 路由自訂了 CSP(例如附件下載的 `default-src 'none'; sandbox`)就不覆蓋——頁面 CSP 沒有 sandbox,蓋掉會讓附件失去沙箱
    if (name === "Content-Security-Policy" && wrapped.headers.has(name)) continue;
    wrapped.headers.set(name, value);
  }
  return wrapped;
}

// Cloudflare Static Assets 的 `_headers` 檔內容。只對 /* 設一條規則,值與 Worker 回應完全相同。
export function renderHeadersFile(options: SecurityHeaderOptions = {}): string {
  const lines = ["/*"];
  for (const [name, value] of Object.entries(securityHeaders(options))) {
    lines.push(`  ${name}: ${value}`);
  }
  return `${lines.join("\n")}\n`;
}
