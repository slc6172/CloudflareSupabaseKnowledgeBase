// 測試用的 tar 讀取器(只讀 ustar 一般檔案):驗證匯出的串流真的是合法的 tar。獨立於 src/worker/export/tar.ts 的寫入器,
// 所以讀取器與寫入器一起出錯的機率低;和系統 tar 的互通性另見 test/node/tar-interop.test.ts。
export interface TarFile {
  path: string;
  size: number;
  mtime: number;
  data: Uint8Array;
}

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes).replace(/\0+$/, "");

export function readTar(bytes: Uint8Array): TarFile[] {
  const files: TarFile[] = [];
  let at = 0;
  for (;;) {
    if (at + 512 > bytes.length) throw new Error("tar 被截斷:缺少結尾區塊");
    const header = bytes.slice(at, at + 512);
    if (header.every((b) => b === 0)) {
      if (at + 1024 > bytes.length || !bytes.slice(at + 512, at + 1024).every((b) => b === 0)) throw new Error("tar 結尾不是兩個零區塊");
      if (at + 1024 !== bytes.length) throw new Error("tar 結尾之後還有多餘的位元組");
      return files;
    }
    const copy = header.slice();
    copy.fill(0x20, 148, 156);
    const expected = copy.reduce((a, b) => a + b, 0);
    const actual = parseInt(decode(header.slice(148, 154)), 8);
    if (expected !== actual) throw new Error(`檢查碼不符:${actual} ≠ ${expected}`);
    if (decode(header.slice(257, 263)) !== "ustar") throw new Error("不是 ustar");
    const name = decode(header.slice(0, 100));
    const prefix = decode(header.slice(345, 500));
    const size = parseInt(decode(header.slice(124, 135)), 8);
    const mtime = parseInt(decode(header.slice(136, 147)), 8);
    at += 512;
    if (at + size > bytes.length) throw new Error("tar 被截斷:資料不足");
    files.push({ path: prefix ? `${prefix}/${name}` : name, size, mtime, data: bytes.slice(at, at + size) });
    at += size + ((512 - (size % 512)) % 512);
  }
}

export async function readAll(body: ReadableStream<Uint8Array> | null): Promise<Uint8Array> {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}
