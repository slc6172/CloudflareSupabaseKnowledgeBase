export interface SchemaGateResult {
  ok: boolean;
  actual: number | null;
  message: string;
}

// 部署前的資料庫版本閘門:程式碼先上、資料庫沒跟上,是「貼 SQL」流程最常見的事故。
// 只用 publishable key(公開值)呼叫匿名可執行的 schema_version(),所以 CI 不需要任何資料庫憑證。
// 標頭(依 Supabase 官方文件):Data API 的範例同時送 apikey 與 Authorization: Bearer <金鑰>;
// 已登入時 Authorization 改放使用者 JWT、apikey 仍放 publishable key。「不要把 API 金鑰當 Bearer」的警告是針對 Edge Function。
// 訊息會出現在公開的 Actions 日誌,所以任何情況都不得包含金鑰。
export async function checkSchemaVersion(options: {
  supabaseUrl: string;
  publishableKey: string;
  required: number;
  fetch: typeof fetch;
}): Promise<SchemaGateResult> {
  const { supabaseUrl, publishableKey, required } = options;
  if (!supabaseUrl) return fail("SUPABASE_URL 未設定(GitHub repo → Settings → Secrets and variables → Actions → Variables)");
  if (!publishableKey) return fail("SUPABASE_PUBLISHABLE_KEY 未設定(同上,它是公開值,放 Variables 即可)");

  let response: Response;
  try {
    response = await options.fetch(new URL("/rest/v1/rpc/schema_version", supabaseUrl).toString(), {
      method: "POST",
      headers: {
        apikey: publishableKey,
        authorization: `Bearer ${publishableKey}`,
        "content-type": "application/json",
      },
      body: "{}",
    });
  } catch (error) {
    return fail(`無法連線到 Supabase(${error instanceof Error ? error.name : "NonError"});專案可能被暫停或網址錯誤`);
  }

  if (response.status === 404) {
    return fail(
      "找不到 schema_version():資料庫尚未套用第一份遷移。請先把 schema-bundle 貼進 Supabase SQL Editor 執行(見 README 的部署步驟)",
    );
  }
  if (!response.ok) return fail(`呼叫 schema_version() 失敗,狀態碼 ${response.status}`);

  const body: unknown = await response.json().catch(() => null);
  if (typeof body !== "number" || !Number.isInteger(body)) return fail("schema_version() 的回應不是整數");

  if (body < required) {
    return {
      ok: false,
      actual: body,
      message:
        `資料庫版本 ${body} 低於此版本需要的 ${required}。` +
        "請下載本次執行產生的 schema-bundle artifact,整份貼進 Supabase Dashboard 的 SQL Editor 執行,然後重跑失敗的 job。",
    };
  }
  return {
    ok: true,
    actual: body,
    message: body === required ? `資料庫版本 ${body},符合需要` : `資料庫版本 ${body} 較新於此版本需要的 ${required}(例如重新部署舊標籤),可繼續`,
  };
}

function fail(message: string): SchemaGateResult {
  return { ok: false, actual: null, message };
}
