import { ApiError, type Api } from "./api.ts";
import { el } from "./dom.ts";
import { articlePath } from "./router.ts";

// AI 問答的對話與畫面(僅擁有者;匿名永遠不會建立這個物件的請求)。
// - 歷史只存在記憶體(不用任何瀏覽器儲存),由前端隨每次請求帶回;只保留最近 HISTORY_RETAIN_TURNS 輪,伺服器端還會依字數再截斷。
// - 過期回應守衛:每次 ask / reset 都換一個世代號;晚到的回應(成功或失敗)發現世代已變,就不寫畫面、不進歷史。
// - 答案以 renderMarkdownSafe 呈現(動態載入,不計入初始路由體積);來源面板是原生 <details>,預設收合,標題與分類只用 textContent。
export const HISTORY_RETAIN_TURNS = 5;

export interface AiConversation {
  /** 每次搜尋頁渲染後掛上新的容器(舊容器已被換掉) */
  attach(container: HTMLElement): void;
  ask(question: string): Promise<void>;
  /** 離開搜尋(清空搜尋、換頁):清畫面、清歷史、讓晚到的回應失效 */
  reset(): void;
}

interface Source {
  id: string;
  title: string;
  categoryName: string | null;
}
interface AskResponse {
  answer: string | null;
  noRelevantArticles?: boolean;
  sources?: unknown;
}

const GENERIC_ERROR = "AI 問答失敗,請稍後再試";

function validSources(value: unknown): Source[] {
  if (!Array.isArray(value)) return [];
  const out: Source[] = [];
  for (const s of value) {
    if (typeof s !== "object" || s === null) continue;
    const { id, title, categoryName } = s as Record<string, unknown>;
    if (typeof id !== "string" || typeof title !== "string") continue;
    out.push({ id, title, categoryName: typeof categoryName === "string" && categoryName !== "" ? categoryName : null });
  }
  return out;
}

export interface AiConversationDeps {
  api: Pick<Api, "post">;
  navigate: (path: string) => void;
  /** 載入 Markdown 渲染器(預設動態匯入,不計入初始路由體積);測試可注入以控制時序 */
  loadMarkdown?: () => Promise<{ renderMarkdownSafe: (markdown: string) => DocumentFragment }>;
}

export function createAiConversation(deps: AiConversationDeps): AiConversation {
  const loadMarkdown = deps.loadMarkdown ?? (() => import("./markdown.ts"));
  let container: HTMLElement | null = null;
  let generation = 0;
  let history: Array<{ question: string; answer: string }> = [];

  function sourcesPanel(sources: Source[]): HTMLElement {
    const list = el("div", { class: "ai-source-list" });
    for (const s of sources) {
      const button = el("button", { type: "button", class: "ai-source" }, el("span", { class: "ai-source-title" }, s.title));
      if (s.categoryName !== null) button.append(el("span", { class: "ai-source-category" }, s.categoryName));
      button.addEventListener("click", () => deps.navigate(articlePath(s.id)));
      list.append(button);
    }
    // 摘要不叫「參考來源」:這些是檢索到的文章,不一定都被答案引用
    return el("details", { class: "ai-sources" }, el("summary", {}, `檢索到 ${sources.length} 篇相關文章`), list);
  }

  return {
    attach(next) {
      container = next;
    },
    reset() {
      generation++;
      history = [];
      if (container) {
        container.replaceChildren();
        container.hidden = true;
      }
    },
    async ask(question) {
      const mine = ++generation;
      const isCurrent = () => mine === generation;
      const target = container;
      if (!target) return;

      const status = el("p", { role: "status" }, "思考中…");
      const turn = el("div", { class: "ai-turn" }, el("p", { class: "ai-question" }, question), status);
      target.replaceChildren(turn);
      target.hidden = false;

      let data: AskResponse;
      try {
        data = await deps.api.post<AskResponse>("/api/ask", { question, history: history.slice(-HISTORY_RETAIN_TURNS) });
      } catch (error) {
        if (!isCurrent()) return;
        status.replaceWith(el("p", { role: "alert", class: "form-error" }, error instanceof ApiError ? error.message : GENERIC_ERROR));
        return;
      }
      if (!isCurrent()) return;

      if (data?.noRelevantArticles === true) {
        status.replaceWith(el("p", { class: "ai-none" }, "在你的文章裡找不到相關內容。"));
        return;
      }
      if (typeof data?.answer !== "string") {
        status.replaceWith(el("p", { role: "alert", class: "form-error" }, GENERIC_ERROR));
        return;
      }
      const { renderMarkdownSafe } = await loadMarkdown();
      if (!isCurrent()) return; // 動態載入期間使用者可能已經換頁或再問
      const body = el("div", { class: "ai-answer" }, renderMarkdownSafe(data.answer));
      const sources = validSources(data.sources);
      status.replaceWith(body);
      if (sources.length > 0) turn.append(sourcesPanel(sources));
      history = [...history, { question, answer: data.answer }].slice(-HISTORY_RETAIN_TURNS);
    },
  };
}
