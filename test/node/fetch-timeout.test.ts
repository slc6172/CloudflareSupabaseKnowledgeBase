import { describe, expect, it } from "vitest";
import { fetchWithTimeout } from "../../scripts/lib/fetch-timeout.ts";

// 一個「永遠不回應、只在被取消時拒絕」的假 fetch,和真實網路黑洞的行為一樣
const hanging = ((_input: RequestInfo | URL, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
  })) as typeof fetch;

describe("fetchWithTimeout", () => {
  it("逾時以 TimeoutError 拒絕(呼叫端會把它當成可重試的失敗)", async () => {
    await expect(fetchWithTimeout(30, hanging)("https://x.test/")).rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("回應夠快就原樣回傳,並保留呼叫端傳入的其他 init 欄位", async () => {
    let seen: RequestInit | undefined;
    const ok = (async (_i: RequestInfo | URL, init?: RequestInit) => {
      seen = init;
      return new Response("ok");
    }) as typeof fetch;
    const res = await fetchWithTimeout(1000, ok)("https://x.test/", { method: "POST", body: "{}" });
    expect(await res.text()).toBe("ok");
    expect(seen).toMatchObject({ method: "POST", body: "{}" });
    expect(seen?.signal).toBeInstanceOf(AbortSignal);
  });

  it("呼叫端自己帶了 signal 就尊重它,不覆蓋", async () => {
    const own = new AbortController();
    const pending = fetchWithTimeout(60_000, hanging)("https://x.test/", { signal: own.signal });
    own.abort(new Error("caller-abort"));
    await expect(pending).rejects.toThrow("caller-abort");
  });

  it.each([0, -1, 1.5, Number.NaN])("逾時值 %s 不合法 → 立刻丟錯(不默默變成永遠不逾時)", (ms) => {
    expect(() => fetchWithTimeout(ms)).toThrow("timeoutMs");
  });
});
