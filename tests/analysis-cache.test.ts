// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import v8 from "node:v8";

import { describe, expect, it } from "vitest";

import type { IComponentDependencies } from "../utils";
import {
  type CachedComponentAnalysis,
  getComponentAnalysisCachePath,
  loadComponentAnalysisCache,
  saveComponentAnalysisCache,
} from "../plugin/analysis-cache";

function createDependencies(filePath: string): IComponentDependencies {
  return {
    filePath,
    childrenComponentSet: new Set(["ChildOne", "ChildTwo"]),
    usedComponentSet: new Set(["ChildOne", "ChildTwo", "ChildThree"]),
    dataTestIdSet: new Set([
      {
        selectorValue: {
          formatted: "Page-Save-button",
          patternKind: "static",
          templateVariables: [],
        },
      },
    ]),
    methodsContent: "    async clickSave() {}\n",
    generatedMethods: new Map([["clickSave", { parameters: [] }]]),
    isView: true,
  };
}

function createEntry(filePath: string): CachedComponentAnalysis {
  return {
    componentName: "Page",
    mtimeMs: 1_700_000_000_000,
    size: 321,
    dependencies: createDependencies(filePath),
  };
}

function createCachePath(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-analysis-cache-"));
  return getComponentAnalysisCachePath(root);
}

describe("component analysis cache", () => {
  it("round-trips sets, maps and nested data", () => {
    const cachePath = createCachePath();
    const projectRoot = path.dirname(path.dirname(path.dirname(path.dirname(cachePath))));
    const filePath = path.join(projectRoot, "src/views/Page.vue");

    saveComponentAnalysisCache(cachePath, projectRoot, new Map([[filePath, createEntry(filePath)]]));
    const loaded = loadComponentAnalysisCache(cachePath, projectRoot);

    expect(loaded?.size).toBe(1);
    const entry = loaded!.get(filePath)!;
    expect(entry.componentName).toBe("Page");
    expect(entry.dependencies.childrenComponentSet).toEqual(new Set(["ChildOne", "ChildTwo"]));
    expect(entry.dependencies.generatedMethods?.get("clickSave")).toEqual({ parameters: [] });
    expect(entry.dependencies.methodsContent).toContain("clickSave");
  })

  it("returns null when no cache file exists", () => {
    const cachePath = createCachePath();
    expect(loadComponentAnalysisCache(cachePath, path.dirname(cachePath))).toBeNull()
  })

  it("discards a cache written for another project or version", () => {
    const cachePath = createCachePath();
    fs.mkdirSync(path.dirname(cachePath), { recursive: true })

    fs.writeFileSync(cachePath, v8.serialize({ version: 999, projectRoot: "/other", entries: [] }))
    expect(loadComponentAnalysisCache(cachePath, "/other")).toBeNull()
    expect(fs.existsSync(cachePath)).toBe(false)

    const projectRoot = "/project"
    fs.writeFileSync(cachePath, v8.serialize({ version: 1, projectRoot: "/project", entries: [] }))
    expect(loadComponentAnalysisCache(cachePath, path.join(projectRoot, "nested"))).toBeNull()
    expect(fs.existsSync(cachePath)).toBe(false)
  })
})
