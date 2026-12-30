import type { Dirent } from "node:fs";
import fs from "node:fs";
import path from "node:path";

export function isSkippedVueWalkDirectory(name: string): boolean {
  return name === "node_modules" || name === ".git" || name === "dist";
}

export function ignoreErrorCodes(error: object | null | undefined, ...codes: string[]): boolean {
  if (!error || typeof error !== "object")
    return false;
  const code = Reflect.get(error, "code");
  return typeof code === "string" && codes.includes(code);
}

export async function readDirectoryIfExists(directory: string): Promise<Dirent[] | null> {
  try {
    return await fs.promises.readdir(directory, { withFileTypes: true });
  }
  catch (error) {
    if (ignoreErrorCodes(error && typeof error === "object" ? error : undefined, "ENOENT", "ENOTDIR"))
      return null;
    throw error;
  }
}

async function visitVueDirectory(directory: string, entries: Dirent[]): Promise<string[]> {
  const out: string[] = [];
  const subdirectories: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (isSkippedVueWalkDirectory(entry.name))
        continue;
      subdirectories.push(path.join(directory, entry.name));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".vue"))
      out.push(path.join(directory, entry.name));
  }

  subdirectories.reverse();
  const childFileLists = await Promise.all(subdirectories.map(async (subdirectory) => {
    const childEntries = await readDirectoryIfExists(subdirectory);
    return childEntries ? await visitVueDirectory(subdirectory, childEntries) : [];
  }));
  for (const childFiles of childFileLists)
    out.push(...childFiles);
  return out;
}

export async function walkVueFiles(rootDir: string): Promise<string[] | null> {
  const entries = await readDirectoryIfExists(rootDir);
  if (!entries)
    return null;
  return await visitVueDirectory(rootDir, entries);
}
