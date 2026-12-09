// 登入防護以「來源 IP」計數,但 IP 本身絕不進入任何儲存或日誌:
// 先正規化(IPv6 以 /64 為單位,攻擊者換後 64 位元躲不掉計數),再以 HMAC-SHA256(加鹽)取前 32 位十六進位。
// 沒有鹽的雜湊等於明文(IPv4 位址空間太小,可窮舉還原),所以鹽太短就直接丟錯。
const UNKNOWN = "unknown";

function parseIpv4(text: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (!m) return null;
  const octets = m.slice(1).map((part) => {
    // 拒絕前導零(寫法有歧義,例如 007 可能被當成八進位)
    if (part.length > 1 && part.startsWith("0")) return NaN;
    return Number(part);
  });
  return octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? octets : null;
}

function parseIpv6(raw: string): number[] | null {
  let text = raw.split("%")[0]!.toLowerCase(); // 去掉 zone id
  // 結尾內嵌 IPv4(例如 ::ffff:203.0.113.7)→ 換成兩個十六進位組
  const tail = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (tail) {
    const v4 = parseIpv4(tail[1]!);
    if (!v4) return null;
    text = `${text.slice(0, -tail[1]!.length)}${((v4[0]! << 8) | v4[1]!).toString(16)}:${((v4[2]! << 8) | v4[3]!).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const groupsOf = (part: string) => (part === "" ? [] : part.split(":"));
  const head = groupsOf(halves[0]!);
  const rest = halves.length === 2 ? groupsOf(halves[1]!) : [];
  const all = [...head, ...rest];
  if (!all.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  if (halves.length === 2) {
    if (head.length + rest.length > 7) return null;
    const fill = new Array<string>(8 - head.length - rest.length).fill("0");
    return [...head, ...fill, ...rest].map((g) => parseInt(g, 16));
  }
  return head.length === 8 ? head.map((g) => parseInt(g, 16)) : null;
}

export function normalizeIp(input: string | null | undefined): string {
  const text = (input ?? "").trim();
  if (text === "") return UNKNOWN;
  if (!text.includes(":")) {
    const v4 = parseIpv4(text);
    return v4 ? v4.join(".") : UNKNOWN;
  }
  const groups = parseIpv6(text);
  if (!groups) return UNKNOWN;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return [groups[6]! >> 8, groups[6]! & 255, groups[7]! >> 8, groups[7]! & 255].join(".");
  }
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(":")}::/64`;
}

export function createIpHasher(salt: string): (ip: string | null | undefined) => Promise<string> {
  if (salt.trim().length < 16) throw new Error("LIMITER_SALT 太短(至少 16 個字元)");
  const keyPromise = crypto.subtle.importKey("raw", new TextEncoder().encode(salt), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return async (ip) => {
    const signature = await crypto.subtle.sign("HMAC", await keyPromise, new TextEncoder().encode(normalizeIp(ip)));
    return [...new Uint8Array(signature)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
  };
}
