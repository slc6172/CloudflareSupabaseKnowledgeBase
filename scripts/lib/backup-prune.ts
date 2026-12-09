// 備份 artifact 的保留份數。只動名稱以 kb-backup- 開頭的 artifact,依建立時間保留最近 keep 份。
// 只用 Web 標準 fetch(可注入,方便測試);錯誤訊息固定,不含令牌或回應內容。
export interface Artifact {
  id: number;
  name: string;
  created_at: string;
  expired?: boolean;
}

export const BACKUP_PREFIX = "kb-backup-";

export function parseKeep(raw: string | undefined): number {
  if (!raw || !/^[1-9][0-9]{0,2}$/.test(raw) || Number(raw) > 100) {
    throw new Error("KEEP 必須是 1–100 的整數(不接受 0:那會刪光所有備份)");
  }
  return Number(raw);
}

export function selectArtifactsToDelete(artifacts: Artifact[], keep: number): number[] {
  return artifacts
    .filter((x) => x.name.startsWith(BACKUP_PREFIX) && !x.expired)
    .sort((p, q) => Date.parse(q.created_at) - Date.parse(p.created_at))
    .slice(keep)
    .map((x) => x.id);
}

export interface PruneOptions {
  fetch: typeof fetch;
  token: string;
  repo: string;
  keep: number;
  perPage?: number;
}

export async function runPrune(opts: PruneOptions): Promise<number[]> {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(opts.repo) || opts.repo.split("/").some((seg) => seg === "." || seg === "..")) {
    throw new Error("GITHUB_REPOSITORY 格式不合(應為 owner/name)");
  }
  const base = `https://api.github.com/repos/${opts.repo}/actions/artifacts`;
  const headers = { authorization: `Bearer ${opts.token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" };
  const perPage = opts.perPage ?? 100;
  const all: Artifact[] = [];
  for (let page = 1; page <= 50; page++) {
    const res = await opts.fetch(`${base}?per_page=${perPage}&page=${page}`, { headers });
    if (!res.ok) throw new Error(`列出 artifact 失敗(HTTP ${res.status})`);
    const body = (await res.json()) as { artifacts?: Artifact[] };
    const items = Array.isArray(body.artifacts) ? body.artifacts : [];
    all.push(...items);
    if (items.length < perPage) break;
  }
  const ids = selectArtifactsToDelete(all, opts.keep);
  for (const id of ids) {
    const res = await opts.fetch(`${base}/${id}`, { method: "DELETE", headers });
    if (!res.ok) throw new Error(`刪除 artifact 失敗(HTTP ${res.status})`);
  }
  return ids;
}
