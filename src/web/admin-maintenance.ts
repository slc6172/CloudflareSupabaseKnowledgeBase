import { ApiError, type Api } from "./api.ts";
import { el } from "./dom.ts";

// 用量頁的維運動作:清理孤立檔案、匯出附件。擁有者專用。
// 安全原則:
// - 掃描(dry-run)絕不刪:如果「掃描」的回應卻說有刪除(dryRun: false 或 deleted > 0),視為異常並停止,不出現刪除按鈕。
// - 刪除要先掃描過、有孤立檔案,而且要明確的二次確認(寫明數量與無法復原)。
// - 不信任回應形狀(不合格就停,不猜);伺服器的錯誤訊息只以文字節點呈現。
// - 迴圈:執行中停用、伺服器一直回同一個游標就停(防無限迴圈)、批數上限、過期回應守衛
//   (頁面被重新整理成新一代後,舊迴圈不再送請求、不再下載,也不碰任何舊節點)。
export interface MaintenanceDeps {
  api: Pick<Api, "post" | "postForBlob">;
  /** 二次確認(預設 window.confirm;測試注入) */
  confirm: (message: string) => boolean;
  /** 把 Blob 存成檔案(預設以 <a download> 觸發;測試注入) */
  download: (blob: Blob, filename: string) => void;
}

const MAX_SWEEP_BATCHES = 200; // 每批最多 500 個物件 → 一次最多掃 10 萬個
const MAX_EXPORT_PARTS = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const GENERIC_FAILURE = "操作失敗,請稍後再試";

interface SweepBatch {
  dryRun: boolean;
  scanned: number;
  orphans: number;
  deleted: number;
  inGrace: number;
  unexpected: number;
  next: string | null;
}
function parseSweep(data: unknown): SweepBatch | null {
  if (!isObj(data)) return null;
  const { dryRun, scanned, orphans, deleted, inGrace, unexpected, next } = data;
  if (typeof dryRun !== "boolean" || !isCount(scanned) || !isCount(orphans) || !isCount(deleted) || !isCount(inGrace) || !isCount(unexpected)) return null;
  if (!(next === null || (typeof next === "string" && /^\d{1,6}$/.test(next)))) return null;
  return { dryRun, scanned, orphans, deleted, inGrace, unexpected, next };
}

/** 預設的存檔方式:建立暫時的 Blob 網址、點一下隱藏的 <a download>,再收回網址 */
export function defaultDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = el("a", { href: url, download: filename, hidden: true });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function maintenanceRows(deps: MaintenanceDeps, isCurrent: () => boolean): HTMLElement[] {
  return [...sweepRows(deps, isCurrent), ...exportRows(deps, isCurrent)];
}

function statusNode(id: string): { node: HTMLElement; show: (message: string, isError?: boolean) => void } {
  const node = el("p", { id, role: "status", class: "admin-note" });
  return {
    node,
    show(message, isError = false) {
      node.textContent = message;
      node.setAttribute("role", isError ? "alert" : "status");
      node.classList.toggle("form-error", isError);
    },
  };
}

// ---- 清理孤立檔案 ----
function sweepRows(deps: MaintenanceDeps, isCurrent: () => boolean): HTMLElement[] {
  const scanButton = el("button", { id: "admin-sweep", type: "button", class: "btn" }, "掃描孤立檔案") as HTMLButtonElement;
  const deleteButton = el("button", { id: "admin-sweep-delete", type: "button", class: "btn btn-danger", hidden: true }) as HTMLButtonElement;
  const status = statusNode("admin-sweep-status");
  let running = false;
  let foundOrphans = 0; // 最近一次掃描找到的孤立數量(> 0 才能刪)

  const setRunning = (value: boolean) => {
    running = value;
    scanButton.disabled = value;
    deleteButton.disabled = value;
  };
  const hideDelete = () => {
    foundOrphans = 0;
    deleteButton.hidden = true;
  };

  /** 跑完整個游標迴圈;回傳累計的數字,出錯 / 異常 / 過期則回 null(已經處理好畫面) */
  async function run(confirm: boolean): Promise<{ scanned: number; orphans: number; deleted: number; inGrace: number; unexpected: number } | null> {
    const totals = { scanned: 0, orphans: 0, deleted: 0, inGrace: 0, unexpected: 0 };
    const seen = new Set<string>();
    let cursor: string | null = null;
    const fail = (message: string) => {
      const doneNote = confirm && totals.deleted > 0 ? `(已刪除 ${totals.deleted} 個)` : "";
      status.show(`${message}${doneNote}`, true);
      hideDelete();
      setRunning(false);
      return null;
    };
    for (let batch = 0; batch < MAX_SWEEP_BATCHES; batch++) {
      let data: unknown;
      try {
        const body: Record<string, unknown> = confirm ? { confirm: true } : {};
        if (cursor !== null) body.cursor = cursor;
        data = await deps.api.post("/api/admin/sweep-orphans", body);
      } catch (error) {
        if (!isCurrent()) return null;
        return fail(error instanceof ApiError ? error.message : GENERIC_FAILURE);
      }
      if (!isCurrent()) return null; // 舊頁面:不再送下一批,也不碰舊節點
      const result = parseSweep(data);
      if (result === null) return fail("伺服器回應的格式不正確,已停止");
      // 掃描絕不該刪東西;刪除則必須真的是刪除模式
      if (!confirm && (!result.dryRun || result.deleted > 0)) return fail("伺服器回應異常(掃描卻回報有刪除),已停止");
      if (confirm && result.dryRun) return fail("伺服器回應異常(要求刪除卻是掃描模式),已停止");
      totals.scanned += result.scanned;
      totals.orphans += result.orphans;
      totals.deleted += result.deleted;
      totals.inGrace += result.inGrace;
      totals.unexpected += result.unexpected;
      if (result.next === null) return totals;
      if (seen.has(result.next)) return fail("伺服器的進度沒有前進,已停止(請稍後再試)");
      seen.add(result.next);
      cursor = result.next;
      status.show(`${confirm ? "刪除" : "掃描"}中…已掃描 ${totals.scanned} 個物件`);
    }
    return fail(`已處理 ${MAX_SWEEP_BATCHES} 批仍未結束,已停止;請再按一次繼續`);
  }

  scanButton.addEventListener("click", () => {
    if (running) return;
    setRunning(true);
    hideDelete();
    status.show("掃描中…");
    void (async () => {
      const totals = await run(false);
      if (totals === null) return;
      setRunning(false);
      const summary = `共掃描 ${totals.scanned} 個物件:孤立 ${totals.orphans} 個、寬限期內 ${totals.inGrace} 個、異常 ${totals.unexpected} 個(異常的只計數,絕不會被刪除)。`;
      if (totals.orphans === 0) {
        status.show(`掃描完成:${summary}沒有孤立檔案。`);
        return;
      }
      foundOrphans = totals.orphans;
      deleteButton.textContent = `刪除 ${totals.orphans} 個孤立檔案`;
      deleteButton.hidden = false;
      status.show(`掃描完成:${summary}尚未刪除任何東西。`);
    })();
  });

  deleteButton.addEventListener("click", () => {
    if (running || foundOrphans === 0) return;
    if (!deps.confirm(`確定要刪除 ${foundOrphans} 個孤立檔案嗎?這個動作無法復原。`)) return;
    setRunning(true);
    status.show("刪除中…");
    void (async () => {
      const totals = await run(true);
      if (totals === null) return;
      hideDelete();
      setRunning(false);
      status.show(`已刪除 ${totals.deleted} 個孤立檔案(掃描 ${totals.scanned} 個物件)。建議再掃描一次確認。`);
    })();
  });

  return [
    el("div", { class: "admin-row" }, el("dt", {}, "清理孤立檔案"), el("dd", {}, scanButton, deleteButton, status.node)),
  ];
}

// ---- 匯出附件 ----
function exportRows(deps: MaintenanceDeps, isCurrent: () => boolean): HTMLElement[] {
  const button = el("button", { id: "admin-export", type: "button", class: "btn" }, "匯出附件(.tar)") as HTMLButtonElement;
  const status = statusNode("admin-export-status");
  let running = false;

  const finish = () => {
    running = false;
    button.disabled = false;
  };

  button.addEventListener("click", () => {
    if (running) return;
    running = true;
    button.disabled = true;
    status.show("匯出中…");
    void (async () => {
      let parts = 0;
      let files = 0;
      const seen = new Set<string>();
      let after: string | null = null;
      const fail = (message: string) => {
        status.show(parts > 0 ? `${message}(已下載 ${parts} 份,已下載的檔案會保留)` : message, true);
        finish();
      };
      for (let i = 0; i < MAX_EXPORT_PARTS; i++) {
        let result: { blob: Blob; headers: Headers };
        try {
          result = await deps.api.postForBlob("/api/admin/export-attachments", after === null ? {} : { after });
        } catch (error) {
          if (!isCurrent()) return;
          return fail(error instanceof ApiError ? error.message : GENERIC_FAILURE);
        }
        if (!isCurrent()) return; // 舊頁面:不下載、不送下一份、不碰舊節點

        const countText = result.headers.get("x-export-count");
        const count = countText !== null && /^\d{1,6}$/.test(countText) ? Number(countText) : null;
        const next = result.headers.get("x-export-next");
        if (count === null || (next !== null && !UUID.test(next))) return fail("伺服器回應的格式不正確,已停止");

        if (count === 0 && parts === 0) {
          status.show("沒有可匯出的附件。");
          return finish();
        }
        parts += 1;
        files += count;
        deps.download(result.blob, `kb-attachments-${String(parts).padStart(3, "0")}.tar`);
        if (next === null) {
          status.show(`匯出完成:共 ${parts} 份、${files} 個檔案。把所有 .tar 檔放在同一個資料夾,逐一解開即可;每份最後的 manifest.json 記錄了匯出的內容與略過的項目。`);
          return finish();
        }
        if (seen.has(next)) return fail("伺服器的進度沒有前進,已停止(請稍後再試)");
        seen.add(next);
        after = next;
        status.show(`匯出中…已下載 ${parts} 份(${files} 個檔案)`);
      }
      fail(`已匯出 ${MAX_EXPORT_PARTS} 份仍未結束,已停止;請稍後再按一次`);
    })();
  });

  return [el("div", { class: "admin-row" }, el("dt", {}, "匯出附件"), el("dd", {}, button, status.node))];
}
