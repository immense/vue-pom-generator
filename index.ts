import createVuePomGeneratorPlugins from "./plugin/create-vue-pom-generator-plugins";
import { mountAnnotatorClient } from "./plugin/runtime/annotator/client";
import type { AnnotatorClientOptions, AnnotatorSubmitHandler } from "./plugin/runtime/annotator/client";

import type { NuxtPomGeneratorPluginOptions, VuePomGeneratorPluginOptions } from "./plugin/types";

const nuxtConfigMarker = Symbol.for("@immense/vue-pom-generator.nuxt");

export { createVuePomGeneratorPlugins };
export { createVuePomGeneratorPlugins as vuePomGenerator };
export default createVuePomGeneratorPlugins;

export type { ComponentGraph } from "./manifest-generator";
export { generateVuePoms, type VuePomGenerationViteOptions } from "./plugin/generate-vue-poms";

export { mountAnnotatorClient };
export type { AnnotatorClientOptions, AnnotatorSubmitHandler };
export type { AnnotationReference, FormattedAnnotation } from "./plugin/runtime/annotator/format";

export function defineVuePomGeneratorConfig(options: VuePomGeneratorPluginOptions): VuePomGeneratorPluginOptions {
  return options;
}

export function defineNuxtPomGeneratorConfig(options: NuxtPomGeneratorPluginOptions): NuxtPomGeneratorPluginOptions {
  const markedOptions = { ...options } as NuxtPomGeneratorPluginOptions & { [nuxtConfigMarker]?: true };
  Object.defineProperty(markedOptions, nuxtConfigMarker, {
    value: true,
    enumerable: false,
  });
  return markedOptions;
}

export { VUE_POM_GENERATOR_READY_EVENT } from "./plugin/types";

export type {
  ExistingIdBehavior,
  ExistingIdBehaviorByComponent,
  ExistingIdBehaviorConfig,
  IncludeFilePredicate,
  MissingSemanticNameBehavior,
  NuxtPomGeneratorPluginOptions,
  PomGeneratorPluginOptions,
  PomNameCollisionBehavior,
  VuePomGeneratorPluginOptions,
  VuePomGeneratorRuntimeOptions,
  VuePomGeneratorRuntimeAnnotatorOptions,
  VuePomGeneratorRuntimeAnnotatorUiOptions,
} from "./plugin/types";
