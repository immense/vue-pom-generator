import path from "node:path";

import { createDevProcessorPlugin } from "../../plugin/internal/dev-plugin";
import { resolveGenerationSupportOptions, type ResolvedGenerationSupportOptions } from "../../plugin/resolved-generation-options";

type DevProcessorOptions = Parameters<typeof createDevProcessorPlugin>[0];

/**
 * Per-test overrides for {@link makeDevPlugin}. Mirrors the dev plugin's own options
 * but relaxes `generation` to a partial (merged over the defaults) and adds an
 * `existingIdBehavior` convenience that forwards into `generation`.
 */
export interface DevPluginOverrides extends Partial<Omit<DevProcessorOptions, "generation">> {
  generation?: Partial<ResolvedGenerationSupportOptions>;
  existingIdBehavior?: ResolvedGenerationSupportOptions["existingIdBehavior"];
}

/**
 * Build the dev plugin for a temporary project laid out as `src/views`,
 * `src/components` and `src/layouts`.
 *
 * `awaitInitialGeneration` defaults to `true` here so a test can assert the result of
 * the first generation as soon as `configureServer` resolves. Pass `false` to exercise
 * the background path.
 */
export function makeDevPlugin(
  projectRoot: string,
  overrides?: DevPluginOverrides,
) {
  const basePageClassPath = path.join(projectRoot, "base-page.ts");
  const {
    generation: generationOverrides,
    existingIdBehavior: existingIdBehaviorOverride,
    ...overrideEntries
  } = overrides ?? {};

  return createDevProcessorPlugin({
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
    normalizedBasePagePath: path.posix.normalize(basePageClassPath),
    basePageClassPath,
    generation: resolveGenerationSupportOptions({
      customPomAttachments: [],
      nameCollisionBehavior: "error",
      existingIdBehavior: existingIdBehaviorOverride,
      testIdAttribute: "data-testid",
      routerAwarePoms: false,
      ...generationOverrides,
    }),
    getResolvedRouterEntry: () => undefined,
    awaitInitialGeneration: true,
    resetVuePluginCaches: () => {},
    loggerRef: {
      current: {
        info() {},
        debug() {},
        warn() {},
      },
    },
    ...overrideEntries,
  });
}
