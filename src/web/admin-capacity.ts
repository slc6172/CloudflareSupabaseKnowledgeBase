import { ApiError, type Api } from "./api.ts";
import { TYPE_LABELS } from "./attachment-format.ts";
import { el } from "./dom.ts";

// 用量頁的「容量」區塊(擁有者專用)。
// - 獨立的載入與失敗處理:GET /api/admin/capacity 失敗只讓這個區塊顯示錯誤,不影響用量頁其他資料。
// - 大檔清單(GET /api/admin/capacity/attachments)按「掃描大檔案」才載入;最多 50 筆。
// - 刪除:附件不在資料庫備份內,刪了無法復原 → 確認畫面寫明個數 / 大小 / 文章 / 無法復原;屬於已發布文章的附件要多勾一個確認
//   (伺服器端也強制:缺 acknowledgePublished → 409)。
// - 所有值以文字節點呈現,不經任何 HTML 解析;不信任回應形狀(不合格就整份丟掉);過期回應守衛(頁面換成新一代後,晚到的回應不碰畫面)。
export interface CapacityDeps {
  api: Pick<Api, "get" | "post">;
  /** 二次確認(預設 window.confirm;測試注入) */
  confirm: (message: string) => boolean;
}
export type CapacityLevel = "ok" | "warn" | "danger";

const MAX_LIST = 50;
const MB = 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FILE_TYPES = ["code", "photo", "zip", "md_file", "office_doc", "pdf", "odf_doc"] as const;
const LEVELS = new Set<string>(["ok", "warn", "danger"]);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isStatus = (v: unknown): v is "draft" | "published" => v === "draft" || v === "published";

/** 位元組 → 文字(以 1024 進位,單位標示 KB / MB / GB,與設定值「MB = 1024 × 1024 位元組」一致) */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < MB) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * MB) return `${(bytes / MB).toFixed(1)} MB`;
  return `${(bytes / 1024 / MB).toFixed(1)} GB`;
}

// ---------------- 摘要 ----------------
interface Gauge { usedBytes: number; quotaBytes: number; percent: number; level: CapacityLevel }
interface Bucket { bytes: number; count: number }
interface Relation { name: string; totalBytes: number; tableBytes: number; indexBytes: number }
interface Capacity {
  db: Gauge & { publicBytes: number; otherBytes: number; relations: Relation[] };
  storage: Gauge & { ready: Bucket; pending: Bucket; orphan: Bucket };
  warnPercent: number;
  dangerPercent: number;
}

function parseGauge(v: Record<string, unknown>): Gauge | null {
  const { usedBytes, quotaBytes, percent, level } = v;
  if (!isCount(usedBytes) || !isCount(quotaBytes) || quotaBytes < 1 || !isCount(percent) || typeof level !== "string" || !LEVELS.has(level)) return null;
  return { usedBytes, quotaBytes, percent, level: level as CapacityLevel };
}
function parseBucket(v: unknown): Bucket | null {
  return isObj(v) && isCount(v.bytes) && isCount(v.count) ? { bytes: v.bytes, count: v.count } : null;
}

function parseCapacity(data: unknown): Capacity | null {
  if (!isObj(data) || !isObj(data.db) || !isObj(data.storage) || !isObj(data.thresholds)) return null;
  const { warnPercent, dangerPercent } = data.thresholds;
  if (!isCount(warnPercent) || !isCount(dangerPercent) || warnPercent < 1 || dangerPercent > 100 || warnPercent >= dangerPercent) return null;
  const dbGauge = parseGauge(data.db);
  const storageGauge = parseGauge(data.storage);
  if (!dbGauge || !storageGauge) return null;
  const { publicBytes, otherBytes, relations } = data.db;
  if (!isCount(publicBytes) || !isCount(otherBytes) || !Array.isArray(relations) || relations.length > 10) return null;
  const rel: Relation[] = [];
  for (const r of relations) {
    if (!isObj(r) || typeof r.name !== "string" || r.name === "" || !isCount(r.totalBytes) || !isCount(r.tableBytes) || !isCount(r.indexBytes)) return null;
    rel.push({ name: r.name, totalBytes: r.totalBytes, tableBytes: r.tableBytes, indexBytes: r.indexBytes });
  }
  const ready = parseBucket(data.storage.ready);
  const pending = parseBucket(data.storage.pending);
  const orphan = parseBucket(data.storage.orphan);
  if (!ready || !pending || !orphan) return null;
  return { db: { ...dbGauge, publicBytes, otherBytes, relations: rel }, storage: { ...storageGauge, ready, pending, orphan }, warnPercent, dangerPercent };
}

// ---------------- 清單 ----------------
interface FileItem { attachmentId: string; articleId: string; articleTitle: string; articleStatus: "draft" | "published"; type: string; fileName: string; fileSize: number; createdAt: string; possibleDuplicate: boolean }
interface ArticleItem { articleId: string; articleTitle: string; articleStatus: "draft" | "published"; fileCount: number; totalBytes: number }

function parseFileItem(v: unknown): FileItem | null {
  if (!isObj(v)) return null;
  const { attachmentId, articleId, articleTitle, articleStatus, type, fileName, fileSize, createdAt, possibleDuplicate } = v;
  if (typeof attachmentId !== "string" || !UUID.test(attachmentId) || typeof articleId !== "string" || !UUID.test(articleId)) return null;
  if (typeof articleTitle !== "string" || !isStatus(articleStatus) || typeof type !== "string" || !(FILE_TYPES as readonly string[]).includes(type)) return null;
  if (typeof fileName !== "string" || !isCount(fileSize) || typeof createdAt !== "string" || typeof possibleDuplicate !== "boolean") return null;
  return { attachmentId, articleId, articleTitle, articleStatus, type, fileName, fileSize, createdAt, possibleDuplicate };
}
function parseArticleItem(v: unknown): ArticleItem | null {
  if (!isObj(v)) return null;
  const { articleId, articleTitle, articleStatus, fileCount, totalBytes } = v;
  if (typeof articleId !== "string" || !UUID.test(articleId) || typeof articleTitle !== "string" || !isStatus(articleStatus) || !isCount(fileCount) || fileCount < 1 || !isCount(totalBytes)) return null;
  return { articleId, articleTitle, articleStatus, fileCount, totalBytes };
}
function parseList<T>(data: unknown, group: string, item: (v: unknown) => T | null): T[] | null {
  if (!isObj(data) || data.group !== group || !Array.isArray(data.items) || data.items.length > MAX_LIST) return null;
  const out: T[] = [];
  for (const raw of data.items) {
    const parsed = item(raw);
    if (!parsed) return null;
    out.push(parsed);
  }
  return out;
}

const LEVEL_LABEL = (level: CapacityLevel, c: Capacity) => (level === "ok" ? "正常" : level === "warn" ? `警示(已達總量的 ${c.warnPercent}%)` : `危險(已達總量的 ${c.dangerPercent}%)`);
const STATUS_LABEL = { draft: "草稿", published: "已發布" } as const;
const RANK: Record<CapacityLevel, number> = { ok: 0, warn: 1, danger: 2 };
const GENERIC_LIST_FAILURE = "掃描失敗,請稍後再試";

function messageOf(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

function field(label: string, control: HTMLElement): HTMLElement {
  return el("label", { class: "cap-field" }, el("span", {}, label), control);
}
function select(id: string, options: Array<[string, string]>): HTMLSelectElement {
  const node = el("select", { id }) as HTMLSelectElement;
  for (const [value, label] of options) node.append(el("option", { value }, label));
  return node;
}

export function capacitySection(deps: CapacityDeps, isCurrent: () => boolean, onLevel: (level: CapacityLevel, messages: string[]) => void): HTMLElement {
  const status = el("p", { id: "admin-capacity-status", role: "status", class: "admin-note" }, "載入中…");
  const summaryHost = el("div", { id: "admin-capacity-summary" });
  const note = el("p", { class: "admin-note" }, "容量為約略值:資料庫是整個資料庫的大小,Storage 以實際物件大小計算,和 Supabase 計量可能有些許出入,請以 Supabase Dashboard 為準。總量依設定值(DB_QUOTA_MB / STORAGE_QUOTA_MB,預設為免費方案)。");
  const heading = el("h2", {}, "容量");
  const section = el("section", { id: "admin-capacity", class: "admin-section" }, heading, status, summaryHost, note);

  // ---- 摘要 ----
  let summarySeq = 0;
  const showStatus = (message: string, isError: boolean, retry = false) => {
    status.replaceChildren(message);
    status.setAttribute("role", isError ? "alert" : "status");
    status.classList.toggle("form-error", isError);
    if (retry) {
      const button = el("button", { id: "admin-capacity-retry", type: "button", class: "btn" }, "重新載入");
      button.addEventListener("click", () => void loadSummary());
      status.append(" ", button);
    }
    if (!status.isConnected) heading.after(status);
  };

  function gaugeBlock(prefix: string, title: string, g: Gauge, c: Capacity, extra: Array<Node | string>): HTMLElement {
    const bar = el("progress", { id: `${prefix}-bar`, max: "100", value: String(Math.min(g.percent, 100)), "data-level": g.level, "aria-label": `${title}用量` });
    return el(
      "div",
      { id: prefix, class: "cap-block" },
      el("h3", {}, title),
      bar,
      el("p", { id: `${prefix}-text` }, `已用 ${formatBytes(g.usedBytes)} / 總量 ${formatBytes(g.quotaBytes)}(約 ${g.percent}%)`),
      el("p", { id: `${prefix}-level`, class: `cap-level cap-level-${g.level}` }, LEVEL_LABEL(g.level, c)),
      ...extra,
    );
  }

  function renderSummary(c: Capacity) {
    const rows = el("tbody", {});
    for (const r of c.db.relations) rows.append(el("tr", {}, el("th", { scope: "row" }, r.name), el("td", {}, formatBytes(r.totalBytes)), el("td", {}, formatBytes(r.tableBytes)), el("td", {}, formatBytes(r.indexBytes))));
    const relations = el(
      "div",
      { class: "admin-table-wrap" },
      el("table", { id: "admin-capacity-relations", class: "admin-table" }, el("thead", {}, el("tr", {}, ...["資料表", "總大小", "資料", "索引"].map((h) => el("th", { scope: "col" }, h)))), rows),
    );
    const db = gaugeBlock("admin-capacity-db", "資料庫", c.db, c, [
      el("p", { class: "admin-note" }, `public 資料表約 ${formatBytes(c.db.publicBytes)};其他 schema(auth、storage 等)約 ${formatBytes(c.db.otherBytes)}。`),
      relations,
    ]);

    const orphanDd = el("dd", { id: "admin-capacity-orphan" }, `${formatBytes(c.storage.orphan.bytes)}(${c.storage.orphan.count} 個)`);
    if (c.storage.orphan.count > 0) orphanDd.append(" ", el("a", { id: "admin-capacity-orphan-link", href: "#admin-actions" }, "前往清理"));
    const bucketRow = (label: string, id: string, b: Bucket) => el("div", { class: "admin-row" }, el("dt", {}, label), el("dd", { id }, `${formatBytes(b.bytes)}(${b.count} 個)`));
    const storage = gaugeBlock("admin-capacity-storage", "Storage(附件)", c.storage, c, [
      el(
        "dl",
        {},
        bucketRow("正常附件", "admin-capacity-ready", c.storage.ready),
        bucketRow("等待確認(上傳中)", "admin-capacity-pending", c.storage.pending),
        el("div", { class: "admin-row" }, el("dt", {}, "孤立檔案(沒有附件紀錄)"), orphanDd),
      ),
    ]);
    summaryHost.replaceChildren(db, storage);

    const worst = RANK[c.db.level] >= RANK[c.storage.level] ? c.db.level : c.storage.level;
    const messages: string[] = [];
    if (c.db.level !== "ok") messages.push(`資料庫用量約 ${c.db.percent}%:${LEVEL_LABEL(c.db.level, c)}`);
    if (c.storage.level !== "ok") messages.push(`Storage 用量約 ${c.storage.percent}%:${LEVEL_LABEL(c.storage.level, c)}`);
    onLevel(worst, messages);
  }

  async function loadSummary(): Promise<void> {
    const seq = ++summarySeq;
    showStatus("載入中…", false);
    let data: unknown;
    try {
      data = await deps.api.get("/api/admin/capacity");
    } catch (error) {
      if (!isCurrent() || seq !== summarySeq) return;
      summaryHost.replaceChildren();
      showStatus(messageOf(error, "載入容量資料失敗,請稍後再試"), true, true);
      return;
    }
    if (!isCurrent() || seq !== summarySeq) return;
    const parsed = parseCapacity(data);
    if (parsed === null) {
      summaryHost.replaceChildren();
      showStatus("容量資料格式不正確", true, true);
      return;
    }
    status.remove();
    renderSummary(parsed);
  }

  // ---- 大檔清單 ----
  const group = select("admin-capacity-group", [["file", "依單檔"], ["article", "依文章"]]);
  const type = select("admin-capacity-type", [["", "全部類型"], ...FILE_TYPES.map((t): [string, string] => [t, TYPE_LABELS[t]])]);
  const min = select("admin-capacity-min", [["", "不限大小"], ["1", "至少 1 MB"], ["2", "至少 2 MB"], ["5", "至少 5 MB"], ["10", "至少 10 MB"]]);
  const statusFilter = select("admin-capacity-status-filter", [["", "全部文章"], ["draft", "只看草稿"], ["published", "只看已發布"]]);
  const scanButton = el("button", { id: "admin-capacity-scan", type: "button", class: "btn" }, "掃描大檔案") as HTMLButtonElement;
  const articleFilter = el("p", { id: "admin-capacity-article-filter", class: "admin-note", hidden: true }) as HTMLElement;
  const listStatus = el("p", { id: "admin-capacity-list-status", role: "status", class: "admin-note" });
  const list = el("ul", { id: "admin-capacity-list", class: "cap-list" });
  const ack = el("input", { id: "admin-capacity-ack", type: "checkbox" }) as HTMLInputElement;
  const ackRow = el("p", { id: "admin-capacity-ack-row", class: "admin-note", hidden: true }, el("label", {}, ack, " 我知道這些附件屬於已發布的文章,刪除後訪客會看不到")) as HTMLElement;
  const deleteButton = el("button", { id: "admin-capacity-delete", type: "button", class: "btn btn-danger", disabled: true }, "刪除選取的附件") as HTMLButtonElement;
  const deleteStatus = el("p", { id: "admin-capacity-delete-status", role: "status", class: "admin-note" });

  let listSeq = 0;
  let items: FileItem[] = [];
  const selected = new Set<string>();
  let articleScope: { id: string; title: string } | null = null;
  let deleting = false;

  const showList = (message: string, isError = false) => {
    listStatus.textContent = message;
    listStatus.setAttribute("role", isError ? "alert" : "status");
    listStatus.classList.toggle("form-error", isError);
  };
  const showDelete = (message: string, isError = false) => {
    deleteStatus.textContent = message;
    deleteStatus.setAttribute("role", isError ? "alert" : "status");
    deleteStatus.classList.toggle("form-error", isError);
  };

  const selectedItems = () => items.filter((i) => selected.has(i.attachmentId));
  function syncDeleteControls() {
    const chosen = selectedItems();
    const needsAck = chosen.some((i) => i.articleStatus === "published");
    if (!needsAck) ack.checked = false;
    ackRow.hidden = !needsAck;
    const total = chosen.reduce((sum, i) => sum + i.fileSize, 0);
    deleteButton.textContent = chosen.length > 0 ? `刪除選取的 ${chosen.length} 個附件(約 ${formatBytes(total)})` : "刪除選取的附件";
    deleteButton.disabled = deleting || chosen.length === 0 || (needsAck && !ack.checked);
  }
  ack.addEventListener("change", syncDeleteControls);

  function buildQuery(): string {
    const params: string[] = [`group=${group.value}`];
    if (type.value) params.push(`type=${type.value}`);
    if (min.value) params.push(`minMb=${min.value}`);
    if (statusFilter.value) params.push(`status=${statusFilter.value}`);
    if (group.value === "file" && articleScope) params.push(`article=${articleScope.id}`);
    return params.join("&");
  }

  function renderFileItem(item: FileItem): HTMLElement {
    const box = el("input", { type: "checkbox", "aria-label": `選取 ${item.fileName}` }) as HTMLInputElement;
    box.addEventListener("change", () => {
      if (box.checked) selected.add(item.attachmentId);
      else selected.delete(item.attachmentId);
      syncDeleteControls();
    });
    const meta = el("span", { class: "admin-note" }, ` ${TYPE_LABELS[item.type as (typeof FILE_TYPES)[number]]} · ${formatBytes(item.fileSize)} · ${item.createdAt.slice(0, 10)} · `);
    const li = el(
      "li",
      {},
      box,
      " ",
      el("strong", {}, item.fileName),
      meta,
      el("a", { href: `/a/${item.articleId}` }, item.articleTitle),
      ` (${STATUS_LABEL[item.articleStatus]})`,
    );
    if (item.possibleDuplicate) li.append(" ", el("span", { class: "chip", title: "同檔名且同大小(推測,不是內容比對)" }, "可能重複"));
    li.append(" ", el("a", { href: `/api/attachments/${item.attachmentId}/content` }, "下載"));
    return li;
  }

  function renderArticleItem(item: ArticleItem): HTMLElement {
    const only = el("button", { type: "button", class: "btn" }, "只看這篇的檔案");
    only.addEventListener("click", () => {
      articleScope = { id: item.articleId, title: item.articleTitle };
      group.value = "file";
      void scan();
    });
    return el(
      "li",
      {},
      el("a", { href: `/a/${item.articleId}` }, item.articleTitle),
      ` (${STATUS_LABEL[item.articleStatus]}) · ${item.fileCount} 個檔案 · ${formatBytes(item.totalBytes)} `,
      only,
    );
  }

  function syncArticleFilter() {
    if (articleScope === null) {
      articleFilter.hidden = true;
      articleFilter.replaceChildren();
      return;
    }
    const cancel = el("button", { type: "button", class: "btn" }, "取消");
    cancel.addEventListener("click", () => {
      articleScope = null;
      group.value = "file";
      void scan();
    });
    articleFilter.replaceChildren(`目前只看這篇文章的檔案:${articleScope.title} `, cancel);
    articleFilter.hidden = false;
  }

  async function scan(): Promise<void> {
    const seq = ++listSeq;
    const requested = group.value === "article" ? "article" : "file";
    syncArticleFilter();
    selected.clear();
    items = [];
    list.replaceChildren();
    syncDeleteControls();
    showList("掃描中…");
    let data: unknown;
    try {
      data = await deps.api.get(`/api/admin/capacity/attachments?${buildQuery()}`);
    } catch (error) {
      if (!isCurrent() || seq !== listSeq) return;
      showList(messageOf(error, GENERIC_LIST_FAILURE), true);
      return;
    }
    if (!isCurrent() || seq !== listSeq) return;
    if (requested === "file") {
      const parsed = parseList(data, "file", parseFileItem);
      if (parsed === null) return showList("清單資料格式不正確", true);
      items = parsed;
      list.replaceChildren(...parsed.map(renderFileItem));
      showList(parsed.length === 0 ? "沒有符合條件的附件" : `共 ${parsed.length} 筆(最多顯示前 ${MAX_LIST} 筆,依大小由大到小;只列出已完成上傳的檔案,不含連結)`);
    } else {
      const parsed = parseList(data, "article", parseArticleItem);
      if (parsed === null) return showList("清單資料格式不正確", true);
      list.replaceChildren(...parsed.map(renderArticleItem));
      showList(parsed.length === 0 ? "沒有符合條件的附件" : `共 ${parsed.length} 篇(最多顯示前 ${MAX_LIST} 篇,依附件總大小由大到小);要刪除請先按「只看這篇的檔案」`);
    }
  }
  scanButton.addEventListener("click", () => void scan());

  // ---- 刪除 ----
  function confirmMessage(chosen: FileItem[]): string {
    const total = chosen.reduce((sum, i) => sum + i.fileSize, 0);
    const titles = [...new Set(chosen.map((i) => i.articleTitle))];
    const shown = titles.slice(0, 5).join("、") + (titles.length > 5 ? ` 等 ${titles.length} 篇` : "");
    const published = chosen.filter((i) => i.articleStatus === "published").length;
    return [
      `確定要刪除這 ${chosen.length} 個附件(約 ${formatBytes(total)})嗎?`,
      `所屬文章:${shown}`,
      published > 0 ? `其中 ${published} 個屬於已發布的文章,刪除後訪客會看不到。` : "",
      "刪除後無法復原:附件不在備份內,無法從資料庫備份救回。",
    ].filter(Boolean).join("\n\n");
  }

  deleteButton.addEventListener("click", () => {
    if (deleting) return;
    const chosen = selectedItems();
    if (chosen.length === 0) return;
    if (!deps.confirm(confirmMessage(chosen))) return;
    deleting = true;
    syncDeleteControls();
    showDelete("刪除中…");
    const needsAck = chosen.some((i) => i.articleStatus === "published");
    const body: { ids: string[]; acknowledgePublished?: boolean } = { ids: chosen.map((i) => i.attachmentId) };
    if (needsAck && ack.checked) body.acknowledgePublished = true;
    void (async () => {
      let data: unknown;
      try {
        data = await deps.api.post("/api/attachments/batch/delete", body);
      } catch (error) {
        if (!isCurrent()) return;
        deleting = false;
        syncDeleteControls();
        showDelete(messageOf(error, "刪除失敗,請稍後再試"), true);
        return;
      }
      if (!isCurrent()) return;
      deleting = false;
      if (!isObj(data) || !isCount(data.deleted) || !isCount(data.notFound)) {
        syncDeleteControls();
        showDelete("伺服器回應的格式不正確", true);
        return;
      }
      const missing = data.notFound > 0 ? `;另有 ${data.notFound} 個已不存在` : "";
      showDelete(`已刪除 ${data.deleted} 個附件${missing}`);
      void loadSummary();
      void scan();
    })();
  });

  const controls = el("div", { class: "cap-controls" }, field("檢視", group), field("類型", type), field("大小", min), field("文章", statusFilter), scanButton);
  section.append(
    el(
      "div",
      { id: "admin-capacity-scan-block", class: "cap-block" },
      el("h3", {}, "大檔案"),
      el("p", { class: "admin-note" }, "找出佔空間的附件,並看它屬於哪篇文章;可勾選後刪除以節省 Storage。"),
      controls,
      articleFilter,
      listStatus,
      list,
      ackRow,
      el("p", {}, deleteButton),
      deleteStatus,
    ),
  );
  void loadSummary();
  return section;
}
