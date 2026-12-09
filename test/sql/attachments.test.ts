import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OTHER_USER_ID, OWNER_ID, asRole, createTestDatabase, describeSql, seedBasic, tryQuery, type TestDb } from "./helpers.ts";

type Row = Record<string, unknown>;
type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Row[]; rowCount: number | null }>;

// 附件:attachments 資料表、私有 bucket、storage.objects 的政策、pending 清理函式。
// 注意:測試環境的 Storage 是最小 stub(見 helpers.ts),這裡驗證的是「我們自己的」約束 / 政策 / 函式邏輯,不是 Storage 服務本身。
describeSql("附件資料表、bucket 與政策", () => {
  let db: TestDb;
  let ids: Record<string, string>;

  beforeAll(async () => {
    db = await createTestDatabase();
    ids = await seedBasic(db.client);
  });
  afterAll(async () => db?.drop());

  /** 以管理員身分在交易內執行,結束一律回滾(測試之間互不污染) */
  const admin = async (fn: (q: Q) => Promise<void>) => {
    await db.client.query("begin");
    try {
      await fn((sql, params) => db.client.query(sql, params) as never);
    } finally {
      await db.client.query("rollback");
    }
  };
  const as = async (who: "anon" | "owner" | "other", fn: (q: Q) => Promise<void>) => {
    const role = who === "anon" ? "anon" : "authenticated";
    const claims = who === "anon" ? null : { sub: who === "owner" ? OWNER_ID : OTHER_USER_ID };
    await asRole(db.client, role, claims, async (q) => fn(q as unknown as Q));
  };
  const err = (q: Q, sql: string, params: unknown[] = []) => tryQuery(q as never, sql, params);
  const path = (article: string, ext = "png") => `${article}/${randomUUID()}.${ext}`;
  const addFile = (q: Q, article: string, over: Record<string, unknown> = {}) => {
    const row = { article_id: article, type: "photo", file_name: "a.png", storage_path: path(article), file_size: 100, status: "ready", ...over };
    return q(`insert into public.attachments (${Object.keys(row).join(",")}) values (${Object.keys(row).map((_, i) => `$${i + 1}`).join(",")}) returning id`, Object.values(row));
  };
  const addUrl = (q: Q, article: string, over: Record<string, unknown> = {}) => {
    const row = { article_id: article, type: "url", file_name: "官網", url: "https://example.com/x", status: "ready", ...over };
    return q(`insert into public.attachments (${Object.keys(row).join(",")}) values (${Object.keys(row).map((_, i) => `$${i + 1}`).join(",")}) returning id`, Object.values(row));
  };

  describe("資料表約束", () => {
    it("合法的檔案列與連結列都可以新增;預設 status 是 ready、有 created_at", async () => {
      await admin(async (q) => {
        const file = (await addFile(q, ids.pub!)).rows[0]!;
        const url = (await addUrl(q, ids.pub!)).rows[0]!;
        expect(file.id).toBeTruthy();
        const rows = (await q("select type, status, created_at is not null as has_time from public.attachments order by type")).rows;
        expect(rows).toEqual([{ type: "photo", status: "ready", has_time: true }, { type: "url", status: "ready", has_time: true }]);
        expect(url.id).not.toBe(file.id);
      });
    });

    it.each([
      ["未知的 type", { type: "exe" }],
      ["status 不是 pending / ready", { status: "rejected" }],
      ["檔案列沒有 storage_path", { storage_path: null }],
      ["檔案列帶了 url", { url: "https://example.com/" }],
      ["檔案列沒有 file_size", { file_size: null }],
      ["file_size 是負數", { file_size: -1 }],
      ["file_size 超過 20 MiB", { file_size: 20 * 1024 * 1024 + 1 }],
      ["file_name 是空字串", { file_name: "" }],
      ["file_name 全是空白", { file_name: "   " }],
      ["file_name 超過 255 字", { file_name: "a".repeat(256) }],
      ["file_name 含換行", { file_name: "a\nb.png" }],
      ["file_name 含 NUL 以外的控制字元(Tab)", { file_name: "a\tb.png" }],
      ["storage_path 不是「文章 id / 物件 id」(路徑穿越)", { storage_path: "../x" }],
      ["storage_path 的文章 id 不是這篇文章", { storage_path: `${randomUUID()}/${randomUUID()}.png` }],
      ["storage_path 副檔名含大寫", { storage_path: "__ART__/" + randomUUID() + ".PNG" }],
      ["storage_path 副檔名含點", { storage_path: "__ART__/" + randomUUID() + ".p.ng" }],
      ["storage_path 多一層目錄", { storage_path: "__ART__/x/" + randomUUID() + ".png" }],
    ])("檔案列不合法:%s → 拒絕", async (_label, over) => {
      await admin(async (q) => {
        const fixed = Object.fromEntries(Object.entries(over).map(([k, v]) => [k, typeof v === "string" ? v.replace("__ART__", ids.pub!) : v]));
        let message: string | null = null;
        try {
          await q("savepoint s");
          await addFile(q, ids.pub!, fixed);
        } catch (error) {
          message = error instanceof Error ? error.message : String(error);
          await q("rollback to savepoint s");
        }
        expect(message, "應該被約束擋下").toMatch(/violates|check|constraint|not-null|null value/i);
      });
    });

    it.each([
      ["沒有 url", { url: null }],
      ["帶了 storage_path", { storage_path: "__ART__/" + randomUUID() }],
      ["帶了 file_size", { file_size: 5 }],
      ["status 是 pending(連結沒有確認步驟)", { status: "pending" }],
      ["javascript: 網址", { url: "javascript:alert(1)" }],
      ["data: 網址", { url: "data:text/html,x" }],
      ["ftp: 網址", { url: "ftp://example.com/" }],
      ["協定相對網址", { url: "//evil.com/x" }],
      ["網址內嵌帳密", { url: "https://user:pw@example.com/" }],
      ["網址只有使用者名稱(user@host)", { url: "https://user@example.com/" }],
      ["網址含空白", { url: "https://example.com/a b" }],
      ["網址超過 2048 字", { url: "https://example.com/" + "a".repeat(2040) }],
      ["file_name(連結名稱)是空字串", { file_name: "" }],
    ])("連結列不合法:%s → 拒絕", async (_label, over) => {
      await admin(async (q) => {
        const fixed = Object.fromEntries(Object.entries(over).map(([k, v]) => [k, typeof v === "string" ? v.replace("__ART__", ids.pub!) : v]));
        let message: string | null = null;
        try {
          await q("savepoint s");
          await addUrl(q, ids.pub!, fixed);
        } catch (error) {
          message = error instanceof Error ? error.message : String(error);
          await q("rollback to savepoint s");
        }
        expect(message, "應該被約束擋下").toMatch(/violates|check|constraint|not-null|null value/i);
      });
    });

    it("storage_path 唯一:同一個物件不能對應兩列", async () => {
      await admin(async (q) => {
        const p = path(ids.pub!);
        await addFile(q, ids.pub!, { storage_path: p });
        expect(await err(q, "insert into public.attachments (article_id,type,file_name,storage_path,file_size,status) values ($1,'photo','b.png',$2,1,'ready')", [ids.pub, p])).toMatch(/duplicate key|unique/i);
      });
    });

    it("刪除文章 → 它的附件列連帶刪除", async () => {
      await admin(async (q) => {
        const art = (await q("insert into public.articles (title, content_md, status) values ('t','b','draft') returning id")).rows[0]!.id as string;
        await addFile(q, art);
        await addUrl(q, art);
        await q("delete from public.articles where id = $1", [art]);
        expect((await q("select count(*)::int as n from public.attachments where article_id = $1", [art])).rows[0]!.n).toBe(0);
      });
    });

    it("每篇文章最多 50 個附件(含 pending);第 51 個 → 拒絕,其他文章不受影響", async () => {
      await admin(async (q) => {
        for (let i = 0; i < 49; i++) await addFile(q, ids.pub!);
        await addUrl(q, ids.pub!); // 第 50 個(連結也算)
        expect(await err(q, "insert into public.attachments (article_id,type,file_name,url) values ($1,'url','x','https://example.com/')", [ids.pub])).toMatch(/max 50/);
        await addFile(q, ids.draft!); // 別篇文章不受影響
        expect((await q("select count(*)::int as n from public.attachments where article_id = $1", [ids.pub])).rows[0]!.n).toBe(50);
      });
    });
  });

  describe("更新規則:只有 pending → ready、大小與顯示名稱可以改", () => {
    it("pending → ready、更新 file_size、改 file_name:可以", async () => {
      await admin(async (q) => {
        const id = (await addFile(q, ids.pub!, { status: "pending", file_size: 10 })).rows[0]!.id as string;
        await q("update public.attachments set status = 'ready', file_size = 99, file_name = '新名.png' where id = $1", [id]);
        expect((await q("select status, file_size::int as size, file_name from public.attachments where id = $1", [id])).rows[0]).toEqual({ status: "ready", size: 99, file_name: "新名.png" });
      });
    });

    it.each([
      ["改 article_id", "article_id = (select id from public.articles where status = 'draft' limit 1)"],
      ["改 type", "type = 'zip'"],
      ["改 storage_path", "storage_path = article_id::text || '/' || gen_random_uuid()::text || '.png'"],
      ["ready → pending(退回)", "status = 'pending'"],
    ])("不可變:%s → 拒絕", async (_label, setClause) => {
      await admin(async (q) => {
        const id = (await addFile(q, ids.pub!)).rows[0]!.id as string;
        expect(await err(q, `update public.attachments set ${setClause} where id = $1`, [id])).toMatch(/immutable|cannot|not allowed|attachments:/i);
      });
    });

    it("連結列的 url 不可改", async () => {
      await admin(async (q) => {
        const id = (await addUrl(q, ids.pub!)).rows[0]!.id as string;
        expect(await err(q, "update public.attachments set url = 'https://evil.example/' where id = $1", [id])).toMatch(/immutable|cannot|not allowed|attachments:/i);
      });
    });
  });

  describe("RLS:匿名只看得到「ready 且文章已發布」;擁有者全部", () => {
    async function seedRows(q: Q) {
      await q("reset role");
      const draftArticle = ids.draft!;
      const ready = (await addFile(q, ids.pub!)).rows[0]!.id as string;
      const pending = (await addFile(q, ids.pub!, { status: "pending" })).rows[0]!.id as string;
      const url = (await addUrl(q, ids.pub!)).rows[0]!.id as string;
      const onDraft = (await addFile(q, draftArticle)).rows[0]!.id as string;
      return { ready, pending, url, onDraft };
    }

    it("匿名:只有已發布文章的 ready 附件(檔案與連結);pending 與草稿文章的附件看不到", async () => {
      await as("anon", async (q) => {
        const rows = await seedRows(q);
        await q("set local role anon");
        const seen = (await q("select id from public.attachments")).rows.map((r) => r.id);
        expect(new Set(seen)).toEqual(new Set([rows.ready, rows.url]));
      });
    });

    it("一般登入者(非擁有者)與匿名相同", async () => {
      await as("other", async (q) => {
        const rows = await seedRows(q);
        await q("set local role authenticated");
        const seen = (await q("select id from public.attachments")).rows.map((r) => r.id);
        expect(new Set(seen)).toEqual(new Set([rows.ready, rows.url]));
      });
    });

    it("擁有者:全部看得到(含 pending 與草稿文章的)", async () => {
      await as("owner", async (q) => {
        const rows = await seedRows(q);
        await q("set local role authenticated");
        const seen = (await q("select id from public.attachments")).rows.map((r) => r.id);
        expect(new Set(seen)).toEqual(new Set(Object.values(rows)));
      });
    });

    it("文章從發布改回草稿 → 匿名立刻看不到它的附件", async () => {
      await as("anon", async (q) => {
        const rows = await seedRows(q);
        await q("update public.articles set status = 'draft' where id = $1", [ids.pub]);
        await q("set local role anon");
        expect((await q("select id from public.attachments")).rows).toEqual([]);
        expect(rows.ready).toBeTruthy();
      });
    });

    it("匿名完全不能寫:insert 被拒(沒有授權)、update / delete 沒有影響任何列", async () => {
      await as("anon", async (q) => {
        const rows = await seedRows(q);
        await q("set local role anon");
        expect(await err(q, "insert into public.attachments (article_id,type,file_name,url) values ($1,'url','x','https://example.com/')", [ids.pub])).toMatch(/permission denied/i);
        expect(await err(q, "update public.attachments set file_name = 'hacked'")).toMatch(/permission denied/i);
        expect(await err(q, "delete from public.attachments")).toMatch(/permission denied/i);
        await q("reset role");
        expect((await q("select count(*)::int as n from public.attachments where id = $1", [rows.ready])).rows[0]!.n).toBe(1);
      });
    });

    it("一般登入者(非擁有者)不能寫:insert 被 RLS 擋、update / delete 影響 0 列", async () => {
      await as("other", async (q) => {
        const rows = await seedRows(q);
        await q("set local role authenticated");
        expect(await err(q, "insert into public.attachments (article_id,type,file_name,url) values ($1,'url','x','https://example.com/')", [ids.pub])).toMatch(/row-level security/i);
        expect((await q("update public.attachments set file_name = 'hacked'")).rowCount).toBe(0);
        expect((await q("delete from public.attachments")).rowCount).toBe(0);
        await q("reset role");
        expect((await q("select file_name from public.attachments where id = $1", [rows.ready])).rows[0]!.file_name).toBe("a.png");
      });
    });

    it("擁有者可以 insert / update / delete", async () => {
      await as("owner", async (q) => {
        await q("set local role authenticated");
        const id = (await addUrl(q, ids.pub!)).rows[0]!.id as string;
        expect((await q("update public.attachments set file_name = '改' where id = $1", [id])).rowCount).toBe(1);
        expect((await q("delete from public.attachments where id = $1", [id])).rowCount).toBe(1);
      });
    });
  });

  describe("私有 bucket 與 storage.objects 政策", () => {
    it("bucket:id / name 都是 attachments,不公開,單檔上限 20 MiB,不限制 MIME(上傳端宣告的 Content-Type 不可信,我們也不採用)", async () => {
      const row = (await db.client.query("select id, name, public, file_size_limit::bigint as limit, allowed_mime_types from storage.buckets where id = 'attachments'")).rows[0];
      expect(row).toEqual({ id: "attachments", name: "attachments", public: false, limit: String(20 * 1024 * 1024), allowed_mime_types: null });
    });

    const putObject = (q: Q, name: string) => q("insert into storage.objects (bucket_id, name) values ('attachments', $1)", [name]);

    it("擁有者:對 attachments bucket 可以 insert / select / update / delete", async () => {
      await as("owner", async (q) => {
        const name = path(ids.pub!);
        await q("set local role authenticated");
        await putObject(q, name);
        expect((await q("select name from storage.objects where bucket_id = 'attachments'")).rows).toEqual([{ name }]);
        expect((await q("update storage.objects set metadata = '{}'::jsonb where name = $1", [name])).rowCount).toBe(1);
        expect((await q("delete from storage.objects where name = $1", [name])).rowCount).toBe(1);
      });
    });

    it("一般登入者不能寫 attachments bucket;匿名沒有任何寫入授權之外的路徑", async () => {
      await as("other", async (q) => {
        await q("set local role authenticated");
        expect(await err(q, "insert into storage.objects (bucket_id, name) values ('attachments', $1)", [path(ids.pub!)])).toMatch(/row-level security/i);
      });
      await as("anon", async (q) => {
        await q("set local role anon");
        expect(await err(q, "insert into storage.objects (bucket_id, name) values ('attachments', $1)", [path(ids.pub!)])).toMatch(/row-level security/i);
      });
    });

    it("匿名只讀得到「ready 附件、文章已發布」的物件;pending、草稿文章的、沒有對應附件列的物件都讀不到", async () => {
      await as("anon", async (q) => {
        await q("reset role");
        const readyPath = path(ids.pub!);
        const pendingPath = path(ids.pub!);
        const draftPath = path(ids.draft!);
        const orphanPath = path(ids.pub!);
        await addFile(q, ids.pub!, { storage_path: readyPath });
        await addFile(q, ids.pub!, { storage_path: pendingPath, status: "pending" });
        await addFile(q, ids.draft!, { storage_path: draftPath });
        for (const name of [readyPath, pendingPath, draftPath, orphanPath]) await putObject(q, name);
        await q("set local role anon");
        expect((await q("select name from storage.objects where bucket_id = 'attachments'")).rows).toEqual([{ name: readyPath }]);
      });
    });

    it("其他 bucket 的物件不受我們的政策影響(沒有政策 = 一般角色看不到)", async () => {
      await as("anon", async (q) => {
        await q("reset role");
        await q("insert into storage.buckets (id, name) values ('other', 'other')");
        await q("insert into storage.objects (bucket_id, name) values ('other', 'x.png')");
        await q("set local role anon");
        expect((await q("select name from storage.objects where bucket_id = 'other'")).rows).toEqual([]);
      });
    });
  });

  describe("pg_cron 排程(測試環境沒有 pg_cron,只能檢查遷移內容;排程是否生效請部署後自行確認)", () => {
    const migration = readFileSync(resolve(import.meta.dirname, "../../supabase/migrations/0009_attachments.sql"), "utf8");

    it("排程的 TTL 是 2 小時(PENDING_ATTACHMENT_TTL_HOURS 預設 2 = 簽名上傳 URL 的有效期),每小時執行一次", () => {
      expect(migration).toContain("cron.schedule('kb-purge-pending-attachments', '17 * * * *', 'select public.purge_pending_attachments(2)')");
      expect(migration).not.toMatch(/purge_pending_attachments\(24\)/);
    });

    it("pg_cron 不可用或建立失敗只發警告,不讓遷移失敗(測試環境沒有 pg_cron,而整套遷移能套用就是這條路徑的證明)", async () => {
      expect(migration).toMatch(/exception when others then\s+raise warning/);
      expect((await db.client.query("select count(*)::int as n from pg_available_extensions where name = 'pg_cron'")).rows[0]!.n).toBe(0);
      expect((await db.client.query("select to_regclass('public.attachments') is not null as ok")).rows[0]!.ok).toBe(true);
    });
  });

  describe("purge_pending_attachments(ttl_hours)", () => {
    it("刪除超過 TTL 的 pending 列並回傳它們的 storage_path;未過期的 pending、所有 ready、連結列都保留", async () => {
      await admin(async (q) => {
        const oldPending = path(ids.pub!);
        const freshPending = path(ids.pub!);
        const oldReady = path(ids.pub!);
        await addFile(q, ids.pub!, { storage_path: oldPending, status: "pending" });
        await addFile(q, ids.pub!, { storage_path: freshPending, status: "pending" });
        await addFile(q, ids.pub!, { storage_path: oldReady });
        await addUrl(q, ids.pub!);
        // created_at 在正式規則下不可變;測試要「讓資料變老」,在這個會回滾的交易內暫停更新防護
        await q("alter table public.attachments disable trigger attachments_guard_update");
        await q("update public.attachments set created_at = now() - interval '25 hours' where storage_path in ($1, $2)", [oldPending, oldReady]);
        // 「未過期」要真的比現在早一點:同一個交易內 created_at 與 now() 相等,否則分不出 TTL 的邊界(created_at < now() 也會漏刪)
        await q("update public.attachments set created_at = now() - interval '1 hour' where storage_path = $1", [freshPending]);

        const result = (await q("select public.purge_pending_attachments(24) as paths")).rows[0]!.paths as string[];

        expect(result).toEqual([oldPending]);
        const left = (await q("select storage_path from public.attachments where storage_path is not null order by storage_path")).rows.map((r) => r.storage_path);
        expect(new Set(left)).toEqual(new Set([freshPending, oldReady]));
        expect((await q("select count(*)::int as n from public.attachments where type = 'url'")).rows[0]!.n).toBe(1);
      });
    });

    it("沒有符合的列 → 回空陣列(不是 null)", async () => {
      await admin(async (q) => {
        expect((await q("select public.purge_pending_attachments(24) as paths")).rows[0]!.paths).toEqual([]);
      });
    });

    it.each([[0], [-1], [721], [null]])("ttl_hours = %s 不合法 → 拒絕", async (ttl) => {
      await admin(async (q) => {
        expect(await err(q, "select public.purge_pending_attachments($1)", [ttl])).toMatch(/ttl|invalid|between/i);
      });
    });

    it("只有 service_role / 管理員可以呼叫;匿名與登入者(含擁有者)都不行", async () => {
      for (const who of ["anon", "owner", "other"] as const) {
        await as(who, async (q) => {
          expect(await err(q, "select public.purge_pending_attachments(24)")).toMatch(/permission denied/i);
        });
      }
      await admin(async (q) => {
        await q("set local role service_role");
        expect((await q("select public.purge_pending_attachments(24) as paths")).rows[0]!.paths).toEqual([]);
      });
    });
  });
});
