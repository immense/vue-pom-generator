import crypto from "node:crypto";
import path from "node:path";

import {
  TypeScriptRenderCache,
  type PersistedTypeScriptRenderCacheEntry,
} from "../../typescript-codegen";
import type { VuePomGeneratorLogger } from "../logger";
import { getCacheFileName, getCacheFilePath, readCacheFile, writeCacheFile } from "./cache-file";

const CACHE_VERSION = 1;
const cacheFileName = getCacheFileName("rendered-poms", CACHE_VERSION);
const cacheLabel = "rendered POM cache";

interface BuildRenderCacheFile {
  version: number;
  projectRoot: string;
  entries: Array<[string, PersistedTypeScriptRenderCacheEntry]>;
}

export interface BuildRenderCache {
  cache: TypeScriptRenderCache;
  save: () => void;
}

function readSnapshot(
  cachePath: string,
  projectRoot: string,
  warn: (message: string) => void,
): Array<[string, PersistedTypeScriptRenderCacheEntry]> | undefined {
  const readResult = readCacheFile<Partial<BuildRenderCacheFile> | null>(cachePath);
  if (readResult.status === "missing") return undefined;
  if (readResult.status === "unreadable") {
    warn(`[vue-pom-generator] Ignoring unreadable rendered POM cache at ${cachePath}: ${readResult.reason}`);
    return undefined;
  }
  const parsed = readResult.value;
  if (
    !parsed
    || parsed.version !== CACHE_VERSION
    || path.resolve(parsed.projectRoot ?? "") !== path.resolve(projectRoot)
    || !Array.isArray(parsed.entries)
  ) {
    warn(`[vue-pom-generator] Ignoring rendered POM cache at ${cachePath} because its format or project root does not match.`);
    return undefined;
  }
  const entries: Array<[string, PersistedTypeScriptRenderCacheEntry]> = [];
  for (const entry of parsed.entries) {
    if (
      !Array.isArray(entry)
      || entry.length !== 2
      || typeof entry[0] !== "string"
      || typeof entry[1]?.inputHash !== "string"
      || typeof entry[1]?.content !== "string"
    ) {
      warn(`[vue-pom-generator] Ignoring rendered POM cache at ${cachePath} because an entry is malformed.`);
      return undefined;
    }
    entries.push(entry as [string, PersistedTypeScriptRenderCacheEntry]);
  }
  return entries;
}

export function openBuildRenderCache(
  projectRoot: string,
  logger: VuePomGeneratorLogger,
): BuildRenderCache {
  const resolvedProjectRoot = path.resolve(projectRoot);
  const cachePath = getCacheFilePath(resolvedProjectRoot, cacheFileName);
  const warn = (message: string) => logger.warn(message);
  const cache = new TypeScriptRenderCache({
    hashCode: input => crypto.createHash("sha256").update(input).digest("hex"),
    snapshot: readSnapshot(cachePath, resolvedProjectRoot, warn),
  });
  return {
    cache,
    save() {
      const payload: BuildRenderCacheFile = {
        version: CACHE_VERSION,
        projectRoot: resolvedProjectRoot,
        entries: cache.snapshot(),
      };
      writeCacheFile(cachePath, payload, warn, cacheLabel);
    },
  };
}
