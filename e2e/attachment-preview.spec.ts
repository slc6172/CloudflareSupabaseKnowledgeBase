import { expect, test, type Page } from "@playwright/test";
import { splitHandlerReports } from "./csp-reports.ts";
import { SEED } from "../test/support/mock-data.ts";
import { E2E } from "./constants.ts";

// 附件資料夾與預覽(圖片縮圖、程式碼上色、Markdown、PDF),瀏覽器層級。
// 需要 Chromium:CI 用 `npx playwright install --with-deps chromium`;本機請先執行一次 `npx playwright install chromium`。
//   本機:SUPABASE_URL=http://127.0.0.1:54321 npm run build && npx playwright install chromium && npx playwright test e2e/attachment-preview.spec.ts
// 這裡驗證只有真瀏覽器才看得到的事:
//   1. pdf.js 的 worker 真的是 Worker(page.workers()),而不是 Trusted Types 擋下 new Worker(字串) 之後退回的「主執行緒假 worker」;
//   2. CSP(worker-src 'self'、無 unsafe-eval、無 blob:)與 Trusted Types 下,整條預覽流程零違規、無 console 錯誤;
//   3. 縮圖真的解碼成功、highlight.js 真的上色、PDF 畫布真的畫出內容。
// 已發布的種子文章當載體:e2e 環境沒有 AI binding,「發布」會回 502,所以不能自己建一篇再發布。
const headers = { "X-KB-CSRF": "1", Origin: E2E.workerUrl };
const ARTICLE = SEED.article.one;

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"); // 合法的 1×1 PNG(CRC 已驗證)
const PY = Buffer.from("def hello():\n    return 42\n", "utf8");
const MD = Buffer.from("# 筆記標題\n\n這是 **Markdown** 內容。\n", "utf8");

// 最小的合法 PDF(一頁,畫一行 Hello),xref 偏移量以程式計算,不依賴 pdf.js 的修復功能
function makePdf(): Buffer {
  const content = "BT /F1 36 Tf 20 60 Td (Hello) Tj ET";
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    "<</Type/Pages/Kids[3 0 R]/Count 1>>",
    "<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 150]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>",
    `<</Length ${content.length}>>\nstream\n${content}\nendstream`,
    "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>",
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((obj, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  body += `trailer\n<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

async function watch(page: Page): Promise<string[]> {
  const problems: string[] = [];
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) => {
      (window as unknown as { __v: string[] }).__v ??= [];
      (window as unknown as { __v: string[] }).__v.push(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`console: ${msg.text()}`);
  });
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.message}`));
  return problems;
}
const violations = (page: Page) => page.evaluate(() => (window as unknown as { __v?: string[] }).__v ?? []);

async function login(page: Page): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("電子郵件").fill(E2E.ownerEmail);
  await page.getByLabel("密碼").fill(E2E.ownerPassword);
  await page.getByRole("button", { name: "登入" }).click();
  await expect(page.locator("#auth")).toContainText("已登入");
}

/** 清掉這篇種子文章上由本測試建立的附件與資料夾(其他 e2e 共用同一份種子資料) */
async function cleanup(page: Page): Promise<void> {
  const list = (await (await page.request.get(`/api/articles/${ARTICLE}/attachments`)).json()) as { folders: { id: string }[]; attachments: { id: string }[] };
  for (const a of list.attachments) await page.request.delete(`/api/attachments/${a.id}`, { headers });
  for (const f of list.folders) await page.request.delete(`/api/folders/${f.id}`, { headers });
}

test("擁有者建資料夾、上傳、指派;訪客看到分組清單,並能預覽圖片 / 程式碼 / Markdown / PDF;全程零 CSP 違規、PDF 用真的 Worker", async ({ page, browser }) => {
  test.setTimeout(120_000);
  const ownerProblems = await watch(page);
  await login(page);
  await page.goto(`/edit/${ARTICLE}`);
  await expect(page.locator("#attachments")).toBeVisible();

  try {
    // 1) 建立資料夾
    await page.locator("#new-folder-name").fill("講義");
    await page.getByRole("button", { name: "建立資料夾" }).click();
    await expect(page.locator("#attachments-message")).toHaveText("已建立資料夾「講義」");
    await expect(page.locator("li.folder-item .folder-name")).toHaveText("講義");

    // 2) 上傳四種檔案
    await page.locator("#attachment-files").setInputFiles([
      { name: "pic.png", mimeType: "image/png", buffer: PNG },
      { name: "hello.py", mimeType: "text/x-python", buffer: PY },
      { name: "notes.md", mimeType: "text/markdown", buffer: MD },
      { name: "doc.pdf", mimeType: "application/pdf", buffer: makePdf() },
    ]);
    await expect(page.locator("li.attachment-item")).toHaveCount(4, { timeout: 30_000 });

    // 3) 把 py / md / pdf 指派到資料夾;圖片留在「未分類」
    for (const name of ["hello.py", "notes.md", "doc.pdf"]) {
      await page.locator("li.attachment-item", { hasText: name }).locator("select.attachment-folder-select").selectOption({ label: "講義" });
      await expect(page.locator("#attachments-message")).toHaveText("已移到資料夾「講義」");
    }
    await expect(page.locator("li.folder-item .folder-count")).toHaveText("(3)");
    expect(await violations(page)).toEqual([]);
    expect(ownerProblems).toEqual([]);

    // 4) 訪客(沒有任何 cookie)看到文章頁的附件區
    const anonymous = await browser.newContext({ baseURL: E2E.workerUrl });
    try {
      const visitor = await anonymous.newPage();
      const problems = await watch(visitor);
      await visitor.goto(`/a/${ARTICLE}`);
      await expect(visitor.locator("#attachments-view h2")).toHaveText("附件");
      await expect(visitor.locator("#attachments-view section.attachment-folder h3")).toHaveText(["講義", "未分類"]);

      // 圖片縮圖:真的解碼成功(1×1 的合法 PNG),狀態變 loaded
      const thumb = visitor.locator("li.attachment-item", { hasText: "pic.png" }).locator(".attachment-thumb");
      await expect(thumb).toHaveAttribute("data-state", "loaded");
      expect(await thumb.locator("img").evaluate((img) => (img as HTMLImageElement).naturalWidth)).toBe(1);

      // 程式碼:highlight.js 真的上色(def 是 Python 的關鍵字)
      const py = visitor.locator("li.attachment-item", { hasText: "hello.py" });
      await py.getByRole("button", { name: "預覽" }).click();
      await expect(py.locator("pre.code-preview code .hljs-keyword").first()).toHaveText("def");
      await expect(py.locator("pre.code-preview")).toContainText("return 42");

      // Markdown:經 marked + DOMPurify 渲染
      const md = visitor.locator("li.attachment-item", { hasText: "notes.md" });
      await md.getByRole("button", { name: "預覽" }).click();
      await expect(md.locator(".markdown-preview h1")).toHaveText("筆記標題");
      await expect(md.locator(".markdown-preview strong")).toHaveText("Markdown");

      // PDF:自託管 pdf.js。關鍵是 worker 真的是 Worker(Trusted Types 政策 kb-pdfjs + worker-src 'self')
      const pdf = visitor.locator("li.attachment-item", { hasText: "doc.pdf" });
      await pdf.getByRole("button", { name: "預覽" }).click();
      await expect(pdf.locator(".pdf-page-info")).toHaveText("第 1 / 1 頁", { timeout: 30_000 });
      const canvas = pdf.locator("canvas.pdf-canvas");
      await expect(canvas).toBeVisible();
      await expect.poll(() => canvas.evaluate((c) => {
        const el = c as HTMLCanvasElement;
        const ctx = el.getContext("2d");
        if (!ctx || el.width === 0) return 0;
        const { data } = ctx.getImageData(0, 0, el.width, el.height);
        let dark = 0; // 畫出了「Hello」:有不是白色的像素
        for (let i = 0; i < data.length; i += 4) if (data[i]! < 128 && data[i + 3]! > 0) dark++;
        return dark;
      }), { timeout: 15_000 }).toBeGreaterThan(0);
      expect(visitor.workers().length).toBeGreaterThan(0); // 不是退回主執行緒的假 worker

      // 下載連結仍是同源、強制下載
      const download = await visitor.request.get((await pdf.locator("a.attachment-download").getAttribute("href"))!);
      expect(download.status()).toBe(200);
      expect(download.headers()["content-disposition"]).toMatch(/^attachment;/);

      // 預覽 Markdown 附件(內容含 onerror 載荷)時解析一次 → 恰好 1 筆 script-src-attr 回報(見 csp-reports.ts);其餘為零
      const reports = splitHandlerReports(await violations(visitor), problems);
      expect(reports.otherViolations).toEqual([]);
      expect(reports.otherProblems).toEqual([]);
      expect(reports.handlerViolations).toHaveLength(1);
      expect(reports.handlerConsole).toHaveLength(1);
    } finally {
      await anonymous.close();
    }
  } finally {
    await cleanup(page);
  }
});

test("草稿文章的附件與資料夾對訪客完全不可見(清單為空、內容與文字預覽都 404);擁有者自己讀得到", async ({ page, browser }) => {
  test.setTimeout(60_000);
  const problems = await watch(page);
  await login(page);
  const draftId = ((await (await page.request.post("/api/articles", { headers, data: { title: `e2e 草稿附件 ${Math.random().toString(36).slice(2, 8)}` } })).json()) as { id: string }).id;
  try {
    await page.goto(`/edit/${draftId}`);
    await page.locator("#new-folder-name").fill("私人");
    await page.getByRole("button", { name: "建立資料夾" }).click();
    await expect(page.locator("#attachments-message")).toHaveText("已建立資料夾「私人」");
    await page.locator("#attachment-files").setInputFiles({ name: "secret.py", mimeType: "text/x-python", buffer: PY });
    await expect(page.locator("li.attachment-item", { hasText: "secret.py" })).toBeVisible();
    const attachmentId = ((await (await page.request.get(`/api/articles/${draftId}/attachments`)).json()) as { attachments: { id: string }[] }).attachments[0]!.id;

    // 訪客:清單是空的(不洩漏文章是否存在),內容與文字預覽端點都是 404
    const anonymous = await browser.newContext({ baseURL: E2E.workerUrl });
    try {
      const list = await anonymous.request.get(`/api/articles/${draftId}/attachments`);
      expect(await list.json()).toEqual({ folders: [], attachments: [] });
      expect((await anonymous.request.get(`/api/attachments/${attachmentId}/content`)).status()).toBe(404);
      expect((await anonymous.request.get(`/api/attachments/${attachmentId}/text`)).status()).toBe(404);
    } finally {
      await anonymous.close();
    }

    // 擁有者自己可以讀(使用者 JWT + RLS)
    const own = await page.request.get(`/api/attachments/${attachmentId}/text`);
    expect(own.status()).toBe(200);
    expect(own.headers()["content-type"]).toBe("text/plain; charset=utf-8");
    expect(await own.text()).toContain("return 42");
    expect(await violations(page)).toEqual([]);
    expect(problems).toEqual([]);
  } finally {
    await page.request.delete(`/api/articles/${draftId}`, { headers });
  }
});
