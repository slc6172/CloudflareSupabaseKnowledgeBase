import type { Api } from "./api.ts";

// 標籤 id → 名稱的快取(給「目前的標籤篩選」膠囊用)。
// - 標籤網址裡只有 id,名稱來自 GET /api/tags;每個 api 實例只載一次,失敗不快取。
// - 這個分頁裡標籤被改動(新增 / 改名 / 合併 / 刪除)時,api.ts 會呼叫 invalidateTagNames,下次渲染重新載入。
// - 另外:快取命中但網址裡有快取沒有的 id(別的分頁 / 別的裝置新建的標籤)→ 重載一次(見 resolveTagNames)。

const nameCache = new WeakMap<object, Promise<Map<string, string>>>();

function loadTagNames(api: Api): Promise<Map<string, string>> {
  const cached = nameCache.get(api);
  if (cached) return cached;
  const pending = api.get<{ tags?: unknown }>("/api/tags").then((data) => {
    if (!Array.isArray(data?.tags)) throw new Error("bad shape");
    const names = new Map<string, string>();
    for (const t of data.tags as unknown[]) {
      const { id, name } = (t ?? {}) as Record<string, unknown>;
      if (typeof id === "string" && typeof name === "string") names.set(id, name);
    }
    return names;
  });
  nameCache.set(api, pending);
  pending.catch(() => nameCache.delete(api)); // 失敗不快取,下次渲染會重試
  return pending;
}

// 快取命中、但網址裡有快取沒有的標籤 id(例如這個分頁開著的時候才新建的標籤)→ 丟掉快取、重載一次。
// 重載後還是找不到(標籤真的被刪了)就照樣顯示替代文字,每次渲染最多多一個請求,不會迴圈。
export async function resolveTagNames(api: Api, ids: string[]): Promise<Map<string, string>> {
  const cached = nameCache.get(api);
  const names = await loadTagNames(api);
  if (cached === undefined || ids.every((id) => names.has(id))) return names;
  if (nameCache.get(api) === cached) nameCache.delete(api);
  try {
    return await loadTagNames(api);
  } catch {
    return names; // 重載失敗:沿用舊快取,已知的名稱照常顯示
  }
}


// 這個 api 實例上的標籤被改動了:丟掉快取(下次 resolveTagNames 會重新載入)
export function invalidateTagNames(api: object): void {
  nameCache.delete(api);
}
