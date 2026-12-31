import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";

import type { PluginOption } from "vite";

import { buildRouteMetaByComponent, generateFiles } from "../../class-generation";
import type { RouteMeta } from "../../class-generation";
import type { ElementMetadata } from "../../metadata-collector";
import type { CrossFileKeyBinding, CrossFileKeyRegistry } from "../../transform";
import { introspectRouterForPlugins, type RouterIntrospectionRequest } from "./route-introspection";
import type { IComponentDependencies, NativeWrappersMap, RouterIntrospectionResult } from "../../utils";
import { setResolveToComponentNameFn, setRouteNameToComponentNameMap, toPascalCase } from "../../utils";
import {
  getBuildComponentAnalysisCachePath,
  loadBuildComponentAnalysisCache,
  saveBuildComponentAnalysisCache,
  type CachedBuildComponentAnalysis,
} from "./build-analysis-cache";
import { openBuildRenderCache } from "./build-render-cache";
import {
  computeRouterCacheFingerprint,
  loadRouterIntrospectionCache,
  saveRouterIntrospectionCache,
} from "./build-router-cache";
import { walkVueFiles } from "../fs-utils";
import type { IncludeFilePredicate } from "../types";
import type { VuePomGeneratorLogger } from "../logger";
import { normalizePathKey, resolveComponentNameFromPath, safeRealpath } from "../path-utils";
import type { ResolvedGenerationSupportOptions } from "../resolved-generation-options";

interface BuildProcessorOptions {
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

  basePageClassPath: string;
  normalizedBasePagePath: string;
  generation: ResolvedGenerationSupportOptions;
  projectRootRef: { current: string };
  collectSource: (code: string, filename: string) => Promise<CrossFileKeyBinding[]>;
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

function areCrossFileKeyBindingsEqual(
  left: CrossFileKeyBinding[],
  right: CrossFileKeyBinding[],
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  const rightByName = new Map(right);
  return left.every(([childComponentName, propName]) => rightByName.get(childComponentName) === propName);
}

export function createBuildProcessorPlugin(options: BuildProcessorOptions): PluginOption {
  const {
    componentHierarchyMap,
    elementMetadata,
    vueFilesPathMap,
    crossFileKeyRegistry,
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

  const resolveSourcePath = (filePath: string) =>
    options.includeFile ? safeRealpath(path.resolve(filePath)) : path.resolve(filePath);

  const computeWrapperFingerprint = async (scannedPaths: Set<string>): Promise<string> => {
    const parts: string[] = [];
    const wrapperRoots = Array.from(new Set(
      getWrapperSearchRoots().map(root => resolveSourcePath(path.resolve(projectRootRef.current, root))),
    )).sort();

    for (const root of wrapperRoots) {
      const files = await walkVueFiles(root);
      if (!files)
        continue;

      for (const filePath of files) {
        const absolutePath = path.resolve(filePath);
        if (scannedPaths.has(absolutePath))
          continue;

        const stat = fs.statSync(absolutePath, { throwIfNoEntry: false });
        if (!stat?.isFile())
          continue;

        parts.push(`${path.relative(projectRootRef.current, absolutePath)}:${stat.mtimeMs}:${stat.size}`);
      }
    }

    return parts.sort().join("|");
  };

  const computeAnalysisOptionsFingerprint = () => JSON.stringify({
    viewsDir: getViewsDirAbs(),
    sourceDirs: getSourceDirs(),
    testIdAttribute,
    existingIdBehavior: generation.existingIdBehavior,
    nameCollisionBehavior: generation.nameCollisionBehavior,
    missingSemanticNameBehavior: generation.missingSemanticNameBehavior,
    skipTestIdGenerationInsideComponents,
    optionKeyAttribute,
    nativeWrappers,
  });

  interface SourceCandidate {
    absolutePath: string;
    componentName: string;
    mtimeMs: number;
    size: number;
  }

  /**
   * Walk configured source directories and compile any .vue files not already in the hierarchy map.
   * One-shot generation reuses the persistent component analysis cache, recompiling only changed
   * files and components whose dependencies changed.
   */
  const supplementHierarchyFromFilesystem = async () => {
    const started = performance.now();
    const knownVueFileComponents = new Map<string, string>();
    for (const [componentName, filePath] of vueFilesPathMap.entries())
      knownVueFileComponents.set(normalizePathKey(filePath), componentName);

    const candidates: SourceCandidate[] = [];
    const plannedComponents = new Set<string>();
    let sourceDirectories = 0;
    for (const dir of getSourceDirs()) {
      const absDir = path.resolve(projectRootRef.current, dir);
      const walkedRoot = options.includeFile ? safeRealpath(absDir) : absDir;
      const files = await walkVueFiles(walkedRoot);
      if (!files)
        continue;
      sourceDirectories++;

      for (const filePath of files) {
        const absolutePath = path.resolve(filePath);
        if (options.includeFile && !options.includeFile(absolutePath))
          continue;
        // Skip components already processed by the build transform pipeline without
        // resolving their canonical names through the filesystem again.
        const knownComponentName = knownVueFileComponents.get(normalizePathKey(absolutePath));
        if (knownComponentName !== undefined && componentHierarchyMap.has(knownComponentName))
          continue;
        const componentName = resolveComponentNameFromPath({
          filename: absolutePath,
          projectRoot: projectRootRef.current,
          viewsDirAbs: getViewsDirAbs(),
          sourceDirs: getSourceDirs(),
          extraRoots: [process.cwd()],
        });

        if (componentHierarchyMap.has(componentName) || plannedComponents.has(componentName))
          continue;

        plannedComponents.add(componentName);
        const stat = fs.statSync(absolutePath, { throwIfNoEntry: false });
        if (!stat?.isFile())
          continue;

        candidates.push({
          absolutePath,
          componentName,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
        });
      }
    }

    if (generationOnly && sourceDirectories === 0) {
      throw new Error("[vue-pom-generator] No configured source directories exist. Check the Vite root and injection directories.");
    }

    let compiledCount = 0;
    if (generationOnly) {
      const cachePath = getBuildComponentAnalysisCachePath(projectRootRef.current);
      const scannedPaths = new Set(candidates.map(candidate => candidate.absolutePath));
      const cacheFingerprint = `${await computeWrapperFingerprint(scannedPaths)}|options=${computeAnalysisOptionsFingerprint()}`;
      const warnCache = (message: string) => loggerRef.current.warn(message);
      const cached = loadBuildComponentAnalysisCache(cachePath, projectRootRef.current, cacheFingerprint, warnCache);
      let pendingCandidates = candidates;
      let nextCache = new Map<string, CachedBuildComponentAnalysis>();
      let incrementalAffected: Set<string> | null = null;

      if (cached && cached.size === candidates.length && candidates.every(candidate => cached.has(candidate.absolutePath))) {
        const staleComponents = new Set<string>();
        let componentNamesMatch = true;
        for (const candidate of candidates) {
          const entry = cached.get(candidate.absolutePath)!;
          if (entry.componentName !== candidate.componentName) {
            componentNamesMatch = false;
            break;
          }
          if (entry.mtimeMs !== candidate.mtimeMs || entry.size !== candidate.size)
            staleComponents.add(candidate.componentName);
        }

        if (componentNamesMatch && staleComponents.size === 0) {
          for (const candidate of candidates) {
            const entry = cached.get(candidate.absolutePath)!;
            if (!entry.dependencies)
              continue;
            componentHierarchyMap.set(entry.componentName, entry.dependencies);
            vueFilesPathMap.set(entry.componentName, entry.dependencies.filePath);
            if (entry.elementMetadata)
              elementMetadata.set(entry.componentName, entry.elementMetadata);
          }
          pendingCandidates = [];
          nextCache = new Map(cached);
        }
        else if (componentNamesMatch) {
          // A changed SFC invalidates itself and every cached component that uses it as a
          // child/wrapper; those components are recompiled in their original order.
          const dependents = new Map<string, Set<string>>();
          for (const entry of cached.values()) {
            if (!entry.dependencies)
              continue;
            const referenced = new Set([
              ...(entry.dependencies.childrenComponentSet ?? []),
              ...(entry.dependencies.usedComponentSet ?? []),
            ]);
            for (const name of referenced) {
              let names = dependents.get(name);
              if (!names) {
                names = new Set();
                dependents.set(name, names);
              }
              names.add(entry.componentName);
            }
          }
          const affected = new Set(staleComponents);
          const queue = [...staleComponents];
          while (queue.length) {
            const name = queue.pop()!;
            for (const dependent of dependents.get(name) ?? []) {
              if (affected.has(dependent))
                continue;
              affected.add(dependent);
              queue.push(dependent);
            }
          }

          for (const candidate of candidates) {
            const entry = cached.get(candidate.absolutePath)!;
            if (affected.has(entry.componentName) || !entry.dependencies)
              continue;
            componentHierarchyMap.set(entry.componentName, entry.dependencies);
            vueFilesPathMap.set(entry.componentName, entry.dependencies.filePath);
            if (entry.elementMetadata)
              elementMetadata.set(entry.componentName, entry.elementMetadata);
          }
          pendingCandidates = candidates.filter(candidate => affected.has(candidate.componentName));
          nextCache = new Map(cached);
          incrementalAffected = affected;
        }
      }

      const compileCandidate = async (candidate: SourceCandidate) => {
        const previousBindings = nextCache.get(candidate.absolutePath)?.crossFileKeyBindings ?? [];
        componentHierarchyMap.delete(candidate.componentName);
        vueFilesPathMap.delete(candidate.componentName);
        elementMetadata.delete(candidate.componentName);
        const crossFileKeyBindings = await collectSource(
          await fs.promises.readFile(candidate.absolutePath, "utf8"),
          candidate.absolutePath,
        );
        nextCache.set(candidate.absolutePath, {
          componentName: candidate.componentName,
          mtimeMs: candidate.mtimeMs,
          size: candidate.size,
          dependencies: componentHierarchyMap.get(candidate.componentName) ?? null,
          elementMetadata: elementMetadata.get(candidate.componentName) ?? null,
          crossFileKeyBindings,
        });
        compiledCount++;
        return { previousBindings, crossFileKeyBindings };
      };

      if (pendingCandidates.length > 0) {
        crossFileKeyRegistry.clear();
      }

      if (incrementalAffected) {
        const affected = incrementalAffected;
        const candidateIndexByName = new Map(candidates.map((candidate, index) => [candidate.componentName, index]));
        for (const [index, candidate] of candidates.entries()) {
          if (!affected.has(candidate.componentName)) {
            const entry = nextCache.get(candidate.absolutePath);
            if (entry) {
              for (const [childComponentName, propName] of entry.crossFileKeyBindings)
                crossFileKeyRegistry.set(childComponentName, propName);
            }
            continue;
          }

          const { previousBindings, crossFileKeyBindings } = await compileCandidate(candidate);
          if (areCrossFileKeyBindingsEqual(previousBindings, crossFileKeyBindings))
            continue;

          const changedChildren = new Set([
            ...previousBindings.map(([childComponentName]) => childComponentName),
            ...crossFileKeyBindings.map(([childComponentName]) => childComponentName),
          ]);
          for (const childComponentName of changedChildren) {
            if (affected.has(childComponentName))
              continue;
            const childIndex = candidateIndexByName.get(childComponentName);
            if (childIndex === undefined || childIndex <= index)
              continue;
            affected.add(childComponentName);
            componentHierarchyMap.delete(childComponentName);
            vueFilesPathMap.delete(childComponentName);
            elementMetadata.delete(childComponentName);
          }
        }
      }
      else {
        for (const candidate of pendingCandidates) {
          await compileCandidate(candidate);
        }
      }

      if (pendingCandidates.length > 0) {
        // Rebuild in source scan order so manifests and outputs stay byte-identical
        // to a full generation even when a changed component was compiled out of order.
        const orderedHierarchy = new Map<string, IComponentDependencies>();
        const orderedPaths = new Map<string, string>();
        for (const candidate of candidates) {
          const dependencies = componentHierarchyMap.get(candidate.componentName);
          if (dependencies) orderedHierarchy.set(candidate.componentName, dependencies);
          const filePath = vueFilesPathMap.get(candidate.componentName);
          if (filePath) orderedPaths.set(candidate.componentName, filePath);
        }
        componentHierarchyMap.clear();
        for (const [name, dependencies] of orderedHierarchy) componentHierarchyMap.set(name, dependencies);
        vueFilesPathMap.clear();
        for (const [name, filePath] of orderedPaths) vueFilesPathMap.set(name, filePath);
      }

      if (compiledCount > 0) {
        saveBuildComponentAnalysisCache(cachePath, projectRootRef.current, cacheFingerprint, nextCache, warnCache);
      }
    }
    else {
      for (const candidate of candidates) {
        await collectSource(await fs.promises.readFile(candidate.absolutePath, "utf8"), candidate.absolutePath);
        compiledCount++;
      }
    }

    if (compiledCount > 0) {
      loggerRef.current.info(`supplemented ${compiledCount} components from filesystem walk (not in build graph)`);
    }
    loggerRef.current.info(`component analysis: ${(performance.now() - started).toFixed(0)}ms (${candidates.length} files, ${compiledCount} compiled)`);
  };

  return {
    name: "vue-pom-generator-build",
    // This plugin exists to generate code on build output; it is not needed during dev-server HMR.
    apply: "build",
    enforce: "pre",
    async buildStart() {
      // Router introspection: build a route-name -> component-name map once per build.
      // This enables `:to`-based methods to return `new <TargetPage>(page)`.
      if (!routerAwarePoms) {
        setRouteNameToComponentNameMap(new Map());
        setResolveToComponentNameFn(() => null);
        return;
      }

      const introspectionStarted = performance.now();
      const sourceDirs = getSourceDirs();
      const viewsDirAbs = getViewsDirAbs();
      const routerRequest: RouterIntrospectionRequest = {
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
          viewsDirAbs,
          sourceDirs,
        },
      };
      const routerFingerprint = generationOnly
        ? computeRouterCacheFingerprint(
            { ...routerRequest, sourceDirs, viewsDirAbs },
            message => loggerRef.current.warn(message),
          )
        : null;
      let result = routerFingerprint
        ? loadRouterIntrospectionCache(projectRootRef.current, routerFingerprint, loggerRef.current)
        : null;
      if (!result) {
        result = await introspectRouterForPlugins(routerRequest);
        if (routerFingerprint) {
          saveRouterIntrospectionCache(projectRootRef.current, routerFingerprint, result, loggerRef.current);
        }
      }
      loggerRef.current.info(`router introspection: ${(performance.now() - introspectionStarted).toFixed(0)}ms`);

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

      if (!fs.existsSync(basePageClassPath)) {
        this.error(`Base page runtime file not found at ${basePageClassPath}. Ensure it is included in the build.`);
      }
      this.addWatchFile(basePageClassPath);

      const pointerPath = path.resolve(path.dirname(basePageClassPath), "pointer.ts");
      if (!fs.existsSync(pointerPath)) {
        this.error(`pointer.ts not found at ${pointerPath}. Ensure it is included in the build.`);
      }
      this.addWatchFile(pointerPath);

      const calloutPath = path.resolve(path.dirname(basePageClassPath), "callout.ts");
      if (!fs.existsSync(calloutPath)) {
        this.error(`callout.ts not found at ${calloutPath}. Ensure it is included in the build.`);
      }
      this.addWatchFile(calloutPath);

      const floatingUiCalloutPath = path.resolve(path.dirname(basePageClassPath), "floating-ui-callout.ts");
      if (fs.existsSync(floatingUiCalloutPath)) {
        this.addWatchFile(floatingUiCalloutPath);
      }
    },
    async buildEnd(error) {
      if (error) {
        return;
      }

      // Supplement the hierarchy with any .vue files in configured source dirs that were not
      // part of the Vite build graph (e.g. unused components, dynamic-only imports).
      await supplementHierarchyFromFilesystem();

      const metrics = summarizeHierarchyMap(componentHierarchyMap);
      if (!generationOnly && !options.includeFile && metrics.dataTestIdCount <= 0) {
        // Skip generation rather than overwriting an existing aggregated file with selector-less output.
        return;
      }

      if (!generationOnly && isLessRich(metrics, lastGeneratedMetrics)) {
        // If we already generated from a richer pass, do not clobber it with a smaller/partial pass.
        return;
      }

      const buildRenderCache = generationOnly
        ? openBuildRenderCache(projectRootRef.current, loggerRef.current)
        : undefined;
      await generateFiles(componentHierarchyMap, vueFilesPathMap, normalizedBasePagePath, {
        renderCache: buildRenderCache?.cache,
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
      buildRenderCache?.save();
      lastGeneratedMetrics = metrics;
      loggerRef.current.info(`generated POMs (${metrics.entryCount} entries, ${metrics.interactiveComponentCount} interactive components, ${metrics.dataTestIdCount} selectors)`);
    },
    closeBundle() {
      loggerRef.current.info("build complete");
    },
  } satisfies PluginOption;
}
