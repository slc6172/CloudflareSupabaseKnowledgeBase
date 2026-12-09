import { describe, expect, it } from "vitest";
import { createIpHasher, normalizeIp } from "../../src/worker/auth/ip.ts";

describe("normalizeIp", () => {
  it("IPv4 原樣(去掉前後空白)", () => {
    expect(normalizeIp("203.0.113.7")).toBe("203.0.113.7");
    expect(normalizeIp("  203.0.113.7 ")).toBe("203.0.113.7");
  });

  it("IPv6 以 /64 為單位:同一個 /64 內的位址得到同一個鍵(攻擊者換後 64 位元躲不掉計數)", () => {
    const expected = "2001:db8:abcd:12::/64";

    expect(normalizeIp("2001:db8:abcd:12:aaaa:bbbb:cccc:dddd")).toBe(expected);
    expect(normalizeIp("2001:db8:abcd:12::1")).toBe(expected);
    expect(normalizeIp("2001:DB8:ABCD:0012::ffff")).toBe(expected);
    expect(normalizeIp("2001:0db8:abcd:0012:0000:0000:0000:0001")).toBe(expected);
  });

  it("不同的 /64 得到不同的鍵;全零前綴也能正規化", () => {
    expect(normalizeIp("2001:db8:abcd:13::1")).not.toBe(normalizeIp("2001:db8:abcd:12::1"));
    expect(normalizeIp("::1")).toBe("0:0:0:0::/64");
  });

  it("IPv4-mapped IPv6(::ffff:a.b.c.d 與十六進位寫法)等同於它代表的 IPv4", () => {
    expect(normalizeIp("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(normalizeIp("::ffff:cb00:7107")).toBe("203.0.113.7");
  });

  it("去掉 IPv6 的 zone id", () => {
    expect(normalizeIp("fe80::1%eth0")).toBe(normalizeIp("fe80::2"));
  });

  it.each([null, undefined, "", "   ", "not-an-ip", "1.2.3", "1.2.3.4.5", "999.1.1.1", "203.000.113.007", "2001:db8::zz", "1:2:3:4:5:6:7:8:9", "12345::1"])(
    "無法辨識(%j)→ 'unknown'(共用一個保守的桶,不會因為缺 IP 而繞過防護)",
    (input) => {
      expect(normalizeIp(input as string | null | undefined)).toBe("unknown");
    },
  );
});

describe("createIpHasher", () => {
  it("相同 IP 與鹽 → 相同的 32 位十六進位雜湊;雜湊中不含 IP 文字", async () => {
    const hash = createIpHasher("salt-for-tests-0123456789");

    const a = await hash("203.0.113.7");
    const b = await hash("203.0.113.7");

    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toContain("203");
  });

  it("不同 IP 得到不同雜湊;同一個 IPv6 /64 得到相同雜湊", async () => {
    const hash = createIpHasher("salt-for-tests-0123456789");

    expect(await hash("203.0.113.7")).not.toBe(await hash("203.0.113.8"));
    expect(await hash("2001:db8:abcd:12::1")).toBe(await hash("2001:db8:abcd:12:ffff::2"));
  });

  it("鹽不同 → 雜湊不同(沒有鹽的雜湊等於明文:IPv4 位址空間太小,可以直接窮舉還原)", async () => {
    expect(await createIpHasher("salt-aaaaaaaaaaaaaaaa")("203.0.113.7")).not.toBe(await createIpHasher("salt-bbbbbbbbbbbbbbbb")("203.0.113.7"));
  });

  it("無法辨識的 IP 都落在同一個 'unknown' 桶", async () => {
    const hash = createIpHasher("salt-for-tests-0123456789");

    expect(await hash(null)).toBe(await hash("garbage"));
  });

  it("鹽太短或空白 → 直接丟錯(fail closed,不讓弱鹽默默上線)", () => {
    expect(() => createIpHasher("")).toThrow();
    expect(() => createIpHasher("short")).toThrow();
  });
});
