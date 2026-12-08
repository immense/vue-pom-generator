import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import v8 from "node:v8";

import type { IComponentDependencies } from "../utils";

/**
 * Per-file result of scanning and compiling one SFC.
 *
 * `v8.serialize` is used because the dependencies hold Maps, Sets and the compiler's
 * template literal nodes, which JSON cannot represent faithfully.
 */
export interface CachedComponentAnalysis {
  componentName: string;
  mtimeMs: number;
  size: number;
  dependencies: IComponentDependencies;
}

interface CacheFile {
  version: number;
  projectRoot: string;
  entries: Array<[string, CachedComponentAnalysis]>;
}

const CACHE_VERSION = 1;
const cacheDirectoryName = "vue-pom-generator";
const cacheFileName = `component-analysis-v${CACHE_VERSION}.bin`;

export function getComponentAnalysisCachePath(projectRoot: string): string {
  return path.join(projectRoot, "node_modules", ".cache", cacheDirectoryName, cacheFileName);
}

/** Returns null when no cache exists yet; a cache written by another version is discarded. */
export function loadComponentAnalysisCache(cachePath: string, projectRoot: string): Map<string, CachedComponentAnalysis> | null {
  if (!fs.existsSync(cachePath)) {
    return null;
  }

  const parsed = v8.deserialize(fs.readFileSync(cachePath)) as Partial<CacheFile> | null;
  if (!parsed || parsed.version !== CACHE_VERSION || typeof parsed.projectRoot !== "string" || !Array.isArray(parsed.entries)) {
    fs.rmSync(cachePath, { force: true });
    return null;
  }
  if (path.resolve(parsed.projectRoot) !== path.resolve(projectRoot)) {
    fs.rmSync(cachePath, { force: true });
    return null;
  }

  const entries = new Map<string, CachedComponentAnalysis>();
  for (const entry of parsed.entries) {
    if (!Array.isArray(entry) || entry.length !== 2) {
      throw new Error(`[vue-pom-generator] Invalid component analysis cache entry in ${cachePath}.`);
    }
    entries.set(entry[0], entry[1]);
  }
  return entries;
}

export function saveComponentAnalysisCache(
  cachePath: string,
  projectRoot: string,
  entries: Map<string, CachedComponentAnalysis>,
): void {
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  const payload: CacheFile = {
    version: CACHE_VERSION,
    projectRoot: path.resolve(projectRoot),
    entries: [...entries.entries()],
  };
  const temporaryPath = `${cachePath}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryPath, v8.serialize(payload));
  fs.renameSync(temporaryPath, cachePath);
}
