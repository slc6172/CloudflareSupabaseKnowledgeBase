import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OTHER_USER_ID, OWNER_ID, asRole, createTestDatabase, describeSql, seedBasic, tryQuery, type TestDb } from "./helpers.ts";

type Row = Record<string, unknown>;
type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Row[]; rowCount: number | null }>;

// 附件資料夾:attachment_folders 資料表、attachments.folder_id、RLS、刪除處置。
describeSql("附件資料夾", () => {
  let db: TestDb;
  let ids: Record<string, string>;

  beforeAll(async () => {
    db = await createTestDatabase();
    ids = await seedBasic(db.client);
  });
  afterAll(async () => db?.drop());

  const asOwner = async (fn: (q: Q) => Promise<void>) => asRole(db.client, "authenticated", { sub: OWNER_ID }, async (q) => fn(q as unknown as Q));

  /** 以管理員身分先種下「已發布 / 草稿文章各一個資料夾」,再切成指定角色執行;結束一律回滾 */
  const seededAs = async (who: "anon" | "owner" | "other", fn: (q: Q, folders: { pub: string; draft: string }) => Promise<void>) => {
    await db.client.query("begin");
    try {
      const pub = (await db.client.query("insert into public.attachment_folders (article_id, name) values ($1, '公開') returning id", [ids.pub])).rows[0].id as string;
      const draft = (await db.client.query("insert into public.attachment_folders (article_id, name) values ($1, '草稿') returning id", [ids.draft])).rows[0].id as string;
      const role = who === "anon" ? "anon" : "authenticated";
      const claims = who === "anon" ? { role } : { role, sub: who === "owner" ? OWNER_ID : OTHER_USER_ID };
      await db.client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
      await db.client.query(`set local role ${role}`);
      await fn((sql, params) => db.client.query(sql, params) as never, { pub, draft });
    } finally {
      await db.client.query("rollback");
    }
  };

  describe("權限與可見性", () => {
    it("匿名不能新增 / 改名 / 刪除(沒有寫入權限)", async () => {
      await seededAs("anon", async (q, f) => {
        expect(await tryQuery(q, "insert into public.attachment_folders (article_id, name) values ($1, 'x')", [ids.pub])).toMatch(/permission denied/i);
        expect(await tryQuery(q, "update public.attachment_folders set name = 'x' where id = $1", [f.pub])).toMatch(/permission denied/i);
        expect(await tryQuery(q, "delete from public.attachment_folders where id = $1", [f.pub])).toMatch(/permission denied/i);
      });
    });

    it("一般登入者(非擁有者)不能新增;改名 / 刪除不影響任何列", async () => {
      await seededAs("other", async (q, f) => {
        expect(await tryQuery(q, "insert into public.attachment_folders (article_id, name) values ($1, 'x')", [ids.pub])).toMatch(/row-level security/i);
        expect((await q("update public.attachment_folders set name = 'x' where id = $1", [f.pub])).rowCount).toBe(0);
        expect((await q("delete from public.attachment_folders where id = $1", [f.pub])).rowCount).toBe(0);
      });
    });

    it.each(["anon", "other"] as const)("%s 只讀得到已發布文章的資料夾,草稿的完全看不到", async (who) => {
      await seededAs(who, async (q, f) => {
        const rows = (await q("select id from public.attachment_folders order by name")).rows.map((r) => r.id);
        expect(rows).toEqual([f.pub]);
      });
    });

    it("擁有者看得到全部(含草稿文章的資料夾)", async () => {
      await seededAs("owner", async (q, f) => {
        const rows = (await q("select id from public.attachment_folders")).rows.map((r) => r.id as string).sort();
        expect(rows).toEqual([f.pub, f.draft].sort());
      });
    });
  });

  describe("指派與刪除(attachments.folder_id)", () => {
    const addPhoto = async (q: Q, article: string, folderId: string | null = null) =>
      (await q("insert into public.attachments (article_id, type, file_name, storage_path, file_size, status, folder_id) values ($1,'photo','a.png',$2,10,'ready',$3) returning id", [article, `${article}/${randomUUID()}.png`, folderId])).rows[0]!.id as string;

    it("新附件預設沒有資料夾(folder_id 為 null)", async () => {
      await seededAs("owner", async (q) => {
        const id = await addPhoto(q, ids.pub!);
        expect((await q("select folder_id from public.attachments where id = $1", [id])).rows[0]).toEqual({ folder_id: null });
      });
    });

    it("擁有者可以把附件指派到同一篇文章的資料夾,也可以移出(設回 null)", async () => {
      await seededAs("owner", async (q, f) => {
        const id = await addPhoto(q, ids.pub!);
        await q("update public.attachments set folder_id = $2 where id = $1", [id, f.pub]);
        expect((await q("select folder_id from public.attachments where id = $1", [id])).rows[0]).toEqual({ folder_id: f.pub });
        await q("update public.attachments set folder_id = null where id = $1", [id]);
        expect((await q("select folder_id from public.attachments where id = $1", [id])).rows[0]).toEqual({ folder_id: null });
      });
    });

    it("不能指派到別篇文章的資料夾(新增與更新都擋,22023)", async () => {
      await seededAs("owner", async (q, f) => {
        expect(await tryQuery(q, "insert into public.attachments (article_id, type, file_name, storage_path, file_size, status, folder_id) values ($1,'photo','a.png',$2,10,'ready',$3)", [ids.pub, `${ids.pub}/${randomUUID()}.png`, f.draft])).toMatch(/same article/);
        const id = await addPhoto(q, ids.pub!);
        expect(await tryQuery(q, "update public.attachments set folder_id = $2 where id = $1", [id, f.draft])).toMatch(/same article/);
      });
    });

    it("指派到不存在的資料夾 → 外鍵錯誤", async () => {
      await seededAs("owner", async (q) => {
        const id = await addPhoto(q, ids.pub!);
        expect(await tryQuery(q, "update public.attachments set folder_id = $2 where id = $1", [id, randomUUID()])).toMatch(/foreign key|violates/i);
      });
    });

    it("刪除資料夾:附件仍在,folder_id 變 null(不連帶刪除附件)", async () => {
      await seededAs("owner", async (q, f) => {
        const id = await addPhoto(q, ids.pub!, f.pub);
        await q("delete from public.attachment_folders where id = $1", [f.pub]);
        expect((await q("select folder_id from public.attachments where id = $1", [id])).rows).toEqual([{ folder_id: null }]);
      });
    });

    it("刪除文章:資料夾一併刪除", async () => {
      await seededAs("owner", async (q, f) => {
        await q("delete from public.articles where id = $1", [ids.pub]);
        expect((await q("select id from public.attachment_folders where id = $1", [f.pub])).rows).toEqual([]);
      });
    });
  });

  describe("資料表", () => {
    it("擁有者可以在文章底下建立資料夾;有 id 與 created_at", async () => {
      await asOwner(async (q) => {
        const created = await q("insert into public.attachment_folders (article_id, name) values ($1, $2) returning id, article_id, name, created_at is not null as has_time", [ids.pub, "講義"]);
        expect(created.rows).toHaveLength(1);
        expect(created.rows[0]).toMatchObject({ article_id: ids.pub, name: "講義", has_time: true });
        expect(created.rows[0]!.id).toBeTruthy();
      });
    });

    it.each([
      ["空字串", ""],
      ["全是空白", "   "],
      ["超過 100 字", "a".repeat(101)],
      ["含換行", "a\nb"],
      ["含 Tab", "a\tb"],
      ["含 DEL 控制字元", "a\u007fb"],
      ["含行分隔符 U+2028", "a\u2028b"],
    ])("名稱不合法:%s → 拒絕", async (_label, name) => {
      await asOwner(async (q) => {
        expect(await tryQuery(q, "insert into public.attachment_folders (article_id, name) values ($1, $2)", [ids.pub, name])).toMatch(/violates check constraint|attachment_folders_name_check/i);
      });
    });

    it("100 字剛好可以(邊界)", async () => {
      await asOwner(async (q) => {
        expect(await tryQuery(q, "insert into public.attachment_folders (article_id, name) values ($1, $2)", [ids.pub, "資".repeat(100)])).toBeNull();
      });
    });

    it("同一篇文章內名稱不可重複(不分大小寫、忽略前後空白)", async () => {
      await asOwner(async (q) => {
        await q("insert into public.attachment_folders (article_id, name) values ($1, 'Notes')", [ids.pub]);
        for (const dup of ["Notes", "notes", "NOTES", "  notes  "]) {
          expect(await tryQuery(q, "insert into public.attachment_folders (article_id, name) values ($1, $2)", [ids.pub, dup]), `重複:${dup}`).toMatch(/duplicate key|unique/i);
        }
      });
    });

    it("不同文章可以有同名資料夾", async () => {
      await asOwner(async (q) => {
        await q("insert into public.attachment_folders (article_id, name) values ($1, 'Notes')", [ids.pub]);
        expect(await tryQuery(q, "insert into public.attachment_folders (article_id, name) values ($1, 'Notes')", [ids.draft])).toBeNull();
      });
    });

    it("每篇文章最多 20 個資料夾;第 21 個被擋(22023),別篇不受影響", async () => {
      await asOwner(async (q) => {
        for (let i = 0; i < 20; i++) await q("insert into public.attachment_folders (article_id, name) values ($1, $2)", [ids.pub, `f${i}`]);
        expect(await tryQuery(q, "insert into public.attachment_folders (article_id, name) values ($1, 'f20')", [ids.pub])).toMatch(/max 20/);
        expect(await tryQuery(q, "insert into public.attachment_folders (article_id, name) values ($1, 'f0')", [ids.draft])).toBeNull();
      });
    });
  });
});
