import { afterEach, describe, expect, it, vi } from "vitest";
import { logSecurityEvent } from "../../src/worker/http/log.ts";
import { beginUsageNotes, endUsageNotes, noteUsage } from "../../src/worker/http/usage-notes.ts";

// 安全事件由 16 個地方以 logSecurityEvent 記錄,它們只有 requestId;app 在請求結束時一次取走,寫進 Limiter DO(不阻塞回應)。
// 這裡守住收集器本身:依 requestId 隔離、有上限、取走即清除、沒有開始收集時不累積(不會洩漏記憶體)。
afterEach(() => vi.restoreAllMocks());

describe("用量註記收集器", () => {
  it("依 requestId 隔離;endUsageNotes 依序取走並清除", () => {
    beginUsageNotes("r1");
    beginUsageNotes("r2");
    noteUsage("r1", "login_failed");
    noteUsage("r2", "csrf_rejected");
    noteUsage("r1", "ask");
    expect(endUsageNotes("r1")).toEqual(["login_failed", "ask"]);
    expect(endUsageNotes("r1")).toEqual([]); // 已清除
    expect(endUsageNotes("r2")).toEqual(["csrf_rejected"]);
  });

  it("沒有 beginUsageNotes 的 requestId → 忽略,不累積(之後也取不到)", () => {
    noteUsage("never-began", "jwt_invalid");
    expect(endUsageNotes("never-began")).toEqual([]);
    beginUsageNotes("never-began");
    expect(endUsageNotes("never-began")).toEqual([]); // 之前被忽略的不會冒出來
  });

  it("每個請求最多 20 筆,超過的丟棄(單一請求不能無限制地佔用記憶體)", () => {
    beginUsageNotes("many");
    for (let i = 0; i < 50; i++) noteUsage("many", "rate_limited");
    expect(endUsageNotes("many")).toHaveLength(20);
  });

  it("logSecurityEvent 仍然輸出同樣的一行日誌,同時留下註記;沒有收集時只輸出日誌", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    beginUsageNotes("r3");
    logSecurityEvent({ event: "login_failed", requestId: "r3", route: "POST /api/auth/login", reason: "invalid_credentials" });
    expect(JSON.parse(String(warn.mock.calls[0]![0]))).toEqual({ level: "warn", event: "login_failed", requestId: "r3", route: "POST /api/auth/login", reason: "invalid_credentials" });
    expect(endUsageNotes("r3")).toEqual(["login_failed"]);

    logSecurityEvent({ event: "csrf_rejected", requestId: "not-collecting", route: "x" });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(endUsageNotes("not-collecting")).toEqual([]);
  });
});
