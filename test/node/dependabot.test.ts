import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface Update {
  "package-ecosystem": string;
  directory: string;
  schedule: { interval: string };
  ignore?: Array<{ "dependency-name": string; "update-types"?: string[] }>;
}
const config = parse(
  readFileSync(resolve(import.meta.dirname, "../../.github/dependabot.yml"), "utf8"),
) as { version: number; updates: Update[] };

describe("Dependabot", () => {
  it("同時管理 npm 與 GitHub Actions 的更新", () => {
    const ecosystems = config.updates.map((u) => u["package-ecosystem"]).sort();
    expect(ecosystems).toEqual(["github-actions", "npm"]);
    for (const u of config.updates) expect(u.directory).toBe("/");
  });

  it("前端行為會因版本而變的函式庫不自動開「版本升級」PR(marked / dompurify / pdfjs-dist)", () => {
    const npm = config.updates.find((u) => u["package-ecosystem"] === "npm");
    const ignored = (npm?.ignore ?? []).map((i) => i["dependency-name"]).sort();
    expect(ignored).toEqual(["@types/node", "dompurify", "marked", "pdfjs-dist"]);
  });

  it("那三個函式庫的忽略必須帶 update-types(涵蓋 major / minor / patch):沒帶 update-types 的 ignore 連「安全更新」PR 也會一起擋掉(GitHub 官方文件:update-types 只影響版本更新、不影響安全更新)", () => {
    const npm = config.updates.find((u) => u["package-ecosystem"] === "npm");
    for (const name of ["marked", "dompurify", "pdfjs-dist"]) {
      const rule = (npm?.ignore ?? []).find((i) => i["dependency-name"] === name);
      expect([...(rule?.["update-types"] ?? [])].sort(), name).toEqual(["version-update:semver-major", "version-update:semver-minor", "version-update:semver-patch"]);
    }
  });

  it("@types/node 只忽略「大版本」升級:型別要與 .node-version 的 Node 22 一致,小版本與修補照常自動升級", () => {
    const npm = config.updates.find((u) => u["package-ecosystem"] === "npm");
    const rule = (npm?.ignore ?? []).find((i) => i["dependency-name"] === "@types/node");
    expect(rule?.["update-types"]).toEqual(["version-update:semver-major"]);
    // 與其他三個不同:那三個是「不開任何版本升級 PR」(三種 update-types 全列),@types/node 只擋大版本
    for (const other of (npm?.ignore ?? []).filter((i) => i["dependency-name"] !== "@types/node")) expect(other["update-types"]).toHaveLength(3);
    // 前提:目前鎖定的 @types/node 主版本 = .node-version 的主版本
    const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../package.json"), "utf8")) as { devDependencies: Record<string, string> };
    const nodeMajor = readFileSync(resolve(import.meta.dirname, "../../.node-version"), "utf8").trim().split(".")[0];
    expect(pkg.devDependencies["@types/node"]!.split(".")[0]).toBe(nodeMajor);
  });
});
