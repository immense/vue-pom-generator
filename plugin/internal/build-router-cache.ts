import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import v8 from "node:v8";

import type { RouterIntrospectionResult } from "../../router-introspection";
import { isSkippedVueWalkDirectory } from "../fs-utils";
import type { VuePomGeneratorLogger } from "../logger";
import type { ResolvedGenerationSupportOptions } from "../resolved-generation-options";

const CACHE_VERSION = 1;
const runtime = "bun" in process.versions ? "bun" : "node";
const cacheFileName = `router-introspection-v${CACHE_VERSION}-${runtime}.bin`;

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

function collectFingerprintFiles(
  projectRoot: string,
  extraRoots: string[],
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
      catch {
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
        if (!stat?.isFile())
          continue;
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

export function computeRouterCacheFingerprint(input: RouterCacheFingerprintInput): string {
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
    ]),
  });
  return crypto.createHash("sha256").update(payload).digest("hex");
}

function getRouterCachePath(projectRoot: string): string {
  return path.join(projectRoot, "node_modules", ".cache", "vue-pom-generator", cacheFileName);
}

function removeFile(filePath: string, warn: (message: string) => void): void {
  try {
    fs.rmSync(filePath, { force: true });
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warn(`[vue-pom-generator] Could not remove the router introspection cache file at ${filePath}: ${message}`);
  }
}

export function loadRouterIntrospectionCache(
  projectRoot: string,
  fingerprint: string,
  logger: VuePomGeneratorLogger,
): RouterIntrospectionResult | null {
  const cachePath = getRouterCachePath(projectRoot);
  if (!fs.existsSync(cachePath)) return null;
  let parsed: Partial<RouterCacheFile> | null;
  try {
    parsed = v8.deserialize(fs.readFileSync(cachePath)) as Partial<RouterCacheFile> | null;
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`[vue-pom-generator] Ignoring unreadable router introspection cache at ${cachePath}: ${message}`);
    return null;
  }
  if (
    !parsed
    || parsed.version !== CACHE_VERSION
    || path.resolve(parsed.projectRoot ?? "") !== path.resolve(projectRoot)
    || parsed.fingerprint !== fingerprint
    || !Array.isArray(parsed.routeNameMap)
    || !Array.isArray(parsed.routePathMap)
    || !Array.isArray(parsed.routeMetaEntries)
  ) {
    return null;
  }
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
  const temporaryPath = `${cachePath}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const payload: RouterCacheFile = {
      version: CACHE_VERSION,
      projectRoot: path.resolve(projectRoot),
      fingerprint,
      routeNameMap: [...result.routeNameMap.entries()],
      routePathMap: [...result.routePathMap.entries()],
      routeMetaEntries: result.routeMetaEntries,
    };
    fs.writeFileSync(temporaryPath, v8.serialize(payload));
    fs.renameSync(temporaryPath, cachePath);
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`[vue-pom-generator] Could not write the router introspection cache to ${cachePath}: ${message}`);
  }
  finally {
    removeFile(temporaryPath, message => logger.warn(message));
  }
}
