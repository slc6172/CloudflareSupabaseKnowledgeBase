import { describe, expect, it } from "vitest";
import { COOKIE_NAMES, clearCookie, parseCookies, serializeCookie } from "../../src/worker/http/cookies.ts";

const attrs = (setCookie: string) => setCookie.split(";").map((p) => p.trim()).slice(1);

describe("serializeCookie", () => {
  it("固定屬性:Path=/、HttpOnly、Secure、SameSite=Strict,沒有 Domain(__Host- 前綴的要求)", () => {
    const cookie = serializeCookie(COOKIE_NAMES.access, "token-value", { maxAge: 3600 });

    expect(cookie.startsWith("__Host-kb_at=token-value;")).toBe(true);
    expect(attrs(cookie).sort()).toEqual(["HttpOnly", "Max-Age=3600", "Path=/", "SameSite=Strict", "Secure"]);
    expect(cookie.toLowerCase()).not.toContain("domain");
  });

  it("沒給 maxAge → 工作階段 cookie(瀏覽器關閉即失效),不輸出 Max-Age / Expires", () => {
    const cookie = serializeCookie(COOKIE_NAMES.mode, "short");

    expect(attrs(cookie).sort()).toEqual(["HttpOnly", "Path=/", "SameSite=Strict", "Secure"]);
  });

  it("值中的分號、換行、空白被編碼,無法夾帶額外屬性或標頭(header injection)", () => {
    const cookie = serializeCookie("__Host-kb_x", "a; Domain=evil.example\r\nSet-Cookie: pwn=1");

    expect(cookie).not.toMatch(/[\r\n]/);
    expect(attrs(cookie).sort()).toEqual(["HttpOnly", "Path=/", "SameSite=Strict", "Secure"]);
  });

  it("三個 cookie 名稱都帶 __Host- 前綴(無法被子網域覆寫、必須 Secure + Path=/ + 無 Domain)", () => {
    for (const name of Object.values(COOKIE_NAMES)) expect(name.startsWith("__Host-")).toBe(true);
  });
});

describe("clearCookie", () => {
  it("以相同屬性、空值、Max-Age=0 清除(屬性不同瀏覽器不會視為同一個 cookie)", () => {
    const cookie = clearCookie(COOKIE_NAMES.refresh);

    expect(cookie.startsWith("__Host-kb_rt=;")).toBe(true);
    expect(attrs(cookie)).toEqual(expect.arrayContaining(["Max-Age=0", "Path=/", "HttpOnly", "Secure", "SameSite=Strict"]));
  });
});

describe("parseCookies", () => {
  it("解析多個 cookie、容許空白、值可含 =(base64 填充)與 URL 編碼", () => {
    const parsed = parseCookies("__Host-kb_at=abc.def.ghi==; __Host-kb_mode=short;  other=a%20b");

    expect(parsed).toEqual({ "__Host-kb_at": "abc.def.ghi==", "__Host-kb_mode": "short", other: "a b" });
  });

  it("null / 空字串 / 缺等號 / 壞掉的編碼 → 忽略該項,不丟例外", () => {
    expect(parseCookies(null)).toEqual({});
    expect(parseCookies("")).toEqual({});
    expect(parseCookies("novalue; =x; good=1; bad=%E0%A4%A")).toEqual({ good: "1" });
  });

  it("同名重複時取第一個(不讓後面夾帶的值覆蓋)", () => {
    expect(parseCookies("a=1; a=2")).toEqual({ a: "1" });
  });
  describe("原型相關的 cookie 名稱", () => {
    it("回傳物件沒有原型:__proto__ / constructor / toString 這類名稱只是普通的鍵,不會碰到物件的原型鏈", () => {
      const result = parseCookies("__proto__=evil; constructor=c; toString=t; a=1");
      expect(Object.getPrototypeOf(result)).toBeNull();
      expect(result.a).toBe("1");
      expect(Object.keys(result).sort()).toEqual(["__proto__", "a", "constructor", "toString"]);
      expect(result["__proto__"]).toBe("evil"); // 一般鍵,不是原型
      expect(({} as Record<string, unknown>).evil).toBeUndefined();
    });
    it("沒有這個 cookie 時,以名稱讀取得到 undefined(不會讀到 Object.prototype 上的東西)", () => {
      const result = parseCookies("a=1");
      for (const name of ["constructor", "toString", "hasOwnProperty", "__proto__"]) expect(result[name], name).toBeUndefined();
    });
  });
});
