import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL } from "../../src/worker/embedding/constants.ts";
import { EMBEDDING_BATCH_SIZE } from "../../src/worker/embedding/workers-ai.ts";

// 從擁有者本機呼叫 Workers AI 的 REST API(評測工具用;Worker 內部用的是 AI binding)。
// 查證(2026-11-03,Cloudflare 官方文件):POST /accounts/{account_id}/ai/run/{model},標頭 Authorization: Bearer <API token>,
// token 需要 Account → Workers AI → Read 權限;主體與 binding 相同是 { text: string | string[] }。
// 非批次回應的外層格式文件沒有明說(Cloudflare API 慣例是 { result, success, errors }),所以同時接受 { result: { data } } 與 { data },並驗證維度。
// 令牌只放在請求標頭;所有錯誤訊息都是固定文字(只帶狀態碼與 Cloudflare 的數字錯誤碼),不含令牌、輸入文字、向量或回應內容。
export type RestEmbeddingErrorKind = "auth" | "http" | "network" | "timeout" | "invalid_response";

// 注意:不用建構子參數屬性(constructor(readonly kind))——Node 的「只擦除型別」模式不支援,CLI 會載入失敗(test/node/eval-cli-process.test.ts 守住)
export class RestEmbeddingError extends Error {
  readonly kind: RestEmbeddingErrorKind;
  constructor(kind: RestEmbeddingErrorKind, message: string) {
    super(message);
    this.name = "RestEmbeddingError";
    this.kind = kind;
  }
}

export interface RestEmbedder {
  embed(texts: string[]): Promise<number[][]>;
}

const ACCOUNT_ID = /^[A-Za-z0-9]{1,64}$/;
const DEFAULT_TIMEOUT_MS = 30_000;
const isVector = (v: unknown): v is number[] => Array.isArray(v) && v.length === EMBEDDING_DIMENSIONS && v.every((n) => typeof n === "number" && Number.isFinite(n));

export function createRestEmbedder(options: { accountId: string; apiToken: string; fetch?: typeof fetch; timeoutMs?: number }): RestEmbedder {
  if (!ACCOUNT_ID.test(options.accountId)) throw new RangeError("CLOUDFLARE_ACCOUNT_ID 格式不正確");
  if (options.apiToken.trim() === "") throw new RangeError("CLOUDFLARE_API_TOKEN 不能是空的");
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const url = `https://api.cloudflare.com/client/v4/accounts/${options.accountId}/ai/run/${EMBEDDING_MODEL}`;

  const codesOf = (body: unknown): string => {
    const errors = (body as { errors?: unknown } | null)?.errors;
    const codes = Array.isArray(errors) ? errors.map((e) => (e as { code?: unknown })?.code).filter((c): c is number => typeof c === "number") : [];
    return codes.length > 0 ? `(錯誤碼 ${codes.join(", ")})` : "";
  };

  async function embedBatch(batch: string[]): Promise<number[][]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await doFetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${options.apiToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ text: batch }),
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted || (error as { name?: string })?.name === "AbortError") throw new RestEmbeddingError("timeout", `呼叫 Workers AI 逾時(${Math.round(timeoutMs / 1000)} 秒)`);
      throw new RestEmbeddingError("network", "無法連線到 Cloudflare API,請檢查網路");
    } finally {
      clearTimeout(timer);
    }

    const body: unknown = await response.json().catch(() => null);
    if (response.status === 401 || response.status === 403) {
      throw new RestEmbeddingError("auth", `Cloudflare 拒絕了這個 API token(${response.status}):請確認它有 Account → Workers AI → Read 權限、帳號 ID 正確,且尚未過期${codesOf(body)}`);
    }
    if (!response.ok || (body as { success?: unknown } | null)?.success === false) {
      throw new RestEmbeddingError("http", `Cloudflare API 回應錯誤(HTTP ${response.status})${codesOf(body)}`);
    }
    const data = (body as { result?: { data?: unknown }; data?: unknown } | null)?.result?.data ?? (body as { data?: unknown } | null)?.data;
    if (!Array.isArray(data) || data.length !== batch.length || !data.every(isVector)) {
      throw new RestEmbeddingError("invalid_response", `回應形狀不對(預期 ${batch.length} 個 ${EMBEDDING_DIMENSIONS} 維向量)`);
    }
    return data;
  }

  return {
    async embed(texts) {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += EMBEDDING_BATCH_SIZE) out.push(...(await embedBatch(texts.slice(i, i + EMBEDDING_BATCH_SIZE))));
      return out;
    },
  };
}
