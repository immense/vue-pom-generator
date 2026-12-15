// @vitest-environment node
/**
 * Build–serve parity integration tests.
 *
 * These tests exercise the actual dev-plugin and build-plugin code paths
 * to verify that fixes remain in place. Each test is designed to FAIL
 * if its corresponding fix is reverted.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { CompilerOptions } from "@vue/compiler-dom";
import * as compilerDom from "@vue/compiler-dom";
import type { HmrContext, ViteDevServer } from "vite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateFiles } from "../class-generation";
import type { IComponentDependencies } from "../utils";
import { makeDevPlugin, type DevPluginOverrides } from "./helpers/dev-plugin";
import { asSinglePlugin, hookFn } from "./helpers/typed-mocks";

// Mock generateFiles so the dev plugin doesn't try to write real files
// (which would fail because base-page.ts doesn't exist in the temp dir).
// We're testing the compile path, not file generation.
vi.mock("../class-generation", () => ({
  generateFiles: vi.fn(async () => undefined),
}));

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

interface DevServerStub {
  watcher: {
    add: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
  };
  config: {
    logger: {
      error: ReturnType<typeof vi.fn>;
    };
  };
  restart: ReturnType<typeof vi.fn>;
  ws: {
    send: ReturnType<typeof vi.fn>;
  };
}

function createDevServerStub(): DevServerStub {
  return {
    watcher: {
      add: vi.fn(),
      on: vi.fn(),
    },
    config: {
      logger: {
        error: vi.fn(),
      },
    },
    restart: vi.fn(),
    ws: {
      send: vi.fn(),
    },
  };
}

function getWatcherHandler(server: DevServerStub, event: string) {
  const call = server.watcher.on.mock.calls.find(([name]) => name === event);
  expect(call).toBeTruthy();
  return call![1] as (path: string) => void;
}

function createTmpProjectWithSfc(
  fixture: string,
  filename: string,
): { projectRoot: string; cleanup: () => void } {
  const projectRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "pom-parity-test-"),
  );
  fs.mkdirSync(path.join(projectRoot, "src", "views"), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, "src", "components"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(projectRoot, "src", "components", filename),
    fixture,
  );
  return {
    projectRoot,
    cleanup: () => fs.rmSync(projectRoot, { recursive: true, force: true }),
  };
}

/**
 * The dev plugin's hooks type `server` as `ViteDevServer`. Our stub only mocks
 * the handful of fields the plugin actually touches, so it cannot be assigned
 * directly; narrow through a single typed boundary instead of sprinkling
 * `as any` at every call site.
 */
function asDevServer(stub: DevServerStub): ViteDevServer {
  return stub as object as ViteDevServer;
}

/**
 * Create the dev plugin and run its configureServer hook against a stub server
 * (the standard test setup). Returns both for tests that drive HMR afterwards.
 */
async function startDevPlugin(projectRoot: string, overrides?: DevPluginOverrides) {
  const plugin = asSinglePlugin(makeDevPlugin(projectRoot, overrides));
  const server = createDevServerStub();
  await hookFn(plugin.configureServer)?.(asDevServer(server));
  return { plugin, server };
}

/** The component snapshot handed to the most recent generateFiles call. */
function latestGenerationSnapshot(): Map<string, IComponentDependencies> {
  return vi.mocked(generateFiles).mock.calls.at(-1)?.[0] as Map<string, IComponentDependencies>;
}

// ---------------------------------------------------------------------------
// Test 1: SFC-aware compilation — the dev plugin must pass bindingMetadata
// and inline:true to compilerDom.compile for <script setup> components.
// ---------------------------------------------------------------------------

describe("build–serve parity: dev plugin integration", () => {
  let compileSpy: ReturnType<typeof vi.spyOn>;
  const realCompile = compilerDom.compile;

  beforeEach(() => {
    compileSpy = vi.spyOn(compilerDom, "compile");
    vi.mocked(generateFiles).mockReset();
    vi.mocked(generateFiles).mockImplementation(async () => undefined);
  });

  afterEach(() => {
    compileSpy.mockRestore();
  });

  it("filters startup, hot updates and newly discovered components by absolute path", async () => {
    const { projectRoot, cleanup } = createTmpProjectWithSfc(
      '<template><button @click="save()">Save</button></template>',
      "Included.vue",
    );
    const componentDir = path.join(projectRoot, "src", "components");
    const included = fs.realpathSync(path.join(componentDir, "Included.vue"));
    const excluded = path.join(componentDir, "Excluded.vue");
    const extra = path.join(componentDir, "Extra.vue");
    const invalid = '<template><button data-testid="manual" @click="edit()">Edit</button></template>';
    fs.writeFileSync(excluded, invalid);

    try {
      const linkedSources = path.join(projectRoot, "linked-src");
      fs.symlinkSync(path.join(projectRoot, "src"), linkedSources, "junction");
      const { plugin, server } = await startDevPlugin(projectRoot, {
        getSourceDirs: () => [path.join(linkedSources, "components")],
        includeFile: file => file === included,
      });
      expect([...latestGenerationSnapshot().keys()]).toEqual(["Included"]);

      fs.writeFileSync(extra, invalid);
      getWatcherHandler(server, "add")(extra);
      await hookFn(plugin.handleHotUpdate)?.({ file: excluded } as HmrContext);
      fs.writeFileSync(included, '<template><button @click="publish()">Publish</button></template>');
      await hookFn(plugin.handleHotUpdate)?.({ file: included } as HmrContext);
      await vi.waitFor(() => {
        const entries = latestGenerationSnapshot().get("Included")!.dataTestIdSet;
        expect(Array.from(entries, entry => entry.pom?.generatedActionName)).toContain("clickPublish");
      }, { timeout: 3000 });
      expect([...latestGenerationSnapshot().keys()]).toEqual(["Included"]);
      fs.unlinkSync(included);
      getWatcherHandler(server, "unlink")(included);
      await vi.waitFor(() => expect(latestGenerationSnapshot().size).toBe(0), { timeout: 3000 });
      expect(server.config.logger.error).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it.each(["add", "unlink", "hmr"])("reports a file filter error during %s", async (event) => {
    const { projectRoot, cleanup } = createTmpProjectWithSfc("<template><button /></template>", "Existing.vue");
    try {
      const { plugin, server } = await startDevPlugin(projectRoot, {
        includeFile(file) {
          if (path.basename(file) === "New.vue") throw new Error("filter error");
          return true;
        },
      });
      const file = path.join(projectRoot, "src/components/New.vue");
      if (event === "hmr") {
        expect(() => hookFn(plugin.handleHotUpdate)?.({ file } as HmrContext))
          .toThrow(`[vue-pom-generator] dev generation failed during HMR ${file}: filter error`);
        return;
      }
      getWatcherHandler(server, event)(file);
      await vi.waitFor(() => expect(server.config.logger.error).toHaveBeenCalledWith(
        expect.stringContaining(`watcher ${event} ${file}: Error: filter error`),
      ));
    } finally {
      cleanup();
    }
  });

  it("passes bindingMetadata and inline:true for <script setup> components", async () => {
    const { projectRoot, cleanup } = createTmpProjectWithSfc(
      `<script setup lang="ts">
import { ref } from "vue"
const showDialog = ref(false)
function openDialog() {}
</script>
<template>
  <div>
    <button @click="openDialog()">Open</button>
  </div>
</template>`,
      "MyDialog.vue",
    );

    try {
      await startDevPlugin(projectRoot);

      // Find the compile call for our fixture.
      const calls = compileSpy.mock.calls;
      expect(calls.length).toBeGreaterThan(0);

      const dialogCall = calls.find(
        (c: unknown[]) => (c[1] as CompilerOptions | undefined)?.filename?.includes("MyDialog.vue"),
      );
      expect(dialogCall).toBeTruthy();

      const opts = dialogCall![1] as Record<string, unknown>;

      // The fix: inline should be true for <script setup>.
      expect(opts.inline).toBe(true);

      // The fix: bindingMetadata should include the setup bindings.
      const bindings = opts.bindingMetadata as Record<string, string>;
      expect(bindings).toBeTruthy();
      expect(bindings.showDialog).toBe("setup-ref");
      expect(bindings.openDialog).toBe("setup-const");
    } finally {
      cleanup();
    }
  });

  it("does NOT pass inline:true for Options API components", async () => {
    const { projectRoot, cleanup } = createTmpProjectWithSfc(
      `<script lang="ts">
import { defineComponent, ref } from "vue"
export default defineComponent({
  setup() {
    const count = ref(0)
    return { count }
  },
})
</script>
<template>
  <div>
    <button @click="count++">Increment</button>
  </div>
</template>`,
      "Counter.vue",
    );

    try {
      await startDevPlugin(projectRoot);

      const calls = compileSpy.mock.calls;
      const counterCall = calls.find(
        (c: unknown[]) => (c[1] as CompilerOptions | undefined)?.filename?.includes("Counter.vue"),
      );
      expect(counterCall).toBeTruthy();

      const opts = counterCall![1] as Record<string, unknown>;

      // Options API should NOT get inline mode.
      expect(opts.inline).toBeFalsy();

      // compileScript can't infer bindings from Options API setup() return,
      // so bindingMetadata should be empty or undefined.
      const bindings = opts.bindingMetadata as Record<string, string> | undefined;
      if (bindings) {
        expect(Object.keys(bindings).length).toBe(0);
      }
    } finally {
      cleanup();
    }
  });

  it("does NOT pass inline/bindingMetadata for template-only components", async () => {
    const { projectRoot, cleanup } = createTmpProjectWithSfc(
      '<template><button @click="save()">Save</button></template>',
      "SimpleButton.vue",
    );

    try {
      await startDevPlugin(projectRoot);

      const calls = compileSpy.mock.calls;
      const simpleCall = calls.find(
        (c: unknown[]) => (c[1] as CompilerOptions | undefined)?.filename?.includes("SimpleButton.vue"),
      );
      expect(simpleCall).toBeTruthy();

      const opts = simpleCall![1] as Record<string, unknown>;

      // No script block → no bindings, no inline.
      expect(opts.inline).toBeFalsy();
      expect(opts.bindingMetadata).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  // -----------------------------------------------------------------------
  // Test 2: existingIdBehavior forwarding
  // Before the fix, existingIdBehavior was hardcoded to "preserve".
  // -----------------------------------------------------------------------

  it("forwards existingIdBehavior='error' from config (rejects on existing testid)", async () => {
    const { projectRoot, cleanup } = createTmpProjectWithSfc(
      '<template><button data-testid="manual-id" @click="save()">Save</button></template>',
      "Existing.vue",
    );

    try {
      const plugin = asSinglePlugin(makeDevPlugin(projectRoot, {
        existingIdBehavior: "error",
      }));
      const server = createDevServerStub();

      // With existingIdBehavior: "error", the dev plugin should reject
      // because the fixture already has a data-testid attribute.
      await expect(
        hookFn(plugin.configureServer)?.(asDevServer(server)),
      ).rejects.toThrow();
    } finally {
      cleanup();
    }
  });

  it("existingIdBehavior='preserve' does NOT reject on existing testid", async () => {
    const { projectRoot, cleanup } = createTmpProjectWithSfc(
      '<template><button data-testid="manual-id" @click="save()">Save</button></template>',
      "Existing.vue",
    );

    try {
      await startDevPlugin(projectRoot, {
        existingIdBehavior: "preserve",
      });

      // Should NOT throw.
    } finally {
      cleanup();
    }
  });

  it("removes deleted components from the regenerated snapshot", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pom-parity-delete-"));
    fs.mkdirSync(path.join(projectRoot, "src", "components"), { recursive: true });
    fs.mkdirSync(path.join(projectRoot, "src", "views"), { recursive: true });

    const alphaPath = path.join(projectRoot, "src", "components", "Alpha.vue");
    const betaPath = path.join(projectRoot, "src", "components", "Beta.vue");
    fs.writeFileSync(alphaPath, '<template><button @click="save()">Alpha</button></template>');
    fs.writeFileSync(betaPath, '<template><button @click="save()">Beta</button></template>');

    try {
      const { server } = await startDevPlugin(projectRoot);

      const initialSnapshot = latestGenerationSnapshot();
      expect(initialSnapshot.size).toBe(2);

      fs.rmSync(betaPath);
      const unlink = getWatcherHandler(server, "unlink");
      unlink(betaPath);

      await new Promise(resolve => setTimeout(resolve, 900));

      const finalSnapshot = latestGenerationSnapshot();
      expect(finalSnapshot.size).toBe(1);
      expect(finalSnapshot.has("Alpha")).toBe(true);
      expect(finalSnapshot.has("Beta")).toBe(false);
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("preserves the previous component snapshot when incremental recompilation throws", async () => {
    const { projectRoot, cleanup } = createTmpProjectWithSfc(
      '<template><button @click="save()">Recover</button></template>',
      "Recoverable.vue",
    );

    try {
      const { plugin } = await startDevPlugin(projectRoot);

      const initialSnapshot = latestGenerationSnapshot();
      expect(initialSnapshot.size).toBe(1);
      expect(initialSnapshot.has("Recoverable")).toBe(true);

      let intercepted = false;
      compileSpy.mockImplementation((template: string, options?: CompilerOptions) => {
        if (!intercepted && options?.filename?.includes("Recoverable.vue")) {
          intercepted = true;
          throw new Error("transient compile failure");
        }

        return realCompile(template, options);
      });

      await hookFn(plugin.handleHotUpdate)?.({ file: path.join(projectRoot, "src", "components", "Recoverable.vue") } as HmrContext);
      await new Promise(resolve => setTimeout(resolve, 900));

      const finalSnapshot = latestGenerationSnapshot();
      expect(finalSnapshot.size).toBe(1);
      expect(finalSnapshot.has("Recoverable")).toBe(true);
      expect(finalSnapshot.get("Recoverable")?.dataTestIdSet?.size ?? 0).toBeGreaterThan(0);
    } finally {
      cleanup();
    }
  });

  it("keeps a template-less component entry during incremental rebuilds", async () => {
    const { projectRoot, cleanup } = createTmpProjectWithSfc(
      '<template><button @click="save()">TemplateLess</button></template>',
      "TemplateLess.vue",
    );

    const componentPath = path.join(projectRoot, "src", "components", "TemplateLess.vue");

    try {
      const { plugin } = await startDevPlugin(projectRoot);

      const initialSnapshot = latestGenerationSnapshot();
      expect(initialSnapshot.size).toBe(1);
      expect(initialSnapshot.has("TemplateLess")).toBe(true);

      fs.writeFileSync(
        componentPath,
        `<script setup lang="ts">
const count = 1
</script>`,
      );

      await hookFn(plugin.handleHotUpdate)?.({ file: componentPath } as HmrContext);
      await new Promise(resolve => setTimeout(resolve, 900));

      const finalSnapshot = latestGenerationSnapshot();
      expect(finalSnapshot.size).toBe(1);
      expect(finalSnapshot.has("TemplateLess")).toBe(true);
      expect(finalSnapshot.get("TemplateLess")?.dataTestIdSet?.size ?? 0).toBe(0);
    } finally {
      cleanup();
    }
  });

  it("serializes dev generation so hot updates cannot overlap startup writes", async () => {
    const { projectRoot, cleanup } = createTmpProjectWithSfc(
      '<template><button @click="save()">Serialize</button></template>',
      "Serialize.vue",
    );

    const componentPath = path.join(projectRoot, "src", "components", "Serialize.vue");

    try {
      let inFlight = 0;
      let maxInFlight = 0;
      const releases: Array<() => void> = [];

      vi.mocked(generateFiles).mockImplementation(async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise<void>(resolve => releases.push(resolve));
        inFlight -= 1;
      });

      const plugin = asSinglePlugin(makeDevPlugin(projectRoot));
      const server = createDevServerStub();
      const configurePromise = hookFn(plugin.configureServer)?.(asDevServer(server));

      await new Promise(resolve => setTimeout(resolve, 100));
      expect(vi.mocked(generateFiles).mock.calls.length).toBe(1);
      expect(inFlight).toBe(1);

      await hookFn(plugin.handleHotUpdate)?.({ file: componentPath } as HmrContext);
      await new Promise(resolve => setTimeout(resolve, 900));

      expect(maxInFlight).toBe(1);
      expect(vi.mocked(generateFiles).mock.calls.length).toBe(1);

      releases.shift()?.();
      await configurePromise;

      await new Promise(resolve => setTimeout(resolve, 900));
      expect(vi.mocked(generateFiles).mock.calls.length).toBe(2);
      expect(maxInFlight).toBe(1);

      releases.shift()?.();
    } finally {
      cleanup();
    }
  });

  it("scans configured source dirs relative to cwd when Nuxt serve resolves config.root to the app subdirectory", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pom-parity-nuxt-root-"));
    fs.mkdirSync(path.join(projectRoot, "app", "components"), { recursive: true });
    fs.writeFileSync(
      path.join(projectRoot, "app", "components", "NuxtRooted.vue"),
      '<template><button @click="save()">NuxtRooted</button></template>',
    );

    const originalCwd = process.cwd();

    try {
      process.chdir(projectRoot);

      const appRoot = path.join(projectRoot, "app");
      await startDevPlugin(appRoot, {
        getPageDirs: () => ["app/pages"],
        getComponentDirs: () => ["app/components"],
        getLayoutDirs: () => ["app/layouts"],
        getViewsDir: () => "views",
        getSourceDirs: () => ["app/pages", "app/components", "app/layouts"],
        projectRootRef: { current: appRoot },
        normalizedBasePagePath: path.posix.normalize(path.join(appRoot, "base-page.ts")),
        basePageClassPath: path.join(appRoot, "base-page.ts"),
      });

      const snapshot = latestGenerationSnapshot();
      expect(snapshot.size).toBe(1);
      expect(snapshot.has("NuxtRooted")).toBe(true);
    } finally {
      process.chdir(originalCwd);
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});
