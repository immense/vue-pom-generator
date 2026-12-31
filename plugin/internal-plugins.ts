import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PluginOption } from "vite";

import type { ElementMetadata } from "../metadata-collector";
import type { CrossFileKeyBinding, CrossFileKeyRegistry } from "../transform";
import type { IComponentDependencies, NativeWrappersMap } from "../utils";
import type { IncludeFilePredicate } from "./types";
import type { VuePomGeneratorLogger } from "./logger";
import type { ResolvedGenerationSupportOptions } from "./resolved-generation-options";
import { createBuildProcessorPlugin } from "./internal/build-plugin";
import { createDevProcessorPlugin } from "./internal/dev-plugin";
import { createTestIdsVirtualModulesPlugin } from "./internal/virtual-modules";
import { createAnnotatorSourcePlugin, createAnnotatorUiPlugin } from "./runtime/annotator/plugin";

interface InternalPluginFactoryOptions {
  includeFile?: IncludeFilePredicate;
  componentHierarchyMap: Map<string, IComponentDependencies>;
  elementMetadata: Map<string, Map<string, ElementMetadata>>;
  vueFilesPathMap: Map<string, string>;
  crossFileKeyRegistry: CrossFileKeyRegistry;
  nativeWrappers: NativeWrappersMap;
  optionKeyAttribute: Record<string, string>;
  skipTestIdGenerationInsideComponents: string[];
  getPageDirs: () => string[];
  getComponentDirs: () => string[];
  getLayoutDirs: () => string[];
  getViewsDir: () => string;
  getSourceDirs: () => string[];
  getWrapperSearchRoots: () => string[];
  generation: ResolvedGenerationSupportOptions;
  projectRootRef: { current: string };
  basePageClassPath?: string;
  collectSource: (code: string, filename: string) => Promise<CrossFileKeyBinding[]>;
  isFileInScope: (filename: string) => boolean;
  generationOnly: boolean;
  awaitInitialGeneration: boolean;
  resetVuePluginCaches: () => void;
  loggerRef: { current: VuePomGeneratorLogger };
  annotatorRuntime: {
    enabled: boolean;
    sourceAttribute: string;
    getSourceRoot: () => string;
    metadataAttributePrefix: string;
    ui: {
      enabled: boolean;
      outputDetail: "standard" | "forensic";
      copyToClipboard: boolean;
      showComponentTree: boolean;
    };
  };
}

export function createInternalPlugins(options: InternalPluginFactoryOptions): { generationPlugins: PluginOption[]; runtimePlugins: PluginOption[] } {
  const {
    componentHierarchyMap,
    elementMetadata,
    vueFilesPathMap,
    nativeWrappers,
    optionKeyAttribute,
    skipTestIdGenerationInsideComponents,
    getPageDirs,
    getComponentDirs,
    getLayoutDirs,
    getViewsDir,
    getSourceDirs,
    getWrapperSearchRoots,
    generation,
    projectRootRef,
    basePageClassPath: basePageClassPathOverride,
    loggerRef,
    annotatorRuntime,
    collectSource,
    generationOnly,
    awaitInitialGeneration,
    resetVuePluginCaches,
  } = options;
  const {
    routerAwarePoms,
    routerEntry,
    routerType,
  } = generation;

  const resolveRouterEntry = () => {
    if (!routerAwarePoms)
      return undefined;
    if (routerType === "nuxt")
      return undefined; // Nuxt uses directory walking, no router entry file.
    if (!routerEntry)
      throw new Error("[vue-pom-generator] router.entry is required when router introspection is enabled.");
    return path.isAbsolute(routerEntry) ? routerEntry : path.resolve(projectRootRef.current, routerEntry);
  };

  const getDefaultBasePageClassPath = () => {
    // Prefer resolving relative to this package so consumers don't need a repo-specific layout.
    // Works in ESM output.
    try {
      return fileURLToPath(new URL("../class-generation/base-page.ts", import.meta.url));
    }
    catch {
      // Fallback for CJS output.
      return path.resolve(__dirname, "..", "class-generation", "base-page.ts");
    }
  };

  const basePageClassPath = basePageClassPathOverride ?? getDefaultBasePageClassPath();

  // Vite normalizes resolved ids to posix-style paths for plugin hooks.
  const normalizedBasePagePath = path.posix.normalize(basePageClassPath);

  const tsProcessor = createBuildProcessorPlugin({
    includeFile: options.includeFile,
    componentHierarchyMap,
    elementMetadata,
    vueFilesPathMap,
    crossFileKeyRegistry: options.crossFileKeyRegistry,
    nativeWrappers,
    optionKeyAttribute,
    skipTestIdGenerationInsideComponents,
    getPageDirs,
    getComponentDirs,
    getLayoutDirs,
    getViewsDir,
    getSourceDirs,
    getWrapperSearchRoots,
    basePageClassPath,
    normalizedBasePagePath,
    generation,
    projectRootRef,
    collectSource,
    generationOnly,
    getResolvedRouterEntry: resolveRouterEntry,
    loggerRef,
  });

  const devProcessor = createDevProcessorPlugin({
    includeFile: options.includeFile,
    elementMetadata,
    nativeWrappers,
    optionKeyAttribute,
    skipTestIdGenerationInsideComponents,
    getPageDirs,
    getComponentDirs,
    getLayoutDirs,
    getViewsDir,
    getSourceDirs,
    getWrapperSearchRoots,
    projectRootRef,
    normalizedBasePagePath,
    basePageClassPath,
    generation,
    getResolvedRouterEntry: resolveRouterEntry,
    loggerRef,
    awaitInitialGeneration,
    resetVuePluginCaches,
  });

  const virtualModules = createTestIdsVirtualModulesPlugin(componentHierarchyMap, elementMetadata);
  const annotatorUiPlugin = createAnnotatorUiPlugin({
    ...annotatorRuntime.ui,
    enabled: annotatorRuntime.enabled && annotatorRuntime.ui.enabled,
    sourceAttribute: annotatorRuntime.sourceAttribute,
    metadataAttributePrefix: annotatorRuntime.metadataAttributePrefix,
  });

  const annotatorSourcePlugin = createAnnotatorSourcePlugin({
    enabled: annotatorRuntime.enabled,
    componentLinks: annotatorRuntime.ui.enabled,
    isFileInScope: options.isFileInScope,
    getSourceRoot: annotatorRuntime.getSourceRoot,
    metadataAttributePrefix: annotatorRuntime.metadataAttributePrefix,
  });

  return {
    generationPlugins: [tsProcessor, devProcessor],
    runtimePlugins: [virtualModules, annotatorUiPlugin, annotatorSourcePlugin],
  };
}
