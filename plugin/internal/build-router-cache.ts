import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { RouterIntrospectionResult } from "../../router-introspection";
import { isSkippedVueWalkDirectory } from "../fs-utils";
import type { VuePomGeneratorLogger } from "../logger";
import type { ResolvedGenerationSupportOptions } from "../resolved-generation-options";
import { getCacheFileName, getCacheFilePath, readCacheFile, writeCacheFile } from "./cache-file";

const CACHE_VERSION = 1;
const cacheFileName = getCacheFileName("router-introspection", CACHE_VERSION);
const cacheLabel = "router introspection cache";

interface RouterCacheFile {
  version: number;
  projectRoot: string;
  fingerprint: string;
  routeNameMap: Array<[string, string]>;
  routePathMap: Array<[string, string]>;
  routeMetaEntries: RouterIntrospectionResult["routeMetaEntries"];
}

interface RouterCacheFingerprintInput {
  projectRoot: string;
  routerEntry: string | undefined;
  routerType: ResolvedGenerationSupportOptions["routerType"];
  routerModuleShims: ResolvedGenerationSupportOptions["routerModuleShims"];
  componentGraph: boolean;
  pageDirs: string[];
  sourceDirs: string[];
  viewsDirAbs: string;
  componentNaming: {
    projectRoot: string;
    viewsDirAbs: string;
    sourceDirs: string[];
  };
}

const ignoredFingerprintDirectories = new Set([
  "coverage",
  ".nuxt",
  ".cache",
  "tests",
  "test",
  "test-results",
  "playwright",
  "__generated__",
  "buildUtils",
]);

const fingerprintExtensions = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

function isMissingPathError(error: Error): boolean {
  const code = "code" in error ? String(error.code) : undefined;
  return code === "ENOENT" || code === "ENOTDIR";
}

function collectFingerprintFiles(
  projectRoot: string,
  extraRoots: string[],
  warn?: (message: string) => void,
): Array<[string, number, number]> {
  const files = new Map<string, [string, number, number]>();
  const roots = [...new Set([projectRoot, ...extraRoots].map(root => path.resolve(root)))];
  const visited = new Set<string>();
  for (const root of roots) {
    const stack = [root];
    while (stack.length) {
      const directory = stack.pop()!;
      const normalizedDirectory = path.resolve(directory);
      if (visited.has(normalizedDirectory))
        continue;
      visited.add(normalizedDirectory);
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(directory, { withFileTypes: true });
      }
      catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        if (!isMissingPathError(failure)) {
          warn?.(`[vue-pom-generator] Could not read directory ${directory} while fingerprinting the router cache: ${failure.message}`);
        }
        continue;
      }
      for (const entry of entries) {
        const fullPath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          if (
            isSkippedVueWalkDirectory(entry.name)
            || ignoredFingerprintDirectories.has(entry.name)
          ) {
            continue;
          }
          stack.push(fullPath);
          continue;
        }
        if (!entry.isFile())
          continue;
        if (entry.name.endsWith(".d.ts") || !fingerprintExtensions.has(path.extname(entry.name).toLowerCase()))
          continue;
        const stat = fs.statSync(fullPath, { throwIfNoEntry: false });
        if (!stat?.isFile()) {
          warn?.(`[vue-pom-generator] Could not inspect router cache fingerprint file ${fullPath}; it will be skipped.`);
          continue;
        }
        const normalizedPath = path.resolve(fullPath);
        files.set(normalizedPath, [
          path.relative(projectRoot, normalizedPath),
          stat.mtimeMs,
          stat.size,
        ]);
      }
    }
  }
  return [...files.values()].sort((left, right) => left[0].localeCompare(right[0]));
}

type SerializedShim = string[] | Array<[string, string]>;

function serializeShims(shims: RouterCacheFingerprintInput["routerModuleShims"]): Array<[string, SerializedShim]> | null {
  if (!shims) return null;
  return Object.keys(shims).sort().map((key): [string, SerializedShim] => {
    const shim = shims[key];
    if (Array.isArray(shim)) return [key, shim];
    return [key, Object.keys(shim).sort().map((exportName): [string, string] => [exportName, String(shim[exportName])])];
  });
}

export function computeRouterCacheFingerprint(
  input: RouterCacheFingerprintInput,
  warn?: (message: string) => void,
): string {
  const payload = JSON.stringify({
    version: CACHE_VERSION,
    projectRoot: path.resolve(input.projectRoot),
    routerEntry: input.routerEntry ? path.resolve(input.routerEntry) : null,
    routerType: input.routerType,
    routerModuleShims: serializeShims(input.routerModuleShims),
    componentGraph: input.componentGraph,
    pageDirs: input.pageDirs,
    sourceDirs: input.sourceDirs,
    viewsDirAbs: input.viewsDirAbs,
    componentNaming: input.componentNaming,
    files: collectFingerprintFiles(input.projectRoot, [
      ...input.pageDirs,
      ...input.sourceDirs.map(dir => path.resolve(input.projectRoot, dir)),
      path.resolve(input.viewsDirAbs),
    ], warn),
  });
  return crypto.createHash("sha256").update(payload).digest("hex");
}

function getRouterCachePath(projectRoot: string): string {
  return getCacheFilePath(projectRoot, cacheFileName);
}

export function loadRouterIntrospectionCache(
  projectRoot: string,
  fingerprint: string,
  logger: VuePomGeneratorLogger,
): RouterIntrospectionResult | null {
  const cachePath = getRouterCachePath(projectRoot);
  const readResult = readCacheFile<Partial<RouterCacheFile> | null>(cachePath);
  if (readResult.status === "missing") return null;
  if (readResult.status === "unreadable") {
    logger.warn(`[vue-pom-generator] Ignoring unreadable router introspection cache at ${cachePath}: ${readResult.reason}`);
    return null;
  }
  const parsed = readResult.value;
  if (
    !parsed
    || parsed.version !== CACHE_VERSION
    || typeof parsed.projectRoot !== "string"
    || !Array.isArray(parsed.routeNameMap)
    || !Array.isArray(parsed.routePathMap)
    || !Array.isArray(parsed.routeMetaEntries)
  ) {
    logger.warn(`[vue-pom-generator] Ignoring router introspection cache at ${cachePath} because its format is not recognised.`);
    return null;
  }
  if (path.resolve(parsed.projectRoot) !== path.resolve(projectRoot)) {
    logger.warn(`[vue-pom-generator] Ignoring router introspection cache at ${cachePath} because it was written for a different project root.`);
    return null;
  }
  if (parsed.fingerprint !== fingerprint) return null;
  try {
    return {
      routeNameMap: new Map(parsed.routeNameMap),
      routePathMap: new Map(parsed.routePathMap),
      routeMetaEntries: parsed.routeMetaEntries,
    };
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`[vue-pom-generator] Ignoring malformed router introspection cache at ${cachePath}: ${message}`);
    return null;
  }
}

export function saveRouterIntrospectionCache(
  projectRoot: string,
  fingerprint: string,
  result: RouterIntrospectionResult,
  logger: VuePomGeneratorLogger,
): void {
  const cachePath = getRouterCachePath(projectRoot);
  const payload: RouterCacheFile = {
    version: CACHE_VERSION,
    projectRoot: path.resolve(projectRoot),
    fingerprint,
    routeNameMap: [...result.routeNameMap.entries()],
    routePathMap: [...result.routePathMap.entries()],
    routeMetaEntries: result.routeMetaEntries,
  };
  writeCacheFile(cachePath, payload, message => logger.warn(message), cacheLabel);
}
