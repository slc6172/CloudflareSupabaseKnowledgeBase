import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { TAR_END, entryPath, paddingFor, tarHeader } from "../../src/worker/export/tar.ts";

// 和真正的 tar 工具互通:用我們的寫入器產生封存檔,讓系統的 tar 列出並解開,內容必須一模一樣。
// (純函式測試只能證明「位元組符合我們的理解」,這裡證明「別人的實作也這樣理解」。)
const hasTar = spawnSync("tar", ["--version"]).status === 0;
const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "kb-tar-"));
  dirs.push(d);
  return d;
};
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function build(files: Array<{ path: string; data: Uint8Array }>): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const f of files) {
    parts.push(tarHeader({ path: f.path, size: f.data.length, mtime: 1_800_000_000 }), f.data, new Uint8Array(paddingFor(f.data.length)));
  }
  parts.push(TAR_END);
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
const bytes = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 0xff);

describe.skipIf(!hasTar)("tar 互通性(系統的 tar)", () => {
  const files = [
    { path: entryPath(A, id(1), "photo 1.png"), data: bytes(1000, 1) },
    { path: entryPath(A, id(2), "報告 final.pdf"), data: bytes(513, 2) }, // 非 ASCII、長度剛好跨區塊
    { path: entryPath(B, id(3), "empty.txt"), data: new Uint8Array(0) }, // 0 位元組
    { path: entryPath(B, id(4), `${"長".repeat(200)}.png`), data: bytes(512, 3) }, // 檔名被截斷、剛好一個區塊
    { path: "manifest.json", data: new TextEncoder().encode('{"ok":true}') },
  ];

  it("tar 能列出全部項目(沒有警告、結束碼 0)", () => {
    const dir = tmp();
    const file = join(dir, "x.tar");
    writeFileSync(file, build(files));
    // 非 UTF-8 語系下 GNU tar 會把非 ASCII 檔名列成八進位跳脫,所以明確指定 UTF-8
    const result = spawnSync("tar", ["-tvf", file], { encoding: "utf8", env: { ...process.env, LC_ALL: "C.UTF-8" } });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    const listed = result.stdout.trim().split("\n");
    expect(listed).toHaveLength(files.length);
    for (const f of files) expect(result.stdout).toContain(f.path);
  });

  it("解開後每個檔案的位元組與原始資料完全相同,路徑結構正確", () => {
    const dir = tmp();
    const file = join(dir, "x.tar");
    const out = join(dir, "out");
    mkdirSync(out);
    writeFileSync(file, build(files));
    execFileSync("tar", ["-xf", file, "-C", out]);
    for (const f of files) expect(Buffer.from(readFileSync(join(out, f.path)))).toEqual(Buffer.from(f.data));
    expect(readdirSync(out).sort()).toEqual([A, B, "manifest.json"].sort());
  });

  it("解開的檔案不會寫到目的資料夾之外(沒有 .. 或絕對路徑)", () => {
    const dir = tmp();
    const file = join(dir, "x.tar");
    const out = join(dir, "out");
    mkdirSync(out);
    writeFileSync(file, build(files));
    const listing = execFileSync("tar", ["-tf", file], { encoding: "utf8", env: { ...process.env, LC_ALL: "C.UTF-8" } });
    for (const line of listing.trim().split("\n")) {
      expect(line.startsWith("/")).toBe(false);
      expect(line.split("/")).not.toContain("..");
    }
  });

  it("結尾是兩個零區塊:截斷的封存檔(少了結尾與一部分資料)tar 會報錯", () => {
    const dir = tmp();
    const file = join(dir, "x.tar");
    const whole = build(files);
    writeFileSync(file, whole.slice(0, whole.length - 1024 - 200));
    const result = spawnSync("tar", ["-tf", file], { encoding: "utf8" });
    expect(result.status).not.toBe(0);
  });
});
