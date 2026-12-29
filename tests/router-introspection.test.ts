// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import { toPosixSlashes } from "../plugin/path-utils";
import { introspectNuxtPages, parseRouterFileFromCwd } from "../router-introspection";
import { renderTypeScriptLines } from "../typescript-codegen";

const fixturesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

function readFixture(fixtureName: string): string {
  return fs.readFileSync(path.join(fixturesDir, fixtureName), "utf8");
}

function writeFile(filePath: string, content: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const normalizedContent = filePath.endsWith(".ts") || filePath.endsWith(".tsx") || filePath.endsWith(".mts") || filePath.endsWith(".cts") || filePath.endsWith(".d.ts")
    ? renderTypeScriptLines(content.replace(/\r\n/g, "\n").split("\n"))
    : content;
  fs.writeFileSync(filePath, normalizedContent, "utf8");
}

function writeTypeScriptFile(filePath: string, lines: string[]) {
  writeFile(filePath, lines.join("\n"));
}

function ensureTempNodeModules(tempRoot: string) {
  // parseRouterFileFromCwd creates an internal Vite server rooted at the router entry folder.
  // For bare imports like "vue-router" to resolve, that folder needs to be able to find a
  // node_modules up its directory chain. Since our temp dir lives in OS tmp, wire in a
  // node_modules symlink pointing back at the frontend workspace.
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const frontendNodeModules = path.resolve(thisDir, "..", "node_modules");
  const tempNodeModules = path.join(tempRoot, "node_modules");
  if (!fs.existsSync(tempNodeModules)) {
    fs.symlinkSync(frontendNodeModules, tempNodeModules, "dir");
  }
}

function getComponentNamingOptions(tempRoot: string, sourceDirs: string[]) {
  return {
    projectRoot: tempRoot,
    viewsDirAbs: path.join(tempRoot, "src", "views"),
    sourceDirs: ["src/views", ...sourceDirs],
  };
}

const domShimGlobalNames = [
  "window",
  "document",
  "location",
  "self",
  "navigator",
  "history",
  "MutationObserver",
  "ResizeObserver",
  "IntersectionObserver",
  "requestIdleCallback",
  "requestAnimationFrame",
  "localStorage",
  "sessionStorage",
  "HTMLAnchorElement",
] as const;

type GlobalSnapshot = {
  descriptor: PropertyDescriptor | undefined;
  value: object | undefined;
  hasOwnProperty: boolean;
};

function captureGlobalSnapshot(names: readonly string[]) {
  return new Map<string, GlobalSnapshot>(names.map(name => [
    name,
    {
      descriptor: Object.getOwnPropertyDescriptor(globalThis, name),
      value: Reflect.get(globalThis, name),
      hasOwnProperty: Object.prototype.hasOwnProperty.call(globalThis, name),
    },
  ]));
}

function expectGlobalSnapshotRestored(snapshot: Map<string, GlobalSnapshot>) {
  for (const [name, expected] of snapshot.entries()) {
    expect(Object.getOwnPropertyDescriptor(globalThis, name)).toEqual(expected.descriptor);
    expect(Reflect.get(globalThis, name)).toBe(expected.value);
    expect(Object.prototype.hasOwnProperty.call(globalThis, name)).toBe(expected.hasOwnProperty);
  }
}

describe("parseRouterFileFromCwd", () => {
  it("extracts route name/path maps and route meta (params/query)", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-router-"));

    try {
      ensureTempNodeModules(tempRoot);

      // These files are never actually parsed as Vue SFCs during introspection; they are stubbed.
      // But Vite's resolver still expects them to exist on disk.
      const stubViewContent = readFixture("StubView.vue");
      writeFile(path.join(tempRoot, "UsersView.vue"), stubViewContent);
      writeFile(path.join(tempRoot, "ThingsView.vue"), stubViewContent);

      const routerEntry = path.join(tempRoot, "router.ts");
      writeTypeScriptFile(
        routerEntry,
        [
          "import { createMemoryHistory, createRouter } from 'vue-router';",
          "import UsersView from './UsersView.vue';",
          "import ThingsView from './ThingsView.vue';",
          "",
          "export default function makeRouter() {",
          "  return createRouter({",
          "    history: createMemoryHistory(),",
          "    routes: [",
          "      {",
          "        path: '/users/:id',",
          "        name: 'users',",
          "        component: UsersView,",
          "        props: (route) => ({ id: route.params.id, q: route.query.q }),",
          "      },",
          "      {",
          "        path: '/things/:thingId?',",
          "        name: 'things',",
          "        component: ThingsView,",
          "        props: (route) => ({ thingId: route.params.thingId }),",
          "      },",
          "    ],",
          "  });",
          "}",
          "",
        ],
      );

      const result = await parseRouterFileFromCwd(routerEntry);

      // name map is keyed by toPascalCase(route.name)
      expect(result.routeNameMap.get("Users")).toBe("UsersView");
      expect(result.routeNameMap.get("Things")).toBe("ThingsView");

      expect(result.routePathMap.get("/users/:id")).toBe("UsersView");
      expect(result.routePathMap.get("/things/:thingId?")).toBe("ThingsView");

      const usersMeta = result.routeMetaEntries.find(e => e.componentName === "UsersView");
      expect(usersMeta).toBeTruthy();
      expect(usersMeta!.params).toEqual([{ name: "id", optional: false }]);
      expect(usersMeta!.query).toEqual(["q"]);
      expect(usersMeta!.pathTemplate).toContain("__VUE_TESTID_PARAM__id__");

      const thingsMeta = result.routeMetaEntries.find(e => e.componentName === "ThingsView");
      expect(thingsMeta).toBeTruthy();
      expect(thingsMeta!.params).toEqual([{ name: "thingId", optional: true }]);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it("collects the component files each route renders, parents and named views included", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-router-files-"));

    try {
      ensureTempNodeModules(tempRoot);
      const stubViewContent = readFixture("StubView.vue");
      for (const name of ["OrgShell", "OrgSettings", "OrgSidebar", "ItemView"])
        writeFile(path.join(tempRoot, `${name}.vue`), stubViewContent);

      const routerEntry = path.join(tempRoot, "router.ts");
      writeTypeScriptFile(routerEntry, [
        "import { createMemoryHistory, createRouter } from 'vue-router';",
        "import OrgShell from './OrgShell.vue';",
        "import OrgSettings from './OrgSettings.vue';",
        "",
        "export default function makeRouter() {",
        "  return createRouter({",
        "    history: createMemoryHistory(),",
        "    routes: [",
        "      { path: '/org/:orgId(\\\\d+)', name: 'org', component: OrgShell, children: [",
        "        { path: 'settings', alias: 'prefs', name: 'org-settings', components: { default: OrgSettings, sidebar: () => import('./OrgSidebar.vue') } },",
        "      ] },",
        "    ],",
        "  });",
        "}",
        "",
      ]);

      const result = await parseRouterFileFromCwd(routerEntry, { collectComponentFiles: true });
      const filesByPath = Object.fromEntries(result.routeMetaEntries.map(entry => [
        entry.path,
        entry.componentFiles?.map(file => path.basename(file)),
      ]));
      expect(filesByPath).toEqual({
        "/org/:orgId(\\d+)": ["OrgShell.vue"],
        "/org/:orgId(\\d+)/settings": ["OrgShell.vue", "OrgSettings.vue", "OrgSidebar.vue"],
        "/org/:orgId(\\d+)/prefs": ["OrgShell.vue", "OrgSettings.vue", "OrgSidebar.vue"],
      });

      // Without the option, introspection is unchanged and lists no files.
      const plain = await parseRouterFileFromCwd(routerEntry);
      expect(plain.routeMetaEntries.every(entry => entry.componentFiles === undefined)).toBe(true);

      // An unnamed route whose pattern does not match itself cannot be placed in the tree.
      writeTypeScriptFile(routerEntry, [
        "import { createMemoryHistory, createRouter } from 'vue-router';",
        "import ItemView from './ItemView.vue';",
        "",
        "export default function makeRouter() {",
        "  return createRouter({ history: createMemoryHistory(), routes: [{ path: '/items/:id(\\\\d+)', component: ItemView }] });",
        "}",
        "",
      ]);
      await expect(parseRouterFileFromCwd(routerEntry, { collectComponentFiles: true }))
        .rejects
        .toThrow("Cannot resolve the parent routes of unnamed route \"/items/:id(\\d+)\"");
      expect((await parseRouterFileFromCwd(routerEntry)).routeMetaEntries).toHaveLength(1);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it("restores temporary DOM globals after router introspection", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-router-globals-"));

    try {
      ensureTempNodeModules(tempRoot);

      const stubViewContent = readFixture("StubView.vue");
      writeFile(path.join(tempRoot, "UsersView.vue"), stubViewContent);

      const routerEntry = path.join(tempRoot, "router.ts");
      writeTypeScriptFile(
        routerEntry,
        [
          "import { createMemoryHistory, createRouter } from 'vue-router';",
          "import UsersView from './UsersView.vue';",
          "",
          "export default function makeRouter() {",
          "  return createRouter({",
          "    history: createMemoryHistory(),",
          "    routes: [",
          "      { path: '/users', name: 'users', component: UsersView },",
          "    ],",
          "  });",
          "}",
          "",
        ],
      );

      const snapshot = captureGlobalSnapshot(domShimGlobalNames);

      try {
        const result = await parseRouterFileFromCwd(routerEntry);
        expect(result.routeNameMap.get("Users")).toBe("UsersView");
      } finally {
        expectGlobalSnapshotRestored(snapshot);
      }
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it("supports module shims while introspecting the router", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-router-shims-"));

    try {
      ensureTempNodeModules(tempRoot);

      const stubViewContent = readFixture("StubView.vue");
      writeFile(path.join(tempRoot, "UsersView.vue"), stubViewContent);

      const routerEntry = path.join(tempRoot, "router.ts");
      writeTypeScriptFile(
        routerEntry,
        [
          "import { createMemoryHistory, createRouter } from 'vue-router';",
          "import UsersView from './UsersView.vue';",
          "import { getAppInsights } from '@/config/app-insights';",
          "import { useAppAlertsStore } from '@/store/pinia/app-alert-store';",
          "import { usePermissionStore } from '@/store/pinia/permission-store';",
          "",
          "export default function makeRouter() {",
          "  getAppInsights()?.startTrackPage?.('Users');",
          "  useAppAlertsStore().clear();",
          "  usePermissionStore().can('users:view');",
          "  return createRouter({",
          "    history: createMemoryHistory(),",
          "    routes: [",
          "      { path: '/users', name: 'users', component: UsersView },",
          "    ],",
          "  });",
          "}",
          "",
        ],
      );

      const result = await parseRouterFileFromCwd(routerEntry, {
        moduleShims: {
          "@/config/app-insights": {
            getAppInsights: () => ({ startTrackPage() {}, stopTrackPage() {} }),
          },
          "@/store/pinia/app-alert-store": ["useAppAlertsStore"],
          "@/store/pinia/permission-store": ["usePermissionStore"],
        },
      });

      expect(result.routeNameMap.get("Users")).toBe("UsersView");
      expect(result.routePathMap.get("/users")).toBe("UsersView");
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it("resolves lazy route components using canonical names derived from file paths", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-router-lazy-"));

    try {
      ensureTempNodeModules(tempRoot);

      const stubViewContent = readFixture("StubView.vue");
      writeFile(path.join(tempRoot, "src", "views", "msp-instances", "List.vue"), stubViewContent);
      writeFile(path.join(tempRoot, "src", "views", "denied-domains", "List.vue"), stubViewContent);

      const routerEntry = path.join(tempRoot, "src", "router.ts");
      writeTypeScriptFile(
        routerEntry,
        [
          "import { createMemoryHistory, createRouter } from 'vue-router';",
          "",
          "export default function makeRouter() {",
          "  return createRouter({",
          "    history: createMemoryHistory(),",
          "    routes: [",
          "      {",
          "        path: '/msp-instances',",
          "        name: 'msp-instances',",
          "        component: () => import('@/views/msp-instances/List.vue'),",
          "      },",
          "      {",
          "        path: '/denied-domains',",
          "        name: 'denied-domains',",
          "        component: () => import('@/views/denied-domains/List.vue'),",
          "      },",
          "    ],",
          "  });",
          "}",
          "",
        ],
      );

      const result = await parseRouterFileFromCwd(routerEntry, {
        componentNaming: getComponentNamingOptions(tempRoot, ["src/views/msp-instances"]),
      });

      expect(result.routeNameMap.get("MspInstances")).toBe("List");
      expect(result.routeNameMap.get("DeniedDomains")).toBe("DeniedDomainsList");
      expect(result.routePathMap.get("/msp-instances")).toBe("List");
      expect(result.routePathMap.get("/denied-domains")).toBe("DeniedDomainsList");

      const listMeta = result.routeMetaEntries.find(e => e.componentName === "List");
      const deniedDomainsMeta = result.routeMetaEntries.find(e => e.componentName === "DeniedDomainsList");

      expect(listMeta?.pathTemplate).toBe("/msp-instances");
      expect(deniedDomainsMeta?.pathTemplate).toBe("/denied-domains");
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it("fails fast when module shims use '*' wildcard export names", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-router-shims-star-"));

    try {
      ensureTempNodeModules(tempRoot);

      const stubViewContent = readFixture("StubView.vue");
      writeFile(path.join(tempRoot, "UsersView.vue"), stubViewContent);

      const routerEntry = path.join(tempRoot, "router.ts");
      writeTypeScriptFile(
        routerEntry,
        [
          "import { createMemoryHistory, createRouter } from 'vue-router';",
          "import UsersView from './UsersView.vue';",
          "import { getAppInsights } from '@/config/app-insights';",
          "",
          "export default function makeRouter() {",
          "  getAppInsights();",
          "  return createRouter({",
          "    history: createMemoryHistory(),",
          "    routes: [",
          "      { path: '/users', name: 'users', component: UsersView },",
          "    ],",
          "  });",
          "}",
          "",
        ],
      );

      await expect(() =>
        parseRouterFileFromCwd(routerEntry, {
          moduleShims: {
            "@/config/app-insights": ["*"],
          },
        })
      ).rejects.toThrow("does not support '*'");
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it("does not evaluate router imports that are only reached from navigation guards", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-router-lazy-imports-"));

    try {
      ensureTempNodeModules(tempRoot);
      writeFile(path.join(tempRoot, "UsersView.vue"), readFixture("StubView.vue"));
      writeTypeScriptFile(path.join(tempRoot, "boom.ts"), [
        "export function fail() {}",
        "throw new Error('unused router import was evaluated');",
        "",
      ]);

      const routerEntry = path.join(tempRoot, "router.ts");
      writeTypeScriptFile(routerEntry, [
        "import { createMemoryHistory, createRouter } from 'vue-router';",
        "import UsersView from './UsersView.vue';",
        "import { fail } from './boom';",
        "",
        "export default function makeRouter() {",
        "  const router = createRouter({",
        "    history: createMemoryHistory(),",
        "    routes: [{ path: '/users', name: 'users', component: UsersView }],",
        "  });",
        "  router.beforeEach(() => fail());",
        "  return router;",
        "}",
        "",
      ]);

      const result = await parseRouterFileFromCwd(routerEntry);
      expect(result.routeNameMap.get("Users")).toBe("UsersView");
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it("fails with migration guidance when a router uses import.meta.glob", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-router-glob-"));

    try {
      ensureTempNodeModules(tempRoot);
      writeFile(path.join(tempRoot, "UsersView.vue"), readFixture("StubView.vue"));

      const routerEntry = path.join(tempRoot, "router.ts");
      writeTypeScriptFile(routerEntry, [
        "import { createMemoryHistory, createRouter } from 'vue-router';",
        "",
        "const views = import.meta.glob('./*.vue');",
        "",
        "export default function makeRouter() {",
        "  return createRouter({",
        "    history: createMemoryHistory(),",
        "    routes: Object.entries(views).map(([path, component]) => ({ path, component })),",
        "  });",
        "}",
        "",
      ]);

      await expect(parseRouterFileFromCwd(routerEntry))
        .rejects.toThrow("import.meta.glob is not supported during router introspection");
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it("resolves NodeNext-style .js relative imports to TypeScript source files", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-router-js-extension-"));

    try {
      ensureTempNodeModules(tempRoot);
      writeFile(path.join(tempRoot, "UsersView.vue"), readFixture("StubView.vue"));
      writeTypeScriptFile(path.join(tempRoot, "routes.ts"), [
        "import UsersView from './UsersView.vue';",
        "",
        "export const routes = [{ path: '/users', name: 'users', component: UsersView }];",
        "",
      ]);

      const routerEntry = path.join(tempRoot, "router.ts");
      writeTypeScriptFile(routerEntry, [
        "import { createMemoryHistory, createRouter } from 'vue-router';",
        "import { routes } from './routes.js';",
        "",
        "export default function makeRouter() {",
        "  return createRouter({ history: createMemoryHistory(), routes });",
        "}",
        "",
      ]);

      const result = await parseRouterFileFromCwd(routerEntry);
      expect(result.routeNameMap.get("Users")).toBe("UsersView");
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it("resolves NodeNext .mjs and .cjs imports to .mts and .cts sources", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-router-mts-cts-"));

    try {
      ensureTempNodeModules(tempRoot);
      writeFile(path.join(tempRoot, "UsersView.vue"), readFixture("StubView.vue"));
      writeTypeScriptFile(path.join(tempRoot, "routePath.cts"), [
        "export const usersPath = '/users';",
        "",
      ]);
      writeTypeScriptFile(path.join(tempRoot, "routes.mts"), [
        "import UsersView from './UsersView.vue';",
        "import { usersPath } from './routePath.cjs';",
        "",
        "export const routes = [{ path: usersPath, name: 'users', component: UsersView }];",
        "",
      ]);

      const routerEntry = path.join(tempRoot, "router.ts");
      writeTypeScriptFile(routerEntry, [
        "import { createMemoryHistory, createRouter } from 'vue-router';",
        "import { routes } from './routes.mjs';",
        "",
        "export default function makeRouter() {",
        "  return createRouter({ history: createMemoryHistory(), routes });",
        "}",
        "",
      ]);

      const result = await parseRouterFileFromCwd(routerEntry);
      expect(result.routeNameMap.get("Users")).toBe("UsersView");
      expect(result.routePathMap.get("/users")).toBe("UsersView");
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it("exposes top-level JSON keys as named imports", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-router-json-named-"));

    try {
      ensureTempNodeModules(tempRoot);
      writeFile(path.join(tempRoot, "UsersView.vue"), readFixture("StubView.vue"));
      writeFile(
        path.join(tempRoot, "config.json"),
        JSON.stringify({ basePath: "/users", port: 3000 }),
      );

      const routerEntry = path.join(tempRoot, "router.ts");
      writeTypeScriptFile(routerEntry, [
        "import { createMemoryHistory, createRouter } from 'vue-router';",
        "import UsersView from './UsersView.vue';",
        "import config, { basePath, port } from './config.json';",
        "",
        "export default function makeRouter() {",
        "  return createRouter({",
        "    history: createMemoryHistory(),",
        "    routes: [{ path: `${config.basePath}/${port}`, name: 'users', component: UsersView }],",
        "  });",
        "}",
        "",
      ]);

      const result = await parseRouterFileFromCwd(routerEntry);
      expect(result.routePathMap.get("/users/3000")).toBe("UsersView");
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it("adds introspection context when a router imports a missing package", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-router-missing-package-"));

    try {
      ensureTempNodeModules(tempRoot);
      writeFile(path.join(tempRoot, "UsersView.vue"), readFixture("StubView.vue"));
      const routerEntry = path.join(tempRoot, "router.ts");
      writeTypeScriptFile(routerEntry, [
        "import { createMemoryHistory, createRouter } from 'vue-router';",
        "import UsersView from './UsersView.vue';",
        "import 'missing-router-package';",
        "",
        "export default function makeRouter() {",
        "  return createRouter({",
        "    history: createMemoryHistory(),",
        "    routes: [{ path: '/users', name: 'users', component: UsersView }],",
        "  });",
        "}",
        "",
      ]);

      let message = "";
      try {
        await parseRouterFileFromCwd(routerEntry);
      }
      catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toContain("[vue-pom-generator][router-introspection]");
      expect(message).toContain("missing-router-package");
      expect(message).toContain(routerEntry);
      expect(message).toContain("generation.router.moduleShims");
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it("adds introspection context when vue-router is not installed", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-router-missing-vue-router-"));

    try {
      const routerEntry = path.join(tempRoot, "router.ts");
      writeTypeScriptFile(routerEntry, [
        "export default function makeRouter() {",
        "  return { getRoutes: () => [] };",
        "}",
        "",
      ]);

      let message = "";
      try {
        await parseRouterFileFromCwd(routerEntry);
      }
      catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toContain("[vue-pom-generator][router-introspection]");
      expect(message).toContain("vue-router");
      expect(message).toContain(routerEntry);
      expect(message).toContain("Install vue and vue-router");
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it("matches directory module shims when the router imports the index path", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-router-shim-index-"));

    try {
      ensureTempNodeModules(tempRoot);
      writeFile(path.join(tempRoot, "UsersView.vue"), readFixture("StubView.vue"));
      writeTypeScriptFile(path.join(tempRoot, "store", "index.ts"), [
        "throw new Error('real store module executed');",
        "",
      ]);

      const routerEntry = path.join(tempRoot, "router.ts");
      writeTypeScriptFile(routerEntry, [
        "import { createMemoryHistory, createRouter } from 'vue-router';",
        "import UsersView from './UsersView.vue';",
        "import { useStore } from '@/store/index';",
        "",
        "export default function makeRouter() {",
        "  useStore();",
        "  return createRouter({",
        "    history: createMemoryHistory(),",
        "    routes: [{ path: '/users', name: 'users', component: UsersView }],",
        "  });",
        "}",
        "",
      ]);

      const result = await parseRouterFileFromCwd(routerEntry, {
        moduleShims: { "@/store": ["useStore"] },
      });
      expect(result.routeNameMap.get("Users")).toBe("UsersView");
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it("reports the failing module path when router module evaluation throws", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-router-eval-error-"));

    try {
      ensureTempNodeModules(tempRoot);
      writeFile(path.join(tempRoot, "UsersView.vue"), readFixture("StubView.vue"));
      const failingModulePath = path.join(tempRoot, "throws.ts");
      writeTypeScriptFile(failingModulePath, [
        "throw new Error('router module failed');",
        "",
      ]);

      const routerEntry = path.join(tempRoot, "router.ts");
      writeTypeScriptFile(routerEntry, [
        "import { createMemoryHistory, createRouter } from 'vue-router';",
        "import UsersView from './UsersView.vue';",
        "import './throws';",
        "",
        "export default function makeRouter() {",
        "  return createRouter({",
        "    history: createMemoryHistory(),",
        "    routes: [{ path: '/users', name: 'users', component: UsersView }],",
        "  });",
        "}",
        "",
      ]);

      const failure = await parseRouterFileFromCwd(routerEntry).then(() => null, error => error);
      expect(String(failure)).toContain(path.resolve(failingModulePath));
      expect(String(failure)).toContain("router module failed");
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it("matches relative directory module shims when the router imports the index path", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-router-relative-shim-index-"));

    try {
      ensureTempNodeModules(tempRoot);
      writeFile(path.join(tempRoot, "UsersView.vue"), readFixture("StubView.vue"));
      writeTypeScriptFile(path.join(tempRoot, "store", "index.ts"), [
        "throw new Error('real store module executed');",
        "",
      ]);

      const routerEntry = path.join(tempRoot, "router.ts");
      writeTypeScriptFile(routerEntry, [
        "import { createMemoryHistory, createRouter } from 'vue-router';",
        "import UsersView from './UsersView.vue';",
        "import { useStore } from './store/index';",
        "",
        "export default function makeRouter() {",
        "  useStore();",
        "  return createRouter({",
        "    history: createMemoryHistory(),",
        "    routes: [{ path: '/users', name: 'users', component: UsersView }],",
        "  });",
        "}",
        "",
      ]);

      const result = await parseRouterFileFromCwd(routerEntry, {
        moduleShims: { "./store": ["useStore"] },
      });
      expect(result.routeNameMap.get("Users")).toBe("UsersView");
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it("re-raises lazy module evaluation failures instead of poisoning later accesses", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-router-lazy-failure-"));

    try {
      ensureTempNodeModules(tempRoot);
      writeFile(path.join(tempRoot, "UsersView.vue"), readFixture("StubView.vue"));
      writeTypeScriptFile(path.join(tempRoot, "boom.ts"), [
        "export function fail() {}",
        "throw new Error('lazy boom');",
        "",
      ]);

      const routerEntry = path.join(tempRoot, "router.ts");
      writeTypeScriptFile(routerEntry, [
        "import { createMemoryHistory, createRouter } from 'vue-router';",
        "import UsersView from './UsersView.vue';",
        "import { fail } from './boom';",
        "",
        "export default function makeRouter() {",
        "  const messages: string[] = [];",
        "  try { fail(); } catch (error) { messages.push(error instanceof Error ? error.message : String(error)); }",
        "  try { fail(); } catch (error) { messages.push(error instanceof Error ? error.message : String(error)); }",
        "  throw new Error(messages.join(' || '));",
        "}",
        "",
      ]);

      let message = "";
      try {
        await parseRouterFileFromCwd(routerEntry);
      }
      catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      const occurrences = message.split("boom.ts").length - 1;
      expect(occurrences).toBeGreaterThanOrEqual(2);
      expect(message).not.toContain("Cannot convert undefined or null to object");
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it("reports the candidate path when a router module source cannot be read", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-router-read-error-"));

    try {
      ensureTempNodeModules(tempRoot);
      writeFile(path.join(tempRoot, "UsersView.vue"), readFixture("StubView.vue"));
      const unreadablePath = path.join(tempRoot, "unreadable.ts");
      writeTypeScriptFile(unreadablePath, [
        "export const value = 1;",
        "",
      ]);

      const routerEntry = path.join(tempRoot, "router.ts");
      writeTypeScriptFile(routerEntry, [
        "import { createMemoryHistory, createRouter } from 'vue-router';",
        "import UsersView from './UsersView.vue';",
        "import './unreadable';",
        "",
        "export default function makeRouter() {",
        "  return createRouter({",
        "    history: createMemoryHistory(),",
        "    routes: [{ path: '/users', name: 'users', component: UsersView }],",
        "  });",
        "}",
        "",
      ]);

      const originalReadFileSync = fs.readFileSync;
      const readSpy = vi.spyOn(fs, "readFileSync").mockImplementation((...args) => {
        const [target] = args;
        if (typeof target === "string" && path.resolve(target) === unreadablePath) {
          const error = Object.assign(new Error("permission denied"), { code: "EACCES" });
          throw error;
        }
        return originalReadFileSync(...args);
      });

      try {
        let message = "";
        try {
          await parseRouterFileFromCwd(routerEntry);
        }
        catch (error) {
          message = error instanceof Error ? error.message : String(error);
        }
        expect(message).toContain("[vue-pom-generator][router-introspection]");
        expect(message).toContain("Error while reading module");
        expect(message).toContain(unreadablePath);
      } finally {
        readSpy.mockRestore();
      }
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it("compiles TSX router modules that contain JSX", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-router-tsx-jsx-"));

    try {
      ensureTempNodeModules(tempRoot);
      writeFile(path.join(tempRoot, "UsersView.vue"), readFixture("StubView.vue"));
      writeTypeScriptFile(path.join(tempRoot, "labels.tsx"), [
        "export const routeName = 'users';",
        "export function RouteIcon() { return <span />; }",
        "",
      ]);

      const routerEntry = path.join(tempRoot, "router.ts");
      writeTypeScriptFile(routerEntry, [
        "import { createMemoryHistory, createRouter } from 'vue-router';",
        "import UsersView from './UsersView.vue';",
        "import { routeName } from './labels';",
        "",
        "export default function makeRouter() {",
        "  return createRouter({",
        "    history: createMemoryHistory(),",
        "    routes: [{ path: '/users', name: routeName, component: UsersView }],",
        "  });",
        "}",
        "",
      ]);

      const result = await parseRouterFileFromCwd(routerEntry);
      expect(result.routeNameMap.get("Users")).toBe("UsersView");
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it("reports the JSON file path when a router JSON import is malformed", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-router-malformed-json-"));

    try {
      ensureTempNodeModules(tempRoot);
      writeFile(path.join(tempRoot, "UsersView.vue"), readFixture("StubView.vue"));
      const configPath = path.join(tempRoot, "config.json");
      writeFile(configPath, "{ broken");

      const routerEntry = path.join(tempRoot, "router.ts");
      writeTypeScriptFile(routerEntry, [
        "import { createMemoryHistory, createRouter } from 'vue-router';",
        "import UsersView from './UsersView.vue';",
        "import config from './config.json';",
        "",
        "export default function makeRouter() {",
        "  void config;",
        "  return createRouter({",
        "    history: createMemoryHistory(),",
        "    routes: [{ path: '/users', name: 'users', component: UsersView }],",
        "  });",
        "}",
        "",
      ]);

      await expect(parseRouterFileFromCwd(routerEntry)).rejects.toThrow(configPath);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it("points unsupported router module extensions to moduleShims", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-router-unsupported-module-"));

    try {
      ensureTempNodeModules(tempRoot);
      writeFile(path.join(tempRoot, "UsersView.vue"), readFixture("StubView.vue"));
      writeFile(path.join(tempRoot, "logo.svg"), "<svg />");

      const routerEntry = path.join(tempRoot, "router.ts");
      writeTypeScriptFile(routerEntry, [
        "import { createMemoryHistory, createRouter } from 'vue-router';",
        "import UsersView from './UsersView.vue';",
        "import './logo.svg';",
        "",
        "export default function makeRouter() {",
        "  return createRouter({",
        "    history: createMemoryHistory(),",
        "    routes: [{ path: '/users', name: 'users', component: UsersView }],",
        "  });",
        "}",
        "",
      ]);

      await expect(parseRouterFileFromCwd(routerEntry)).rejects.toThrow("generation.router.moduleShims");
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it("keeps an absolute in-root component path even when the file is missing from disk", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-router-missing-in-root-"));

    try {
      ensureTempNodeModules(tempRoot);
      const missingViewPath = path.join(tempRoot, "src", "views", "MissingView.vue");
      const missingViewPosixPath = toPosixSlashes(missingViewPath);
      const routerEntry = path.join(tempRoot, "src", "router.ts");
      writeTypeScriptFile(
        routerEntry,
        [
          "import { createMemoryHistory, createRouter } from 'vue-router';",
          "",
          `const MissingView = { name: 'MissingView', __file: ${JSON.stringify(missingViewPosixPath)} };`,
          "",
          "export default function makeRouter() {",
          "  return createRouter({",
          "    history: createMemoryHistory(),",
          "    routes: [{ path: '/missing', name: 'missing', component: MissingView }],",
          "  });",
          "}",
          "",
        ],
      );

      const result = await parseRouterFileFromCwd(routerEntry, { collectComponentFiles: true });
      const meta = result.routeMetaEntries.find(entry => entry.pathTemplate === "/missing");

      expect(meta?.componentName).toBe("MissingView");
      expect(meta?.componentFiles).toEqual([path.normalize(missingViewPosixPath)]);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it("uses custom Nuxt page directories when deriving route metadata", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-router-nuxt-pages-"));

    try {
      const stubViewContent = readFixture("StubView.vue");
      const pageDir = path.join(tempRoot, "app", "views");
      writeFile(path.join(pageDir, "administration", "users", "index.vue"), stubViewContent);
      writeFile(path.join(pageDir, "reports", "[id].vue"), stubViewContent);

      const result = await introspectNuxtPages(tempRoot, {
        pageDirs: [pageDir],
        collectComponentFiles: true,
      });

      expect(result.routePathMap.get("/administration/users")).toBe("AdministrationUsersIndex");

      const usersMeta = result.routeMetaEntries.find(entry => entry.componentName === "AdministrationUsersIndex");
      expect(usersMeta?.pathTemplate).toBe("/administration/users");

      const reportMeta = result.routeMetaEntries.find(entry => entry.pathTemplate === "/reports/:id");
      expect(reportMeta?.params).toEqual([{ name: "id", optional: false }]);
      expect(reportMeta?.path).toBe("/reports/:id");
      expect(reportMeta?.componentFiles).toEqual([path.join(pageDir, "reports", "[id].vue")]);

      const plain = await introspectNuxtPages(tempRoot, { pageDirs: [pageDir] });
      expect(plain.routeMetaEntries.every(entry => entry.componentFiles === undefined)).toBe(true);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
