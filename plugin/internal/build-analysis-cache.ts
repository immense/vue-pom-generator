import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import v8 from "node:v8";

import type { ElementMetadata } from "../../metadata-collector";
import type { IComponentDependencies } from "../../utils";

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
}

interface CacheFile {
  version: number;
  projectRoot: string;
  fingerprint: string;
  entries: Array<[string, CachedBuildComponentAnalysis]>;
}

const CACHE_VERSION = 2;
const runtime = "bun" in process.versions ? "bun" : "node";
const cacheFileName = `build-component-analysis-v${CACHE_VERSION}-${runtime}.bin`;

export function getBuildComponentAnalysisCachePath(projectRoot: string): string {
  return path.join(projectRoot, "node_modules", ".cache", "vue-pom-generator", cacheFileName);
}

function removeFile(filePath: string, warn: (message: string) => void): void {
  try {
    fs.rmSync(filePath, { force: true });
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warn(`[vue-pom-generator] Could not remove the build component analysis cache file at ${filePath}: ${message}`);
  }
}

function discardCache(cachePath: string, warn: (message: string) => void, reason: string): null {
  removeFile(cachePath, warn);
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
  if (!fs.existsSync(cachePath)) return null;

  let parsed: Partial<CacheFile> | null;
  try {
    parsed = v8.deserialize(fs.readFileSync(cachePath)) as Partial<CacheFile> | null;
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return discardCache(cachePath, warn, `it could not be read (${message})`);
  }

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
  const temporaryPath = `${cachePath}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const payload: CacheFile = {
      version: CACHE_VERSION,
      projectRoot: path.resolve(projectRoot),
      fingerprint,
      entries: [...entries.entries()],
    };
    fs.writeFileSync(temporaryPath, v8.serialize(payload));
    fs.renameSync(temporaryPath, cachePath);
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warn(`[vue-pom-generator] Could not write the build component analysis cache to ${cachePath}: ${message}`);
  }
  finally {
    removeFile(temporaryPath, warn);
  }
}
