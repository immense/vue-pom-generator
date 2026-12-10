import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { getVuePomGeneratorCachePath } from "./analysis-cache";
import { generatedOutputsAreCurrent } from "./generated-outputs";
import { VUE_POM_GENERATOR_VERSION } from "./generator-version";
import { isPathWithinDir, walkFilesRecursive } from "./path-utils";

const CACHE_VERSION = 1;
interface GenerationCacheFile {
  version: number;
  projectRoot: string;
  fingerprint: string;
  outputDirs: string[];
}

export interface GenerationCacheInput {
  projectRoot: string;
  /** Directories whose `.vue` files make up the component hierarchy. */
  sourceDirs: string[];
  /** Directories that may hold wrapper SFCs outside `sourceDirs`. */
  wrapperSearchRoots: string[];
  /** Serialized resolved options that change the emitted files, including the consumer's Vue plugin options. */
  inputs: string;
  /** Individual files outside the scanned directories that the output depends on. */
  extraFiles: string[];
  /** Directories whose complete contents change the emitted imports. */
  extraDirs: string[];
  /** Directories that receive generated files, each with an output manifest. */
  outputDirs: string[];
}

export type GenerationCacheState =
  | { current: true }
  | { current: false; reason: "no-cache" | "inputs-changed" | "outputs-missing-or-changed" };

// Separate configs in one checkout (an app and a component-test config, for example) write
// different outputs and must not invalidate each other's record, so the serialized options
// select the cache file.
export function getGenerationCachePath(projectRoot: string, inputs: string): string {
  const digest = createHash("sha256").update(inputs).digest("hex").slice(0, 12);
  return getVuePomGeneratorCachePath(projectRoot, `generation-v${CACHE_VERSION}-${digest}.json`);
}

/**
 * Serialize the resolved options that change the emitted files. Functions and regular
 * expressions appear by source, because both change compilation but JSON would drop them.
 */
export function serializeGenerationInputs(value: object): string {
  const seen = new WeakSet<object>();
  const replacer = <T>(_key: string, item: T): T | string => {
    if (typeof item === "function")
      return `fn:${item.toString()}`;
    if (item instanceof RegExp)
      return `re:${item.source}/${item.flags}`;
    if (item !== null && typeof item === "object") {
      if (seen.has(item))
        return "[circular]";
      seen.add(item);
    }
    return item;
  };
  return JSON.stringify(value, replacer) ?? "undefined";
}

function describeFile(filePath: string, projectRoot: string, warn: (message: string) => void): string {
  // eslint-disable-next-line no-restricted-syntax -- Normalize filesystem separators for a portable fingerprint, not source-code parsing.
  const relative = path.relative(projectRoot, filePath).split(path.sep).join("/");
  let content: Uint8Array;
  try {
    content = fs.readFileSync(filePath);
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warn(`[vue-pom-generator] Could not read ${relative} while fingerprinting the generation inputs (${message}).`);
    return `${relative}:unreadable`;
  }
  // Content, not mtime and size: a file restored or copied with its timestamps preserved,
  // or rewritten with the same byte length, must still invalidate the recorded generation.
  return `${relative}:${createHash("sha256").update(content).digest("hex")}`;
}

/**
 * Everything the emitted files depend on: the scanned SFCs, wrapper SFCs outside them,
 * custom POM sources, the router entry, every resolved option, and the generator version
 * (so upgrading the package regenerates instead of keeping stale output).
 */
export function computeGenerationFingerprint(input: GenerationCacheInput, warn: (message: string) => void): string {
  const parts: string[] = [
    `version=${VUE_POM_GENERATOR_VERSION}`,
    `inputs=${input.inputs}`,
    `sourceDirs=${JSON.stringify(input.sourceDirs)}`,
    `wrapperSearchRoots=${JSON.stringify(input.wrapperSearchRoots)}`,
  ];

  const sourceRoots = input.sourceDirs.map(dir => path.resolve(input.projectRoot, dir));
  for (const filePath of sourceRoots.flatMap(root => walkFilesRecursive(root, name => name.endsWith(".vue")))) {
    parts.push(`source=${describeFile(filePath, input.projectRoot, warn)}`);
  }

  for (const wrapperRoot of input.wrapperSearchRoots) {
    const root = path.resolve(input.projectRoot, wrapperRoot);
    if (!fs.existsSync(root))
      continue;
    for (const filePath of walkFilesRecursive(root, name => name.endsWith(".vue"))) {
      if (sourceRoots.some(sourceRoot => isPathWithinDir(filePath, sourceRoot)))
        continue;
      parts.push(`wrapper=${describeFile(filePath, input.projectRoot, warn)}`);
    }
  }

  for (const filePath of input.extraFiles) {
    parts.push(`file=${describeFile(path.resolve(input.projectRoot, filePath), input.projectRoot, warn)}`);
  }

  for (const dir of input.extraDirs) {
    const root = path.resolve(input.projectRoot, dir);
    if (!fs.existsSync(root))
      continue;
    for (const filePath of walkFilesRecursive(root)) {
      parts.push(`dir=${describeFile(filePath, input.projectRoot, warn)}`);
    }
  }

  return createHash("sha256").update(parts.sort().join("\n")).digest("hex");
}

function normalizeOutputDirs(input: GenerationCacheInput): string[] {
  return input.outputDirs.map(dir => path.resolve(input.projectRoot, dir)).sort();
}

function readGenerationCache(cachePath: string, projectRoot: string, warn: (message: string) => void): GenerationCacheFile | null {
  if (!fs.existsSync(cachePath))
    return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8")) as Partial<GenerationCacheFile> | null;
    if (!parsed || parsed.version !== CACHE_VERSION || parsed.projectRoot !== projectRoot
      || typeof parsed.fingerprint !== "string" || !Array.isArray(parsed.outputDirs)) {
      return null;
    }
    return parsed as GenerationCacheFile;
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warn(`[vue-pom-generator] Ignoring the generation cache at ${cachePath} because it could not be read (${message}).`);
    return null;
  }
}

/**
 * Says whether the previous one-shot generation recorded this exact fingerprint and every file
 * it wrote is still on disk unchanged, so running it again would write the same bytes. A stale
 * state carries the check that failed so the caller can explain why it regenerates.
 */
export function getGenerationCacheState(
  input: GenerationCacheInput,
  fingerprint: string,
  warn: (message: string) => void,
): GenerationCacheState {
  const projectRoot = path.resolve(input.projectRoot);
  const cached = readGenerationCache(getGenerationCachePath(projectRoot, input.inputs), projectRoot, warn);
  if (!cached)
    return { current: false, reason: "no-cache" };

  const outputDirs = normalizeOutputDirs(input);
  if (cached.outputDirs.length !== outputDirs.length || cached.outputDirs.some((dir, index) => dir !== outputDirs[index]))
    return { current: false, reason: "inputs-changed" };

  if (cached.fingerprint !== fingerprint)
    return { current: false, reason: "inputs-changed" };

  return outputDirs.every(dir => generatedOutputsAreCurrent(dir, warn))
    ? { current: true }
    : { current: false, reason: "outputs-missing-or-changed" };
}

/** Record a completed generation. `fingerprint` must be the value computed from the inputs the build read. */
export function recordGenerationFingerprint(input: GenerationCacheInput, fingerprint: string, warn: (message: string) => void): void {
  const projectRoot = path.resolve(input.projectRoot);
  const cachePath = getGenerationCachePath(projectRoot, input.inputs);
  const file: GenerationCacheFile = {
    version: CACHE_VERSION,
    projectRoot,
    fingerprint,
    outputDirs: normalizeOutputDirs(input),
  };
  // Write to a temporary file and rename it, so a crash during the write or a second process
  // reading at the same time never sees a half-written record.
  const temporaryPath = `${cachePath}.${randomUUID()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(temporaryPath, `${JSON.stringify(file, null, 2)}\n`, { flag: "wx" });
    fs.renameSync(temporaryPath, cachePath);
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warn(`[vue-pom-generator] Could not record the generation cache at ${cachePath}: ${message}`);
  }
  finally {
    if (fs.existsSync(temporaryPath))
      fs.unlinkSync(temporaryPath);
  }
}
