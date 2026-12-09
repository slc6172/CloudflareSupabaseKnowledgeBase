import { errorResponse } from "./response.ts";

export type JsonBody = { ok: true; value: unknown } | { ok: false; response: Response };

// 讀取 JSON 請求主體:要求 application/json(415)、有大小上限(413,不信任 Content-Length,串流計數)、JSON 必須合法(400)。
export async function readJsonBody(request: Request, maxBytes: number): Promise<JsonBody> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!/^application\/json(\s*;|$)/i.test(contentType)) {
    return { ok: false, response: errorResponse(415, "unsupported_media_type", "請求必須是 application/json") };
  }
  const tooLarge = () => ({ ok: false as const, response: errorResponse(413, "payload_too_large", "請求內容過大") });

  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) return tooLarge();

  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > maxBytes) {
        await reader.cancel().catch(() => {});
        return tooLarge();
      }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return { ok: false, response: errorResponse(400, "bad_request", "請求格式不正確") };
  }
}
