import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OTHER_USER_ID, OWNER_ID, asRole, createTestDatabase, describeSql, seedBasic, tryQuery, type TestDb } from "./helpers.ts";

type Row = Record<string, unknown>;
type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Row[]; rowCount: number | null }>;
type Who = "anon" | "owner" | "other";

// 合併標籤與批次文章操作的 RPC:SECURITY DEFINER,第一行檢查 is_owner();anon 沒有 EXECUTE。
describeSql("merge_tags 與批次 RPC", () => {
  let db: TestDb;
  const ids = {} as Record<string, string>;
  const MISSING = "99999999-9999-4999-8999-999999999999";

  beforeAll(async () => {
    db = await createTestDatabase();
    await seedBasic(db.client);
    await db.client.query("delete from articles");
    await db.client.query("delete from categories");
    await db.client.query("delete from tags");
  });
  afterAll(async () => db?.drop());

  const run = async (who: Who, fn: (q: Q) => Promise<void>) => {
    const role = who === "anon" ? "anon" : "authenticated";
    const claims = who === "anon" ? null : { sub: who === "owner" ? OWNER_ID : OTHER_USER_ID };
    await asRole(db.client, role, claims, async (q) => fn(q as unknown as Q));
  };
  const err = (q: Q, sql: string, params: unknown[] = []) => tryQuery(q as never, sql, params);
  // 在回滾的交易內建資料(以 postgres 身分,繞過 RLS;之後切回指定角色再呼叫 RPC)
  const seed = async (q: Q) => {
    await q("reset role");
    const one = async (sql: string, params: unknown[] = []) => (await q(sql, params)).rows[0]!.id as string;
    ids.tA = await one("insert into tags (name) values ('A') returning id");
    ids.tB = await one("insert into tags (name) values ('B') returning id");
    ids.tC = await one("insert into tags (name) values ('C') returning id");
    ids.cat = await one("insert into categories (name) values ('分類') returning id");
    ids.cat2 = await one("insert into categories (name) values ('分類二') returning id");
    ids.a1 = await one("insert into articles (title, content_md, status) values ('a1','x','published') returning id");
    ids.a2 = await one("insert into articles (title, content_md, status) values ('a2','x','published') returning id");
    ids.a3 = await one("insert into articles (title, content_md, status) values ('草稿 a3','x','draft') returning id");
    // a1: A 與 B;a2: 只有 A;a3(草稿): 只有 A
    await q("insert into article_tags values ($1,$2),($1,$3),($4,$2),($5,$2)", [ids.a1, ids.tA, ids.tB, ids.a2, ids.a3]);
  };
  const as = async (q: Q, who: Exclude<Who, "anon">) => {
    await q("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ role: "authenticated", sub: who === "owner" ? OWNER_ID : OTHER_USER_ID })]);
    await q("set local role authenticated");
  };
  const tagsOf = async (q: Q, articleId: string) => (await q("select tag_id from article_tags where article_id = $1 order by tag_id", [articleId])).rows.map((r) => r.tag_id);

  describe("merge_tags(source, target)", () => {
    it("把來源標籤的文章(含草稿)全部掛到目標標籤上,兩者都有的文章只留一筆關聯,來源標籤被刪除,回傳目標標籤", async () => {
      await run("owner", async (q) => {
        await seed(q);
        await as(q, "owner");
        const merged = (await q("select * from public.merge_tags($1, $2)", [ids.tA, ids.tB])).rows[0]!;
        expect(merged).toMatchObject({ id: ids.tB, name: "B" });
        expect(await tagsOf(q, ids.a1!)).toEqual([ids.tB]); // 原本 A + B → 只剩 B(一筆)
        expect(await tagsOf(q, ids.a2!)).toEqual([ids.tB]);
        expect(await tagsOf(q, ids.a3!)).toEqual([ids.tB]); // 草稿也搬過去
        expect((await q("select count(*)::int as n from tags where id = $1", [ids.tA])).rows[0]!.n).toBe(0);
        expect((await q("select count(*)::int as n from tags")).rows[0]!.n).toBe(2);
      });
    });

    it("不動文章本身:updated_at 不變", async () => {
      await run("owner", async (q) => {
        await seed(q);
        await q("alter table articles disable trigger articles_touch_updated_at");
        await q("update articles set updated_at = '2020-01-01T00:00:00Z'");
        await q("alter table articles enable trigger articles_touch_updated_at");
        await as(q, "owner");
        await q("select * from public.merge_tags($1, $2)", [ids.tA, ids.tB]);
        const years = (await q("select extract(year from updated_at)::int as y from articles")).rows.map((r) => r.y);
        expect(years).toEqual([2020, 2020, 2020]);
      });
    });

    it.each([
      ["來源與目標相同", (i: Record<string, string>) => [i.tA, i.tA], /source and target must differ/],
      ["來源不存在", (i: Record<string, string>) => [MISSING, i.tB], /source tag not found/],
      ["目標不存在", (i: Record<string, string>) => [i.tA, MISSING], /target tag not found/],
      ["來源是 NULL", (i: Record<string, string>) => [null, i.tA], /source and target must differ/],
      ["目標是 NULL", (i: Record<string, string>) => [i.tA, null], /source and target must differ/],
    ])("%s → 明確錯誤,而且什麼都沒改", async (_name, args, pattern) => {
      await run("owner", async (q) => {
        await seed(q);
        await as(q, "owner");
        const [source, target] = args(ids);
        expect(await err(q, "select * from public.merge_tags($1, $2)", [source, target])).toMatch(pattern);
        expect(await tagsOf(q, ids.a1!)).toEqual([ids.tA, ids.tB].sort());
        expect((await q("select count(*)::int as n from tags")).rows[0]!.n).toBe(3);
      });
    });

    it("授權:匿名沒有 EXECUTE(permission denied);已登入的非擁有者被函式內的 is_owner() 擋下(not authorized),什麼都沒改", async () => {
      await run("owner", async (q) => {
        await seed(q);
        await q("select set_config('request.jwt.claims', '{\"role\":\"anon\"}', true)");
        await q("set local role anon");
        expect(await err(q, "select * from public.merge_tags($1, $2)", [ids.tA, ids.tB])).toMatch(/permission denied/);
      });
      await run("owner", async (q) => {
        await seed(q);
        await as(q, "other");
        expect(await err(q, "select * from public.merge_tags($1, $2)", [ids.tA, ids.tB])).toMatch(/not authorized/);
        await q("reset role");
        expect((await q("select count(*)::int as n from tags")).rows[0]!.n).toBe(3);
      });
    });

  // ---------------- 批次 RPC ----------------
  const NOT_FOUND = /batch: article not found/;
  const idsRequired = /batch: ids required \(1–100\)/;

  describe("批次共通規則(三個 RPC 都一樣)", () => {
    const calls: Array<[string, (i: Record<string, string>, articles: string[]) => string, (i: Record<string, string>) => unknown[]]> = [
      ["batch_delete_articles", () => "select * from public.batch_delete_articles($1::uuid[])", (_i) => []],
      ["batch_set_category", () => "select * from public.batch_set_category($1::uuid[], $2)", (i) => [i.cat]],
      ["batch_add_tags", () => "select * from public.batch_add_tags($1::uuid[], $2::uuid[])", (i) => [[i.tA]]],
    ];
    const callSql = (name: string) => calls.find((c) => c[0] === name)![1]({}, []);
    const extra = (name: string) => calls.find((c) => c[0] === name)![2](ids);

    it.each(calls.map((c) => c[0]))("%s:空陣列 / NULL / 超過 100 篇 → 明確錯誤;恰好 100 篇可以(這裡只驗證不被數量擋下)", async (name) => {
      await run("owner", async (q) => {
        await seed(q);
        await as(q, "owner");
        expect(await err(q, callSql(name), [[], ...extra(name)])).toMatch(idsRequired);
        expect(await err(q, callSql(name), [null, ...extra(name)])).toMatch(idsRequired);
        const many = Array.from({ length: 101 }, (_, k) => `00000000-0000-4000-8000-${String(k).padStart(12, "0")}`);
        expect(await err(q, callSql(name), [many, ...extra(name)])).toMatch(idsRequired);
        const hundred = many.slice(0, 100);
        expect(await err(q, callSql(name), [hundred, ...extra(name)])).toMatch(NOT_FOUND); // 數量合法,所以錯誤是「找不到文章」而不是數量
      });
    });

    it.each(calls.map((c) => c[0]))("%s:任何一個 id 不存在 → 整批回滾(其餘的也不會被改)", async (name) => {
      await run("owner", async (q) => {
        await seed(q);
        await as(q, "owner");
        expect(await err(q, callSql(name), [[ids.a1, MISSING], ...extra(name)])).toMatch(NOT_FOUND);
        expect((await q("select count(*)::int as n from articles")).rows[0]!.n).toBe(3);
        expect((await q("select count(*)::int as n from articles where category_id is not null")).rows[0]!.n).toBe(0);
        expect((await q("select count(*)::int as n from article_tags")).rows[0]!.n).toBe(4);
      });
    });

    it.each(calls.map((c) => c[0]))("%s:授權——匿名沒有 EXECUTE;已登入的非擁有者被 is_owner() 擋下(連參數不合法也先報 not authorized),什麼都沒改", async (name) => {
      await run("owner", async (q) => {
        await seed(q);
        await q("select set_config('request.jwt.claims', '{\"role\":\"anon\"}', true)");
        await q("set local role anon");
        expect(await err(q, callSql(name), [[ids.a1], ...extra(name)])).toMatch(/permission denied/);
      });
      await run("owner", async (q) => {
        await seed(q);
        await as(q, "other");
        expect(await err(q, callSql(name), [[ids.a1], ...extra(name)])).toMatch(/not authorized/);
        expect(await err(q, callSql(name), [[], ...extra(name)])).toMatch(/not authorized/);
        await q("reset role");
        expect((await q("select count(*)::int as n from articles")).rows[0]!.n).toBe(3);
        expect((await q("select count(*)::int as n from articles where category_id is not null")).rows[0]!.n).toBe(0);
      });
    });
  });

  describe("batch_delete_articles(ids)", () => {
    it("刪除指定的文章(含草稿),連帶刪除標籤關聯與段落;回傳刪除的篇數;重複的 id 只算一次;其他文章不受影響", async () => {
      await run("owner", async (q) => {
        await seed(q);
        await q("insert into article_chunks (article_id, chunk_index, content, embedding, embedding_model) values ($1, 0, 'c', $2::extensions.vector, 'm')", [ids.a1, `[${Array.from({ length: 1024 }, (_, k) => (k === 0 ? 1 : 0)).join(",")}]`]);
        await as(q, "owner");
        const n = (await q("select public.batch_delete_articles($1::uuid[]) as n", [[ids.a1, ids.a3, ids.a1]])).rows[0]!.n;
        expect(n).toBe(2);
        await q("reset role");
        expect((await q("select title from articles")).rows.map((r) => r.title)).toEqual(["a2"]);
        expect((await q("select count(*)::int as n from article_tags")).rows[0]!.n).toBe(1);
        expect((await q("select count(*)::int as n from article_chunks")).rows[0]!.n).toBe(0);
        expect((await q("select count(*)::int as n from tags")).rows[0]!.n).toBe(3); // 標籤本身不受影響
      });
    });
  });

  describe("batch_set_category(ids, category)", () => {
    it("設定分類(含草稿);null = 未分類;回傳篇數;會更新 updated_at(與單篇改分類一致)", async () => {
      await run("owner", async (q) => {
        await seed(q);
        await q("alter table articles disable trigger articles_touch_updated_at");
        await q("update articles set updated_at = '2020-01-01T00:00:00Z'");
        await q("alter table articles enable trigger articles_touch_updated_at");
        await as(q, "owner");
        expect((await q("select public.batch_set_category($1::uuid[], $2) as n", [[ids.a1, ids.a3], ids.cat])).rows[0]!.n).toBe(2);
        await q("reset role");
        expect((await q("select title from articles where category_id = $1 order by title", [ids.cat])).rows.map((r) => r.title)).toEqual(["a1", "草稿 a3"]);
        expect((await q("select extract(year from updated_at)::int as y from articles where title = 'a2'")).rows[0]!.y).toBe(2020); // 沒選到的不動
        expect((await q("select extract(year from updated_at)::int as y from articles where title = 'a1'")).rows[0]!.y).toBeGreaterThan(2020);
        await as(q, "owner");
        await q("select public.batch_set_category($1::uuid[], null)", [[ids.a1]]);
        await q("reset role");
        expect((await q("select category_id from articles where title = 'a1'")).rows[0]!.category_id).toBeNull();
      });
    });

    it("分類不存在 → 明確錯誤,什麼都沒改", async () => {
      await run("owner", async (q) => {
        await seed(q);
        await as(q, "owner");
        expect(await err(q, "select public.batch_set_category($1::uuid[], $2)", [[ids.a1], MISSING])).toMatch(/batch: category not found/);
        await q("reset role");
        expect((await q("select count(*)::int as n from articles where category_id is not null")).rows[0]!.n).toBe(0);
      });
    });
  });

  describe("batch_add_tags(ids, tag_ids)", () => {
    it("補上缺的關聯、已有的略過;回傳「新增的關聯數」;含草稿;不更新文章的 updated_at", async () => {
      await run("owner", async (q) => {
        await seed(q);
        await q("alter table articles disable trigger articles_touch_updated_at");
        await q("update articles set updated_at = '2020-01-01T00:00:00Z'");
        await q("alter table articles enable trigger articles_touch_updated_at");
        await as(q, "owner");
        // a1 已有 A、B;a2 有 A;a3(草稿)有 A。加入 B、C:a1 新增 C(1)、a2 新增 B、C(2)、a3 新增 B、C(2)= 5
        const n = (await q("select public.batch_add_tags($1::uuid[], $2::uuid[]) as n", [[ids.a1, ids.a2, ids.a3], [ids.tB, ids.tC, ids.tB]])).rows[0]!.n;
        expect(n).toBe(5);
        await q("reset role");
        expect(await tagsOf(q, ids.a1!)).toEqual([ids.tA, ids.tB, ids.tC].sort());
        expect(await tagsOf(q, ids.a3!)).toEqual([ids.tA, ids.tB, ids.tC].sort());
        expect((await q("select distinct extract(year from updated_at)::int as y from articles")).rows.map((r) => r.y)).toEqual([2020]);
      });
    });

    it("標籤:空陣列 / NULL / 超過 20 個 → 明確錯誤;標籤不存在 → 明確錯誤且整批回滾", async () => {
      await run("owner", async (q) => {
        await seed(q);
        await as(q, "owner");
        const tagsRequired = /batch: tag ids required \(1–20\)/;
        expect(await err(q, "select public.batch_add_tags($1::uuid[], $2::uuid[])", [[ids.a1], []])).toMatch(tagsRequired);
        expect(await err(q, "select public.batch_add_tags($1::uuid[], $2::uuid[])", [[ids.a1], null])).toMatch(tagsRequired);
        const many = Array.from({ length: 21 }, (_, k) => `00000000-0000-4000-8000-${String(k).padStart(12, "0")}`);
        expect(await err(q, "select public.batch_add_tags($1::uuid[], $2::uuid[])", [[ids.a1], many])).toMatch(tagsRequired);
        expect(await err(q, "select public.batch_add_tags($1::uuid[], $2::uuid[])", [[ids.a1, ids.a2], [ids.tC, MISSING]])).toMatch(/batch: tag not found/);
        await q("reset role");
        expect((await q("select count(*)::int as n from article_tags")).rows[0]!.n).toBe(4); // 沒有半途的新增
      });
    });
  });
  });
  // PostgREST 把 SQLSTATE 對應成 HTTP 狀態:22023 / P0001 → 400,其他 P0*(例如 P0002)→ 500(2026-11-03 官方文件)。
  // 所以「業務錯誤」一律要是 22023:這裡直接檢查 SQLSTATE,而不只是訊息。
  describe("業務錯誤的 SQLSTATE 是 22023(PostgREST → 400,不是 500)", () => {
    const sqlstate = async (q: Q, sql: string, params: unknown[] = []) => {
      await q("savepoint s");
      try {
        await q(sql, params);
        return null;
      } catch (error) {
        return (error as { code?: string }).code ?? "?";
      } finally {
        await q("rollback to savepoint s");
      }
    };
    it("merge_tags / 批次 RPC 的各種業務錯誤", async () => {
      await run("owner", async (q) => {
        await seed(q);
        await as(q, "owner");
        const cases: Array<[string, unknown[]]> = [
          ["select * from public.merge_tags($1, $1)", [ids.tA]],
          ["select * from public.merge_tags($1, $2)", [MISSING, ids.tB]],
          ["select * from public.merge_tags($1, $2)", [ids.tA, MISSING]],
          ["select public.batch_delete_articles($1::uuid[])", [[]]],
          ["select public.batch_delete_articles($1::uuid[])", [[MISSING]]],
          ["select public.batch_set_category($1::uuid[], $2)", [[ids.a1], MISSING]],
          ["select public.batch_add_tags($1::uuid[], $2::uuid[])", [[ids.a1], []]],
          ["select public.batch_add_tags($1::uuid[], $2::uuid[])", [[ids.a1], [MISSING]]],
        ];
        for (const [sql, params] of cases) expect(await sqlstate(q, sql, params), sql).toBe("22023");
      });
    });
    it("非擁有者是 42501(PostgREST → 403);分類 / 標籤的觸發器錯誤也是 22023", async () => {
      await run("owner", async (q) => {
        await seed(q);
        await as(q, "other");
        expect(await sqlstate(q, "select * from public.merge_tags($1, $2)", [ids.tA, ids.tB])).toBe("42501");
        await q("reset role");
        await as(q, "owner");
        const child = (await q("insert into categories (name, parent_id) values ('子', $1) returning id", [ids.cat])).rows[0]!.id;
        expect(await sqlstate(q, "insert into categories (name, parent_id) values ('孫', $1)", [child])).toBe("22023");
        expect(await sqlstate(q, "delete from categories where id = $1", [ids.cat])).toBe("22023");
        expect(await sqlstate(q, "insert into tags (name) values ('  ')")).toBe("22023");
      });
    });
  });
});
