// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NodeTransform } from "@vue/compiler-core";
import { toPosixSlashes } from "../plugin/path-utils";
import { createVuePomGeneratorPlugins, defineNuxtPomGeneratorConfig, defineVuePomGeneratorConfig, vuePomGenerator } from "../index";

vi.mock("../plugin/nuxt-discovery", () => ({
  loadNuxtProjectDiscovery: vi.fn(async () => ({
    rootDir: "/project",
    srcDir: "/project/app",
    pageDirs: ["/project/app/views"],
    layoutDirs: ["/project/app/layouts"],
    componentDirs: ["/project/app/components"],
    wrapperSearchRoots: [],
  })),
}));

describe("createVuePomGeneratorPlugins options", () => {
  const originalCwd = process.cwd();

  afterEach(() => {
    process.chdir(originalCwd);
    vi.clearAllMocks();
  });

  interface TestViteLogger {
    info: () => void;
    warn: () => void;
    error: () => void;
  }

  interface ConfigPlugin {
    name?: string;
    configResolved?: (config: {
      root: string;
      command?: "build" | "serve";
      logger: TestViteLogger;
      plugins?: Array<{
        name?: string;
        api?: {
          options?: {
            template?: {
              compilerOptions?: {
                nodeTransforms?: object[];
                expressionPlugins?: string[];
                prefixIdentifiers?: boolean;
              };
            };
          };
        };
      }>;
    }) => void | Promise<void>;
  }

  interface StubVuePlugin {
    name: string;
    api: {
      options: {
        template: {
          compilerOptions: {
            nodeTransforms?: object[];
            expressionPlugins?: string[];
          };
        };
      };
    };
  }

  const runConfigResolved = async (
    plugins: Array<object | null | undefined | false>,
    root: string = "/project",
    resolvedPlugins?: Parameters<NonNullable<ConfigPlugin["configResolved"]>>[0]["plugins"],
    command?: "build" | "serve",
  ) => {
    const configPlugin = plugins
      .map((p) => {
        if (typeof p !== "object" || !p || !("name" in p))
          return null;
        return p as ConfigPlugin;
      })
      .find(p => p?.name === "vue-pom-generator-config");

    if (!configPlugin?.configResolved)
      throw new Error("config plugin not found");

    const logger: TestViteLogger = {
      info() {},
      warn() {},
      error() {},
    };

    await configPlugin.configResolved({
      root,
      command,
      logger,
      plugins: resolvedPlugins,
    });
  };

  async function resolveViteVueCompilerOptions(plugins: Array<object | null | undefined | false>) {
    const viteVuePlugin = {
      name: "vite:vue",
      api: {
        options: {
          template: {
            compilerOptions: {
              expressionPlugins: ["typescript"],
            },
          },
        },
      },
    };

    await runConfigResolved(plugins, "/project", [viteVuePlugin]);

    return (viteVuePlugin.api.options as { template?: { compilerOptions?: { nodeTransforms?: unknown[]; expressionPlugins?: string[]; prefixIdentifiers?: boolean } } })
      .template?.compilerOptions;
  }

  async function withTempProject(
    files: Record<string, string>,
    run: (projectRoot: string) => Promise<void>,
  ) {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-generator-options-"));
    try {
      for (const [relativePath, contents] of Object.entries(files)) {
        const absolutePath = path.join(projectRoot, relativePath);
        fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
        fs.writeFileSync(absolutePath, contents);
      }
      process.chdir(projectRoot);
      await run(projectRoot);
    }
    finally {
      process.chdir(originalCwd);
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  }

  it("keeps runtime plugins when generation is disabled", () => {
    const plugins = createVuePomGeneratorPlugins({ generation: false });

    // Config, Vue, virtual modules, and annotator runtime plugins.
    expect(plugins.length).toBe(5);

    const names = plugins
      .map(p => (typeof p === "object" && p && "name" in p ? (p as { name?: string }).name : undefined))
      .filter((v): v is string => typeof v === "string");

    expect(names.some(n => n.includes("vue"))).toBe(true);
    expect(names.some(n => n.includes("virtual"))).toBe(true);
    expect(names).toContain("vue-pom-generator-config");
    expect(names).toContain("vue-pom-generator:annotator-sources");
    expect(names).toContain("vue-pom-generator:annotator-ui");
  });

  it("patches the resolved vite:vue plugin when vuePluginOwnership is external", async () => {
    const plugins = createVuePomGeneratorPlugins({
      vuePluginOwnership: "external",
      generation: false,
    });

    expect(plugins).toHaveLength(4);

    const names = plugins
      .map(p => (typeof p === "object" && p && "name" in p ? (p as { name?: string }).name : undefined))
      .filter((v): v is string => typeof v === "string");

    expect(names).not.toContain("vite:vue");

    const compilerOptions = await resolveViteVueCompilerOptions(plugins);

    expect(compilerOptions?.nodeTransforms?.length).toBeGreaterThan(0);
    expect(compilerOptions?.expressionPlugins).toContain("typescript");
    expect(compilerOptions?.prefixIdentifiers).toBe(true);
  });

  it("fills metadata from the patched vite:vue plugin without a separate collector", async () => {
    await withTempProject({
      "src/views/HomeView.vue": [
        "<template>",
        "  <section>",
        "    <button @click=\"save\">Save</button>",
        "  </section>",
        "</template>",
      ].join("\n"),
    }, async (projectRoot) => {
      const plugins = createVuePomGeneratorPlugins({
        vuePluginOwnership: "external",
        generation: { outDir: "./generated" },
      });

      const collector = plugins.find((plugin) => {
        return typeof plugin === "object" && !!plugin && "name" in plugin
          && plugin.name === "vue-pom-generator-metadata-collector";
      });

      expect(collector).toBeUndefined();

      const viteVuePlugin: StubVuePlugin = {
        name: "vite:vue",
        api: {
          options: {
            template: { compilerOptions: { expressionPlugins: ["typescript"] } },
          },
        },
      };

      await runConfigResolved(plugins, projectRoot, [viteVuePlugin]);

      const patchedNodeTransforms = (viteVuePlugin.api.options.template.compilerOptions.nodeTransforms ?? []) as NodeTransform[];

      expect(patchedNodeTransforms).toHaveLength(1);

      const { parse, compileTemplate } = await import("@vue/compiler-sfc");
      const filename = toPosixSlashes(path.join(projectRoot, "src", "views", "HomeView.vue"));
      const source = fs.readFileSync(path.join(projectRoot, "src", "views", "HomeView.vue"), "utf8");
      const { descriptor } = parse(source, { filename });
      const compiled = compileTemplate({
        id: filename,
        filename,
        source: descriptor.template?.content ?? "",
        compilerOptions: {
          prefixIdentifiers: true,
          nodeTransforms: patchedNodeTransforms,
        },
      });

      expect(compiled.errors).toHaveLength(0);
      expect(compiled.code).toMatch(/data-testid":\s*"[^"]+"/);
    });
  });

  it("resolves component paths once per file across repeated template compilations", async () => {
    await withTempProject({
      "src/views/HomeView.vue": [
        "<template>",
        "  <section>",
        "    <button @click=\"save\">Save</button>",
        "    <button @click=\"cancel\">Cancel</button>",
        "  </section>",
        "</template>",
      ].join("\n"),
    }, async (projectRoot) => {
      const plugins = createVuePomGeneratorPlugins({
        vuePluginOwnership: "external",
        generation: false,
      });
      const viteVuePlugin: StubVuePlugin = {
        name: "vite:vue",
        api: {
          options: {
            template: { compilerOptions: { expressionPlugins: ["typescript"] } },
          },
        },
      };
      await runConfigResolved(plugins, projectRoot, [viteVuePlugin]);

      const transforms = viteVuePlugin.api.options.template.compilerOptions.nodeTransforms as NodeTransform[];
      const { parse, compileTemplate } = await import("@vue/compiler-sfc");
      const filename = toPosixSlashes(path.join(projectRoot, "src", "views", "HomeView.vue"));
      const source = fs.readFileSync(path.join(projectRoot, "src", "views", "HomeView.vue"), "utf8");
      const { descriptor } = parse(source, { filename });
      const compile = () => compileTemplate({
        id: filename,
        filename,
        source: descriptor.template?.content ?? "",
        compilerOptions: {
          prefixIdentifiers: true,
          nodeTransforms: transforms,
        },
      });

      expect(compile().errors).toHaveLength(0);

      const realpathSpy = vi.spyOn(fs, "realpathSync");
      try {
        expect(compile().errors).toHaveLength(0);
        expect(realpathSpy).not.toHaveBeenCalled();
      }
      finally {
        realpathSpy.mockRestore();
      }
    });
  });

  it("resets build caches at buildStart so watch rebuilds re-read changed components and wrappers", async () => {
    await withTempProject({
      "src/views/HomeView.vue": "<template><ImmyButton @click=\"save\">Save</ImmyButton></template>",
      "src/components/ImmyButton.vue": "<template><button v-bind=\"$attrs\"><slot /></button></template>",
    }, async (projectRoot) => {
      const plugins = createVuePomGeneratorPlugins({
        vuePluginOwnership: "external",
        generation: false,
      });
      const viteVuePlugin: StubVuePlugin = {
        name: "vite:vue",
        api: {
          options: {
            template: { compilerOptions: { expressionPlugins: ["typescript"] } },
          },
        },
      };
      await runConfigResolved(plugins, projectRoot, [viteVuePlugin], "build");

      const configPlugin = plugins.find((plugin) => {
        return typeof plugin === "object" && !!plugin && "name" in plugin
          && plugin.name === "vue-pom-generator-config";
      }) as { buildStart?: () => void } | undefined;
      if (!configPlugin?.buildStart) {
        throw new Error("config plugin buildStart not found");
      }

      const transforms = viteVuePlugin.api.options.template.compilerOptions.nodeTransforms as NodeTransform[];
      const { parse, compileTemplate } = await import("@vue/compiler-sfc");
      const filename = toPosixSlashes(path.join(projectRoot, "src", "views", "HomeView.vue"));
      const wrapperPath = path.join(projectRoot, "src", "components", "ImmyButton.vue");
      const source = fs.readFileSync(filename, "utf8");
      const { descriptor } = parse(source, { filename });
      const compile = () => compileTemplate({
        id: filename,
        filename,
        source: descriptor.template?.content ?? "",
        compilerOptions: {
          prefixIdentifiers: true,
          nodeTransforms: transforms,
        },
      });

      const realpath = fs.realpathSync.bind(fs);
      let retarget = false;
      const realpathSpy = vi.spyOn(fs, "realpathSync").mockImplementation((p) => {
        if (retarget && path.resolve(String(p)) === path.resolve(filename)) {
          return path.join(projectRoot, "src", "views", "OtherView.vue");
        }
        return realpath(p);
      });
      const readSpy = vi.spyOn(fs, "readFileSync");
      const wrapperReads = () => readSpy.mock.calls
        .filter(([file]) => typeof file === "string" && path.resolve(file) === path.resolve(wrapperPath))
        .length;

      try {
        const first = compile();
        expect(first.errors).toHaveLength(0);
        expect(first.code).toContain("HomeView");
        expect(first.code).toContain("button");
        const readsAfterFirst = wrapperReads();
        expect(readsAfterFirst).toBeGreaterThan(0);

        fs.writeFileSync(wrapperPath, "<template><a v-bind=\"$attrs\" href=\"/somewhere\"><slot /></a></template>");
        retarget = true;

        const stale = compile();
        expect(stale.code).toContain("HomeView");
        expect(stale.code).not.toContain("OtherView");
        expect(wrapperReads()).toBe(readsAfterFirst);

        configPlugin.buildStart();

        const fresh = compile();
        expect(fresh.errors).toHaveLength(0);
        expect(fresh.code).toContain("OtherView");
        expect(fresh.code).not.toContain("HomeView");
        expect(fresh.code).toContain("link");
        expect(wrapperReads()).toBeGreaterThan(readsAfterFirst);
      }
      finally {
        realpathSpy.mockRestore();
        readSpy.mockRestore();
      }
    });
  });

  it("fails fast when vuePluginOwnership is external but no resolved vite:vue plugin exists", async () => {
    const plugins = createVuePomGeneratorPlugins({
      vuePluginOwnership: "external",
      generation: false,
    });

    await expect(runConfigResolved(plugins)).rejects.toThrow("vuePluginOwnership=\"external\"");
  });

  it("fails fast when runtime annotator sourceAttribute is not a data-* attribute", async () => {
    const plugins = createVuePomGeneratorPlugins({
      generation: false,
      runtime: {
        annotator: {
          enabled: true,
          sourceAttribute: "aria-label",
        },
      },
    });

    await expect(runConfigResolved(plugins)).rejects.toThrow("runtime.annotator.sourceAttribute");
  });

  it("fails fast when runtime annotator metadataAttributePrefix is not a data-* attribute", async () => {
    const plugins = createVuePomGeneratorPlugins({
      generation: false,
      runtime: {
        annotator: {
          enabled: true,
          metadataAttributePrefix: "pom-metadata",
        },
      },
    });

    await expect(runConfigResolved(plugins)).rejects.toThrow("runtime.annotator.metadataAttributePrefix");
  });

  it("includes build/serve support plugins when generation is enabled", () => {
    const plugins = createVuePomGeneratorPlugins({
      generation: {
        // keep generation enabled but avoid any repo-specific requirements
        outDir: "./tests/playwright/generated",
      },
    });

    const names = plugins
      .map(p => (typeof p === "object" && p && "name" in p ? (p as { name?: string }).name : undefined))
      .filter((v): v is string => typeof v === "string");

    expect(names).toContain("vue-pom-generator-build");
    expect(names).toContain("vue-pom-generator-dev");
  });

  it("accepts split Playwright output structure", async () => {
    const plugins = createVuePomGeneratorPlugins({
      generation: {
        outDir: "./tests/playwright/generated",
        playwright: {
          outputStructure: "split",
        },
      },
    });

    await expect(runConfigResolved(plugins)).resolves.toBeUndefined();
  });

  it("accepts Vue Test Utils generation with its default output directory", async () => {
    const plugins = createVuePomGeneratorPlugins({
      generation: {
        vueTestUtils: {},
      },
    });

    await expect(runConfigResolved(plugins)).resolves.toBeUndefined();
  });

  it("fails fast for an empty Vue Test Utils output directory", async () => {
    const plugins = createVuePomGeneratorPlugins({
      generation: {
        vueTestUtils: { outDir: "   " },
      },
    });

    await expect(runConfigResolved(plugins)).rejects.toThrow("generation.vueTestUtils.outDir");
  });

  it("fails fast when Vue Test Utils and Playwright share an output directory", async () => {
    const plugins = createVuePomGeneratorPlugins({
      generation: {
        outDir: "tests/generated",
        vueTestUtils: { outDir: "tests/generated" },
      },
    });

    await expect(runConfigResolved(plugins)).rejects.toThrow("must differ from generation.outDir");
  });

  it("fails fast for invalid injection.viewsDir", async () => {
    const plugins = createVuePomGeneratorPlugins({
      injection: { viewsDir: "   " },
      generation: false,
    });

    await expect(runConfigResolved(plugins)).rejects.toThrow("injection.viewsDir");
  });

  it("fails fast for invalid injection.componentDirs entries", async () => {
    const plugins = createVuePomGeneratorPlugins({
      injection: { componentDirs: ["src/components", "   "] },
      generation: false,
    });

    await expect(runConfigResolved(plugins)).rejects.toThrow("injection.componentDirs");
  });

  it("fails fast for invalid generation.outDir", async () => {
    const plugins = createVuePomGeneratorPlugins({
      generation: { outDir: "   " },
    });

    await expect(runConfigResolved(plugins)).rejects.toThrow("generation.outDir");
  });

  it("fails fast when generation.router is present but router.entry is empty", async () => {
    const plugins = createVuePomGeneratorPlugins({
      generation: {
        outDir: "tests/playwright/generated",
        router: { entry: "   " },
      },
    });

    await expect(runConfigResolved(plugins)).rejects.toThrow("generation.router.entry");
  });

  it("fails fast for invalid generation.playwright.outputStructure", async () => {
    const plugins = createVuePomGeneratorPlugins({
      generation: {
        outDir: "tests/playwright/generated",
        playwright: {
          outputStructure: "directory" as "aggregated",
        },
      },
    });

    await expect(runConfigResolved(plugins)).rejects.toThrow("generation.playwright.outputStructure");
  });
  it("fails fast when generation.router.moduleShims has an empty export list", async () => {
    const plugins = createVuePomGeneratorPlugins({
      generation: {
        outDir: "tests/playwright/generated",
        router: { entry: "src/router.ts", moduleShims: { "@/fake/module": [] } },
      },
    });

    await expect(runConfigResolved(plugins)).rejects.toThrow("generation.router.moduleShims");
  });

  it("fails fast when generation.router.moduleShims uses '*' wildcard export names", async () => {
    const plugins = createVuePomGeneratorPlugins({
      generation: {
        outDir: "tests/playwright/generated",
        router: { entry: "src/router.ts", moduleShims: { "@/fake/module": ["*"] } },
      },
    });

    await expect(runConfigResolved(plugins)).rejects.toThrow("generation.router.moduleShims");
  });

  it("throws a helpful error when plugin-like options are passed", () => {
    const mistakenPluginLikeOptions = {
      name: "vite:vue",
      enforce: "pre",
    } as Parameters<typeof createVuePomGeneratorPlugins>[0];

    expect(() => createVuePomGeneratorPlugins(mistakenPluginLikeOptions)).toThrow("Do not pass vue() into createVuePomGeneratorPlugins(...)");
  });

  it("supports alias and typed config helper exports", () => {
    const config = defineVuePomGeneratorConfig({
      generation: false,
      vueOptions: {
        script: { defineModel: true },
      },
    });

    const plugins = vuePomGenerator(config);
    expect(Array.isArray(plugins)).toBe(true);
    expect(plugins.length).toBeGreaterThan(0);

    const nuxtConfig = defineNuxtPomGeneratorConfig({
      generation: false,
    });
    expect("framework" in nuxtConfig).toBe(false);
  });

  it("fails fast when generation.router.type=\"nuxt\" is used", async () => {
    const plugins = createVuePomGeneratorPlugins({
      generation: {
        outDir: "tests/playwright/generated",
        router: { type: "nuxt" as "vue-router" },
      },
    });

    await expect(runConfigResolved(plugins)).rejects.toThrow("Remove generation.router.type=\"nuxt\"");
  });

  it("patches the resolved vite:vue plugin for auto-detected Nuxt projects", async () => {
    await withTempProject({
      "package.json": JSON.stringify({
        devDependencies: {
          nuxt: "^4.0.0",
        },
      }),
      "app.vue": "<template><div /></template>",
    }, async () => {
      const plugins = createVuePomGeneratorPlugins({
        generation: {
          outDir: "tests/playwright/generated",
        },
      });

      const compilerOptions = await resolveViteVueCompilerOptions(plugins);

      expect(compilerOptions?.nodeTransforms?.length).toBeGreaterThan(0);
      expect(compilerOptions?.expressionPlugins).toContain("typescript");
      expect(compilerOptions?.prefixIdentifiers).toBe(true);
    });
  });

  it("fails fast when auto-detected Nuxt projects cannot find vite:vue to patch", async () => {
    await withTempProject({
      "package.json": JSON.stringify({
        devDependencies: {
          nuxt: "^4.0.0",
        },
      }),
      "app.vue": "<template><div /></template>",
    }, async () => {
      const plugins = createVuePomGeneratorPlugins({
        generation: {
          outDir: "tests/playwright/generated",
        },
      });

      const configPlugin = plugins
        .map((p) => {
          if (typeof p !== "object" || !p || !("name" in p))
            return null;
          return p as ConfigPlugin;
        })
        .find(p => p?.name === "vue-pom-generator-config");

      if (!configPlugin?.configResolved)
        throw new Error("config plugin not found");

      await expect(configPlugin.configResolved({
        root: "/project",
        logger: {
          info() {},
          warn() {},
          error() {},
        },
        plugins: [],
      })).rejects.toThrow("Nuxt bridge could not find vite:vue plugin to patch");
    });
  });
});
