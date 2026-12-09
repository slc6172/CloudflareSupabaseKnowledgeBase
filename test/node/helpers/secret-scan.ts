// 簡單、可測試的密鑰掃描器。目的是擋「不小心貼進程式碼庫」,不取代供應商端的洩漏偵測。
const RULES: ReadonlyArray<readonly [name: string, pattern: RegExp]> = [
  ["supabase secret key", /sb_secret_[A-Za-z0-9_-]{20,}/],
  ["legacy JWT 型金鑰(anon / service_role)", /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ["PEM 私鑰", /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/],
  ["age 私鑰", /AGE-SECRET-KEY-1[A-Z0-9]{20,}/],
  ["Google API key", /AIza[0-9A-Za-z_-]{35}/],
  ["Cloudflare API token 指派", /CLOUDFLARE_API_TOKEN\s*[=:]\s*["']?[A-Za-z0-9_-]{30,}/],
];

export function scanText(text: string): string[] {
  return RULES.filter(([, pattern]) => pattern.test(text)).map(([name]) => name);
}
