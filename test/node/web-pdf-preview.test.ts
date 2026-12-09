// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PDF_ASSET_BASE, createPdfPreviewRenderer, createPdfWorker, type PdfLib } from "../../src/web/pdf-preview.ts";

const settle = () => new Promise((r) => setTimeout(r, 0));
const ORIGIN = "https://kb.example.com";
const A = "/api/attachments/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/content?inline=1";
const B = "/api/attachments/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/content?inline=1";

// ---- 假的 pdf.js:不渲染任何東西,只記錄互動 ----
interface FakeOpts {
  pages?: number;
  pageWidth?: number;
  openError?: Error;
  renderError?: (page: number) => Error | null;
  manualRender?: boolean;
}
function fakeLib(o: FakeOpts = {}) {
  const calls = { getDocument: [] as Record<string, unknown>[], getPage: [] as number[], render: [] as { page: number; canvas: HTMLCanvasElement; scale: number }[], cancelled: [] as number[], destroyed: 0, docDestroyed: 0 };
  const pending: Array<{ page: number; resolve: () => void; reject: (e: Error) => void }> = [];
  const doc = {
    numPages: o.pages ?? 3,
    getPage: async (n: number) => {
      calls.getPage.push(n);
      return {
        getViewport: ({ scale }: { scale: number }) => ({ width: (o.pageWidth ?? 800) * scale, height: 1100 * scale, scale }),
        render: ({ canvas, viewport }: { canvas: HTMLCanvasElement; viewport: { scale: number } }) => {
          calls.render.push({ page: n, canvas, scale: viewport.scale });
          const error = o.renderError?.(n) ?? null;
          if (o.manualRender) {
            let resolve!: () => void;
            let reject!: (e: Error) => void;
            const promise = new Promise<void>((res, rej) => ((resolve = res), (reject = rej)));
            pending.push({ page: n, resolve, reject });
            return { promise, cancel: () => { calls.cancelled.push(n); reject(Object.assign(new Error("Rendering cancelled"), { name: "RenderingCancelledException" })); } };
          }
          return { promise: error ? Promise.reject(error) : Promise.resolve(), cancel: () => void calls.cancelled.push(n) };
        },
        cleanup: () => undefined,
      };
    },
    destroy: async () => void calls.docDestroyed++,
  };
  const lib = {
    GlobalWorkerOptions: { workerPort: null as unknown, workerSrc: "" },
    getDocument: (params: Record<string, unknown>) => {
      calls.getDocument.push(params);
      return { promise: o.openError ? Promise.reject(o.openError) : Promise.resolve(doc), destroy: async () => void calls.destroyed++ };
    },
  };
  return { lib: lib as unknown as PdfLib & { GlobalWorkerOptions: { workerPort: unknown } }, calls, pending };
}

function setup(o: FakeOpts = {}, extra: { dpr?: number; width?: number } = {}) {
  const f = fakeLib(o);
  const worker = { id: "fake-worker" } as unknown as Worker;
  const createWorker = vi.fn(() => worker);
  const loadLib = vi.fn(async () => f.lib);
  const render = createPdfPreviewRenderer({ loadLib, createWorker, devicePixelRatio: () => extra.dpr ?? 1, availableWidth: () => extra.width ?? 800 });
  return { ...f, worker, createWorker, loadLib, render };
}
const q = <T extends HTMLElement>(root: HTMLElement, sel: string) => root.querySelector(sel) as T;

describe("createPdfWorker:Worker 必須經 Trusted Types 政策建立(CSP 有 require-trusted-types-for 'script')", () => {
  class FakeWorker {
    static last: { url: unknown; options: unknown } | null = null;
    constructor(url: unknown, options: unknown) {
      FakeWorker.last = { url, options };
    }
  }
  beforeEach(() => {
    FakeWorker.last = null;
  });
  const make = (url: string, trusted?: { createPolicy: ReturnType<typeof vi.fn> }) =>
    createPdfWorker({ workerUrl: url, origin: ORIGIN, WorkerCtor: FakeWorker as unknown as typeof Worker, trustedTypes: trusted as never });

  it("有 Trusted Types:以政策 kb-pdfjs 包裝網址,Worker 收到的是 TrustedScriptURL(不是字串);類型是 module", () => {
    const wrapped = { trusted: true };
    const createPolicy = vi.fn((_name: string, rules: { createScriptURL: (u: string) => string }) => ({ createScriptURL: (u: string) => ((rules.createScriptURL(u), wrapped)) }));
    make("/assets/pdf.worker.min-AbC123.mjs", { createPolicy });
    expect(createPolicy).toHaveBeenCalledWith("kb-pdfjs", expect.objectContaining({ createScriptURL: expect.any(Function) }));
    expect(FakeWorker.last!.url).toBe(wrapped);
    expect(FakeWorker.last!.options).toEqual({ type: "module" });
  });

  it("沒有 Trusted Types(舊瀏覽器):直接傳網址字串", () => {
    make("/assets/pdf.worker.min-AbC123.mjs");
    expect(FakeWorker.last!.url).toBe("/assets/pdf.worker.min-AbC123.mjs");
  });

  it("政策只建立一次(多次建立 worker 不會重複建政策)", () => {
    const createPolicy = vi.fn((_n: string, rules: { createScriptURL: (u: string) => string }) => ({ createScriptURL: (u: string) => rules.createScriptURL(u) }));
    const trusted = { createPolicy };
    const deps = { workerUrl: "/assets/w.mjs", origin: ORIGIN, WorkerCtor: FakeWorker as unknown as typeof Worker, trustedTypes: trusted as never };
    createPdfWorker(deps);
    createPdfWorker(deps);
    expect(createPolicy).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["外部主機", "https://evil.example.com/w.mjs"],
    ["協定相對", "//evil.example.com/w.mjs"],
    ["javascript:", "javascript:alert(1)"],
    ["data:", "data:text/javascript,alert(1)"],
    ["blob:", "blob:https://kb.example.com/uuid"],
    ["不是 .mjs", "/assets/w.html"],
    ["含查詢字串", "/assets/w.mjs?x=1"],
    ["反斜線繞過(URL 解析器把 \\ 當 /,來源會變成外部主機)", "/\\evil.example.com/w.mjs"],
    ["tab / 換行夾在斜線之間(解析器會剝掉)", "/\t/evil.example.com/w.mjs"],
  ])("政策拒絕不安全的網址(%s)→ 丟錯,Worker 不會被建立", (_label, url) => {
    const createPolicy = vi.fn((_n: string, rules: { createScriptURL: (u: string) => string }) => ({ createScriptURL: (u: string) => rules.createScriptURL(u) }));
    expect(() => make(url, { createPolicy })).toThrow();
    expect(FakeWorker.last).toBeNull();
  });

  it("沒有 Trusted Types 時也一樣驗證網址(驗證不依賴瀏覽器支援)", () => {
    expect(() => make("https://evil.example.com/w.mjs")).toThrow();
    expect(FakeWorker.last).toBeNull();
  });
});

describe("renderPdfPreview:開啟與第一頁", () => {
  it("設定 pdf.js 的 worker(只設一次)、以同源網址開啟文件:整檔串流(不用 Range)、字型與 CMap 自託管、不啟用 wasm", async () => {
    const t = setup();
    await t.render(A);
    await t.render(B);

    expect(t.createWorker).toHaveBeenCalledTimes(1);
    expect(t.lib.GlobalWorkerOptions.workerPort).toBe(t.worker);
    expect(t.calls.getDocument[0]).toMatchObject({ url: A, disableRange: true, cMapUrl: `${PDF_ASSET_BASE}cmaps/`, cMapPacked: true, standardFontDataUrl: `${PDF_ASSET_BASE}standard_fonts/` });
    expect(t.calls.getDocument[0]).not.toHaveProperty("wasmUrl");
    expect(PDF_ASSET_BASE).toBe("/pdfjs/");
  });

  it("回傳檢視器:一個 canvas、上一頁 / 下一頁按鈕、頁碼(第 1 / N 頁);先渲染第 1 頁", async () => {
    const t = setup({ pages: 3 });
    const viewer = await t.render(A);
    await settle();

    expect(viewer.classList.contains("pdf-viewer")).toBe(true);
    expect(q(viewer, ".pdf-page-info").textContent).toBe("第 1 / 3 頁");
    expect(q<HTMLButtonElement>(viewer, "button.pdf-prev").disabled).toBe(true);
    expect(q<HTMLButtonElement>(viewer, "button.pdf-next").disabled).toBe(false);
    expect(t.calls.getPage).toEqual([1]);
    expect(t.calls.render).toHaveLength(1);
    expect(t.calls.render[0]!.canvas).toBe(q(viewer, "canvas.pdf-canvas"));
  });

  it("依可用寬度縮放(頁寬 800、可用 400 → 比例 0.5),再乘上裝置像素比(2)→ 傳給 pdf.js 的比例是 1", async () => {
    const t = setup({ pageWidth: 800 }, { width: 400, dpr: 2 });
    const viewer = await t.render(A);
    await settle();
    expect(t.calls.render[0]!.scale).toBe(1);
    expect(q<HTMLCanvasElement>(viewer, "canvas").width).toBe(800); // 400 CSS 像素 × 2
  });

  it("縮放比例有上下限(很寬的畫面最多放大 2 倍;很窄最少 0.25 倍);裝置像素比最多算 2", async () => {
    const wide = setup({ pageWidth: 100 }, { width: 5000, dpr: 3 });
    await wide.render(A);
    await settle();
    expect(wide.calls.render[0]!.scale).toBe(4); // min(5000/100, 2) × min(dpr, 2)
    const narrow = setup({ pageWidth: 800 }, { width: 10, dpr: 1 });
    await narrow.render(A);
    await settle();
    expect(narrow.calls.render[0]!.scale).toBe(0.25);
  });

  it("單頁文件:兩個按鈕都停用", async () => {
    const t = setup({ pages: 1 });
    const viewer = await t.render(A);
    expect(q<HTMLButtonElement>(viewer, "button.pdf-prev").disabled).toBe(true);
    expect(q<HTMLButtonElement>(viewer, "button.pdf-next").disabled).toBe(true);
    expect(q(viewer, ".pdf-page-info").textContent).toBe("第 1 / 1 頁");
  });

  it("開啟失敗(壞檔、密碼保護、網路錯誤)→ 整個渲染被拒絕,並銷毀載入工作;頁數是 0 也算失敗", async () => {
    const bad = setup({ openError: new Error("InvalidPDFException") });
    await expect(bad.render(A)).rejects.toThrow("InvalidPDFException");
    expect(bad.calls.destroyed).toBe(1);

    const empty = setup({ pages: 0 });
    await expect(empty.render(A)).rejects.toThrow();
    expect(empty.calls.destroyed).toBe(1);
  });

  it("只接受同源的 /api/attachments/<id>/content 路徑(其他網址一律拒絕,不交給 pdf.js)", async () => {
    const t = setup();
    for (const src of ["https://evil.example.com/a.pdf", "//evil.example.com/a.pdf", "javascript:alert(1)", "data:application/pdf;base64,AAAA", "/other/path.pdf", "/api/attachments/zzz/content"]) {
      await expect(t.render(src)).rejects.toThrow();
    }
    expect(t.calls.getDocument).toHaveLength(0);
  });
});

describe("renderPdfPreview:換頁", () => {
  it("下一頁 / 上一頁:渲染對應頁、更新頁碼與按鈕狀態;到頭到尾就停用", async () => {
    const t = setup({ pages: 3 });
    const viewer = await t.render(A);
    await settle();
    const next = q<HTMLButtonElement>(viewer, "button.pdf-next");
    const prev = q<HTMLButtonElement>(viewer, "button.pdf-prev");

    next.click();
    await settle();
    expect(q(viewer, ".pdf-page-info").textContent).toBe("第 2 / 3 頁");
    expect(prev.disabled).toBe(false);
    next.click();
    await settle();
    expect(q(viewer, ".pdf-page-info").textContent).toBe("第 3 / 3 頁");
    expect(next.disabled).toBe(true);
    next.click(); // 已經最後一頁:不動作
    await settle();
    expect(t.calls.getPage).toEqual([1, 2, 3]);
    prev.click();
    await settle();
    expect(q(viewer, ".pdf-page-info").textContent).toBe("第 2 / 3 頁");
  });

  it("快速連按:前一頁還在渲染就取消它,只留下最後一次的結果", async () => {
    const t = setup({ pages: 5, manualRender: true });
    const viewer = await t.render(A);
    await settle();
    const next = q<HTMLButtonElement>(viewer, "button.pdf-next");
    next.click();
    await settle();
    next.click();
    await settle();
    expect(t.calls.cancelled).toEqual([1, 2]);
    t.pending.at(-1)!.resolve();
    await settle();
    expect(q(viewer, ".pdf-page-info").textContent).toBe("第 3 / 5 頁");
    expect(q(viewer, "[role=alert]")).toBeNull(); // 取消不是錯誤
  });

  it("某一頁渲染失敗:顯示「這一頁無法顯示」,按鈕仍可換頁;換到正常的頁就清掉訊息", async () => {
    const t = setup({ pages: 3, renderError: (n) => (n === 2 ? new Error("bad page") : null) });
    const viewer = await t.render(A);
    await settle();
    const next = q<HTMLButtonElement>(viewer, "button.pdf-next");
    next.click();
    await settle();
    expect(q(viewer, "[role=alert]").textContent).toBe("這一頁無法顯示");
    expect(viewer.textContent).not.toContain("bad page");
    next.click();
    await settle();
    expect(q(viewer, "[role=alert]")).toBeNull();
  });

  it("無障礙:canvas 有 role=img 與隨頁碼更新的說明文字;頁碼區是 aria-live", async () => {
    const t = setup({ pages: 2 });
    const viewer = await t.render(A);
    await settle();
    expect(q(viewer, "canvas").getAttribute("role")).toBe("img");
    expect(q(viewer, "canvas").getAttribute("aria-label")).toBe("PDF 第 1 頁");
    expect(q(viewer, ".pdf-page-info").getAttribute("aria-live")).toBe("polite");
    q<HTMLButtonElement>(viewer, "button.pdf-next").click();
    await settle();
    expect(q(viewer, "canvas").getAttribute("aria-label")).toBe("PDF 第 2 頁");
  });
});
