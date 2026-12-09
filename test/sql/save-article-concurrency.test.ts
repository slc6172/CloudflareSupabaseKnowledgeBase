import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OWNER_ID, OTHER_USER_ID, asRole, createTestDatabase, describeSql, seedBasic, tryQuery, type TestDb } from "./helpers.ts";

// 樂觀並行控制:save_article 的第 6 個參數 p_expected_updated_at。
// 兩個分頁編輯同一篇時,後存的不能靜默覆蓋先存的:updated_at 與期望值不同 → SQLSTATE PT409(PostgREST → HTTP 409),什麼都不寫。
describeSql("save_article:樂觀並行控制", () => {
  let db: TestDb;
  const ids = {} as { cat: string; tag: string; pub: string; draft: string };
  beforeAll(async () => {
    db = await createTestDatabase();
    Object.assign(ids, await seedBasic(db.client));
  });
  afterAll(async () => db?.drop());

  type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
  const asOwner = (fn: (q: Q) => Promise<void>) => asRole(db.client, "authenticated", { sub: OWNER_ID }, async (q) => fn(q as never));
  const save = (q: Q, id: string, fields: object | null, expected: string | null | undefined, tags: string[] | null = null) =>
    q("select * from public.save_article($1, $2::jsonb, $3::uuid[], null, null, $4::timestamptz)", [id, fields ? JSON.stringify(fields) : null, tags, expected ?? null]);
  const current = async (id: string) => (await db.client.query("select title, updated_at::text as u from articles where id = $1", [id])).rows[0] as { title: string; u: string };

  it("期望值與目前的 updated_at 相同 → 寫入成功,回傳新的 updated_at(之後要用新的才能再存)", async () => {
    const before = await current(ids.pub);
    await asOwner(async (q) => {
      const { rows } = await save(q, ids.pub, { title: "第一次改" }, before.u);
      expect(rows[0]!.title).toBe("第一次改");
      expect(String(rows[0]!.updated_at)).not.toBe(before.u);
    });
  });

  it("期望值是舊的(別的分頁已經存過)→ PT409,而且完全沒寫入(標題、標籤都不動)", async () => {
    const first = await current(ids.pub);
    await db.client.query("update articles set title = '別的分頁改的' where id = $1", [ids.pub]); // 模擬別的分頁先存
    const afterOther = await current(ids.pub);
    expect(afterOther.u).not.toBe(first.u);
    await asOwner(async (q) => {
      const error = await tryQuery(q as never, "select * from public.save_article($1, '{\"title\":\"我的版本\"}'::jsonb, $2::uuid[], null, null, $3::timestamptz)", [ids.pub, [ids.tag], first.u]);
      expect(error).toMatch(/stale|changed/i);
    });
    // 回滾後驗證沒有任何東西被寫入:標題仍是別的分頁改的
    expect((await current(ids.pub)).title).toBe("別的分頁改的");
    // 錯誤碼是 PT409(讓 PostgREST 回 409)
    await asOwner(async (q) => {
      try {
        await q("select * from public.save_article($1, '{\"title\":\"x\"}'::jsonb, null, null, null, $2::timestamptz)", [ids.pub, first.u]);
        throw new Error("應該被拒絕");
      } catch (error) {
        expect((error as { code?: string }).code).toBe("PT409");
      }
    });
  });

  it("只改標籤(不帶欄位)也要檢查期望值:舊的 → 拒絕", async () => {
    const stale = (await current(ids.draft)).u;
    await db.client.query("update articles set title = title || '!' where id = $1", [ids.draft]);
    await asOwner(async (q) => {
      expect(await tryQuery(q as never, "select * from public.save_article($1, null, $2::uuid[], null, null, $3::timestamptz)", [ids.draft, [ids.tag], stale])).toMatch(/stale|changed/i);
    });
  });

  it("不給期望值(null)= 不檢查(向下相容;舊的 5 參數呼叫照常可用)", async () => {
    await asOwner(async (q) => {
      const { rows } = await q("select * from public.save_article($1, '{\"title\":\"沒帶期望值\"}'::jsonb, null, null, null)", [ids.pub]);
      expect(rows[0]!.title).toBe("沒帶期望值");
    });
  });

  it("建立(p_id 為 null)忽略期望值:新文章沒有『舊版本』可比", async () => {
    await asOwner(async (q) => {
      const { rows } = await q("select * from public.save_article(null, '{\"title\":\"新文章\"}'::jsonb, null, null, null, '2000-01-01T00:00:00Z'::timestamptz)");
      expect(rows[0]!.title).toBe("新文章");
    });
  });

  it("授權不變:匿名沒有 EXECUTE;非擁有者被函式內的 is_owner() 擋下(先於期望值檢查);舊的 5 參數簽章已不存在(沒有重載歧義)", async () => {
    const attempt = "select * from public.save_article(null, '{\"title\":\"偷寫\"}'::jsonb, null, null, null, null)";
    await asRole(db.client, "anon", null, async (q) => expect(await tryQuery(q as never, attempt)).toMatch(/permission denied/));
    await asRole(db.client, "authenticated", { sub: OTHER_USER_ID }, async (q) => expect(await tryQuery(q as never, attempt)).toMatch(/not authorized/));
    const { rows } = await db.client.query("select pg_get_function_identity_arguments(p.oid) as args from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'save_article'");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.args).toContain("p_expected_updated_at timestamp with time zone");
  });

  it("兩個並行的寫入:第二個等第一個提交後,看到新的 updated_at → PT409(列鎖 + 比對在同一個交易內,沒有檢查與寫入之間的空窗)", async () => {
    const base = (await current(ids.pub)).u;
    const url = new URL(process.env.TEST_DATABASE_URL!);
    url.pathname = `/${db.client.database}`;
    const a = new pg.Client({ connectionString: url.toString() });
    const b = new pg.Client({ connectionString: url.toString() });
    await Promise.all([a.connect(), b.connect()]);
    try {
      for (const c of [a, b]) {
        await c.query("begin");
        await c.query("set local role authenticated");
        await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: OWNER_ID, role: "authenticated" })]);
      }
      await a.query("select * from public.save_article($1, '{\"title\":\"A 先\"}'::jsonb, null, null, null, $2::timestamptz)", [ids.pub, base]);
      const pendingB = b.query("select * from public.save_article($1, '{\"title\":\"B 後\"}'::jsonb, null, null, null, $2::timestamptz)", [ids.pub, base]).then(
        () => "ok",
        (error: { code?: string }) => error.code ?? "error",
      );
      await new Promise((r) => setTimeout(r, 300)); // B 此時應卡在列鎖
      await a.query("commit");
      expect(await pendingB).toBe("PT409");
      await b.query("rollback");
    } finally {
      await a.query("rollback").catch(() => {});
      await b.query("rollback").catch(() => {});
      await Promise.all([a.end(), b.end()]);
    }
    expect((await current(ids.pub)).title).toBe("A 先");
  });
});
