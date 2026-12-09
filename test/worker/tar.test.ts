import { describe, expect, it } from "vitest";
import { TAR_END, entryPath, paddingFor, sanitizeFileName, tarHeader } from "../../src/worker/export/tar.ts";

// 匯出附件用的 tar(ustar)。為什麼是 tar 而不是 zip:zip 要對每個位元組算 CRC-32,免費方案每個請求只有 10 毫秒 CPU;
// tar 的資料區不需要任何雜湊,串流透傳幾乎不耗 CPU。本檔測純函式;和真正的 tar 工具互通性見 test/node/tar-interop.test.ts。
const text = (bytes: Uint8Array, from: number, length: number) => new TextDecoder().decode(bytes.slice(from, from + length)).replace(/\0+$/, "");
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const O = "00000000-0000-4000-8000-000000000001";

describe("tarHeader", () => {
  const header = tarHeader({ path: "dir/file.txt", size: 1234, mtime: 1_800_000_000 });

  it("512 位元組,magic 是 ustar + 版本 00,類型是一般檔案(0)", () => {
    expect(header).toHaveLength(512);
    expect(text(header, 257, 6)).toBe("ustar");
    expect(header[262]).toBe(0);
    expect(text(header, 263, 2)).toBe("00");
    expect(String.fromCharCode(header[156]!)).toBe("0");
  });

  it("名稱、權限(0644)、uid/gid(0)、大小與時間是八進位字串", () => {
    expect(text(header, 0, 100)).toBe("dir/file.txt");
    expect(text(header, 100, 8)).toBe("0000644");
    expect(text(header, 108, 8)).toBe("0000000");
    expect(text(header, 116, 8)).toBe("0000000");
    expect(text(header, 124, 12)).toBe((1234).toString(8).padStart(11, "0"));
    expect(text(header, 136, 12)).toBe((1_800_000_000).toString(8).padStart(11, "0"));
  });

  it("檢查碼:欄位以空白計算後的位元組總和,格式是 6 位八進位 + NUL + 空白", () => {
    const copy = header.slice();
    copy.fill(0x20, 148, 156);
    const sum = copy.reduce((a, b) => a + b, 0);
    expect(text(header, 148, 6)).toBe(sum.toString(8).padStart(6, "0"));
    expect(header[154]).toBe(0);
    expect(header[155]).toBe(0x20);
  });

  it("大小 0 與單檔上限內的大小(20 MB)", () => {
    expect(text(tarHeader({ path: "a", size: 0, mtime: 0 }), 124, 12)).toBe("00000000000");
    expect(text(tarHeader({ path: "a", size: 20 * 1024 * 1024, mtime: 0 }), 124, 12)).toBe((20 * 1024 * 1024).toString(8).padStart(11, "0"));
  });

  it("大小的上限是 8 GiB - 1(11 位八進位);超過、負數、小數、NaN 都丟錯", () => {
    expect(() => tarHeader({ path: "a", size: 8 * 1024 ** 3 - 1, mtime: 0 })).not.toThrow();
    for (const size of [8 * 1024 ** 3, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => tarHeader({ path: "a", size, mtime: 0 }), String(size)).toThrow(RangeError);
  });

  it("時間必須是非負整數秒", () => {
    for (const mtime of [-1, 1.5, Number.NaN]) expect(() => tarHeader({ path: "a", size: 1, mtime }), String(mtime)).toThrow(RangeError);
  });

  it("路徑 ≤ 100 位元組放在 name;更長的在 '/' 處切成 prefix(≤ 155)+ name(≤ 100)", () => {
    const short = tarHeader({ path: `${A}/${O}__a.png`, size: 1, mtime: 0 });
    expect(text(short, 0, 100)).toBe(`${A}/${O}__a.png`);
    expect(text(short, 345, 155)).toBe("");
    const long = `${A}/${O}__${"x".repeat(50)}.png`; // 全長 36 + 1 + 36 + 2 + 50 + 4 = 129 > 100;name 部分 92 ≤ 100
    const h = tarHeader({ path: long, size: 1, mtime: 0 });
    expect(text(h, 345, 155)).toBe(A);
    expect(text(h, 0, 100)).toBe(`${O}__${"x".repeat(50)}.png`);
    // name 部分本身就超過 100 位元組 → 沒有合法的切法
    expect(() => tarHeader({ path: `${A}/${O}__${"x".repeat(80)}.png`, size: 1, mtime: 0 })).toThrow(RangeError);
  });

  it("路徑過長(切不出合法的 prefix / name)、空路徑、絕對路徑、含 .. 或 NUL → 丟錯", () => {
    for (const path of [`${"a".repeat(101)}`, `${"p".repeat(156)}/n`, "", "/abs/file", "a/../b", "../x", "a\0b", "a//b"]) expect(() => tarHeader({ path, size: 1, mtime: 0 }), path).toThrow(RangeError);
  });

  it("非 ASCII 檔名以 UTF-8 位元組計算長度,放得下就放", () => {
    const h = tarHeader({ path: `${A}/${O}__報告.pdf`, size: 1, mtime: 0 });
    expect(new TextDecoder().decode(h.slice(0, 100)).replace(/\0+$/, "")).toBe(`${A}/${O}__報告.pdf`);
  });
});

describe("paddingFor 與結尾", () => {
  it.each([
    [0, 0],
    [1, 511],
    [511, 1],
    [512, 0],
    [513, 511],
    [1024, 0],
  ])("大小 %i 要補 %i 位元組(對齊 512)", (size, pad) => {
    expect(paddingFor(size)).toBe(pad);
  });

  it("結尾是兩個全零的 512 位元組區塊", () => {
    expect(TAR_END).toHaveLength(1024);
    expect(TAR_END.every((b) => b === 0)).toBe(true);
  });
});

describe("sanitizeFileName", () => {
  it.each([
    ["報告.pdf", "報告.pdf"],
    ["photo 1.png", "photo_1.png"],
    ["a/b\\c.txt", "a_b_c.txt"],
    ["../../etc/passwd", "etc_passwd"],
    ["..hidden", "hidden"],
    ["a:b*c?d\"e<f>g|h.txt", "a_b_c_d_e_f_g_h.txt"],
    ["tab\tnew\nline\u0000.txt", "tab_new_line_.txt"],
    ["", "file"],
    ["...", "file"],
    ["///", "file"],
  ])("%j → %j", (input, expected) => {
    expect(sanitizeFileName(input, 62)).toBe(expected);
  });

  it("輸出不含路徑分隔、控制字元,也不以點開頭", () => {
    for (const input of ["a/b", "\u0001x", ".x", "x\u202Ey.txt", "con\u0000"]) {
      const out = sanitizeFileName(input, 62);
      expect(out).not.toMatch(/[/\\\u0000-\u001f\u007f\u202e]/);
      expect(out.startsWith(".")).toBe(false);
      expect(out.length).toBeGreaterThan(0);
    }
  });

  it("超過位元組上限就截斷(以字元為單位,不切壞 UTF-8),並保留副檔名", () => {
    const out = sanitizeFileName(`${"報".repeat(60)}.pdf`, 62);
    expect(new TextEncoder().encode(out).length).toBeLessThanOrEqual(62);
    expect(out.endsWith(".pdf")).toBe(true);
    expect(out).not.toContain("\uFFFD");
    expect(sanitizeFileName(`${"a".repeat(200)}.txt`, 62)).toHaveLength(62);
  });

  it("字元數沒超過上限、但位元組數超過(中文每字 3 位元組)→ 仍然要截斷", () => {
    const input = `${"報".repeat(30)}.pdf`; // 34 個字元(≤ 62),但 94 位元組(> 62)
    const out = sanitizeFileName(input, 62);
    expect(new TextEncoder().encode(out).length).toBeLessThanOrEqual(62);
    expect(out.endsWith(".pdf")).toBe(true);
    expect(out.startsWith("報")).toBe(true);
  });

  it("副檔名本身很長 → 整個截斷,仍不超過上限", () => {
    const out = sanitizeFileName(`a.${"b".repeat(100)}`, 62);
    expect(new TextEncoder().encode(out).length).toBeLessThanOrEqual(62);
  });
});

describe("entryPath", () => {
  it("<文章 id>/<附件 id>__<淨化後的檔名>,整體可放進 ustar 的 prefix + name", () => {
    const path = entryPath(A, O, "報告 final.pdf");
    expect(path).toBe(`${A}/${O}__報告_final.pdf`);
    expect(() => tarHeader({ path, size: 1, mtime: 0 })).not.toThrow();
  });

  it("再長的檔名也一定放得下(檔名被截斷)", () => {
    const path = entryPath(A, O, `${"長".repeat(300)}.png`);
    expect(() => tarHeader({ path, size: 1, mtime: 0 })).not.toThrow();
  });

  it("文章 id 或附件 id 不是 UUID → 丟錯(不信任資料列)", () => {
    expect(() => entryPath("../x", O, "a")).toThrow(RangeError);
    expect(() => entryPath(A, "not-a-uuid", "a")).toThrow(RangeError);
  });
});
