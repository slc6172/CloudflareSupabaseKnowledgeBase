import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { securityHeaders } from "../../src/worker/http/security-headers.ts";
import { resolveSupabaseOrigin } from "../../scripts/lib/supabase-origin.ts";

// 沒有環境變數覆寫時,建置會用 wrangler.jsonc 的 vars.SUPABASE_URL(擁有者填入後就不是空的)。
// 預期值用同一個解析器算出來,測試不依賴 wrangler.jsonc 是空的還是已填入。
const configuredOrigin = resolveSupabaseOrigin({ wranglerPath: resolve(import.meta.dirname, "../../wrangler.jsonc"), env: {} }).origin;

const root = resolve(import.meta.dirname, "../..");
let outDir: string;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), "kb-build-"));
  await build({
    configFile: join(root, "vite.config.ts"),
    logLevel: "silent",
    build: { outDir, emptyOutDir: true },
  });
}, 60_000);
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function parseHeadersFile(text: string): { rules: string[]; headers: Record<string, string> } {
  const rules: string[] = [];
  const headers: Record<string, string> = {};
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    if (!line.startsWith(" ")) {
      rules.push(line.trim());
      continue;
    }
    const idx = line.indexOf(":");
    headers[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return { rules, headers };
}

describe("靜態資產的 _headers", () => {
  it("只有一條 /* 規則,內容與 Worker 回應的安全標頭完全同源", () => {
    const { rules, headers } = parseHeadersFile(readFileSync(join(outDir, "_headers"), "utf8"));

    expect(rules).toEqual(["/*"]);
    expect(headers).toEqual(securityHeaders({ supabaseOrigin: configuredOrigin }));
  });
});

function allFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? allFiles(full) : [full];
  });
}

describe("前端建置產物", () => {
  it("index.html 沒有內嵌 <script> / <style> / 行內事件處理 / 行內 style 屬性(CSP 零 unsafe-inline 的前提)", () => {
    const html = readFileSync(join(outDir, "index.html"), "utf8");

    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
    expect(html).not.toMatch(/<style[\s>]/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/\sstyle\s*=/i);
    expect(html).toMatch(/<script[^>]+type="module"[^>]+src="\/assets\/[^"]+\.js"/);
  });

  // 允許的外部網址「逐一列舉,並限定只能出現在哪個區塊」。它們全都只是識別字串、說明文字或 URL 解析用的基底,不是會被請求的網址:
  // - Turnstile 的腳本網址(動態載入):只在入口區塊;CSP 也只為它放寬。
  // - W3C 命名空間識別字串:DOMPurify(purify.es 區塊,markdown 與程式碼上色共用)用來辨識 XHTML / SVG / MathML 元素;
  //   pdf.js 的 worker 與 SVG 輔助程式也用它們。marked 錯誤訊息裡的文字網址:只在 markdown 區塊。
  // - highlight.js的棄用 / 安全警告訊息裡的文件網址:只在 code-highlight 區塊。
  // - pdf.js:URL 解析用的假基底(https://foo.bar、http://example.com、「www.」開頭補 http:// 的樣板)只在 pdf 區塊;
  //   worker 裡是 XFA / XDP / XMP 的 XML 命名空間識別字串與授權聲明,只在 worker 檔。
  const PURIFY = /\/purify\.es-[^/]*\.js$/;
  const PDF_LIB = /\/pdf-[^/]*\.js$/;
  const PDF_WORKER = /\/pdf\.worker\.min-[^/]*\.mjs$/;
  const ALLOWED_EXTERNAL: Array<[string, RegExp]> = [
    ["https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit", /\/index-[^/]*\.js$/],
    ["http://www.w3.org/1999/xhtml", /\/(purify\.es|pdf\.worker\.min)-[^/]*\.(js|mjs)$/],
    ["http://www.w3.org/2000/svg", /\/(purify\.es|pdf|pdf\.worker\.min)-[^/]*\.(js|mjs)$/],
    ["http://www.w3.org/1998/Math/MathML", PURIFY],
    ["https://github.com/markedjs/marked.", /\/markdown-[^/]*\.js$/],
    ["https://github.com/highlightjs/highlight.js/issues/2277", /\/code-highlight-[^/]*\.js$/],
    ["https://github.com/highlightjs/highlight.js/wiki/security", /\/code-highlight-[^/]*\.js$/],
    ["http://${d}", PDF_LIB],
    ["http://example.com", PDF_LIB],
    ["https://foo.bar", PDF_LIB],
    ["http://${e}", PDF_WORKER],
    ["http://ns.adobe.com/xdp/", PDF_WORKER],
    ["http://ns.adobe.com/xdp/pdf/", PDF_WORKER],
    ["http://ns.adobe.com/xfdf/", PDF_WORKER],
    ["http://ns.adobe.com/xmpmeta/", PDF_WORKER],
    ["http://www.apache.org/licenses/LICENSE-2.0", PDF_WORKER],
    ["http://www.w3.org/1999/XSL/Transform", PDF_WORKER],
    ["http://www.w3.org/2000/09/xmldsig#", PDF_WORKER],
    ...["xci/", "xdc/", "xfa-connection-set/", "xfa-data/", "xfa-data/1.0/", "xfa-form/", "xfa-locale-set/", "xfa-source-set/", "xfa-template/"].map((name): [string, RegExp] => [`http://www.xfa.org/schema/${name}`, PDF_WORKER]),
  ];

  it("所有建置產物(HTML / JS / CSS)除了上面逐一列舉的網址之外,不含任何外部 URL;每個網址只能出現在指定的區塊", () => {
    const offenders: string[] = [];
    const seen = new Set<string>();
    for (const file of allFiles(outDir)) {
      if (!/\.(html|js|mjs|css|map|json|webmanifest)$/.test(file)) continue; // .mjs:pdf.js 的 worker 檔也要掃
      const hits = readFileSync(file, "utf8").match(/https?:\/\/[^\s"'`)]+/g) ?? [];
      for (const hit of hits) {
        const rule = ALLOWED_EXTERNAL.find(([url]) => url === hit);
        if (rule && rule[1].test(file)) seen.add(hit);
        else offenders.push(`${file.slice(outDir.length)}: ${hit}`);
      }
    }

    expect(offenders).toEqual([]);
    expect([...seen].sort()).toEqual(ALLOWED_EXTERNAL.map(([url]) => url).sort()); // 允許清單沒有失效(每一項真的有用到)
  });

  // 效能預算:初始路由(index.html 引用的入口 JS + modulepreload)gzip 後的大小。
  // 目標 ≤ 120 KB,超過只回報;超過 200 KB 才讓測試失敗(安全網)。marked 與 DOMPurify 必須是延遲載入的獨立區塊。
  const gzipKb = (file: string) => gzipSync(readFileSync(file)).byteLength / 1024;

  it("初始路由 JS(gzip)在預算內;marked / DOMPurify 不在初始載入中(只有開文章時才動態載入)", () => {
    const html = readFileSync(join(outDir, "index.html"), "utf8");
    const initial = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+\.js)"/g)].map((m) => join(outDir, m[1]!));
    const total = initial.reduce((sum, file) => sum + gzipKb(file), 0);
    console.log(`[效能預算] 初始路由 JS:${total.toFixed(1)} KB gzip(目標 ≤ 120 KB,硬上限 200 KB);檔案:${initial.map((f) => f.slice(outDir.length)).join(", ")}`);

    expect(initial.length).toBeGreaterThan(0);
    expect(total).toBeLessThanOrEqual(200);
    expect(initial.every((f) => !/markdown-/.test(f))).toBe(true);
    const entry = readFileSync(initial[0]!, "utf8");
    expect(entry).not.toMatch(/dompurify/i); // 入口區塊不含 DOMPurify 的程式碼
    expect(entry).toMatch(/import\(["'`]\.\/markdown-[^"'`]+\.js["'`]\)/); // 以動態 import 載入 markdown 區塊
    const markdownChunk = allFiles(outDir).find((f) => /\/markdown-[^/]*\.js$/.test(f));
    expect(markdownChunk).toBeDefined();
  });
  it("編輯頁(擁有者專用)是獨立的延遲區塊:不在初始載入中,入口以動態 import 載入;編輯器的程式碼只存在那個區塊", () => {
    const html = readFileSync(join(outDir, "index.html"), "utf8");
    const initial = [...html.matchAll(/(?:src|href)=\"(\/assets\/[^\"]+\.js)\"/g)].map((m) => join(outDir, m[1]!));
    expect(initial.every((f) => !/editor-page-/.test(f))).toBe(true);
    const entry = readFileSync(initial[0]!, "utf8");
    expect(entry).toMatch(/import\([\"'`]\.\/editor-page-[^\"'`]+\.js[\"'`]\)/);
    // 編輯器專屬的字串(工具列標籤、表單 id)不得出現在入口區塊
    for (const marker of ["editor-form", "md-toolbar", "預覽載入中"]) expect(entry, marker).not.toContain(marker);
    const editorChunk = allFiles(outDir).find((f) => /\/editor-page-[^/]*\.js$/.test(f));
    expect(editorChunk).toBeDefined();
    const code = readFileSync(editorChunk!, "utf8");
    for (const marker of ["editor-form", "md-toolbar", "預覽載入中"]) expect(code, marker).toContain(marker);
    // 沒有任何第三方編輯器:EasyMDE / CodeMirror 不在任何產物中
    for (const file of allFiles(outDir).filter((f) => f.endsWith(".js"))) expect(readFileSync(file, "utf8")).not.toMatch(/easymde|CodeMirror/i);
  });
});

describe("_headers 的 connect-src:建置時放行 Supabase(瀏覽器直傳)", () => {
  const ORIGIN = "https://abcdefgh.supabase.co";

  async function buildWith(env: string | undefined) {
    const out = mkdtempSync(join(tmpdir(), "kb-build-origin-"));
    const warnings: string[] = [];
    const saved = process.env.SUPABASE_URL;
    if (env === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = env;
    try {
      await build({
        configFile: join(root, "vite.config.ts"),
        logLevel: "warn",
        customLogger: { info() {}, warn: (m) => void warnings.push(m), warnOnce: (m) => void warnings.push(m), error: (m) => void warnings.push(m), clearScreen() {}, hasErrorLogged: () => false, hasWarned: false },
        build: { outDir: out, emptyOutDir: true },
      });
      return { headers: parseHeadersFile(readFileSync(join(out, "_headers"), "utf8")).headers, warnings };
    } finally {
      if (saved === undefined) delete process.env.SUPABASE_URL;
      else process.env.SUPABASE_URL = saved;
      rmSync(out, { recursive: true, force: true });
    }
  }

  it("環境變數 SUPABASE_URL 合格 → _headers 的 CSP 帶這個 origin,且與 Worker 回應同源(securityHeaders 同一份)", async () => {
    const { headers, warnings } = await buildWith(`${ORIGIN}/`);
    expect(headers).toEqual(securityHeaders({ supabaseOrigin: ORIGIN }));
    expect(headers["Content-Security-Policy"]).toContain(`connect-src 'self' ${ORIGIN};`);
    expect(warnings.filter((w) => w.includes("SUPABASE_URL"))).toEqual([]);
  }, 60_000);

  it("環境變數沒設定 → 沿用 wrangler.jsonc 的 vars.SUPABASE_URL(留空時 connect-src 只有 'self',fail closed),不警告", async () => {
    const { headers, warnings } = await buildWith(undefined);
    expect(headers).toEqual(securityHeaders({ supabaseOrigin: configuredOrigin }));
    expect(warnings.filter((w) => w.includes("SUPABASE_URL"))).toEqual([]);
  }, 60_000);

  it("填了但不合格(萬用字元)→ 不放行,而且建置時警告(不回顯設定值)", async () => {
    const { headers, warnings } = await buildWith("https://*.supabase.co");
    expect(headers).toEqual(securityHeaders());
    const warning = warnings.find((w) => w.includes("SUPABASE_URL"));
    expect(warning).toBeTruthy();
    expect(warning).not.toContain("*.supabase.co");
  }, 60_000);
});

describe("pdf.js 與 highlight.js 是延遲載入、自託管的(不計入初始路由,也沒有外部主機)", () => {
  const initialFiles = () => {
    const html = readFileSync(join(outDir, "index.html"), "utf8");
    return [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+\.js)"/g)].map((m) => join(outDir, m[1]!));
  };
  const find = (pattern: RegExp) => allFiles(outDir).find((f) => pattern.test(f));
  const read = (file: string | undefined) => readFileSync(file!, "utf8");

  it("初始路由載入的 JS 不包含 pdf.js、worker、highlight.js 的區塊或程式碼;入口以動態 import 載入預覽模組", () => {
    const initial = initialFiles();
    expect(initial.every((f) => !/pdf|code-highlight/.test(f.slice(outDir.length)))).toBe(true);
    const entry = read(initial[0]);
    for (const marker of ["GlobalWorkerOptions", "hljs-", "registerLanguage", "getDocument"]) expect(entry, marker).not.toContain(marker);
    expect(entry).toMatch(/import\([\"'`]\.\/pdf-preview-[^\"'`]+\.js[\"'`]\)/);
    expect(entry).toMatch(/import\([\"'`]\.\/code-highlight-[^\"'`]+\.js[\"'`]\)/);
  });

  it("pdf 預覽區塊以動態 import 載入 pdf.js 本體;worker 是獨立的 .mjs 資產,由預覽區塊以同源絕對路徑引用", () => {
    const preview = find(/\/pdf-preview-[^/]*\.js$/);
    const lib = find(/\/pdf-[A-Za-z0-9_-]{8}\.js$/);
    const worker = find(/\/pdf\.worker\.min-[^/]*\.mjs$/);
    expect(preview && lib && worker).toBeTruthy();
    expect(read(preview)).toMatch(/import\([\"'`]\.\/pdf-[A-Za-z0-9_-]{8}\.js[\"'`]\)/);
    const workerPath = worker!.slice(outDir.length);
    expect(read(preview)).toContain(workerPath); // 以 /assets/pdf.worker.min-<hash>.mjs 引用
    expect(workerPath).toMatch(/^\/assets\/pdf\.worker\.min-[A-Za-z0-9_-]+\.mjs$/);
    expect(read(lib)).toContain("getDocument");
  });

  it("highlight.js 只打包必要的語言:不含沒註冊的語言,gzip 後小於 60 KB", () => {
    const chunk = find(/\/code-highlight-[^/]*\.js$/);
    const code = read(chunk);
    for (const present of ["python", "typescript", "kotlin"]) expect(code, present).toContain(present);
    for (const absent of ["haskell", "erlang", "perl", "clojure", "powershell", "dockerfile"]) expect(code, absent).not.toContain(absent);
    expect(gzipSync(code).byteLength / 1024).toBeLessThan(60);
  });

  it("CMap(含繁體中文)與標準字型自託管在 /pdfjs/ 底下,與程式裡的 PDF_ASSET_BASE 一致;沒有 wasm", () => {
    const files = allFiles(outDir).map((f) => f.slice(outDir.length));
    for (const expected of ["/pdfjs/cmaps/Adobe-CNS1-UCS2.bcmap", "/pdfjs/cmaps/UniCNS-UTF16-H.bcmap", "/pdfjs/standard_fonts/FoxitSerif.pfb"]) expect(files, expected).toContain(expected);
    expect(files.filter((f) => f.startsWith("/pdfjs/cmaps/")).length).toBeGreaterThan(100);
    expect(files.filter((f) => /\.wasm$/.test(f))).toEqual([]);
  });
});
