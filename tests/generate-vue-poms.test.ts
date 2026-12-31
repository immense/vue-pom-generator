import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vue from "@vitejs/plugin-vue";
import { build } from "vite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateVuePoms, vuePomGenerator, type VuePomGeneratorPluginOptions } from "../index";

describe("generateVuePoms", () => {
  let root: string;
  let options: VuePomGeneratorPluginOptions;
  const read = (relative: string) => fs.readFileSync(path.join(root, relative), "utf8");
  const exists = (relative: string) => fs.existsSync(path.join(root, relative));
  const write = (relative: string, content: string) => {
    const filePath = path.join(root, relative);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
  };
  const generate = () => generateVuePoms(options, { root, logLevel: "silent" });
  const readGeneratedOutputs = () => {
    const outputDir = path.join(root, "tests/playwright/__generated__");
    return Object.fromEntries(
      fs.readdirSync(outputDir)
        .filter(file => file.endsWith(".g.ts") || file.endsWith(".json"))
        .sort()
        .map(file => [file, fs.readFileSync(path.join(outputDir, file), "utf8")]),
    );
  };
  const clearGeneratorCaches = () => {
    fs.rmSync(path.join(root, "node_modules/.cache/vue-pom-generator"), { recursive: true, force: true });
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "pom-generate-"));
    options = {
      generation: {
        basePageClassPath: fileURLToPath(new URL("../class-generation/base-page.ts", import.meta.url)),
        playwright: { outputStructure: "split", fixtures: true },
        vueTestUtils: {},
      },
    };
    write("src/components/SaveButton.vue", `<script setup lang="ts">\nconst save = () => {};\n</script>\n<template>\n<button @click="save" aria-label="Save changes">Save</button>\n</template>`);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("generates PW, VTU and fixtures relative to root without loading the app config or writing assets", async () => {
    write("vite.config.ts", 'throw new Error("application config must not run");');
    write("dist/keep.txt", "existing app assets");
    await generate();
    expect(read("tests/playwright/__generated__/SaveButton.g.ts")).toContain("class SaveButton");
    expect(read("tests/unit/__generated__/SaveButton.vtu.g.ts")).toContain("class SaveButton");
    expect(exists("tests/playwright/__generated__/fixtures.g.ts")).toBe(true);
    expect(fs.readdirSync(path.join(root, "dist"))).toEqual(["keep.txt"]);
    expect(read("dist/keep.txt")).toBe("existing app assets");
  });

  it("uses the same file filter for one-shot output and compiled Vue templates", async () => {
    const included = fs.realpathSync(path.join(root, "src/components/SaveButton.vue"));
    const linkedSources = path.join(root, "linked-src");
    fs.symlinkSync(path.join(root, "src"), linkedSources, "junction");
    const excluded = path.join(root, "src/components/OtherButton.vue");
    write("src/components/OtherButton.vue", '<template><button @click="cancel()">Cancel</button></template>');

    await generate();
    expect(exists("tests/playwright/__generated__/OtherButton.g.ts")).toBe(true);

    options.injection = { componentDirs: [path.join(linkedSources, "components")], includeFile: file => file === included };
    await generate();
    const outputDir = "tests/playwright/__generated__";
    expect(read(`${outputDir}/SaveButton.g.ts`)).toContain("clickSave");
    expect(exists(`${outputDir}/OtherButton.g.ts`)).toBe(false);
    expect(read(`${outputDir}/pom-manifest.g.ts`)).not.toContain("OtherButton");

    await build({
      configFile: false, root, logLevel: "silent", plugins: vuePomGenerator(options),
      build: {
        minify: false,
        rollupOptions: {
          input: { included, excluded },
          external: ["vue"],
          output: { entryFileNames: "[name].js" },
          preserveEntrySignatures: "strict",
        },
      },
    });
    expect(read("dist/included.js")).toContain("SaveButton-Save-button");
    expect(read("dist/excluded.js")).toContain("Cancel");
    expect(read("dist/excluded.js")).not.toContain("data-testid");
    expect(exists(`${outputDir}/OtherButton.g.ts`)).toBe(false);
  });

  it("registers configured custom POMs as fixtures", async () => {
    write("tests/playwright/pom/custom/SettingsPanel.ts", "export class SettingsPanel { constructor(public page: unknown) {} }\n");
    if (!options.generation) throw new Error("test requires generation");
    options.generation.playwright!.customPoms = { dir: "tests/playwright/pom/custom", fixtures: ["SettingsPanel"] };
    await generate();
    const fixtures = read("tests/playwright/__generated__/fixtures.g.ts");
    expect(fixtures).toContain("import { SettingsPanel as SettingsPanelCustom } from \"../pom/custom/SettingsPanel\";");
    expect(fixtures).toContain("settingsPanel: SettingsPanelCustom,");
  });

  it("keeps compiler metadata and matches a real Vue build byte-for-byte", async () => {
    await generate();
    const manifestPath = "tests/playwright/__generated__/pom-manifest.g.ts";
    const manifest = read(manifestPath);
    expect(manifest).toContain('"sourceLine": 5');
    expect(manifest).toContain('"accessibility":');
    expect(manifest).toContain("Save changes");
    const pom = read("tests/playwright/__generated__/SaveButton.g.ts");
    // Compile the SFC through the real Vue plugin, not just the filesystem scan.
    await build({ configFile: false, root, logLevel: "silent", plugins: vuePomGenerator(options),
      build: { write: false, rollupOptions: { input: path.join(root, "src/components/SaveButton.vue"), external: ["vue"] } } });
    expect(read(manifestPath)).toBe(manifest);
    expect(read("tests/playwright/__generated__/SaveButton.g.ts")).toBe(pom);
  });

  it("keeps compiler metadata and matches one-shot output in an app-owned Vue plugin build", async () => {
    await generate();
    const manifestPath = "tests/playwright/__generated__/pom-manifest.g.ts";
    const pomPath = "tests/playwright/__generated__/SaveButton.g.ts";
    const manifest = read(manifestPath);
    const pom = read(pomPath);
    await build({
      configFile: false,
      root,
      logLevel: "silent",
      plugins: [vue(), ...vuePomGenerator({ ...options, vuePluginOwnership: "external" })],
      build: {
        write: false,
        rollupOptions: { input: path.join(root, "src/components/SaveButton.vue"), external: ["vue"] },
      },
    });
    expect(read(manifestPath)).toBe(manifest);
    expect(read(pomPath)).toBe(pom);
  });

  it("supplements v-bind() components whose paths contain backslash separators", async () => {
    // Reproduces the Windows failure (#80) on any platform: path.resolve() yields
    // backslash paths on Windows, and compiler-sfc embeds the SFC id verbatim into
    // generated useCssVars code, where `\u` (from `...\ui-components`) is an
    // invalid escape sequence. path.resolve keeps the backslash here: a nested
    // directory on Windows, a single directory whose NAME contains a backslash
    // on POSIX — both produce the same id shape for the compiler.
    options.injection = { viewsDir: "src/views", componentDirs: ["src\\ui-components"], layoutDirs: [] };
    const componentDirAbs = path.resolve(root, "src\\ui-components");
    fs.mkdirSync(componentDirAbs, { recursive: true });
    fs.writeFileSync(path.join(componentDirAbs, "VBindBadge.vue"), [
      "<script setup lang=\"ts\">",
      "const lines = 2;",
      "</script>",
      "<template>",
      "<span class=\"badge\">Badge</span>",
      "</template>",
      "<style scoped>",
      "-webkit-line-clamp: v-bind(lines);",
      "</style>",
    ].join("\n"));
    await generate();
    expect(read("tests/playwright/__generated__/VBindBadge.g.ts")).toContain("class VBindBadge");
  });

  it("keeps hierarchical component names for nested files under backslash directories", async () => {
    // Component-name matching must be separator-insensitive: on POSIX a
    // literal-backslash directory stops matching its configured root when the
    // collection path is canonicalized to posix slashes, and nested components
    // would all fall back to their basename, overwriting each other's
    // metadata (PR #81 review).
    options.injection = { viewsDir: "src/views", componentDirs: ["src\\ui-components"], layoutDirs: [] };
    const componentDirAbs = path.resolve(root, "src\\ui-components");
    for (const nested of ["forms", "tables"]) {
      const dir = path.join(componentDirAbs, nested);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "Badge.vue"), [
        "<script setup lang=\"ts\">",
        "const count = 1;",
        "</script>",
        "<template>",
        "<span class=\"badge\">Badge</span>",
        "</template>",
      ].join("\n"));
    }
    await generate();
    expect(read("tests/playwright/__generated__/FormsBadge.g.ts")).toContain("class FormsBadge");
    expect(read("tests/playwright/__generated__/TablesBadge.g.ts")).toContain("class TablesBadge");
  });

  it("prunes renamed components and supports an empty final snapshot in the same process", async () => {
    await generate();
    fs.renameSync(path.join(root, "src/components/SaveButton.vue"), path.join(root, "src/components/ConfirmButton.vue"));
    await generate();
    expect(exists("tests/playwright/__generated__/SaveButton.g.ts")).toBe(false);
    expect(exists("tests/unit/__generated__/SaveButton.vtu.g.ts")).toBe(false);
    expect(exists("tests/playwright/__generated__/ConfirmButton.g.ts")).toBe(true);
    fs.unlinkSync(path.join(root, "src/components/ConfirmButton.vue"));
    await generate();
    expect(exists("tests/playwright/__generated__/ConfirmButton.g.ts")).toBe(false);
    expect(exists("tests/unit/__generated__/ConfirmButton.vtu.g.ts")).toBe(false);
    expect(read("tests/playwright/__generated__/index.ts")).not.toContain("ConfirmButton");
  });

  it("prunes outputs when changing split/aggregate mode or disabling VTU/fixtures/C#", async () => {
    if (!options.generation) throw new Error("test requires generation");
    options.generation.emit = ["ts", "csharp"];
    options.generation.playwright!.fixtures = "setup/generated-fixtures.ts";
    await generate();
    const directory = path.join(root, "tests/playwright/__generated__");
    const csharpFiles = fs.readdirSync(directory).filter(file => file.endsWith(".cs"));
    expect(csharpFiles.length).toBeGreaterThan(0);
    options.generation.emit = ["ts"];
    options.generation.playwright = { outputStructure: "aggregated" };
    options.generation.vueTestUtils = undefined;
    await generate();
    expect(exists("tests/playwright/__generated__/SaveButton.g.ts")).toBe(false);
    expect(exists("tests/playwright/__generated__/page-object-models.g.ts")).toBe(true);
    expect(exists("tests/unit/__generated__/SaveButton.vtu.g.ts")).toBe(false);
    expect(exists("setup/generated-fixtures.ts")).toBe(false);
    expect(exists("setup/pom-manifest.g.ts")).toBe(false);
    expect(fs.readdirSync(directory).filter(file => file.endsWith(".cs"))).toEqual([]);
  });

  it("leaves the last good outputs intact when parsing or emission fails", async () => {
    await generate();
    const pomPath = "tests/playwright/__generated__/SaveButton.g.ts";
    const before = read(pomPath);
    const manifestPath = "tests/playwright/__generated__/.vue-pom-generator-outputs.json";
    const manifest = read(manifestPath);
    write("src/components/SaveButton.vue", "<template><button></template>");
    await expect(generate()).rejects.toThrow();
    expect(read(pomPath)).toBe(before);
    expect(read(manifestPath)).toBe(manifest);
    write("src/components/SaveButton.vue", "<template><button @click=\"changed()\">Changed</button></template>");
    if (!options.generation) throw new Error("test requires generation");
    options.generation.playwright!.customPoms = { dir: "missing-custom-poms" };
    await expect(generate()).rejects.toThrow();
    expect(read(pomPath)).toBe(before);
    expect(read(manifestPath)).toBe(manifest);
  });

  it("supports explicit companion plugins and an app-owned Vue plugin", async () => {
    options.vuePluginOwnership = "external";
    let completed = false;
    await generateVuePoms(options, { root, logLevel: "silent", plugins: [vue(), {
      name: "companion-codegen",
      buildEnd() { completed = true; },
    }] });
    expect(completed).toBe(true);
    expect(exists("tests/playwright/__generated__/SaveButton.g.ts")).toBe(true);
  });

  it("rejects disabled generation", async () => {
    await expect(generateVuePoms({ generation: false })).rejects.toThrow("requires generation");
  });

  it("rejects missing source directories without pruning an earlier generation", async () => {
    await generate();
    options.injection = { viewsDir: "missing-views", componentDirs: [], layoutDirs: [] };
    await expect(generate()).rejects.toThrow("No configured source directories exist");
    expect(exists("tests/playwright/__generated__/SaveButton.g.ts")).toBe(true);
  });

  it("moves VTU and fixture outputs while preserving handwritten neighbors", async () => {
    await generate();
    write("tests/unit/__generated__/custom.ts", "handwritten");
    if (!options.generation) throw new Error("test requires generation");
    options.generation.vueTestUtils = { outDir: "new-unit-output" };
    options.generation.playwright!.fixtures = "setup/test-fixtures.ts";
    await generate();
    expect(exists("tests/unit/__generated__/SaveButton.vtu.g.ts")).toBe(false);
    expect(read("tests/unit/__generated__/custom.ts")).toBe("handwritten");
    expect(exists("tests/playwright/__generated__/fixtures.g.ts")).toBe(false);
    expect(exists("new-unit-output/SaveButton.vtu.g.ts")).toBe(true);
    expect(exists("setup/test-fixtures.ts")).toBe(true);
  });

  it("uses the existing router introspection for typed page navigation", async () => {
    fs.symlinkSync(fileURLToPath(new URL("../node_modules", import.meta.url)), path.join(root, "node_modules"), "dir");
    write("src/views/DetailView.vue", '<template><button @click="save()">Save</button></template>');
    write("src/router.ts", [
      'import { createRouter, createMemoryHistory } from "vue-router";',
      'import DetailView from "./views/DetailView.vue";',
      'export default () => createRouter({ history: createMemoryHistory(), routes: [',
      '  { name: "detail", path: "/details/:id", component: DetailView, props: (route) => ({ id: route.params.id }) },',
      '] });',
    ].join("\n"));
    if (!options.generation) throw new Error("test requires generation");
    options.generation.router = { entry: "src/router.ts" };
    await generate();
    const page = read("tests/playwright/__generated__/DetailView.g.ts");
    expect(page).toContain("async goTo(");
    expect(page).toContain("id: string");
    expect(page).toContain("detail");
  });

  it("writes no component graph unless it is enabled", async () => {
    await generate();
    expect(exists("tests/playwright/__generated__/pom-manifest.g.ts")).toBe(true);
    expect(exists("tests/playwright/__generated__/component-graph.json")).toBe(false);
  });

  it("writes a deterministic component usage graph next to the manifest", async () => {
    fs.symlinkSync(fileURLToPath(new URL("../node_modules", import.meta.url)), path.join(root, "node_modules"), "dir");
    write("src/layouts/AppShell.vue", "<template><main><NavBar /><router-view /></main></template>");
    write("src/components/NavBar.vue", "<template><nav><user-avatar /></nav></template>");
    write("src/components/users/UserAvatar.vue", "<template><img alt=\"avatar\"></template>");
    write("src/views/HomeView.vue", "<template><h1>Home</h1></template>");
    write("src/views/UserDetail.vue", "<template><section><SaveButton /><SaveButton /></section></template>");
    write("src/router.ts", [
      'import { createRouter, createMemoryHistory } from "vue-router";',
      'import AppShell from "./layouts/AppShell.vue";',
      'import HomeView from "./views/HomeView.vue";',
      'export default () => createRouter({ history: createMemoryHistory(), routes: [',
      '  { path: "/users", component: AppShell, children: [',
      '    { path: ":id", name: "user-detail", component: () => import("./views/UserDetail.vue") },',
      '  ] },',
      '  { path: "/", name: "home", component: HomeView },',
      '] });',
    ].join("\n"));
    if (!options.generation) throw new Error("test requires generation");
    options.generation.router = { entry: "src/router.ts" };
    options.generation.playwright!.componentGraph = true;
    await generate();

    // Byte-for-byte: keys and arrays are sorted so the file diffs cleanly.
    expect(read("tests/playwright/__generated__/component-graph.json")).toBe(`${JSON.stringify({
      version: 1,
      components: {
        "src/components/NavBar.vue": { name: "NavBar", uses: ["src/components/users/UserAvatar.vue"] },
        "src/components/SaveButton.vue": { name: "SaveButton", uses: [] },
        "src/components/users/UserAvatar.vue": { name: "UsersUserAvatar", uses: [] },
        "src/layouts/AppShell.vue": { name: "AppShell", uses: ["src/components/NavBar.vue"] },
        "src/views/HomeView.vue": { name: "HomeView", uses: [] },
        "src/views/UserDetail.vue": { name: "UserDetail", uses: ["src/components/SaveButton.vue"] },
      },
      routes: [
        { path: "/", name: "home", components: ["src/views/HomeView.vue"] },
        { path: "/users", name: null, components: ["src/layouts/AppShell.vue"] },
        { path: "/users/:id", name: "user-detail", components: ["src/layouts/AppShell.vue", "src/views/UserDetail.vue"] },
      ],
    }, null, 2)}\n`);
  });

  it("requires fixtures for the component graph", async () => {
    if (!options.generation) throw new Error("test requires generation");
    options.generation.playwright = { componentGraph: true };
    await expect(generate()).rejects.toThrow("generation.playwright.componentGraph requires generation.playwright.fixtures");
  });

  it("rejects overlapping one-shot calls and releases the guard after completion", async () => {
    let started!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const first = generateVuePoms(options, { root, logLevel: "silent", plugins: [{
      name: "controlled-generation",
      async buildStart() { started(); await barrier; },
    }] });
    try {
      await entered;
      await expect(generate()).rejects.toThrow("Await the previous");
    }
    finally {
      release();
      await first;
    }
    await expect(generate()).resolves.toBeUndefined();
  });

  it("replays cached cross-file slot keys when incrementally recompiling a changed child", async () => {
    write("src/views/ParentView.vue", [
      '<script setup lang="ts">',
      "const rows = [{ id: 1 }];",
      "</script>",
      "<template>",
      '  <MyList :items="rows">',
      '    <template #item="{ data }">',
      "      <div>",
      '        <ChildPanel :subject="data" />',
      "      </div>",
      "    </template>",
      "  </MyList>",
      "</template>",
    ].join("\n"));
    write("src/components/ChildPanel.vue", [
      '<script setup lang="ts">',
      "const save = () => {};",
      "</script>",
      "<template>",
      '  <button @click="save">Save</button>',
      "</template>",
    ].join("\n"));

    await generate();
    const childPomPath = "tests/playwright/__generated__/ChildPanel.g.ts";
    expect(read(childPomPath)).toContain("clickSaveByKey");

    write("src/components/ChildPanel.vue", [
      '<script setup lang="ts">',
      "const save = () => {};",
      "const cancel = () => {};",
      "</script>",
      "<template>",
      '  <button @click="save">Save</button>',
      '  <button @click="cancel">Cancel</button>',
      "</template>",
    ].join("\n"));

    await generate();
    const incrementalOutputs = readGeneratedOutputs();
    clearGeneratorCaches();
    await generate();

    expect(readGeneratedOutputs()).toEqual(incrementalOutputs);
    expect(read(childPomPath)).toContain("clickSaveByKey");
  });

  it("invalidates an unchanged child when its parent starts using a keyed slot", async () => {
    write("src/views/ParentView.vue", '<template><ChildPanel :subject="{ id: 1 }" /></template>');
    write("src/components/ChildPanel.vue", [
      '<script setup lang="ts">',
      "const save = () => {};",
      "</script>",
      "<template>",
      '  <button @click="save">Save</button>',
      "</template>",
    ].join("\n"));

    await generate();
    const childPomPath = "tests/playwright/__generated__/ChildPanel.g.ts";
    const before = read(childPomPath);
    expect(before).not.toContain("clickSaveByKey");

    write("src/views/ParentView.vue", [
      '<script setup lang="ts">',
      "const rows = [{ id: 1 }];",
      "</script>",
      "<template>",
      '  <MyList :items="rows">',
      '    <template #item="{ data }">',
      "      <div>",
      '        <ChildPanel :subject="data" />',
      "      </div>",
      "    </template>",
      "  </MyList>",
      "</template>",
    ].join("\n"));

    await generate();
    const incrementalOutputs = readGeneratedOutputs();
    clearGeneratorCaches();
    await generate();

    expect(readGeneratedOutputs()).toEqual(incrementalOutputs);
    expect(read(childPomPath)).not.toBe(before);
    expect(read(childPomPath)).toContain("clickSaveByKey");
  });

  it("leaves outputs unchanged when an ordinary Vite build fails", async () => {
    await generate();
    const manifestPath = "tests/playwright/__generated__/.vue-pom-generator-outputs.json";
    const manifest = read(manifestPath);
    await expect(build({ configFile: false, root, logLevel: "silent",
      plugins: [...vuePomGenerator(options), { name: "build-failure", buildStart() { throw new Error("build failed"); } }],
      build: { write: false },
    })).rejects.toThrow("build failed");
    expect(read(manifestPath)).toBe(manifest);
    expect(exists("tests/playwright/__generated__/SaveButton.g.ts")).toBe(true);
  });
});
