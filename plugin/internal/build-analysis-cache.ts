import path from "node:path";

import type { ElementMetadata } from "../../metadata-collector";
import type { IComponentDependencies } from "../../utils";
import { getCacheFileName, getCacheFilePath, readCacheFile, removeCacheFile, writeCacheFile } from "./cache-file";

/**
 * Per-file result of compiling one SFC for one-shot generation.
 *
 * `dependencies` is null for files the transform intentionally skips (for example
 * `skipTestIdGenerationInsideComponents`); those files still take part in the cache
 * fingerprint so editing them invalidates the affected cache entry without adding an
 * empty component to the generated output. `elementMetadata` is null for SFCs without
 * a template, matching the maps produced by a full scan.
 */
export interface CachedBuildComponentAnalysis {
  componentName: string;
  mtimeMs: number;
  size: number;
  dependencies: IComponentDependencies | null;
  elementMetadata: Map<string, ElementMetadata> | null;
  crossFileKeyBindings: Array<[string, string]>;
}

interface CacheFile {
  version: number;
  projectRoot: string;
  fingerprint: string;
  entries: Array<[string, CachedBuildComponentAnalysis]>;
}

const CACHE_VERSION = 3;
const cacheFileName = getCacheFileName("build-component-analysis", CACHE_VERSION);
const cacheLabel = "build component analysis cache";

export function getBuildComponentAnalysisCachePath(projectRoot: string): string {
  return getCacheFilePath(projectRoot, cacheFileName);
}

function discardCache(cachePath: string, warn: (message: string) => void, reason: string): null {
  removeCacheFile(cachePath, warn, cacheLabel);
  warn(`[vue-pom-generator] Discarded the build component analysis cache at ${cachePath} because ${reason}.`);
  return null;
}

function describeInvalidAnalysis(analysis: CachedBuildComponentAnalysis | undefined): string | null {
  if (!analysis) return "it holds no analysis";
  if (typeof analysis.componentName !== "string") return "its componentName is not a string";
  if (typeof analysis.mtimeMs !== "number") return "its mtimeMs is not a number";
  if (typeof analysis.size !== "number") return "its size is not a number";
  if (analysis.elementMetadata !== null && !(analysis.elementMetadata instanceof Map))
    return "its elementMetadata is not a map";
  if (!Array.isArray(analysis.crossFileKeyBindings))
    return "its crossFileKeyBindings is not an array";
  for (const binding of analysis.crossFileKeyBindings) {
    if (
      !Array.isArray(binding)
      || binding.length !== 2
      || typeof binding[0] !== "string"
      || typeof binding[1] !== "string"
    ) {
      return "its crossFileKeyBindings contains an invalid entry";
    }
  }
  if (analysis.dependencies === null) return null;
  if (!analysis.dependencies) return "it has no dependencies";
  if (typeof analysis.dependencies.filePath !== "string") return "its dependencies.filePath is not a string";
  return null;
}

export function loadBuildComponentAnalysisCache(
  cachePath: string,
  projectRoot: string,
  fingerprint: string,
  warn: (message: string) => void,
): Map<string, CachedBuildComponentAnalysis> | null {
  const readResult = readCacheFile<Partial<CacheFile> | null>(cachePath);
  if (readResult.status === "missing") return null;
  if (readResult.status === "unreadable")
    return discardCache(cachePath, warn, `it could not be read (${readResult.reason})`);

  const parsed = readResult.value;
  if (
    !parsed
    || parsed.version !== CACHE_VERSION
    || typeof parsed.projectRoot !== "string"
    || !Array.isArray(parsed.entries)
  ) {
    return discardCache(cachePath, warn, "its format is not recognised");
  }
  if (path.resolve(parsed.projectRoot) !== path.resolve(projectRoot)) {
    return discardCache(cachePath, warn, "it was written for a different project root");
  }
  if (parsed.fingerprint !== fingerprint) {
    return discardCache(cachePath, warn, "the files or generator options that shape the analysis changed");
  }

  const entries = new Map<string, CachedBuildComponentAnalysis>();
  for (const [index, entry] of parsed.entries.entries()) {
    if (!Array.isArray(entry) || entry.length !== 2) {
      return discardCache(cachePath, warn, `the entry at index ${index} is not a file path and analysis pair`);
    }
    const [filePath, analysis] = entry;
    if (typeof filePath !== "string") {
      return discardCache(cachePath, warn, `the entry at index ${index} has no file path`);
    }
    const invalidAnalysis = describeInvalidAnalysis(analysis);
    if (invalidAnalysis) {
      return discardCache(cachePath, warn, `the analysis cached for ${filePath} is unusable because ${invalidAnalysis}`);
    }
    entries.set(filePath, analysis);
  }
  return entries;
}

export function saveBuildComponentAnalysisCache(
  cachePath: string,
  projectRoot: string,
  fingerprint: string,
  entries: Map<string, CachedBuildComponentAnalysis>,
  warn: (message: string) => void,
): void {
  const payload: CacheFile = {
    version: CACHE_VERSION,
    projectRoot: path.resolve(projectRoot),
    fingerprint,
    entries: [...entries.entries()],
  };
  writeCacheFile(cachePath, payload, warn, cacheLabel);
}
