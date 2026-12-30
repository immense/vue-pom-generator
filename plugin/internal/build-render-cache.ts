import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import v8 from "node:v8";

import {
  TypeScriptRenderCache,
  type PersistedTypeScriptRenderCacheEntry,
} from "../../typescript-codegen";
import type { VuePomGeneratorLogger } from "../logger";

const CACHE_VERSION = 1;
const runtime = "bun" in process.versions ? "bun" : "node";
const cacheFileName = `rendered-poms-v1-${runtime}.bin`;

interface BuildRenderCacheFile {
  version: number;
  projectRoot: string;
  entries: Array<[string, PersistedTypeScriptRenderCacheEntry]>;
}

export interface BuildRenderCache {
  cache: TypeScriptRenderCache;
  save: () => void;
}

function removeFile(filePath: string, warn: (message: string) => void): void {
  try {
    fs.rmSync(filePath, { force: true });
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warn(`[vue-pom-generator] Could not remove the rendered POM cache file at ${filePath}: ${message}`);
  }
}

function readSnapshot(
  cachePath: string,
  projectRoot: string,
  warn: (message: string) => void,
): Array<[string, PersistedTypeScriptRenderCacheEntry]> | undefined {
  if (!fs.existsSync(cachePath)) return undefined;
  let parsed: Partial<BuildRenderCacheFile> | null;
  try {
    parsed = v8.deserialize(fs.readFileSync(cachePath)) as Partial<BuildRenderCacheFile> | null;
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warn(`[vue-pom-generator] Ignoring unreadable rendered POM cache at ${cachePath}: ${message}`);
    return undefined;
  }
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
  const cacheDirectory = path.join(resolvedProjectRoot, "node_modules", ".cache", "vue-pom-generator");
  const cachePath = path.join(cacheDirectory, cacheFileName);
  const warn = (message: string) => logger.warn(message);
  const cache = new TypeScriptRenderCache({
    hashCode: input => crypto.createHash("sha256").update(input).digest("hex"),
    snapshot: readSnapshot(cachePath, resolvedProjectRoot, warn),
  });
  return {
    cache,
    save() {
      const temporaryPath = `${cachePath}.${process.pid}.tmp`;
      try {
        fs.mkdirSync(cacheDirectory, { recursive: true });
        const payload: BuildRenderCacheFile = {
          version: CACHE_VERSION,
          projectRoot: resolvedProjectRoot,
          entries: cache.snapshot(),
        };
        fs.writeFileSync(temporaryPath, v8.serialize(payload));
        fs.renameSync(temporaryPath, cachePath);
      }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        warn(`[vue-pom-generator] Could not write the rendered POM cache to ${cachePath}: ${message}`);
      }
      finally {
        removeFile(temporaryPath, warn);
      }
    },
  };
}
