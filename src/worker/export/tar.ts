// 匯出附件用的 tar(ustar)寫入器:純函式,只產生標頭、補齊與結尾;檔案資料由呼叫端串流透傳。
// 為什麼是 tar、不是 zip:zip 要對每個位元組算 CRC-32;Workers 免費方案每個請求只有 10 毫秒 CPU(等網路的時間不算),
// 大檔案根本算不完。tar 的資料區不需要任何雜湊,透傳幾乎不耗 CPU。Windows 10+、macOS、Linux 都能直接解開。
const BLOCK = 512;
const MAX_SIZE = 8 * 1024 ** 3 - 1; // 11 位八進位
const MAX_OCTAL_11 = 8 ** 11 - 1;
const NAME_MAX = 100;
const PREFIX_MAX = 155;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const encoder = new TextEncoder();
const byteLength = (s: string) => encoder.encode(s).length;

export interface TarEntry {
  /** 相對路徑(以 / 分隔,不得為空、絕對、含 .. 或空段) */
  path: string;
  /** 檔案位元組數(資料區必須剛好是這麼多位元組) */
  size: number;
  /** 修改時間(Unix 秒) */
  mtime: number;
}

/** 兩個全零區塊:tar 的結尾 */
export const TAR_END = new Uint8Array(2 * BLOCK);

/** 資料區之後要補多少個零位元組才對齊 512 */
export function paddingFor(size: number): number {
  return (BLOCK - (size % BLOCK)) % BLOCK;
}

function splitPath(path: string): { prefix: string; name: string } {
  if (path === "" || path.includes("\0")) throw new RangeError("不合法的 tar 路徑");
  // 絕對路徑("/a")與連續斜線("a//b")都會產生空段,在這裡一併擋下;".." 段不允許(解開時不得跑出目的資料夾)
  const segments = path.split("/");
  if (segments.some((s) => s === "" || s === "..")) throw new RangeError("不合法的 tar 路徑");
  if (byteLength(path) <= NAME_MAX) return { prefix: "", name: path };
  // 從右邊找第一個讓 prefix ≤ 155 且 name ≤ 100 位元組的 '/'
  for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
    const prefix = path.slice(0, i);
    const name = path.slice(i + 1);
    if (byteLength(name) <= NAME_MAX && byteLength(prefix) <= PREFIX_MAX) return { prefix, name };
  }
  throw new RangeError("tar 路徑太長");
}

function putText(block: Uint8Array, offset: number, value: string) {
  block.set(encoder.encode(value), offset);
}
const octal = (n: number, digits: number) => n.toString(8).padStart(digits, "0");

export function tarHeader(entry: TarEntry): Uint8Array {
  if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > MAX_SIZE) throw new RangeError("不合法的 tar 檔案大小");
  if (!Number.isSafeInteger(entry.mtime) || entry.mtime < 0 || entry.mtime > MAX_OCTAL_11) throw new RangeError("不合法的 tar 修改時間");
  const { prefix, name } = splitPath(entry.path);

  const block = new Uint8Array(BLOCK);
  putText(block, 0, name); // name(100)
  putText(block, 100, "0000644\0"); // mode
  putText(block, 108, "0000000\0"); // uid
  putText(block, 116, "0000000\0"); // gid
  putText(block, 124, `${octal(entry.size, 11)}\0`); // size
  putText(block, 136, `${octal(entry.mtime, 11)}\0`); // mtime
  block.fill(0x20, 148, 156); // chksum:計算時視為 8 個空白
  putText(block, 156, "0"); // typeflag:一般檔案
  putText(block, 257, "ustar\0"); // magic
  putText(block, 263, "00"); // version
  putText(block, 345, prefix); // prefix(155)
  const sum = block.reduce((a, b) => a + b, 0);
  putText(block, 148, `${octal(sum, 6)}\0 `);
  return block;
}

// 檔名淨化:匯出的檔案會被解到使用者的電腦上,原始檔名來自上傳者,不能信任。
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\s/\\:*?"<>|]/gu;

export function sanitizeFileName(input: string, maxBytes: number): string {
  let name = input.normalize("NFC").replace(UNSAFE, "_");
  name = name.replace(/^[._]+/, "").replace(/\.+$/, ""); // 不以點開頭(不產生隱藏檔或 ..)、不以點結尾(Windows)
  if (name === "") return "file";
  if (byteLength(name) <= maxBytes) return name;

  // 保留短的副檔名;其餘以字元為單位截斷,不切壞 UTF-8
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 && name.length - dot <= 11 ? name.slice(dot) : "";
  const stem = ext ? name.slice(0, dot) : name;
  const room = maxBytes - byteLength(ext);
  let out = "";
  let used = 0;
  for (const ch of stem) {
    const size = byteLength(ch);
    if (used + size > room) break;
    out += ch;
    used += size;
  }
  return out === "" ? "file" : out + ext;
}

/** <文章 id>/<附件 id>__<淨化後的檔名>:整體一定放得下 ustar 的 prefix(文章 id)+ name(≤ 100 位元組) */
export function entryPath(articleId: string, attachmentId: string, fileName: string): string {
  if (!UUID.test(articleId) || !UUID.test(attachmentId)) throw new RangeError("不合法的附件識別");
  const room = NAME_MAX - attachmentId.length - 2;
  return `${articleId}/${attachmentId}__${sanitizeFileName(fileName, room)}`;
}
