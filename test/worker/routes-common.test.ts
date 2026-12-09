import { describe, expect, it } from "vitest";
import { authFor, ownerAuth } from "../../src/worker/routes/common.ts";
import type { RequestContext } from "../../src/worker/http/router.ts";

// owner handler 取身分用 ownerAuth——沒有 session 就丟錯(500,不是「以匿名身分繼續」);公開 handler 用 authFor(匿名也能讀)。
const ctx = (session: { accessToken: string } | null) => ({ session }) as unknown as RequestContext;

describe("authFor / ownerAuth", () => {
  it("authFor:有 session 用使用者身分,沒有就是匿名", () => {
    expect(authFor(ctx({ accessToken: "tok" }))).toEqual({ kind: "user", accessToken: "tok" });
    expect(authFor(ctx(null))).toEqual({ kind: "anon" });
  });
  it("ownerAuth:有 session 回使用者身分;沒有 session 丟錯(絕不回匿名)", () => {
    expect(ownerAuth(ctx({ accessToken: "tok" }))).toEqual({ kind: "user", accessToken: "tok" });
    expect(() => ownerAuth(ctx(null))).toThrow(/session/);
  });
});
