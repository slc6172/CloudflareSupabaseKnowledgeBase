import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");
const read = (file: string) => readFileSync(resolve(root, file), "utf8");
const pkg = JSON.parse(read("package.json")) as {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  scripts: Record<string, string>;
  engines: { node: string };
};
const lock = JSON.parse(read("package-lock.json")) as {
  packages: Record<string, { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }>;
};

describe("package.json 與 package-lock.json", () => {
  it("鎖檔根節點的相依宣告與 package.json 完全一致(否則 npm ci 會失敗)", () => {
    const rootEntry = lock.packages[""]!;

    expect(rootEntry.devDependencies ?? {}).toEqual(pkg.devDependencies ?? {});
    expect(rootEntry.dependencies ?? {}).toEqual(pkg.dependencies ?? {});
  });

  it("所有直接相依都釘死精確版本(不用 ^ ~ * latest),避免供應鏈上的無聲升級", () => {
    const all = { ...pkg.dependencies, ...pkg.devDependencies };
    const loose = Object.entries(all).filter(([, range]) => !/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(range));

    expect(loose).toEqual([]);
  });
});

describe(".node-version", () => {
  it("落在 package.json engines 允許的範圍內(CI 與本機版本一致)", () => {
    const major = Number(read(".node-version").trim().split(".")[0]);
    // engines: ^22.18.0 || >=24.11.0 —— 允許主版本 22 或 ≥ 24
    expect(pkg.engines.node).toBe("^22.18.0 || >=24.11.0");

    expect(major === 22 || major >= 24).toBe(true);
  });
});

describe("npm scripts 與 CI job 的對應", () => {
  it("npm test 不含 sql 專案(unit job 沒有資料庫);SQL 測試只由 test:sql 在有 PostgreSQL 的 sql job 執行", () => {
    expect(pkg.scripts.test).toMatch(/--project worker/);
    expect(pkg.scripts.test).toMatch(/--project node/);
    expect(pkg.scripts.test).not.toMatch(/--project sql/);
    expect(pkg.scripts["test:sql"]).toMatch(/--project sql/);
  });
});
