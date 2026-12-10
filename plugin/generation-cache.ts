import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { generatedOutputsAreCurrent } from "./generated-outputs";
import { VUE_POM_GENERATOR_VERSION } from "./generator-version";
import type { ResolvedGenerationSupportOptions } from "./resolved-generation-options";

const CACHE_VERSION = 1;
const cacheDirectoryName = "vue-pom-generator";
const cacheFileName = `generation-v${CACHE_VERSION}.json`;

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
  /** Resolved options that change the emitted files. */
  options: Partial<ResolvedGenerationSupportOptions>;
  /** Individual files outside the scanned directories that the output depends on. */
  extraFiles: string[];
  /** Directories whose complete contents change the emitted imports. */
  extraDirs: string[];
  /** Directories that receive generated files, each with an output manifest. */
  outputDirs: string[];
}

export function getGenerationCachePath(projectRoot: string): string {
  return path.join(projectRoot, "node_modules", ".cache", cacheDirectoryName, cacheFileName);
}

function walkFiles(rootDir: string, include: (fileName: string) => boolean): string[] {
  const out: string[] = [];
  const stack: string[] = [rootDir];
  while (stack.length) {
    const dir = stack.pop();
    if (!dir) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    }
    catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist")
          continue;
        stack.push(path.join(dir, entry.name));
        continue;
      }
      if (entry.isFile() && include(entry.name))
        out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

function isWithin(filePath: string, dir: string): boolean {
  const relative = path.relative(path.resolve(dir), path.resolve(filePath));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function describeFile(filePath: string, projectRoot: string): string {
  const stat = fs.statSync(filePath, { throwIfNoEntry: false });
  if (!stat?.isFile())
    return `${filePath}:missing`;
  // eslint-disable-next-line no-restricted-syntax -- Normalize filesystem separators for a portable fingerprint, not source-code parsing.
  const relative = path.relative(projectRoot, filePath).split(path.sep).join("/");
  return `${relative}:${stat.mtimeMs}:${stat.size}`;
}

/**
 * Everything the emitted files depend on: the scanned SFCs, wrapper SFCs outside them,
 * custom POM sources, the router entry, and every resolved option. The generator version
 * is included so upgrading the package regenerates instead of keeping stale output.
 */
export function computeGenerationFingerprint(input: GenerationCacheInput): string {
  const parts: string[] = [
    `version=${VUE_POM_GENERATOR_VERSION}`,
    `options=${JSON.stringify(input.options, (_key, value) => typeof value === "function" ? `fn:${value.toString()}` : value)}`,
  ];

  const sourceRoots = input.sourceDirs.map(dir => path.resolve(input.projectRoot, dir));
  for (const filePath of sourceRoots.flatMap(root => walkFiles(root, name => name.endsWith(".vue")))) {
    parts.push(`source=${describeFile(filePath, input.projectRoot)}`);
  }

  for (const wrapperRoot of input.wrapperSearchRoots) {
    const root = path.resolve(input.projectRoot, wrapperRoot);
    if (!fs.existsSync(root))
      continue;
    for (const filePath of walkFiles(root, name => name.endsWith(".vue"))) {
      if (sourceRoots.some(sourceRoot => isWithin(filePath, sourceRoot)))
        continue;
      parts.push(`wrapper=${describeFile(filePath, input.projectRoot)}`);
    }
  }

  for (const filePath of input.extraFiles) {
    parts.push(`file=${describeFile(path.resolve(input.projectRoot, filePath), input.projectRoot)}`);
  }

  for (const dir of input.extraDirs) {
    const root = path.resolve(input.projectRoot, dir);
    if (!fs.existsSync(root))
      continue;
    for (const filePath of walkFiles(root, () => true)) {
      parts.push(`dir=${describeFile(filePath, input.projectRoot)}`);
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
 * True when the previous one-shot generation recorded this exact fingerprint and every file
 * it wrote is still on disk unchanged, so running it again would write the same bytes.
 */
export function isGenerationCurrent(input: GenerationCacheInput, warn: (message: string) => void): boolean {
  const projectRoot = path.resolve(input.projectRoot);
  const cachePath = getGenerationCachePath(projectRoot);
  const cached = readGenerationCache(cachePath, projectRoot, warn);
  if (!cached)
    return false;

  const outputDirs = normalizeOutputDirs(input);
  if (cached.outputDirs.length !== outputDirs.length || cached.outputDirs.some((dir, index) => dir !== outputDirs[index]))
    return false;

  if (cached.fingerprint !== computeGenerationFingerprint(input))
    return false;

  return outputDirs.every(dir => generatedOutputsAreCurrent(dir, warn));
}

/** Record a completed generation so the next call with identical inputs can be skipped. */
export function recordGenerationFingerprint(input: GenerationCacheInput, warn: (message: string) => void): void {
  const projectRoot = path.resolve(input.projectRoot);
  const cachePath = getGenerationCachePath(projectRoot);
  const file: GenerationCacheFile = {
    version: CACHE_VERSION,
    projectRoot,
    fingerprint: computeGenerationFingerprint(input),
    outputDirs: normalizeOutputDirs(input),
  };
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, `${JSON.stringify(file, null, 2)}\n`);
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warn(`[vue-pom-generator] Could not record the generation cache at ${cachePath}: ${message}`);
  }
}
