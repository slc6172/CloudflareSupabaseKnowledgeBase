import { beforeAll, describe, expect, it } from "vitest";
import { SEED } from "../support/mock-data.ts";
import { createMockSupabase } from "../support/mock-supabase.ts";

// 假 Supabase 的 save_article 要與資料庫(遷移 0014)行為一致:期望的 updated_at 不同 → 409 + PT409,什麼都不寫;沒給 → 不檢查。
// e2e 與 Worker 的整合測試都靠這個假貨,它說謊的話,這些測試就是在測一個不存在的行為。
const BASE = "http://mock.supabase.test";
const KEY = "sb_publishable_mock";
const OWNER = { id: "11111111-1111-4111-8111-111111111111", email: "owner@example.com", password: "mock-password-1" };

let handle: (request: Request) => Promise<Response>;
let token: string;
beforeAll(async () => {
  const mock = await createMockSupabase({ baseUrl: BASE, publishableKey: KEY, ownerId: OWNER.id, ownerEmail: OWNER.email, ownerPassword: OWNER.password });
  handle = (request) => mock.handle(request);
  const login = await handle(new Request(`${BASE}/auth/v1/token?grant_type=password`, { method: "POST", headers: { apikey: KEY, "content-type": "application/json" }, body: JSON.stringify({ email: OWNER.email, password: OWNER.password }) }));
  token = ((await login.json()) as { access_token: string }).access_token;
});

const save = (args: Record<string, unknown>) =>
  handle(new Request(`${BASE}/rest/v1/rpc/save_article`, { method: "POST", headers: { apikey: KEY, authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ p_fields: null, p_tag_ids: null, p_chunks: null, p_embedding_model: null, ...args }) }));

describe("假 Supabase 的 save_article:樂觀並行控制", () => {
  it("期望值與目前相同 → 成功;之後拿舊的期望值 → 409 PT409,而且沒有寫入", async () => {
    const first = (await (await save({ p_id: SEED.article.one, p_fields: { title: "第一次" } })).json()) as { updated_at: string };
    // 時間戳記以毫秒為單位:確保第二次寫入有不同的時間
    await new Promise((r) => setTimeout(r, 5));
    const ok = await save({ p_id: SEED.article.one, p_fields: { title: "第二次" }, p_expected_updated_at: first.updated_at });
    expect(ok.status).toBe(200);
    const stale = await save({ p_id: SEED.article.one, p_fields: { title: "不該寫入" }, p_expected_updated_at: first.updated_at });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "PT409" });
    const again = (await (await save({ p_id: SEED.article.one, p_fields: {} })).json()) as { title: string };
    expect(again.title).toBe("第二次");
  });
  it("不給期望值 → 不檢查;建立(p_id 為 null)忽略期望值", async () => {
    expect((await save({ p_id: SEED.article.one, p_fields: { title: "沒帶" } })).status).toBe(200);
    const created = await save({ p_id: null, p_fields: { title: "新文章" }, p_expected_updated_at: "2000-01-01T00:00:00+00:00" });
    expect(created.status).toBe(200);
  });
});
