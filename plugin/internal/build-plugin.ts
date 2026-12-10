import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import type { PluginOption } from "vite";

import { buildRouteMetaByComponent, generateFiles } from "../../class-generation";
import type { RouteMeta } from "../../class-generation";
import type { ElementMetadata } from "../../metadata-collector";
import { computeGenerationFingerprint, getGenerationCacheState, recordGenerationFingerprint } from "../generation-cache";
import type { GenerationCacheInput } from "../generation-cache";
import { introspectRouterForPlugins } from "./route-introspection";
import type { IComponentDependencies, RouterIntrospectionResult } from "../../utils";
import { setResolveToComponentNameFn, setRouteNameToComponentNameMap, toPascalCase } from "../../utils";
import type { VuePomGeneratorLogger } from "../logger";
import { resolveComponentNameFromPath, walkFilesRecursive } from "../path-utils";
import type { ResolvedGenerationSupportOptions } from "../resolved-generation-options";

interface BuildProcessorOptions {
  componentHierarchyMap: Map<string, IComponentDependencies>;
  elementMetadata: Map<string, Map<string, ElementMetadata>>;
  vueFilesPathMap: Map<string, string>;
  getPageDirs: () => string[];
  getComponentDirs: () => string[];
  getLayoutDirs: () => string[];
  getViewsDir: () => string;
  getSourceDirs: () => string[];
  getWrapperSearchRoots: () => string[];

  basePageClassPath: string;
  normalizedBasePagePath: string;
  generation: ResolvedGenerationSupportOptions;
  /** Serialized generation and Vue plugin options; any change alters the emitted files. */
  compilationInputs: string;
  projectRootRef: { current: string };
  collectSource: (code: string, filename: string) => Promise<void>;
  generationOnly: boolean;
  getResolvedRouterEntry: () => string | undefined;

  loggerRef: { current: VuePomGeneratorLogger };
}

interface HierarchyGenerationMetrics {
  entryCount: number;
  interactiveComponentCount: number;
  dataTestIdCount: number;
}

function summarizeHierarchyMap(componentHierarchyMap: Map<string, IComponentDependencies>): HierarchyGenerationMetrics {
  let interactiveComponentCount = 0;
  let dataTestIdCount = 0;

  for (const dependencies of componentHierarchyMap.values()) {
    const selectorCount = dependencies.dataTestIdSet?.size ?? 0;
    if (selectorCount > 0) {
      interactiveComponentCount += 1;
      dataTestIdCount += selectorCount;
    }
  }

  return {
    entryCount: componentHierarchyMap.size,
    interactiveComponentCount,
    dataTestIdCount,
  };
}

function isLessRich(candidate: HierarchyGenerationMetrics, previous: HierarchyGenerationMetrics): boolean {
  if (candidate.dataTestIdCount !== previous.dataTestIdCount) {
    return candidate.dataTestIdCount < previous.dataTestIdCount;
  }

  if (candidate.interactiveComponentCount !== previous.interactiveComponentCount) {
    return candidate.interactiveComponentCount < previous.interactiveComponentCount;
  }

  return candidate.entryCount < previous.entryCount;
}

export function createBuildProcessorPlugin(options: BuildProcessorOptions): PluginOption {
  const {
    componentHierarchyMap,
    elementMetadata,
    vueFilesPathMap,
    getPageDirs,
    getComponentDirs,
    getLayoutDirs,
    getViewsDir,
    getSourceDirs,
    getWrapperSearchRoots,
    basePageClassPath,
    normalizedBasePagePath,
    generation,
    compilationInputs,
    projectRootRef,
    collectSource,
    generationOnly,
    getResolvedRouterEntry,
    loggerRef,
  } = options;
  const {
    outDir,
    emitLanguages,
    typescriptOutputStructure,
    csharp,
    generateFixtures,
    vueTestUtilsOutDir,
    customPomAttachments,
    customPomDir,
    requireCustomPomDir,
    customPomImportAliases,
    customPomImportNameCollisionBehavior,
    customPomFixtures,
    componentGraph,
    testIdAttribute,
    routerAwarePoms,
    routerType,
    routerModuleShims,
  } = generation;

  // Vite (v6/v7) may run multiple build environments/passes (e.g. SSR + client) in a single invocation.
  // Some passes can execute without compiling any Vue SFC templates that reach our transform, leaving
  // `componentHierarchyMap` empty. If we blindly generate on that pass, we can overwrite a previously
  // correct aggregated output (e.g. `tests/playwright/generated/page-object-models.g.ts`) with an incomplete file.
  //
  // Guard generation so we only write when we have meaningful data, and prefer the "largest" pass.
  let lastGeneratedMetrics: HierarchyGenerationMetrics = {
    entryCount: 0,
    interactiveComponentCount: 0,
    dataTestIdCount: 0,
  };

  // Built once in buildStart from the introspection result and reused by generation,
  // so a build does not start a second nested Vite server to read the same routes.
  let routeMetaByComponent: Record<string, RouteMeta> | undefined;
  // Kept so `componentGraph` generation reuses this introspection instead of starting
  // another one.
  let routeMetaEntries: RouterIntrospectionResult["routeMetaEntries"] = [];

  const getViewsDirAbs = () =>
    path.isAbsolute(getViewsDir()) ? getViewsDir() : path.resolve(projectRootRef.current, getViewsDir());
  const getPageDirsAbs = () => getPageDirs().map(dir => path.isAbsolute(dir) ? dir : path.resolve(projectRootRef.current, dir));

  // Set while a one-shot generation decides (in buildStart) that its previous output is current.
  let skipGeneration = false;
  let generationCache: { input: GenerationCacheInput; fingerprint: string } | null = null;

  interface GenerationDependencyFile {
    filePath: string;
    required: boolean;
    missingMessage?: string;
  }

  // One list drives both the build's watch/existence checks and the cache fingerprint, so a
  // runtime file cannot be added to one and missed by the other.
  const getGenerationDependencyFiles = (): GenerationDependencyFile[] => {
    const runtimeDir = path.dirname(basePageClassPath);
    const pointerPath = path.resolve(runtimeDir, "pointer.ts");
    const calloutPath = path.resolve(runtimeDir, "callout.ts");
    const files: GenerationDependencyFile[] = [
      { filePath: basePageClassPath, required: true, missingMessage: `Base page runtime file not found at ${basePageClassPath}. Ensure it is included in the build.` },
      { filePath: pointerPath, required: true, missingMessage: `pointer.ts not found at ${pointerPath}. Ensure it is included in the build.` },
      { filePath: calloutPath, required: true, missingMessage: `callout.ts not found at ${calloutPath}. Ensure it is included in the build.` },
      { filePath: path.resolve(runtimeDir, "floating-ui-callout.ts"), required: false },
    ];
    const routerEntry = getResolvedRouterEntry();
    if (routerEntry)
      files.push({ filePath: routerEntry, required: false });
    return files;
  };

  /**
   * Walk configured source directories and compile any .vue files not already in the hierarchy map.
   * This ensures build output includes all configured pages/components/layouts, matching the
   * dev-server behavior (which does its own filesystem walk).
   */
  const supplementHierarchyFromFilesystem = async () => {
    let supplemented = 0;
    let sourceDirectories = 0;
    for (const dir of getSourceDirs()) {
      const absDir = path.resolve(projectRootRef.current, dir);
      if (!fs.existsSync(absDir))
        continue;
      sourceDirectories++;

      for (const filePath of walkFilesRecursive(absDir, name => name.endsWith(".vue"))) {
        const absolutePath = path.resolve(filePath);
        const componentName = resolveComponentNameFromPath({
          filename: absolutePath,
          projectRoot: projectRootRef.current,
          viewsDirAbs: getViewsDirAbs(),
          sourceDirs: getSourceDirs(),
          extraRoots: [process.cwd()],
        });

        // Skip components already processed by the build transform pipeline.
        if (componentHierarchyMap.has(componentName))
          continue;

        await collectSource(fs.readFileSync(absolutePath, "utf8"), absolutePath);

        supplemented++;
      }
    }

    if (generationOnly && sourceDirectories === 0) {
      throw new Error("[vue-pom-generator] No configured source directories exist. Check the Vite root and injection directories.");
    }

    if (supplemented > 0) {
      loggerRef.current.info(`supplemented ${supplemented} components from filesystem walk (not in build graph)`);
    }
  };

  return {
    name: "vue-pom-generator-build",
    // This plugin exists to generate code on build output; it is not needed during dev-server HMR.
    apply: "build",
    enforce: "pre",
    async buildStart() {
      // The one-shot generation (`generateVuePoms`) runs before a type checker starts, often
      // with no source change since the previous run. Skip it only when the recorded inputs
      // are identical and every file the previous run wrote is still on disk unchanged.
      // A real app build keeps the build graph authoritative, so only the one-shot path skips.
      if (generationOnly) {
        const input: GenerationCacheInput = {
          projectRoot: projectRootRef.current,
          sourceDirs: getSourceDirs(),
          wrapperSearchRoots: getWrapperSearchRoots(),
          inputs: compilationInputs,
          extraFiles: getGenerationDependencyFiles().map(file => file.filePath),
          extraDirs: [customPomDir],
          // One manifest in outDir records every emitted file, including sibling VTU and
          // fixture paths written relative to it.
          outputDirs: [outDir],
        };
        // Snapshot the fingerprint before any await reads the sources: the build is about to
        // compile these bytes, and an edit during the build must not be recorded as generated.
        const fingerprint = computeGenerationFingerprint(input, message => loggerRef.current.warn(message));
        const state = getGenerationCacheState(input, fingerprint, message => loggerRef.current.warn(message));
        generationCache = { input, fingerprint };
        if (state.current) {
          skipGeneration = true;
          loggerRef.current.info("generated outputs are up to date; skipping generation");
          setRouteNameToComponentNameMap(new Map());
          setResolveToComponentNameFn(() => null);
          return;
        }
        loggerRef.current.info(`generation needed: ${state.reason}`);
      }

      // Router introspection: build a route-name -> component-name map once per build.
      // This enables `:to`-based methods to return `new <TargetPage>(page)`.
      if (!routerAwarePoms) {
        setRouteNameToComponentNameMap(new Map());
        setResolveToComponentNameFn(() => null);
        return;
      }

      const result = await introspectRouterForPlugins({
        routerType,
        projectRoot: projectRootRef.current,
        pageDirs: getPageDirsAbs(),
        routerEntry: getResolvedRouterEntry(),
        moduleShims: routerModuleShims,
        // The component graph needs the files each route renders, so ask for them now
        // instead of introspecting a second time during generation.
        collectComponentFiles: componentGraph,
        componentNaming: {
          projectRoot: projectRootRef.current,
          viewsDirAbs: getViewsDirAbs(),
          sourceDirs: getSourceDirs(),
        },
      });

      routeMetaEntries = result.routeMetaEntries;
      routeMetaByComponent = buildRouteMetaByComponent(result.routeMetaEntries);
      const { routeNameMap, routePathMap } = result;
      setRouteNameToComponentNameMap(routeNameMap);

      // Provide a resolve()-like helper:
      // - string: treat as literal path, exact match
      // - object: prefer name (normalized key), fallback to literal path
      setResolveToComponentNameFn((to) => {
        if (typeof to === "string") {
          return routePathMap.get(to) ?? null;
        }

        const maybe = to as { name?: string; path?: string };
        if (typeof maybe.name === "string" && maybe.name.length) {
          const key = toPascalCase(maybe.name);
          return routeNameMap.get(key) ?? null;
        }
        if (typeof maybe.path === "string" && maybe.path.length) {
          return routePathMap.get(maybe.path) ?? null;
        }
        return null;
      });

      for (const { filePath, required, missingMessage } of getGenerationDependencyFiles()) {
        if (!fs.existsSync(filePath)) {
          if (required && missingMessage)
            this.error(missingMessage);
          continue;
        }
        this.addWatchFile(filePath);
      }
    },
    async buildEnd(error) {
      if (error || skipGeneration) {
        return;
      }

      // Supplement the hierarchy with any .vue files in configured source dirs that were not
      // part of the Vite build graph (e.g. unused components, dynamic-only imports).
      await supplementHierarchyFromFilesystem();

      const metrics = summarizeHierarchyMap(componentHierarchyMap);
      if (!generationOnly && metrics.dataTestIdCount <= 0) {
        // Skip generation rather than overwriting an existing aggregated file with selector-less output.
        return;
      }

      if (!generationOnly && isLessRich(metrics, lastGeneratedMetrics)) {
        // If we already generated from a richer pass, do not clobber it with a smaller/partial pass.
        return;
      }

      await generateFiles(componentHierarchyMap, vueFilesPathMap, normalizedBasePagePath, {
        outDir,
        emitLanguages,
        typescriptOutputStructure,
        csharp,
        generateFixtures,
        vueTestUtilsOutDir,
        customPomAttachments,
        projectRoot: projectRootRef.current,
        customPomDir,
        requireCustomPomDir,
        customPomImportAliases,
        customPomImportNameCollisionBehavior,
        customPomFixtures,
        componentGraph,
        testIdAttribute,
        vueRouterFluentChaining: routerAwarePoms,
        routerEntry: getResolvedRouterEntry(),
        routerType,
        routeMetaByComponent,
        routeMetaEntries,
        pageDirs: getPageDirs(),
        componentDirs: getComponentDirs(),
        layoutDirs: getLayoutDirs(),
        elementMetadata,
      });
      if (generationCache) {
        recordGenerationFingerprint(generationCache.input, generationCache.fingerprint, message => loggerRef.current.warn(message));
      }
      lastGeneratedMetrics = metrics;
      loggerRef.current.info(`generated POMs (${metrics.entryCount} entries, ${metrics.interactiveComponentCount} interactive components, ${metrics.dataTestIdCount} selectors)`);
    },
    closeBundle() {
      loggerRef.current.info("build complete");
    },
  } satisfies PluginOption;
}
