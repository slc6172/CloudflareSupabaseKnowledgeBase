import { afterAll, beforeAll, expect, it } from "vitest";
import { applySql, createTestDatabase, describeSql, migrationFiles, type TestDb } from "./helpers.ts";

describeSql("角色層級設定(輸入上限慣例)", () => {
  let db: TestDb;
  const notifications: string[] = [];
  beforeAll(async () => {
    // 角色設定是整個叢集共用的:先清掉,才能證明是「遷移」把它設進去的。
    const probe = await createTestDatabase({ migrate: false });
    await probe.client.query("alter role anon reset statement_timeout");
    await probe.drop();

    db = await createTestDatabase({ migrate: 2 });
    db.client.on("notification", (n) => notifications.push(`${n.channel}:${n.payload}`));
    await db.client.query("listen pgrst");
    const third = migrationFiles().find((m) => m.version === 3);
    expect(third, "應有第 3 份遷移").toBeDefined();
    await applySql(db.client, third!.sql);
  });
  afterAll(async () => db?.drop());

  it("anon 的 statement_timeout 明確設為 3 秒(寫在 pg_roles,PostgREST 切換角色時套用)", async () => {
    const { rows } = await db.client.query("select rolconfig from pg_roles where rolname = 'anon'");

    expect(rows[0].rolconfig).toContain("statement_timeout=3s");
  });

  it("遷移結尾通知 PostgREST 重新載入設定(否則 API 端要等到下次重載才生效)", async () => {
    await db.client.query("select 1"); // 讓連線處理待收的通知

    expect(notifications).toContain("pgrst:reload config");
  });
});
