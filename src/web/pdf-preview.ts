// PDF 預覽:自託管 pdf.js 在瀏覽器內渲染,內容不離開自己的系統。這個模組只會被動態載入(第一次預覽 PDF 時),
// pdf.js 本體與 worker 檔都不計入初始路由的 JavaScript。
// 查證(pdfjs-dist 6.5.438 原始碼,2026-11-17):
// - 6.x 的原始碼已經沒有任何動態求值,CSP 不需要 'unsafe-eval';wasm(JBIG2 / JPX / ICC)只有設 wasmUrl 才啟用,我們不設,所以也不需要 'wasm-unsafe-eval'。
// - pdf.js 自己建立 Worker 時傳的是字串;CSP 有 require-trusted-types-for 'script' 時 new Worker(字串) 會丟錯,
//   pdf.js 會悄悄退回「主執行緒假 worker」(解析時卡住畫面)。所以由我們經 Trusted Types 政策 kb-pdfjs 自己建立 Worker,再交給 workerPort。
// - 只有 worker 網址跨來源時 pdf.js 才會包 blob: 包裝;我們是同源,所以 CSP 的 worker-src 只要 'self',不需要 blob:。
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { el } from "./dom.ts";

/** 自託管的 pdf.js 資產(CMap 與標準字型,建置時複製到這個路徑底下;只在需要時才被 worker 取用) */
export const PDF_ASSET_BASE = "/pdfjs/";

const POLICY_NAME = "kb-pdfjs";
const SOURCE = /^\/api\/attachments\/[0-9a-f-]{36}\/content\?inline=1$/;
const MIN_SCALE = 0.25;
const MAX_SCALE = 2;
const MAX_DPR = 2;
const FALLBACK_WIDTH = 720; // 檢視器還沒掛進頁面時量不到寬度;畫面寬度另外由 CSS(max-width: 100%)限制,這只影響解析度
const PAGE_FAILED = "這一頁無法顯示";

// ---- pdf.js 的最小型別(只描述我們用到的部分;測試用假的實作)----
interface PdfViewport {
  width: number;
  height: number;
}
interface PdfRenderTask {
  promise: Promise<void>;
  cancel(): void;
}
interface PdfPage {
  getViewport(options: { scale: number }): PdfViewport;
  render(options: { canvas: HTMLCanvasElement; viewport: PdfViewport }): PdfRenderTask;
}
interface PdfDocument {
  numPages: number;
  getPage(pageNumber: number): Promise<PdfPage>;
}
export interface PdfLib {
  GlobalWorkerOptions: { workerPort: Worker | null };
  getDocument(params: Record<string, unknown>): { promise: Promise<PdfDocument>; destroy(): Promise<void> };
}

interface TrustedTypesLike {
  createPolicy(name: string, rules: { createScriptURL: (url: string) => string }): { createScriptURL(url: string): unknown };
}
const policies = new WeakMap<object, { createScriptURL(url: string): unknown }>();

/** worker 檔只能是同源、站內絕對路徑、.mjs、沒有查詢字串或 hash(其餘一律拒絕;驗證不依賴瀏覽器是否支援 Trusted Types) */
function assertSameOriginWorkerUrl(url: string, origin: string): void {
  if (!url.startsWith("/") || url.startsWith("//")) throw new Error("不允許的 worker 網址");
  const parsed = new URL(url, origin);
  if (parsed.origin !== origin || parsed.search !== "" || parsed.hash !== "" || !parsed.pathname.endsWith(".mjs")) throw new Error("不允許的 worker 網址");
}

export function createPdfWorker(deps: { workerUrl: string; origin: string; WorkerCtor: typeof Worker; trustedTypes?: TrustedTypesLike }): Worker {
  assertSameOriginWorkerUrl(deps.workerUrl, deps.origin);
  let source: unknown = deps.workerUrl;
  if (deps.trustedTypes) {
    let policy = policies.get(deps.trustedTypes);
    if (!policy) {
      policy = deps.trustedTypes.createPolicy(POLICY_NAME, {
        createScriptURL: (url) => {
          assertSameOriginWorkerUrl(url, deps.origin);
          return url;
        },
      });
      policies.set(deps.trustedTypes, policy);
    }
    source = policy.createScriptURL(deps.workerUrl);
  }
  return new deps.WorkerCtor(source as string, { type: "module" });
}

export interface PdfPreviewDeps {
  loadLib: () => Promise<PdfLib>;
  createWorker: () => Worker;
  devicePixelRatio: () => number;
  availableWidth: (wrap: HTMLElement) => number;
}

const isCancel = (error: unknown) => error instanceof Error && error.name === "RenderingCancelledException";

export function createPdfPreviewRenderer(deps: PdfPreviewDeps): (src: string) => Promise<HTMLElement> {
  return async (src) => {
    if (!SOURCE.test(src)) throw new Error("不允許的 PDF 網址");
    const lib = await deps.loadLib();
    if (!lib.GlobalWorkerOptions.workerPort) lib.GlobalWorkerOptions.workerPort = deps.createWorker();

    // 整檔串流(不用 Range:我們的下載端點不支援);字型與 CMap 自託管;不設 wasmUrl(不啟用 wasm)
    const task = lib.getDocument({ url: src, disableRange: true, cMapUrl: `${PDF_ASSET_BASE}cmaps/`, cMapPacked: true, standardFontDataUrl: `${PDF_ASSET_BASE}standard_fonts/` });
    let doc: PdfDocument;
    try {
      doc = await task.promise;
      if (!(doc.numPages >= 1)) throw new Error("空的 PDF");
    } catch (error) {
      void task.destroy().catch(() => undefined);
      throw error;
    }

    const total = doc.numPages;
    const prev = el("button", { type: "button", class: "btn pdf-prev" }, "上一頁");
    const next = el("button", { type: "button", class: "btn pdf-next" }, "下一頁");
    const info = el("span", { class: "pdf-page-info", "aria-live": "polite" });
    const canvas = el("canvas", { class: "pdf-canvas", role: "img" });
    const wrap = el("div", { class: "pdf-canvas-wrap" }, canvas);
    const viewer = el("div", { class: "pdf-viewer" }, el("div", { class: "pdf-toolbar" }, prev, " ", info, " ", next), wrap);

    let page = 1;
    let sequence = 0;
    let current: PdfRenderTask | null = null;
    let alert: HTMLElement | null = null;
    const clearAlert = () => {
      alert?.remove();
      alert = null;
    };

    function syncUi(): void {
      info.textContent = `第 ${page} / ${total} 頁`;
      canvas.setAttribute("aria-label", `PDF 第 ${page} 頁`);
      prev.disabled = page <= 1;
      next.disabled = page >= total;
    }

    async function show(target: number): Promise<void> {
      const mine = ++sequence;
      current?.cancel(); // 前一頁還在渲染就取消,只留最後一次
      current = null;
      page = target;
      syncUi();
      try {
        const pdfPage = await doc.getPage(target);
        if (mine !== sequence) return;
        const fit = Math.min(MAX_SCALE, Math.max(MIN_SCALE, deps.availableWidth(wrap) / pdfPage.getViewport({ scale: 1 }).width));
        const viewport = pdfPage.getViewport({ scale: fit * Math.min(deps.devicePixelRatio(), MAX_DPR) });
        canvas.width = Math.round(viewport.width);
        canvas.height = Math.round(viewport.height);
        const renderTask = pdfPage.render({ canvas, viewport });
        current = renderTask;
        await renderTask.promise;
        if (mine === sequence) clearAlert();
      } catch (error) {
        if (mine !== sequence || isCancel(error)) return; // 被新的操作取代 / 主動取消,不是錯誤
        if (!alert) {
          alert = el("p", { role: "alert", class: "form-error" }, PAGE_FAILED);
          viewer.append(alert);
        }
      }
    }

    prev.addEventListener("click", () => page > 1 && void show(page - 1));
    next.addEventListener("click", () => page < total && void show(page + 1));
    syncUi();
    void show(1);
    return viewer;
  };
}

const defaultRenderer = createPdfPreviewRenderer({
  loadLib: () => import("pdfjs-dist") as unknown as Promise<PdfLib>,
  createWorker: () => createPdfWorker({ workerUrl, origin: window.location.origin, WorkerCtor: Worker, trustedTypes: (window as Window & { trustedTypes?: TrustedTypesLike }).trustedTypes }),
  devicePixelRatio: () => window.devicePixelRatio || 1,
  availableWidth: (wrap) => wrap.clientWidth || wrap.parentElement?.clientWidth || FALLBACK_WIDTH,
});

export function renderPdfPreview(src: string): Promise<HTMLElement> {
  return defaultRenderer(src);
}
