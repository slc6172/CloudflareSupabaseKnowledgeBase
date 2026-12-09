import { describe, expect, it } from "vitest";
import {
  ATTACHMENT_FILE_NAME_MAX,
  ATTACHMENT_URL_MAX,
  MAGIC_PROBE_BYTES,
  buildStoragePath,
  classifyFile,
  hasValidMagic,
  isSafeUploadUrl,
  contentTypeFor,
  fileExtension,
  isInlineable,
  parseAttachmentUrl,
  sanitizeFileName,
  sanitizeFolderName,
  isTextPreviewable,
  safeAttachmentHref,
  ATTACHMENT_TEXT_PREVIEW_MAX_BYTES,
  ATTACHMENT_FOLDER_NAME_MAX,
} from "../../src/shared/attachment-rules.ts";

// 附件類型採「白名單」:未知 → 拒絕,svg / html / js 等 → 明確拒絕。
const ART = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OBJ = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

describe("fileExtension", () => {
  it.each([
    ["a.png", "png"], ["A.PNG", "PNG"], ["a.tar.gz", "gz"], ["報告.docx", "docx"], ["x.abcdefghij", "abcdefghij"],
  ])("%s → %s(保留原本大小寫,只取最後一段)", (name, ext) => expect(fileExtension(name)).toBe(ext));

  it.each([
    ["沒有點", "README"], ["只有開頭的點(隱藏檔)", ".gitignore"], ["點在最後", "a."], ["含空白", "a.p y"], ["含問號", "a.p?x"],
    ["含井號", "a.p#x"], ["含斜線", "a.p/x"], ["含百分號", "a.p%41"], ["非 ASCII 副檔名", "a.檔案"], ["超過 10 字元", "a.abcdefghijk"], ["空字串", ""],
  ])("不安全 / 不存在(%s)→ 當成沒有副檔名(空字串)", (_label, name) => expect(fileExtension(name)).toBe(""));
});

describe("classifyFile:白名單", () => {
  it.each([
    ["png", "photo"], ["jpg", "photo"], ["jpeg", "photo"], ["gif", "photo"], ["webp", "photo"],
    ["zip", "zip"], ["md", "md_file"],
    ["doc", "office_doc"], ["docx", "office_doc"], ["xls", "office_doc"], ["xlsx", "office_doc"], ["ppt", "office_doc"], ["pptx", "office_doc"],
    ["pdf", "pdf"], ["odt", "odf_doc"], ["ods", "odf_doc"], ["odp", "odf_doc"],
  ])("%s → %s(不分大小寫,回傳小寫副檔名)", (ext, type) => {
    for (const name of [`a.${ext}`, `a.${ext.toUpperCase()}`]) expect(classifyFile(name)).toEqual({ ok: true, type, ext });
  });

  it.each(["py", "ts", "tsx", "jsx", "json", "yaml", "yml", "toml", "ini", "sh", "bash", "sql", "txt", "log", "csv", "tsv", "go", "rs", "java", "kt", "c", "h", "cpp", "hpp", "cs", "rb", "php", "swift", "lua", "r", "css", "scss", "vue"])(
    "程式碼 / 純文字副檔名 %s → code",
    (ext) => expect(classifyFile(`main.${ext}`)).toEqual({ ok: true, type: "code", ext }),
  );

  it.each(["svg", "svgz", "html", "htm", "xhtml", "xht", "xml", "xsl", "xslt", "js", "mjs", "cjs"])(
    "可被瀏覽器當文件執行的 %s → 明確拒絕(不分大小寫),不會落入「未知」",
    (ext) => {
      for (const name of [`a.${ext}`, `a.${ext.toUpperCase()}`]) expect(classifyFile(name)).toEqual({ ok: false, reason: "forbidden_extension" });
    },
  );

  it.each([["未知副檔名", "a.exe"], ["未知副檔名", "a.bin"], ["沒有副檔名", "Makefile"], ["隱藏檔", ".env"], ["不安全的副檔名(視為沒有)", "a.p y"]])(
    "%s(%s)→ unsupported_extension",
    (_label, name) => expect(classifyFile(name)).toEqual({ ok: false, reason: "unsupported_extension" }),
  );

  it("只看最後一段:evil.html.png 是 png(內容由魔術數字檢查擋),photo.png.html 被拒絕", () => {
    expect(classifyFile("evil.html.png")).toEqual({ ok: true, type: "photo", ext: "png" });
    expect(classifyFile("photo.png.html")).toEqual({ ok: false, reason: "forbidden_extension" });
  });
});

describe("contentTypeFor:Content-Type 由我們決定,不信任上傳端", () => {
  it.each([
    ["png", "image/png"], ["jpg", "image/jpeg"], ["jpeg", "image/jpeg"], ["gif", "image/gif"], ["webp", "image/webp"], ["zip", "application/zip"],
    ["md", "text/markdown"], ["pdf", "application/pdf"], ["doc", "application/msword"],
    ["docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"], ["odt", "application/vnd.oasis.opendocument.text"],
  ])("%s → %s(不分大小寫)", (ext, type) => {
    expect(contentTypeFor(ext)).toBe(type);
    expect(contentTypeFor(ext.toUpperCase())).toBe(type);
  });

  it.each(["py", "txt", "json", "sh", "svg", "html", "js", "xml", "exe", ""])("%s(程式碼 / 危險 / 未知 / 空)→ application/octet-stream", (ext) => {
    expect(contentTypeFor(ext)).toBe("application/octet-stream");
  });

  it("任何輸入都不會得到可被當文件解析的類型(html / svg / xml / javascript)", () => {
    for (const ext of ["html", "htm", "svg", "xml", "xhtml", "js", "mjs", "py", "txt", "weird", "PNG.html"]) {
      expect(contentTypeFor(ext)).not.toMatch(/html|svg|xml|javascript/);
    }
  });
});

describe("isInlineable:只有圖片與 PDF 可以 inline 預覽", () => {
  it.each([["photo", true], ["pdf", true], ["code", false], ["zip", false], ["md_file", false], ["office_doc", false], ["odf_doc", false], ["url", false]])("%s → %s", (type, expected) => {
    expect(isInlineable(type as never)).toBe(expected);
  });
});

describe("parseAttachmentUrl:只接受 http(s) 的一般網頁連結", () => {
  it.each(["https://example.com/doc", "http://example.com/doc", "HTTPS://Example.com", "  https://example.com/a?b=1#c  ", "https://例え.jp/路徑", "http://localhost:3000/x", "http://192.168.0.1/"])(
    "接受 %j(修掉前後空白)",
    (input) => {
      const result = parseAttachmentUrl(input);
      expect(result).toEqual({ ok: true, url: input.trim() });
    },
  );

  it.each([
    ["javascript:", "javascript:alert(1)"], ["data:", "data:text/html,payload"], ["file:", "file:///etc/passwd"], ["ftp:", "ftp://example.com/x"], ["blob:", "blob:https://a.com/x"],
    ["協定相對", "//evil.com/x"], ["相對路徑", "/a/b"], ["沒有協定", "example.com"], ["空字串", ""], ["全是空白", "   "],
    ["少了 //", "https:example.com"], ["沒有主機", "https:///path"], ["內嵌帳密", "https://user:pass@example.com/"], ["只有使用者", "https://user@example.com/"],
    ["內含空白", "https://exa mple.com/"], ["內含換行", "https://example.com/\nx"], ["內含 Tab", "https://example.com/\tx"], ["內含 NUL", "https://example.com/\u0000"],
    ["混淆的協定(前導控制字元)", "\u0001javascript:alert(1)"], ["不是字串", 123 as unknown as string],
  ])("拒絕:%s", (_label, input) => expect(parseAttachmentUrl(input)).toEqual({ ok: false }));

  it(`長度上限 ${ATTACHMENT_URL_MAX}:剛好可以,多一個字元拒絕`, () => {
    const base = "https://example.com/";
    expect(parseAttachmentUrl(base + "a".repeat(ATTACHMENT_URL_MAX - base.length)).ok).toBe(true);
    expect(parseAttachmentUrl(base + "a".repeat(ATTACHMENT_URL_MAX - base.length + 1))).toEqual({ ok: false });
  });
});

describe("sanitizeFileName:原始檔名只存資料庫、只做顯示", () => {
  it("修掉前後空白;保留中文與一般符號", () => {
    expect(sanitizeFileName("  報告 (v2).docx ")).toBe("報告 (v2).docx");
  });

  it.each([["空字串", ""], ["全是空白", "  "], ["含換行", "a\nb.png"], ["含 NUL", "a\u0000.png"], ["含 DEL", "a\u007f.png"], ["不是字串", 5 as unknown as string], ["含行分隔字元", "a\u2028b.png"]])("拒絕:%s", (_label, input) => {
    expect(sanitizeFileName(input)).toBeNull();
  });

  it(`長度上限 ${ATTACHMENT_FILE_NAME_MAX}:剛好可以,多一個字元拒絕`, () => {
    expect(sanitizeFileName("a".repeat(ATTACHMENT_FILE_NAME_MAX - 4) + ".png")).not.toBeNull();
    expect(sanitizeFileName("a".repeat(ATTACHMENT_FILE_NAME_MAX - 3) + ".png")).toBeNull();
  });
});

describe("buildStoragePath:「文章 ID / uuid(.副檔名)」,原始檔名絕不進路徑", () => {
  it("組出路徑;沒有副檔名就沒有點", () => {
    expect(buildStoragePath(ART, OBJ, "png")).toBe(`${ART}/${OBJ}.png`);
    expect(buildStoragePath(ART, OBJ, "")).toBe(`${ART}/${OBJ}`);
  });

  it.each([
    ["文章 id 不是 UUID", "../x", OBJ, "png"], ["文章 id 含路徑", `${ART}/../x`, OBJ, "png"], ["物件 id 不是 UUID", ART, "x", "png"],
    ["副檔名含點", ART, OBJ, "p.ng"], ["副檔名含斜線", ART, OBJ, "p/ng"], ["副檔名太長", ART, OBJ, "abcdefghijk"], ["副檔名含大寫", ART, OBJ, "PNG"],
  ])("輸入不合法(%s)→ 丟錯,不產生路徑", (_label, article, object, ext) => {
    expect(() => buildStoragePath(article, object, ext)).toThrow(RangeError);
  });
});

// ---- 魔術數字:只檢查圖片與 PDF;以副檔名決定要比對哪一種,其餘類型不檢查 ----
const bytes = (...values: Array<number | string>) => new Uint8Array(values.flatMap((v) => (typeof v === "string" ? [...v].map((c) => c.charCodeAt(0)) : [v])));
const PNG = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d);
const JPG = bytes(0xff, 0xd8, 0xff, 0xe0, 0, 0x10, "JFIF");
const GIF89 = bytes("GIF89a", 1, 0, 1, 0);
const GIF87 = bytes("GIF87a", 1, 0, 1, 0);
const WEBP = bytes("RIFF", 0x24, 0, 0, 0, "WEBP", "VP8 ");
const PDF = bytes("%PDF-1.7\n%");

describe("hasValidMagic", () => {
  it(`探測長度 ${MAGIC_PROBE_BYTES} 位元組(夠涵蓋所有簽章)`, () => expect(MAGIC_PROBE_BYTES).toBe(16));

  it.each([
    ["png", PNG], ["jpg", JPG], ["jpeg", JPG], ["gif", GIF89], ["gif", GIF87], ["webp", WEBP], ["pdf", PDF],
  ])("副檔名 %s + 正確的檔頭 → 通過(副檔名不分大小寫)", (ext, head) => {
    expect(hasValidMagic(ext, head)).toBe(true);
    expect(hasValidMagic(ext.toUpperCase(), head)).toBe(true);
  });

  it.each([
    ["png 副檔名但內容是 jpg", "png", JPG], ["jpg 副檔名但內容是 png", "jpg", PNG], ["gif 副檔名但內容是 webp", "gif", WEBP],
    ["webp 只有 RIFF 沒有 WEBP(例如 WAV / AVI)", "webp", bytes("RIFF", 0x24, 0, 0, 0, "WAVE", "fmt ")],
    ["pdf 副檔名但內容是 HTML", "pdf", bytes("<html><script>alert(1)</script>")], ["png 副檔名但內容是 SVG 文字", "png", bytes("<svg xmlns=")],
    ["pdf 的 %PDF 不在開頭(嚴格要求在位移 0)", "pdf", bytes("\n%PDF-1.7")], ["png 檔頭只對一半", "png", bytes(0x89, 0x50, 0x4e, 0x47)],
    ["jpg 只有前兩個位元組對(FF D8 00)", "jpg", bytes(0xff, 0xd8, 0x00, 0xe0, "JFIF")], ["jpg 只有 FF D8", "jpeg", bytes(0xff, 0xd8)],
    ["空內容", "png", new Uint8Array(0)], ["太短的 gif", "gif", bytes("GIF8")], ["gif 版本字元不是 7a / 9a", "gif", bytes("GIF88a")],
  ])("不通過:%s", (_label, ext, head) => expect(hasValidMagic(ext, head)).toBe(false));

  it.each(["zip", "docx", "xlsx", "odt", "md", "py", "txt", "json", "unknown", ""])("其他類型(%j)不檢查魔術數字 → 一律通過(只檢查圖片與 PDF)", (ext) => {
    expect(hasValidMagic(ext, bytes("whatever"))).toBe(true);
    expect(hasValidMagic(ext, new Uint8Array(0))).toBe(true);
  });
});

// ---- 瀏覽器要把檔案 PUT 到我們 API 給的簽名 URL:送出前先確認它「看起來真的是 Storage 的簽名上傳網址」 ----
describe("isSafeUploadUrl", () => {
  const PATH = `/storage/v1/object/upload/sign/attachments/${ART}/${OBJ}.png`;
  const good = `https://abcdefgh.supabase.co${PATH}?token=abc.DEF-123_x`;

  it.each([good, `http://localhost:54321${PATH}?token=t`, `http://127.0.0.1:54321${PATH}?token=t`, `https://db.example.com:8443${PATH}?token=t`])("接受 %s", (url) => expect(isSafeUploadUrl(url)).toBe(true));

  it.each([
    ["不是字串", 5 as unknown as string], ["空字串", ""], ["亂碼", "not a url"], ["相對網址", `${PATH}?token=t`], ["協定相對", `//abcdefgh.supabase.co${PATH}?token=t`],
    ["http(非本機)", `http://abcdefgh.supabase.co${PATH}?token=t`], ["javascript:", "javascript:alert(1)"], ["data:", "data:text/plain,x"], ["內嵌帳密", `https://u:p@abcdefgh.supabase.co${PATH}?token=t`],
    ["路徑不是簽名上傳", `https://abcdefgh.supabase.co/storage/v1/object/public/attachments/x.png?token=t`], ["別的 bucket", `https://abcdefgh.supabase.co/storage/v1/object/upload/sign/other/${ART}/${OBJ}.png?token=t`],
    ["路徑前面多東西", `https://abcdefgh.supabase.co/x${PATH}?token=t`], ["路徑穿越", `https://abcdefgh.supabase.co/storage/v1/object/upload/sign/attachments/../x?token=t`],
    ["物件鍵不是「文章 / 物件」", `https://abcdefgh.supabase.co/storage/v1/object/upload/sign/attachments/x.png?token=t`],
    ["路徑尾端多一層", `https://abcdefgh.supabase.co${PATH}/extra?token=t`], ["副檔名後面還有東西", `https://abcdefgh.supabase.co${PATH}.evil?token=t`],
    ["沒有 token", `https://abcdefgh.supabase.co${PATH}`], ["token 是空的", `https://abcdefgh.supabase.co${PATH}?token=`], ["token 含不安全字元", `https://abcdefgh.supabase.co${PATH}?token=a%20b`],
    ["多餘的查詢參數", `https://abcdefgh.supabase.co${PATH}?token=t&redirect=evil`], ["重複的 token", `https://abcdefgh.supabase.co${PATH}?token=a&token=b`], ["帶片段", `https://abcdefgh.supabase.co${PATH}?token=t#x`],
    ["萬用字元主機", `https://*.supabase.co${PATH}?token=t`], ["含空白", `https://abcdefgh.supabase.co${PATH}?token=t `.replace("t ", "t x")],
  ])("拒絕:%s", (_label, url) => expect(isSafeUploadUrl(url)).toBe(false));
});

describe("sanitizeFolderName:資料夾名稱(1–100 字、無控制字元;與遷移 0010 的約束一致)", () => {
  it("修掉前後空白,保留中間的空白", () => {
    expect(sanitizeFolderName("  第 1 章 講義 ")).toBe("第 1 章 講義");
  });
  it("上限是 100 字(邊界:100 可以、101 不行),常數與遷移一致", () => {
    expect(ATTACHMENT_FOLDER_NAME_MAX).toBe(100);
    expect(sanitizeFolderName("資".repeat(100))).toBe("資".repeat(100));
    expect(sanitizeFolderName("資".repeat(101))).toBeNull();
  });
  it.each([["空字串", ""], ["全是空白", "   "], ["換行", "a\nb"], ["Tab", "a\tb"], ["NUL", "a\u0000b"], ["DEL", "a\u007fb"], ["C1 控制字元", "a\u0085b"], ["行分隔符", "a\u2028b"], ["段落分隔符", "a\u2029b"]])("不合法:%s → null", (_label, input) => {
    expect(sanitizeFolderName(input)).toBeNull();
  });
  it.each([[5], [null], [undefined], [{}]])("不是字串(%j)→ null,不丟錯", (input) => {
    expect(sanitizeFolderName(input as never)).toBeNull();
  });
});

describe("文字預覽:只有程式碼與 Markdown、上限 1 MiB", () => {
  it("上限是 1 MiB", () => {
    expect(ATTACHMENT_TEXT_PREVIEW_MAX_BYTES).toBe(1024 * 1024);
  });
  it.each([["code", true], ["md_file", true], ["photo", false], ["pdf", false], ["zip", false], ["office_doc", false], ["odf_doc", false], ["url", false]])("%s → %s", (type, expected) => {
    expect(isTextPreviewable(type as never)).toBe(expected);
  });
});

describe("safeAttachmentHref:渲染端的縱深防禦——資料庫裡的值原樣通過才可以變成連結", () => {
  it.each([["https://example.com/doc"], ["http://example.com/"], ["https://Docs.Example.com/a?b=1#c"]])("%s → 原樣回傳", (url) => {
    expect(safeAttachmentHref(url)).toBe(url);
  });
  it.each([
    ["javascript:alert(1)"], ["JaVaScRiPt:alert(1)"], ["data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg=="], ["vbscript:msgbox(1)"],
    [" https://leading-space.example.com"], ["https://trailing-space.example.com "], ["//example.com/protocol-relative"], ["file:///etc/passwd"],
    ["https://user:pass@example.com/"], ["https://exa mple.com/"], ["https://example.com/\nx"], [""], ["/relative/path"],
  ])("不安全或不乾淨的值(%j)→ null(只能顯示成文字)", (url) => {
    expect(safeAttachmentHref(url)).toBeNull();
  });
  it.each([[null], [undefined], [5]])("不是字串(%j)→ null", (url) => {
    expect(safeAttachmentHref(url as never)).toBeNull();
  });
});
