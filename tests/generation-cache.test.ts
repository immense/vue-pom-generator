// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { type Mock, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type GenerationCacheInput,
  computeGenerationFingerprint,
  getGenerationCachePath,
  getGenerationCacheState,
  recordGenerationFingerprint,
  serializeGenerationInputs,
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
    inputs: serializeGenerationInputs({ outDir: "out", emitLanguages: ["ts"] }),
    extraFiles: [],
    extraDirs: [],
    outputDirs: ["out"],
    ...overrides,
  });
  const generateOutputs = () => writeGeneratedOutputs(path.join(root, "out"), [
    { filePath: path.join(root, "out", "Page.g.ts"), content: "export class Page {}\n" },
  ], []);
  const record = (cacheInput = input()) => {
    const fingerprint = computeGenerationFingerprint(cacheInput, warn);
    recordGenerationFingerprint(cacheInput, fingerprint, warn);
  };
  const state = (cacheInput = input()) => getGenerationCacheState(cacheInput, computeGenerationFingerprint(cacheInput, warn), warn);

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
    record();
    expect(state()).toEqual({ current: true });
    expect(warn).not.toHaveBeenCalled();
  });

  it("is stale when a scanned source file changes", () => {
    generateOutputs();
    record();
    write("src/views/Page.vue", "<template><button>Save and close</button></template>");
    expect(state()).toEqual({ current: false, reason: "inputs-changed" });
  });

  it("is stale when a same-length edit keeps the file size", () => {
    generateOutputs();
    record();
    // Same number of bytes: an mtime/size fingerprint would call this current.
    write("src/views/Page.vue", "<template><button>Load</button></template>");
    expect(state()).toEqual({ current: false, reason: "inputs-changed" });
  });

  it("is stale when a wrapper outside the scanned directories changes", () => {
    write("src/wrappers/ImmyButton.vue", "<template><button><slot /></button></template>");
    const cacheInput = input({ wrapperSearchRoots: ["src/wrappers"] });
    generateOutputs();
    record(cacheInput);
    expect(state(cacheInput)).toEqual({ current: true });
    write("src/wrappers/ImmyButton.vue", "<template><button class='wide'><slot /></button></template>");
    expect(state(cacheInput)).toEqual({ current: false, reason: "inputs-changed" });
  });

  it("has no record for a different option set, so it regenerates", () => {
    generateOutputs();
    record();
    const changed = input({ inputs: serializeGenerationInputs({ outDir: "out", emitLanguages: ["ts", "csharp"] }) });
    expect(state(changed)).toEqual({ current: false, reason: "no-cache" });
  });

  it("is stale when an extra directory such as the custom POM folder changes", () => {
    write("tests/playwright/pom/custom/Settings.ts", "export class Settings {}\n");
    const cacheInput = input({ extraDirs: ["tests/playwright/pom/custom"] });
    generateOutputs();
    record(cacheInput);
    expect(state(cacheInput)).toEqual({ current: true });
    write("tests/playwright/pom/custom/Settings.ts", "export class Settings { opened = true; }\n");
    expect(state(cacheInput)).toEqual({ current: false, reason: "inputs-changed" });
  });

  it("is stale when a generated output was edited or removed", () => {
    const cacheInput = input();
    generateOutputs();
    record(cacheInput);
    const output = path.join(root, "out", "Page.g.ts");

    fs.writeFileSync(output, "export class Page { edited = true; }\n");
    expect(state(cacheInput)).toEqual({ current: false, reason: "outputs-missing-or-changed" });

    fs.rmSync(output, { force: true });
    expect(state(cacheInput)).toEqual({ current: false, reason: "outputs-missing-or-changed" });
  });

  it("reports no-cache when nothing was recorded", () => {
    generateOutputs();
    expect(state()).toEqual({ current: false, reason: "no-cache" });
  });

  it("is stale when the recorded output directories differ", () => {
    generateOutputs();
    record();
    expect(state(input({ outputDirs: ["out", "unit"] }))).toEqual({ current: false, reason: "inputs-changed" });
  });

  it("treats an unreadable cache file as stale and warns once", () => {
    generateOutputs();
    const cacheInput = input();
    const cachePath = getGenerationCachePath(root, cacheInput.inputs);
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, "not json");
    expect(state(cacheInput)).toEqual({ current: false, reason: "no-cache" });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Ignoring the generation cache"));
  });

  it("serializes functions and regular expressions by source", () => {
    const options = { transform: (value: string) => value, include: /\.vue$/ };
    const first = serializeGenerationInputs(options);
    const second = serializeGenerationInputs(options);
    expect(first).toBe(second);
    expect(first).toContain("fn:");
    expect(first).toContain("re:");
  });
});
