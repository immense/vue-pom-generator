import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";

import type { BindingMetadata } from "@vue/compiler-core";
import * as compilerDom from "@vue/compiler-dom";
import { compileScript, parse as parseSfc } from "@vue/compiler-sfc";
import type { PluginOption, ViteDevServer } from "vite";

import { buildRouteMetaByComponent, generateFiles } from "../../class-generation";
import type { RouteMeta } from "../../class-generation";
import type { ElementMetadata } from "../../metadata-collector";
import { introspectRouterForPlugins } from "./route-introspection";
import { createTestIdTransform } from "../../transform";
import { TypeScriptRenderCache } from "../../typescript-codegen";
import type { IComponentDependencies, NativeWrappersMap, RouterIntrospectionResult } from "../../utils";
import { setResolveToComponentNameFn, setRouteNameToComponentNameMap, toPascalCase } from "../../utils";
import { invalidateWrapperContractForFile, resetWrapperContractCaches } from "../../wrapper-contract";
import type { VuePomGeneratorLogger } from "../logger";
import { type IncludeFilePredicate, VUE_POM_GENERATOR_READY_EVENT } from "../types";
import type { CachedComponentAnalysis } from "../analysis-cache";
import {
  getComponentAnalysisCachePath,
  loadComponentAnalysisCache,
  saveComponentAnalysisCache,
} from "../analysis-cache";
import { isSkippedVueWalkDirectory } from "../fs-utils";
import { isPathWithinDir, resolveComponentNameFromPath, safeRealpath, toPosixSlashes } from "../path-utils";
import type { ResolvedGenerationSupportOptions } from "../resolved-generation-options";
import { resolveExistingIdBehavior } from "../vue-plugin";

interface DevProcessorOptions {
  includeFile?: IncludeFilePredicate;
  elementMetadata: Map<string, Map<string, ElementMetadata>>;
  nativeWrappers: NativeWrappersMap;
  optionKeyAttribute: Record<string, string>;
  skipTestIdGenerationInsideComponents: string[];
  getPageDirs: () => string[];
  getComponentDirs: () => string[];
  getLayoutDirs: () => string[];
  getViewsDir: () => string;
  getSourceDirs: () => string[];
  getWrapperSearchRoots: () => string[];

  projectRootRef: { current: string };
  normalizedBasePagePath: string;
  basePageClassPath: string;
  generation: ResolvedGenerationSupportOptions;
  getResolvedRouterEntry: () => string | undefined;

  loggerRef: { current: VuePomGeneratorLogger };

  /** Block `configureServer` until the initial scan and generation finish. */
  awaitInitialGeneration?: boolean;
  resetVuePluginCaches: () => void;
}

export function createDevProcessorPlugin(options: DevProcessorOptions): PluginOption {
  const {
    includeFile = () => true,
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
    getResolvedRouterEntry,
    loggerRef,
    awaitInitialGeneration = false,
    resetVuePluginCaches,
  } = options;

  const resetCaches = () => {
    resetWrapperContractCaches();
    resetVuePluginCaches();
  };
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
    nameCollisionBehavior,
    missingSemanticNameBehavior,
    existingIdBehavior,
    testIdAttribute,
    routerAwarePoms,
    routerType,
    routerModuleShims,
  } = generation;

  // Bridge between configureServer (where we have timers/logger) and handleHotUpdate.
  let scheduleVueFileRegen: ((filePath: string, source: "hmr" | "fs") => void) | null = null;
  const getProjectRootCandidates = () => Array.from(new Set([
    path.resolve(projectRootRef.current),
    path.resolve(process.cwd()),
  ]));
  const resolveProjectPath = (maybePath: string) => {
    if (path.isAbsolute(maybePath))
      return maybePath;

    const candidates = getProjectRootCandidates().map(root => path.resolve(root, maybePath));
    return candidates.find(candidate => fs.existsSync(candidate)) ?? candidates[0]!;
  };
  const resolveSourcePath = (filePath: string) => options.includeFile ? safeRealpath(path.resolve(filePath)) : path.resolve(filePath);
  const getSourceDirRoots = () => Array.from(new Set(
    getProjectRootCandidates().flatMap(root => getSourceDirs().map(dir => resolveSourcePath(path.resolve(root, dir)))),
  ));
  const isContainedInScanDirs = (filePath: string) => {
    const absolutePath = resolveSourcePath(filePath);
    return getSourceDirRoots().some(scanDirAbs => isPathWithinDir(absolutePath, scanDirAbs));
  };

  return {
    name: "vue-pom-generator-dev",
    apply: "serve",

    // Prefer hot-update events over filesystem change events for speed and reliability.
    // This fires when Vite has actually processed the module update.
    handleHotUpdate(ctx) {
      if (!scheduleVueFileRegen)
        return;
      if (!ctx.file.endsWith(".vue"))
        return;

      if (!isContainedInScanDirs(ctx.file))
        return;

      try {
        scheduleVueFileRegen(ctx.file, "hmr");
      } catch (cause) {
        throw new Error(
          `[vue-pom-generator] dev generation failed during HMR ${ctx.file}: ${cause instanceof Error ? cause.message : String(cause)}`,
          { cause },
        );
      }
    },

    async configureServer(server: ViteDevServer) {
      const renderCache = new TypeScriptRenderCache();
      const getViewsDirAbs = () => resolveSourcePath(resolveProjectPath(getViewsDir()));
      const getPageDirsAbs = () => getPageDirs().map(dir => resolveSourcePath(resolveProjectPath(dir)));

      // Router introspection (dev-server): mirror the buildStart behavior.
      let routeMetaByComponent: Record<string, RouteMeta> | undefined;
      // Kept so `componentGraph` generation reuses this introspection instead of starting
      // another one.
      let routeMetaEntries: RouterIntrospectionResult["routeMetaEntries"] = [];
      // Counts invalidations so an invalidation that arrives while introspection is
      // running is not erased by the result of that introspection.
      let routeMetaVersion = 0;
      let appliedRouteMetaVersion = 0;
      const markRouteMetaStale = () => {
        routeMetaVersion++;
      };

      const introspectRouter = async (): Promise<RouterIntrospectionResult | null> => {
        if (!routerAwarePoms) {
          setRouteNameToComponentNameMap(new Map());
          setResolveToComponentNameFn(() => null);
          return null;
        }

        return await introspectRouterForPlugins({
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
            extraRoots: [process.cwd()],
          },
        });
      };

      const applyRouterResult = (result: RouterIntrospectionResult | null) => {
        if (!result) {
          routeMetaByComponent = undefined;
          routeMetaEntries = [];
          return;
        }

        const { routeNameMap, routePathMap } = result;
        setRouteNameToComponentNameMap(routeNameMap);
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
        routeMetaEntries = result.routeMetaEntries;
        routeMetaByComponent = routerAwarePoms
          ? buildRouteMetaByComponent(result.routeMetaEntries)
          : undefined;
      };

      const routerInitPromise = (async () => {
        applyRouterResult(await introspectRouter());
      })();

      // Generation reuses the introspection result instead of starting another Vite
      // SSR server. Route definitions only change with non-SFC modules (or, in Nuxt,
      // with page files), so a save of a component does not invalidate it.
      const ensureRouteMeta = async () => {
        if (appliedRouteMetaVersion === routeMetaVersion)
          return;
        // Record the version being read: if an invalidation arrives while the router
        // files are being introspected, the mismatch keeps the next generation stale.
        const versionBeingApplied = routeMetaVersion;
        applyRouterResult(await introspectRouter());
        appliedRouteMetaVersion = versionBeingApplied;
      };

      const logInfo = (message: string) => loggerRef.current.info(message);
      const logDebug = (message: string) => loggerRef.current.debug(message);

      let scheduleVueFileRegenLocal: ((filePath: string, source: "hmr" | "fs") => void) | null = null;

      const formatMs = (ms: number) => `${ms.toFixed(1)}ms`;

      // Module extensions that can define routes (as opposed to `.vue` templates).
      const routeDefinitionExtensions = new Set([".ts", ".mts", ".cts", ".tsx", ".js", ".mjs", ".cjs", ".jsx"]);

      const getScriptInfo = (
        descriptor: ReturnType<typeof parseSfc>["descriptor"],
        filename: string,
      ): { bindings?: BindingMetadata; isScriptSetup: boolean } => {
        try {
          if (!descriptor.script && !descriptor.scriptSetup)
            return { bindings: undefined, isScriptSetup: false };
          const scriptBlock = compileScript(descriptor, { id: toPosixSlashes(filename) });
          return { bindings: scriptBlock.bindings, isScriptSetup: !!descriptor.scriptSetup };
        }
        catch {
          return { bindings: undefined, isScriptSetup: false };
        }
      };

      const walkFilesRecursive = (rootDir: string): string[] => {
        const out: string[] = [];
        const stack: string[] = [rootDir];
        while (stack.length) {
          const dir = stack.pop();
          if (!dir) continue;
          let entries: Array<fs.Dirent> = [];
          try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
          }
          catch {
            continue;
          }

          for (const ent of entries) {
            if (ent.isDirectory()) {
              if (isSkippedVueWalkDirectory(ent.name))
                continue;
              stack.push(path.join(dir, ent.name));
              continue;
            }
            if (ent.isFile() && ent.name.endsWith(".vue")) {
              out.push(path.join(dir, ent.name));
            }
          }
        }
        return out;
      };

      // Wrapper SFCs outside the scanned set still decide which methods a
      // component generates, so their state is part of the analysis cache key.
      const computeWrapperFingerprint = (scannedPaths: Set<string>): string => {
        const parts: string[] = [];
        const wrapperRoots = Array.from(new Set(
          getWrapperSearchRoots().map(root => resolveSourcePath(resolveProjectPath(root))),
        )).sort();

        for (const root of wrapperRoots) {
          if (!fs.existsSync(root))
            continue;

          for (const filePath of walkFilesRecursive(root)) {
            if (scannedPaths.has(filePath))
              continue;

            const stat = fs.statSync(filePath, { throwIfNoEntry: false });
            if (!stat?.isFile())
              continue;

            parts.push(`${path.relative(projectRootRef.current, filePath)}:${stat.mtimeMs}:${stat.size}`);
          }
        }

        return parts.sort().join("|");
      };

      // The cached dependencies were produced with the transform options below, so a
      // change to any of them must discard the cache even when no file was edited.
      const computeAnalysisOptionsFingerprint = () => JSON.stringify({
        viewsDir: getViewsDirAbs(),
        sourceDirs: getSourceDirs(),
        testIdAttribute,
        existingIdBehavior,
        nameCollisionBehavior,
        missingSemanticNameBehavior,
        skipTestIdGenerationInsideComponents,
        optionKeyAttribute,
        nativeWrappers,
      });

      // Build a complete snapshot once, then incrementally update on each changed .vue.
      let snapshotHierarchy = new Map<string, IComponentDependencies>();
      let snapshotVuePathMap = new Map<string, string>();
      const filePathToComponentName = new Map<string, string>();

      const createEmptyComponentDependencies = (absolutePath: string): IComponentDependencies => {
        const viewsDirAbs = path.resolve(getViewsDirAbs());
        const relToViewsDir = path.relative(viewsDirAbs, absolutePath);
        const isView = !relToViewsDir.startsWith("..") && !path.isAbsolute(relToViewsDir);

        return {
          filePath: absolutePath,
          childrenComponentSet: new Set<string>(),
          usedComponentSet: new Set<string>(),
          dataTestIdSet: new Set(),
          isView,
          methodsContent: "",
        };
      };

      const getComponentNameForFile = (filePath: string) => {
        const normalized = path.resolve(filePath);
        const existing = filePathToComponentName.get(normalized);
        if (existing)
          return existing;
        const name = resolveComponentNameFromPath({
          filename: normalized,
          projectRoot: projectRootRef.current,
          viewsDirAbs: getViewsDirAbs(),
          sourceDirs: getSourceDirs(),
          extraRoots: [process.cwd()],
        });
        filePathToComponentName.set(normalized, name);
        return name;
      };

      const compileVueFileIntoSnapshot = (
        filePath: string,
        targetHierarchy: Map<string, IComponentDependencies> = snapshotHierarchy,
        targetVuePathMap: Map<string, string> = snapshotVuePathMap,
      ) => {
        const started = performance.now();
        const absolutePath = path.resolve(filePath);
        const componentName = getComponentNameForFile(absolutePath);

        let sfc = "";
        try {
          sfc = fs.readFileSync(absolutePath, "utf8");
        }
        catch {
          return { componentName, ms: performance.now() - started, compiled: false };
        }

        // One parse per file: the template and the script bindings both come from it.
        const { descriptor } = parseSfc(sfc, { filename: absolutePath });
        const template = descriptor.template?.content ?? "";
        if (!template.trim()) {
          targetVuePathMap.set(componentName, absolutePath);
          targetHierarchy.set(componentName, createEmptyComponentDependencies(absolutePath));
          return { componentName, ms: performance.now() - started, compiled: true };
        }

        // Compile <script>/<script setup> to get binding metadata so the
        // template compiler resolves identifiers the same way the Vue
        // plugin does during a full build (with prefixIdentifiers).
        // For <script setup> components, the Vue plugin compiles templates
        // in inline mode, which keeps identifiers as-is instead of adding
        // a $setup. prefix. We mirror that here.
        const { bindings: bindingMetadata, isScriptSetup } = getScriptInfo(descriptor, absolutePath);

        const provisionalHierarchy = new Map<string, IComponentDependencies>();
        const provisionalKeyRegistry = new Map<string, string>();
        const provisionalVuePathMap = new Map(targetVuePathMap);
        provisionalVuePathMap.set(componentName, absolutePath);

        compilerDom.compile(template, {
          filename: absolutePath,
          prefixIdentifiers: true,
          inline: isScriptSetup,
          bindingMetadata,
          // Vue templates may contain TypeScript type annotations in expressions
          // (e.g. `@row-click="(row: RowType) => navigateTo(...)"` in Nuxt + TS
          // apps). Without this flag, Vue's internal processExpression step
          // delegates to @babel/parser without the TS plugin and crashes on
          // "Unexpected token, expected ','".
          expressionPlugins: ["typescript"],
          nodeTransforms: [
            createTestIdTransform(
              componentName,
              provisionalHierarchy,
              nativeWrappers,
              skipTestIdGenerationInsideComponents,
              getViewsDirAbs(),
              {
                existingIdBehavior: resolveExistingIdBehavior(existingIdBehavior, componentName),
                nameCollisionBehavior,
                missingSemanticNameBehavior,
                testIdAttribute,
                warn: message => loggerRef.current.warn(message),
                vueFilesPathMap: provisionalVuePathMap,
                wrapperSearchRoots: getWrapperSearchRoots(),
                crossFileKeyRegistry: provisionalKeyRegistry,
                optionKeyAttribute,
              },
            ),
          ],
        });

        targetVuePathMap.set(componentName, absolutePath);
        targetHierarchy.set(
          componentName,
          provisionalHierarchy.get(componentName) ?? createEmptyComponentDependencies(absolutePath),
        );

        return { componentName, ms: performance.now() - started, compiled: true };
      };

      const fullRebuildSnapshotFromFilesystem = async (logLabel: string) => {
        const t0 = performance.now();
        // Directory contents drive wrapper path resolution; a fresh scan cannot trust per-file lookups.
        resetCaches();
        const nextHierarchy = new Map<string, IComponentDependencies>();
        const nextVuePathMap = new Map<string, string>();
        filePathToComponentName.clear();

        const sourceRoots = getSourceDirRoots();
        const files: Array<{ filePath: string; mtimeMs: number; size: number }> = [];
        for (const absDir of sourceRoots) {
          if (!fs.existsSync(absDir))
            continue;

          for (const filePath of walkFilesRecursive(absDir)) {
            if (!includeFile(filePath))
              continue;

            const stat = fs.statSync(filePath, { throwIfNoEntry: false });
            if (stat?.isFile())
              files.push({ filePath, mtimeMs: stat.mtimeMs, size: stat.size });
          }
        }

        const totalVueFiles = files.length;
        const cachePath = getComponentAnalysisCachePath(projectRootRef.current);
        const cacheFingerprint = `${computeWrapperFingerprint(new Set(files.map(file => file.filePath)))}|options=${computeAnalysisOptionsFingerprint()}`;
        const warnCache = (message: string) => loggerRef.current.warn(message);
        const cached = loadComponentAnalysisCache(cachePath, projectRootRef.current, cacheFingerprint, warnCache);
        // Any added, removed or edited file invalidates the whole snapshot: a change to a
        // wrapper changes the methods generated for the components that use it.
        const cacheIsCurrent = !!cached
          && cached.size === files.length
          && files.every(file => {
            const entry = cached.get(file.filePath);
            return !!entry
              && entry.mtimeMs === file.mtimeMs
              && entry.size === file.size
              && path.resolve(entry.dependencies.filePath) === path.resolve(file.filePath);
          });

        let compiledCount = 0;
        if (cacheIsCurrent && cached) {
          for (const file of files) {
            const entry = cached.get(file.filePath)!;
            filePathToComponentName.set(path.resolve(file.filePath), entry.componentName);
            nextHierarchy.set(entry.componentName, entry.dependencies);
            nextVuePathMap.set(entry.componentName, entry.dependencies.filePath);
          }
        }
        else {
          const nextCache = new Map<string, CachedComponentAnalysis>();
          for (const [index, file] of files.entries()) {
            const res = compileVueFileIntoSnapshot(file.filePath, nextHierarchy, nextVuePathMap);
            if (res.compiled)
              compiledCount++;
            const dependencies = nextHierarchy.get(res.componentName);
            if (dependencies) {
              nextCache.set(file.filePath, {
                componentName: res.componentName,
                mtimeMs: file.mtimeMs,
                size: file.size,
                dependencies,
              });
            }
            // Let the event loop run so the server can start listening and answer requests
            // while the scan continues. Compiling one file is fast; yielding every so often
            // keeps startup responsive without adding meaningful overhead.
            if ((index + 1) % 25 === 0) {
              await new Promise(resolve => setImmediate(resolve));
            }
          }
          saveComponentAnalysisCache(cachePath, projectRootRef.current, cacheFingerprint, nextCache, warnCache);
        }

        snapshotHierarchy = nextHierarchy;
        snapshotVuePathMap = nextVuePathMap;

        const t1 = performance.now();
        logInfo(`scan(${logLabel}): found ${totalVueFiles} .vue files in ${getSourceDirs().join(", ")}`);
        const cacheState = cacheIsCurrent ? " (cache hit)" : "";
        logInfo(`compile(${logLabel}): ${compiledCount}/${totalVueFiles} files in ${formatMs(t1 - t0)} (components=${snapshotHierarchy.size})${cacheState}`);
      };

      const generateAggregatedFromSnapshot = async (logLabel: string) => {
        const t0 = performance.now();
        await generateFiles(snapshotHierarchy, snapshotVuePathMap, normalizedBasePagePath, {
          renderCache,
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
          pageDirs: getPageDirs(),
          componentDirs: getComponentDirs(),
          layoutDirs: getLayoutDirs(),
          testIdAttribute,
          vueRouterFluentChaining: routerAwarePoms,
          routerEntry: getResolvedRouterEntry(),
          routerType,
          routeMetaByComponent,
          routeMetaEntries,
          elementMetadata,
        });
        const t1 = performance.now();
        logInfo(`generate(${logLabel}): components=${snapshotHierarchy.size} in ${formatMs(t1 - t0)}`);
      };

      let timer: NodeJS.Timeout | null = null;
      let maxWaitTimer: NodeJS.Timeout | null = null;
      const pendingChangedVueFiles = new Set<string>();
      const pendingDeletedComponents = new Set<string>();
      let regenerationSequence: Promise<void> = Promise.resolve();

      const logGenerationFailure = (reason: string, failure: Error | string) => {
        const detail = typeof failure === "string" ? failure : failure.stack ?? failure.message;
        server.config.logger.error(`[vue-pom-generator] dev generation failed during ${reason}: ${detail}`);
      };

      const initialBuildPromise = (async () => {
        const t0 = performance.now();
        await routerInitPromise;
        await fullRebuildSnapshotFromFilesystem("startup");
        await generateAggregatedFromSnapshot("startup");
        const t1 = performance.now();
        logInfo(`startup total: ${formatMs(t1 - t0)}`);
      })();

      // Resolves to null on success, or to the error that ended the startup build. Every
      // consumer awaits this instead of the raw promise, so one startup failure cannot
      // rethrow into the watcher handlers or be reported as an unhandled rejection.
      const initialBuildSettled: Promise<Error | null> = initialBuildPromise.then(
        () => null,
        (error) => {
          logGenerationFailure("startup", error instanceof Error ? error : String(error));
          loggerRef.current.warn(
            "[vue-pom-generator] Saving a component will not regenerate the POM files until the dev server restarts, because the first generation failed.",
          );
          return error instanceof Error ? error : new Error(String(error));
        },
      );

      const regenerateFromPending = async (reason: string) => {
        const t0 = performance.now();
        const startupFailure = await initialBuildSettled;
        if (startupFailure) {
          // The in-memory snapshot may be incomplete, so regenerating now could write
          // fewer POM members than the project has. Queue entries are dropped because
          // they cannot be applied until the server restarts.
          logDebug(`skipped(${reason}): startup generation failed earlier`);
          pendingChangedVueFiles.clear();
          pendingDeletedComponents.clear();
          return null;
        }
        await ensureRouteMeta();

        const nextHierarchy = new Map(snapshotHierarchy);
        const nextVuePathMap = new Map(snapshotVuePathMap);

        for (const componentName of pendingDeletedComponents) {
          nextHierarchy.delete(componentName);
          nextVuePathMap.delete(componentName);
        }

        const files = Array.from(pendingChangedVueFiles);
        const deletedCount = pendingDeletedComponents.size;
        pendingChangedVueFiles.clear();
        pendingDeletedComponents.clear();

        let compileMs = 0;
        for (const f of files) {
          const res = compileVueFileIntoSnapshot(f, nextHierarchy, nextVuePathMap);
          compileMs += res.ms;
        }

        snapshotHierarchy = nextHierarchy;
        snapshotVuePathMap = nextVuePathMap;

        const t1 = performance.now();
        await generateAggregatedFromSnapshot(reason);
        const t2 = performance.now();

        return {
          files,
          deletedCount,
          compileMs,
          preGenerateMs: t1 - t0,
          generateMs: t2 - t1,
          totalMs: t2 - t0,
        };
      };

      const enqueueRegeneration = (reason: string) => {
        const currentRun = regenerationSequence
          .catch(() => undefined)
          .then(() => regenerateFromPending(reason));
        regenerationSequence = currentRun.then(() => undefined, () => undefined);
        return currentRun;
      };

      // Never pass globs to watcher.add(): Vite creates chokidar with disableGlobbing,
      // and on Windows the resulting ENOENT fallback poisons the glob's parent directory,
      // permanently disabling watching/HMR for that subtree. Source dirs are already
      // covered by Vite's recursive root watch, so only real paths are added here.
      const runtimeDir = path.dirname(basePageClassPath);
      const localPluginDir = path.resolve(projectRootRef.current, "vite-plugins", "vue-pom-generator");
      server.watcher.add([
        ...(fs.existsSync(localPluginDir) ? [localPluginDir] : []),
        basePageClassPath,
        path.resolve(runtimeDir, "pointer.ts"),
        path.resolve(runtimeDir, "callout.ts"),
        path.resolve(runtimeDir, "floating-ui-callout.ts"),
      ]);

      scheduleVueFileRegenLocal = (filePath: string, source: "hmr" | "fs") => {
        // A wrapper contract is derived from the SFC source, so a changed file must not
        // serve a cached contract to the next compilation or generation pass.
        const absolutePath = resolveSourcePath(filePath);
        invalidateWrapperContractForFile(absolutePath);
        if (!includeFile(absolutePath))
          return;
        pendingChangedVueFiles.add(absolutePath);
        logDebug(`queued(${source}): files=${pendingChangedVueFiles.size} deleted=${pendingDeletedComponents.size}`);
        scheduleAggregatedRegen();
      };

      scheduleVueFileRegen = scheduleVueFileRegenLocal;

      function scheduleAggregatedRegen() {
        const wasEmpty = pendingChangedVueFiles.size === 0 && pendingDeletedComponents.size === 0;

        const MAX_WAIT_MS = 750;
        if (!maxWaitTimer) {
          maxWaitTimer = setTimeout(() => {
            if (timer) {
              clearTimeout(timer);
              timer = null;
            }
            maxWaitTimer = null;
            void enqueueRegeneration("max-wait")
              .then((result) => {
                if (!result)
                  return;
                const { files, deletedCount, compileMs, preGenerateMs, generateMs, totalMs } = result;
                logInfo(
                  `max-wait: files=${files.length} deleted=${deletedCount} `
                  + `compile=${formatMs(compileMs)} wall=${formatMs(preGenerateMs)} gen=${formatMs(generateMs)} total=${formatMs(totalMs)}`,
                );
              })
              .catch((error) => {
                logGenerationFailure("max-wait", error instanceof Error ? error : String(error));
              });
          }, MAX_WAIT_MS);
        }

        if (wasEmpty) {
          const queuedFiles = pendingChangedVueFiles.size;
          const queuedDeletes = pendingDeletedComponents.size;
          logDebug(`queued: files=${queuedFiles} deleted=${queuedDeletes}`);
        }

        if (timer)
          clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          if (maxWaitTimer) {
            clearTimeout(maxWaitTimer);
            maxWaitTimer = null;
          }

          const reason = pendingChangedVueFiles.size || pendingDeletedComponents.size ? "batched" : "noop";
          void enqueueRegeneration(reason)
            .then((result) => {
              if (!result)
                return;
              const { files, deletedCount, compileMs, preGenerateMs, generateMs, totalMs } = result;
              if (files.length || deletedCount) {
                logInfo(
                  `batched: files=${files.length} deleted=${deletedCount} `
                  + `compile=${formatMs(compileMs)} wall=${formatMs(preGenerateMs)} gen=${formatMs(generateMs)} total=${formatMs(totalMs)}`,
                );
              }
            })
            .catch((error) => {
              logGenerationFailure(reason, error instanceof Error ? error : String(error));
            });
        }, 75);
      }

      server.watcher.on("change", async (changedPath) => {
        const changedAbsPosix = path.posix.normalize(path.resolve(changedPath));

        // Ignore generated outputs to prevent infinite rebuild loops.
        const outDirAbsPosix = path.posix.normalize(path.resolve(projectRootRef.current, outDir ?? "./pom"));
        if (
          changedAbsPosix.startsWith(`${outDirAbsPosix}/`)
          && (changedAbsPosix.endsWith(".g.ts") || changedAbsPosix.endsWith(".g.ts.map"))
        ) {
          return;
        }

        if (changedAbsPosix.includes("/vite-plugins/vue-pom-generator/")) {
          void server.restart();
        }

        // Route definitions live in modules, not in SFC templates. When one changes,
        // re-introspect once before the next generation instead of on every save.
        const changedExtension = path.extname(changedAbsPosix);
        if (
          !changedAbsPosix.includes("/node_modules/")
          && routeDefinitionExtensions.has(changedExtension)
        ) {
          markRouteMetaStale();
        }
      });

      server.watcher.on("add", (p) => {
        if (typeof p !== "string")
          return;
        if (!p.endsWith(".vue"))
          return;

        if (!isContainedInScanDirs(p))
          return;

        void (async () => {
          await initialBuildSettled;
          // A new file can satisfy a lookup that previously resolved to nothing.
          resetCaches();
          // Nuxt routes are derived from page files, so a new page changes them.
          if (routerType === "nuxt")
            markRouteMetaStale();
          const absolutePath = resolveSourcePath(p);
          if (!includeFile(absolutePath))
            return;
          pendingChangedVueFiles.add(absolutePath);
          scheduleAggregatedRegen();
        })().catch((error) => {
          logGenerationFailure(`watcher add ${p}`, error instanceof Error ? error : String(error));
        });
      });

      server.watcher.on("unlink", (p) => {
        if (typeof p !== "string")
          return;
        if (!p.endsWith(".vue"))
          return;

        if (!isContainedInScanDirs(p))
          return;

        void (async () => {
          await initialBuildSettled;
          resetCaches();
          if (routerType === "nuxt")
            markRouteMetaStale();
          const absolutePath = resolveSourcePath(p);
          if (!filePathToComponentName.has(absolutePath) && !includeFile(absolutePath))
            return;
          const componentName = getComponentNameForFile(absolutePath);
          filePathToComponentName.delete(absolutePath);
          pendingDeletedComponents.add(componentName);
          scheduleAggregatedRegen();
        })().catch((error) => {
          logGenerationFailure(`watcher unlink ${p}`, error instanceof Error ? error : String(error));
        });
      });

      setTimeout(() => {
        // The initial snapshot build/generate is started immediately above.
      }, 250);

      const reportInitialGeneration = () => {
        server.ws.send({
          type: "custom",
          event: VUE_POM_GENERATOR_READY_EVENT,
          data: { components: snapshotHierarchy.size },
        });
      };

      // Startup introspection is awaited before this server starts listening, so route
      // metadata is applied before the app can load. Regenerations after startup call
      // `ensureRouteMeta`, which introspects again only when a router module changed; the
      // internal server it creates is middleware-only with HMR and the WebSocket
      // disabled, so it never opens a port of its own.
      //
      // A failure is reported once by `initialBuildSettled`, which wraps the same
      // introspection and the generation that depends on it. Awaiting the raw promise
      // here would throw out of this hook and stop Vite in both modes; blocking mode
      // already rethrows the same error below, and the default mode logs it and keeps
      // serving.
      await routerInitPromise.catch(() => undefined);

      if (awaitInitialGeneration) {
        const startupFailure = await initialBuildSettled;
        if (startupFailure)
          throw startupFailure;
        reportInitialGeneration();
        return;
      }

      // Default: let Vite finish starting so the app can load while generation runs.
      void initialBuildSettled.then((startupFailure) => {
        if (!startupFailure)
          reportInitialGeneration();
      });
    },
  } satisfies PluginOption;
}
