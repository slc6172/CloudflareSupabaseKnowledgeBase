import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import { renderHeadersFile } from "./src/worker/http/security-headers.ts";
import { resolveSupabaseOrigin } from "./scripts/lib/supabase-origin.ts";

// 建置時由與 Worker 同一份來源產生 `_headers`,靜態資產與 Worker 回應的安全標頭不會各寫一份而漂移。
function emitSecurityHeadersFile(): Plugin {
  return {
    name: "kb-emit-security-headers",
    generateBundle() {
      // 瀏覽器直傳 Supabase Storage,頁面 CSP 的 connect-src 要放行這個專案的 origin(來源:環境變數 > wrangler.jsonc vars)。
      // 在建置當下才讀(不在載入設定檔時),所以環境變數的變化一定會反映。沒填 = 只有 'self'(fail closed);填了不合格 = 警告。
      const { origin, problem } = resolveSupabaseOrigin({ wranglerPath: resolve(import.meta.dirname, "wrangler.jsonc"), env: process.env });
      if (problem) this.warn(problem);
      this.emitFile({ type: "asset", fileName: "_headers", source: renderHeadersFile({ supabaseOrigin: origin }) });
    },
  };
}

// PDF 預覽自託管。pdf.js 的 CMap(繁體中文等非內嵌字型的對照表)與標準字型,原樣複製到 /pdfjs/ 底下
// (路徑與 src/web/pdf-preview.ts 的 PDF_ASSET_BASE 一致);worker 只在遇到需要時才會取用,不計入初始載入。
// 不複製 wasm(我們不啟用 wasm,CSP 也不放 'wasm-unsafe-eval')。
function emitPdfJsAssets(): Plugin {
  const pdfjs = resolve(import.meta.dirname, "node_modules/pdfjs-dist");
  return {
    name: "kb-emit-pdfjs-assets",
    generateBundle() {
      for (const dir of ["cmaps", "standard_fonts"]) {
        for (const name of readdirSync(join(pdfjs, dir))) {
          this.emitFile({ type: "asset", fileName: `pdfjs/${dir}/${name}`, source: readFileSync(join(pdfjs, dir, name)) });
        }
      }
    },
  };
}

export default defineConfig({
  root: resolve(import.meta.dirname, "src/web"),
  publicDir: false,
  plugins: [emitSecurityHeadersFile(), emitPdfJsAssets()],
  build: {
    outDir: resolve(import.meta.dirname, "dist"),
    emptyOutDir: true,
    target: "es2022",
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
  },
});
