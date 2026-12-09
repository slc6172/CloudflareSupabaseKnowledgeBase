import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// routes/ 的結構守門:共用小工具只定義一次;owner 專用的檔案不得「靜默退回匿名」。
const dir = resolve(import.meta.dirname, "../../src/worker/routes");
const files = readdirSync(dir).filter((f) => f.endsWith(".ts") && f !== "common.ts");
const read = (f: string) => readFileSync(resolve(dir, f), "utf8");
const lines = (f: string) => read(f).split("\n");

describe("共用小工具只在 routes/common.ts 定義一次", () => {
  const DEFINITIONS: Array<[string, RegExp]> = [
    ["UUID 正規式", /^const UUID = /m],
    ["isObj", /^const isObj = /m],
    ["isStr", /^const isStr = /m],
    ["Obj 型別", /^type Obj = /m],
    ["authFor", /^(?:export )?const authFor = /m],
    ["failure", /^export function failure\(/m],
    ["MISCONFIGURED(共用文案)", /^const MISCONFIGURED = \(\) => errorResponse\(503, "server_misconfigured", "服務尚未設定完成"\)/m],
    ["DATA_UNAVAILABLE(共用文案)", /^const DATA_UNAVAILABLE = \(\) => errorResponse\(502, "data_unavailable", "資料服務暫時無法使用"\)/m],
  ];
  it("common.ts 存在並定義它們(或 export 它們)", () => {
    const common = readFileSync(resolve(dir, "common.ts"), "utf8");
    for (const [name, re] of [["UUID", /export const UUID = /], ["isObj", /export const isObj = /], ["isStr", /export const isStr = /], ["Obj", /export type Obj = /], ["authFor", /export const authFor = /], ["ownerAuth", /export function ownerAuth\(/], ["failure", /export function failure\(/], ["MISCONFIGURED", /export const MISCONFIGURED = /], ["DATA_UNAVAILABLE", /export const DATA_UNAVAILABLE = /]] as const) {
      expect(common, name).toMatch(re);
    }
  });
  for (const [name, re] of DEFINITIONS) {
    it(`其他路由檔沒有自己再定義一份:${name}`, () => {
      expect(files.filter((f) => re.test(read(f))), name).toEqual([]);
    });
  }
  // 刻意保留自己版本的兩個檔案(行為與共用版不同,見各檔註解);新增第三個要先在這裡登記並寫理由。
  const OWN_FAILURE: Record<string, string> = {
    "articles.ts": "BAD_REQUEST 文案是「請求參數不正確」(讀取情境),且讀取路由不會有 409",
    "articles-write.ts": "文章寫入的 conflict 目前沿用 502(行為不變)",
  };
  it("`failure` 一律從 ./common.ts 匯入;只有白名單內的兩個檔案可以有自己的版本,且路由檔不互相匯入它", () => {
    for (const f of files) {
      const code = read(f);
      const usesFailure = /\bfailure\(/.test(code);
      const hasLocal = /^function failure\(/m.test(code);
      expect(hasLocal, `${f} 有自己的 failure,但不在白名單`).toBe(f in OWN_FAILURE);
      if (usesFailure && !hasLocal) expect(code, f).toMatch(/import \{[^}]*\bfailure\b[^}]*\} from "\.\/common\.ts"/);
      expect(code, f).not.toMatch(/import \{[^}]*\bfailure\b[^}]*\} from "\.\/(?!common)/);
    }
  });
});

describe("owner 路由取身分:沒有 session 就失敗,不退回匿名(I3)", () => {
  const OWNER_ONLY = ["articles-write.ts", "attachment-folders.ts", "taxonomy.ts", "reindex.ts", "export.ts", "ask.ts", "maintenance.ts", "admin.ts"];
  it("owner 專用的檔案完全不呼叫 authFor(只用 ownerAuth)", () => {
    for (const f of OWNER_ONLY) {
      expect(files, f).toContain(f);
      expect(read(f), f).not.toMatch(/\bauthFor\(/);
    }
  });
  it("公開 + owner 混合的 attachments.ts:authFor 只出現在 GET 區塊(寫入類區塊與其輔助函式都用 ownerAuth)", () => {
    const ls = lines("attachments.ts");
    ls.forEach((line, i) => {
      if (!/\bauthFor\(/.test(line)) return;
      // 往回找最近的 `method: "…"`;找不到(在第一個區塊之前,例如輔助函式)= 不允許
      let method: string | null = null;
      for (let j = i; j >= 0; j--) {
        const m = ls[j]!.match(/^\s*method: "(\w+)"/);
        if (m) {
          method = m[1]!;
          break;
        }
      }
      expect(method, `attachments.ts:${i + 1} 的 authFor 不在任何路由區塊內或不是 GET`).toBe("GET");
    });
  });
  it("公開路由檔(articles.ts、search.ts、related.ts)仍可使用 authFor(匿名也要能讀)", () => {
    for (const f of ["articles.ts", "search.ts", "related.ts"]) expect(read(f), f).toMatch(/\bauthFor\(/);
  });
});
