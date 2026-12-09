// 給部署流程裡的 CLI(煙霧測試、版本閘門)用的 fetch:每個請求都有自己的逾時。
// 沒有它,對方「接受連線卻不回應」(剛部署完新舊版本並存、Supabase 暫停或網路黑洞)時,請求會一路等到 Node 預設的 5 分鐘;
// 逾時會以 TimeoutError 拒絕,呼叫端(runSmoke / checkSchemaVersion)本來就會把例外轉成「可重試的失敗」。
// 呼叫端自己帶了 signal 就尊重它,不覆蓋。
export function fetchWithTimeout(timeoutMs: number, base: typeof fetch = fetch): typeof fetch {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new Error("timeoutMs 必須是正整數");
  return (input, init) => base(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(timeoutMs) });
}
