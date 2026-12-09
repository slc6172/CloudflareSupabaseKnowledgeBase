import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { KNOWN_DEPLOYED_REVISIONS } from "../../scripts/lib/migrations.ts";

// 已部署的遷移(0001–0013)內容鎖定。
// 為什麼需要:CI 的「已發布遷移不可修改」檢查(scripts/lib/migrations.ts findModifiedPublishedMigrations)比對的是**git 標籤**,
// 而新取得的 clone / 本機沒有任何 v* 標籤,看不到它;結果是改了一份擁有者已經部署的遷移(0013),到擁有者那邊才被 CI 擋下。
// 這個測試用內容雜湊代替標籤:要改這些檔案,測試會立刻在開發端變紅。
// 要改動已部署的行為:新增下一份遷移,不要改這裡的雜湊。雜湊是「去掉前後空白後的 sha256」,與 CI 檢查的比對方式一致。
// 0013 是擁有者部署時修正過的版本(Supabase 的 postgres 不是超級使用者,不能執行 ALTER ROLE … NOSUPERUSER)。
const DEPLOYED: Record<string, string> = {
  "0001_foundation.sql": "f5c6fe67cf0fcd20166c07a2df4343a9ea2c2a68f1d9d1a0238758fa8404b472",
  "0002_core_schema.sql": "7586cba039c2a1838e7fa6021d0d44fb399883431d4cad30cf60e41a7d8f3021",
  "0003_role_settings.sql": "0861335cd2ac1c5f9ed10e9d959b0a79e317090dca82e14b445241de683f699a",
  "0004_read_rpcs.sql": "5ca1c02892e9a6b6925014b29a8dbf2f00c587884c0e16571fc260225b8b0f4a",
  "0005_article_write.sql": "6b3cb8adbd802c1679ea4150b44cbf7b02333cec0882be8fc72288812b76ba59",
  "0006_search.sql": "a2b21ab2836ec4f67d0dcdeaf68cd3c08aa4768fe6aeb3a03af27936a0e6ddeb",
  "0007_taxonomy.sql": "a7b9b3dffdc482fcbc996d28197a9fbd344a24a12ebfe228aad114ff0ee619cf",
  "0008_admin_taxonomy.sql": "9fe8381acf94b81bcaf28a06c77f41c174dcb10381c10b02cdc6fabe7d12d0a7",
  "0009_attachments.sql": "0575358f93c1a61f705c9cf912c2cc980d175383be20b38bfd85831f52a909cf",
  "0010_attachment_folders.sql": "0ed096b46a233bb19a62aef0d9f96fc1b94e84811686e61aefcf2a57ca385b90",
  "0011_ask_search.sql": "b3038995a966da0785f6181ad24ecf98151f2465a188f99860b64fd0b0f10fff",
  "0012_reindex.sql": "f59265f31711585d89d3183c537678d739e033f578fbbd3b307747622b1f2ee1",
  "0013_backup_role.sql": "02367f086fba70162cbf3691ed38a0ec397f1ad65abf43f5feb6d4d6171379cd",
};

const dir = resolve(import.meta.dirname, "../../supabase/migrations");
const sha = (file: string) => createHash("sha256").update(readFileSync(resolve(dir, file), "utf8").trim()).digest("hex");

describe("已部署的遷移內容鎖定", () => {
  it("清單涵蓋 0001–0013 全部(沒有漏掉的、沒有多的)", () => {
    expect(Object.keys(DEPLOYED)).toHaveLength(13);
    expect(Object.keys(DEPLOYED).map((f) => Number(f.slice(0, 4)))).toEqual(Array.from({ length: 13 }, (_, i) => i + 1));
  });
  for (const [file, hash] of Object.entries(DEPLOYED)) {
    it(`${file} 與擁有者部署的內容相同(要改請新增下一份遷移)`, () => {
      expect(sha(file)).toBe(hash);
    });
  }
});

describe("與 git 標籤比對的例外登記", () => {
  it("scripts/lib/migrations.ts 登記的雜湊,必須就是上面鎖定的已部署版本(兩處不能各說各話)", () => {
    for (const [file, hashes] of Object.entries(KNOWN_DEPLOYED_REVISIONS)) {
      expect(DEPLOYED[file], file).toBeTruthy();
      expect(hashes, file).toEqual([DEPLOYED[file]]);
    }
  });
});
