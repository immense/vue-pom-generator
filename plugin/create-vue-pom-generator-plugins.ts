import { resolveAnnotatorSourceRoot } from "./annotator-source";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import type { PluginOption, ResolvedConfig } from "vite";

import type { VuePomGeneratorLogger, VuePomGeneratorVerbosity } from "./logger";
import { createLogger } from "./logger";
import { loadNuxtProjectDiscovery } from "./nuxt-discovery";
import { resolveGenerationSupportOptions } from "./resolved-generation-options";
import { applyNuxtDiscoveryToInjectionOptions, resolveInjectionSupportOptions } from "./resolved-injection-options";
import { createInternalPlugins } from "./internal-plugins";
import type { PomGeneratorPluginOptions, RouterModuleShimDefinition, VuePluginOwnership, VuePomGeneratorPluginOptions } from "./types";
import { createVuePluginWithTestIds } from "./vue-plugin";

import type { ElementMetadata } from "../metadata-collector";
import type { IComponentDependencies } from "../utils";
import { resetWrapperContractCaches } from "../wrapper-contract";

const nuxtConfigMarker = Symbol.for("@immense/vue-pom-generator.nuxt");
const nuxtConfigFileNames = [
  "nuxt.config.ts",
  "nuxt.config.js",
  "nuxt.config.mjs",
  "nuxt.config.cjs",
  "nuxt.config.mts",
  "nuxt.config.cts",
  ".nuxtrc",
] as const;
const nuxtSourceMarkers = [
  "app.vue",
  "app",
  "pages",
  "layouts",
  "components",
  "layers",
  ".nuxt",
] as const;

interface NuxtMarkedOptions {
  [nuxtConfigMarker]?: true;
}

function assertNonEmptyString(value: string | undefined | null, name: string): asserts value is string {
  if (!value || !value.trim()) {
    throw new Error(`${name} must be a non-empty string.`);
  }
}

function assertNonEmptyStringArray(value: string[] | undefined, name: string): asserts value is string[] {
  if (!value)
    return;

  for (const [index, entry] of value.entries()) {
    assertNonEmptyString(entry, `${name}[${index}]`);
  }
}

function assertOneOf<T extends string>(value: T | undefined, allowed: readonly T[], name: string): asserts value is T {
  if (!value)
    return;
  if (allowed.includes(value)) {
    return;
  }
  throw new TypeError(`${name} must be one of: ${allowed.join(", ")}.`);
}

function assertDataAttributeName(value: string | undefined, name: string): asserts value is string {
  assertNonEmptyString(value, name);
  if (!value.startsWith("data-")) {
    throw new TypeError(`${name} must start with \"data-\".`);
  }
}

function readPackageJson(projectRoot: string): Record<string, unknown> | null {
  const packageJsonPath = path.join(projectRoot, "package.json");
  if (!fs.existsSync(packageJsonPath)) {
    return null;
  }

  try {
    return JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as Record<string, unknown>;
  }
  catch {
    return null;
  }
}

function recordHasOwnStringKey(value: object | null | undefined, key: string): boolean {
  return value !== null
    && value !== undefined
    && !Array.isArray(value)
    && Object.prototype.hasOwnProperty.call(value, key)
    && typeof (value as Record<string, string | undefined>)[key] === "string";
}

function projectPackageLooksNuxt(projectRoot: string): boolean {
  const packageJson = readPackageJson(projectRoot);
  if (!packageJson) {
    return false;
  }

  const dependencyGroups = [
    packageJson.dependencies,
    packageJson.devDependencies,
    packageJson.peerDependencies,
    packageJson.optionalDependencies,
  ];
  if (dependencyGroups.some((group) => {
    const dependencyGroup = typeof group === "object" && group !== null ? group : undefined;
    return recordHasOwnStringKey(dependencyGroup, "nuxt") || recordHasOwnStringKey(dependencyGroup, "nuxt-nightly");
  })) {
    return true;
  }

  if (typeof packageJson.scripts !== "object" || packageJson.scripts === null || Array.isArray(packageJson.scripts)) {
    return false;
  }

  return Object.values(packageJson.scripts).some((script) => {
    if (typeof script !== "string") {
      return false;
    }
    const normalizedScript = script.trim();
    return normalizedScript === "nuxt"
      || normalizedScript.startsWith("nuxt ")
      || normalizedScript === "nuxi"
      || normalizedScript.startsWith("nuxi ");
  });
}

function detectNuxtProject(options: PomGeneratorPluginOptions, projectRoot: string): boolean {
  if ((options as NuxtMarkedOptions)[nuxtConfigMarker] === true) {
    return true;
  }

  if (nuxtConfigFileNames.some(fileName => fs.existsSync(path.join(projectRoot, fileName)))) {
    return true;
  }

  return projectPackageLooksNuxt(projectRoot)
    && nuxtSourceMarkers.some(entry => fs.existsSync(path.join(projectRoot, entry)));
}

function assertRouterModuleShims(
  value: Record<string, RouterModuleShimDefinition> | undefined,
  name: string,
): asserts value is Record<string, RouterModuleShimDefinition> {
  if (!value)
    return;

  for (const [moduleSource, shimDefinition] of Object.entries(value)) {
    assertNonEmptyString(moduleSource, `${name} key`);

    if (Array.isArray(shimDefinition)) {
      if (!shimDefinition.length)
        throw new TypeError(`${name}[${JSON.stringify(moduleSource)}] must contain at least one export name.`);
      for (const exportName of shimDefinition) {
        assertNonEmptyString(exportName, `${name}[${JSON.stringify(moduleSource)}] export`);
        if (exportName === "*")
          throw new TypeError(`${name}[${JSON.stringify(moduleSource)}] does not support '*' export wildcard.`);
      }
      continue;
    }

    const entries = Object.entries(shimDefinition);
    if (!entries.length)
      throw new TypeError(`${name}[${JSON.stringify(moduleSource)}] must contain at least one export.`);
    for (const [exportName, shimValue] of entries) {
      assertNonEmptyString(exportName, `${name}[${JSON.stringify(moduleSource)}] export`);
      if (exportName === "*")
        throw new TypeError(`${name}[${JSON.stringify(moduleSource)}] does not support '*' export wildcard.`);
      if (typeof shimValue !== "function") {
        throw new TypeError(`${name}[${JSON.stringify(moduleSource)}][${JSON.stringify(exportName)}] must be a function.`);
      }
    }
  }
}

function resolveFromProjectRoot(projectRoot: string, maybePath: string): string {
  return path.isAbsolute(maybePath) ? maybePath : path.resolve(projectRoot, maybePath);
}

interface ViteVueCompilerOptions extends Record<string, unknown> {
  nodeTransforms?: unknown[];
  expressionPlugins?: string[];
}

interface ViteVuePluginApi {
  options?: {
    template?: {
      compilerOptions?: ViteVueCompilerOptions;
    };
  } & Record<string, unknown>;
}

interface ViteVuePluginLike {
  name: string;
  api?: ViteVuePluginApi;
}

interface ResolvedAnnotatorUiRuntimeOptions {
  enabled: boolean;
  outputDetail: "standard" | "forensic";
  copyToClipboard: boolean;
  showComponentTree: boolean;
}

interface ResolvedAnnotatorRuntimeOptions {
  enabled: boolean;
  sourceAttribute: string;
  getSourceRoot: () => string;
  metadataAttributePrefix: string;
  ui: ResolvedAnnotatorUiRuntimeOptions;
}

interface SharedGeneratorState {
  elementMetadata: Map<string, Map<string, ElementMetadata>>;
  semanticNameMap: Map<string, string>;
  componentHierarchyMap: Map<string, IComponentDependencies>;
  crossFileKeyRegistry: Map<string, string>;
  vueFilesPathMap: Map<string, string>;
}

const sharedGeneratorStateRegistry = new Map<string, SharedGeneratorState>();

function toArray<T>(value: T[] | undefined): T[] {
  return Array.isArray(value) ? value : [];
}

function createGeneratorState(): SharedGeneratorState {
  return {
    elementMetadata: new Map<string, Map<string, ElementMetadata>>(),
    semanticNameMap: new Map<string, string>(),
    componentHierarchyMap: new Map<string, IComponentDependencies>(),
    crossFileKeyRegistry: new Map<string, string>(),
    vueFilesPathMap: new Map<string, string>(),
  };
}

function getSharedGeneratorState(key: string): SharedGeneratorState {
  let state = sharedGeneratorStateRegistry.get(key);
  if (!state) {
    state = createGeneratorState();
    sharedGeneratorStateRegistry.set(key, state);
  }
  return state;
}

function applyTemplateCompilerOptionsToResolvedVuePlugin(
  config: ResolvedConfig,
  templateCompilerOptions: Record<string, unknown>,
  mode: "nuxt" | VuePluginOwnership,
): void {
  const viteVuePlugin = (config.plugins ?? []).find((plugin): plugin is ViteVuePluginLike => plugin.name === "vite:vue");
  if (!viteVuePlugin?.api) {
    if (mode === "external") {
      throw new Error(
        "[vue-pom-generator] vuePluginOwnership=\"external\" requires the resolved Vite Vue plugin, but none was found. "
        + "Add vue() to your Vite plugins before spreading createVuePomGeneratorPlugins(...)."
      );
    }

    throw new Error("[vue-pom-generator] Nuxt bridge could not find vite:vue plugin to patch.");
  }

  const currentOptions = viteVuePlugin.api.options ?? {};
  const currentTemplate = currentOptions.template ?? {};
  const currentCompilerOptions = currentTemplate.compilerOptions ?? {};

  const mergedNodeTransforms = [
    ...toArray(currentCompilerOptions.nodeTransforms),
    ...toArray(templateCompilerOptions.nodeTransforms as unknown[] | undefined),
  ];

  const mergedExpressionPlugins = Array.from(new Set([
    ...toArray(currentCompilerOptions.expressionPlugins),
    ...toArray(templateCompilerOptions.expressionPlugins as string[] | undefined),
  ]));

  viteVuePlugin.api.options = {
    ...currentOptions,
    template: {
      ...currentTemplate,
      compilerOptions: {
        ...currentCompilerOptions,
        ...templateCompilerOptions,
        ...(mergedExpressionPlugins.length > 0 ? { expressionPlugins: mergedExpressionPlugins } : {}),
        nodeTransforms: mergedNodeTransforms,
      },
    },
  };
}

function assertNotVitePluginInstance(options: PomGeneratorPluginOptions): void {
  const candidate = options as Record<string, unknown>;
  const pluginLikeKeys = [
    "name",
    "enforce",
    "apply",
    "transform",
    "resolveId",
    "load",
    "config",
    "configResolved",
    "handleHotUpdate",
  ];

  const pluginLikeKey = pluginLikeKeys.find(key => key in candidate);
  if (!pluginLikeKey) {
    return;
  }

  throw new TypeError(
    `[vue-pom-generator] Invalid options: received an object that looks like a Vite plugin (found key: "${pluginLikeKey}"). `
    + `Do not pass vue() into createVuePomGeneratorPlugins(...). `
    + `Pass Vue plugin options via { vueOptions: { ... } } instead, or add vue() separately in Vite and use { vuePluginOwnership: "external" }.`
  );
}

export function createVuePomGeneratorPlugins(options: PomGeneratorPluginOptions = {}): PluginOption[] {
  return createGeneratorPlugins(options, false);
}

/** Internal factory shared by the app plugin and the one-shot generation API. */
export function createGeneratorPlugins(options: PomGeneratorPluginOptions, generationOnly: boolean, projectRoot = process.cwd()): PluginOption[] {
  assertNotVitePluginInstance(options);

  const injection = options.injection ?? {};
  const { includeFile } = injection;
  if (includeFile !== undefined && typeof includeFile !== "function") {
    throw new TypeError("[vue-pom-generator] injection.includeFile must be a function.");
  }
  type GenerationConfig = NonNullable<Exclude<PomGeneratorPluginOptions["generation"], false>>;
  const isNuxt = detectNuxtProject(options, projectRoot);
  if (generationOnly && isNuxt) {
    throw new Error("[vue-pom-generator] generateVuePoms does not run Nuxt project preparation. Use the Nuxt Vite integration.");
  }

  const generationSetting = options.generation;
  const generationOptions: GenerationConfig | null = generationSetting === false ? null : (generationSetting ?? {});
  const generationEnabled = generationOptions !== null;
  const vueGenerationOptions = generationOptions as NonNullable<Exclude<VuePomGeneratorPluginOptions["generation"], false>> | null;

  const verbosity: VuePomGeneratorVerbosity = options.logging?.verbosity ?? "warn";

  let annotatorSourceRoot: string;
  const annotatorRuntimeOptions = options.runtime?.annotator;
  const annotatorUiRuntimeOptions = annotatorRuntimeOptions?.ui;
  const resolvedAnnotatorRuntimeOptions: ResolvedAnnotatorRuntimeOptions = {
    enabled: annotatorRuntimeOptions?.enabled === true,
    sourceAttribute: annotatorRuntimeOptions?.sourceAttribute ?? "data-v-inspector",
    getSourceRoot: () => annotatorSourceRoot,
    metadataAttributePrefix: annotatorRuntimeOptions?.metadataAttributePrefix ?? "data-v-pom",
    ui: {
      enabled: annotatorUiRuntimeOptions?.enabled === true,
      outputDetail: annotatorUiRuntimeOptions?.outputDetail ?? "forensic",
      copyToClipboard: annotatorUiRuntimeOptions?.copyToClipboard ?? false,
      showComponentTree: annotatorUiRuntimeOptions?.showComponentTree ?? true,
    },
  };

  const vueOptions = options.vueOptions;
  const resolvedInjectionOptionsRef = {
    current: resolveInjectionSupportOptions({
      isNuxt,
      viewsDir: injection.viewsDir,
      componentDirs: injection.componentDirs,
      layoutDirs: injection.layoutDirs,
      wrapperSearchRoots: injection.wrapperSearchRoots,
      nativeWrappers: injection.nativeWrappers,
      optionKeyAttribute: injection.optionKeyAttribute,
      skipTestIdGenerationInsideComponents: injection.skipTestIdGenerationInsideComponents,
      existingIdBehavior: injection.existingIdBehavior,
      testIdAttribute: injection.attribute,
    }),
  };
  const resolvedInjectionOptions = resolvedInjectionOptionsRef.current;
  const nativeWrappers = resolvedInjectionOptions.nativeWrappers;
  const optionKeyAttribute = resolvedInjectionOptions.optionKeyAttribute;
  const skipTestIdGenerationInsideComponents = resolvedInjectionOptions.skipTestIdGenerationInsideComponents;
  const testIdAttribute = resolvedInjectionOptions.testIdAttribute;
  const routerEntry = !isNuxt ? vueGenerationOptions?.router?.entry : undefined;
  const routerType = isNuxt ? "nuxt" : (vueGenerationOptions?.router?.type ?? "vue-router");
  const routerModuleShims = !isNuxt ? vueGenerationOptions?.router?.moduleShims : undefined;
  if (isNuxt && options.vuePluginOwnership === "internal") {
    throw new Error("[vue-pom-generator] Nuxt projects must use the resolved app-owned vite:vue plugin. Omit vuePluginOwnership or set it to \"external\".");
  }
  const vuePluginOwnership: VuePluginOwnership = isNuxt ? "external" : (options.vuePluginOwnership ?? "internal");
  const usesExternalVuePlugin = vuePluginOwnership === "external";
  const generateFixtures = generationOptions?.playwright?.fixtures;
  const customPoms = generationOptions?.playwright?.customPoms;

  const resolvedCustomPomAttachments = customPoms?.attachments ?? [];
  const resolvedCustomPomImportAliases = customPoms?.importAliases;
  const resolvedCustomPomFixtures = customPoms?.fixtures ?? [];
  const requireCustomPomDir = customPoms?.dir !== undefined
    || resolvedCustomPomAttachments.length > 0
    || resolvedCustomPomFixtures.length > 0
    || Object.keys(resolvedCustomPomImportAliases ?? {}).length > 0;
  const resolvedGenerationOptions = resolveGenerationSupportOptions({
    outDir: generationOptions?.outDir,
    emitLanguages: generationOptions?.emit,
    typescriptOutputStructure: generationOptions?.playwright?.outputStructure,
    csharp: generationOptions?.csharp,
    generateFixtures,
    vueTestUtilsOutDir: generationOptions?.vueTestUtils
      ? (generationOptions.vueTestUtils.outDir ?? "tests/unit/__generated__")
      : undefined,
    customPomAttachments: resolvedCustomPomAttachments,
    customPomDir: customPoms?.dir,
    requireCustomPomDir,
    customPomImportAliases: resolvedCustomPomImportAliases,
    customPomImportNameCollisionBehavior: customPoms?.importNameCollisionBehavior,
    customPomFixtures: resolvedCustomPomFixtures,
    componentGraph: generationOptions?.playwright?.componentGraph,
    nameCollisionBehavior: generationOptions?.nameCollisionBehavior,
    missingSemanticNameBehavior: generationOptions?.missingSemanticNameBehavior,
    existingIdBehavior: resolvedInjectionOptions.existingIdBehavior,
    testIdAttribute,
    accessibilityAudit: generationOptions?.accessibilityAudit,
    routerAwarePoms: (typeof routerEntry === "string" && routerEntry.trim().length > 0) || routerType === "nuxt",
    routerEntry,
    routerType,
    routerModuleShims,
  });

  const basePageClassPathOverride = generationOptions?.basePageClassPath;
  const getPageDirs = () => resolvedInjectionOptionsRef.current.pageDirs;
  const getViewsDir = () => getPageDirs()[0] ?? "src/views";
  const getComponentDirs = () => resolvedInjectionOptionsRef.current.componentDirs;
  const getLayoutDirs = () => resolvedInjectionOptionsRef.current.layoutDirs;
  const getSourceDirs = () => Array.from(new Set([
    ...getPageDirs(),
    ...getComponentDirs(),
    ...getLayoutDirs(),
  ]));
  const getWrapperSearchRoots = () => resolvedInjectionOptionsRef.current.wrapperSearchRoots;
  const sharedStateKey = JSON.stringify({
    cwd: projectRoot,
    mode: isNuxt ? "nuxt" : "vue",
    pageDirs: isNuxt ? null : getPageDirs(),
    componentDirs: isNuxt ? null : getComponentDirs(),
    layoutDirs: isNuxt ? null : getLayoutDirs(),
    wrapperSearchRoots: isNuxt ? null : getWrapperSearchRoots(),
    outDir: resolvedGenerationOptions.outDir,
    vueTestUtilsOutDir: resolvedGenerationOptions.vueTestUtilsOutDir,
    testIdAttribute,
    routerType: resolvedGenerationOptions.routerType,
    vuePluginOwnership,
  });
  // A predicate may close over project-specific data that cannot be part of the registry key.
  const sharedState = generationOnly || includeFile !== undefined
    ? createGeneratorState()
    : getSharedGeneratorState(sharedStateKey);
  let templateCompilerOptionsForResolvedPlugin: ReturnType<typeof createVuePluginWithTestIds>["templateCompilerOptions"];

  // The application plugin resolves its root in configResolved; one-shot calls
  // provide it up front so project detection and source analysis agree.
  const projectRootRef = { current: projectRoot };
  const commandRef = { current: "serve" as ResolvedConfig["command"] };
  const loggerRef: { current: VuePomGeneratorLogger } = {
    current: createLogger({ verbosity }),
  };

  const buildCacheResets: Array<() => void> = [resetWrapperContractCaches];

  const configPlugin: PluginOption = {
    name: "vue-pom-generator-config",
    enforce: "pre",
    buildStart() {
      // Watch rebuilds reuse the same resolved config/process, so reset per build
      // instead of relying only on the one-time configResolved reset.
      if (commandRef.current === "build") {
        for (const reset of buildCacheResets)
          reset();
      }
    },
    async configResolved(config: ResolvedConfig) {
      projectRootRef.current = config.root;
      commandRef.current = config.command;
      // A build is a point-in-time snapshot: drop caches so edits since any prior
      // process-wide resolution are re-read, then trust contracts without per-use stats.
      if (config.command === "build") {
        for (const reset of buildCacheResets)
          reset();
      }
      loggerRef.current = createLogger({ verbosity, viteLogger: config.logger });

      if ((vueGenerationOptions?.router?.type as string | undefined) === "nuxt") {
        throw new Error("[vue-pom-generator] Remove generation.router.type=\"nuxt\". Nuxt projects are auto-detected.");
      }

      if (isNuxt) {
        const nuxtDiscovery = await loadNuxtProjectDiscovery(process.cwd());
        projectRootRef.current = nuxtDiscovery.rootDir;
        resolvedInjectionOptionsRef.current = applyNuxtDiscoveryToInjectionOptions(
          resolvedInjectionOptionsRef.current,
          nuxtDiscovery,
        );
      }

      // Fail-fast validation.
      assertNonEmptyString(testIdAttribute, "[vue-pom-generator] injection.attribute");
      assertNonEmptyString(getViewsDir(), "[vue-pom-generator] injection.viewsDir");
      assertNonEmptyStringArray(getComponentDirs(), "[vue-pom-generator] injection.componentDirs");
      assertNonEmptyStringArray(getLayoutDirs(), "[vue-pom-generator] injection.layoutDirs");
      assertNonEmptyStringArray(getWrapperSearchRoots(), "[vue-pom-generator] injection.wrapperSearchRoots");
      if (resolvedAnnotatorRuntimeOptions.enabled) {
        assertDataAttributeName(resolvedAnnotatorRuntimeOptions.sourceAttribute, "[vue-pom-generator] runtime.annotator.sourceAttribute");
        assertDataAttributeName(resolvedAnnotatorRuntimeOptions.metadataAttributePrefix, "[vue-pom-generator] runtime.annotator.metadataAttributePrefix");
        if (resolvedAnnotatorRuntimeOptions.sourceAttribute === `${resolvedAnnotatorRuntimeOptions.metadataAttributePrefix}-usage`) {
          throw new Error("[vue-pom-generator] runtime.annotator.sourceAttribute must differ from the usage attribute.");
        }
        annotatorSourceRoot = resolveAnnotatorSourceRoot(config.root, annotatorRuntimeOptions?.sourceRoot);
      }
      if (generationEnabled) {
        assertNonEmptyString(resolvedGenerationOptions.outDir, "[vue-pom-generator] generation.outDir");
        if (generationOptions?.vueTestUtils) {
          assertNonEmptyString(resolvedGenerationOptions.vueTestUtilsOutDir, "[vue-pom-generator] generation.vueTestUtils.outDir");
          if (path.resolve(projectRootRef.current, resolvedGenerationOptions.vueTestUtilsOutDir)
            === path.resolve(projectRootRef.current, resolvedGenerationOptions.outDir)) {
            throw new Error("[vue-pom-generator] generation.vueTestUtils.outDir must differ from generation.outDir.");
          }
        }
        assertOneOf(resolvedGenerationOptions.typescriptOutputStructure, ["aggregated", "split"], "[vue-pom-generator] generation.playwright.outputStructure");
        assertRouterModuleShims(resolvedGenerationOptions.routerModuleShims, "[vue-pom-generator] generation.router.moduleShims");

        if (!isNuxt && vueGenerationOptions?.router && resolvedGenerationOptions.routerType === "vue-router") {
          assertNonEmptyString(resolvedGenerationOptions.routerEntry, "[vue-pom-generator] generation.router.entry");
        }
      }

      if (usesExternalVuePlugin) {
        applyTemplateCompilerOptionsToResolvedVuePlugin(
          config,
          templateCompilerOptionsForResolvedPlugin,
          isNuxt ? "nuxt" : vuePluginOwnership,
        );
      }

      // Small but helpful diagnostics.
      loggerRef.current.info(`projectRoot=${projectRootRef.current}`);
      loggerRef.current.info(`viewsDir=${getViewsDir()}`);
      loggerRef.current.info(`componentDirs=${getComponentDirs().join(", ")}`);
      loggerRef.current.info(`layoutDirs=${getLayoutDirs().join(", ")}`);
      loggerRef.current.info(`Active plugins: ${(config.plugins ?? []).map(p => p.name).filter(n => n.includes("vue-pom")).join(", ")}`);
    },
  };

  const getViewsDirAbs = () => resolveFromProjectRoot(projectRootRef.current, getViewsDir());
  const getWrapperSearchRootsAbs = () => Array.from(new Set([
    ...getSourceDirs(),
    ...getWrapperSearchRoots(),
  ].map(root => resolveFromProjectRoot(projectRootRef.current, root))));

  const { elementMetadata, semanticNameMap, componentHierarchyMap, crossFileKeyRegistry, vueFilesPathMap } = sharedState;

  const { isFileInScope, internalVuePlugin, templateCompilerOptions, collectSource, resetCaches: resetVuePluginCaches } = createVuePluginWithTestIds({
    includeFile,
    // The build plugin resets wrapper contracts at buildStart, so build transforms can
    // reuse them without stat-ing every wrapper file for every compiled component.
    shouldValidateWrapperContractStat: () => commandRef.current !== "build",
    vueOptions,
    existingIdBehavior: resolvedGenerationOptions.existingIdBehavior,
    nameCollisionBehavior: resolvedGenerationOptions.nameCollisionBehavior,
    missingSemanticNameBehavior: resolvedGenerationOptions.missingSemanticNameBehavior,
    nativeWrappers,
    optionKeyAttribute,
    elementMetadata,
    semanticNameMap,
    componentHierarchyMap,
    crossFileKeyRegistry,
    vueFilesPathMap,
    skipTestIdGenerationInsideComponents,
    getViewsDirAbs,
    testIdAttribute,
    accessibilityAudit: resolvedGenerationOptions.accessibilityAudit,
    loggerRef,
    getSourceDirs,
    getWrapperSearchRoots: getWrapperSearchRootsAbs,
    getProjectRoot: () => projectRootRef.current,
    annotatorMetadata: resolvedAnnotatorRuntimeOptions.enabled ? {
      sourceAttribute: resolvedAnnotatorRuntimeOptions.sourceAttribute,
      getSourceRoot: resolvedAnnotatorRuntimeOptions.getSourceRoot,
      metadataAttributePrefix: resolvedAnnotatorRuntimeOptions.metadataAttributePrefix,
    } : null,
  });
  buildCacheResets.push(resetVuePluginCaches);
  templateCompilerOptionsForResolvedPlugin = templateCompilerOptions;

  const internalPlugins = createInternalPlugins({
    includeFile,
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
    getWrapperSearchRoots: getWrapperSearchRootsAbs,
    generation: resolvedGenerationOptions,
    collectSource,
    isFileInScope,
    generationOnly,
    projectRootRef,
    basePageClassPath: basePageClassPathOverride,
    loggerRef,
    annotatorRuntime: resolvedAnnotatorRuntimeOptions,
    awaitInitialGeneration: options.dev?.awaitInitialGeneration ?? false,
    resetVuePluginCaches,
  });

  if (isNuxt) {
    loggerRef.current.info("Nuxt environment detected. Skipping internal @vitejs/plugin-vue to avoid conflicts.");
  }
  else if (usesExternalVuePlugin) {
    loggerRef.current.info("vuePluginOwnership=\"external\" enabled. Patching the resolved vite:vue plugin instead of creating an internal one.");
  }

  const resultPlugins = [
    configPlugin,
    ...(usesExternalVuePlugin ? [] : [internalVuePlugin]),
    ...(generationEnabled ? internalPlugins.generationPlugins : []),
    ...internalPlugins.runtimePlugins,
  ];

  return resultPlugins;
}

export default createVuePomGeneratorPlugins;
