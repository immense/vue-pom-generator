// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import v8 from "node:v8";

import { describe, expect, it, vi } from "vitest";

import type { IComponentDependencies } from "../utils";
import {
  type CachedComponentAnalysis,
  getComponentAnalysisCachePath,
  loadComponentAnalysisCache,
  saveComponentAnalysisCache,
} from "../plugin/analysis-cache";

const EMPTY_FINGERPRINT = "";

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

function createProjectRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-analysis-cache-"));
}

describe("component analysis cache", () => {
  it("round-trips sets, maps and nested data", () => {
    const projectRoot = createProjectRoot();
    const cachePath = getComponentAnalysisCachePath(projectRoot);
    const filePath = path.join(projectRoot, "src/views/Page.vue");
    const warn = vi.fn();

    saveComponentAnalysisCache(cachePath, projectRoot, EMPTY_FINGERPRINT, new Map([[filePath, createEntry(filePath)]]), warn);
    const loaded = loadComponentAnalysisCache(cachePath, projectRoot, EMPTY_FINGERPRINT, warn);

    expect(warn).not.toHaveBeenCalled();
    expect(loaded?.size).toBe(1);
    const entry = loaded!.get(filePath)!;
    expect(entry.componentName).toBe("Page");
    expect(entry.dependencies.childrenComponentSet).toEqual(new Set(["ChildOne", "ChildTwo"]));
    expect(entry.dependencies.generatedMethods?.get("clickSave")).toEqual({ parameters: [] });
    expect(entry.dependencies.methodsContent).toContain("clickSave");
  })

  it("returns null when no cache file exists", () => {
    const projectRoot = createProjectRoot();
    const cachePath = getComponentAnalysisCachePath(projectRoot);
    const warn = vi.fn();

    expect(loadComponentAnalysisCache(cachePath, projectRoot, EMPTY_FINGERPRINT, warn)).toBeNull()
    expect(warn).not.toHaveBeenCalled();
  })

  it("discards a cache written for another project or version", () => {
    const projectRoot = createProjectRoot();
    const cachePath = getComponentAnalysisCachePath(projectRoot);
    const warn = vi.fn();
    fs.mkdirSync(path.dirname(cachePath), { recursive: true })

    fs.writeFileSync(cachePath, v8.serialize({ version: 999, projectRoot, wrapperFingerprint: EMPTY_FINGERPRINT, entries: [] }))
    expect(loadComponentAnalysisCache(cachePath, projectRoot, EMPTY_FINGERPRINT, warn)).toBeNull()
    expect(fs.existsSync(cachePath)).toBe(false)

    const otherProjectRoot = path.join(projectRoot, "other-project")
    fs.writeFileSync(cachePath, v8.serialize({
      version: 2,
      projectRoot: otherProjectRoot,
      wrapperFingerprint: EMPTY_FINGERPRINT,
      entries: [],
    }))
    expect(loadComponentAnalysisCache(cachePath, projectRoot, EMPTY_FINGERPRINT, warn)).toBeNull()
    expect(fs.existsSync(cachePath)).toBe(false)
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it("discards a cache whose wrapper fingerprint changed", () => {
    const projectRoot = createProjectRoot();
    const cachePath = getComponentAnalysisCachePath(projectRoot);
    const filePath = path.join(projectRoot, "src/views/Page.vue");
    const warn = vi.fn();

    saveComponentAnalysisCache(cachePath, projectRoot, "shared/Button.vue:1:2", new Map([[filePath, createEntry(filePath)]]), warn)
    expect(loadComponentAnalysisCache(cachePath, projectRoot, "shared/Button.vue:3:2", warn)).toBeNull()
    expect(fs.existsSync(cachePath)).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it("discards an unreadable cache file instead of throwing", () => {
    const projectRoot = createProjectRoot();
    const cachePath = getComponentAnalysisCachePath(projectRoot);
    const warn = vi.fn();
    fs.mkdirSync(path.dirname(cachePath), { recursive: true })
    fs.writeFileSync(cachePath, "not a v8 snapshot")

    expect(loadComponentAnalysisCache(cachePath, projectRoot, EMPTY_FINGERPRINT, warn)).toBeNull()
    expect(fs.existsSync(cachePath)).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it("reports a write failure without throwing and leaves no temporary file", () => {
    const projectRoot = createProjectRoot();
    const cachePath = getComponentAnalysisCachePath(projectRoot);
    const filePath = path.join(projectRoot, "src/views/Page.vue");
    const warn = vi.fn();
    // A directory where the cache file belongs makes the final rename fail.
    fs.mkdirSync(cachePath, { recursive: true })

    expect(() => {
      saveComponentAnalysisCache(cachePath, projectRoot, EMPTY_FINGERPRINT, new Map([[filePath, createEntry(filePath)]]), warn)
    }).not.toThrow()

    expect(warn).toHaveBeenCalledTimes(1)
    expect(fs.readdirSync(path.dirname(cachePath))).toEqual([path.basename(cachePath)])
  })
})
