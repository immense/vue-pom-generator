// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { type Mock, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type GenerationCacheInput,
  getGenerationCachePath,
  isGenerationCurrent,
  recordGenerationFingerprint,
} from "../plugin/generation-cache";
import { writeGeneratedOutputs } from "../plugin/generated-outputs";

describe("generation cache", () => {
  let root: string;
  let warn: Mock<(message: string) => void>;
  const write = (relative: string, content: string) => {
    const filePath = path.join(root, relative);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
  };
  const input = (overrides: Partial<GenerationCacheInput> = {}): GenerationCacheInput => ({
    projectRoot: root,
    sourceDirs: ["src"],
    wrapperSearchRoots: ["src"],
    options: { outDir: "out", emitLanguages: ["ts"] },
    extraFiles: [],
    extraDirs: [],
    outputDirs: ["out"],
    ...overrides,
  });
  const generateOutputs = () => writeGeneratedOutputs(path.join(root, "out"), [
    { filePath: path.join(root, "out", "Page.g.ts"), content: "export class Page {}\n" },
  ], []);

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "pom-generation-cache-"));
    warn = vi.fn<(message: string) => void>();
    write("src/views/Page.vue", "<template><button>Save</button></template>");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("is current after a successful generation leaves the same inputs and outputs", () => {
    generateOutputs();
    recordGenerationFingerprint(input(), warn);
    expect(isGenerationCurrent(input(), warn)).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it("is stale when a scanned source file changes", () => {
    generateOutputs();
    recordGenerationFingerprint(input(), warn);
    write("src/views/Page.vue", "<template><button>Save and close</button></template>");
    expect(isGenerationCurrent(input(), warn)).toBe(false);
  });

  it("is stale when a wrapper outside the scanned directories changes", () => {
    write("src/wrappers/ImmyButton.vue", "<template><button><slot /></button></template>");
    generateOutputs();
    recordGenerationFingerprint(input({ wrapperSearchRoots: ["src/wrappers"] }), warn);
    expect(isGenerationCurrent(input({ wrapperSearchRoots: ["src/wrappers"] }), warn)).toBe(true);
    write("src/wrappers/ImmyButton.vue", "<template><button class='wide'><slot /></button></template>");
    expect(isGenerationCurrent(input({ wrapperSearchRoots: ["src/wrappers"] }), warn)).toBe(false);
  });

  it("is stale when a resolved option changes", () => {
    generateOutputs();
    recordGenerationFingerprint(input(), warn);
    expect(isGenerationCurrent(input({ options: { outDir: "out", emitLanguages: ["ts", "csharp"] } }), warn)).toBe(false);
  });

  it("is stale when an extra directory such as the custom POM folder changes", () => {
    write("tests/playwright/pom/custom/Settings.ts", "export class Settings {}\n");
    generateOutputs();
    recordGenerationFingerprint(input({ extraDirs: ["tests/playwright/pom/custom"] }), warn);
    expect(isGenerationCurrent(input({ extraDirs: ["tests/playwright/pom/custom"] }), warn)).toBe(true);
    write("tests/playwright/pom/custom/Settings.ts", "export class Settings { opened = true; }\n");
    expect(isGenerationCurrent(input({ extraDirs: ["tests/playwright/pom/custom"] }), warn)).toBe(false);
  });

  it("is stale when a generated output was edited or removed", () => {
    generateOutputs();
    recordGenerationFingerprint(input(), warn);
    const output = path.join(root, "out", "Page.g.ts");

    fs.writeFileSync(output, "export class Page { edited = true; }\n");
    expect(isGenerationCurrent(input(), warn)).toBe(false);

    fs.rmSync(output, { force: true });
    expect(isGenerationCurrent(input(), warn)).toBe(false);
  });

  it("is stale when the recorded output directories differ", () => {
    generateOutputs();
    recordGenerationFingerprint(input(), warn);
    expect(isGenerationCurrent(input({ outputDirs: ["out", "unit"] }), warn)).toBe(false);
  });

  it("treats an unreadable cache file as stale and warns once", () => {
    generateOutputs();
    const cachePath = getGenerationCachePath(root);
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, "not json");
    expect(isGenerationCurrent(input(), warn)).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Ignoring the generation cache"));
  });
});
