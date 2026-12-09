// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../src/web/api.ts";
import { createAiConversation } from "../../src/web/ai-answer.ts";

//
// 回應晚到時不能再寫進歷史或畫面;來源面板預設收合、標題與分類只以純文字呈現。
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

interface Pending {
  body: { question: string; history: Array<{ question: string; answer: string }> };
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}
let container: HTMLElement;
beforeEach(() => {
  document.body.replaceChildren();
  container = document.createElement("div");
  container.hidden = true;
  document.body.append(container);
});

function setup() {
  const pending: Pending[] = [];
  const post = vi.fn((_path: string, body?: unknown) => new Promise((resolve, reject) => pending.push({ body: JSON.parse(JSON.stringify(body)), resolve, reject })));
  const navigate = vi.fn();
  const conv = createAiConversation({ api: { post } as never, navigate });
  conv.attach(container);
  return { conv, post, navigate, pending };
}
const answer = (text: string, sources: unknown[] = []) => ({ answer: text, sources });
const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};
const text = () => container.textContent ?? "";

describe("ask:請求與正常流程", () => {
  it("POST /api/ask,本文只有 question 與 history;送出時顯示問題與「思考中」,抵達後顯示答案(Markdown 以安全方式呈現)並取消隱藏", async () => {
    const { conv, post, pending } = setup();
    const done = conv.ask("問題A");

    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]![0]).toBe("/api/ask");
    expect(pending[0]!.body).toEqual({ question: "問題A", history: [] });
    expect(container.hidden).toBe(false);
    expect(text()).toContain("問題A");
    expect(container.querySelector("[role=status]")?.textContent).toMatch(/思考中/);

    pending[0]!.resolve(answer("答案 **粗體** <img src=x onerror=alert(1)>"));
    await done;

    expect(text()).toContain("答案");
    expect(container.querySelector("strong")?.textContent).toBe("粗體");
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("[role=status]")).toBeNull();
  });
});

describe("過期回應守衛(對話歷史)", () => {
  it("搜尋 A → 在 A 抵達前 reset(清空搜尋回到列表)→ A 晚到:歷史仍為空、畫面不出現 A 的回答", async () => {
    const { conv, pending } = setup();
    const a = conv.ask("問題A");
    conv.reset();
    pending[0]!.resolve(answer("答案A"));
    await a;

    expect(text()).toBe("");
    expect(container.hidden).toBe(true);
    void conv.ask("問題B");
    expect(pending[1]!.body).toEqual({ question: "問題B", history: [] }); // A 沒有被當成上下文
  });

  it("兩個搜尋重疊:B 先抵達、A 後抵達 → 只有 B 進入歷史與畫面", async () => {
    const { conv, pending } = setup();
    const a = conv.ask("問題A");
    const b = conv.ask("問題B");
    pending[1]!.resolve(answer("答案B"));
    pending[0]!.resolve(answer("答案A"));
    await Promise.all([a, b]);

    expect(text()).toContain("問題B");
    expect(text()).not.toContain("問題A");
    expect(text()).not.toContain("答案A");
    void conv.ask("問題C");
    expect(pending[2]!.body.history).toEqual([{ question: "問題B", answer: "答案B" }]);
  });

  it("兩個搜尋重疊:A 先抵達、B 後抵達 → 同樣只有 B", async () => {
    const { conv, pending } = setup();
    const a = conv.ask("問題A");
    const b = conv.ask("問題B");
    pending[0]!.resolve(answer("答案A"));
    pending[1]!.resolve(answer("答案B"));
    await Promise.all([a, b]);

    void conv.ask("問題C");
    expect(pending[2]!.body.history).toEqual([{ question: "問題B", answer: "答案B" }]);
  });

  it("過期的失敗回應也不會把錯誤訊息畫到新畫面上", async () => {
    const { conv, pending } = setup();
    const a = conv.ask("問題A");
    conv.reset();
    pending[0]!.reject(new ApiError(502, "ai_unavailable", "AI 服務暫時無法使用"));
    await a;
    expect(text()).toBe("");
  });

  it("連續多輪追問:歷史依序累積並隨請求帶回;超過保留輪數(5)只留最近幾輪", async () => {
    const { conv, pending } = setup();
    for (let n = 1; n <= 7; n++) {
      const p = conv.ask(`問題${n}`);
      pending[n - 1]!.resolve(answer(`答案${n}`));
      await p;
    }
    expect(pending[1]!.body.history).toEqual([{ question: "問題1", answer: "答案1" }]);
    void conv.ask("問題8");
    const history = pending[7]!.body.history;
    expect(history).toHaveLength(5);
    expect(history[0]).toEqual({ question: "問題3", answer: "答案3" });
    expect(history[4]).toEqual({ question: "問題7", answer: "答案7" });
  });

  it("reset 之後歷史清空", async () => {
    const { conv, pending } = setup();
    const p = conv.ask("問題1");
    pending[0]!.resolve(answer("答案1"));
    await p;
    conv.reset();
    void conv.ask("問題2");
    expect(pending[1]!.body.history).toEqual([]);
  });
});

describe("沒有結果與錯誤:不進歷史", () => {
  it("noRelevantArticles:固定訊息、沒有來源面板、不進歷史", async () => {
    const { conv, pending } = setup();
    const p = conv.ask("冷門問題");
    pending[0]!.resolve({ answer: null, noRelevantArticles: true, sources: [] });
    await p;

    expect(text()).toContain("找不到相關");
    expect(container.querySelector("details")).toBeNull();
    void conv.ask("下一題");
    expect(pending[1]!.body.history).toEqual([]);
  });

  it.each([
    ["額度用完", new ApiError(429, "ai_quota_exhausted", "AI 額度已用完,請稍後再試"), "AI 額度已用完,請稍後再試"],
    ["網路失敗", new ApiError(0, "network_error", "網路連線失敗,請檢查連線後再試"), "網路連線失敗,請檢查連線後再試"],
    ["非 ApiError", new Error("secret internal detail"), "AI 問答失敗,請稍後再試"],
  ])("%s → 以 role=alert 顯示訊息(只用 textContent,不顯示內部錯誤文字),不進歷史", async (_label, error, shown) => {
    const { conv, pending } = setup();
    const p = conv.ask("問題");
    pending[0]!.reject(error);
    await p;

    const alert = container.querySelector("[role=alert]");
    expect(alert?.textContent).toBe(shown);
    expect(text()).not.toContain("secret internal detail");
    expect(container.querySelector("[role=status]")).toBeNull();
    void conv.ask("下一題");
    expect(pending[1]!.body.history).toEqual([]);
  });

  it("回應形狀不對(沒有 answer 字串)→ 當成失敗,不進歷史", async () => {
    const { conv, pending } = setup();
    const p = conv.ask("問題");
    pending[0]!.resolve({ nothing: true });
    await p;
    expect(container.querySelector("[role=alert]")).not.toBeNull();
    void conv.ask("下一題");
    expect(pending[1]!.body.history).toEqual([]);
  });
});

describe("來源面板", () => {
  const sources = [
    { id: A, title: "Kubernetes 入門", categoryName: "維運" },
    { id: B, title: "<b>未分類</b>", categoryName: null },
  ];
  async function answered(extra: unknown[] = sources) {
    const ctx = setup();
    const p = ctx.conv.ask("q");
    ctx.pending[0]!.resolve(answer("答案", extra));
    await p;
    return ctx;
  }

  it("一個原生 <details>,預設收合(沒有 open);摘要是「檢索到 N 篇相關文章」,不叫「參考來源」", async () => {
    await answered();
    const details = container.querySelectorAll("details");
    expect(details).toHaveLength(1);
    expect(details[0]!.hasAttribute("open")).toBe(false);
    const summary = details[0]!.querySelector("summary")!.textContent!;
    expect(summary).toContain("2");
    expect(summary).toMatch(/相關文章/);
    expect(summary).not.toContain("參考來源");
  });

  it("每篇一個按鈕、依回傳順序;標題是主要文字、分類是次要文字;沒有分類時不出現次要元素,也沒有 null 或空白", async () => {
    await answered();
    const rows = [...container.querySelectorAll<HTMLButtonElement>("details button")];
    expect(rows.map((r) => r.querySelector(".ai-source-title")!.textContent)).toEqual(["Kubernetes 入門", "<b>未分類</b>"]);
    expect(rows[0]!.querySelector(".ai-source-category")!.textContent).toBe("維運");
    expect(rows[1]!.querySelector(".ai-source-category")).toBeNull();
    expect(rows[1]!.textContent).not.toMatch(/null|undefined/);
  });

  it("標題與分類只以純文字插入:資料中的標記不會變成元素", async () => {
    await answered();
    expect(container.querySelector("details b")).toBeNull();
  });

  it("點擊一列 → 站內導覽到該文章", async () => {
    const { navigate } = await answered();
    container.querySelectorAll<HTMLButtonElement>("details button")[1]!.click();
    expect(navigate).toHaveBeenCalledWith(`/a/${B}`); // 文章詳情的網址是 /a/<id>(router.articlePath)
  });

  it("沒有來源(空陣列)→ 不畫面板;來源項目形狀不對的會被略過", async () => {
    await answered([]);
    expect(container.querySelector("details")).toBeNull();
    document.body.replaceChildren();
    container = document.createElement("div");
    document.body.append(container);
    await answered([{ id: A, title: "好的", categoryName: null }, { id: 5, title: "壞的" }, null, { id: B }]);
    expect(container.querySelectorAll("details button")).toHaveLength(1);
  });

  it("每個新答案都重建面板並預設收合,即使上一個是展開的;答案文字仍在面板上方", async () => {
    const { conv, pending } = await answered();
    container.querySelector("details")!.setAttribute("open", "");
    const p = conv.ask("q2");
    pending[1]!.resolve(answer("第二個答案", sources));
    await p;
    const details = container.querySelectorAll("details");
    expect(details).toHaveLength(1);
    expect(details[0]!.hasAttribute("open")).toBe(false);
    expect(container.textContent!.indexOf("第二個答案")).toBeLessThan(container.textContent!.indexOf("檢索到"));
  });
});

describe("過期回應守衛:Markdown 動態載入期間的空窗", () => {
  function setupWithLoader() {
    const pending: Pending[] = [];
    const loads: Array<() => void> = [];
    const post = vi.fn((_path: string, body?: unknown) => new Promise((resolve, reject) => pending.push({ body: JSON.parse(JSON.stringify(body)), resolve, reject })));
    const loadMarkdown = vi.fn(
      () =>
        new Promise<{ renderMarkdownSafe: (md: string) => DocumentFragment }>((resolve) =>
          loads.push(() => resolve({ renderMarkdownSafe: (md) => document.createRange().createContextualFragment(`<p>${md}</p>`) })),
        ),
    );
    const conv = createAiConversation({ api: { post } as never, navigate: vi.fn(), loadMarkdown });
    conv.attach(container);
    return { conv, pending, loads, loadMarkdown };
  }

  it("回應抵達、Markdown 還在載入時 reset → 答案不上畫面、不進歷史", async () => {
    const { conv, pending, loads, loadMarkdown } = setupWithLoader();
    const a = conv.ask("問題A");
    pending[0]!.resolve(answer("答案A"));
    await flush();
    expect(loadMarkdown).toHaveBeenCalledTimes(1);

    conv.reset();
    loads[0]!();
    await a;

    expect(text()).toBe("");
    void conv.ask("問題B");
    expect(pending[1]!.body.history).toEqual([]);
  });

  it("A 在載入 Markdown 時使用者又問了 B:A 完成後只有 B 會進歷史", async () => {
    const { conv, pending, loads } = setupWithLoader();
    const a = conv.ask("問題A");
    pending[0]!.resolve(answer("答案A"));
    await flush();
    const b = conv.ask("問題B");
    pending[1]!.resolve(answer("答案B"));
    await flush();
    loads[0]!();
    loads[1]!();
    await Promise.all([a, b]);

    expect(text()).toContain("答案B");
    expect(text()).not.toContain("答案A");
    void conv.ask("問題C");
    expect(pending[2]!.body.history).toEqual([{ question: "問題B", answer: "答案B" }]);
  });

  it("回應抵達時已經過期 → 連 Markdown 都不必載入", async () => {
    const { conv, pending, loadMarkdown } = setupWithLoader();
    const a = conv.ask("問題A");
    conv.reset();
    pending[0]!.resolve(answer("答案A"));
    await a;
    expect(loadMarkdown).not.toHaveBeenCalled();
  });
});
