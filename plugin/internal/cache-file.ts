import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import v8 from "node:v8";

const cacheRuntime = "bun" in process.versions ? "bun" : "node";

export function getCacheFileName(name: string, version: number): string {
  return `${name}-v${version}-${cacheRuntime}.bin`;
}

export function getCacheFilePath(projectRoot: string, cacheFileName: string): string {
  return path.join(projectRoot, "node_modules", ".cache", "vue-pom-generator", cacheFileName);
}

export function removeCacheFile(
  filePath: string,
  warn: (message: string) => void,
  label: string,
): void {
  try {
    fs.rmSync(filePath, { force: true });
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warn(`[vue-pom-generator] Could not remove the ${label} file at ${filePath}: ${message}`);
  }
}

export type CacheFileReadResult<T> =
  | { status: "missing" }
  | { status: "unreadable"; reason: string }
  | { status: "loaded"; value: T };

export function readCacheFile<T>(cachePath: string): CacheFileReadResult<T> {
  if (!fs.existsSync(cachePath)) return { status: "missing" };
  try {
    return { status: "loaded", value: v8.deserialize(fs.readFileSync(cachePath)) as T };
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: "unreadable", reason: message };
  }
}

export function writeCacheFile<T>(
  cachePath: string,
  payload: T,
  warn: (message: string) => void,
  label: string,
): void {
  const temporaryPath = `${cachePath}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(temporaryPath, v8.serialize(payload));
    fs.renameSync(temporaryPath, cachePath);
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warn(`[vue-pom-generator] Could not write the ${label} to ${cachePath}: ${message}`);
  }
  finally {
    removeCacheFile(temporaryPath, warn, label);
  }
}
