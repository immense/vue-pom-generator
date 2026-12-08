// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveGenerationSupportOptions } from "../plugin/resolved-generation-options";
import { createDevProcessorPlugin } from "../plugin/internal/dev-plugin";
import type { PlaywrightOutputStructure } from "../plugin/types";
import type { IComponentDependencies, NativeWrappersMap } from "../utils";

interface CreateTestIdTransformOptions {
  existingIdBehavior?: string;
  nameCollisionBehavior?: string;
  missingSemanticNameBehavior?: string;
  testIdAttribute?: string;
  warn?: (message: string) => void;
  vueFilesPathMap?: Map<string, string>;
  wrapperSearchRoots?: string[];
}

type CreateTestIdTransformCall = [
  string,
  Map<string, IComponentDependencies>,
  NativeWrappersMap,
  string[],
  string,
  CreateTestIdTransformOptions,
];

type GenerateFilesCall = [
  Map<string, IComponentDependencies>,
  Map<string, string>,
  string,
  {
    pageDirs?: string[];
    componentDirs?: string[];
    layoutDirs?: string[];
    typescriptOutputStructure?: PlaywrightOutputStructure;
    routeMetaByComponent?: Record<string, { template: string }>;
    routeMetaEntries?: Array<{ pathTemplate: string }>;
  },
];

interface DevServerStub {
  watcher: {
    add: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
  };
  restart: ReturnType<typeof vi.fn>;
  config: {
    logger: {
      error: ReturnType<typeof vi.fn>;
      info: ReturnType<typeof vi.fn>;
      warn: ReturnType<typeof vi.fn>;
    };
  };
  ws: {
    send: ReturnType<typeof vi.fn>;
  };
}

const mocks = vi.hoisted(() => ({
  createTestIdTransform: vi.fn((..._args: CreateTestIdTransformCall) => () => {}),
  generateFiles: vi.fn(async (..._args: GenerateFilesCall) => undefined),
  parseRouterFileFromCwd: vi.fn(),
}));

vi.mock("../transform", () => ({
  createTestIdTransform: mocks.createTestIdTransform,
}));

vi.mock("../router-introspection", () => ({
  parseRouterFileFromCwd: mocks.parseRouterFileFromCwd,
  introspectNuxtPages: vi.fn(),
}));

vi.mock("../class-generation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../class-generation")>();
  return { ...actual, generateFiles: mocks.generateFiles };
});

function createDevServerStub(): DevServerStub {
  const server = {
    watcher: {
      add: vi.fn(),
      on: vi.fn(),
    },
    restart: vi.fn(),
    config: {
      logger: {
        error: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
      },
    },
    ws: {
      send: vi.fn(),
    },
  };

  return server;
}

async function waitForCallCount(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("Timed out waiting for dev generation");
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

describe("dev processor option plumbing", () => {
  beforeEach(() => {
    mocks.createTestIdTransform.mockReset();
    mocks.createTestIdTransform.mockImplementation((..._args: CreateTestIdTransformCall) => () => {});
    mocks.generateFiles.mockReset();
    mocks.generateFiles.mockImplementation(async (..._args: GenerateFilesCall) => undefined);
    mocks.parseRouterFileFromCwd.mockReset();
  });

  it("passes collision and route context options into snapshot generation", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-generator-dev-"));

    try {
      fs.mkdirSync(path.join(projectRoot, "src", "views"), { recursive: true });
      fs.writeFileSync(
        path.join(projectRoot, "src", "views", "MyPage.vue"),
        "<template><button>Save</button></template>",
        "utf8",
      );

      const warn = vi.fn();
      const wrapperSearchRoots = [path.join(projectRoot, "shared-wrappers")];
      const basePageClassPath = path.join(projectRoot, "base-page.ts");

      const plugin = createDevProcessorPlugin({
        elementMetadata: new Map(),
        nativeWrappers: {},
        optionKeyAttribute: {},
        skipTestIdGenerationInsideComponents: [],
        getPageDirs: () => ["src/views"],
        getComponentDirs: () => ["src/components"],
        getLayoutDirs: () => ["src/layouts"],
        getViewsDir: () => "src/views",
        getSourceDirs: () => ["src/views", "src/components", "src/layouts"],
        getWrapperSearchRoots: () => wrapperSearchRoots,
        projectRootRef: { current: projectRoot },
        normalizedBasePagePath: path.posix.normalize(basePageClassPath),
        basePageClassPath,
        generation: resolveGenerationSupportOptions({
          customPomAttachments: [],
          nameCollisionBehavior: "error",
          typescriptOutputStructure: "split",
          testIdAttribute: "data-testid",
          routerAwarePoms: false,
        }),
        getResolvedRouterEntry: () => undefined,
        loggerRef: {
          current: {
            info() {},
            debug() {},
            warn,
          },
        },
      });

      const devPlugin = plugin as { configureServer?: (server: DevServerStub) => void | Promise<void> };
      const server = createDevServerStub();
      const configureServer = devPlugin.configureServer;
      if (!configureServer) {
        throw new Error("Expected configureServer to exist");
      }
      await configureServer(server);

      await waitForCallCount(() => mocks.generateFiles.mock.calls.length > 0);

      expect(mocks.createTestIdTransform).toHaveBeenCalledTimes(1);
      const transformCall = mocks.createTestIdTransform.mock.calls[0];
      if (!transformCall) {
        throw new Error("Expected createTestIdTransform to be called");
      }
      const transformOptions = transformCall[5];

      expect(transformCall[4]).toBe(path.resolve(projectRoot, "src", "views"));
      expect(transformOptions).toMatchObject({
        existingIdBehavior: "error",
        nameCollisionBehavior: "error",
        testIdAttribute: "data-testid",
        wrapperSearchRoots,
      });
      expect(transformOptions.warn).toBeTypeOf("function");
      transformOptions.warn?.("collision");
      expect(warn).toHaveBeenCalledWith("collision");
      expect(transformOptions.vueFilesPathMap?.get("MyPage")).toBe(path.join(projectRoot, "src", "views", "MyPage.vue"));

      const generateCall = mocks.generateFiles.mock.calls[0];
      if (!generateCall) {
        throw new Error("Expected generateFiles to be called");
      }
      const generateOptions = generateCall[3];

      expect(generateOptions).toMatchObject({
        pageDirs: ["src/views"],
        componentDirs: ["src/components"],
        layoutDirs: ["src/layouts"],
        typescriptOutputStructure: "split",
      });
    }
    finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("does not pass a legacy semantic fallback override into the transform", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-generator-dev-default-strict-"));

    try {
      fs.mkdirSync(path.join(projectRoot, "src", "views"), { recursive: true });
      fs.writeFileSync(
        path.join(projectRoot, "src", "views", "MyPage.vue"),
        "<template><button>Save</button></template>",
        "utf8",
      );

      const plugin = createDevProcessorPlugin({
        elementMetadata: new Map(),
        nativeWrappers: {},
        optionKeyAttribute: {},
        skipTestIdGenerationInsideComponents: [],
        getPageDirs: () => ["src/views"],
        getComponentDirs: () => ["src/components"],
        getLayoutDirs: () => ["src/layouts"],
        getViewsDir: () => "src/views",
        getSourceDirs: () => ["src/views", "src/components", "src/layouts"],
        getWrapperSearchRoots: () => [],
        projectRootRef: { current: projectRoot },
        normalizedBasePagePath: path.posix.normalize(path.join(projectRoot, "base-page.ts")),
        basePageClassPath: path.join(projectRoot, "base-page.ts"),
        generation: resolveGenerationSupportOptions({
          customPomAttachments: [],
          nameCollisionBehavior: "error",
          testIdAttribute: "data-testid",
          routerAwarePoms: false,
        }),
        getResolvedRouterEntry: () => undefined,
        loggerRef: {
          current: {
            info() {},
            debug() {},
            warn() {},
          },
        },
      });

      const devPlugin = plugin as { configureServer?: (server: DevServerStub) => void | Promise<void> };
      const configureServer = devPlugin.configureServer;
      if (!configureServer) {
        throw new Error("Expected configureServer to exist");
      }

      await configureServer(createDevServerStub());
      await waitForCallCount(() => mocks.createTestIdTransform.mock.calls.length > 0);

      const transformCall = mocks.createTestIdTransform.mock.calls[0];
      if (!transformCall) {
        throw new Error("Expected createTestIdTransform to be called");
      }

      expect(transformCall[5]?.missingSemanticNameBehavior).toBe("error");
    }
    finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("fails startup generation when snapshot compilation hits a strict collision", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-generator-dev-collision-"));

    try {
      fs.mkdirSync(path.join(projectRoot, "src", "views"), { recursive: true });
      fs.writeFileSync(
        path.join(projectRoot, "src", "views", "MyPage.vue"),
        "<template><button>Save</button></template>",
        "utf8",
      );

      mocks.createTestIdTransform.mockImplementationOnce((..._args: CreateTestIdTransformCall) => {
        return () => {
          throw new Error("POM member-name collision");
        };
      });

      const plugin = createDevProcessorPlugin({
        elementMetadata: new Map(),
        nativeWrappers: {},
        optionKeyAttribute: {},
        skipTestIdGenerationInsideComponents: [],
        getPageDirs: () => ["src/views"],
        getComponentDirs: () => ["src/components"],
        getLayoutDirs: () => ["src/layouts"],
        getViewsDir: () => "src/views",
        getSourceDirs: () => ["src/views", "src/components", "src/layouts"],
        getWrapperSearchRoots: () => [],
        projectRootRef: { current: projectRoot },
        normalizedBasePagePath: path.posix.normalize(path.join(projectRoot, "base-page.ts")),
        basePageClassPath: path.join(projectRoot, "base-page.ts"),
        generation: resolveGenerationSupportOptions({
          customPomAttachments: [],
          nameCollisionBehavior: "error",
          testIdAttribute: "data-testid",
          routerAwarePoms: false,
        }),
        getResolvedRouterEntry: () => undefined,
        awaitInitialGeneration: true,
        loggerRef: {
          current: {
            info() {},
            debug() {},
            warn() {},
          },
        },
      });

      const devPlugin = plugin as { configureServer?: (server: DevServerStub) => void | Promise<void> };
      const configureServer = devPlugin.configureServer;
      if (!configureServer) {
        throw new Error("Expected configureServer to exist");
      }

      await expect(configureServer(createDevServerStub())).rejects.toThrow("POM member-name collision");
      expect(mocks.generateFiles).not.toHaveBeenCalled();
    }
    finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("reuses route metadata across SFC saves and refreshes it after a router edit", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-generator-dev-route-meta-"));
    const pagePath = path.join(projectRoot, "src", "views", "MyPage.vue");
    const routerEntry = path.join(projectRoot, "src", "router", "index.ts");

    try {
      fs.mkdirSync(path.join(projectRoot, "src", "views"), { recursive: true });
      fs.mkdirSync(path.join(projectRoot, "src", "router"), { recursive: true });
      fs.writeFileSync(pagePath, "<template><button>Save</button></template>", "utf8");
      fs.writeFileSync(routerEntry, "export const routes = []", "utf8");

      const buildIntrospection = (pathTemplate: string) => ({
        routeNameMap: new Map([["MyPage", "MyPage"]]),
        routePathMap: new Map([[pathTemplate, "MyPage"]]),
        routeMetaEntries: [{
          componentName: "MyPage",
          name: "MyPage",
          path: pathTemplate,
          pathTemplate,
          params: [],
          query: [],
        }],
      });

      mocks.parseRouterFileFromCwd
        .mockResolvedValueOnce(buildIntrospection("/first"))
        .mockResolvedValueOnce(buildIntrospection("/second"));

      const plugin = createDevProcessorPlugin({
        elementMetadata: new Map(),
        nativeWrappers: {},
        optionKeyAttribute: {},
        skipTestIdGenerationInsideComponents: [],
        getPageDirs: () => ["src/views"],
        getComponentDirs: () => ["src/components"],
        getLayoutDirs: () => ["src/layouts"],
        getViewsDir: () => "src/views",
        getSourceDirs: () => ["src/views", "src/components", "src/layouts"],
        getWrapperSearchRoots: () => [],
        projectRootRef: { current: projectRoot },
        normalizedBasePagePath: path.posix.normalize(path.join(projectRoot, "base-page.ts")),
        basePageClassPath: path.join(projectRoot, "base-page.ts"),
        generation: resolveGenerationSupportOptions({
          customPomAttachments: [],
          nameCollisionBehavior: "error",
          testIdAttribute: "data-testid",
          routerAwarePoms: true,
          routerType: "vue-router",
          routerEntry: "src/router/index.ts",
        }),
        getResolvedRouterEntry: () => routerEntry,
        loggerRef: {
          current: {
            info() {},
            debug() {},
            warn() {},
          },
        },
      });

      const devPlugin = plugin as {
        configureServer?: (server: DevServerStub) => void | Promise<void>;
        handleHotUpdate?: (ctx: { file: string }) => void;
      };
      const configureServer = devPlugin.configureServer;
      const handleHotUpdate = devPlugin.handleHotUpdate;
      if (!configureServer || !handleHotUpdate) {
        throw new Error("Expected configureServer and handleHotUpdate to exist");
      }

      const server = createDevServerStub();
      await configureServer(server);
      await waitForCallCount(() => mocks.generateFiles.mock.calls.length >= 1);

      const startupRouteMeta = mocks.generateFiles.mock.calls[0]?.[3].routeMetaByComponent;
      expect(startupRouteMeta?.MyPage?.template).toBe("/first");
      expect(mocks.parseRouterFileFromCwd).toHaveBeenCalledTimes(1);

      // A component save must not introspect the router again.
      handleHotUpdate({ file: pagePath });
      await waitForCallCount(() => mocks.generateFiles.mock.calls.length >= 2);

      expect(mocks.generateFiles.mock.calls[1]?.[3].routeMetaByComponent).toBe(startupRouteMeta);
      expect(mocks.parseRouterFileFromCwd).toHaveBeenCalledTimes(1);

      // A router module change marks the cached route metadata stale.
      const changeHandler = server.watcher.on.mock.calls.find(call => call[0] === "change")?.[1] as
        | ((changedPath: string) => void)
        | undefined;
      if (!changeHandler) {
        throw new Error("Expected a watcher change handler");
      }
      changeHandler(routerEntry);

      handleHotUpdate({ file: pagePath });
      await waitForCallCount(() => mocks.generateFiles.mock.calls.length >= 3);

      const refreshedRouteMeta = mocks.generateFiles.mock.calls[2]?.[3].routeMetaByComponent;
      expect(mocks.parseRouterFileFromCwd).toHaveBeenCalledTimes(2);
      expect(refreshedRouteMeta).not.toBe(startupRouteMeta);
      expect(refreshedRouteMeta?.MyPage?.template).toBe("/second");
    }
    finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("retries router introspection after a failed attempt", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-generator-dev-route-fail-"));
    const pagePath = path.join(projectRoot, "src", "views", "MyPage.vue");
    const routerEntry = path.join(projectRoot, "src", "router", "index.ts");

    try {
      fs.mkdirSync(path.join(projectRoot, "src", "views"), { recursive: true });
      fs.mkdirSync(path.join(projectRoot, "src", "router"), { recursive: true });
      fs.writeFileSync(pagePath, "<template><button>Save</button></template>", "utf8");
      fs.writeFileSync(routerEntry, "export const routes = []", "utf8");

      const buildIntrospection = (pathTemplate: string) => ({
        routeNameMap: new Map([["MyPage", "MyPage"]]),
        routePathMap: new Map([[pathTemplate, "MyPage"]]),
        routeMetaEntries: [{
          componentName: "MyPage",
          name: "MyPage",
          path: pathTemplate,
          pathTemplate,
          params: [],
          query: [],
        }],
      });

      mocks.parseRouterFileFromCwd
        .mockResolvedValueOnce(buildIntrospection("/first"))
        .mockRejectedValueOnce(new Error("router introspection failed"))
        .mockResolvedValueOnce(buildIntrospection("/third"));

      const plugin = createDevProcessorPlugin({
        elementMetadata: new Map(),
        nativeWrappers: {},
        optionKeyAttribute: {},
        skipTestIdGenerationInsideComponents: [],
        getPageDirs: () => ["src/views"],
        getComponentDirs: () => ["src/components"],
        getLayoutDirs: () => ["src/layouts"],
        getViewsDir: () => "src/views",
        getSourceDirs: () => ["src/views", "src/components", "src/layouts"],
        getWrapperSearchRoots: () => [],
        projectRootRef: { current: projectRoot },
        normalizedBasePagePath: path.posix.normalize(path.join(projectRoot, "base-page.ts")),
        basePageClassPath: path.join(projectRoot, "base-page.ts"),
        generation: resolveGenerationSupportOptions({
          customPomAttachments: [],
          nameCollisionBehavior: "error",
          testIdAttribute: "data-testid",
          routerAwarePoms: true,
          routerType: "vue-router",
          routerEntry: "src/router/index.ts",
        }),
        getResolvedRouterEntry: () => routerEntry,
        loggerRef: {
          current: {
            info() {},
            debug() {},
            warn() {},
          },
        },
      });

      const devPlugin = plugin as {
        configureServer?: (server: DevServerStub) => void | Promise<void>;
        handleHotUpdate?: (ctx: { file: string }) => void;
      };
      const configureServer = devPlugin.configureServer;
      const handleHotUpdate = devPlugin.handleHotUpdate;
      if (!configureServer || !handleHotUpdate) {
        throw new Error("Expected configureServer and handleHotUpdate to exist");
      }

      const server = createDevServerStub();
      await configureServer(server);
      await waitForCallCount(() => mocks.generateFiles.mock.calls.length >= 1);

      const changeHandler = server.watcher.on.mock.calls.find(call => call[0] === "change")?.[1] as
        | ((changedPath: string) => void)
        | undefined;
      if (!changeHandler) {
        throw new Error("Expected a watcher change handler");
      }

      // The router edit marks route metadata stale, and the re-introspection fails.
      changeHandler(routerEntry);
      handleHotUpdate({ file: pagePath });
      await waitForCallCount(() => server.config.logger.error.mock.calls.length >= 1);

      expect(mocks.parseRouterFileFromCwd).toHaveBeenCalledTimes(2);
      expect(mocks.generateFiles).toHaveBeenCalledTimes(1);

      // The next save retries introspection instead of keeping the stale metadata.
      handleHotUpdate({ file: pagePath });
      await waitForCallCount(() => mocks.generateFiles.mock.calls.length >= 2);

      expect(mocks.parseRouterFileFromCwd).toHaveBeenCalledTimes(3);
      expect(mocks.generateFiles.mock.calls[1]?.[3].routeMetaByComponent?.MyPage?.template).toBe("/third");
    }
    finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("passes the introspected route entries to componentGraph generation", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-generator-dev-route-graph-"));
    const pagePath = path.join(projectRoot, "src", "views", "MyPage.vue");
    const routerEntry = path.join(projectRoot, "src", "router", "index.ts");

    try {
      fs.mkdirSync(path.join(projectRoot, "src", "views"), { recursive: true });
      fs.mkdirSync(path.join(projectRoot, "src", "router"), { recursive: true });
      fs.writeFileSync(pagePath, "<template><button>Save</button></template>", "utf8");
      fs.writeFileSync(routerEntry, "export const routes = []", "utf8");

      mocks.parseRouterFileFromCwd.mockResolvedValue({
        routeNameMap: new Map([["MyPage", "MyPage"]]),
        routePathMap: new Map([["/my-page", "MyPage"]]),
        routeMetaEntries: [{
          componentName: "MyPage",
          name: "MyPage",
          path: "/my-page",
          pathTemplate: "/my-page",
          params: [],
          query: [],
        }],
      });

      const plugin = createDevProcessorPlugin({
        elementMetadata: new Map(),
        nativeWrappers: {},
        optionKeyAttribute: {},
        skipTestIdGenerationInsideComponents: [],
        getPageDirs: () => ["src/views"],
        getComponentDirs: () => ["src/components"],
        getLayoutDirs: () => ["src/layouts"],
        getViewsDir: () => "src/views",
        getSourceDirs: () => ["src/views", "src/components", "src/layouts"],
        getWrapperSearchRoots: () => [],
        projectRootRef: { current: projectRoot },
        normalizedBasePagePath: path.posix.normalize(path.join(projectRoot, "base-page.ts")),
        basePageClassPath: path.join(projectRoot, "base-page.ts"),
        generation: resolveGenerationSupportOptions({
          customPomAttachments: [],
          nameCollisionBehavior: "error",
          testIdAttribute: "data-testid",
          routerAwarePoms: true,
          routerType: "vue-router",
          routerEntry: "src/router/index.ts",
          componentGraph: true,
        }),
        getResolvedRouterEntry: () => routerEntry,
        loggerRef: {
          current: {
            info() {},
            debug() {},
            warn() {},
          },
        },
      });

      const devPlugin = plugin as {
        configureServer?: (server: DevServerStub) => void | Promise<void>;
        handleHotUpdate?: (ctx: { file: string }) => void;
      };
      const configureServer = devPlugin.configureServer;
      const handleHotUpdate = devPlugin.handleHotUpdate;
      if (!configureServer || !handleHotUpdate) {
        throw new Error("Expected configureServer and handleHotUpdate to exist");
      }

      await configureServer(createDevServerStub());
      await waitForCallCount(() => mocks.generateFiles.mock.calls.length >= 1);

      expect(mocks.generateFiles.mock.calls[0]?.[3].routeMetaEntries).toEqual([
        expect.objectContaining({ pathTemplate: "/my-page" }),
      ]);

      handleHotUpdate({ file: pagePath });
      await waitForCallCount(() => mocks.generateFiles.mock.calls.length >= 2);

      // Without the entries, class generation would start another introspection pass.
      expect(mocks.generateFiles.mock.calls[1]?.[3].routeMetaEntries).toEqual([
        expect.objectContaining({ pathTemplate: "/my-page" }),
      ]);
      expect(mocks.parseRouterFileFromCwd).toHaveBeenCalledTimes(1);
      // The graph needs the files each route renders, so the single pass collects them.
      expect(mocks.parseRouterFileFromCwd).toHaveBeenCalledWith(
        routerEntry,
        expect.objectContaining({ collectComponentFiles: true }),
      );
    }
    finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("re-introspects when a route module changes during introspection", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-generator-dev-route-race-"));
    const pagePath = path.join(projectRoot, "src", "views", "MyPage.vue");
    const routerEntry = path.join(projectRoot, "src", "router", "index.ts");

    try {
      fs.mkdirSync(path.join(projectRoot, "src", "views"), { recursive: true });
      fs.mkdirSync(path.join(projectRoot, "src", "router"), { recursive: true });
      fs.writeFileSync(pagePath, "<template><button>Save</button></template>", "utf8");
      fs.writeFileSync(routerEntry, "export const routes = []", "utf8");

      const buildIntrospection = (pathTemplate: string) => ({
        routeNameMap: new Map([["MyPage", "MyPage"]]),
        routePathMap: new Map([[pathTemplate, "MyPage"]]),
        routeMetaEntries: [{
          componentName: "MyPage",
          name: "MyPage",
          path: pathTemplate,
          pathTemplate,
          params: [],
          query: [],
        }],
      });

      const pendingIntrospection: { release: (() => void) | null } = { release: null };
      mocks.parseRouterFileFromCwd
        .mockResolvedValueOnce(buildIntrospection("/first"))
        .mockImplementationOnce(() => new Promise((resolve) => {
          pendingIntrospection.release = () => resolve(buildIntrospection("/second"));
        }))
        .mockResolvedValueOnce(buildIntrospection("/third"));

      const plugin = createDevProcessorPlugin({
        elementMetadata: new Map(),
        nativeWrappers: {},
        optionKeyAttribute: {},
        skipTestIdGenerationInsideComponents: [],
        getPageDirs: () => ["src/views"],
        getComponentDirs: () => ["src/components"],
        getLayoutDirs: () => ["src/layouts"],
        getViewsDir: () => "src/views",
        getSourceDirs: () => ["src/views", "src/components", "src/layouts"],
        getWrapperSearchRoots: () => [],
        projectRootRef: { current: projectRoot },
        normalizedBasePagePath: path.posix.normalize(path.join(projectRoot, "base-page.ts")),
        basePageClassPath: path.join(projectRoot, "base-page.ts"),
        generation: resolveGenerationSupportOptions({
          customPomAttachments: [],
          nameCollisionBehavior: "error",
          testIdAttribute: "data-testid",
          routerAwarePoms: true,
          routerType: "vue-router",
          routerEntry: "src/router/index.ts",
        }),
        getResolvedRouterEntry: () => routerEntry,
        loggerRef: {
          current: {
            info() {},
            debug() {},
            warn() {},
          },
        },
      });

      const devPlugin = plugin as {
        configureServer?: (server: DevServerStub) => void | Promise<void>;
        handleHotUpdate?: (ctx: { file: string }) => void;
      };
      const configureServer = devPlugin.configureServer;
      const handleHotUpdate = devPlugin.handleHotUpdate;
      if (!configureServer || !handleHotUpdate) {
        throw new Error("Expected configureServer and handleHotUpdate to exist");
      }

      const server = createDevServerStub();
      await configureServer(server);
      await waitForCallCount(() => mocks.generateFiles.mock.calls.length >= 1);

      const changeHandler = server.watcher.on.mock.calls.find(call => call[0] === "change")?.[1] as
        | ((changedPath: string) => void)
        | undefined;
      if (!changeHandler) {
        throw new Error("Expected a watcher change handler");
      }

      // Start a re-introspection that is still running when the next edit arrives.
      changeHandler(routerEntry);
      handleHotUpdate({ file: pagePath });
      await waitForCallCount(() => mocks.parseRouterFileFromCwd.mock.calls.length >= 2);

      changeHandler(routerEntry);
      pendingIntrospection.release?.();
      await waitForCallCount(() => mocks.generateFiles.mock.calls.length >= 2);

      expect(mocks.generateFiles.mock.calls[1]?.[3].routeMetaByComponent?.MyPage?.template).toBe("/second");

      // The edit that arrived mid-introspection must still force another pass.
      handleHotUpdate({ file: pagePath });
      await waitForCallCount(() => mocks.generateFiles.mock.calls.length >= 3);

      expect(mocks.parseRouterFileFromCwd).toHaveBeenCalledTimes(3);
      expect(mocks.generateFiles.mock.calls[2]?.[3].routeMetaByComponent?.MyPage?.template).toBe("/third");
    }
    finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("reuses the analysis cache only while the generator options match", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-generator-dev-cache-options-"));

    try {
      fs.mkdirSync(path.join(projectRoot, "src", "views"), { recursive: true });
      fs.writeFileSync(
        path.join(projectRoot, "src", "views", "MyPage.vue"),
        "<template><button>Save</button></template>",
        "utf8",
      );

      const compilePhaseMessage = async (testIdAttribute: string) => {
        const infos: string[] = [];
        const plugin = createDevProcessorPlugin({
          elementMetadata: new Map(),
          nativeWrappers: {},
          optionKeyAttribute: {},
          skipTestIdGenerationInsideComponents: [],
          getPageDirs: () => ["src/views"],
          getComponentDirs: () => ["src/components"],
          getLayoutDirs: () => ["src/layouts"],
          getViewsDir: () => "src/views",
          getSourceDirs: () => ["src/views", "src/components", "src/layouts"],
          getWrapperSearchRoots: () => [],
          projectRootRef: { current: projectRoot },
          normalizedBasePagePath: path.posix.normalize(path.join(projectRoot, "base-page.ts")),
          basePageClassPath: path.join(projectRoot, "base-page.ts"),
          generation: resolveGenerationSupportOptions({
            customPomAttachments: [],
            nameCollisionBehavior: "error",
            testIdAttribute,
            routerAwarePoms: false,
          }),
          getResolvedRouterEntry: () => undefined,
          loggerRef: {
            current: {
              info: (message: string) => infos.push(message),
              debug() {},
              warn() {},
            },
          },
        });

        const configureServer = (plugin as { configureServer?: (server: DevServerStub) => void | Promise<void> }).configureServer;
        if (!configureServer) {
          throw new Error("Expected configureServer to exist");
        }
        await configureServer(createDevServerStub());

        return infos.find(message => message.includes("compile(startup)")) ?? "";
      };

      expect(await compilePhaseMessage("data-testid")).not.toContain("cache hit");
      expect(await compilePhaseMessage("data-testid")).toContain("cache hit");
      // The cached dependencies were built for the old attribute, so they are discarded.
      expect(await compilePhaseMessage("data-qa")).not.toContain("cache hit");
    }
    finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("discards the analysis cache when a wrapper outside the source dirs changes", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-generator-dev-shared-wrapper-"));
    const wrapperDir = path.join(projectRoot, "shared-wrappers");
    const wrapperPath = path.join(wrapperDir, "ImmyButton.vue");

    try {
      fs.mkdirSync(wrapperDir, { recursive: true });
      fs.mkdirSync(path.join(projectRoot, "src", "views"), { recursive: true });
      fs.writeFileSync(wrapperPath, "<template><button><slot /></button></template>", "utf8");
      fs.writeFileSync(
        path.join(projectRoot, "src", "views", "MyPage.vue"),
        "<template><button>Save</button></template>",
        "utf8",
      );

      const compilePhaseMessage = async () => {
        const infos: string[] = [];
        const plugin = createDevProcessorPlugin({
          elementMetadata: new Map(),
          nativeWrappers: {},
          optionKeyAttribute: {},
          skipTestIdGenerationInsideComponents: [],
          getPageDirs: () => ["src/views"],
          getComponentDirs: () => ["src/components"],
          getLayoutDirs: () => ["src/layouts"],
          getViewsDir: () => "src/views",
          getSourceDirs: () => ["src/views", "src/components", "src/layouts"],
          getWrapperSearchRoots: () => [wrapperDir],
          projectRootRef: { current: projectRoot },
          normalizedBasePagePath: path.posix.normalize(path.join(projectRoot, "base-page.ts")),
          basePageClassPath: path.join(projectRoot, "base-page.ts"),
          generation: resolveGenerationSupportOptions({
            customPomAttachments: [],
            nameCollisionBehavior: "error",
            testIdAttribute: "data-testid",
            routerAwarePoms: false,
          }),
          getResolvedRouterEntry: () => undefined,
          loggerRef: {
            current: {
              info: (message: string) => infos.push(message),
              debug() {},
              warn() {},
            },
          },
        });

        const configureServer = (plugin as { configureServer?: (server: DevServerStub) => void | Promise<void> }).configureServer;
        if (!configureServer) {
          throw new Error("Expected configureServer to exist");
        }
        await configureServer(createDevServerStub());

        return infos.find(message => message.includes("compile(startup)")) ?? "";
      };

      expect(await compilePhaseMessage()).not.toContain("cache hit");
      expect(await compilePhaseMessage()).toContain("cache hit");

      // The wrapper shapes generated methods, so touching it must invalidate the cache.
      fs.writeFileSync(wrapperPath, "<template><a href=\"/somewhere\"><slot /></a></template>", "utf8");
      const later = new Date(Date.now() + 5_000);
      fs.utimesSync(wrapperPath, later, later);

      expect(await compilePhaseMessage()).not.toContain("cache hit");
    }
    finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("resolves configureServer while the initial generation is still running", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-generator-dev-background-"));

    try {
      fs.mkdirSync(path.join(projectRoot, "src", "views"), { recursive: true });
      fs.writeFileSync(
        path.join(projectRoot, "src", "views", "MyPage.vue"),
        "<template><button>Save</button></template>",
        "utf8",
      );

      let releaseGeneration: (() => void) | null = null;
      mocks.generateFiles.mockImplementationOnce(async (..._args: GenerateFilesCall) => {
        await new Promise<void>((resolve) => {
          releaseGeneration = resolve;
        });
      });

      const plugin = createDevProcessorPlugin({
        elementMetadata: new Map(),
        nativeWrappers: {},
        optionKeyAttribute: {},
        skipTestIdGenerationInsideComponents: [],
        getPageDirs: () => ["src/views"],
        getComponentDirs: () => ["src/components"],
        getLayoutDirs: () => ["src/layouts"],
        getViewsDir: () => "src/views",
        getSourceDirs: () => ["src/views", "src/components", "src/layouts"],
        getWrapperSearchRoots: () => [],
        projectRootRef: { current: projectRoot },
        normalizedBasePagePath: path.posix.normalize(path.join(projectRoot, "base-page.ts")),
        basePageClassPath: path.join(projectRoot, "base-page.ts"),
        generation: resolveGenerationSupportOptions({
          customPomAttachments: [],
          nameCollisionBehavior: "error",
          testIdAttribute: "data-testid",
          routerAwarePoms: false,
        }),
        getResolvedRouterEntry: () => undefined,
        loggerRef: {
          current: {
            info() {},
            debug() {},
            warn() {},
          },
        },
      });

      const configureServer = (plugin as { configureServer?: (server: DevServerStub) => void | Promise<void> }).configureServer;
      if (!configureServer) {
        throw new Error("Expected configureServer to exist");
      }

      const server = createDevServerStub();
      await Promise.race([
        Promise.resolve(configureServer(server)),
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => reject(new Error("configureServer waited for the initial generation")), 2000);
        }),
      ]);

      expect(mocks.generateFiles).toHaveBeenCalledTimes(1);
      expect(server.ws.send).not.toHaveBeenCalled();
      expect(releaseGeneration).toBeTypeOf("function");

      releaseGeneration!();
      await waitForCallCount(() => server.ws.send.mock.calls.length > 0);

      expect(server.ws.send).toHaveBeenCalledWith({
        type: "custom",
        event: "vue-pom-generator:ready",
        data: { components: 1 },
      });
    }
    finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("logs a startup failure instead of rejecting the hook in the default mode", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-generator-dev-background-fail-"));

    try {
      fs.mkdirSync(path.join(projectRoot, "src", "views"), { recursive: true });
      fs.writeFileSync(
        path.join(projectRoot, "src", "views", "MyPage.vue"),
        "<template><button>Save</button></template>",
        "utf8",
      );

      mocks.generateFiles.mockRejectedValueOnce(new Error("POM member-name collision"));

      const plugin = createDevProcessorPlugin({
        elementMetadata: new Map(),
        nativeWrappers: {},
        optionKeyAttribute: {},
        skipTestIdGenerationInsideComponents: [],
        getPageDirs: () => ["src/views"],
        getComponentDirs: () => ["src/components"],
        getLayoutDirs: () => ["src/layouts"],
        getViewsDir: () => "src/views",
        getSourceDirs: () => ["src/views", "src/components", "src/layouts"],
        getWrapperSearchRoots: () => [],
        projectRootRef: { current: projectRoot },
        normalizedBasePagePath: path.posix.normalize(path.join(projectRoot, "base-page.ts")),
        basePageClassPath: path.join(projectRoot, "base-page.ts"),
        generation: resolveGenerationSupportOptions({
          customPomAttachments: [],
          nameCollisionBehavior: "error",
          testIdAttribute: "data-testid",
          routerAwarePoms: false,
        }),
        getResolvedRouterEntry: () => undefined,
        loggerRef: {
          current: {
            info() {},
            debug() {},
            warn() {},
          },
        },
      });

      const devPlugin = plugin as {
        configureServer?: (server: DevServerStub) => void | Promise<void>;
        handleHotUpdate?: (ctx: { file: string }) => void;
      };
      const configureServer = devPlugin.configureServer;
      const handleHotUpdate = devPlugin.handleHotUpdate;
      if (!configureServer || !handleHotUpdate) {
        throw new Error("Expected configureServer and handleHotUpdate to exist");
      }

      const server = createDevServerStub();
      await configureServer(server);
      await waitForCallCount(() => server.config.logger.error.mock.calls.length > 0);

      const logged = server.config.logger.error.mock.calls[0]?.[0] as string;
      expect(logged).toContain("dev generation failed during startup");
      expect(logged).toContain("POM member-name collision");
      expect(server.ws.send).not.toHaveBeenCalled();

      // A save after a failed startup must not regenerate from an incomplete snapshot.
      handleHotUpdate({ file: path.join(projectRoot, "src", "views", "MyPage.vue") });
      await new Promise(resolve => setTimeout(resolve, 250));
      expect(mocks.generateFiles).toHaveBeenCalledTimes(1);
    }
    finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });
  it("reuses the analysis cache only while the generator options match", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-generator-dev-cache-options-"));

    try {
      fs.mkdirSync(path.join(projectRoot, "src", "views"), { recursive: true });
      fs.writeFileSync(
        path.join(projectRoot, "src", "views", "MyPage.vue"),
        "<template><button>Save</button></template>",
        "utf8",
      );

      const compilePhaseMessage = async (testIdAttribute: string) => {
        const infos: string[] = [];
        const plugin = createDevProcessorPlugin({
          elementMetadata: new Map(),
          nativeWrappers: {},
          optionKeyAttribute: {},
          skipTestIdGenerationInsideComponents: [],
          getPageDirs: () => ["src/views"],
          getComponentDirs: () => ["src/components"],
          getLayoutDirs: () => ["src/layouts"],
          getViewsDir: () => "src/views",
          getSourceDirs: () => ["src/views", "src/components", "src/layouts"],
          getWrapperSearchRoots: () => [],
          projectRootRef: { current: projectRoot },
          normalizedBasePagePath: path.posix.normalize(path.join(projectRoot, "base-page.ts")),
          basePageClassPath: path.join(projectRoot, "base-page.ts"),
          generation: resolveGenerationSupportOptions({
            customPomAttachments: [],
            nameCollisionBehavior: "error",
            testIdAttribute,
            routerAwarePoms: false,
          }),
          getResolvedRouterEntry: () => undefined,
          loggerRef: {
            current: {
              info: (message: string) => infos.push(message),
              debug() {},
              warn() {},
            },
          },
        });

        const configureServer = (plugin as { configureServer?: (server: DevServerStub) => void | Promise<void> }).configureServer;
        if (!configureServer) {
          throw new Error("Expected configureServer to exist");
        }
        await configureServer(createDevServerStub());

        return infos.find(message => message.includes("compile(startup)")) ?? "";
      };

      expect(await compilePhaseMessage("data-testid")).not.toContain("cache hit");
      expect(await compilePhaseMessage("data-testid")).toContain("cache hit");
      // The cached dependencies were built for the old attribute, so they are discarded.
      expect(await compilePhaseMessage("data-qa")).not.toContain("cache hit");
    }
    finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});
