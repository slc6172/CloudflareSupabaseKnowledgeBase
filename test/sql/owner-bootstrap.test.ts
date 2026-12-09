import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OTHER_USER_ID, OWNER_ID, applySql, createTestDatabase, describeSql, type TestDb } from "./helpers.ts";

const TEMPLATE = resolve(import.meta.dirname, "../../supabase/bootstrap/set-owner.sql");
const PLACEHOLDER = "00000000-0000-0000-0000-000000000000";
const withUser = (id: string) => readFileSync(TEMPLATE, "utf8").replace(PLACEHOLDER, id);

describeSql("擁有者啟動腳本(supabase/bootstrap/set-owner.sql)", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDatabase();
    await db.client.query("insert into auth.users (id, email) values ($1,'o@example.com'), ($2,'p@example.com')", [
      OWNER_ID,
      OTHER_USER_ID,
    ]);
  });
  afterAll(async () => db?.drop());

  const owners = async () => (await db.client.query("select user_id from public.app_owner")).rows.map((r) => r.user_id);

  it("佔位 UUID 在範本中只出現一次(出現在註解裡會讓人或腳本換錯地方)", () => {
    expect(readFileSync(TEMPLATE, "utf8").split(PLACEHOLDER)).toHaveLength(2);
  });

  it("範本裡的佔位 UUID 換成真實使用者 id 後貼上 → 該使用者成為唯一擁有者", async () => {
    await applySql(db.client, withUser(OWNER_ID));

    expect(await owners()).toEqual([OWNER_ID]);
  });

  it("忘了替換佔位 UUID → 被外鍵擋下,不會寫入任何列(安全失敗)", async () => {
    await expect(applySql(db.client, readFileSync(TEMPLATE, "utf8"))).rejects.toThrow(/foreign key|app_owner_user_id_fkey/);

    expect(await owners()).toEqual([OWNER_ID]); // 維持上一步的結果
  });

  it("換人:再次執行並填入另一個使用者 → 擁有者被取代,仍然只有一列", async () => {
    await applySql(db.client, withUser(OTHER_USER_ID));

    expect(await owners()).toEqual([OTHER_USER_ID]);
  });
});
