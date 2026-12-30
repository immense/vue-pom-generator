import { Buffer } from "node:buffer";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { ts } from "ts-morph";
import type { Expression, Node, SourceFile } from "typescript";

import { toPosixSlashes } from "./plugin/path-utils";
import type { RouterModuleShimExports, RouterModuleShimPrimitive } from "./plugin/types";

type ModuleExportValue = object | RouterModuleShimPrimitive;
type ModuleNamespace = Record<string, ModuleExportValue>;

interface CommonJsModule {
  exports: ModuleNamespace;
}

interface RouterImportMeta {
  env: Record<string, string | boolean | undefined>;
  url: string;
  hot: undefined;
  glob: () => Record<string, object>;
}

type CommonJsModuleFunction = (
  exports: ModuleNamespace,
  require: (specifier: string) => ModuleExportValue,
  module: CommonJsModule,
  filename: string,
  dirname: string,
  importMeta: RouterImportMeta,
) => void;

interface SourceReadResult {
  filePath: string;
  source: string;
}

interface FastRouterLoaderOptions {
  routerEntryAbs: string;
  moduleShims: Record<string, RouterModuleShimExports>;
}

interface FastRouterLoaderResult {
  exports: ModuleNamespace;
}

const moduleSourceExtensions = [".ts", ".tsx", ".js", ".mjs", ".cjs", ".mts", ".cts"] as const;
const supportedModuleExtensions = new Set<string>(moduleSourceExtensions);
const styleAssetExtensions = new Set<string>([".css", ".scss", ".sass", ".less", ".styl"]);
const commonJsOnlyExtensions = new Set<string>([".mts", ".cts"]);
const explicitModuleExtensionRewrites = new Map<string, readonly string[]>([
  [".js", [".ts", ".tsx"]],
  [".mjs", [".mts", ".ts", ".tsx"]],
  [".cjs", [".cts", ".ts", ".tsx"]],
]);

function getModuleCandidatePaths(basePath: string): string[] {
  const extension = path.extname(basePath).toLowerCase();
  if (!extension) {
    return [
      basePath,
      ...moduleSourceExtensions.map(candidateExtension => `${basePath}${candidateExtension}`),
      ...moduleSourceExtensions.map(candidateExtension => path.join(basePath, `index${candidateExtension}`)),
    ];
  }
  const candidates = [basePath];
  const rewrites = explicitModuleExtensionRewrites.get(extension);
  if (rewrites) {
    const stem = basePath.slice(0, -extension.length);
    for (const rewrite of rewrites)
      candidates.push(`${stem}${rewrite}`);
  }
  return candidates;
}

const lazyModuleHelperSource = `
const __vpgLazyModule = (load) => {
  let loaded;
  let has = false;
  const get = () => {
    if (!has) {
      loaded = load();
      has = true;
    }
    return loaded;
  };
  return new Proxy(function () {}, {
    get(_t, prop) { return Reflect.get(get(), prop); },
    has(_t, prop) { return Reflect.has(get(), prop); },
    ownKeys() { return Reflect.ownKeys(get()); },
    getOwnPropertyDescriptor(_t, prop) { return Reflect.getOwnPropertyDescriptor(get(), prop); },
    apply(_t, thisArg, args) { return Reflect.apply(get(), thisArg, args); },
    construct(_t, args, newTarget) { return Reflect.construct(get(), args, newTarget); },
    set(_t, prop, value) { return Reflect.set(get(), prop, value); },
    deleteProperty(_t, prop) { return Reflect.deleteProperty(get(), prop); },
    defineProperty(_t, prop, desc) { return Reflect.defineProperty(get(), prop, desc); },
  });
};
`;

const sourceCache = new Map<string, Promise<string>>();
const devtoolsApiStub: ModuleNamespace = {
  setupDevtoolsPlugin: () => undefined,
};

function readTextFileCached(filePath: string): Promise<string> {
  const cached = sourceCache.get(filePath);
  if (cached)
    return cached;
  const pending = fs.promises.readFile(filePath, "utf8");
  sourceCache.set(filePath, pending);
  pending.catch(() => {
    sourceCache.delete(filePath);
  });
  return pending;
}

function normalizeModuleResolutionKey(value: string): string {
  // Module specifiers remain posix-normalized and case-sensitive; unlike filesystem
  // lookup keys, they must not resolve against cwd or fold case on Windows.
  return path.posix.normalize(toPosixSlashes(value));
}

function isMissingPathError(error: object): boolean {
  const code = Reflect.get(error, "code");
  return code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR";
}

function createNonCodeModule(): ModuleNamespace {
  return {
    __esModule: true,
    default: "",
  };
}

function createVueComponentModule(filePath: string): ModuleNamespace {
  const normalizedFile = normalizeModuleResolutionKey(filePath);
  return {
    __esModule: true,
    default: {
      name: path.posix.basename(normalizedFile, ".vue"),
      __file: normalizedFile,
    },
  };
}

function createShimNamespace(shimExports: RouterModuleShimExports): ModuleNamespace {
  const moduleNamespace: ModuleNamespace = { __esModule: true };
  for (const [exportName, exportValue] of Object.entries(shimExports))
    moduleNamespace[exportName] = exportValue;
  return moduleNamespace;
}

function createImportMeta(filePath: string): RouterImportMeta {
  const env: Record<string, string | boolean | undefined> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (name.startsWith("VITE_"))
      env[name] = value;
  }
  env.BASE_URL = "/";
  env.MODE = "development";
  env.DEV = true;
  env.PROD = false;
  env.SSR = true;
  return {
    env,
    url: pathToFileURL(filePath).href,
    hot: undefined,
    glob: () => {
      throw new Error(
        `[vue-pom-generator] import.meta.glob is not supported during router introspection (${filePath}). `
        + "Use explicit imports for route components, or shim the module with generation.router.moduleShims.",
      );
    },
  };
}

function isLazyRequireInitializer(initializer: Expression): boolean {
  if (!ts.isCallExpression(initializer))
    return false;

  let call = initializer;
  if (
    ts.isIdentifier(call.expression)
    && (call.expression.text === "__importDefault" || call.expression.text === "__importStar")
    && call.arguments.length === 1
    && ts.isCallExpression(call.arguments[0])
  ) {
    call = call.arguments[0];
  }

  return ts.isIdentifier(call.expression)
    && call.expression.text === "require"
    && call.arguments.length >= 1
    && ts.isStringLiteral(call.arguments[0]);
}

function makeImportsLazy(outputText: string): string {
  const sourceFile = ts.createSourceFile("vue-pom-router-module.cjs", outputText, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const edits: Array<{ start: number; end: number; text: string }> = [];

  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement))
      continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!declaration.initializer || !isLazyRequireInitializer(declaration.initializer))
        continue;
      const start = declaration.initializer.getStart(sourceFile);
      const end = declaration.initializer.getEnd();
      edits.push({
        start,
        end,
        text: `__vpgLazyModule(() => ${outputText.slice(start, end)})`,
      });
    }
  }

  if (!edits.length)
    return outputText;

  let result = outputText;
  for (let index = edits.length - 1; index >= 0; index--) {
    const edit = edits[index];
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  }

  const useStrictPrefix = "\"use strict\";";
  if (result.startsWith(useStrictPrefix))
    return `${useStrictPrefix}\n${lazyModuleHelperSource}${result.slice(useStrictPrefix.length)}`;
  return `${lazyModuleHelperSource}${result}`;
}

function transpileModuleSource(source: string, filePath: string): string {
  const extension = path.extname(filePath).toLowerCase();
  const transpileFileName = commonJsOnlyExtensions.has(extension)
    ? `${filePath.slice(0, -extension.length)}${moduleSourceExtensions[0]}`
    : filePath;
  const result = ts.transpileModule(source, {
    fileName: transpileFileName,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
      allowJs: true,
      jsx: ts.JsxEmit.Preserve,
      experimentalDecorators: true,
      useDefineForClassFields: false,
      sourceMap: false,
    },
    transformers: {
      before: [
        context => (sourceFile) => {
          const visit = (node: Node): Node => {
            if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword)
              return context.factory.createIdentifier("__vpgImportMeta");
            return ts.visitEachChild(node, visit, context);
          };
          return ts.visitNode(sourceFile, visit) as SourceFile;
        },
      ],
    },
  });
  return makeImportsLazy(result.outputText);
}

function loadVueRuntimeAndRouter(routerEntryAbs: string): Promise<{ vueRuntime: ModuleExportValue; vueRouter: ModuleNamespace }> {
  const projectRequire = createRequire(routerEntryAbs);
  const resolveProjectModulePath = (specifier: string): string => {
    try {
      return projectRequire.resolve(specifier);
    }
    catch (error) {
      throw new Error(
        `[vue-pom-generator][router-introspection] Cannot resolve "${specifier}" from ${routerEntryAbs}. `
        + "Install vue and vue-router in the project.",
        { cause: error },
      );
    }
  };
  const vueRuntimePath = resolveProjectModulePath("vue/dist/vue.runtime.esm-browser.prod.js");
  const vueRouterPath = resolveProjectModulePath("vue-router/dist/vue-router.cjs");

  const readResolvedModule = async (filePath: string, label: string): Promise<string> => {
    try {
      return await readTextFileCached(filePath);
    }
    catch (error) {
      throw new Error(
        `[vue-pom-generator][router-introspection] Error while reading ${label} at ${filePath}: ${String(error)}`,
        { cause: error },
      );
    }
  };

  const load = async () => {
    const [vueRuntimeSource, vueRouterSource] = await Promise.all([
      readResolvedModule(vueRuntimePath, "Vue runtime"),
      readResolvedModule(vueRouterPath, "vue-router"),
    ]);

    const encodedRuntime = Buffer.from(vueRuntimeSource, "utf8").toString("base64");
    let vueRuntime: ModuleExportValue;
    try {
      vueRuntime = await import(`data:text/javascript;base64,${encodedRuntime}`);
    }
    catch (error) {
      throw new Error(
        `[vue-pom-generator][router-introspection] Error while loading ${vueRuntimePath}: ${String(error)}`,
        { cause: error },
      );
    }

    const vueRouterModule: CommonJsModule = { exports: {} };
    let executeVueRouter: CommonJsModuleFunction;
    try {
      // eslint-disable-next-line no-new-func -- execute the project's resolved vue-router CJS without Node's slow module resolution path
      executeVueRouter = new Function("exports", "require", "module", vueRouterSource) as CommonJsModuleFunction;
    }
    catch (error) {
      throw new Error(
        `[vue-pom-generator][router-introspection] Error while compiling ${vueRouterPath}: ${String(error)}`,
        { cause: error },
      );
    }
    try {
      executeVueRouter(
        vueRouterModule.exports,
        (specifier: string) => {
          if (specifier === "vue")
            return vueRuntime;
          if (specifier === "@vue/devtools-api")
            return devtoolsApiStub;
          throw new Error(`[vue-pom-generator][router-introspection] Unexpected vue-router dependency "${specifier}".`);
        },
        vueRouterModule,
        vueRouterPath,
        path.dirname(vueRouterPath),
        createImportMeta(vueRouterPath),
      );
    }
    catch (error) {
      throw new Error(
        `[vue-pom-generator][router-introspection] Error while evaluating ${vueRouterPath}: ${String(error)}`,
        { cause: error },
      );
    }

    return { vueRuntime, vueRouter: vueRouterModule.exports };
  };

  return load();
}

function createFastRouterModuleLoader(options: FastRouterLoaderOptions) {
  const routerCwd = path.dirname(options.routerEntryAbs);
  const projectRequire = createRequire(options.routerEntryAbs);
  const shimMap = new Map<string, ModuleNamespace>();
  const moduleCache = new Map<string, CommonJsModule>();

  const resolveAliasOrRelativeBase = (specifier: string, dirname: string): string | null => {
    if (specifier === "@")
      return routerCwd;
    if (specifier.startsWith("@/"))
      return path.resolve(routerCwd, specifier.slice(2));
    if (specifier.startsWith("."))
      return path.resolve(dirname, specifier);
    if (path.isAbsolute(specifier))
      return specifier;
    return null;
  };

  for (const [moduleSource, shimExports] of Object.entries(options.moduleShims)) {
    const shimNamespace = createShimNamespace(shimExports);
    shimMap.set(normalizeModuleResolutionKey(moduleSource), shimNamespace);
    const shimBase = resolveAliasOrRelativeBase(moduleSource, routerCwd);
    if (shimBase !== null) {
      for (const candidate of getModuleCandidatePaths(shimBase))
        shimMap.set(normalizeModuleResolutionKey(candidate), shimNamespace);
    }
  }

  let vueRuntime: ModuleExportValue = {};
  let vueRouter: ModuleNamespace = {};

  const findShim = (specifier: string, dirname: string): ModuleNamespace | null => {
    const direct = shimMap.get(normalizeModuleResolutionKey(specifier));
    if (direct)
      return direct;
    const base = resolveAliasOrRelativeBase(specifier, dirname);
    if (!base)
      return null;
    for (const candidate of getModuleCandidatePaths(base)) {
      const shim = shimMap.get(normalizeModuleResolutionKey(candidate));
      if (shim)
        return shim;
    }
    return null;
  };

  const readSource = (basePath: string): SourceReadResult | null => {
    const extension = path.extname(basePath).toLowerCase();
    if (extension && !supportedModuleExtensions.has(extension)) {
      throw new Error(
        `[vue-pom-generator][router-introspection] Unsupported module during router introspection: ${basePath}. `
        + "Add the module to generation.router.moduleShims or use a supported source extension.",
      );
    }

    for (const candidate of getModuleCandidatePaths(basePath)) {
      try {
        return {
          filePath: path.resolve(candidate),
          source: fs.readFileSync(candidate, "utf8"),
        };
      }
      catch (error) {
        if (error && typeof error === "object" && isMissingPathError(error))
          continue;
        throw new Error(
          `[vue-pom-generator][router-introspection] Error while reading module ${path.resolve(candidate)}: ${String(error)}`,
          { cause: error },
        );
      }
    }
    return null;
  };

  const executeModuleSource = (filePath: string, source: string): ModuleNamespace => {
    const cached = moduleCache.get(filePath);
    if (cached)
      return cached.exports;

    const moduleObject: CommonJsModule = { exports: {} };
    const dirname = path.dirname(filePath);
    const outputText = transpileModuleSource(source, filePath);
    moduleCache.set(filePath, moduleObject);
    let executeModule: CommonJsModuleFunction;
    try {
      // eslint-disable-next-line no-new-func -- execute the transpiled router module with a synchronous local require
      executeModule = new Function(
        "exports",
        "require",
        "module",
        "__filename",
        "__dirname",
        "__vpgImportMeta",
        outputText,
      ) as CommonJsModuleFunction;
    }
    catch (error) {
      moduleCache.delete(filePath);
      throw new Error(
        `[vue-pom-generator][router-introspection] Error while compiling ${filePath}: ${String(error)}`,
        { cause: error },
      );
    }

    const loadSourceModule = (basePath: string): ModuleExportValue => {
      const resolved = readSource(basePath);
      if (!resolved) {
        throw new Error(`[vue-pom-generator][router-introspection] Cannot resolve module "${basePath}" from ${filePath}.`);
      }
      const cachedModule = moduleCache.get(resolved.filePath);
      if (cachedModule)
        return cachedModule.exports;
      return executeModuleSource(resolved.filePath, resolved.source);
    };

    const localRequire = (rawSpecifier: string): ModuleExportValue => {
      const queryIndex = rawSpecifier.indexOf("?");
      const cleanSpecifier = queryIndex === -1 ? rawSpecifier : rawSpecifier.slice(0, queryIndex);

      const shim = findShim(cleanSpecifier, dirname);
      if (shim)
        return shim;

      if (cleanSpecifier === "vue")
        return vueRuntime;
      if (cleanSpecifier === "vue-router")
        return vueRouter;

      const localBase = resolveAliasOrRelativeBase(cleanSpecifier, dirname);
      if (localBase === null) {
        try {
          return projectRequire(cleanSpecifier) as ModuleExportValue;
        }
        catch (error) {
          throw new Error(
            `[vue-pom-generator][router-introspection] Cannot load module "${cleanSpecifier}" from ${filePath}: ${String(error)}. `
            + "Install the package or add it to generation.router.moduleShims.",
            { cause: error },
          );
        }
      }

      const baseExtension = path.extname(localBase).toLowerCase();
      if (baseExtension === ".vue") {
        const vuePath = path.resolve(localBase);
        const cachedModule = moduleCache.get(vuePath);
        if (cachedModule)
          return cachedModule.exports;
        const vueModule: CommonJsModule = { exports: createVueComponentModule(vuePath) };
        moduleCache.set(vuePath, vueModule);
        return vueModule.exports;
      }

      if (styleAssetExtensions.has(baseExtension))
        return createNonCodeModule();
      if (baseExtension === ".json") {
        let jsonSource: string;
        try {
          jsonSource = fs.readFileSync(localBase, "utf8");
        }
        catch (error) {
          throw new Error(
            `[vue-pom-generator][router-introspection] Error while reading JSON module ${localBase}: ${String(error)}`,
            { cause: error },
          );
        }
        try {
          const parsedJson = JSON.parse(jsonSource) as ModuleExportValue;
          const jsonNamespace: ModuleNamespace = {
            __esModule: true,
            default: parsedJson,
          };
          if (parsedJson && typeof parsedJson === "object") {
            for (const [key, value] of Object.entries(parsedJson as Record<string, ModuleExportValue>)) {
              if (key !== "default" && key !== "__esModule")
                jsonNamespace[key] = value;
            }
          }
          return jsonNamespace;
        }
        catch (error) {
          throw new Error(
            `[vue-pom-generator][router-introspection] Error while parsing JSON module ${localBase}: ${String(error)}`,
            { cause: error },
          );
        }
      }

      return loadSourceModule(localBase);
    };

    try {
      executeModule(
        moduleObject.exports,
        localRequire,
        moduleObject,
        filePath,
        dirname,
        createImportMeta(filePath),
      );
    }
    catch (error) {
      moduleCache.delete(filePath);
      throw new Error(
        `[vue-pom-generator][router-introspection] Error while evaluating ${filePath}: ${String(error)}`,
        { cause: error },
      );
    }
    return moduleObject.exports;
  };

  return {
    async loadEntry(): Promise<FastRouterLoaderResult> {
      const loadedRuntime = await loadVueRuntimeAndRouter(options.routerEntryAbs);
      vueRuntime = loadedRuntime.vueRuntime;
      vueRouter = loadedRuntime.vueRouter;

      const entrySource = fs.readFileSync(options.routerEntryAbs, "utf8");
      return {
        exports: executeModuleSource(options.routerEntryAbs, entrySource),
      };
    },
  };
}

export async function loadRouterModuleFast(options: FastRouterLoaderOptions): Promise<FastRouterLoaderResult> {
  const loader = createFastRouterModuleLoader(options);
  return await loader.loadEntry();
}
