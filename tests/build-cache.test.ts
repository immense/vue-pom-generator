// @vitest-environment node
import fs from "node:fs";
import path from "node:path";
import v8 from "node:v8";

import { describe, expect, it, vi } from "vitest";

import {
  getBuildComponentAnalysisCachePath,
  loadBuildComponentAnalysisCache,
  saveBuildComponentAnalysisCache,
} from "../plugin/internal/build-analysis-cache";
import { openBuildRenderCache } from "../plugin/internal/build-render-cache";
import {
  computeRouterCacheFingerprint,
  loadRouterIntrospectionCache,
  saveRouterIntrospectionCache,
} from "../plugin/internal/build-router-cache";
import type { VuePomGeneratorLogger } from "../plugin/logger";
import { createComponentDependencies } from "./helpers/component-dependencies";
import { makeTempRoot } from "./helpers/tmp-project";

function createLogger(): VuePomGeneratorLogger {
  return {
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
  };
}

describe("build render cache", () => {
  it("reuses rendered content across processes and invalidates changed inputs", () => {
    const projectRoot = makeTempRoot("vue-pom-build-cache-");
    try {
      const logger = createLogger();
      const first = openBuildRenderCache(projectRoot, logger);
      expect(first.cache.render("/out/A.g.ts", "input-1", () => "rendered-1")).toBe("rendered-1");
      first.cache.render("/out/Removed.g.ts", "removed", () => "removed");
      first.cache.retain(new Set(["/out/A.g.ts"]));
      first.save();

      const second = openBuildRenderCache(projectRoot, logger);
      const buildUnchanged = vi.fn(() => "unexpected");
      expect(second.cache.render("/out/A.g.ts", "input-1", buildUnchanged)).toBe("rendered-1");
      expect(buildUnchanged).not.toHaveBeenCalled();
      expect(second.cache.render("/out/Removed.g.ts", "removed", () => "rendered-again")).toBe("rendered-again");
      expect(second.cache.render("/out/A.g.ts", "input-2", () => "rendered-2")).toBe("rendered-2");
      expect(logger.warn).not.toHaveBeenCalled();
    }
    finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});

describe("build component analysis cache", () => {
  it("round-trips dependency maps and negative entries for skipped files", () => {
    const projectRoot = makeTempRoot("vue-pom-build-cache-");
    try {
      const cachePath = getBuildComponentAnalysisCachePath(projectRoot);
      const pagePath = path.join(projectRoot, "src/views/Page.vue");
      const skippedPath = path.join(projectRoot, "src/components/Skipped.vue");
      const warn = vi.fn();
      const entries = new Map([
        [pagePath, {
          componentName: "Page",
          mtimeMs: 1000,
          size: 123,
          dependencies: createComponentDependencies(pagePath),
          elementMetadata: new Map([["Page-Save-button", { testId: "Page-Save-button", tag: "button", tagType: 1 }]]),
          crossFileKeyBindings: [["ChildPanel", "subject"] as [string, string]],
        }],
        [skippedPath, {
          componentName: "Skipped",
          mtimeMs: 2000,
          size: 45,
          dependencies: null,
          elementMetadata: null,
          crossFileKeyBindings: [],
        }],
      ]);

      saveBuildComponentAnalysisCache(cachePath, projectRoot, "fingerprint", entries, warn);
      const loaded = loadBuildComponentAnalysisCache(cachePath, projectRoot, "fingerprint", warn);

      expect(warn).not.toHaveBeenCalled();
      expect(loaded?.size).toBe(2);
      expect(loaded?.get(pagePath)?.dependencies?.childrenComponentSet).toEqual(new Set(["ChildOne", "ChildTwo"]));
      expect(loaded?.get(pagePath)?.crossFileKeyBindings).toEqual([["ChildPanel", "subject"]]);
      expect(loaded?.get(skippedPath)?.dependencies).toBeNull();
    }
    finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("discards the cache when its fingerprint changes", () => {
    const projectRoot = makeTempRoot("vue-pom-build-cache-");
    try {
      const cachePath = getBuildComponentAnalysisCachePath(projectRoot);
      const warn = vi.fn();
      saveBuildComponentAnalysisCache(cachePath, projectRoot, "first", new Map(), warn);

      expect(loadBuildComponentAnalysisCache(cachePath, projectRoot, "second", warn)).toBeNull();
      expect(fs.existsSync(cachePath)).toBe(false);
      expect(warn).toHaveBeenCalled();
    }
    finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});

describe("router introspection cache", () => {
  const routerInput = (projectRoot: string) => ({
    projectRoot,
    routerEntry: path.join(projectRoot, "src/router.ts"),
    routerType: "vue-router" as const,
    moduleShims: undefined,
    collectComponentFiles: false,
    pageDirs: [path.join(projectRoot, "src/views")],
    sourceDirs: ["src/views", "src/components"],
    viewsDirAbs: path.join(projectRoot, "src/views"),
    componentNaming: {
      projectRoot,
      viewsDirAbs: path.join(projectRoot, "src/views"),
      sourceDirs: ["src/views", "src/components"],
    },
  });

  it("round-trips route maps and entries", () => {
    const projectRoot = makeTempRoot("vue-pom-build-cache-");
    try {
      fs.mkdirSync(path.join(projectRoot, "src"), { recursive: true });
      fs.writeFileSync(path.join(projectRoot, "src/router.ts"), "export const routes = [];\n");
      const logger = createLogger();
      const fingerprint = computeRouterCacheFingerprint(routerInput(projectRoot));
      const result = {
        routeNameMap: new Map([["Home", "HomePage"]]),
        routePathMap: new Map([["/", "HomePage"]]),
        routeMetaEntries: [{
          componentName: "HomePage",
          name: "Home",
          path: "/",
          pathTemplate: "/",
          params: [],
          query: [],
        }],
      };

      saveRouterIntrospectionCache(projectRoot, fingerprint, result, logger);
      const loaded = loadRouterIntrospectionCache(projectRoot, fingerprint, logger);

      expect(logger.warn).not.toHaveBeenCalled();
      expect(loaded?.routeNameMap).toEqual(result.routeNameMap);
      expect(loaded?.routePathMap).toEqual(result.routePathMap);
      expect(loaded?.routeMetaEntries).toEqual(result.routeMetaEntries);
    }
    finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("warns when the cached file format is not recognised", () => {
    const projectRoot = makeTempRoot("vue-pom-build-cache-");
    try {
      fs.mkdirSync(path.join(projectRoot, "src"), { recursive: true });
      fs.writeFileSync(path.join(projectRoot, "src/router.ts"), "export const routes = [];\n");
      const fingerprint = computeRouterCacheFingerprint(routerInput(projectRoot));
      saveRouterIntrospectionCache(projectRoot, fingerprint, {
        routeNameMap: new Map(),
        routePathMap: new Map(),
        routeMetaEntries: [],
      }, createLogger());

      const cacheDirectory = path.join(projectRoot, "node_modules", ".cache", "vue-pom-generator");
      const cacheFileName = fs.readdirSync(cacheDirectory)[0]!;
      fs.writeFileSync(path.join(cacheDirectory, cacheFileName), v8.serialize({ version: 999 }));

      const logger = createLogger();
      expect(loadRouterIntrospectionCache(projectRoot, fingerprint, logger)).toBeNull();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("format is not recognised"));
    }
    finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("changes fingerprint when a .vue page is added to a page directory", () => {
    const projectRoot = makeTempRoot("vue-pom-build-cache-");
    try {
      fs.mkdirSync(path.join(projectRoot, "src"), { recursive: true });
      fs.writeFileSync(path.join(projectRoot, "src/router.ts"), "export const routes = [];\n");
      const initial = computeRouterCacheFingerprint(routerInput(projectRoot));

      fs.mkdirSync(path.join(projectRoot, "src/views"), { recursive: true });
      fs.writeFileSync(path.join(projectRoot, "src/views/NewPage.vue"), "<template><div /></template>\n");

      expect(computeRouterCacheFingerprint(routerInput(projectRoot))).not.toBe(initial);
    }
    finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("warns when a router fingerprint directory cannot be read", () => {
    const projectRoot = makeTempRoot("vue-pom-build-cache-");
    try {
      fs.mkdirSync(path.join(projectRoot, "src"), { recursive: true });
      fs.writeFileSync(path.join(projectRoot, "src/router.ts"), "export const routes = [];\n");
      const originalReaddirSync = fs.readdirSync;
      const readdirSpy = vi.spyOn(fs, "readdirSync").mockImplementation(((directory: fs.PathLike, options: object) => {
        if (path.resolve(String(directory)) === path.join(projectRoot, "src/components")) {
          throw Object.assign(new Error("permission denied"), { code: "EACCES" });
        }
        return originalReaddirSync(directory, options as fs.ObjectEncodingOptions & { withFileTypes: true });
      }) as typeof fs.readdirSync);
      try {
        const warn = vi.fn();
        const fingerprint = computeRouterCacheFingerprint(routerInput(projectRoot), warn);
        expect(fingerprint).toHaveLength(64);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("Could not read directory"));
      }
      finally {
        readdirSpy.mockRestore();
      }
    }
    finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("changes fingerprint when router source changes but ignores declarations and tests", () => {
    const projectRoot = makeTempRoot("vue-pom-build-cache-");
    try {
      fs.mkdirSync(path.join(projectRoot, "src"), { recursive: true });
      const routerPath = path.join(projectRoot, "src/router.ts");
      fs.writeFileSync(routerPath, "export const routes = [];\n");
      const initial = computeRouterCacheFingerprint(routerInput(projectRoot));

      fs.writeFileSync(path.join(projectRoot, "components.d.ts"), "declare module 'vue' {}\n");
      fs.mkdirSync(path.join(projectRoot, "tests"), { recursive: true });
      fs.writeFileSync(path.join(projectRoot, "tests/example.spec.ts"), "export const test = 1;\n");
      expect(computeRouterCacheFingerprint(routerInput(projectRoot))).toBe(initial);

      fs.writeFileSync(routerPath, "export const routes = [{ path: '/' }];\n");
      expect(computeRouterCacheFingerprint(routerInput(projectRoot))).not.toBe(initial);
      expect(loadRouterIntrospectionCache(projectRoot, initial, createLogger())).toBeNull();
    }
    finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});
