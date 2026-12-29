import { parse } from "@babel/parser";
import type { ClassMethod } from "@babel/types";
import type { ElementNode, ForNode, IfBranchNode, IfNode, RootNode, TemplateChildNode } from "@vue/compiler-core";
import { ElementTypes } from "@vue/compiler-core";
import { NodeTypes, parse as parseTemplate } from "@vue/compiler-dom";
import { parse as parseSfc } from "@vue/compiler-sfc";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { generateViewObjectModelMembers, generateViewObjectModelMethodContent } from "../method-generation";
import { generateComponentGraphJson, generatePomManifestModule, normalizeTrackedComponentRef, resolveTrackedComponentRef } from "../manifest-generator";
import type { ElementMetadata } from "../metadata-collector";
import { writeGeneratedOutputs, type GeneratedFileOutput } from "../plugin/generated-outputs";
import {
  createPomMethodSignature,
  createPomParameterSpec,
  getPomParameterArgumentNames,
  normalizePomParameters,
  toTypeScriptPomParameterStructures,
  type PomMethodSignature,
  type PomParameterSpec,
} from "../pom-params";
import {
  bindCSharpPomPattern,
  bindTypeScriptPomPattern,
  isParameterizedPomPattern,
  orderPomPatternParameters,
  toCSharpPomPatternExpression,
  toTypeScriptPomPatternExpression,
  uniquePomStringPatterns,
  type PomStringPattern,
} from "../pom-patterns";
import { buildPomLocatorDescription, stripPomActionPrefix } from "../pom-discoverability";
import type { RouterIntrospectionResult } from "../router-introspection";
import { introspectNuxtPages, parseRouterFileFromCwd } from "../router-introspection";
import {
  addNamedImport,
  buildCommentBlock,
  buildFilePrefix,
  createClassConstructor,
  createClassGetter,
  createClassMethod,
  createClassProperty,
  createClassDeclaration,
  renderSourceFile,
  renderStructuredSourceFile,
  StructureKind,
  VariableDeclarationKind,
  type TypeScriptClassMember,
  type TypeScriptWriter,
  type TypeScriptRenderCache,
} from "../typescript-codegen";
import {
  IComponentDependencies,
  IDataTestId,
  PomComponentInstanceSpec,
  PomExtraClickMethodSpec,
  PomPrimarySpec,
  PomSelectorSpec,
  buildPomGeneratedActionName,
  toPascalCase,
  upperFirst,
} from "../utils";

// Intentionally imported so tooling understands this exported helper is part of the
// generated POM public surface (it is consumed by generated Playwright fixtures).
import { setPlaywrightAnimationOptions } from "./pointer";
import {
  createRouterNavigationWriter,
  createUrlNavigationWriter,
} from "../route-navigation-codegen";

void setPlaywrightAnimationOptions;

interface ResolvedComponentInstance extends PomComponentInstanceSpec {
  componentRef: string;
  className: string;
}

interface ResolvedProjectedComponentInstance {
  owner: ResolvedComponentInstance;
  target: ResolvedComponentInstance;
  contents: ResolvedComponentInstance[];
}

export { generateViewObjectModelMethodContent };

const GENERATED_GITATTRIBUTES_BLOCK_START = "# BEGIN vue-pom-generator generated files";
const GENERATED_GITATTRIBUTES_BLOCK_END = "# END vue-pom-generator generated files";
const VUE_POM_GENERATOR_ERROR_PREFIX = "[vue-pom-generator]" as const;

class VuePomGeneratorError extends Error {
  public constructor(message: string) {
    const normalized = message.startsWith(VUE_POM_GENERATOR_ERROR_PREFIX)
      ? message
      : `${VUE_POM_GENERATOR_ERROR_PREFIX} ${message}`;
    super(normalized);
    this.name = "VuePomGeneratorError";
  }
}

function toPosixRelativePath(fromDir: string, toFile: string): string {
  let rel = path.relative(fromDir, toFile).replace(/\\/g, "/");
  if (!rel.startsWith(".")) {
    rel = `./${rel}`;
  }
  return rel;
}

function stripExtension(filePath: string): string {
  // IMPORTANT:
  // This helper is used for generating *import specifiers*.
  // On Windows, `path.parse/path.format` can re-introduce backslashes even when
  // the input contains `/` separators, producing invalid TS string escapes like `"..\\pom\\custom\\nGrid"`.
  // Keep these paths POSIX-normalized.
  const posix = (filePath ?? "").replace(/\\/g, "/");
  const parsed = path.posix.parse(posix);
  return path.posix.format({ ...parsed, base: parsed.name, ext: "" });
}

function resolveRouterEntry(projectRoot?: string, routerEntry?: string) {
  if (!routerEntry) {
    throw new Error("[vue-pom-generator] Router entry path is required when routerAwarePoms is enabled.");
  }
  const root = projectRoot ?? process.cwd();
  return path.isAbsolute(routerEntry) ? routerEntry : path.resolve(root, routerEntry);
}

interface RouteParamMeta {
  name: string;
  optional: boolean;
}

interface RouteEntry {
  /** Vue Router route `name`, when declared. Enables runtime `router.push({ name, params })`. */
  name: string | null;
  template: string;
  params: RouteParamMeta[];
  query: string[];
}

export interface RouteMeta {
  /** Shortest route template — used for the static `route` property. */
  template: string;
  /** Every route that renders this component (name + template + declared params). */
  routes: RouteEntry[];
}

type CustomPomMethodSignatureMap = Map<string, PomMethodSignature>;

interface CustomPomAttachment {
  className: string;
  propertyName: string;
  attachWhenUsesComponents: string[];
  attachTo?: "views" | "components" | "both" | "pagesAndComponents";
  flatten?: boolean;
}

interface ResolvedCustomPomAttachment {
  className: string;
  propertyName: string;
  flatten: boolean;
  methodSignatures: CustomPomMethodSignatureMap;
}

export type TypeScriptOutputStructure = "aggregated" | "split";

interface ResolvedCustomPomImportSpecifier {
  exportName: string;
  localIdentifier: string;
  absolutePath: string;
}

interface CustomPomImportResolution {
  classIdentifierMap: Record<string, string>;
  methodSignaturesByClass: Map<string, CustomPomMethodSignatureMap>;
  availableClassIdentifiers: Set<string>;
  importSpecifiersByClass: Record<string, ResolvedCustomPomImportSpecifier>;
}

function createMissingCustomPomDirectoryError(configuredDir: string, resolvedDir: string): VuePomGeneratorError {
  return new VuePomGeneratorError(
    `Custom POM directory "${configuredDir}" does not exist.\n`
    + `Resolved path: ${resolvedDir}\n`
    + "Create the directory, point generation.playwright.customPoms.dir at the correct location, "
    + "or remove the customPoms configuration.",
  );
}

function createMissingCustomPomAttachmentClassError(
  missingClassNames: string[],
  configuredDir: string,
): VuePomGeneratorError {
  const renderedClassNames = missingClassNames.map(name => `"${name}"`).join(", ");
  return new VuePomGeneratorError(
    `Custom POM attachments reference missing helper classes: ${renderedClassNames}.\n`
    + `Expected matching helper files/exports under "${configuredDir}".\n`
    + "Add the missing helper classes or remove the corresponding generation.playwright.customPoms.attachments entries.",
  );
}

function createCustomPomImportCollisionError(exportName: string, requested: string): VuePomGeneratorError {
  return new VuePomGeneratorError(
    `Custom POM import name collision detected for "${exportName}".\n`
    + `The identifier "${requested}" conflicts with a generated POM class.\n`
    + `Fix by setting generation.playwright.customPoms.importAliases["${exportName}"] to a unique name, `
    + `or set generation.playwright.customPoms.importNameCollisionBehavior = "alias" to auto-alias collisions.`,
  );
}

function normalizeComponentTagToClassName(tag: string): string | undefined {
  // Vue templates may reference the same component as <MyWidget /> or <my-widget />.
  const className = toPascalCase(tag);
  return className || undefined;
}

function collectReferencedComponentClassNames(nodes: readonly TemplateChildNode[], names: Set<string>): void {
  for (const node of nodes) {
    switch (node.type) {
      case NodeTypes.ELEMENT: {
        const element = node as ElementNode;
        if (element.tagType === ElementTypes.COMPONENT) {
          const className = normalizeComponentTagToClassName(element.tag);
          if (className) {
            names.add(className);
          }
        }
        collectReferencedComponentClassNames(element.children, names);
        break;
      }
      case NodeTypes.IF: {
        const ifNode = node as IfNode;
        for (const branch of ifNode.branches) {
          collectReferencedComponentClassNames((branch as IfBranchNode).children, names);
        }
        break;
      }
      case NodeTypes.FOR: {
        const forNode = node as ForNode;
        collectReferencedComponentClassNames(forNode.children, names);
        break;
      }
      default:
        break;
    }
  }
}

function getComponentClassNamesFromVueSource(source: string): string[] {
  try {
    const { descriptor } = parseSfc(source);
    const template = descriptor.template?.content?.trim();
    if (!template) {
      return [];
    }

    const root = parseTemplate(template) as RootNode;
    const names = new Set<string>();
    collectReferencedComponentClassNames(root.children, names);
    return [...names];
  }
  catch {
    return [];
  }
}

function resolveVueSourcePath(
  targetClassName: string,
  vueFilesPathMap: Map<string, string>,
  projectRoot: string,
): string | undefined {
  const mapped = vueFilesPathMap.get(targetClassName);
  const candidates = [
    mapped,
    path.join(projectRoot, "src", "views", `${targetClassName}.vue`),
    path.join(projectRoot, "src", "components", `${targetClassName}.vue`),
  ].filter((candidate): candidate is string => typeof candidate === "string" && candidate.length > 0);

  return candidates.find(candidate => fs.existsSync(candidate));
}

async function introspectRouteMetaEntries(
  projectRoot?: string,
  routerEntry?: string,
  routerType?: "vue-router" | "nuxt",
  options: {
    pageDirs?: string[];
    componentDirs?: string[];
    layoutDirs?: string[];
    collectComponentFiles?: boolean;
  } = {},
): Promise<RouterIntrospectionResult["routeMetaEntries"]> {
  const root = projectRoot ?? process.cwd();
  const pageDirs = options.pageDirs?.length ? options.pageDirs : ["src/views"];
  const pageDirsAbs = pageDirs.map(dir => path.isAbsolute(dir) ? dir : path.resolve(root, dir));
  const primaryPageDirAbs = pageDirsAbs[0] ?? path.resolve(root, "src/views");
  const sourceDirs = [
    ...pageDirs,
    ...(options.componentDirs?.length ? options.componentDirs : ["src/components"]),
    ...(options.layoutDirs?.length ? options.layoutDirs : ["src/layouts"]),
  ];
  const extraRoots = process.cwd() !== root ? [process.cwd()] : [];

  const { routeMetaEntries } = routerType === "nuxt"
    ? await introspectNuxtPages(root, { pageDirs: pageDirsAbs, collectComponentFiles: options.collectComponentFiles })
    : await parseRouterFileFromCwd(resolveRouterEntry(root, routerEntry), {
      componentNaming: {
        projectRoot: root,
        viewsDirAbs: primaryPageDirAbs,
        sourceDirs,
        extraRoots,
      },
      collectComponentFiles: options.collectComponentFiles,
    });
  return routeMetaEntries;
}

export function buildRouteMetaByComponent(routeMetaEntries: RouterIntrospectionResult["routeMetaEntries"]): Record<string, RouteMeta> {
  const map = new Map<string, RouteEntry[]>();
  for (const entry of routeMetaEntries) {
    const list = map.get(entry.componentName) ?? [];
    list.push({ name: entry.name, template: entry.pathTemplate, params: entry.params, query: entry.query });
    map.set(entry.componentName, list);
  }

  const dedupeRoutes = (entries: RouteEntry[]): RouteEntry[] => {
    const seen = new Set<string>();
    const unique: RouteEntry[] = [];
    for (const entry of entries) {
      if (seen.has(entry.template))
        continue;
      seen.add(entry.template);
      unique.push(entry);
    }
    return unique;
  };

  const choosePrimaryTemplate = (entries: RouteEntry[]): string | null => {
    if (!entries.length)
      return null;
    return entries
      .slice()
      .sort((a, b) => a.template.length - b.template.length || a.template.localeCompare(b.template))[0].template;
  };

  const sorted = Array.from(map.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  return Object.fromEntries(
    sorted
      .map(([componentName, rawEntries]) => {
        const routes = dedupeRoutes(rawEntries);
        const primaryTemplate = choosePrimaryTemplate(routes);
        return primaryTemplate ? [componentName, { template: primaryTemplate, routes }] : null;
      })
      .filter((entry): entry is [string, RouteMeta] => !!entry),
  );
}

function generateRouteProperty(routeMeta: RouteMeta | null): TypeScriptClassMember[] {
  return [
    createClassProperty({
      name: "route",
      isStatic: true,
      isReadonly: true,
      type: "{ template: string } | null",
      initializer: routeMeta
        ? `{ template: ${JSON.stringify(routeMeta.template)} } as const`
        : "null",
    }),
  ];
}

function formatNavigationFieldName(name: string): string {
  return /^[$a-z_][$\w]*$/i.test(name) ? name : JSON.stringify(name);
}

function buildNavigationTypeString(route: RouteEntry, requiredOptionalParamName?: string): string {
  const pathFields = route.params.map((param) => {
    const forcePresent = param.optional && param.name === requiredOptionalParamName;
    return `${formatNavigationFieldName(param.name)}${param.optional && !forcePresent ? "?" : ""}: string | number${forcePresent ? " | undefined" : ""}`;
  });
  const pathNames = new Set(route.params.map(param => param.name));
  const queryFields = route.query
    .filter(query => !pathNames.has(query))
    .map(query => `${formatNavigationFieldName(query)}?: string | number`);
  return `{ ${[...pathFields, ...queryFields].join("; ")} }`;
}

function buildParametrizedRouteSelectionTypeString(route: RouteEntry): string {
  if (route.params.some(param => !param.optional)) {
    return buildNavigationTypeString(route);
  }

  // In a dual-route overload, the runtime selects the parametrized route by path-key
  // presence. Require at least one optional path key to be present so the public type
  // cannot accept an object that runtime would send to the paramless route. Its value may
  // still be undefined, which intentionally selects the optional-param route with that
  // segment omitted.
  return route.params
    .map(param => buildNavigationTypeString(route, param.name))
    .join(" | ");
}

function buildImplementationNavigationTypeString(routes: RouteEntry[]): string {
  const fields = new Map<string, boolean>();
  for (const route of routes) {
    for (const param of route.params) {
      fields.set(param.name, true);
    }
    for (const query of route.query) {
      if (!fields.has(query)) {
        fields.set(query, true);
      }
    }
  }
  return `{ ${Array.from(fields.keys()).map(name => `${formatNavigationFieldName(name)}?: string | number`).join("; ")} }`;
}

function chooseParamlessRoute(routes: RouteEntry[]): RouteEntry | null {
  const paramless = routes.filter(r => r.params.length === 0);
  if (!paramless.length)
    return null;
  return paramless
    .slice()
    .sort((a, b) => a.template.length - b.template.length || a.template.localeCompare(b.template))[0];
}

function chooseParametrizedRoute(routes: RouteEntry[]): RouteEntry | null {
  const parametrized = routes.filter(r => r.params.length > 0);
  if (!parametrized.length)
    return null;
  return parametrized
    .slice()
    .sort((a, b) => a.params.length - b.params.length || a.template.length - b.template.length || a.template.localeCompare(b.template))[0];
}

function requireRouteName(route: RouteEntry): string {
  if (route.name === null) {
    throw new VuePomGeneratorError(`Named navigation requires a route name for template "${route.template}".`);
  }
  return route.name;
}

function generateGoToMethod(componentName: string, routeMeta: RouteMeta | null): TypeScriptClassMember[] {
  // No route metadata: emit a goTo() that fails loudly when invoked.
  if (!routeMeta) {
    return [
      createClassMethod({
        name: "goTo",
        isAsync: true,
        statements: [
          `throw new Error("[pom] No router path found for component/page-object '${componentName}'.");`,
        ],
      }),
    ];
  }

  const paramless = chooseParamlessRoute(routeMeta.routes);
  const parametrized = chooseParametrizedRoute(routeMeta.routes);
  const hasParamless = paramless !== null;
  const hasParametrized = parametrized !== null;

  // Neither a paramless nor a parametrized route (shouldn't happen — routeMeta is non-null — but guard anyway).
  if (!hasParamless && !hasParametrized) {
    return [
      createClassMethod({
        name: "goTo",
        isAsync: true,
        statements: [
          `throw new Error("[pom] No router path found for component/page-object '${componentName}'.");`,
        ],
      }),
    ];
  }

  // Preferred path: the route is named, so hand the param object straight to the runtime
  // router. `undefined` values are stripped first — omitted optional params are simply not
  // passed, and the router builds the URL (handling optional segments, redirects, and param
  // coercion) itself. No opaque tokens, no string substitution. The centralized router writer owns the
  // cold-start (full-load resolved target) vs warm (SPA `router.push`) regimes.
  // Paramless-only: query keys, when present, are optional navigation arguments.
  if (hasParamless && !hasParametrized) {
    const route = paramless!;
    const hasQuery = route.query.length > 0;
    const paramType = buildNavigationTypeString(route);
    return [
      createClassMethod({
        name: "goTo",
        isAsync: true,
        parameters: hasQuery ? [{ name: "params", type: paramType, hasQuestionToken: true }] : [],
        statements: route.name !== null
          ? createRouterNavigationWriter({
              componentName,
              routeName: { kind: "single", target: route.name },
              input: hasQuery ? { identifier: "params", optional: true } : undefined,
              pathParamNames: [],
              queryNames: route.query,
            })
          : createUrlNavigationWriter({
              componentName,
              routeTemplate: { kind: "single", target: route.template },
              input: hasQuery ? { identifier: "params", optional: true } : undefined,
              pathParams: [],
              queryNames: route.query,
            }),
      }),
    ];
  }

  const paramType = buildNavigationTypeString(parametrized!);

  // Parametrized-only: goTo(params). When every declared param is optional, the params
  // object itself is optional too — `goTo()` is a valid call that navigates to the route
  // with all optional params omitted (e.g. `/preferences/:tabName?` -> `/preferences`).
  if (hasParametrized && !hasParamless) {
    const route = parametrized!;
    const allOptional = route.params.every(p => p.optional);
    return [
      createClassMethod({
        name: "goTo",
        isAsync: true,
        parameters: [{ name: "params", type: paramType, hasQuestionToken: allOptional }],
        statements: route.name !== null
          ? createRouterNavigationWriter({
              componentName,
              routeName: { kind: "single", target: route.name },
              input: { identifier: "params", optional: allOptional },
              pathParamNames: route.params.map(param => param.name),
              queryNames: route.query,
            })
          : createUrlNavigationWriter({
              componentName,
              routeTemplate: { kind: "single", target: route.template },
              input: { identifier: "params", optional: allOptional },
              pathParams: route.params,
              queryNames: route.query,
            }),
      }),
    ];
  }

  // Both routes present. Use the runtime router only when both chosen routes are named;
  // otherwise fall back to token reconstruction for consistency across the overloads.
  const paramlessRoute = paramless!;
  const parametrizedRoute = parametrized!;
  const usePush = paramlessRoute.name !== null && parametrizedRoute.name !== null;
  const paramlessType = buildNavigationTypeString(paramlessRoute);
  const parametrizedOverloadType = buildParametrizedRouteSelectionTypeString(parametrizedRoute);
  const queryNames = Array.from(new Set([...paramlessRoute.query, ...parametrizedRoute.query]));
  const hasQuery = queryNames.length > 0;
  const implementationType = hasQuery
    ? buildImplementationNavigationTypeString([paramlessRoute, parametrizedRoute])
    : paramType;
  return [
    createClassMethod({
      name: "goTo",
      isAsync: true,
      overloads: [
        {
          parameters: paramlessRoute.query.length
            ? [{ name: "params", type: paramlessType, hasQuestionToken: true }]
            : [],
          returnType: "Promise<void>",
        },
        { parameters: [{ name: "params", type: parametrizedOverloadType }], returnType: "Promise<void>" },
      ],
      parameters: [{ name: "params", type: implementationType, hasQuestionToken: true }],
      statements: usePush
        ? createRouterNavigationWriter({
            componentName,
            routeName: {
              kind: "dual",
              parametrizedTarget: requireRouteName(parametrizedRoute),
              paramlessTarget: requireRouteName(paramlessRoute),
              selectBy: hasQuery ? "path-param-presence" : "input-presence",
            },
            input: { identifier: "params", optional: true },
            pathParamNames: parametrizedRoute.params.map(param => param.name),
            queryNames: hasQuery ? queryNames : [],
          })
        : createUrlNavigationWriter({
            componentName,
            routeTemplate: {
              kind: "dual",
              parametrizedTarget: parametrizedRoute.template,
              paramlessTarget: paramlessRoute.template,
              selectBy: hasQuery ? "path-param-presence" : "input-presence",
            },
            input: { identifier: "params", optional: true },
            pathParams: parametrizedRoute.params,
            queryNames: hasQuery ? queryNames : [],
          }),
    }),
  ];
}

function getSelectorPatterns(selector: PomSelectorSpec): PomStringPattern[] {
  return selector.kind === "testId"
    ? [selector.testId]
    : [selector.rootTestId, selector.label];
}

function generateExtraClickMethodMembers(spec: PomExtraClickMethodSpec, componentName: string): TypeScriptClassMember[] {
  if (spec.kind !== "click") {
    return [];
  }

  const selectorPatterns = getSelectorPatterns(spec.selector);
  const signatureSpecs = orderPomPatternParameters(
    spec.parameters,
    selectorPatterns,
    { omit: spec.keyLiteral !== undefined ? ["key"] : [] },
  );
  const parameters = toTypeScriptPomParameterStructures(signatureSpecs);

  const hasAnnotationText = signatureSpecs.some(param => param.name === "annotationText");
  const hasWait = signatureSpecs.some(param => param.name === "wait");
  const annotationArg = hasAnnotationText ? "annotationText" : "\"\"";
  const waitArg = hasWait ? "wait" : "true";
  const locatorDescription = JSON.stringify(buildPomLocatorDescription({
    componentName,
    methodName: stripPomActionPrefix(spec.name),
    nativeRole: "button",
  }));

  if (spec.selector.kind === "testId") {
    const testIdBinding = bindTypeScriptPomPattern(spec.selector.testId, "testId");

    return [
      createClassMethod({
        name: spec.name,
        isAsync: true,
        parameters,
        statements: (writer) => {
          if (spec.keyLiteral !== undefined) {
            writer.writeLine(`const key = ${JSON.stringify(spec.keyLiteral)};`);
          }
          for (const statement of testIdBinding.setupStatements) {
            writer.writeLine(statement);
          }
          writer.writeLine(`await this.clickByTestId(${testIdBinding.expression}, ${annotationArg}, ${waitArg}, ${locatorDescription}, { componentName: ${JSON.stringify(componentName)}, methodName: ${JSON.stringify(spec.name)} });`);
        },
      }),
    ];
  }

  const rootBinding = bindTypeScriptPomPattern(spec.selector.rootTestId, "rootTestId");
  const labelBinding = bindTypeScriptPomPattern(spec.selector.label, "label");
  return [
    createClassMethod({
      name: spec.name,
      isAsync: true,
      parameters,
      statements: (writer) => {
        if (spec.keyLiteral !== undefined) {
          writer.writeLine(`const key = ${JSON.stringify(spec.keyLiteral)};`);
        }
        for (const statement of rootBinding.setupStatements) {
          writer.writeLine(statement);
        }
        for (const statement of labelBinding.setupStatements) {
          writer.writeLine(statement);
        }
        writer.writeLine(`await this.clickWithinTestIdByLabel(${rootBinding.expression}, ${labelBinding.expression}, ${annotationArg}, ${waitArg}, { description: ${locatorDescription}, componentName: ${JSON.stringify(componentName)}, methodName: ${JSON.stringify(spec.name)} });`);
      },
    }),
  ];
}

function generateMethodMembersFromPom(
  componentName: string,
  primary: PomPrimarySpec,
  targetPageObjectModelClass?: string,
): TypeScriptClassMember[] {
  if (primary.emitPrimary === false) {
    return [];
  }

  return generateViewObjectModelMembers(
    componentName,
    targetPageObjectModelClass,
    primary.methodName,
    primary.nativeRole,
    primary.selector,
    primary.alternateSelectors,
    primary.getterNameOverride,
    primary.parameters,
  );
}

function getUniquePrimaryPomSpecs(
  dependencies: IComponentDependencies,
): Array<{ pom: PomPrimarySpec; target: string | undefined }> {
  const entries = Array.from(dependencies.dataTestIdSet ?? []);
  const primarySpecsAll = entries
    .map(e => ({ pom: e.pom, target: e.targetPageObjectModelClass }))
    .filter((x): x is { pom: PomPrimarySpec; target: string | undefined } => !!x.pom)
    .sort((a, b) => a.pom.methodName.localeCompare(b.pom.methodName));

  // IMPORTANT:
  // `dependencies.dataTestIdSet` is a Set of objects; it does not de-dupe by semantic identity.
  // It's possible to end up with multiple IDataTestId entries that carry identical `pom` specs.
  // When we emit from IR, we must de-dupe here to avoid duplicate getters/methods.
  const seenPrimaryKeys = new Set<string>();
  return primarySpecsAll.filter(({ pom, target }) => {
    const alternates = (pom.alternateSelectors ?? [])
      .slice()
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const key = JSON.stringify({
      role: pom.nativeRole,
      methodName: pom.methodName,
      getterNameOverride: pom.getterNameOverride ?? null,
      selector: pom.selector,
      alternateSelectors: alternates.length ? alternates : undefined,
      parameters: pom.parameters,
      target: target ?? null,
      emitPrimary: pom.emitPrimary ?? true,
    });
    if (seenPrimaryKeys.has(key)) {
      return false;
    }
    seenPrimaryKeys.add(key);
    return true;
  });
}

function generateMethodsContentForDependencies(componentName: string, dependencies: IComponentDependencies): TypeScriptClassMember[] {
  const primarySpecs = getUniquePrimaryPomSpecs(dependencies);

  const extras = (dependencies.pomExtraMethods ?? [])
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name));

  const members: TypeScriptClassMember[] = [];
  for (const { pom, target } of primarySpecs) {
    members.push(...generateMethodMembersFromPom(componentName, pom, target));
  }

  for (const extra of extras) {
    members.push(...generateExtraClickMethodMembers(extra, componentName));
  }

  return members;
}

export interface GenerateFilesOptions {
  /** Per-dev-server rendering cache. Omitted for stateless one-shot/build generation. */
  renderCache?: TypeScriptRenderCache;
  /**
   * Output directory for generated files.
   *
   * Defaults to `./pom` when omitted (backwards compatible default for internal usage).
   */
  outDir?: string;

  /**
   * Generate Playwright fixture helpers alongside generated POMs.
   *
   * Default output (when `true`):
   * - `<projectRoot>/<outDir>/fixtures.g.ts`
   *
   * Convention:
   * - fixtures automatically prefer matching handwritten override classes from
   *   `<dirname(customPomDir)>/overrides/<ClassName>.ts` when present
   *
   * Accepted values:
   * - `true`: enable with defaults
   * - `"path"`: enable and write the fixture file under this directory (resolved relative to projectRoot),
   *   or to this file path if it ends with `.ts`/`.tsx`/`.mts`/`.cts`
   * - `{ outDir }`: enable and override where fixture files are written (resolved relative to projectRoot)
   */
  generateFixtures?: boolean | string | { outDir?: string };

  /** Generate Vue Test Utils component objects in this directory when set. */
  vueTestUtilsOutDir?: string;

  /**
   * Project root used for resolving conventional paths (e.g. src/views, tests/playwright/pom/custom).
   * Defaults to process.cwd() for backwards compatibility.
   */
  projectRoot?: string;

  /**
   * Directory containing handwritten POM helpers to import into aggregated output.
   * Defaults to <projectRoot>/tests/playwright/pom/custom.
   */
  customPomDir?: string;
  /** When true, fail generation if the configured customPomDir does not exist. */
  requireCustomPomDir?: boolean;

  /**
   * Optional import aliases for handwritten POM helpers.
   *
   * Keyed by the helper file/export name (basename of the .ts file).
   * Value is the identifier to import it as.
   *
   * Example: { Toggle: "ToggleWidget" }
   */
  customPomImportAliases?: Record<string, string>;

  /**
   * How to handle collisions between custom POM import identifiers and generated class names.
   *
   * - "error" (default): fail generation with a descriptive error
   * - "alias": auto-alias colliding custom imports (e.g. PersonListPage -> PersonListPageCustom)
   */
  customPomImportNameCollisionBehavior?: "error" | "alias";

  /**
   * Handwritten POM classes (by file/export name under customPomDir) to register as
   * Playwright fixtures next to the generated ones. Requires `generateFixtures`.
   */
  customPomFixtures?: string[];

  /** Write `component-graph.json` next to the generated manifest. Requires `generateFixtures`. */
  componentGraph?: boolean;

  /**
   * Handwritten POM helper attachments. These helpers are assumed to be present in the
   * aggregated output (e.g. via `tests/playwright/pom/custom/*.ts` inlining), but we only attach them to
   * view classes that actually use certain components.
   */
  customPomAttachments?: CustomPomAttachment[];

  /** Attribute name to treat as the test id. Defaults to `data-testid`. */
  testIdAttribute?: string;

  /** Which POM languages to emit. Defaults to ["ts"]. */
  emitLanguages?: Array<"ts" | "csharp">;

  /**
   * Controls how TypeScript Playwright page objects are emitted.
   *
   * - "aggregated" (default): emit a single `page-object-models.g.ts`
   * - "split": emit one generated `.g.ts` file per class plus a stable `index.ts` barrel
   */
  typescriptOutputStructure?: TypeScriptOutputStructure;

  /** C# generation options. */
  csharp?: {
    namespace?: string;
  };

  /** When true, generate router-aware helpers like goToSelf() on view POMs. */
  vueRouterFluentChaining?: boolean;

  /** Router entry path used for vue-router introspection when fluent chaining is enabled. */
  routerEntry?: string;

  /** The type of router introspection to perform. */
  routerType?: "vue-router" | "nuxt";

  pageDirs?: string[];
  componentDirs?: string[];
  layoutDirs?: string[];

  routeMetaByComponent?: Record<string, RouteMeta>;

  /**
   * Route meta already read from the router entry, for callers that introspect once and
   * generate many times. When set, `componentGraph` reuses these entries instead of
   * starting another introspection pass.
   */
  routeMetaEntries?: RouterIntrospectionResult["routeMetaEntries"];

  /** Metadata used by the generated Node-importable POM discoverability manifest. */
  elementMetadata?: Map<string, Map<string, ElementMetadata>>;
}

interface BaseGenerateContentOptions {
  renderCache?: TypeScriptRenderCache;
  /** Directory the generated .g.ts file will live in (used for relative imports). Defaults to the Vue file's directory. */
  outputDir?: string;

  customPomAttachments?: CustomPomAttachment[];

  projectRoot?: string;
  customPomDir?: string;
  requireCustomPomDir?: boolean;
  customPomImportAliases?: Record<string, string>;
  customPomClassIdentifierMap?: Record<string, string>;
  customPomAvailableClassIdentifiers?: Set<string>;
  customPomImportSpecifiersByClass?: Record<string, ResolvedCustomPomImportSpecifier>;
  customPomMethodSignaturesByClass?: Map<string, CustomPomMethodSignatureMap>;
  generatedTsFilePathByComponent?: Map<string, string>;

  /** Attribute name to treat as the test id. Defaults to `data-testid`. */
  testIdAttribute?: string;

  /** When true, generate router-aware helpers like goToSelf() on view POMs. */
  vueRouterFluentChaining?: boolean;

  routeMetaByComponent?: Record<string, RouteMeta>;
}

type GenerateContentOptions
  = BaseGenerateContentOptions & (
    { outputStructure: "aggregated" }
    | { outputStructure?: "split" }
  );

export async function generateFiles(
  componentHierarchyMap: Map<string, IComponentDependencies>,
  vueFilesPathMap: Map<string, string>,
  basePageClassPath: string,
  options: GenerateFilesOptions = {},
) {
  const {
    outDir: outDirOverride,
    generateFixtures,
    vueTestUtilsOutDir: vueTestUtilsOutDirOverride,
    customPomAttachments = [],
    projectRoot,
    customPomDir,
    requireCustomPomDir,
    customPomImportAliases,
    customPomImportNameCollisionBehavior = "error",
    customPomFixtures = [],
    componentGraph = false,
    testIdAttribute,
    emitLanguages: emitLanguagesOverride,
    typescriptOutputStructure = "aggregated",
    csharp,
    vueRouterFluentChaining,
    routerEntry,
    routerType,
    pageDirs,
    componentDirs,
    layoutDirs,
    routeMetaByComponent: routeMetaByComponentOverride,
    routeMetaEntries: routeMetaEntriesOverride,
    elementMetadata = new Map<string, Map<string, ElementMetadata>>(),
    renderCache,
  } = options;

  const emitLanguages: Array<"ts" | "csharp"> = emitLanguagesOverride?.length
    ? emitLanguagesOverride
    : ["ts"];

  const root = projectRoot ?? process.cwd();
  const outDir = path.resolve(root, outDirOverride ?? "./pom");
  const vueTestUtilsOutDir = vueTestUtilsOutDirOverride ? path.resolve(root, vueTestUtilsOutDirOverride) : undefined;
  if (vueTestUtilsOutDir && path.resolve(vueTestUtilsOutDir) === path.resolve(outDir)) {
    throw new Error("[vue-pom-generator] generation.vueTestUtils.outDir must differ from generation.outDir.");
  }

  const routeMetaEntries = routeMetaEntriesOverride
    ?? (vueRouterFluentChaining && (!routeMetaByComponentOverride || componentGraph)
      ? await introspectRouteMetaEntries(projectRoot, routerEntry, routerType, {
        pageDirs,
        componentDirs,
        layoutDirs,
        collectComponentFiles: componentGraph,
      })
      : []);
  const routeMetaByComponent = routeMetaByComponentOverride
    ?? (vueRouterFluentChaining ? buildRouteMetaByComponent(routeMetaEntries) : undefined);
  const emittableComponentHierarchyMap = componentHierarchyMap;
  const generatedFiles: GeneratedFileOutput[] = [];

  if (emitLanguages.includes("ts")) {
    const files = typescriptOutputStructure === "split"
      ? await generateSplitTypeScriptFiles(emittableComponentHierarchyMap, vueFilesPathMap, basePageClassPath, outDir, {
        renderCache,
        customPomAttachments,
        projectRoot,
        customPomDir,
        requireCustomPomDir,
        customPomImportAliases,
        customPomImportNameCollisionBehavior,
        testIdAttribute,
        routeMetaByComponent,
        vueRouterFluentChaining,
      })
      : await generateAggregatedFiles(emittableComponentHierarchyMap, vueFilesPathMap, basePageClassPath, outDir, {
        renderCache,
        customPomAttachments,
        projectRoot,
        customPomDir,
        requireCustomPomDir,
        customPomImportAliases,
        customPomImportNameCollisionBehavior,
        testIdAttribute,
        generateFixtures,
        routeMetaByComponent,
        vueRouterFluentChaining,
      });
    generatedFiles.push(...files);

    const fixtureRegistryFiles = maybeGenerateFixtureRegistry(emittableComponentHierarchyMap, {
      renderCache,
      generateFixtures,
      pomOutDir: outDir,
      projectRoot,
      customPomDir,
      customPomFixtures,
      componentGraphRoutes: componentGraph ? routeMetaEntries : undefined,
      elementMetadata,
      testIdAttribute,
    });
    generatedFiles.push(...fixtureRegistryFiles);
  }

  if (emitLanguages.includes("csharp")) {
    const csFiles = generateAggregatedCSharpFiles(emittableComponentHierarchyMap, outDir, {
      projectRoot,
      testIdAttribute,
      csharp,
    });
    generatedFiles.push(...csFiles);
  }

  if (vueTestUtilsOutDir) {
    const vueTestUtilsFiles = generateVueTestUtilsFiles(
      emittableComponentHierarchyMap,
      vueTestUtilsOutDir,
      { testIdAttribute, renderCache },
    );
    generatedFiles.push(...vueTestUtilsFiles);
  }

  const gitattributesFiles = buildGeneratedGitAttributesFiles(generatedFiles.map(file => file.filePath));
  await writeGeneratedOutputs(outDir, generatedFiles, gitattributesFiles, path.resolve(root));
  renderCache?.retain(new Set(generatedFiles.map(file => file.filePath)));
}

const VUE_TEST_UTILS_OMITTED_PARAMETERS = new Set(["annotationText", "timeOut", "timeout", "wait"]);

function getVueTestUtilsParameters(
  parameters: PomParameterSpec[],
  patterns: PomStringPattern[],
  options: { omit?: string[] } = {},
) {
  return orderPomPatternParameters(parameters, patterns, options)
    .filter(parameter => !VUE_TEST_UTILS_OMITTED_PARAMETERS.has(parameter.name));
}

function getVueTestUtilsPrimaryMembers(primary: PomPrimarySpec): TypeScriptClassMember[] {
  if (primary.emitPrimary === false) {
    return [];
  }

  const selectors = uniquePomStringPatterns(primary.selector, primary.alternateSelectors);
  const parameters = getVueTestUtilsParameters(primary.parameters, selectors);
  const actionName = buildPomGeneratedActionName(primary);
  const selectorExpressions = selectors.map(selector => toTypeScriptPomPatternExpression(selector));
  const targetExpression = selectorExpressions.length === 1
    ? `this.getByTestId(${selectorExpressions[0]})`
    : `this.getByAnyTestId([${selectorExpressions.join(", ")}])`;

  let actionStatement: string;
  switch (primary.nativeRole) {
    case "input":
      actionStatement = `await ${targetExpression}.setValue(text);`;
      break;
    case "select":
      actionStatement = `await ${targetExpression}.setValue(value);`;
      break;
    case "vselect":
      actionStatement = selectors.length === 1
        ? `await this.selectVSelectByTestId(${selectorExpressions[0]}, value);`
        : `await this.selectVSelectByAnyTestId([${selectorExpressions.join(", ")}], value);`;
      break;
    case "radio":
      actionStatement = `await ${targetExpression}.setValue();`;
      break;
    default:
      actionStatement = `await ${targetExpression}.trigger("click");`;
      break;
  }

  return [createClassMethod({
    name: actionName,
    isAsync: true,
    parameters: toTypeScriptPomParameterStructures(parameters),
    statements: [actionStatement],
  })];
}

function getVueTestUtilsExtraMembers(extra: PomExtraClickMethodSpec): TypeScriptClassMember[] {
  if (extra.kind !== "click") {
    return [];
  }

  const patterns = extra.selector.kind === "testId"
    ? [extra.selector.testId]
    : [extra.selector.rootTestId, extra.selector.label];
  const parameters = getVueTestUtilsParameters(extra.parameters, patterns, {
    omit: extra.keyLiteral === undefined ? [] : ["key"],
  });

  return [createClassMethod({
    name: extra.name,
    isAsync: true,
    parameters: toTypeScriptPomParameterStructures(parameters),
    statements: (writer) => {
      if (extra.keyLiteral !== undefined) {
        writer.writeLine(`const key = ${JSON.stringify(extra.keyLiteral)};`);
      }
      if (extra.selector.kind === "testId") {
        writer.writeLine(`await this.clickByTestId(${toTypeScriptPomPatternExpression(extra.selector.testId)});`);
        return;
      }
      writer.writeLine(
        `await this.clickWithinTestIdByLabel(${toTypeScriptPomPatternExpression(extra.selector.rootTestId)}, `
        + `${toTypeScriptPomPatternExpression(extra.selector.label)}, ${extra.selector.exact ?? false});`,
      );
    },
  })];
}

function getVueTestUtilsComponentMembers(
  componentInstances: ResolvedComponentInstance[],
  projectedComponentInstances: ResolvedProjectedComponentInstance[],
  testIdAttribute: string,
): TypeScriptClassMember[] {
  const members: TypeScriptClassMember[] = [];

  for (const instance of componentInstances) {
    if (instance.parameters.length === 0) {
      members.push(createClassGetter({
        name: instance.instanceName,
        returnType: instance.className,
        statements: [
          `return new ${instance.className}(this.getComponentInstance(${toTypeScriptPomPatternExpression(instance.selector)}));`,
        ],
      }));
      continue;
    }

    members.push(createClassMethod({
      name: instance.instanceName,
      parameters: toTypeScriptPomParameterStructures(instance.parameters),
      returnType: instance.className,
      statements: [
        `return new ${instance.className}(this.getComponentInstance(${toTypeScriptPomPatternExpression(instance.selector)}));`,
      ],
    }));
  }

  for (const projection of projectedComponentInstances) {
    const projectedPropertiesType = projection.contents.length > 0
      ? ` & { ${projection.contents.map(content => `readonly ${content.instanceName}: ${content.className}`).join("; ")} }`
      : "";
    const statements = (writer: TypeScriptWriter) => {
      writer.writeLine(`const ownerRoot = this.getComponentInstance(${toTypeScriptPomPatternExpression(projection.owner.selector)});`);
      writer.writeLine(`const root = this.getComponentInstance(${toTypeScriptPomPatternExpression(projection.target.selector)}, ownerRoot);`);
      writer.writeLine(`const instance = new ${projection.target.className}(root);`);
      if (projection.contents.length === 0) {
        writer.writeLine("return instance;");
        return;
      }
      writer.writeLine("return Object.assign(instance, {");
      writer.indent(() => {
        for (const content of projection.contents) {
          writer.writeLine(
            `${content.instanceName}: new ${content.className}(this.getComponentInstance(`
            + `${toTypeScriptPomPatternExpression(content.selector)}, root)),`,
          );
        }
      });
      writer.writeLine("});");
    };
    const returnType = `${projection.target.className}${projectedPropertiesType}`;
    members.push(projection.target.parameters.length > 0
      ? createClassMethod({
          name: projection.target.instanceName,
          parameters: toTypeScriptPomParameterStructures(projection.target.parameters),
          returnType,
          statements,
        })
      : createClassGetter({
          name: projection.target.instanceName,
          returnType,
          statements,
        }));
  }

  members.push(createClassConstructor({
    parameters: [{ name: "wrapper", type: "VueTestUtilsPomRoot" }],
    statements: (writer) => {
      writer.writeLine(`super(wrapper, { testIdAttribute: ${JSON.stringify(testIdAttribute)} });`);
    },
  }));

  return members;
}

function generateVueTestUtilsContent(
  componentName: string,
  dependencies: IComponentDependencies,
  componentHierarchyMap: Map<string, IComponentDependencies>,
  outputDir: string,
  runtimePath: string,
  generatedFilePathByComponent: Map<string, string>,
  testIdAttribute: string,
  renderCache?: TypeScriptRenderCache,
): string {
  const prepared = prepareViewObjectModelClass(componentName, dependencies, componentHierarchyMap, {
    outputStructure: "split",
    outputDir,
    testIdAttribute,
  });
  const runtimeImport = stripExtension(toPosixRelativePath(outputDir, runtimePath));
  const sourceRel = toPosixRelativePath(outputDir, dependencies.filePath);
  const componentImports = Array.from(prepared.componentRefsForInstances)
    .map((componentRef) => {
      const className = componentRef.endsWith(".vue") ? componentRef.slice(0, -4) : componentRef;
      const filePath = generatedFilePathByComponent.get(className);
      return filePath ? { className, moduleSpecifier: stripExtension(toPosixRelativePath(outputDir, filePath)) } : null;
    })
    .filter((value): value is { className: string; moduleSpecifier: string } => !!value)
    .sort((left, right) => left.className.localeCompare(right.className));

  const members = [
    ...getVueTestUtilsComponentMembers(
      prepared.directComponentInstances,
      prepared.projectedComponentInstances,
      testIdAttribute,
    ),
    ...getUniquePrimaryPomSpecs(dependencies)
      .flatMap(({ pom }) => getVueTestUtilsPrimaryMembers(pom)),
    ...(dependencies.pomExtraMethods ?? []).flatMap(getVueTestUtilsExtraMembers),
  ];

  return renderStructuredSourceFile(path.join(outputDir, `${componentName}.vtu.g.ts`), {
    statements: [{
      kind: StructureKind.ImportDeclaration,
      moduleSpecifier: runtimeImport,
      namedImports: ["VueTestUtilsPom"],
    }, {
      kind: StructureKind.ImportDeclaration,
      moduleSpecifier: runtimeImport,
      namedImports: ["VueTestUtilsPomRoot"],
      isTypeOnly: true,
    }, ...componentImports.map(componentImport => ({
      kind: StructureKind.ImportDeclaration as const,
      moduleSpecifier: componentImport.moduleSpecifier,
      namedImports: [componentImport.className],
    })), createClassDeclaration({
      name: prepared.className,
      isExported: true,
      extends: "VueTestUtilsPom",
      docs: [`Vue Test Utils object for ${componentName} (source: ${sourceRel}).`],
    }, members)],
  }, {
    prefixText: buildFilePrefix({ eslintDisableSortImports: true }),
    cache: renderCache,
  });
}

function generateVueTestUtilsFiles(
  componentHierarchyMap: Map<string, IComponentDependencies>,
  outDir: string,
  options: { testIdAttribute?: string; renderCache?: TypeScriptRenderCache } = {},
): GeneratedFileOutput[] {
  const base = ensureDir(outDir);
  const testIdAttribute = options.testIdAttribute?.trim() || "data-testid";
  const entries = Array.from(componentHierarchyMap.entries())
    .sort((left, right) => left[0].localeCompare(right[0]));
  const generatedFilePathByComponent = new Map(
    entries.map(([componentName]) => [componentName, path.join(base, `${componentName}.vtu.g.ts`)]),
  );
  const runtimePath = path.join(base, "_pom-runtime", "vue-test-utils-pom.ts");
  const files: GeneratedFileOutput[] = entries.map(([componentName, dependencies]) => {
    const filePath = generatedFilePathByComponent.get(componentName)!;
    return {
      filePath,
      content: generateVueTestUtilsContent(
        componentName,
        dependencies,
        componentHierarchyMap,
        path.dirname(filePath),
        runtimePath,
        generatedFilePathByComponent,
        testIdAttribute,
        options.renderCache,
      ),
    };
  });
  const [runtimeFile] = buildRuntimeGeneratedFilesFromSpecs([{
    absolutePath: resolvePluginAsset("../class-generation/vue-test-utils-pom.ts"),
    description: "vue-test-utils-pom.ts",
    outputPath: runtimePath,
  }]);
  if (!runtimeFile) {
    throw new Error("[vue-pom-generator] Failed to generate the Vue Test Utils runtime.");
  }
  const indexContent = renderStructuredSourceFile(path.join(base, "index.ts"), {
    statements: [
      stripExtension(toPosixRelativePath(base, runtimePath)),
      ...Array.from(generatedFilePathByComponent.values(), filePath => `./${stripExtension(path.basename(filePath))}`),
    ].map(moduleSpecifier => ({ kind: StructureKind.ExportDeclaration, moduleSpecifier })),
  }, {
    cache: options.renderCache,
    prefixText: buildFilePrefix({
      eslintDisableSortImports: true,
      commentLines: [
        "Vue Test Utils POM exports",
        "DO NOT MODIFY BY HAND",
      ],
    }),
  });

  return [
    ...files,
    { filePath: path.join(base, "index.ts"), content: indexContent },
    runtimeFile,
  ];
}

async function generateSplitTypeScriptFiles(
  componentHierarchyMap: Map<string, IComponentDependencies>,
  vueFilesPathMap: Map<string, string>,
  basePageClassPath: string,
  outDir: string,
  options: {
    renderCache?: TypeScriptRenderCache;
    customPomAttachments?: GenerateFilesOptions["customPomAttachments"];
    projectRoot?: GenerateFilesOptions["projectRoot"];
    customPomDir?: GenerateFilesOptions["customPomDir"];
    requireCustomPomDir?: GenerateFilesOptions["requireCustomPomDir"];
    customPomImportAliases?: GenerateFilesOptions["customPomImportAliases"];
    customPomImportNameCollisionBehavior?: GenerateFilesOptions["customPomImportNameCollisionBehavior"];
    testIdAttribute?: GenerateFilesOptions["testIdAttribute"];
    routeMetaByComponent?: Record<string, RouteMeta>;
    vueRouterFluentChaining?: boolean;
  } = {},
): Promise<GeneratedFileOutput[]> {
  const projectRoot = options.projectRoot ?? process.cwd();
  const entries = Array.from(componentHierarchyMap.entries())
    .sort((a, b) => a[0].localeCompare(b[0]));

  const base = ensureDir(outDir);
  const generatedClassNames = new Set(entries.map(([name]) => name));
  const referencedTargets = new Set<string>();
  for (const [, deps] of entries) {
    for (const dataTestId of deps.dataTestIdSet ?? []) {
      if (dataTestId.targetPageObjectModelClass) {
        referencedTargets.add(dataTestId.targetPageObjectModelClass);
      }
    }
  }

  const stubTargets = Array.from(referencedTargets)
    .filter(target => !generatedClassNames.has(target))
    .sort((a, b) => a.localeCompare(b));

  const availableClassNames = new Set<string>([...generatedClassNames, ...stubTargets]);
  const depsByClassName = new Map<string, IComponentDependencies>(entries);
  const generatedTsFilePathByComponent = new Map<string, string>();
  for (const className of availableClassNames) {
    generatedTsFilePathByComponent.set(className, path.join(base, `${className}.g.ts`));
  }

  const customPomImportResolution = resolveCustomPomImportResolution(generatedClassNames, projectRoot, {
    customPomDir: options.customPomDir,
    requireCustomPomDir: options.requireCustomPomDir,
    customPomImportAliases: options.customPomImportAliases,
    customPomImportNameCollisionBehavior: options.customPomImportNameCollisionBehavior,
  });
  assertCustomPomAttachmentsResolved(
    options.customPomAttachments ?? [],
    customPomImportResolution.classIdentifierMap,
    options.customPomDir ?? "tests/playwright/pom/custom",
  );

  const runtimeBasePagePath = path.join(base, "_pom-runtime", "class-generation", "base-page.ts");
  const files: GeneratedFileOutput[] = [];

  for (const [name, deps] of entries) {
    const filePath = generatedTsFilePathByComponent.get(name);
    if (!filePath) {
      continue;
    }

    const content = generateViewObjectModelContent(name, deps, componentHierarchyMap, vueFilesPathMap, runtimeBasePagePath, {
      renderCache: options.renderCache,
      outputDir: path.dirname(filePath),
      outputStructure: "split",
      customPomAttachments: options.customPomAttachments ?? [],
      projectRoot,
      customPomDir: options.customPomDir,
      customPomImportAliases: options.customPomImportAliases,
      customPomClassIdentifierMap: customPomImportResolution.classIdentifierMap,
      customPomAvailableClassIdentifiers: customPomImportResolution.availableClassIdentifiers,
      customPomImportSpecifiersByClass: customPomImportResolution.importSpecifiersByClass,
      customPomMethodSignaturesByClass: customPomImportResolution.methodSignaturesByClass,
      generatedTsFilePathByComponent,
      testIdAttribute: options.testIdAttribute,
      vueRouterFluentChaining: options.vueRouterFluentChaining,
      routeMetaByComponent: options.routeMetaByComponent,
    });
    files.push({ filePath, content });
  }

  for (const targetClassName of stubTargets) {
    const filePath = generatedTsFilePathByComponent.get(targetClassName);
    if (!filePath) {
      continue;
    }

    const outputDir = path.dirname(filePath);
    const basePageImportSpecifier = stripExtension(toPosixRelativePath(outputDir, runtimeBasePagePath));
    const composed = getComposedStubBody(targetClassName, availableClassNames, depsByClassName, vueFilesPathMap, projectRoot);
    const childImports = getChildImportSpecifiers(outputDir, composed?.childClassNames ?? [], generatedTsFilePathByComponent);
    const members = composed?.members ?? getDefaultStubMembers();

    const content = renderSplitStubPomContent({
      filePath,
      renderCache: options.renderCache,
      className: targetClassName,
      basePageImportSpecifier,
      childImports,
      members,
    });

    files.push({ filePath, content });
  }

  const runtimeAssetSpecs = getRuntimeGeneratedAssetSpecs(base, basePageClassPath);
  const runtimeFiles = buildRuntimeGeneratedFilesFromSpecs(runtimeAssetSpecs);
  const indexContent = renderStructuredSourceFile(path.join(base, "index.ts"), {
    statements: [
      ...runtimeAssetSpecs.map(spec => stripExtension(toPosixRelativePath(base, spec.outputPath))),
      ...Array.from(generatedTsFilePathByComponent.entries())
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([, filePath]) => `./${stripExtension(path.basename(filePath))}`),
    ].map(moduleSpecifier => ({ kind: StructureKind.ExportDeclaration, moduleSpecifier })),
  }, {
    cache: options.renderCache,
    prefixText: buildFilePrefix({
      eslintDisableSortImports: true,
      commentLines: [
        "POM exports",
        "DO NOT MODIFY BY HAND",
        "",
        "This file is auto-generated by vue-pom-generator.",
        "Changes should be made in the generator/template, not in the generated output.",
      ],
    }),
  });

  return [
    ...files,
    { filePath: path.join(base, "index.ts"), content: indexContent },
    ...runtimeFiles,
  ];
}

function escapeGitAttributesPattern(value: string): string {
  let output = "";
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (char === "\\") {
      output += "\\\\";
      continue;
    }
    if (char === " ") {
      output += "\\ ";
      continue;
    }
    if (i === 0 && (char === "#" || char === "!")) {
      output += `\\${char}`;
      continue;
    }
    output += char;
  }
  return output;
}

function pathUsesGeneratedHeuristic(filePath: string): boolean {
  const normalized = path.normalize(filePath);
  return normalized.split(path.sep).includes("__generated__");
}

function buildManagedGitAttributesBlock(entries: string[]): string {
  return [
    GENERATED_GITATTRIBUTES_BLOCK_START,
    "# GitHub Linguist: treat generated POM outputs as generated code by default.",
    ...entries,
    GENERATED_GITATTRIBUTES_BLOCK_END,
    "",
  ].join("\n");
}

function findLineEndOffset(content: string, offset: number): number {
  let cursor = offset;
  while (cursor < content.length && content[cursor] !== "\n") {
    cursor++;
  }
  if (cursor < content.length && content[cursor] === "\n") {
    cursor++;
  }
  return cursor;
}

function renderManagedGitAttributesContent(filePath: string, entries: string[]): string {
  const block = buildManagedGitAttributesBlock(entries);
  if (!fs.existsSync(filePath)) {
    return block;
  }

  const existingContent = fs.readFileSync(filePath, "utf8");
  const blockStart = existingContent.indexOf(GENERATED_GITATTRIBUTES_BLOCK_START);
  const blockEnd = existingContent.indexOf(GENERATED_GITATTRIBUTES_BLOCK_END);

  if (blockStart === -1 && blockEnd === -1) {
    if (!existingContent.length) {
      return block;
    }

    const separator = existingContent.endsWith("\n") ? "\n" : "\n\n";
    return `${existingContent}${separator}${block}`;
  }

  if (blockStart === -1 || blockEnd === -1 || blockEnd < blockStart) {
    throw new Error(`[vue-pom-generator] Found malformed managed .gitattributes block at ${filePath}.`);
  }

  const afterBlock = findLineEndOffset(existingContent, blockEnd);
  return `${existingContent.slice(0, blockStart)}${block}${existingContent.slice(afterBlock)}`;
}

function buildGeneratedGitAttributesFiles(generatedFilePaths: string[]): GeneratedFileOutput[] {
  const entriesByDir = new Map<string, Set<string>>();

  for (const generatedFilePath of generatedFilePaths) {
    const resolvedFilePath = path.resolve(generatedFilePath);
    if (path.basename(resolvedFilePath) === ".gitattributes") {
      continue;
    }

    if (pathUsesGeneratedHeuristic(resolvedFilePath)) {
      continue;
    }

    const dir = path.dirname(resolvedFilePath);
    const entry = `${escapeGitAttributesPattern(path.basename(resolvedFilePath))} linguist-generated`;
    const entries = entriesByDir.get(dir) ?? new Set<string>();
    entries.add(entry);
    entriesByDir.set(dir, entries);
  }

  return Array.from(entriesByDir.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([dir, entries]) => {
      const filePath = path.join(dir, ".gitattributes");
      const content = renderManagedGitAttributesContent(
        filePath,
        Array.from(entries).sort((a, b) => a.localeCompare(b)),
      );
      return { filePath, content };
    });
}

function toCSharpParam(param: PomParameterSpec): { type: string; defaultExpr?: string } {
  // Collapse union types to their widest practical type.
  const typePart = param.type?.includes("|") ? "string" : (param.type ?? "string");

  let type = "string";
  if (/(?:^|\s)boolean(?:\s|$)/.test(typePart))
    type = "bool";
  else if (/(?:^|\s)string(?:\s|$)/.test(typePart))
    type = "string";
  else if (/(?:^|\s)number(?:\s|$)/.test(typePart))
    type = "int";
  else if (/\btimeOut\b/i.test(typePart))
    type = "int";

  let defaultExpr: string | undefined;
  if (param.initializer !== undefined) {
    if (type === "bool") {
      defaultExpr = param.initializer.includes("true") ? "true" : param.initializer.includes("false") ? "false" : undefined;
    }
    else if (type === "int") {
      const m = param.initializer.match(/\d+/);
      defaultExpr = m ? m[0] : undefined;
    }
    else {
      // string defaults, keep empty string if detected.
      if (param.initializer === "\"\"" || param.initializer === "''") {
        defaultExpr = "\"\"";
      }
    }
  }

  return { type, defaultExpr };
}

function formatCSharpParams(params: readonly PomParameterSpec[] | undefined): { signature: string; argNames: string[] } {
  const normalizedParams = normalizePomParameters(params);
  if (!normalizedParams.length)
    return { signature: "", argNames: [] };

  const signatureParts: string[] = [];
  const argNames: string[] = [];

  for (const param of normalizedParams) {
    const { type, defaultExpr } = toCSharpParam(param);
    argNames.push(param.name);
    signatureParts.push(defaultExpr !== undefined ? `${type} ${param.name} = ${defaultExpr}` : `${type} ${param.name}`);
  }

  return { signature: signatureParts.join(", "), argNames };
}

function generateAggregatedCSharpFiles(
  componentHierarchyMap: Map<string, IComponentDependencies>,
  outDir: string,
  options: {
    projectRoot?: string;
    testIdAttribute?: string;
    csharp?: {
      namespace?: string;
    };
  } = {},
): GeneratedFileOutput[] {
  const outAbs = ensureDir(outDir);
  const namespace = options.csharp?.namespace ?? "Playwright.Generated";
  const testIdAttribute = (options.testIdAttribute || "data-testid").trim() || "data-testid";

  const entries = Array.from(componentHierarchyMap.entries()).sort((a, b) => a[0].localeCompare(b[0]));

  const header = [
    "// <auto-generated>",
    "// DO NOT MODIFY BY HAND",
    "//",
    "// This file is auto-generated by vue-pom-generator.",
    "// Changes should be made in the generator/template, not in the generated output.",
    "// </auto-generated>",
    "",
    "using System;",
    "using System.Threading.Tasks;",
    "using Microsoft.Playwright;",
    "",
    `namespace ${namespace};`,
    "",
    "public abstract partial class BasePage",
    "{",
    "    protected BasePage(IPage page) => Page = page;",
    "    protected IPage Page { get; }",
    `    protected ILocator LocatorByTestId(string testId) => Page.Locator($"[${testIdAttribute}=\\"{testId}\\"]");`,
    "    protected ILocator LocatorWithinTestIdByLabel(string rootTestId, string label, bool exact = true) => LocatorByTestId(rootTestId).GetByLabel(label, new() { Exact = exact });",
    "    protected async Task<ILocator> ResolveEditableLocatorAsync(ILocator locator)",
    "    {",
    "        var isEditable = await locator.EvaluateAsync<bool>(@\"el => {",
    "            if (!el || !(el instanceof HTMLElement)) return false;",
    "            const tagName = el.tagName.toLowerCase();",
    "            return tagName === 'input' || tagName === 'textarea' || tagName === 'select' || el.isContentEditable;",
    "        }\");",
    "        if (isEditable)",
    "        {",
    "            return locator;",
    "        }",
    "",
    "        var descendant = locator.Locator(\"input, textarea, select, [contenteditable=''], [contenteditable='true'], [contenteditable]:not([contenteditable='false'])\").First;",
    "        if (await descendant.CountAsync() > 0)",
    "        {",
    "            return descendant;",
    "        }",
    "",
    "        return locator;",
    "    }",
    "    protected async Task ClickWithinTestIdByLabelAsync(string rootTestId, string label, bool exact = true)",
    "    {",
    "        await LocatorWithinTestIdByLabel(rootTestId, label, exact).ClickAsync();",
    "    }",
    "",
    "    // Minimal vue-select helper mirroring the TS BasePage.selectVSelectByTestId behavior.",
    "    // Note: annotationText is currently a no-op in C# output (we don't render a pointer overlay).",
    "    protected async Task SelectVSelectByTestIdAsync(string testId, string value, int timeOut = 500)",
    "    {",
    "        var root = LocatorByTestId(testId);",
    "        var input = root.Locator(\"input\");",
    "",
    "        await input.ClickAsync(new LocatorClickOptions { Force = true });",
    "        await input.FillAsync(value);",
    "        await Page.WaitForTimeoutAsync(timeOut);",
    "",
    "        var option = root.Locator(\"ul.vs__dropdown-menu li[role='option']\").First;",
    "        if (await option.CountAsync() > 0)",
    "        {",
    "            await option.ClickAsync();",
    "        }",
    "    }",
    "}",
    "",
  ].join("\n");

  const chunks: string[] = [header];

  for (const [componentName, deps] of entries) {
    const className = toPascalCaseLocal(componentName);
    chunks.push(
      `public partial class ${className} : BasePage\n{\n    public ${className}(IPage page) : base(page) { }\n`,
    );

    // Primary specs
    const primaries = Array.from(deps.dataTestIdSet ?? [])
      .map(e => ({ pom: e.pom, target: e.targetPageObjectModelClass }))
      .filter((x): x is { pom: PomPrimarySpec; target: string | undefined } => !!x.pom)
      .sort((a, b) => a.pom.methodName.localeCompare(b.pom.methodName));

    for (const { pom, target } of primaries) {
      if (pom.emitPrimary === false)
        continue;

      const roleSuffix = (pom.nativeRole || "Element") === "vselect" ? "VSelect" : upperFirst(pom.nativeRole || "Element");
      const baseMethodName = upperFirst(pom.methodName);
      const baseGetterName = upperFirst(pom.getterNameOverride ?? pom.methodName);
      const locatorName = baseGetterName.endsWith(roleSuffix) ? baseGetterName : `${baseGetterName}${roleSuffix}`;
      const selectorIsParameterized = isParameterizedPomPattern(pom.selector.patternKind);
      const testIdExpr = toCSharpPomPatternExpression(pom.selector);
      const orderedParams = orderPomPatternParameters(pom.parameters, [pom.selector]);

      const { signature, argNames } = formatCSharpParams(orderedParams);
      const args = argNames.join(", ");

      const allTestIds = uniquePomStringPatterns(pom.selector, pom.alternateSelectors);

      if (selectorIsParameterized) {
        chunks.push(`    public ILocator ${locatorName}(${signature}) => LocatorByTestId(${testIdExpr});`);
      }
      else {
        chunks.push(`    public ILocator ${locatorName} => LocatorByTestId(${testIdExpr});`);
      }

      // Action method
      const actionPrefix = pom.nativeRole === "input"
        ? "Type"
        : (pom.nativeRole === "select" || pom.nativeRole === "vselect" || pom.nativeRole === "radio")
          ? "Select"
          : target
            ? "GoTo"
            : "Click";

      const actionName = `${actionPrefix}${baseMethodName}Async`;
      const sig = signature;

      if (target) {
        chunks.push(`    public async Task<${target}> ${actionName}(${sig})`);
        chunks.push("    {");
        if (selectorIsParameterized || allTestIds.length <= 1) {
          chunks.push(`        await ${locatorName}${selectorIsParameterized ? `(${args})` : ""}.ClickAsync();`);
          chunks.push(`        return new ${target}(Page);`);
        }
        else {
          chunks.push("        Exception? lastError = null;");
          chunks.push(`        foreach (var testId in new[] { ${allTestIds.map(testId => toCSharpPomPatternExpression(testId)).join(", ")} })`);
          chunks.push("        {");
          chunks.push("            try");
          chunks.push("            {");
          chunks.push("                var locator = LocatorByTestId(testId);");
          chunks.push("                if (await locator.CountAsync() > 0)");
          chunks.push("                {");
          chunks.push("                    await locator.ClickAsync();");
          chunks.push(`                    return new ${target}(Page);`);
          chunks.push("                }");
          chunks.push("            }");
          chunks.push("            catch (Exception e)");
          chunks.push("            {");
          chunks.push("                lastError = e;");
          chunks.push("            }");
          chunks.push("        }");
          chunks.push("        throw lastError ?? new System.Exception(\"[pom] Failed to navigate using any candidate test id.\");");
        }
        chunks.push("    }");
        chunks.push("");
        continue;
      }

      chunks.push(`    public async Task ${actionName}(${sig})`);
      chunks.push("    {");

      const callSuffix = selectorIsParameterized ? `(${args})` : "";

      const emitActionCall = (locatorAccess: string) => {
        if (pom.nativeRole === "input") {
          chunks.push(`        var editableLocator = await ResolveEditableLocatorAsync(${locatorAccess});`);
          chunks.push("        await editableLocator.FillAsync(text);");
        }
        else if (pom.nativeRole === "select") {
          chunks.push(`        await ${locatorAccess}.SelectOptionAsync(value);`);
        }
        else if (pom.nativeRole === "vselect") {
          // vselect requires custom selection mechanics.
          chunks.push(`        await SelectVSelectByTestIdAsync(${testIdExpr}, value, timeOut);`);
        }
        else {
          chunks.push(`        await ${locatorAccess}.ClickAsync();`);
        }
      };

      if (!selectorIsParameterized && allTestIds.length > 1) {
        chunks.push("        Exception? lastError = null;");
        chunks.push(`        foreach (var testId in new[] { ${allTestIds.map(testId => toCSharpPomPatternExpression(testId)).join(", ")} })`);
        chunks.push("        {");
        chunks.push("            try");
        chunks.push("            {");
        if (pom.nativeRole === "vselect") {
          chunks.push("                // vselect fallback: use the same selection routine for each candidate test id.");
          chunks.push("                var root = LocatorByTestId(testId);");
          chunks.push("                if (await root.CountAsync() > 0)");
          chunks.push("                {");
          chunks.push("                    await SelectVSelectByTestIdAsync(testId, value, timeOut);");
          chunks.push("                    return;");
          chunks.push("                }");
        }
        else {
          chunks.push("                var locator = LocatorByTestId(testId);");
          chunks.push("                if (await locator.CountAsync() > 0)");
          chunks.push("                {");
          if (pom.nativeRole === "input") {
            chunks.push("                    var editableLocator = await ResolveEditableLocatorAsync(locator);");
            chunks.push("                    await editableLocator.FillAsync(text);");
          }
          else if (pom.nativeRole === "select") {
            chunks.push("                    await locator.SelectOptionAsync(value);");
          }
          else {
            chunks.push("                    await locator.ClickAsync();");
          }
          chunks.push("                    return;");
          chunks.push("                }");
        }
        chunks.push("            }");
        chunks.push("            catch (Exception e)");
        chunks.push("            {");
        chunks.push("                lastError = e;");
        chunks.push("            }");
        chunks.push("        }");
        chunks.push("        throw lastError ?? new Exception(\"[pom] Failed to click any candidate test id.\");");
        chunks.push("    }");
        chunks.push("");
        continue;
      }

      emitActionCall(`${locatorName}${callSuffix}`);

      chunks.push("    }");
      chunks.push("");
    }

    // Extra click specs
    const extras = (deps.pomExtraMethods ?? []).slice().sort((a, b) => a.name.localeCompare(b.name));
    for (const extra of extras) {
      if (extra.kind !== "click")
        continue;
      const extraParams = orderPomPatternParameters(
        extra.parameters,
        getSelectorPatterns(extra.selector),
        { omit: extra.keyLiteral !== undefined ? ["key"] : [] },
      );
      const { signature } = formatCSharpParams(extraParams);

      const extraName = upperFirst(extra.name);

      chunks.push(`    public async Task ${extraName}Async(${signature})`);
      chunks.push("    {");
      if (extra.keyLiteral !== undefined) {
        chunks.push(`        var key = ${JSON.stringify(extra.keyLiteral)};`);
      }

      if (extra.selector.kind === "testId") {
        const testIdBinding = bindCSharpPomPattern(extra.selector.testId, "testId");
        for (const statement of testIdBinding.setupStatements) {
          chunks.push(`        ${statement}`);
        }
        chunks.push(`        await LocatorByTestId(${testIdBinding.expression}).ClickAsync();`);
      }
      else {
        const rootBinding = bindCSharpPomPattern(extra.selector.rootTestId, "rootTestId");
        const labelBinding = bindCSharpPomPattern(extra.selector.label, "label");
        const exactArg = extra.selector.exact === false ? "false" : "true";

        for (const statement of rootBinding.setupStatements) {
          chunks.push(`        ${statement}`);
        }
        for (const statement of labelBinding.setupStatements) {
          chunks.push(`        ${statement}`);
        }
        chunks.push(`        await ClickWithinTestIdByLabelAsync(${rootBinding.expression}, ${labelBinding.expression}, ${exactArg});`);
      }
      chunks.push("    }");
      chunks.push("");
    }

    chunks.push("}");
    chunks.push("");
  }

  const outputFile = path.join(outAbs, "page-object-models.g.cs");
  return [{ filePath: outputFile, content: chunks.join("\n") }];
}

function maybeGenerateFixtureRegistry(
  componentHierarchyMap: Map<string, IComponentDependencies>,
  options: {
    renderCache?: TypeScriptRenderCache;
    generateFixtures: GenerateFilesOptions["generateFixtures"];
    pomOutDir: string;
    projectRoot?: string;
    customPomDir?: string;
    customPomFixtures: string[];
    /** Routes for `component-graph.json`; the graph is written only when set. */
    componentGraphRoutes?: RouterIntrospectionResult["routeMetaEntries"];
    elementMetadata: Map<string, Map<string, ElementMetadata>>;
    testIdAttribute?: string;
  },
): GeneratedFileOutput[] {
  const { generateFixtures, pomOutDir, customPomFixtures, componentGraphRoutes } = options;
  if (!generateFixtures) {
    if (customPomFixtures.length > 0) {
      throw new VuePomGeneratorError(
        "generation.playwright.customPoms.fixtures requires generation.playwright.fixtures to be enabled.",
      );
    }
    if (componentGraphRoutes) {
      throw new VuePomGeneratorError(
        "generation.playwright.componentGraph requires generation.playwright.fixtures to be enabled.",
      );
    }
    return [];
  }

  // generateFixtures accepts:
  // - true: enable fixtures with defaults
  // - "path": enable fixtures and write them under this directory OR to this file if it ends with .ts
  // - { outDir }: enable fixtures and override output directory
  const defaultFixtureOutDirRel = pomOutDir;
  const fixtureOutRel = typeof generateFixtures === "string"
    ? generateFixtures
    : (typeof generateFixtures === "object" && generateFixtures?.outDir
      ? generateFixtures.outDir
      : defaultFixtureOutDirRel);

  const looksLikeFilePath = fixtureOutRel.endsWith(".ts") || fixtureOutRel.endsWith(".tsx") || fixtureOutRel.endsWith(".mts") || fixtureOutRel.endsWith(".cts");
  const fixtureOutDirRel = looksLikeFilePath ? path.dirname(fixtureOutRel) : fixtureOutRel;
  const fixtureFileName = looksLikeFilePath ? path.basename(fixtureOutRel) : "fixtures.g.ts";

  const root = options.projectRoot ?? process.cwd();
  const fixtureOutDirAbs = path.isAbsolute(fixtureOutDirRel)
    ? fixtureOutDirRel
    : path.resolve(root, fixtureOutDirRel);

  const customPomDirRel = options.customPomDir ?? "tests/playwright/pom/custom";
  const customPomDirAbs = path.isAbsolute(customPomDirRel)
    ? customPomDirRel
    : path.resolve(root, customPomDirRel);
  const overridePomDirAbs = path.resolve(path.dirname(customPomDirAbs), "overrides");

  // Resolve the directory that contains the POM barrel export (e.g. <root>/pom).
  const pomDirAbs = path.isAbsolute(pomOutDir) ? pomOutDir : path.resolve(root, pomOutDir);

  const pomImport = toPosixRelativePath(fixtureOutDirAbs, pomDirAbs);
  const diagnosticsImport = stripExtension(toPosixRelativePath(
    fixtureOutDirAbs,
    path.join(pomDirAbs, "_pom-runtime", "class-generation", "diagnostics.ts"),
  ));

  const viewClassNames = Array.from(componentHierarchyMap.entries())
    .filter(([, deps]) => !!deps.isView)
    .map(([name]) => name)
    .sort((a, b) => a.localeCompare(b));

  const reservedPlaywrightFixtureNames = new Set([
    // Built-in Playwright fixtures
    "page",
    "context",
    "browser",
    "browserName",
    "request",
    // Our own fixtureOptions
    "animation",
    "pomDiagnostics",
  ]);

  const viewFixtureNames = new Set(viewClassNames.map(name => lowerFirst(name)));

  const componentClassNames = Array.from(componentHierarchyMap.entries())
    .filter(([, deps]) => !deps.isView)
    .map(([name]) => name)
    .filter((name) => {
      const fixtureName = lowerFirst(name);
      if (reservedPlaywrightFixtureNames.has(fixtureName))
        return false;
      if (viewFixtureNames.has(fixtureName))
        return false;
      return true;
    })
    .sort((a, b) => a.localeCompare(b));

  const fixtureClassNames = [...viewClassNames, ...componentClassNames];
  const overrideCtorEntries = fixtureClassNames
    .map((name) => {
      const overrideFilePath = path.join(overridePomDirAbs, `${name}.ts`);
      if (!fs.existsSync(overrideFilePath))
        return null;

      return {
        className: name,
        localIdentifier: `${name}Override`,
        importSpecifier: stripExtension(toPosixRelativePath(fixtureOutDirAbs, overrideFilePath)),
      };
    })
    .filter((entry): entry is { className: string; localIdentifier: string; importSpecifier: string } => !!entry);
  const overrideCtorByClassName = new Map(overrideCtorEntries.map(entry => [entry.className, entry.localIdentifier]));

  const fixtureCtorExpression = (name: string) => overrideCtorByClassName.get(name) ?? `Pom.${name}`;
  const pageCtorEntries = viewClassNames.map(name => ({
    fixtureName: lowerFirst(name),
    ctorExpression: fixtureCtorExpression(name),
  }));
  const componentCtorEntries = componentClassNames.map(name => ({
    fixtureName: lowerFirst(name),
    ctorExpression: fixtureCtorExpression(name),
  }));

  // Fixture name -> what already owns it, so collision errors can name the source.
  const takenFixtureNames = new Map<string, string>([
    ...[...reservedPlaywrightFixtureNames, "pomSetup", "pomFactory", "pomDiagnosticsSetup"]
      .map(name => [name, "a built-in Playwright or vue-pom-generator fixture"] as const),
    ...fixtureClassNames.map(name => [lowerFirst(name), `the generated fixture for "${name}"`] as const),
  ]);
  const customCtorEntries = customPomFixtures.map((className, index) => {
    if (customPomFixtures.indexOf(className) !== index) {
      throw new VuePomGeneratorError(
        `Custom POM fixture class "${className}" is listed more than once in generation.playwright.customPoms.fixtures.\n`
        + "Remove the duplicate entry.",
      );
    }
    const filePath = path.join(customPomDirAbs, `${className}.ts`);
    if (!fs.existsSync(filePath)) {
      throw new VuePomGeneratorError(
        `Custom POM fixture class "${className}" was not found.\n`
        + `Expected file: ${filePath}\n`
        + `Add the file or remove "${className}" from generation.playwright.customPoms.fixtures.`,
      );
    }
    const fixtureName = lowerFirst(className);
    const existingOwner = takenFixtureNames.get(fixtureName);
    if (existingOwner) {
      throw new VuePomGeneratorError(
        `Custom POM fixture "${fixtureName}" (from "${className}") collides with ${existingOwner}.\n`
        + `Rename the class or remove it from generation.playwright.customPoms.fixtures.`,
      );
    }
    takenFixtureNames.set(fixtureName, `the custom POM fixture for "${className}"`);
    return {
      className,
      fixtureName,
      ctorExpression: `${className}Custom`,
      importSpecifier: stripExtension(toPosixRelativePath(fixtureOutDirAbs, filePath)),
    };
  });
  const hasCustomFixtures = customCtorEntries.length > 0;

  const fixturesContent = renderSourceFile(fixtureFileName, (sourceFile) => {
    sourceFile.addStatements("/** Generated Playwright fixtures (typed page objects). */");

    // NOTE: this file intentionally does NOT create or export a `test` runner.
    // Owning the `test` object is a project concern, not a code-generation concern:
    // projects need to attach their own global fixtures (console-error capture,
    // error-overlay detection, auth, ...) and there must be exactly one `test` that
    // specs import. Instead we export `withPomFixtures`, which attaches the generated
    // POM fixtures to whatever base `test` the project owns.
    addNamedImport(sourceFile, {
      moduleSpecifier: "@playwright/test",
      namedImports: ["expect"],
    });
    addNamedImport(sourceFile, {
      moduleSpecifier: "@playwright/test",
      isTypeOnly: true,
      namedImports: [
        { name: "Page", alias: "PwPage" },
        "PlaywrightTestArgs",
        "TestInfo",
        "TestType",
      ],
    });
    addNamedImport(sourceFile, {
      moduleSpecifier: diagnosticsImport,
      namedImports: ["installPomFailureDiagnostics"],
    });
    addNamedImport(sourceFile, {
      moduleSpecifier: diagnosticsImport,
      isTypeOnly: true,
      namedImports: ["PomFailureDiagnosticsOptions"],
    });
    sourceFile.addImportDeclaration({
      namespaceImport: "Pom",
      moduleSpecifier: pomImport,
    });
    addNamedImport(sourceFile, {
      moduleSpecifier: "./pom-manifest.g",
      namedImports: ["pomManifest"],
    });
    for (const entry of overrideCtorEntries) {
      addNamedImport(sourceFile, {
        moduleSpecifier: entry.importSpecifier,
        namedImports: [{ name: entry.className, alias: entry.localIdentifier }],
      });
    }
    for (const entry of customCtorEntries) {
      addNamedImport(sourceFile, {
        moduleSpecifier: entry.importSpecifier,
        namedImports: [{ name: entry.className, alias: entry.ctorExpression }],
      });
    }

    sourceFile.addInterface({
      isExported: true,
      name: "PlaywrightOptions",
      properties: [{
        name: "animation",
        type: "Pom.PlaywrightAnimationOptions",
      }, {
        name: "pomDiagnostics",
        type: "PomFailureDiagnosticsOptions",
      }],
    });
    sourceFile.addTypeAlias({
      isExported: true,
      name: "PomConstructor",
      typeParameters: [{ name: "T" }],
      type: "new (page: PwPage) => T",
    });
    sourceFile.addInterface({
      isExported: true,
      name: "PomFactory",
      methods: [{
        name: "create",
        typeParameters: [{ name: "T" }],
        parameters: [{ name: "ctor", type: "PomConstructor<T>" }],
        returnType: "T",
      }],
    });
    sourceFile.addTypeAlias({
      name: "PomSetupFixture",
      type: "{ pomSetup: void }",
    });
    sourceFile.addTypeAlias({
      name: "PomFactoryFixture",
      type: "{ pomFactory: PomFactory }",
    });
    sourceFile.addTypeAlias({
      name: "PomDiagnosticsSetupFixture",
      type: "{ pomDiagnosticsSetup: void }",
    });

    const addCtorMap = (name: string, entries: ReadonlyArray<{ fixtureName: string; ctorExpression: string }>) => {
      sourceFile.addVariableStatement({
        declarationKind: VariableDeclarationKind.Const,
        declarations: [{
          name,
          initializer: (writer) => {
            writer.write("{").newLine();
            writer.indent(() => {
              for (const entry of entries) {
                writer.writeLine(`${entry.fixtureName}: ${entry.ctorExpression},`);
              }
            });
            writer.write("} as const");
          },
        }],
      });
    };
    addCtorMap("pageCtors", pageCtorEntries);
    addCtorMap("componentCtors", componentCtorEntries);
    if (hasCustomFixtures)
      addCtorMap("customCtors", customCtorEntries);

    sourceFile.addTypeAlias({
      isExported: true,
      name: "GeneratedPageFixtures",
      type: "{ [K in keyof typeof pageCtors]: InstanceType<(typeof pageCtors)[K]> }",
    });
    sourceFile.addTypeAlias({
      isExported: true,
      name: "GeneratedComponentFixtures",
      type: "{ [K in keyof typeof componentCtors]: InstanceType<(typeof componentCtors)[K]> }",
    });
    if (hasCustomFixtures) {
      sourceFile.addTypeAlias({
        isExported: true,
        name: "CustomPomFixtures",
        type: "{ [K in keyof typeof customCtors]: InstanceType<(typeof customCtors)[K]> }",
      });
    }
    sourceFile.addTypeAlias({
      isExported: true,
      name: "PomFixtures",
      docs: [{
        description: "Every fixture contributed by the generator: the `animation` option, the internal\n"
          + "`pomSetup`/`pomFactory` fixtures, and one fixture per generated page/component POM"
          + (hasCustomFixtures ? "\nand per configured custom POM." : "."),
      }],
      type: "PlaywrightOptions & PomSetupFixture & PomFactoryFixture & PomDiagnosticsSetupFixture & GeneratedPageFixtures & GeneratedComponentFixtures"
        + (hasCustomFixtures ? " & CustomPomFixtures" : ""),
    });

    sourceFile.addFunction({
      name: "makePomFixture",
      typeParameters: [{ name: "T" }],
      parameters: [{ name: "Ctor", type: "PomConstructor<T>" }],
      statements: [
        "return async ({ page }: { page: PwPage }, use: (t: T) => Promise<void>) => {",
        "    await use(new Ctor(page));",
        "};",
      ],
    });
    sourceFile.addFunction({
      name: "createPomFixtures",
      typeParameters: [{ name: "TMap", constraint: "Record<string, PomConstructor<any>>" }],
      parameters: [{ name: "ctors", type: "TMap" }],
      statements: [
        "const out: Record<string, any> = {};",
        "for (const [key, Ctor] of Object.entries(ctors)) {",
        "    out[key] = makePomFixture(Ctor as PomConstructor<any>);",
        "}",
        "return out as any;",
      ],
    });

    sourceFile.addStatements([
      "/**",
      " * Attach the generated POM fixtures to a project-owned Playwright `test`.",
      " *",
      " * This generator deliberately does not export a `test` of its own. Projects should own",
      " * exactly one `test` object so project-wide fixtures (console-error capture, error-overlay",
      " * detection, auth, ...) are inherited by every spec. Compose it once in a project module:",
      " *",
      " *   const base = playwrightTest.extend({ ...project-wide fixtures... });",
      " *   export const test = withPomFixtures(base);",
      " *",
      " * Then have every spec import `test` from that module.",
      " */",
    ].join("\n"));
    sourceFile.addFunction({
      isExported: true,
      name: "withPomFixtures",
      typeParameters: [
        { name: "TTestArgs", constraint: "PlaywrightTestArgs" },
        { name: "TWorkerArgs", constraint: "object" },
      ],
      parameters: [{ name: "base", type: "TestType<TTestArgs, TWorkerArgs>" }],
      returnType: "TestType<TTestArgs & PomFixtures, TWorkerArgs>",
      statements: (writer) => {
        writer.write("return base.extend<PomFixtures>(");
        writer.block(() => {
          writer.writeLine("animation: [{");
          writer.indent(() => {
            writer.writeLine("enabled: false,");
            writer.writeLine('pointer: { durationMilliseconds: 250, transitionStyle: "ease-in-out", clickDelayMilliseconds: 0 },');
            writer.writeLine("keyboard: { typeDelayMilliseconds: 100 },");
          });
          writer.writeLine("}, { option: true }],");
          writer.writeLine(`pomDiagnostics: [{ captureBudgetMs: 5_000, testIdAttribute: ${JSON.stringify(options.testIdAttribute ?? "data-testid")} }, { option: true }],`);
          // The fixture callbacks are annotated explicitly rather than relying on
          // contextual typing: `base` is generic here, so TypeScript cannot resolve
          // Playwright's `Fixtures<...>` parameter types and the callbacks would
          // otherwise be implicitly `any` (an error under `noImplicitAny`).
          writer.writeLine("pomSetup: [async ({ animation }: PomFixtures, use: (r: void) => Promise<void>) => {");
          writer.indent(() => {
            writer.writeLine("Pom.setPlaywrightAnimationOptions(animation);");
            writer.writeLine("await use();");
          });
          writer.writeLine("}, { auto: true }],");
          writer.writeLine("pomDiagnosticsSetup: [async ({ page, pomDiagnostics }: { page: PwPage; pomDiagnostics: PomFailureDiagnosticsOptions }, use: (r: void) => Promise<void>, testInfo: TestInfo) => {");
          writer.indent(() => {
            writer.writeLine("const capture = installPomFailureDiagnostics(page, pomManifest, testInfo, pomDiagnostics);");
            writer.writeLine("try {");
            writer.indent(() => writer.writeLine("await use();"));
            writer.writeLine("} finally {");
            writer.indent(() => {
              writer.writeLine("if (testInfo.status !== undefined && testInfo.status !== testInfo.expectedStatus) {");
              writer.indent(() => writer.writeLine("await capture.capture().catch(() => undefined);"));
              writer.writeLine("}");
            });
            writer.writeLine("}");
          });
          writer.writeLine("}, { auto: true }],");
          writer.writeLine("pomFactory: async ({ page }: { page: PwPage }, use: (r: PomFactory) => Promise<void>) => {");
          writer.indent(() => {
            writer.writeLine("await use({");
            writer.indent(() => {
              writer.writeLine("create: <T>(ctor: PomConstructor<T>) => new ctor(page),");
            });
            writer.writeLine("});");
          });
          writer.writeLine("},");
          writer.writeLine("...createPomFixtures(pageCtors),");
          writer.writeLine("...createPomFixtures(componentCtors),");
          if (hasCustomFixtures)
            writer.writeLine("...createPomFixtures(customCtors),");
        });
        writer.write(") as TestType<TTestArgs & PomFixtures, TWorkerArgs>;");
      },
    });

    sourceFile.addExportDeclaration({
      namedExports: ["expect"],
    });
  }, {
    prefixText: buildFilePrefix({
      eslintDisableSortImports: true,
      commentLines: [
        "DO NOT MODIFY BY HAND",
        "",
        "This file is auto-generated by vue-pom-generator.",
        "Changes should be made in the generator/template, not in the generated output.",
      ],
    }),
  });

  const manifestFileName = "pom-manifest.g.ts";
  const manifestContent = generatePomManifestModule(
    componentHierarchyMap,
    options.elementMetadata,
    path.resolve(fixtureOutDirAbs, manifestFileName),
    options.renderCache,
  );
  const [diagnosticsRuntimeFile] = buildRuntimeGeneratedFilesFromSpecs([{
    absolutePath: resolvePluginAsset("../class-generation/diagnostics.ts"),
    description: "diagnostics.ts",
    outputPath: path.join(pomDirAbs, "_pom-runtime", "class-generation", "diagnostics.ts"),
  }]);
  if (!diagnosticsRuntimeFile) {
    throw new Error("[vue-pom-generator] Failed to generate the Playwright diagnostics runtime.");
  }

  return [
    {
      filePath: path.resolve(fixtureOutDirAbs, fixtureFileName),
      content: fixturesContent,
    },
    {
      filePath: path.resolve(fixtureOutDirAbs, manifestFileName),
      content: manifestContent,
    },
    ...(componentGraphRoutes
      ? [{
        filePath: path.resolve(fixtureOutDirAbs, "component-graph.json"),
        content: generateComponentGraphJson(componentHierarchyMap, componentGraphRoutes, root),
      }]
      : []),
    diagnosticsRuntimeFile,
  ];

  // No pomFixture is generated; goToSelf is emitted directly on each view POM.
}

function prepareViewObjectModelClass(
  componentName: string,
  dependencies: IComponentDependencies,
  componentHierarchyMap: Map<string, IComponentDependencies>,
  options: GenerateContentOptions = {},
) {
  const { isView, childrenComponentSet, usedComponentSet } = dependencies;
  const {
    customPomAttachments = [],
    testIdAttribute,
  } = options;

  const hasGeneratedPomSurface = (value: string, seen = new Set<string>()): boolean => {
    const resolvedRef = resolveTrackedComponentRef(value, componentHierarchyMap);
    if (!resolvedRef || seen.has(resolvedRef)) {
      return false;
    }

    const resolvedDependencies = componentHierarchyMap.get(resolvedRef);
    if (!resolvedDependencies) {
      return false;
    }

    if (
      resolvedDependencies.dataTestIdSet.size > 0
      || (resolvedDependencies.pomExtraMethods?.length ?? 0) > 0
      || (resolvedDependencies.generatedMethods?.size ?? 0) > 0
    ) {
      return true;
    }

    const nextSeen = new Set(seen);
    nextSeen.add(resolvedRef);
    const nestedRefs = resolvedDependencies.usedComponentSet?.size
      ? resolvedDependencies.usedComponentSet
      : resolvedDependencies.childrenComponentSet;
    return Array.from(nestedRefs).some(child => hasGeneratedPomSurface(child, nextSeen));
  };

  // Recursive component invocations cannot become eager child POM instances without
  // infinitely constructing themselves.
  const ownClassName = toPascalCaseLocal(componentName);
  const isSelfReference = (ref: string): boolean => {
    return toPascalCaseLocal(normalizeTrackedComponentRef(ref)) === ownClassName && ownClassName.length > 0;
  };

  const resolveComponentInstance = (spec: PomComponentInstanceSpec): ResolvedComponentInstance | null => {
    const componentRef = resolveTrackedComponentRef(spec.componentName, componentHierarchyMap);
    if (
      !componentRef
      || isSelfReference(componentRef)
      || !hasGeneratedPomSurface(componentRef, new Set([componentName]))
    ) {
      return null;
    }

    return {
      ...spec,
      componentRef,
      className: normalizeTrackedComponentRef(componentRef),
    };
  };

  const uniqueInstances = (
    instances: ResolvedComponentInstance[],
    ownerName: string,
  ): ResolvedComponentInstance[] => {
    const byPublicName = new Map<string, ResolvedComponentInstance>();
    for (const instance of instances) {
      const existing = byPublicName.get(instance.instanceName);
      if (!existing) {
        byPublicName.set(instance.instanceName, instance);
        continue;
      }

      const sameInvocationShape = existing.componentRef === instance.componentRef
        && JSON.stringify(existing.selector) === JSON.stringify(instance.selector)
        && JSON.stringify(existing.parameters) === JSON.stringify(instance.parameters);
      if (sameInvocationShape) {
        continue;
      }

      throw new VuePomGeneratorError(
        `Semantic component instance name ${JSON.stringify(instance.instanceName)} is ambiguous in ${ownerName}.\n`
        + `It refers to both <${existing.componentName}> and <${instance.componentName}>.\n\n`
        + "Fix: give the invocations distinct accessible names or distinct semantic model/options bindings.",
      );
    }
    return Array.from(byPublicName.values());
  };

  const allInvocationSpecs = dependencies.componentInstances ?? [];
  const directComponentInstances = uniqueInstances(
    allInvocationSpecs
      .filter(spec => !spec.suppliedSlot)
      .map(resolveComponentInstance)
      .filter((instance): instance is ResolvedComponentInstance => !!instance),
    componentName,
  );

  const projectedComponentInstances: ResolvedProjectedComponentInstance[] = [];
  for (const owner of directComponentInstances) {
    const ownerDependencies = componentHierarchyMap.get(owner.componentRef);
    if (!ownerDependencies?.slotOutlets?.length) {
      continue;
    }

    const suppliedBySlot = new Map<string, ResolvedComponentInstance[]>();
    for (const suppliedSpec of allInvocationSpecs) {
      if (suppliedSpec.suppliedSlot?.ownerSourceId !== owner.sourceId) {
        continue;
      }
      const supplied = resolveComponentInstance(suppliedSpec);
      if (!supplied) {
        continue;
      }
      const values = suppliedBySlot.get(suppliedSpec.suppliedSlot.name) ?? [];
      values.push(supplied);
      suppliedBySlot.set(suppliedSpec.suppliedSlot.name, values);
    }

    for (const [slotName, rawContents] of suppliedBySlot) {
      const outletTargetIds = new Set(
        ownerDependencies.slotOutlets
          .filter(outlet => outlet.name === slotName)
          .map(outlet => outlet.targetSourceId),
      );
      const targetInstances = uniqueInstances(
        (ownerDependencies.componentInstances ?? [])
          .filter(spec => outletTargetIds.has(spec.sourceId))
          .map(resolveComponentInstance)
          .filter((instance): instance is ResolvedComponentInstance => !!instance),
        `${owner.className} slot ${JSON.stringify(slotName)}`,
      );
      const contents = uniqueInstances(rawContents, `${componentName} slot ${JSON.stringify(slotName)}`);
      for (const target of targetInstances) {
        if (owner.parameters.length > 0) {
          throw new VuePomGeneratorError(
            `Cannot project slot ${JSON.stringify(slotName)} through keyed component instance ${owner.instanceName} in ${componentName}.\n`
            + "The owner and projected target require distinct key scopes, which cannot be represented by one unambiguous generated accessor.",
          );
        }
        const keyedContent = contents.find(content => content.parameters.length > 0);
        if (keyedContent) {
          throw new VuePomGeneratorError(
            `Cannot attach keyed slot content ${keyedContent.instanceName} as a property of ${target.instanceName} in ${componentName}.\n`
            + "Move the repetition to the receiving component boundary so the generator can expose it as a keyed accessor.",
          );
        }
        const existingProjection = projectedComponentInstances.find((projection) => {
          return projection.owner.sourceId === owner.sourceId
            && projection.target.instanceName === target.instanceName
            && projection.target.componentRef === target.componentRef
            && JSON.stringify(projection.target.selector) === JSON.stringify(target.selector);
        });
        if (existingProjection) {
          existingProjection.contents = uniqueInstances(
            [...existingProjection.contents, ...contents],
            `${componentName} projected ${target.instanceName}`,
          );
          continue;
        }
        projectedComponentInstances.push({ owner, target, contents });
      }
    }
  }

  const rawComponentRefsForInstances = usedComponentSet?.size
    ? usedComponentSet
    : childrenComponentSet;
  const componentRefsForInstances = new Set<string>();
  for (const instance of directComponentInstances) {
    if (!isSelfReference(instance.componentRef)) {
      componentRefsForInstances.add(instance.componentRef);
    }
  }
  for (const projection of projectedComponentInstances) {
    for (const instance of [projection.owner, projection.target, ...projection.contents]) {
      if (!isSelfReference(instance.componentRef)) {
        componentRefsForInstances.add(instance.componentRef);
      }
    }
  }

  const hasChildComponent = (needle: string) => {
    const normalizedNeedle = normalizeTrackedComponentRef(needle);
    for (const child of rawComponentRefsForInstances) {
      const resolvedChild = resolveTrackedComponentRef(child, componentHierarchyMap);
      if (normalizeTrackedComponentRef(child) === normalizedNeedle)
        return true;
      if (resolvedChild && normalizeTrackedComponentRef(resolvedChild) === normalizedNeedle)
        return true;
      if (resolvedChild) {
        const resolvedDeps = componentHierarchyMap.get(resolvedChild);
        if (resolvedDeps && path.parse(resolvedDeps.filePath).name === normalizedNeedle) {
          return true;
        }
      }
      if (child === `${needle}.vue`)
        return true;
    }
    return false;
  };

  const customPomClassIdentifierMap = options.customPomClassIdentifierMap ?? {};
  const customPomAvailableClassIdentifiers = options.customPomAvailableClassIdentifiers ?? new Set<string>();
  const customPomMethodSignaturesByClass = options.customPomMethodSignaturesByClass ?? new Map<string, CustomPomMethodSignatureMap>();

  const attachmentsForThisClass = customPomAttachments
    .filter((a) => {
      if (!Object.prototype.hasOwnProperty.call(customPomClassIdentifierMap, a.className))
        return false;

      const scope = a.attachTo ?? "views";
      const scopeMatchesBoth = scope === "both" || scope === "pagesAndComponents";
      const scopeOk = isView
        ? (scope === "views" || scopeMatchesBoth)
        : (scope === "components" || scopeMatchesBoth);
      if (!scopeOk)
        return false;
      return a.attachWhenUsesComponents.some(c => hasChildComponent(c));
    })
    .map(a => ({
      className: customPomClassIdentifierMap[a.className]!,
      propertyName: a.propertyName,
      flatten: a.flatten ?? false,
      methodSignatures: a.flatten
        ? (customPomMethodSignaturesByClass.get(a.className) ?? new Map<string, PomMethodSignature>())
        : new Map<string, PomMethodSignature>(),
    }));

  const widgetInstances = isView
    ? getWidgetInstancesForView(componentName, dependencies.dataTestIdSet, customPomAvailableClassIdentifiers)
    : [];

  const className = toPascalCaseLocal(componentName);
  const childInstancePropertyNames = [
    ...directComponentInstances.map(instance => instance.instanceName),
    ...projectedComponentInstances.map(projection => projection.target.instanceName),
  ];
  const duplicateChildInstanceName = childInstancePropertyNames.find((name, index) => {
    return childInstancePropertyNames.indexOf(name) !== index;
  });
  if (duplicateChildInstanceName) {
    throw new VuePomGeneratorError(
      `Semantic component instance ${JSON.stringify(duplicateChildInstanceName)} would be emitted more than once in ${componentName}.\n`
      + "Fix: give direct and slot-projected instances distinct accessible names or semantic bindings.",
    );
  }
  const blockedViewPassthroughMethodNames = new Set(
    attachmentsForThisClass
      .filter(a => a.flatten)
      .flatMap(a => Array.from(a.methodSignatures.keys())),
  );
  const reservedAttachmentPassthroughNames = new Set<string>([
    ...attachmentsForThisClass.map(a => a.propertyName),
    ...widgetInstances.map(w => w.propertyName),
    ...childInstancePropertyNames,
  ]);

  const members: TypeScriptClassMember[] = [];
  if (isView && (componentRefsForInstances.size > 0 || attachmentsForThisClass.length > 0 || widgetInstances.length > 0)) {
    members.push(...getComponentInstances(directComponentInstances, projectedComponentInstances, attachmentsForThisClass, widgetInstances));
  }
  if (!isView && (componentRefsForInstances.size > 0 || attachmentsForThisClass.length > 0)) {
    members.push(...getComponentInstances(directComponentInstances, projectedComponentInstances, attachmentsForThisClass));
  }
  // Every generated POM can be nested and therefore must accept the locator
  // passed by its parent's semantic component-instance accessor. Leaf POMs have
  // no child declarations, but omitting their constructor makes them inherit
  // BasePage's (page, BasePageOptions) signature and rejects (page, Locator).
  members.push(getConstructor(
    directComponentInstances,
    attachmentsForThisClass,
    isView ? widgetInstances : [],
    { testIdAttribute },
  ));

  members.push(
    ...getAttachmentPassthroughMethods(componentName, dependencies, attachmentsForThisClass, reservedAttachmentPassthroughNames),
  );

  if (isView && directComponentInstances.length === 1) {
    members.push(
      ...getViewPassthroughMethods(
        componentName,
        dependencies,
        directComponentInstances,
        componentHierarchyMap,
        blockedViewPassthroughMethodNames,
      ),
    );
  }

  if (isView && options.vueRouterFluentChaining) {
    const routeMeta = options.routeMetaByComponent?.[componentName] ?? null;
    members.push(...generateRouteProperty(routeMeta));
    members.push(...generateGoToMethod(className, routeMeta));
  }

  members.push(...generateMethodsContentForDependencies(componentName, dependencies));

  return {
    className,
    componentRefsForInstances,
    directComponentInstances,
    projectedComponentInstances,
    attachmentsForThisClass,
    widgetInstances,
    isView,
    members,
  };
}

function generateViewObjectModelContent(
  componentName: string,
  dependencies: IComponentDependencies,
  componentHierarchyMap: Map<string, IComponentDependencies>,
  _vueFilesPathMap: Map<string, string>,
  basePageClassPath: string,
  options: GenerateContentOptions = {},
) {
  const { filePath } = dependencies;
  const outputDir = options.outputDir ?? path.dirname(filePath);
  const prepared = prepareViewObjectModelClass(componentName, dependencies, componentHierarchyMap, options);
  const sourceRel = toPosixRelativePath(outputDir, filePath);
  const kind = prepared.isView ? "Page" : "Component";
  const doc = `/** ${kind} POM: ${componentName} (source: ${sourceRel}) */`;
  const projectRoot = options.projectRoot ?? process.cwd();
  const fromAbs = path.isAbsolute(outputDir) ? outputDir : path.resolve(projectRoot, outputDir);
  const toAbs = basePageClassPath
    ? (path.isAbsolute(basePageClassPath) ? basePageClassPath : path.resolve(projectRoot, basePageClassPath))
    : "";
  const basePageImport = path.relative(fromAbs, toAbs).replace(/\\/g, "/");
  const basePageImportNoExt = stripExtension(basePageImport).replace(/\\/g, "/");
  const basePageImportSpecifier = basePageImportNoExt.startsWith(".") ? basePageImportNoExt : `./${basePageImportNoExt}`;
  // Every generated POM constructor takes Playwright's full `Page` (not the narrowed `PwPage`)
  // and an optional root locator so any POM, including a leaf, can be nested safely:
  // `BasePage` widens `page` to the full `Page` for subclasses, so generated POMs construct
  // each other with `new Child(this.page)` where `this.page` is `Page`. Importing the
  // standard `Page` from `@playwright/test` keeps the narrowed types internal to the vendored
  // runtime — they never surface in generated output.
  const customPomImportSpecifiersByClass = options.customPomImportSpecifiersByClass ?? {};

  const customImports = Array.from(
    new Set([
      ...prepared.attachmentsForThisClass.map(attachment => attachment.className),
      ...prepared.widgetInstances.map(widget => widget.className),
    ]),
  )
    .reduce<Array<{ moduleSpecifier: string; name: string; alias?: string }>>((imports, localIdentifier) => {
      const specifier = Object.values(customPomImportSpecifiersByClass)
        .find(spec => spec.localIdentifier === localIdentifier);
      if (!specifier) {
        return imports;
      }

      imports.push({
        moduleSpecifier: stripExtension(toPosixRelativePath(fromAbs, specifier.absolutePath)),
        name: specifier.exportName,
        alias: specifier.localIdentifier !== specifier.exportName ? specifier.localIdentifier : undefined,
      });
      return imports;
    }, [])
    .sort((a, b) => (a.alias ?? a.name).localeCompare(b.alias ?? b.name));

  const generatedImports: Array<{ className: string; moduleSpecifier: string }> = [];
  const importedGeneratedClasses = new Set<string>();
  const generatedTsFilePathByComponent = options.generatedTsFilePathByComponent;

  const addGeneratedImport = (className: string) => {
    if (!generatedTsFilePathByComponent || importedGeneratedClasses.has(className) || className === componentName) {
      return;
    }
    const generatedFilePath = generatedTsFilePathByComponent.get(className);
    if (!generatedFilePath) {
      return;
    }

    generatedImports.push({
      className,
      moduleSpecifier: stripExtension(toPosixRelativePath(fromAbs, generatedFilePath)),
    });
    importedGeneratedClasses.add(className);
  };

  for (const child of prepared.componentRefsForInstances) {
    const childName = child.endsWith(".vue") ? child.slice(0, -4) : child;
    addGeneratedImport(childName);
  }

  const targetClassNames = Array.from(
    new Set(
      Array.from(dependencies.dataTestIdSet ?? [])
        .map(entry => entry.targetPageObjectModelClass)
        .filter((target): target is string => typeof target === "string" && target.length > 0),
    ),
  ).sort((a, b) => a.localeCompare(b));

  for (const targetClassName of targetClassNames) {
    addGeneratedImport(targetClassName);
  }

  generatedImports.sort((a, b) => a.className.localeCompare(b.className));

  const prefixText = `${buildFilePrefix({ eslintDisableSortImports: true })}${doc}\n`;
  return renderStructuredSourceFile(path.join(outputDir, `${componentName}.g.ts`), {
    statements: [{
      kind: StructureKind.ImportDeclaration,
      moduleSpecifier: "@playwright/test",
      isTypeOnly: true,
      namedImports: [
        { name: "Locator", alias: "PwLocator" },
        { name: "Page", alias: "PwPage" },
      ],
    }, {
      kind: StructureKind.ImportDeclaration,
      moduleSpecifier: basePageImportSpecifier,
      namedImports: ["BasePage", "Fluent"],
    }, ...customImports.map(customImport => ({
      kind: StructureKind.ImportDeclaration as const,
      moduleSpecifier: customImport.moduleSpecifier,
      namedImports: [{ name: customImport.name, alias: customImport.alias }],
    })), ...generatedImports.map(generatedImport => ({
      kind: StructureKind.ImportDeclaration as const,
      moduleSpecifier: generatedImport.moduleSpecifier,
      namedImports: [generatedImport.className],
    })), createClassDeclaration({
      name: prepared.className,
      isExported: true,
      extends: "BasePage",
    }, prepared.members)],
  }, { prefixText, cache: options.renderCache });
}

function getViewPassthroughMethods(
  viewName: string,
  viewDependencies: IComponentDependencies,
  componentInstances: ResolvedComponentInstance[],
  componentHierarchyMap: Map<string, IComponentDependencies>,
  blockedMethodNames: Set<string> = new Set(),
) {
  const existingOnView = viewDependencies.generatedMethods ?? new Map<string, PomMethodSignature | null>();

  // methodName -> candidates
  const methodToChildren = new Map<string, Array<{ childProp: string; signature: PomMethodSignature }>>();

  for (const instance of componentInstances) {
    const childDeps = componentHierarchyMap.get(instance.componentRef);
    if (!childDeps || !childDeps.dataTestIdSet?.size)
      continue;

    const methods = childDeps.generatedMethods;
    if (!methods)
      continue;

    // Property name matches how we emit instance fields (strip .vue if present).
    const childProp = instance.instanceName;

    for (const [name, sig] of methods.entries()) {
      if (!sig)
        continue; // ambiguous on the child itself

      // If the view already has this method name, never generate a pass-through.
      if (existingOnView.has(name) || blockedMethodNames.has(name))
        continue;

      const list = methodToChildren.get(name) ?? [];
      list.push({ childProp, signature: sig });
      methodToChildren.set(name, list);
    }
  }

  const sorted = Array.from(methodToChildren.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  const passthroughs = sorted.filter(([, candidates]) => candidates.length === 1);
  if (!passthroughs.length) {
    return [];
  }

  return passthroughs.map(([methodName, candidates]) => {
    const { childProp, signature } = candidates[0];
    const callArgs = getPomParameterArgumentNames(signature.parameters).join(", ");
    return createClassMethod({
      name: methodName,
      isAsync: true,
      parameters: toTypeScriptPomParameterStructures(signature.parameters),
      statements: [
        `return await this.${childProp}.${methodName}(${callArgs});`,
      ],
    });
  });
}

function getAttachmentPassthroughMethods(
  ownerName: string,
  ownerDependencies: IComponentDependencies,
  attachmentsForThisClass: ResolvedCustomPomAttachment[],
  reservedMemberNames: Set<string>,
) {
  if (!attachmentsForThisClass.some(a => a.flatten && a.methodSignatures.size > 0)) {
    return [];
  }

  const existingOnClass = ownerDependencies.generatedMethods ?? new Map<string, PomMethodSignature | null>();
  const methodToAttachments = new Map<string, Array<{ propertyName: string; signature: PomMethodSignature }>>();

  for (const attachment of attachmentsForThisClass) {
    if (!attachment.flatten) {
      continue;
    }

    for (const [methodName, signature] of attachment.methodSignatures.entries()) {
      if (methodName === "constructor" || existingOnClass.has(methodName) || reservedMemberNames.has(methodName)) {
        continue;
      }

      const list = methodToAttachments.get(methodName) ?? [];
      list.push({
        propertyName: attachment.propertyName,
        signature,
      });
      methodToAttachments.set(methodName, list);
    }
  }

  const sorted = Array.from(methodToAttachments.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  const passthroughs = sorted.filter(([, candidates]) => candidates.length === 1);
  if (!passthroughs.length) {
    return [];
  }

  return passthroughs.map(([methodName, candidates]) => {
    const { propertyName, signature } = candidates[0];
    const callArgs = getPomParameterArgumentNames(signature.parameters).join(", ");
    const invocation = callArgs
      ? `this.${propertyName}.${methodName}(${callArgs})`
      : `this.${propertyName}.${methodName}()`;
    return createClassMethod({
      name: methodName,
      parameters: toTypeScriptPomParameterStructures(signature.parameters),
      statements: [
        `return ${invocation};`,
      ],
    });
  });
}

function sliceNodeSource(source: string, node: { start?: number | null; end?: number | null }): string | null {
  if (node.start == null || node.end == null) {
    return null;
  }

  const snippet = source.slice(node.start, node.end).trim();
  return snippet.length ? snippet : null;
}

function getTypeAnnotationSource(
  source: string,
  node: { typeAnnotation?: object | null },
): string | undefined {
  const rawTypeAnnotation = node.typeAnnotation;
  if (!rawTypeAnnotation || typeof rawTypeAnnotation !== "object" || !("type" in rawTypeAnnotation) || rawTypeAnnotation.type !== "TSTypeAnnotation" || !("typeAnnotation" in rawTypeAnnotation)) {
    return undefined;
  }

  const typeAnnotation = rawTypeAnnotation.typeAnnotation;
  return typeAnnotation && typeof typeAnnotation === "object"
    ? sliceNodeSource(source, typeAnnotation as { start?: number | null; end?: number | null }) ?? undefined
    : undefined;
}

function getCustomPomParameterSpec(source: string, param: ClassMethod["params"][number]): PomParameterSpec | null {
  if (param.type === "Identifier") {
    return createPomParameterSpec(param.name, getTypeAnnotationSource(source, param), {
      hasQuestionToken: !!param.optional,
    });
  }

  if (param.type === "AssignmentPattern") {
    if (param.left.type !== "Identifier") {
      return null;
    }

    const initializer = sliceNodeSource(source, param.right);
    if (!initializer) {
      return null;
    }

    return createPomParameterSpec(param.left.name, getTypeAnnotationSource(source, param.left), {
      initializer,
      hasQuestionToken: !!param.left.optional,
    });
  }

  if (param.type === "RestElement") {
    if (param.argument.type !== "Identifier") {
      return null;
    }

    const typeExpression = getTypeAnnotationSource(
      source,
      param,
    ) ?? getTypeAnnotationSource(source, param.argument);

    return createPomParameterSpec(param.argument.name, typeExpression, {
      isRestParameter: true,
    });
  }

  return null;
}

function extractCustomPomMethodSignatures(source: string, exportName: string): CustomPomMethodSignatureMap {
  const signatures: CustomPomMethodSignatureMap = new Map();

  let ast: ReturnType<typeof parse>;
  try {
    ast = parse(source, {
      sourceType: "module",
      plugins: ["typescript", "jsx"],
    });
  }
  catch {
    return signatures;
  }

  for (const statement of ast.program.body) {
    if (statement.type !== "ExportNamedDeclaration" || !statement.declaration || statement.declaration.type !== "ClassDeclaration") {
      continue;
    }

    const declaration = statement.declaration;
    if (declaration.id?.name !== exportName) {
      continue;
    }

    for (const member of declaration.body.body) {
      if (member.type !== "ClassMethod" || member.kind !== "method" || member.static || member.computed) {
        continue;
      }

      if (member.accessibility === "private" || member.accessibility === "protected") {
        continue;
      }

      if (member.key.type !== "Identifier") {
        continue;
      }

      const parameters: PomParameterSpec[] = [];
      let supported = true;

      member.params.forEach((param) => {
        if (!supported) {
          return;
        }

        const parameter = getCustomPomParameterSpec(source, param);
        if (!parameter) {
          supported = false;
          return;
        }

        parameters.push(parameter);
      });

      if (!supported) {
        continue;
      }

      signatures.set(member.key.name, createPomMethodSignature(parameters));
    }
  }

  return signatures;
}

function ensureDir(dir: string) {
  const normalized = dir.replace(/\\/g, "/");
  if (!fs.existsSync(normalized)) {
    fs.mkdirSync(normalized, { recursive: true });
  }
  return normalized;
}

function resolvePluginAsset(relative: string): string {
  try {
    return fileURLToPath(new URL(relative, import.meta.url));
  }
  catch {
    return path.resolve(__dirname, relative);
  }
}

function readTextAsset(absPath: string, description: string): string {
  try {
    return fs.readFileSync(absPath, "utf8");
  }
  catch {
    throw new VuePomGeneratorError(`Failed to read ${description} at ${absPath}`);
  }
}

function getDefaultStubMembers(): TypeScriptClassMember[] {
  return [
    createClassConstructor({
      parameters: [{ name: "page", type: "PwPage" }],
      statements: [
        "super(page);",
      ],
    }),
  ];
}

function renderSplitStubPomContent(options: {
  filePath: string;
  renderCache?: TypeScriptRenderCache;
  className: string;
  basePageImportSpecifier: string;
  childImports: Array<{ className: string; importPath: string }>;
  members: TypeScriptClassMember[];
}): string {
  const prefixText = buildFilePrefix({
    eslintDisableSortImports: true,
    commentLines: [
      `Stub POM: ${options.className}`,
      "DO NOT MODIFY BY HAND",
      "",
      "This file is auto-generated by vue-pom-generator.",
      "Changes should be made in the generator/template, not in the generated output.",
    ],
  });

  return renderStructuredSourceFile(options.filePath, {
    // Stub ctors take Playwright's full `Page` (aliased `PwPage`), matching non-stub generated
    // POMs — stubs are constructed with `new Stub(this.page)` where `this.page` is `Page`.
    statements: [{
      kind: StructureKind.ImportDeclaration,
      moduleSpecifier: "@playwright/test",
      isTypeOnly: true,
      namedImports: [{ name: "Page", alias: "PwPage" }],
    }, {
      kind: StructureKind.ImportDeclaration,
      moduleSpecifier: options.basePageImportSpecifier,
      namedImports: ["BasePage"],
    }, ...options.childImports.map(childImport => ({
      kind: StructureKind.ImportDeclaration as const,
      moduleSpecifier: childImport.importPath,
      namedImports: [childImport.className],
    })), createClassDeclaration({
      name: options.className,
      isExported: true,
      extends: "BasePage",
      leadingTrivia: buildCommentBlock([
        "Stub POM generated because it is referenced as a navigation target but",
        "did not have any generated test ids in this build.",
      ]),
    }, options.members)],
  }, { prefixText, cache: options.renderCache });
}

function getChildImportSpecifiers(
  outputDir: string,
  childClassNames: string[],
  generatedTsFilePathByComponent: Map<string, string>,
): Array<{ className: string; importPath: string }> {
  return childClassNames
    .map((childClassName) => {
      const childFilePath = generatedTsFilePathByComponent.get(childClassName);
      if (!childFilePath) {
        return null;
      }
      return {
        className: childClassName,
        importPath: stripExtension(toPosixRelativePath(outputDir, childFilePath)),
      };
    })
    .filter((entry): entry is { className: string; importPath: string } => !!entry)
    .sort((a, b) => a.className.localeCompare(b.className));
}

interface RuntimeGeneratedAssetSpec {
  absolutePath: string;
  description: string;
  outputPath: string;
}

function getRuntimeGeneratedAssetSpecs(baseDir: string, basePageClassPath: string): RuntimeGeneratedAssetSpec[] {
  const runtimeDirAbs = path.join(baseDir, "_pom-runtime");
  const runtimeClassGenAbs = path.join(runtimeDirAbs, "class-generation");
  const runtimeClassGenSourceDir = resolvePluginAsset("../class-generation");
  const runtimeClassGenFiles = fs.readdirSync(runtimeClassGenSourceDir)
    .filter(file => file.endsWith(".ts"))
    .filter(file => !["base-page.ts", "diagnostics.ts", "index.ts", "vue-test-utils-pom.ts"].includes(file))
    .sort((left, right) => left.localeCompare(right));

  return [
    {
      absolutePath: resolvePluginAsset("../click-instrumentation.ts"),
      description: "click-instrumentation.ts",
      outputPath: path.join(runtimeDirAbs, "click-instrumentation.ts"),
    },
    ...runtimeClassGenFiles.map(file => ({
      absolutePath: path.join(runtimeClassGenSourceDir, file),
      description: file,
      outputPath: path.join(runtimeClassGenAbs, file),
    })),
    {
      absolutePath: basePageClassPath,
      description: "base-page.ts",
      outputPath: path.join(runtimeClassGenAbs, "base-page.ts"),
    },
  ];
}

function buildRuntimeGeneratedFiles(baseDir: string, basePageClassPath: string): GeneratedFileOutput[] {
  return buildRuntimeGeneratedFilesFromSpecs(getRuntimeGeneratedAssetSpecs(baseDir, basePageClassPath));
}

function buildRuntimeGeneratedFilesFromSpecs(assetSpecs: RuntimeGeneratedAssetSpec[]): GeneratedFileOutput[] {
  return assetSpecs.map(spec => ({
    filePath: spec.outputPath,
    content: readTextAsset(spec.absolutePath, spec.description),
  }));
}

function resolveCustomPomImportResolution(
  generatedClassNames: Set<string>,
  projectRoot: string,
  options: {
    customPomDir?: GenerateFilesOptions["customPomDir"];
    requireCustomPomDir?: GenerateFilesOptions["requireCustomPomDir"];
    customPomImportAliases?: GenerateFilesOptions["customPomImportAliases"];
    customPomImportNameCollisionBehavior?: GenerateFilesOptions["customPomImportNameCollisionBehavior"];
  } = {},
): CustomPomImportResolution {
  const importAliases: Record<string, string> = {
    Toggle: "ToggleWidget",
    Checkbox: "CheckboxWidget",
    ...(options.customPomImportAliases),
  };
  const importCollisionBehavior = options.customPomImportNameCollisionBehavior ?? "error";

  const reservedIdentifiers = new Set<string>([
    "PwLocator",
    "PwPage",
    "BasePage",
    "Fluent",
    ...generatedClassNames,
  ]);
  const usedImportIdentifiers = new Set<string>();
  const classIdentifierMap: Record<string, string> = {};
  const methodSignaturesByClass = new Map<string, CustomPomMethodSignatureMap>();
  const importSpecifiersByClass: Record<string, ResolvedCustomPomImportSpecifier> = {};

  const ensureUniqueIdentifier = (base: string) => {
    let candidate = base;
    let i = 2;
    while (reservedIdentifiers.has(candidate) || usedImportIdentifiers.has(candidate)) {
      candidate = `${base}${i}`;
      i++;
    }
    usedImportIdentifiers.add(candidate);
    return candidate;
  };

  const customDirRelOrAbs = options.customPomDir ?? "tests/playwright/pom/custom";
  const customDirAbs = path.isAbsolute(customDirRelOrAbs)
    ? customDirRelOrAbs
    : path.resolve(projectRoot, customDirRelOrAbs);

  if (!fs.existsSync(customDirAbs)) {
    if (options.requireCustomPomDir) {
      throw createMissingCustomPomDirectoryError(customDirRelOrAbs, customDirAbs);
    }
    return {
      classIdentifierMap,
      methodSignaturesByClass,
      availableClassIdentifiers: new Set<string>(),
      importSpecifiersByClass,
    };
  }

  const files = fs.readdirSync(customDirAbs)
    .filter(f => f.endsWith(".ts"))
    .sort((a, b) => a.localeCompare(b));

  for (const file of files) {
    const exportName = file.replace(/\.ts$/i, "");
    const requested = importAliases[exportName] ?? exportName;
    const collidesWithGeneratedClass = generatedClassNames.has(requested);
    const explicitAliasProvided = Object.prototype.hasOwnProperty.call(importAliases, exportName);

    if (collidesWithGeneratedClass && importCollisionBehavior === "error") {
      throw createCustomPomImportCollisionError(exportName, requested);
    }

    let localIdentifier = requested;
    if (collidesWithGeneratedClass && importCollisionBehavior === "alias") {
      const aliasBase = explicitAliasProvided ? requested : `${exportName}Custom`;
      localIdentifier = ensureUniqueIdentifier(aliasBase);
    }
    else {
      localIdentifier = ensureUniqueIdentifier(requested);
    }

    const customFileAbs = path.join(customDirAbs, file);
    classIdentifierMap[exportName] = localIdentifier;
    importSpecifiersByClass[exportName] = {
      exportName,
      localIdentifier,
      absolutePath: customFileAbs,
    };

    const customPomMethodSignatures = extractCustomPomMethodSignatures(fs.readFileSync(customFileAbs, "utf8"), exportName);
    if (customPomMethodSignatures.size > 0) {
      methodSignaturesByClass.set(exportName, customPomMethodSignatures);
    }
  }

  return {
    classIdentifierMap,
    methodSignaturesByClass,
    availableClassIdentifiers: new Set(Object.values(classIdentifierMap)),
    importSpecifiersByClass,
  };
}

function assertCustomPomAttachmentsResolved(
  attachments: readonly CustomPomAttachment[],
  classIdentifierMap: Record<string, string>,
  configuredDir: string,
): void {
  const missingClassNames = Array.from(new Set(
    attachments
      .map(attachment => attachment.className)
      .filter(className => !Object.prototype.hasOwnProperty.call(classIdentifierMap, className)),
  )).sort((left, right) => left.localeCompare(right));
  if (missingClassNames.length > 0) {
    throw createMissingCustomPomAttachmentClassError(missingClassNames, configuredDir);
  }
}

function getComposedStubBody(
  targetClassName: string,
  availableClassNames: Set<string>,
  depsByClassName: Map<string, IComponentDependencies>,
  vueFilesPathMap: Map<string, string>,
  projectRoot: string,
) {
  const filePath = resolveVueSourcePath(targetClassName, vueFilesPathMap, projectRoot);
  if (!filePath)
    return undefined;

  let source = "";
  try {
    source = fs.readFileSync(filePath, "utf8");
  }
  catch {
    return undefined;
  }

  const tags = getComponentClassNamesFromVueSource(source);
  const childClassNames = Array.from(
    new Set(
      tags
        .filter(name => availableClassNames.has(name))
        .filter(name => name !== targetClassName),
    ),
  ).sort((a, b) => a.localeCompare(b));

  if (!childClassNames.length)
    return undefined;

  const methodToChildren = new Map<string, Array<{ child: string; signature: PomMethodSignature }>>();
  for (const child of childClassNames) {
    const childDeps = depsByClassName.get(child);
    const methods = childDeps?.generatedMethods;
    if (!methods)
      continue;

    for (const [name, sig] of methods.entries()) {
      if (!sig)
        continue;
      const list = methodToChildren.get(name) ?? [];
      list.push({ child, signature: sig });
      methodToChildren.set(name, list);
    }
  }

  const passthroughMembers: TypeScriptClassMember[] = [];
  for (const [methodName, candidatesForMethod] of methodToChildren.entries()) {
    if (candidatesForMethod.length !== 1 || methodName === "constructor")
      continue;

    const { child, signature } = candidatesForMethod[0];
    const callArgs = getPomParameterArgumentNames(signature.parameters).join(", ");

    passthroughMembers.push(createClassMethod({
      name: methodName,
      isAsync: true,
      parameters: toTypeScriptPomParameterStructures(signature.parameters),
      statements: [
        `return await this.${child}.${methodName}(${callArgs});`,
      ],
    }));
  }

  return {
    childClassNames,
    members: [
      ...childClassNames.map(childClassName =>
        createClassProperty({
          name: childClassName,
          type: childClassName,
        })),
      createClassConstructor({
        parameters: [{ name: "page", type: "PwPage" }],
        statements: (writer) => {
          writer.writeLine("super(page);");
          for (const childClassName of childClassNames) {
            writer.writeLine(`this.${childClassName} = new ${childClassName}(page);`);
          }
        },
      }),
      ...passthroughMembers,
    ],
  };
}

async function generateAggregatedFiles(
  componentHierarchyMap: Map<string, IComponentDependencies>,
  vueFilesPathMap: Map<string, string>,
  basePageClassPath: string,
  outDir: string,
  options: {
    renderCache?: TypeScriptRenderCache;
    customPomAttachments?: GenerateFilesOptions["customPomAttachments"];
    projectRoot?: GenerateFilesOptions["projectRoot"];
    customPomDir?: GenerateFilesOptions["customPomDir"];
    requireCustomPomDir?: GenerateFilesOptions["requireCustomPomDir"];
    customPomImportAliases?: GenerateFilesOptions["customPomImportAliases"];
    customPomImportNameCollisionBehavior?: GenerateFilesOptions["customPomImportNameCollisionBehavior"];
    testIdAttribute?: GenerateFilesOptions["testIdAttribute"];
    generateFixtures?: GenerateFilesOptions["generateFixtures"];
    routeMetaByComponent?: Record<string, RouteMeta>;
    vueRouterFluentChaining?: boolean;
  } = {},
): Promise<GeneratedFileOutput[]> {
  const projectRoot = options.projectRoot ?? process.cwd();
  const entries = Array.from(componentHierarchyMap.entries())
    .sort((a, b) => a[0].localeCompare(b[0]));

  const views = entries.filter(([, d]) => d.isView);
  const components = entries.filter(([, d]) => !d.isView);

  const makeAggregatedContent = (
    outputDir: string,
    items: Array<[string, IComponentDependencies]>,
  ) => {
    const imports: string[] = [];
    const generatedClassNames = new Set(items.map(([name]) => name));

    if (!basePageClassPath) {
      throw new Error("basePageClassPath is required for aggregated generation");
    }

    // Aggregate mode goal: consolidate all generated POM classes into one file.
    // Instead of inlining BasePage/Pointer/Callout helpers and stripping imports via regex, we
    // emit/copy those dependencies into the output folder and import them normally.
    //
    // This keeps output deterministic and avoids fragile source rewriting.
    const runtimeDirRel = "./_pom-runtime";
    const runtimeClassGenRel = `${runtimeDirRel}/class-generation`;

    imports.push(`import type { PwLocator, PwPage } from "${runtimeClassGenRel}/playwright-types";`);
    imports.push(`import { BasePage } from "${runtimeClassGenRel}/base-page";`);
    imports.push(`import type { Fluent } from "${runtimeClassGenRel}/base-page";`);
    imports.push(`export * from "${runtimeDirRel}/click-instrumentation";`);
    imports.push(`export * from "${runtimeClassGenRel}/playwright-types";`);
    imports.push(`export * from "${runtimeClassGenRel}/callout";`);
    imports.push(`export * from "${runtimeClassGenRel}/pointer";`);
    imports.push(`export * from "${runtimeClassGenRel}/base-page";`);

    const customPomImportResolution = resolveCustomPomImportResolution(generatedClassNames, projectRoot, {
      customPomDir: options.customPomDir,
      requireCustomPomDir: options.requireCustomPomDir,
      customPomImportAliases: options.customPomImportAliases,
      customPomImportNameCollisionBehavior: options.customPomImportNameCollisionBehavior,
    });
    assertCustomPomAttachmentsResolved(
      options.customPomAttachments ?? [],
      customPomImportResolution.classIdentifierMap,
      options.customPomDir ?? "tests/playwright/pom/custom",
    );
    const customPomClassIdentifierMap = customPomImportResolution.classIdentifierMap;
    const customPomMethodSignaturesByClass = customPomImportResolution.methodSignaturesByClass;
    const customPomAvailableClassIdentifiers = customPomImportResolution.availableClassIdentifiers;

    for (const importSpecifier of Object.values(customPomImportResolution.importSpecifiersByClass).sort((left, right) => left.exportName.localeCompare(right.exportName))) {
      const importPath = stripExtension(toPosixRelativePath(outputDir, importSpecifier.absolutePath));
      if (importSpecifier.localIdentifier !== importSpecifier.exportName) {
        imports.push(`import { ${importSpecifier.exportName} as ${importSpecifier.localIdentifier} } from "${importPath}";`);
        continue;
      }
      imports.push(`import { ${importSpecifier.exportName} } from "${importPath}";`);
    }

    // Collect any navigation return types referenced by generated methods so we can emit
    // stub classes when the destination view has no generated test ids (and therefore no
    // corresponding POM class in this file).
    const referencedTargets = new Set<string>();
    for (const [, deps] of items) {
      for (const dt of deps.dataTestIdSet) {
        if (dt.targetPageObjectModelClass) {
          referencedTargets.add(dt.targetPageObjectModelClass);
        }
      }
    }

    const stubTargets = Array.from(referencedTargets)
      .filter(t => !generatedClassNames.has(t))
      .sort((a, b) => a.localeCompare(b));

    const availableClassNames = new Set<string>([...generatedClassNames, ...stubTargets]);

    const depsByClassName = new Map<string, IComponentDependencies>(entries);

    const stubs = stubTargets.map(t =>
      (() => {
        const composed = getComposedStubBody(t, availableClassNames, depsByClassName, vueFilesPathMap, projectRoot);
        return {
          className: t,
          members: composed?.members ?? getDefaultStubMembers(),
          isStub: true as const,
        };
      })(),
    );

    const classes = items.map(([name, deps]) => {
      const prepared = prepareViewObjectModelClass(name, deps, componentHierarchyMap, {
        outputDir,
        outputStructure: "aggregated",
        customPomAttachments: options.customPomAttachments ?? [],
        customPomClassIdentifierMap,
        customPomAvailableClassIdentifiers,
        customPomMethodSignaturesByClass,
        testIdAttribute: options.testIdAttribute,
        vueRouterFluentChaining: options.vueRouterFluentChaining,
        routeMetaByComponent: options.routeMetaByComponent,
      });
      const sourceRel = toPosixRelativePath(outputDir, deps.filePath);
      const kind = deps.isView ? "Page" : "Component";
      return {
        className: prepared.className,
        doc: `/** ${kind} POM: ${name} (source: ${sourceRel}) */`,
        members: prepared.members,
        isStub: false as const,
      };
    });

    const prefixText = buildFilePrefix({
      referenceLib: "es2015",
      eslintDisableSortImports: true,
      commentLines: [
        "Aggregated generated POMs",
        "DO NOT MODIFY BY HAND",
        "",
        "This file is auto-generated by vue-pom-generator.",
        "Changes should be made in the generator/template, not in the generated output.",
      ],
    });

    return renderStructuredSourceFile(path.join(outputDir, "page-object-models.g.ts"), {
      statements: [
        ...imports,
        ...[...classes, ...stubs].map(entry => createClassDeclaration({
          name: entry.className,
          isExported: true,
          extends: "BasePage",
          leadingTrivia: entry.isStub
            ? buildCommentBlock([
                "Stub POM generated because it is referenced as a navigation target but",
                "did not have any generated test ids in this build.",
              ])
            : `${entry.doc}\n`,
        }, entry.members)),
      ],
    }, { prefixText, cache: options.renderCache });
  };

  const base = ensureDir(outDir);
  const outputFile = path.join(base, "page-object-models.g.ts");
  const content = makeAggregatedContent(path.dirname(outputFile), [...views, ...components]);

  const indexFile = path.join(base, "index.ts");
  const indexContent = renderStructuredSourceFile(indexFile, {
    statements: [{ kind: StructureKind.ExportDeclaration, moduleSpecifier: "./page-object-models.g" }],
  }, {
    cache: options.renderCache,
    prefixText: buildFilePrefix({
      eslintDisableSortImports: true,
      commentLines: [
        "POM exports",
        "DO NOT MODIFY BY HAND",
        "",
        "This file is auto-generated by vue-pom-generator.",
        "Changes should be made in the generator/template, not in the generated output.",
      ],
    }),
  });
  const runtimeFiles = buildRuntimeGeneratedFiles(base, basePageClassPath);

  return [
    { filePath: outputFile, content },
    { filePath: indexFile, content: indexContent },
    ...runtimeFiles,
  ];
}

function lowerFirst(value: string): string {
  if (!value)
    return value;
  return value.charAt(0).toLowerCase() + value.slice(1);
}

function toPascalCaseLocal(str: string): string {
  const cleaned = (str ?? "")
    .replace(/\$\{[^}]*\}/g, " ")
    .replace(/[^a-z0-9]+/gi, " ")
    .trim();

  if (!cleaned)
    return "";

  return cleaned
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => {
      const preserveInternalCaps = /[a-z][A-Z]/.test(word);
      return preserveInternalCaps
        ? upperFirst(word)
        : upperFirst(word.toLowerCase());
    })
    .join("");
}

interface WidgetInstance {
  className: "ToggleWidget" | "CheckboxWidget";
  propertyName: string;
  testId: string;
}

function getWidgetInstancesForView(
  componentName: string,
  dataTestIdSet: Set<IDataTestId>,
  availableClassIdentifiers: Set<string>,
): WidgetInstance[] {
  const out: WidgetInstance[] = [];
  const usedPropNames = new Set<string>();

  const ensureUnique = (base: string) => {
    let candidate = base;
    let i = 2;
    while (usedPropNames.has(candidate)) {
      candidate = `${base}${i}`;
      i++;
    }
    usedPropNames.add(candidate);
    return candidate;
  };

  for (const dt of dataTestIdSet) {
    const raw = dt.selectorValue.formatted;

    // Skip parameterized test ids; instance fields can't represent those ergonomically.
    if (isParameterizedPomPattern(dt.selectorValue.patternKind)) {
      continue;
    }

    const toggleSuffix = "-toggle";
    const checkboxSuffix = "-checkbox";

    let className: WidgetInstance["className"] | null = null;
    let stem = "";

    if (raw.endsWith(toggleSuffix)) {
      className = "ToggleWidget";
      stem = raw.slice(0, -toggleSuffix.length);
    }
    else if (raw.endsWith(checkboxSuffix)) {
      className = "CheckboxWidget";
      stem = raw.slice(0, -checkboxSuffix.length);
    }
    else {
      continue;
    }

    if (!availableClassIdentifiers.has(className)) {
      continue;
    }

    // Prefer stripping the view prefix (e.g. PreferencesPage-) for cleaner member names.
    const viewPrefix = `${componentName}-`;
    const descriptorRaw = stem.startsWith(viewPrefix) ? stem.slice(viewPrefix.length) : stem;
    const descriptorPascal = toPascalCaseLocal(descriptorRaw);

    if (!descriptorPascal) {
      continue;
    }

    if (className === "ToggleWidget") {
      let base = descriptorPascal.replace(/Toggle$/i, "");

      // Ergonomic naming: if a toggle name contains an "Enable..." tail, prefer that tail.
      // Example: AppPreferencesEnableSessionEmails -> enableSessionEmailsToggle
      const enableIndex = base.indexOf("Enable");
      if (enableIndex > 0) {
        base = base.slice(enableIndex);
      }

      const propBase = lowerFirst(base);
      const propName = ensureUnique(propBase ? `${propBase}Toggle` : "toggle");
      out.push({ className, propertyName: propName, testId: raw });
      continue;
    }

    // Checkbox
    const base = descriptorPascal
      .replace(/CheckBox$/i, "")
      .replace(/Checkbox$/i, "");
    const propBase = lowerFirst(base);
    const propName = ensureUnique(propBase ? `${propBase}Checkbox` : "checkbox");
    out.push({ className, propertyName: propName, testId: raw });
  }

  return out;
}

function getComponentInstances(
  componentInstances: ResolvedComponentInstance[],
  projectedComponentInstances: ResolvedProjectedComponentInstance[],
  attachmentsForThisView: Array<{ className: string; propertyName: string }> = [],
  widgetInstances: WidgetInstance[] = [],
) {
  const declarations: TypeScriptClassMember[] = [];

  for (const a of attachmentsForThisView) {
    declarations.push(createClassProperty({
      name: a.propertyName,
      type: a.className,
    }));
  }

  for (const w of widgetInstances) {
    declarations.push(createClassProperty({
      name: w.propertyName,
      type: w.className,
    }));
  }

  for (const instance of componentInstances) {
    if (instance.parameters.length === 0) {
      declarations.push(createClassProperty({
        name: instance.instanceName,
        type: instance.className,
      }));
      continue;
    }

    declarations.push(createClassMethod({
      name: instance.instanceName,
      parameters: toTypeScriptPomParameterStructures(instance.parameters),
      returnType: instance.className,
      statements: (writer) => {
        writer.writeLine(`const root = this.componentInstanceLocator(${toTypeScriptPomPatternExpression(instance.selector)});`);
        writer.writeLine(`return new ${instance.className}(this.page, root);`);
      },
    }));
  }

  for (const projection of projectedComponentInstances) {
    const projectedPropertiesType = projection.contents.length > 0
      ? ` & { ${projection.contents.map(content => `readonly ${content.instanceName}: ${content.className}`).join("; ")} }`
      : "";
    const statements = (writer: TypeScriptWriter) => {
      const ownerSelector = toTypeScriptPomPatternExpression(projection.owner.selector);
      const targetSelector = toTypeScriptPomPatternExpression(projection.target.selector);
      writer.writeLine(`const ownerRoot = this.componentInstanceLocator(${ownerSelector});`);
      writer.writeLine(`const root = this.componentInstanceLocator(${targetSelector}, ownerRoot);`);
      writer.writeLine(`const instance = new ${projection.target.className}(this.page, root);`);
      if (projection.contents.length === 0) {
        writer.writeLine("return instance;");
        return;
      }

      writer.writeLine("return Object.assign(instance, {");
      writer.indent(() => {
        for (const content of projection.contents) {
          const contentSelector = toTypeScriptPomPatternExpression(content.selector);
          writer.writeLine(`${content.instanceName}: new ${content.className}(this.page, this.componentInstanceLocator(${contentSelector}, root)),`);
        }
      });
      writer.writeLine("});");
    };
    const returnType = `${projection.target.className}${projectedPropertiesType}`;

    declarations.push(projection.target.parameters.length > 0
      ? createClassMethod({
          name: projection.target.instanceName,
          parameters: toTypeScriptPomParameterStructures(projection.target.parameters),
          returnType,
          statements,
        })
      : createClassGetter({
          name: projection.target.instanceName,
          returnType,
          statements,
        }));
  }

  return declarations;
}

function getConstructor(
  componentInstances: ResolvedComponentInstance[],
  attachmentsForThisView: Array<{ className: string; propertyName: string }> = [],
  widgetInstances: WidgetInstance[] = [],
  options?: { testIdAttribute?: string },
) {
  const attr = (options?.testIdAttribute ?? "data-testid").trim() || "data-testid";
  return createClassConstructor({
    parameters: [
      { name: "page", type: "PwPage" },
      { name: "root", type: "PwLocator", hasQuestionToken: true },
    ],
    statements: (writer) => {
      writer.writeLine(`super(page, { root, testIdAttribute: ${JSON.stringify(attr)} });`);

      for (const a of attachmentsForThisView) {
        // Hand-written (custom) POMs are declared against Playwright's full `Page`.
        // `this.page` already surfaces the full `Page` (BasePage widens it for
        // subclasses), so pass it straight through — no separate raw-page accessor.
        writer.writeLine(`this.${a.propertyName} = new ${a.className}(this.page, this);`);
      }

      for (const w of widgetInstances) {
        writer.writeLine(`this.${w.propertyName} = new ${w.className}(this.page, ${JSON.stringify(w.testId)});`);
      }

      for (const instance of componentInstances) {
        if (instance.parameters.length === 0) {
          const selector = toTypeScriptPomPatternExpression(instance.selector);
          writer.writeLine(`this.${instance.instanceName} = new ${instance.className}(page, this.componentInstanceLocator(${selector}));`);
        }
      }
    },
  });
}
