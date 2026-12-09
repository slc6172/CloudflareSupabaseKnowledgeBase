import { afterAll, beforeAll, expect, it } from "vitest";
import { createTestDatabase, describeSql, type TestDb } from "./helpers.ts";

describeSql("articles.updated_at", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDatabase();
  });
  afterAll(async () => db?.drop());

  it("修改文章時 updated_at 自動前進,created_at 不變", async () => {
    const { rows } = await db.client.query(
      "insert into public.articles (title, content_md) values ('t','b') returning id, created_at, updated_at",
    );
    const { id, created_at, updated_at } = rows[0];
    await db.client.query("select pg_sleep(0.05)");

    const after = (await db.client.query("update public.articles set title = 'changed' where id = $1 returning created_at, updated_at", [id])).rows[0];

    expect(after.created_at).toEqual(created_at);
    expect(after.updated_at.getTime()).toBeGreaterThan(updated_at.getTime());
  });
});
