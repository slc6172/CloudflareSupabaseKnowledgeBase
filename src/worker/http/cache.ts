import type { RequestContext } from "./router.ts";

// 匿名 GET 的邊緣快取(Workers Cache API)。規則:
// - 只快取「匿名」的 GET 200:已登入(有 session)一律繞過,不讀也不寫——擁有者看得到草稿,不能拿到匿名版本。
// - 鍵 = 網址(查詢參數排序後);Cookie 與其他標頭不是鍵的一部分,所以匿名請求夾帶任何 Cookie 都不影響命中。
// - 回給瀏覽器的永遠是 no-store(瀏覽器不留匿名版本,否則登入後會看到過期內容);存進邊緣快取的那份才是 public + max-age。
// - 帶 Set-Cookie 的回應不存。快取讀寫的例外一律吞掉:快取故障絕不影響可用性。
export async function cachedAnonymousGet(args: {
  request: Request;
  ctx: RequestContext;
  ttlSeconds: number;
  produce: () => Promise<Response>;
}): Promise<Response> {
  const { request, ctx, ttlSeconds, produce } = args;
  const cache = ctx.services?.cache ?? null;
  if (cache === null || ttlSeconds <= 0 || request.method !== "GET" || ctx.session !== null) return produce();

  const key = cacheKey(request);
  try {
    const hit = await cache.match(key);
    if (hit) {
      ctx.cache = "hit";
      const response = new Response(hit.body, hit);
      response.headers.set("cache-control", "no-store");
      return response;
    }
  } catch {
    // 快取讀取失敗:當作 miss
  }

  ctx.cache = "miss";
  const response = await produce();
  if (response.status === 200 && !response.headers.has("set-cookie")) {
    try {
      const stored = new Response(response.clone().body, response);
      stored.headers.set("cache-control", `public, max-age=${ttlSeconds}`);
      await cache.put(key, stored);
    } catch {
      // 快取寫入失敗:忽略
    }
  }
  response.headers.set("cache-control", "no-store");
  return response;
}

function cacheKey(request: Request): Request {
  const url = new URL(request.url);
  url.searchParams.sort();
  url.hash = "";
  return new Request(url.toString(), { method: "GET" });
}
