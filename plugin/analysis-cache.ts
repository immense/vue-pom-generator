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
  /** Signature of the wrapper files that live outside the scanned source dirs. */
  fingerprint: string;
  entries: Array<[string, CachedComponentAnalysis]>;
}

const CACHE_VERSION = 3;
const cacheDirectoryName = "vue-pom-generator";
const cacheFileName = `component-analysis-v${CACHE_VERSION}.bin`;

/** Path of a cache file this plugin keeps under the project's node_modules. */
export function getVuePomGeneratorCachePath(projectRoot: string, fileName: string): string {
  return path.join(projectRoot, "node_modules", ".cache", cacheDirectoryName, fileName);
}

export function getComponentAnalysisCachePath(projectRoot: string): string {
  return getVuePomGeneratorCachePath(projectRoot, cacheFileName);
}

function removeFile(filePath: string, warn: (message: string) => void): void {
  try {
    fs.rmSync(filePath, { force: true });
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warn(`[vue-pom-generator] Could not remove the component analysis cache file at ${filePath}: ${message}`);
  }
}

function discardCache(cachePath: string, warn: (message: string) => void, reason: string): null {
  removeFile(cachePath, warn);
  warn(`[vue-pom-generator] Discarded the component analysis cache at ${cachePath} because ${reason}.`);
  return null;
}

/**
 * Returns null when the cache cannot be used: no file yet, a file written by another
 * version or project, a wrapper outside the scanned source dirs that changed since the
 * snapshot, or a file that cannot be read at all. The caller then compiles every SFC.
 */
export function loadComponentAnalysisCache(
  cachePath: string,
  projectRoot: string,
  fingerprint: string,
  warn: (message: string) => void,
): Map<string, CachedComponentAnalysis> | null {
  if (!fs.existsSync(cachePath)) {
    return null;
  }

  let parsed: Partial<CacheFile> | null;
  try {
    parsed = v8.deserialize(fs.readFileSync(cachePath)) as Partial<CacheFile> | null;
  }
  catch (error) {
    // A truncated or foreign file is not worth failing startup over; the scan rebuilds it.
    const message = error instanceof Error ? error.message : String(error);
    return discardCache(cachePath, warn, `it could not be read (${message})`);
  }

  if (!parsed || parsed.version !== CACHE_VERSION || typeof parsed.projectRoot !== "string" || !Array.isArray(parsed.entries)) {
    return discardCache(cachePath, warn, "its format is not recognised");
  }
  if (path.resolve(parsed.projectRoot) !== path.resolve(projectRoot)) {
    return discardCache(cachePath, warn, "it was written for a different project root");
  }
  if (parsed.fingerprint !== fingerprint) {
    return discardCache(cachePath, warn, "the files or generator options that shape the analysis changed");
  }

  const entries = new Map<string, CachedComponentAnalysis>();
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

/**
 * Names the first field that does not have the shape the cache expects, so the discard
 * warning points at the file and the field instead of saying only "malformed". The
 * declared types promise these fields, so every check here is a runtime one.
 */
function describeInvalidAnalysis(analysis: CachedComponentAnalysis | undefined): string | null {
  if (!analysis) {
    return "it holds no analysis";
  }
  if (typeof analysis.componentName !== "string") {
    return "its componentName is not a string";
  }
  if (typeof analysis.mtimeMs !== "number") {
    return "its mtimeMs is not a number";
  }
  if (typeof analysis.size !== "number") {
    return "its size is not a number";
  }
  if (!analysis.dependencies) {
    return "it has no dependencies";
  }
  if (typeof analysis.dependencies.filePath !== "string") {
    return "its dependencies.filePath is not a string";
  }
  return null;
}

/**
 * Writes the snapshot for the next start. A failure is reported but not thrown: the
 * analysis that produced these entries already succeeded.
 */
export function saveComponentAnalysisCache(
  cachePath: string,
  projectRoot: string,
  fingerprint: string,
  entries: Map<string, CachedComponentAnalysis>,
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
    warn(`[vue-pom-generator] Could not write the component analysis cache to ${cachePath}: ${message}`);
  }
  finally {
    removeFile(temporaryPath, warn);
  }
}
