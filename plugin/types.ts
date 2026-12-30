import type { Options as VuePluginOptions } from "@vitejs/plugin-vue";
import type { NativeWrappersMap } from "../utils";

export type ExistingIdBehavior = "preserve" | "overwrite" | "error";

/**
 * Name of the custom WebSocket event the dev server sends once the initial generation
 * finishes. Its data is `{ components: number }`. The event is documented on
 * `dev.awaitInitialGeneration` and asserted in the dev plugin tests, so all three refer
 * to this constant instead of repeating the string.
 */
export const VUE_POM_GENERATOR_READY_EVENT = "vue-pom-generator:ready";

export interface ExistingIdBehaviorByComponent {
  /** Behavior used for every component not named in `components`. */
  default: ExistingIdBehavior;
  /** Per-SFC component-name overrides. */
  components: Record<string, ExistingIdBehavior>;
}
export type ExistingIdBehaviorConfig = ExistingIdBehavior | ExistingIdBehaviorByComponent;
export type VuePluginOwnership = "internal" | "external";
export type PlaywrightOutputStructure = "aggregated" | "split";
export type MissingSemanticNameBehavior = "error" | "ignore";

/**
 * Controls what happens when the generator would emit duplicate POM member names within a single class.
 *
 * This typically occurs when multiple elements fall back to role-based naming (e.g. "Button") because
 * no semantic hint (click handler name, id/name, inner text, etc.) could be derived.
 */
export type PomNameCollisionBehavior = "error" | "warn" | "suffix";

export type RouterModuleShimPrimitive = string | number | boolean | null | undefined;
export type RouterModuleShimFunction = (...args: Array<object | RouterModuleShimPrimitive>) => object | RouterModuleShimPrimitive;
export type RouterModuleShimDefinition = string[] | Record<string, RouterModuleShimFunction>;
export type RouterModuleShimExports = Record<string, RouterModuleShimFunction>;

export interface VuePomGeneratorRuntimeAnnotatorUiOptions {
  /**
   * Enables the floating annotator overlay that consumes the generated runtime metadata.
   *
   * When enabled during `vite serve` or `vite build`, this package injects a browser-side overlay
   * with element selection, floating popovers, preview/copy tooling, and source-aware Vue component
   * detection.
   */
  enabled?: boolean;

  /** Controls the default annotation payload detail level shown in preview/copy output. */
  outputDetail?: "standard" | "forensic";

  /** Controls whether the toolbar Copy action writes directly to `navigator.clipboard`. */
  copyToClipboard?: boolean;

  /** Controls whether Vue component labels are shown in hover labels and annotation output. */
  showComponentTree?: boolean;
}

export interface VuePomGeneratorRuntimeAnnotatorOptions {
  /**
   * Enables annotator-oriented runtime metadata attributes.
   *
   * When enabled, the template transform injects:
   * - source location metadata via `sourceAttribute` on every native template element
   * - component usage locations via `${metadataAttributePrefix}-usage`
   * - generated POM metadata via `${metadataAttributePrefix}-*` attributes on generated
   *   interactive elements
   */
  enabled?: boolean;

  /**
   * Attribute name used for source-location metadata.
   *
   * Defaults to `data-v-inspector`.
   *
   * Value format: `<repository-relative-file-path>:<line>:<column>`.
   */
  sourceAttribute?: string;

  /**
   * Root for source and usage paths. Defaults to the nearest ancestor of the Vite
   * root containing .git (directory or worktree file). Required when .git is absent.
   * An explicit relative path is resolved against the Vite root.
   */
  sourceRoot?: string;

  /**
   * Attribute prefix used for generated POM metadata.
   *
   * Defaults to `data-v-pom`.
   *
   * The transform emits:
   * - `<prefix>-usage` (component usage location, also reserved as a component prop)
   * - `<prefix>-component`
   * - `<prefix>-tag`
   * - `<prefix>-testid`
   * - `<prefix>-action`
   * - `<prefix>-property`
   * - `<prefix>-role`
   */
  metadataAttributePrefix?: string;

  /** Optional annotator UI configuration. */
  ui?: VuePomGeneratorRuntimeAnnotatorUiOptions;
}

export interface VuePomGeneratorRuntimeOptions {
  annotator?: VuePomGeneratorRuntimeAnnotatorOptions;
}

/** Receives the absolute path of a discovered Vue SFC with symlinks resolved. */
export type IncludeFilePredicate = (absolutePath: string) => boolean;

export interface VuePomGeneratorPluginOptions {
  /** Options forwarded to @vitejs/plugin-vue */
  vueOptions?: VuePluginOptions;

  /**
   * Controls whether this package creates its own `@vitejs/plugin-vue` instance or patches an
   * app-owned one that already exists in the resolved Vite config.
   *
   * - `"internal"` (default for standard Vue apps): this package creates and returns its own Vue plugin
   * - `"external"`: you must add `vue()` to your app's Vite `plugins` array yourself, and this package
   *   will patch that resolved plugin to add its template transforms
   *
   * Nuxt projects always use the resolved app-owned Vue plugin.
   */
  vuePluginOwnership?: VuePluginOwnership;

  /**
   * Optional runtime metadata features.
   */
  runtime?: VuePomGeneratorRuntimeOptions;

  /**
   * Dev-server behaviour.
   */
  dev?: {
    /**
     * Wait for the initial scan and generation before the dev server answers requests.
     *
     * The default is `false`: the server starts as soon as route introspection finishes,
     * and the scan plus first generation run in the background. Set this to `true` when
     * the app imports generated files during startup and cannot tolerate those files
     * appearing a moment later.
     *
     * In both modes the dev server sends the custom WebSocket event named by
     * `VUE_POM_GENERATOR_READY_EVENT` once the initial generation finishes. The event
     * data is `{ components: number }`, the number of components in the generated
     * snapshot. The event is not sent when the initial generation fails; the failure is
     * logged through the dev server's logger instead.
     *
     * A failed initial generation is reported differently in each mode. In the default
     * mode it is logged and the dev server keeps serving, and later saves are skipped
     * until a restart. With `awaitInitialGeneration: true` the same error is thrown out of
     * the plugin's `configureServer` hook, so Vite startup fails and you see the error in
     * the terminal instead of a half-generated project.
     */
    awaitInitialGeneration?: boolean;
  };

  /**
   * Logging configuration for the generator plugins.
   *
   * All logs emitted by this package should share the same prefix:
   * `[vue-pom-generator]`.
   */
  logging?: {
    /**
     * Controls log volume.
     *
     * - `"silent"`: no logs
     * - `"warn"` (default): only warnings and errors
     * - `"info"`: high-level lifecycle logs
     * - `"debug"`: verbose diagnostics
     */
    verbosity?: "silent" | "warn" | "info" | "debug";
  };

  /**
   * Configuration for injecting/deriving test ids from Vue templates.
   */
  injection?: {
    /** Select which discovered Vue SFCs to instrument and analyze. */
    includeFile?: IncludeFilePredicate;

    /**
     * HTML attribute name to inject/treat as the "test id".
     *
     * Defaults to `data-testid`.
     *
     * Common alternatives: `data-qa`, `data-cy`.
     */
    attribute?: string;

    /**
      * Directory used to identify "views" (pages) vs normal components.
      *
      * Behavior:
      * - Resolved relative to the Vite project root (resolved `config.root`) when not absolute.
      * - A Vue file is treated as a "view" when it is contained within this directory
      *   (using `path.relative` containment checks).
      *
      * Default: `"src/views"`.
     */
    viewsDir?: string;

    /**
      * Directories containing reusable Vue components.
      *
      * Defaults to `["src/components"]`.
      */
    componentDirs?: string[];

    /**
      * Directories containing layout-style Vue components.
      *
      * Defaults to `["src/layouts"]`.
      */
    layoutDirs?: string[];

    /**
      * Wrapper component configuration. See `NativeWrappersMap` (utils.ts) for the
      * per-wrapper contract, including `actionProp` for click-action prop declaration.
      */
    nativeWrappers?: NativeWrappersMap;

    /**
     * Per-component option identity override.
     *
     * Repeated radios use `:value` and repeated elements with `role="option"` use
     * `:data-value` automatically. Map an SFC component name to another bound attribute
     * when its option controls intentionally use a different identity. Use `"key"` to
     * explicitly select Vue's reconciliation `:key` instead.
     *
     * The configured binding is required on recognized option controls; a missing binding
     * fails generation instead of silently changing selector identity.
     *
     * Example: `{ CustomOptionList: "data-option-id" }`.
     *
     * Default: `{}`.
     */
    optionKeyAttribute?: Record<string, string>;

    /**
     * Component implementations whose templates must not receive generated test ids.
     *
     * This is a last-resort escape hatch for source the generator cannot safely transform.
     * Normal Vue wrapper components do not need it: fallthrough targets are detected and
     * suppressed at the element level while unrelated internal controls remain generated.
     */
    skipTestIdGenerationInsideComponents?: string[];

    /**
      * Additional directories to search recursively when inferring wrapper-component contracts
      * from SFC templates.
      *
      * Configured page, component, and layout directories are searched automatically. Use this
      * for shared wrapper libraries outside those directories, such as sibling packages in a
      * monorepo.
      *
      * Behavior:
      * - Resolved relative to the Vite project root (resolved `config.root`) when not absolute.
      */
    wrapperSearchRoots?: string[];

    /**
      * What to do when the author already provided a test id attribute.
      *
     * - `"preserve"`: keep the existing value
     * - `"overwrite"`: replace it with the generated value
     * - `"error"` (default): throw to force cleanup/migration
     * - `{ default, components }`: apply a default with named per-component overrides
     */
    existingIdBehavior?: ExistingIdBehaviorConfig;
  };

  /**
   * Code generation configuration.
   *
   * Set to `false` to disable code generation entirely while still injecting/collecting test ids.
   */
  generation?: false | {
      /**
       * Output directory for generated files.
       *
       * Defaults to `tests/playwright/__generated__` (relative to the Vite project root).
       *
       * Generated outputs (by default):
       * - `<outDir>/page-object-models.g.ts`
       * - `<outDir>/index.ts` (stable barrel that re-exports from `page-object-models.g`)
       * - managed `.gitattributes` entries when using a custom outDir outside `__generated__`
       */
    outDir?: string;

    /**
     * Which languages to emit Page Object Models for.
     *
     * Defaults to ["ts"].
     *
     * Notes:
     * - "ts" emits the existing Playwright TypeScript POMs.
     * - "csharp" emits Playwright .NET (C#) POMs.
     */
    emit?: Array<"ts" | "csharp">;

    /**
     * Configuration for C# generation.
     */
    csharp?: {
      /**
       * The namespace to use for the generated C# classes.
       *
       * Defaults to `Playwright.Generated`.
       */
      namespace?: string;
    };

    /**
     * Controls how to handle POM member-name collisions (duplicate getter/method names) within a single class.
     *
      * Why this can happen (examples):
      *
      * 1) **Two elements map to the same inferred action name**
      *    - Example: a "Save" button and a toolbar "Save" link both end up inferred as `clickSave()`
      *      (e.g. both call the same `@click="save"` handler, or the same router destination).
      *
      * 2) **Conditional branches produce the same semantic name**
      *    - Example: `v-if="isCreate"` and `v-else` render two different buttons, but both infer the
      *      same action name (e.g. `clickSubmit()`), because the naming signals are intentionally limited
      *      (we do not use innerText-based disambiguation).
      *
      * 3) **Wrapper components collapse distinct elements into the same role/name**
      *    - Example: multiple wrapper components that all behave like buttons can generate very
      *      similar naming when neither element has a distinct id/name nor a handler-derived hint.
      *
      * 4) **Keyed/templated test ids intentionally share a base name**
      *    - Example: a list of row actions might yield `ClickDeleteByKey(key)` and a non-keyed
      *      `ClickDelete()` in the same class if both exist in different template shapes.
      *
      * Recommended practice:
      * - Use `"error"` in CI to catch accidental API ambiguity early.
      * - Resolve collisions by adding a stable naming signal (distinct handler, distinct id/name, or
      *   structural change) rather than relying on silent suffixing.
      *
      * - "error": throw and fail the compilation on the first collision encountered (default)
      * - "warn": log a warning and append a numeric suffix to disambiguate
      * - "suffix": append a numeric suffix silently
     */
     nameCollisionBehavior?: PomNameCollisionBehavior;

    /**
     * What to do when an interactive element has no derivable semantic name.
     *
     * This primarily affects fallback naming for controls such as submit buttons whose label is
     * dynamic at compile time.
     *
     * - `"error"` (default): throw so the template is made explicit
     * - `"ignore"`: fall back to a generic semantic identifier (for example, `submit`)
     */
    missingSemanticNameBehavior?: MissingSemanticNameBehavior;

    /**
     * Absolute path to the BasePage template module to inline into generated output.
     * Defaults to the copy shipped with this package: ./class-generation/base-page.ts.
     */
    basePageClassPath?: string;

    /**
     * When true, emit accessibility-review warnings for generated interactive elements whose
     * accessible-name signals look weak or unverifiable from compile-time metadata.
     *
     * This does not inject ARIA. It only reports findings.
     */
    accessibilityAudit?: boolean;

    /**
     * Router integration used for resolving `:to` directives and emitting navigation helpers.
     *
     * If omitted, router introspection is disabled.
     */
    router?: {
      /**
       * The entry point for router introspection.
       *
       * For standard Vue apps, this is usually `src/router/index.ts`.
       */
      entry?: string;

      /**
       * The router introspection strategy for standard Vue apps.
       *
       * - `"vue-router"` (default): loads the router entry in-process with lazy module edges and enumerates routes.
       */
      type?: "vue-router";

      /**
       * Optional module-source -> shim definition map used only while loading the router entry for introspection.
       *
       * Each module can be shimmed as either:
       * - `string[]`: exported function names that should be replaced with generic no-op functions.
       * - `Record<string, fn>`: explicit exported shim functions (including `"default"` when needed).
       *
       * Example:
       * - `"@/config/app-insights": { getAppInsights: () => null }`
       * - `"@/store/pinia/app-alert-store": ["useAppAlertsStore"]`
       */
      moduleShims?: Record<string, RouterModuleShimDefinition>;
    };

    /** Playwright-specific generation features (fixtures + custom POM helpers). */
    playwright?: {
      /**
       * Controls how generated TypeScript Playwright page objects are laid out on disk.
       *
       * - `"aggregated"` (default): emit a single `page-object-models.g.ts`
       * - `"split"`: emit one generated `.g.ts` file per class plus a stable `index.ts` barrel
       */
      outputStructure?: PlaywrightOutputStructure;

      /**
       * Generate Playwright fixture helpers alongside generated POMs.
       *
       * Default output (when `true`):
        * - `<projectRoot>/tests/playwright/__generated__/fixtures.g.ts`
        * - managed `.gitattributes` entries in the generated fixture directory
        *
        * Convention:
        * - fixtures automatically prefer matching handwritten override classes from
        *   `<dirname(customPoms.dir)>/overrides/<ClassName>.ts` when present
        */
      fixtures?: boolean | string | { outDir?: string };

      /**
       * When true, write `component-graph.json` next to the generated `pom-manifest.g.ts`:
       * each component's source file and the components its template uses, plus each route
       * and the component source files it renders. Requires `fixtures` to be enabled.
       */
      componentGraph?: boolean;

      /** Handwritten Page Object Model helpers and attachments. */
      customPoms?: {
        /**
         * Directory containing handwritten helpers to import into generated output.
         *
         * Defaults to `tests/playwright/pom/custom` (relative to the Vite project root).
         */
        dir?: string;

        /** Optional import aliases for handwritten helpers (basename -> alias). */
        importAliases?: Record<string, string>;

        /**
         * Controls collisions between custom helper import identifiers and generated class names.
         *
         * - "error" (default): fail generation and require explicit rename/alias
         * - "alias": auto-alias colliding custom imports
         */
        importNameCollisionBehavior?: "error" | "alias";

        /**
         * Handwritten POM classes to register as Playwright fixtures next to the generated ones.
         *
         * Each entry is a class name whose file is `<dir>/<ClassName>.ts` and which is constructed
         * with `new ClassName(page)`. The fixture name is the class name with a lowercase first
         * letter (`SettingsPanel` -> `settingsPanel`). Requires `fixtures` to be enabled.
         */
        fixtures?: string[];

        /** Conditional helper attachments. */
        attachments?: Array<{
          className: string;
          propertyName: string;
          attachWhenUsesComponents: string[];
          attachTo?: "views" | "components" | "both" | "pagesAndComponents";
          /** When true, generate passthrough methods on the generated class for this helper's public methods. */
          flatten?: boolean;
        }>;
      };
    };

    /** Vue Test Utils-specific generation features. */
    vueTestUtils?: {
      /**
       * Output directory for generated Vue Test Utils component objects.
       *
       * Defaults to `tests/unit/__generated__`.
       */
      outDir?: string;
    };
  };
}

type VuePomGeneratorInjectionOptions = NonNullable<VuePomGeneratorPluginOptions["injection"]>;
type VuePomGeneratorGenerationOptions = Exclude<VuePomGeneratorPluginOptions["generation"], false>;

export interface NuxtPomGeneratorPluginOptions
  extends Omit<VuePomGeneratorPluginOptions, "vuePluginOwnership" | "injection" | "generation"> {
  vuePluginOwnership?: never;
  injection?: VuePomGeneratorInjectionOptions & {
    viewsDir?: never;
    componentDirs?: never;
    layoutDirs?: never;
    wrapperSearchRoots?: never;
  };
  generation?: false | (VuePomGeneratorGenerationOptions & { router?: never });
}

export type PomGeneratorPluginOptions = VuePomGeneratorPluginOptions | NuxtPomGeneratorPluginOptions;
