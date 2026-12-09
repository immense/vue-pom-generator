import type { RouterIntrospectionOptions, RouterIntrospectionResult } from "../../router-introspection";
import { introspectNuxtPages, parseRouterFileFromCwd } from "../../router-introspection";

export interface RouterIntrospectionRequest {
  /**
   * Omitted means the `vue-router` path, matching the resolved generation options
   * default, so callers can pass their optional option straight through.
   */
  routerType?: "vue-router" | "nuxt";
  projectRoot: string;
  pageDirs: string[];
  routerEntry: string | undefined;
  moduleShims?: RouterIntrospectionOptions["moduleShims"];
  componentNaming: NonNullable<RouterIntrospectionOptions["componentNaming"]>;
  collectComponentFiles: boolean;
}

/**
 * Runs the introspection both generator plugins need, so the dev-server path and the
 * build path cannot drift apart: a Nuxt project is walked on disk, a Vue Router project
 * is SSR-loaded from its router entry. Both plugins pass the same options, so changing
 * how routes are read means changing this one function.
 */
export async function introspectRouterForPlugins(
  request: RouterIntrospectionRequest,
): Promise<RouterIntrospectionResult> {
  if (request.routerType === "nuxt") {
    return await introspectNuxtPages(request.projectRoot, {
      pageDirs: request.pageDirs,
      collectComponentFiles: request.collectComponentFiles,
    });
  }

  if (!request.routerEntry)
    throw new Error("[vue-pom-generator] router.entry is required when router introspection is enabled.");

  return await parseRouterFileFromCwd(request.routerEntry, {
    moduleShims: request.moduleShims,
    collectComponentFiles: request.collectComponentFiles,
    componentNaming: request.componentNaming,
  });
}
