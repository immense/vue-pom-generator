import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import type { Dirent } from "node:fs";
import path from "node:path";

export interface GeneratedFileOutput {
  filePath: string;
  content: string;
}

const manifestName = ".vue-pom-generator-outputs.json";

interface OutputManifest {
  version: 1;
  files: Record<string, string>;
}

function hash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

const ioConcurrency = 32;

interface PendingOutputWrite {
  filePath: string;
  content: string;
}

async function lstatIfExists(filePath: string) {
  try {
    return await fs.promises.lstat(filePath);
  }
  catch (error) {
    if (error && typeof error === "object" && Reflect.get(error, "code") === "ENOENT")
      return undefined;
    throw error;
  }
}

async function readManifest(filePath: string): Promise<OutputManifest> {
  let raw: string;
  try {
    raw = await fs.promises.readFile(filePath, "utf8");
  }
  catch (error) {
    if (error && typeof error === "object" && Reflect.get(error, "code") === "ENOENT")
      return { version: 1, files: {} };
    throw error;
  }
  const value = JSON.parse(raw) as Partial<OutputManifest> | null;
  if (!value || typeof value !== "object" || !("version" in value) || value.version !== 1
    || !("files" in value) || !value.files || typeof value.files !== "object" || Array.isArray(value.files)) {
    throw new Error(`[vue-pom-generator] Invalid output ownership manifest: ${filePath}`);
  }
  for (const [name, digest] of Object.entries(value.files)) {
    // Sibling VTU/fixture directories use relative paths containing "..". Absolute,
    // non-normalized and directory-only entries are never valid output file names.
    if (!name || path.isAbsolute(name) || path.win32.isAbsolute(name) || name.includes("\\") || name.includes("\0") || path.posix.normalize(name) !== name
      || name === "." || name === ".." || name.endsWith("/..") || name.endsWith("/")
      || path.basename(name) === manifestName || typeof digest !== "string" || digest.length !== 64
      || !Array.from(digest).every(character => "0123456789abcdef".includes(character))) {
      throw new Error(`[vue-pom-generator] Invalid output ownership entry in ${filePath}: ${name}`);
    }
  }
  return value as OutputManifest;
}

async function assertRegularFile(filePath: string) {
  const entry = await lstatIfExists(filePath);
  if (entry && !entry.isFile()) {
    throw new Error(`[vue-pom-generator] Refusing to replace or remove a non-regular output file: ${filePath}`);
  }
  return entry;
}

function getSymlinkCheckDirectories(filePath: string, outDir: string, projectRoot: string): string[] {
  // Check both output branches below their common ancestor. This permits sibling
  // VTU/fixture directories without following a symlink swapped into either tree.
  const relativeOutput = path.relative(projectRoot, outDir);
  let ancestor = relativeOutput === ".." || relativeOutput.startsWith(`..${path.sep}`) || path.isAbsolute(relativeOutput)
    ? path.dirname(outDir)
    : projectRoot;
  const targetDirectory = path.dirname(filePath);
  while (path.relative(ancestor, targetDirectory) === ".."
    || path.relative(ancestor, targetDirectory).startsWith(`..${path.sep}`)
    || path.isAbsolute(path.relative(ancestor, targetDirectory))) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) {
      throw new Error(`[vue-pom-generator] Output must be on the same filesystem volume as its manifest: ${filePath}`);
    }
    ancestor = parent;
  }
  const directories: string[] = [];
  for (const target of [targetDirectory, outDir]) {
    let directory = target;
    while (directory !== ancestor) {
      directories.push(directory);
      directory = path.dirname(directory);
    }
  }
  return directories;
}

async function assertNoSymlinkParents(filePaths: readonly string[], outDir: string, projectRoot: string): Promise<void> {
  const directories = new Set<string>();
  for (const filePath of filePaths) {
    for (const directory of getSymlinkCheckDirectories(filePath, outDir, projectRoot))
      directories.add(directory);
  }
  for (const directory of directories) {
    if ((await lstatIfExists(directory))?.isSymbolicLink()) {
      throw new Error(`[vue-pom-generator] Refusing to follow an output directory symlink: ${directory}`);
    }
  }
}

async function runWithConcurrency<T>(items: readonly T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let nextIndex = 0;
  let firstError: object | undefined;
  const workerCount = Math.min(limit, items.length);
  const workers: Array<Promise<void>> = [];
  for (let workerIndex = 0; workerIndex < workerCount; workerIndex++) {
    workers.push((async () => {
      while (firstError === undefined) {
        const index = nextIndex++;
        if (index >= items.length)
          return;
        try {
          await worker(items[index]);
        }
        catch (error) {
          firstError = error && typeof error === "object" ? error : new Error(String(error));
          return;
        }
      }
    })());
  }
  await Promise.all(workers);
  if (firstError !== undefined)
    throw firstError;
}

async function writeFileAtomically(filePath: string, content: string): Promise<void> {
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    await fs.promises.writeFile(temporaryPath, content, "utf8");
    await fs.promises.rename(temporaryPath, filePath);
    renamed = true;
  }
  finally {
    if (!renamed)
      await fs.promises.rm(temporaryPath, { force: true });
  }
}

async function writeFileIfChanged(filePath: string, content: string): Promise<void> {
  // Keep mtimes and watcher state intact when the emitted bytes did not change.
  // Compare the file itself so removed or externally modified outputs are repaired.
  const entry = await assertRegularFile(filePath);
  if (entry && (await fs.promises.readFile(filePath, "utf8")) === content)
    return;
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  await writeFileAtomically(filePath, content);
}

function normalizeDirectoryEntryKey(name: string): string {
  return process.platform === "win32" ? name.toLowerCase() : name;
}

async function planOutputWrites(entries: ReadonlyArray<readonly [string, string]>): Promise<PendingOutputWrite[]> {
  const pending: PendingOutputWrite[] = [];
  const directoryCache = new Map<string, Promise<Map<string, Dirent> | null>>();
  const getDirectoryEntries = (directory: string): Promise<Map<string, Dirent> | null> => {
    let cached = directoryCache.get(directory);
    if (!cached) {
      cached = (async () => {
        try {
          const directoryEntries = await fs.promises.readdir(directory, { withFileTypes: true });
          const byName = new Map<string, Dirent>();
          for (const entry of directoryEntries)
            byName.set(normalizeDirectoryEntryKey(entry.name), entry);
          return byName;
        }
        catch (error) {
          if (error && typeof error === "object" && (Reflect.get(error, "code") === "ENOENT" || Reflect.get(error, "code") === "ENOTDIR"))
            return null;
          throw error;
        }
      })();
      directoryCache.set(directory, cached);
    }
    return cached;
  };

  const resolveExistingEntry = async (filePath: string): Promise<Dirent | undefined> => {
    const directoryEntries = await getDirectoryEntries(path.dirname(filePath));
    const entry = directoryEntries?.get(normalizeDirectoryEntryKey(path.basename(filePath)));
    if (entry && !entry.isFile()) {
      const isKnownNonRegular = entry.isSymbolicLink() || entry.isDirectory() || entry.isBlockDevice()
        || entry.isCharacterDevice() || entry.isFIFO() || entry.isSocket();
      if (isKnownNonRegular) {
        throw new Error(`[vue-pom-generator] Refusing to replace or remove a non-regular output file: ${filePath}`);
      }
      const fallbackEntry = await lstatIfExists(filePath);
      if (fallbackEntry && !fallbackEntry.isFile()) {
        throw new Error(`[vue-pom-generator] Refusing to replace or remove a non-regular output file: ${filePath}`);
      }
    }
    return entry;
  };

  await runWithConcurrency(entries, ioConcurrency, async ([filePath, content]) => {
    const entry = await resolveExistingEntry(filePath);
    if (entry && (await fs.promises.readFile(filePath, "utf8")) === content)
      return;
    pending.push({ filePath, content });
  });
  return pending;
}

/** Publish a complete emission, then prune only unchanged files from the previous emission. */
export async function writeGeneratedOutputs(outDir: string, files: GeneratedFileOutput[], sharedFiles: GeneratedFileOutput[], projectRoot = path.dirname(path.resolve(outDir))): Promise<void> {
  const root = path.resolve(outDir);
  const manifestPath = path.join(root, manifestName);
  await assertNoSymlinkParents([manifestPath], root, projectRoot);
  await assertRegularFile(manifestPath);
  const previous = await readManifest(manifestPath);
  const next: OutputManifest = { version: 1, files: {} };
  const contents = new Map<string, string>();
  for (const file of files) {
    const absolutePath = path.resolve(file.filePath);
    if (contents.has(absolutePath) || absolutePath === manifestPath) {
      throw new Error(`[vue-pom-generator] Duplicate generated output: ${absolutePath}`);
    }
    contents.set(absolutePath, file.content);
    // eslint-disable-next-line no-restricted-syntax -- Normalize filesystem separators for portable JSON, not source-code parsing.
    next.files[path.relative(root, absolutePath).split(path.sep).join("/")] = hash(file.content);
  }

  const obsoleteCandidates = Object.entries(previous.files)
    .map(([name, digest]) => ({ filePath: path.resolve(root, name), digest }))
    .filter(({ filePath }) => !contents.has(filePath));
  const obsolete: string[] = [];
  if (obsoleteCandidates.length) {
    await assertNoSymlinkParents(obsoleteCandidates.map(candidate => candidate.filePath), root, projectRoot);
    for (const { filePath, digest } of obsoleteCandidates) {
      const entry = await assertRegularFile(filePath);
      if (!entry)
        continue;
      if (hash(await fs.promises.readFile(filePath, "utf8")) !== digest) {
        throw new Error(`[vue-pom-generator] Obsolete generated file was modified; move or remove it explicitly before regenerating: ${filePath}`);
      }
      obsolete.push(filePath);
    }
  }
  // .gitattributes has a generator-managed block, but the surrounding file belongs
  // to the consumer. Update it without claiming ownership or deleting it later.
  for (const file of sharedFiles)
    contents.set(path.resolve(file.filePath), file.content);
  await assertNoSymlinkParents([...contents.keys()], root, projectRoot);
  const pendingWrites = await planOutputWrites([...contents.entries()]);
  if (pendingWrites.length) {
    const directories = new Set(pendingWrites.map(write => path.dirname(write.filePath)));
    await runWithConcurrency([...directories], ioConcurrency, async (directory) => {
      await fs.promises.mkdir(directory, { recursive: true });
    });
    await runWithConcurrency(pendingWrites, ioConcurrency, async ({ filePath, content }) => {
      await writeFileAtomically(filePath, content);
    });
  }
  // Never prune on a rendering/validation/write failure. No recursive deletion.
  await runWithConcurrency(obsolete, ioConcurrency, async (filePath) => {
    await fs.promises.unlink(filePath);
  });
  await writeFileIfChanged(manifestPath, `${JSON.stringify(next, null, 2)}\n`);
}
