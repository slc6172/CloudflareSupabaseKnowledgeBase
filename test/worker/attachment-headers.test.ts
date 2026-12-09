import { describe, expect, it } from "vitest";
import { downloadHeaders } from "../../src/worker/attachments/headers.ts";

// 下載一律由 Worker 串流並統一加標頭:瀏覽器永遠不直連 Storage,所以標頭完全由這裡決定。
const base = { type: "photo", ext: "png", fileName: "圖.png", inline: false, contentLength: null } as const;

describe("downloadHeaders", () => {
  it("預設是下載:Content-Disposition: attachment,Content-Type 由副檔名的安全對照表決定", () => {
    const h = downloadHeaders({ ...base });
    expect(h.get("content-disposition")).toMatch(/^attachment;/);
    expect(h.get("content-type")).toBe("image/png");
  });

  it.each([
    ["圖片要求 inline", { type: "photo", ext: "png", inline: true }, "inline"],
    ["PDF 要求 inline", { type: "pdf", ext: "pdf", inline: true }, "inline"],
    ["圖片沒要求 inline", { type: "photo", ext: "png", inline: false }, "attachment"],
    ["zip 要求 inline → 仍是 attachment", { type: "zip", ext: "zip", inline: true }, "attachment"],
    ["程式碼要求 inline → 仍是 attachment", { type: "code", ext: "py", inline: true }, "attachment"],
    ["md 要求 inline → 仍是 attachment", { type: "md_file", ext: "md", inline: true }, "attachment"],
    ["office 要求 inline → 仍是 attachment", { type: "office_doc", ext: "docx", inline: true }, "attachment"],
  ] as const)("%s → %s", (_label, input, disposition) => {
    expect(downloadHeaders({ ...base, ...input }).get("content-disposition")!.startsWith(`${disposition};`)).toBe(true);
  });

  it("程式碼 / 未知副檔名 → application/octet-stream(不論呼叫端怎麼說)", () => {
    expect(downloadHeaders({ ...base, type: "code", ext: "py" }).get("content-type")).toBe("application/octet-stream");
    expect(downloadHeaders({ ...base, type: "code", ext: "weird" }).get("content-type")).toBe("application/octet-stream");
  });

  it.each([
    { type: "photo", ext: "png", inline: true }, { type: "photo", ext: "png", inline: false }, { type: "pdf", ext: "pdf", inline: true },
    { type: "zip", ext: "zip", inline: false }, { type: "code", ext: "py", inline: false }, { type: "md_file", ext: "md", inline: true },
  ] as const)("每一種組合都帶齊安全標頭:nosniff、private no-store、CSP sandbox(%j)", (input) => {
    const h = downloadHeaders({ ...base, ...input });
    expect(h.get("x-content-type-options")).toBe("nosniff");
    expect(h.get("cache-control")).toBe("private, no-store");
    const csp = h.get("content-security-policy")!;
    expect(csp).toContain("sandbox");
    expect(csp).toContain("default-src 'none'");
  });

  describe("檔名編碼(RFC 6266 / 5987)", () => {
    it("非 ASCII 檔名:ASCII 後備名把非安全字元換成 _,filename* 以 UTF-8 百分號編碼(括號與空白也編碼)", () => {
      const value = downloadHeaders({ ...base, fileName: "報告 (v2).docx" }).get("content-disposition")!;
      expect(value).toBe(`attachment; filename="__ (v2).docx"; filename*=UTF-8''%E5%A0%B1%E5%91%8A%20%28v2%29.docx`);
    });

    it("單引號、星號也要百分號編碼(filename* 的保留字元)", () => {
      expect(downloadHeaders({ ...base, fileName: "it's*.png" }).get("content-disposition")).toContain("filename*=UTF-8''it%27s%2A.png");
    });

    it("引號、反斜線、換行、分號、斜線不能打穿標頭:後備名只剩安全字元,整個值只有一對引號", () => {
      const evil = 'a"b\\c\r\nX-Evil: 1;d/e.png';
      const h = downloadHeaders({ ...base, fileName: evil });
      const value = h.get("content-disposition")!;
      expect(value).not.toMatch(/[\r\n]/);
      expect(value.match(/"/g)).toHaveLength(2);
      expect(value).toMatch(/^attachment; filename="[A-Za-z0-9 ._()+,-]*"; filename\*=UTF-8''[A-Za-z0-9%._~-]*$/);
      expect(h.get("x-evil")).toBeNull();
    });

    it("沒有檔名或檔名全是控制字元 → 後備名 attachment,不輸出 filename*", () => {
      for (const fileName of [null, "", "\r\n\u0000"]) {
        expect(downloadHeaders({ ...base, fileName }).get("content-disposition")).toBe('attachment; filename="attachment"');
      }
    });
  });

  it("有 contentLength → 帶 Content-Length;沒有(null)→ 不帶(讓串流自己決定)", () => {
    expect(downloadHeaders({ ...base, contentLength: 1234 }).get("content-length")).toBe("1234");
    expect(downloadHeaders({ ...base, contentLength: null }).get("content-length")).toBeNull();
    expect(downloadHeaders({ ...base, contentLength: 0 }).get("content-length")).toBe("0");
  });

  it("不合理的 contentLength(負數、非整數、NaN)一律不帶", () => {
    for (const n of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(downloadHeaders({ ...base, contentLength: n }).get("content-length")).toBeNull();
  });
});
