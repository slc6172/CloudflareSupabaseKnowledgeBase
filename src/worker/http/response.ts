// 回應工具。錯誤格式固定為 { code, message }:message 對使用者安全,細節只進日誌;
// 絕不回傳堆疊或上游錯誤原文。

export function json(body: unknown, status = 200, init: HeadersInit = {}): Response {
  const headers = new Headers(init);
  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(body), { status, headers });
}

export function errorResponse(
  status: number,
  code: string,
  message: string,
  init: HeadersInit = {},
): Response {
  return json({ code, message }, status, init);
}
