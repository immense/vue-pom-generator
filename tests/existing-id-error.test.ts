import { describe, it, expect } from "vitest";
import { createVuePomGeneratorPlugins } from "../index";
import path from "node:path";
import process from "node:process";
import type { NodeTransform } from "@vue/compiler-core";
import type { Plugin, PluginOption } from "vite";
import { compileScript, compileTemplate, parse } from "@vue/compiler-sfc";

type VuePluginWithOptions = Plugin & {
  api?: {
    options?: {
      template?: {
        compilerOptions?: {
          nodeTransforms?: NodeTransform[];
        };
      };
    };
  };
};

function getRuntimeNodeTransforms(plugins: PluginOption[]): NodeTransform[] {
  const vuePlugin = plugins.find((p): p is VuePluginWithOptions =>
    typeof p === "object" && p !== null && "name" in p && p.name === "vite:vue"
  );
  const transforms = vuePlugin?.api?.options?.template?.compilerOptions?.nodeTransforms;
  if (!transforms?.length) {
    throw new Error("Could not find the Vue runtime transform");
  }
  return transforms;
}

function compileSfc(plugins: PluginOption[], code: string, id: string): void {
  const filename = id.replace(/\\/g, "/");
  const { descriptor, errors } = parse(code, { filename });
  if (errors.length) {
    throw new Error(errors.map(String).join("\n"));
  }
  const script = descriptor.script || descriptor.scriptSetup
    ? compileScript(descriptor, { id: filename })
    : undefined;
  const compiled = compileTemplate({
    id: filename,
    filename,
    source: descriptor.template?.content ?? "",
    compilerOptions: {
      prefixIdentifiers: true,
      inline: !!descriptor.scriptSetup,
      bindingMetadata: script?.bindings,
      expressionPlugins: ["typescript"],
      nodeTransforms: getRuntimeNodeTransforms(plugins),
    },
  });
  if (compiled.errors.length) {
    throw new Error(compiled.errors.map(String).join("\n"));
  }
}

describe("existingIdBehavior: 'error'", () => {
  it("halts compilation (throws) when an existing data-testid is found", () => {
    const plugins = createVuePomGeneratorPlugins({
      injection: {
        existingIdBehavior: "error",
        componentDirs: ["."],
      },
      generation: false,
    });

    // Create a mock SFC with an existing data-testid
    const code = `<template><button data-testid="existing">Click me</button></template>`;
    const id = path.resolve(process.cwd(), "TestComponent.vue");

    // Using string matching instead of RegExp literal to satisfy linting rules.
    const expectedError = "remove-existing-test-id-attributes rule and --fix";

    expect(() => compileSfc(plugins, code, id)).toThrow(expectedError);
  });

  it("allows a named component to override the default behavior", () => {
    const plugins = createVuePomGeneratorPlugins({
      injection: {
        existingIdBehavior: {
          default: "error",
          components: {
            TestComponent: "overwrite",
          },
        },
        componentDirs: ["."],
      },
      generation: false,
    });

    const code = `<template><button data-testid="existing" @click="save">Save</button></template>`;
    const id = path.resolve(process.cwd(), "TestComponent.vue");

    expect(() => compileSfc(plugins, code, id)).not.toThrow();
  });
});

describe("existingIdBehavior: 'preserve'", () => {
  it("halts compilation when preserving an existing data-testid on wrappers that require option-data-testid-prefix", () => {
    const plugins = createVuePomGeneratorPlugins({
      injection: {
        existingIdBehavior: "preserve",
        componentDirs: ["."],
        nativeWrappers: {
          MyRadioGroup: {
            role: "radio",
            requiresOptionDataTestIdPrefix: true,
          },
        },
      },
      generation: false,
    });

    const code = `<template><MyRadioGroup data-testid="database-type" v-model="selectedGroup" /></template>`;
    const id = path.resolve(process.cwd(), "TestComponent.vue");

    const expectedError = "existingIdBehavior=\"preserve\" cannot safely preserve nested option ids";

    expect(() => compileSfc(plugins, code, id)).toThrow(expectedError);
  });
});
