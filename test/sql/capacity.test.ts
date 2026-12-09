import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OTHER_USER_ID, OWNER_ID, asRole, createTestDatabase, describeSql, seedBasic, tryQuery, type TestDb } from "./helpers.ts";

type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
type Who = "anon" | "owner" | "other";

// 容量管理(遷移 0016):capacity_summary()(資料庫與 Storage 用量)與 capacity_top_attachments(...)(大檔排行)。
// 兩個都是 SECURITY DEFINER、只有擁有者(函式內第一行 is_owner())。測試環境的 Storage 是最小 stub(見 helpers.ts):
// 這裡驗證的是我們自己的分類 / 排序 / 篩選 / 授權邏輯;真實 Supabase 上 postgres 能不能讀 storage.objects 與 pg_database_size,列為擁有者待驗證項。
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const OBJ = (article: string, n: number, ext = "png") => `${article}/${uuid(900 + n)}.${ext}`;

describeSql("容量管理函式", () => {
  let db: TestDb;
  let ids: Record<string, string>; // pub = A、draft = B
  let C: string;

  const as = async (who: Who, fn: (q: Q) => Promise<void>) => {
    const role = who === "anon" ? "anon" : "authenticated";
    const claims = who === "anon" ? null : { sub: who === "owner" ? OWNER_ID : OTHER_USER_ID };
    await asRole(db.client, role, claims, async (q) => fn(q as unknown as Q));
  };
  const top = async (args: Partial<{ group: string | null; type: string | null; min: number | null; status: string | null; limit: number | null; article: string | null }> = {}) => {
    const a = { group: "file", type: null, min: 0, status: null, limit: 50, article: null, ...args };
    let out: Array<Record<string, unknown>> = [];
    await as("owner", async (q) => {
      const r = await q("select public.capacity_top_attachments($1,$2,$3,$4,$5,$6) as r", [a.group, a.type, a.min, a.status, a.limit, a.article]);
      out = r.rows[0]!.r as Array<Record<string, unknown>>;
    });
    return out;
  };
  const addFile = (article: string, n: number, over: Record<string, unknown> = {}) => {
    const row = { id: uuid(n), article_id: article, type: "photo", file_name: `f${n}.png`, storage_path: OBJ(article, n), file_size: 100, status: "ready", ...over };
    return db.client.query(
      `insert into public.attachments (${Object.keys(row).join(",")}) values (${Object.keys(row).map((_, i) => `$${i + 1}`).join(",")})`,
      Object.values(row),
    );
  };
  const addObject = (name: string, size: number | null, bucket = "attachments") =>
    db.client.query("insert into storage.objects (bucket_id, name, metadata) values ($1,$2,$3)", [bucket, name, size === null ? null : JSON.stringify({ size })]);

  beforeAll(async () => {
    db = await createTestDatabase();
    ids = await seedBasic(db.client);
    C = (await db.client.query("insert into public.articles (title, content_md, status) values ('C 文章','x','published') returning id")).rows[0]!.id as string;
    const A = ids.pub!;
    const B = ids.draft!;
    // 檔案列(ready)。f2 的 id 最小、f1 次之、f3 最大;f1 先插入 → 「同大小以 id 決勝負」不能靠插入順序碰巧通過
    await addFile(A, 2, { type: "photo", file_name: "Big.PNG", file_size: 5000 }); // f1 角色:id 較大(下面用 uuid(2))
    await addFile(B, 1, { type: "pdf", file_name: "doc.pdf", file_size: 5000 }); //  id 最小
    await addFile(C, 3, { type: "zip", file_name: "big.png", file_size: 5000 }); //   與 uuid(2) 同檔名(不分大小寫)同大小 → 可能重複
    await addFile(A, 4, { type: "code", file_name: "same.txt", file_size: 1200 });
    await addFile(C, 5, { type: "code", file_name: "same.txt", file_size: 1300 }); // 同檔名但大小不同 → 不是重複
    await addFile(C, 6, { type: "md_file", file_name: "small.md", file_size: 10 });
    await addFile(B, 7, { type: "pdf", file_name: "pending.pdf", file_size: 7000, status: "pending" }); // pending:不列入清單
    await db.client.query(
      "insert into public.attachments (article_id, type, file_name, url, status) values ($1,'url','官網','https://example.com/x','ready')",
      [A],
    ); // 外部連結沒有大小:不列入
    // Storage 物件(bucket attachments):ready 的 4 個有物件(物件大小與 file_size 刻意不同其中一個),f3 / f6 沒有物件
    await addObject(OBJ(A, 2), 5000);
    await addObject(OBJ(B, 1), 5000);
    await addObject(OBJ(A, 4), 1200);
    await addObject(OBJ(C, 5), 1300);
    await addObject(OBJ(B, 7), 400); // pending 的物件
    await addObject(`${A}/${uuid(951)}.png`, 300); // 孤立:沒有目錄列
    await addObject(`${A}/${uuid(952)}.png`, 700);
    await addObject(`${A}/${uuid(953)}.png`, null); // 孤立,metadata 沒有 size → 0 位元組但仍計筆數
    await db.client.query("insert into storage.buckets (id, name) values ('other','other')");
    await addObject("anything.bin", 99999, "other"); // 別的 bucket:完全不計
  });
  afterAll(async () => db?.drop());

  describe("授權", () => {
    for (const fn of ["public.capacity_summary()", "public.capacity_top_attachments('file', null, 0, null, 50, null)"]) {
      it(`${fn}:匿名沒有 EXECUTE、一般登入者被函式內的檢查擋下(42501)、擁有者可執行`, async () => {
        await as("anon", async (q) => expect(await tryQuery(q as never, `select ${fn}`)).toMatch(/permission denied/i));
        await as("other", async (q) => expect(await tryQuery(q as never, `select ${fn}`)).toMatch(/not authorized/i));
        await as("owner", async (q) => expect(await tryQuery(q as never, `select ${fn}`)).toBeNull());
      });
    }
    it("沒有 JWT 的 authenticated(沒有 sub)也被擋下", async () => {
      await asRole(db.client, "authenticated", {}, async (q) => {
        expect(await tryQuery(q as never, "select public.capacity_summary()")).toMatch(/not authorized/i);
      });
    });
  });

  describe("capacity_summary", () => {
    const summary = async () => {
      let r: Record<string, any> = {};
      await as("owner", async (q) => {
        r = (await q("select public.capacity_summary() as s")).rows[0]!.s as Record<string, any>;
      });
      return r;
    };

    it("Storage 三塊:ready / pending / 孤立;物件大小為準、別的 bucket 與連結列不計、沒有 size 的物件算 0 位元組但計筆數", async () => {
      const s = await summary();
      expect(s.storage).toEqual({
        ready_bytes: 5000 + 5000 + 1200 + 1300, ready_count: 4,
        pending_bytes: 400, pending_count: 1,
        orphan_bytes: 300 + 700, orphan_count: 3,
      });
    });

    it("資料庫:db_bytes 是 pg_database_size,public_bytes ≤ db_bytes,other_bytes = 差額", async () => {
      const s = await summary();
      const real = Number((await db.client.query("select pg_database_size(current_database()) as b")).rows[0]!.b);
      expect(s.db_bytes).toBeGreaterThan(0);
      expect(Math.abs(s.db_bytes - real)).toBeLessThan(2_000_000); // 兩次呼叫之間資料庫大小可能微幅變動
      expect(s.public_bytes).toBeGreaterThan(0);
      expect(s.public_bytes).toBeLessThanOrEqual(s.db_bytes);
      expect(s.other_bytes).toBe(s.db_bytes - s.public_bytes);
    });

    it("public 資料表排行:依總大小由大到小、每列 total = table + index、涵蓋主要資料表", async () => {
      const s = await summary();
      const rel = s.relations as Array<{ name: string; total_bytes: number; table_bytes: number; index_bytes: number }>;
      expect(rel.length).toBeGreaterThan(0);
      expect(rel.length).toBeLessThanOrEqual(10);
      expect(rel.map((r) => r.total_bytes)).toEqual([...rel.map((r) => r.total_bytes)].sort((a, b) => b - a));
      for (const r of rel) {
        expect(r.name).toMatch(/^[a-z_]+$/);
        expect(r.index_bytes).toBeGreaterThanOrEqual(0);
        expect(r.table_bytes + r.index_bytes).toBe(r.total_bytes);
      }
      expect(rel.map((r) => r.name)).toEqual(expect.arrayContaining(["articles", "article_chunks", "attachments"]));
    });

    it("排行最多 10 筆(public 有 14 張表時只回前 10 大)", async () => {
      const big = await createTestDatabase();
      try {
        for (let i = 0; i < 5; i++) await big.client.query(`create table public.extra_${i} (id int primary key, v text)`);
        await big.client.query("insert into public.extra_0 select g, repeat('x', 5000) from generate_series(1, 200) g");
        await big.client.query("insert into auth.users (id) values ($1)", [OWNER_ID]);
        await big.client.query("insert into public.app_owner (user_id) values ($1)", [OWNER_ID]);
        await asRole(big.client, "authenticated", { sub: OWNER_ID }, async (q) => {
          const s = (await q("select public.capacity_summary() as s")).rows[0]!.s as { relations: Array<{ name: string }> };
          expect(s.relations).toHaveLength(10);
          expect(s.relations[0]!.name).toBe("extra_0"); // 灌了資料的最大
        });
      } finally {
        await big.drop();
      }
    });

    it("空資料庫:Storage 全為 0、排行仍是陣列", async () => {
      const empty = await createTestDatabase();
      try {
        await empty.client.query("insert into auth.users (id) values ($1)", [OWNER_ID]);
        await empty.client.query("insert into public.app_owner (user_id) values ($1)", [OWNER_ID]);
        await asRole(empty.client, "authenticated", { sub: OWNER_ID }, async (q) => {
          const s = (await q("select public.capacity_summary() as s")).rows[0]!.s as Record<string, any>;
          expect(s.storage).toEqual({ ready_bytes: 0, ready_count: 0, pending_bytes: 0, pending_count: 0, orphan_bytes: 0, orphan_count: 0 });
          expect(Array.isArray(s.relations)).toBe(true);
        });
      } finally {
        await empty.drop();
      }
    });

    it("函式擁有者不是超級使用者(Supabase 的 postgres 也不是)時仍可執行:沒有藏著只有超級使用者才能做的呼叫", async () => {
      await db.client.query("begin");
      try {
        await db.client.query(`
          create role kb_fake_postgres nosuperuser createdb createrole login;
          grant usage on schema public, private, storage, extensions to kb_fake_postgres;
          grant create on schema public to kb_fake_postgres;
          grant select on all tables in schema public to kb_fake_postgres;
          -- 0009 在真實 Supabase 上能對 storage.objects 建立政策,而 CREATE POLICY 需要是資料表擁有者 → postgres 是擁有者,不受 RLS 限制(沒有 FORCE)
          alter table storage.objects owner to kb_fake_postgres;
          -- 專案的資料表由 postgres 在遷移中建立 → postgres 是擁有者(其他 SECURITY DEFINER 函式也都依賴這一點)
          alter table public.attachments owner to kb_fake_postgres;
          alter table public.articles owner to kb_fake_postgres;
          grant execute on function private.is_owner() to kb_fake_postgres; -- 真實的 postgres 本來就是它的擁有者
          alter function public.capacity_summary() owner to kb_fake_postgres;
          alter function public.capacity_top_attachments(text, text, bigint, text, integer, uuid) owner to kb_fake_postgres;`);
        await db.client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ role: "authenticated", sub: OWNER_ID })]);
        await db.client.query("set local role authenticated");
        const s = (await db.client.query("select public.capacity_summary() as s")).rows[0]!.s as Record<string, any>;
        expect(s.storage.ready_count).toBe(4);
        expect(s.db_bytes).toBeGreaterThan(0);
        const t = (await db.client.query("select public.capacity_top_attachments('file', null, 0, null, 50, null) as r")).rows[0]!.r as unknown[];
        expect(t.length).toBeGreaterThan(0);
      } finally {
        await db.client.query("rollback");
      }
    });
  });

  describe("capacity_top_attachments(依單檔)", () => {
    it("只含 ready 的檔案列(不含 pending 與連結);大小由大到小,同大小以 id 由小到大(與插入順序無關)", async () => {
      const rows = await top();
      expect(rows.map((r) => r.attachment_id)).toEqual([uuid(1), uuid(2), uuid(3), uuid(5), uuid(4), uuid(6)]);
    });

    it("每列的欄位:附件、所屬文章(id / 標題 / 狀態)、類型、檔名、大小、建立時間、可能重複", async () => {
      const rows = await top({ article: ids.draft! });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        attachment_id: uuid(1), article_id: ids.draft, article_title: "Draft", article_status: "draft",
        type: "pdf", file_name: "doc.pdf", file_size: 5000, possible_duplicate: false,
      });
      expect(typeof rows[0]!.created_at).toBe("string");
    });

    it("可能重複 = 同檔名(不分大小寫)且同大小,跨文章也算;同檔名不同大小不算", async () => {
      const rows = await top();
      const dup = Object.fromEntries(rows.map((r) => [r.attachment_id as string, r.possible_duplicate]));
      expect(dup).toEqual({ [uuid(1)]: false, [uuid(2)]: true, [uuid(3)]: true, [uuid(4)]: false, [uuid(5)]: false, [uuid(6)]: false });
    });

    it("篩選:類型、最小大小(含)、文章狀態、單一文章;篩選不影響「可能重複」的判斷範圍", async () => {
      expect((await top({ type: "code" })).map((r) => r.attachment_id)).toEqual([uuid(5), uuid(4)]);
      expect((await top({ min: 5000 })).map((r) => r.attachment_id)).toEqual([uuid(1), uuid(2), uuid(3)]);
      expect((await top({ min: 5001 }))).toEqual([]);
      expect((await top({ status: "draft" })).map((r) => r.attachment_id)).toEqual([uuid(1)]);
      expect((await top({ status: "published" })).map((r) => r.attachment_id)).toEqual([uuid(2), uuid(3), uuid(5), uuid(4), uuid(6)]);
      expect((await top({ article: C })).map((r) => r.attachment_id)).toEqual([uuid(3), uuid(5), uuid(6)]);
      const onlyBig = await top({ article: C, type: "zip" }); // 只剩 uuid(3),但它的重複對象在別的文章:仍標示重複
      expect(onlyBig.map((r) => [r.attachment_id, r.possible_duplicate])).toEqual([[uuid(3), true]]);
    });

    it("參數驗證:群組、類型、文章狀態不合法 → 22023;最小大小為 null 或負數視為 0", async () => {
      await as("owner", async (q) => {
        for (const [g, t, s] of [["x", null, null], ["file", "exe", null], ["file", null, "archived"]] as const) {
          const e = await tryQuery(q as never, "select public.capacity_top_attachments($1,$2,0,$3,50,null)", [g, t, s]);
          expect(e, `${g}/${t}/${s}`).toMatch(/invalid/i);
        }
      });
      expect((await top({ min: null })).length).toBe(6);
      expect((await top({ min: -5 })).length).toBe(6);
    });

    it("p_limit 夾在 1–50(null → 50、0 → 1、負數 → 1)", async () => {
      expect(await top({ limit: 2 })).toHaveLength(2);
      expect(await top({ limit: 0 })).toHaveLength(1);
      expect(await top({ limit: -3 })).toHaveLength(1);
      expect(await top({ limit: null })).toHaveLength(6);
    });
  });

  describe("capacity_top_attachments(依文章)", () => {
    it("每篇文章的檔案數與總大小,由大到小;只算 ready 的檔案列", async () => {
      const rows = await top({ group: "article" });
      expect(rows.map((r) => [r.article_id, r.file_count, r.total_bytes])).toEqual([
        [C, 3, 5000 + 1300 + 10],
        [ids.pub, 2, 5000 + 1200],
        [ids.draft, 1, 5000],
      ]);
      expect(rows[0]).toMatchObject({ article_title: "C 文章", article_status: "published" });
    });

    it("篩選先套用到檔案、再彙總(類型 code → 只剩 A 與 C 的 code 檔)", async () => {
      const rows = await top({ group: "article", type: "code" });
      expect(rows.map((r) => [r.article_id, r.file_count, r.total_bytes])).toEqual([[C, 1, 1300], [ids.pub, 1, 1200]]);
    });

    it("總大小相同時以文章 id 由小到大決勝負", async () => {
      const tie = await createTestDatabase();
      try {
        await tie.client.query("insert into auth.users (id) values ($1)", [OWNER_ID]);
        await tie.client.query("insert into public.app_owner (user_id) values ($1)", [OWNER_ID]);
        // 先插入 id 較大的文章,再插入 id 較小的 → 預期仍是小的在前
        for (const [n, a] of [[2, uuid(20)], [1, uuid(10)]] as const) {
          await tie.client.query("insert into public.articles (id, title, content_md) values ($1,$2,'x')", [a, `T${n}`]);
          await tie.client.query(
            "insert into public.attachments (article_id, type, file_name, storage_path, file_size) values ($1,'photo','a.png',$2,777)",
            [a, `${a}/${uuid(500 + n)}.png`],
          );
        }
        await asRole(tie.client, "authenticated", { sub: OWNER_ID }, async (q) => {
          const rows = (await q("select public.capacity_top_attachments('article', null, 0, null, 50, null) as r")).rows[0]!.r as Array<{ article_id: string }>;
          expect(rows.map((r) => r.article_id)).toEqual([uuid(10), uuid(20)]);
        });
      } finally {
        await tie.drop();
      }
    });

    it("上限 50:60 個檔案(兩篇各 30)→ 單檔視圖只回 50 筆", async () => {
      const many = await createTestDatabase();
      try {
        await many.client.query("insert into auth.users (id) values ($1)", [OWNER_ID]);
        await many.client.query("insert into public.app_owner (user_id) values ($1)", [OWNER_ID]);
        for (const a of [uuid(10), uuid(20)]) {
          await many.client.query("insert into public.articles (id, title, content_md) values ($1,'t','x')", [a]);
          await many.client.query(
            `insert into public.attachments (article_id, type, file_name, storage_path, file_size)
             select $1::uuid, 'photo', 'f' || g || '.png', $1::text || '/' || gen_random_uuid() || '.png', g from generate_series(1, 30) g`,
            [a],
          );
        }
        await asRole(many.client, "authenticated", { sub: OWNER_ID }, async (q) => {
          const rows = (await q("select public.capacity_top_attachments('file', null, 0, null, 1000, null) as r")).rows[0]!.r as unknown[];
          expect(rows).toHaveLength(50);
        });
      } finally {
        await many.drop();
      }
    });
  });
});
