import { describe, expect, it } from "vitest";
import { parseKeep, runPrune, selectArtifactsToDelete } from "../../scripts/lib/backup-prune.ts";

// 刪舊份。最大的風險是「刪到不該刪的 artifact」(例如 deploy 的 schema-bundle)與「刪到最新的備份」。
const a = (id: number, name: string, day: number, extra: Record<string, unknown> = {}) => ({ id, name, created_at: `2026-11-${String(day).padStart(2, "0")}T18:00:00Z`, expired: false, ...extra });

describe("selectArtifactsToDelete", () => {
  it("保留最近 keep 份(依建立時間,不依 id 或回傳順序),刪其餘", () => {
    const list = [a(1, "kb-backup-a", 1), a(5, "kb-backup-e", 5), a(3, "kb-backup-c", 3), a(2, "kb-backup-b", 2), a(4, "kb-backup-d", 4)];
    expect(selectArtifactsToDelete(list, 2).sort()).toEqual([1, 2, 3]);
  });
  it("只動名稱以 kb-backup- 開頭的 artifact;其他(schema-bundle 等)絕不刪", () => {
    const list = [a(1, "schema-bundle", 1), a(2, "kb-backup-x", 2), a(3, "kb-backup-y", 3), a(4, "my-kb-backup-z", 4), a(5, "KB-BACKUP-q", 5)];
    expect(selectArtifactsToDelete(list, 1)).toEqual([2]);
  });
  it("已過期的不算份數也不刪;份數不足時什麼都不刪", () => {
    expect(selectArtifactsToDelete([a(1, "kb-backup-a", 1, { expired: true }), a(2, "kb-backup-b", 2)], 1)).toEqual([]);
    expect(selectArtifactsToDelete([a(1, "kb-backup-a", 1)], 8)).toEqual([]);
    expect(selectArtifactsToDelete([], 8)).toEqual([]);
  });
});

describe("parseKeep", () => {
  it("接受 1–100 的整數字串;其餘丟錯(絕不退回 0:那會刪光所有備份)", () => {
    expect(parseKeep("8")).toBe(8);
    expect(parseKeep("100")).toBe(100);
    for (const bad of [undefined, "", "0", "-1", "1.5", "abc", "101", "8 "]) expect(() => parseKeep(bad as string), String(bad)).toThrow(/KEEP/);
  });
});

describe("runPrune(以假 fetch 對 GitHub REST API)", () => {
  const fakeApi = (pages: unknown[][]) => {
    const calls: Array<{ method: string; url: string; auth: string | null }> = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push({ method, url, auth: new Headers(init?.headers).get("authorization") });
      if (method === "DELETE") return new Response(null, { status: 204 });
      const page = Number(new URL(url).searchParams.get("page") ?? "1");
      return Response.json({ total_count: 0, artifacts: pages[page - 1] ?? [] });
    }) as unknown as typeof fetch;
    return { fetchFn, calls };
  };

  it("跨頁列出,刪除超過份數的舊備份;用 Bearer 令牌、對正確的倉庫", async () => {
    const page1 = [a(10, "kb-backup-j", 10), a(9, "kb-backup-i", 9), a(1, "schema-bundle", 1)];
    const page2 = [a(8, "kb-backup-h", 8), a(7, "kb-backup-g", 7)];
    const { fetchFn, calls } = fakeApi([page1, page2]);
    const deleted = await runPrune({ fetch: fetchFn, token: "tok", repo: "o/r", keep: 2, perPage: 3 });
    expect(deleted.sort()).toEqual([7, 8]);
    const dels = calls.filter((c) => c.method === "DELETE");
    expect(dels.map((c) => c.url).sort()).toEqual(["https://api.github.com/repos/o/r/actions/artifacts/7", "https://api.github.com/repos/o/r/actions/artifacts/8"]);
    expect(calls.every((c) => c.auth === "Bearer tok")).toBe(true);
  });

  it("repo 格式不合(不是 owner/name)→ 丟錯,不發任何請求", async () => {
    const { fetchFn, calls } = fakeApi([[]]);
    for (const bad of ["", "x", "a/b/c", "a/../b", "a/..", "../b", "./."]) await expect(runPrune({ fetch: fetchFn, token: "t", repo: bad, keep: 8 })).rejects.toThrow(/GITHUB_REPOSITORY/);
    expect(calls).toHaveLength(0);
  });

  it("列表請求失敗 → 丟錯且不刪任何東西;刪除失敗 → 丟錯(不靜默吞掉)", async () => {
    const failList = (async () => new Response("no", { status: 500 })) as unknown as typeof fetch;
    await expect(runPrune({ fetch: failList, token: "t", repo: "o/r", keep: 1 })).rejects.toThrow(/500/);
    const failDelete = (async (_u: string, init?: RequestInit) =>
      init?.method === "DELETE" ? new Response("no", { status: 403 }) : Response.json({ artifacts: [a(1, "kb-backup-a", 1), a(2, "kb-backup-b", 2)] })) as unknown as typeof fetch;
    await expect(runPrune({ fetch: failDelete, token: "t", repo: "o/r", keep: 1 })).rejects.toThrow(/403/);
  });

  it("錯誤訊息不含令牌", async () => {
    const failList = (async () => new Response("no", { status: 401 })) as unknown as typeof fetch;
    await expect(runPrune({ fetch: failList, token: "SECRETTOKEN", repo: "o/r", keep: 1 })).rejects.not.toThrow(/SECRETTOKEN/);
  });
});
