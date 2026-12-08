// Startup benchmark for the plugin.
//
// Run after `npm run build`:
//   node scripts/bench-startup.mjs [components] [wrappersPerComponent]
//
// It creates a disposable app whose components use wrapper components heavily,
// then measures the two passes an app pays for at startup:
//   1. the one-shot generation an app may await inside its vite.config,
//   2. a dev server, whose configureServer runs the initial scan and generation.
//
// The same app is measured with generation enabled and disabled so the plugin's
// own cost is visible. Pass --max-total-ms=<n> to fail when the total regresses.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { createLogger, createServer } from "vite";
import {
  createVuePomGeneratorPlugins,
  generateVuePoms,
} from "@immense/vue-pom-generator";

const componentCount = Number(process.argv[2] ?? 200);
const wrapperCount = Number(process.argv[3] ?? 8);
const maxTotalArg = process.argv.find(argument => argument.startsWith("--max-total-ms="));
const maxTotalMs = maxTotalArg ? Number(maxTotalArg.slice("--max-total-ms=".length)) : null;

assert(Number.isInteger(componentCount) && componentCount >= 2, "components must be an integer >= 2");
assert(Number.isInteger(wrapperCount) && wrapperCount >= 1, "wrappers must be an integer >= 1");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "vue-pom-startup-bench-"));
const sourceDir = path.join(root, "src/components");
const viewsDir = path.join(root, "src/views");
fs.mkdirSync(sourceDir, { recursive: true });
fs.mkdirSync(viewsDir, { recursive: true });
fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}');

// Wrappers forward fallthrough attributes to a real control. Resolving their
// contract is the most expensive part of compiling a component that uses them.
for (let i = 0; i < wrapperCount; i++) {
  fs.writeFileSync(path.join(sourceDir, `Wrapper${i}.vue`), `
<template>
  <button v-bind="$attrs"><slot /></button>
</template>
<script setup>
defineOptions({ inheritAttrs: false })
</script>
`);
}

const wrappersUsed = Array.from({ length: wrapperCount }, (_, i) => i);
for (let i = 0; i < componentCount; i++) {
  const wrappers = wrappersUsed
    .map(wrapper => `<Wrapper${wrapper} @click="onAction${wrapper}">Action ${wrapper}</Wrapper${wrapper}>`)
    .join("\n  ");
  const handlers = wrappersUsed.map(wrapper => `function onAction${wrapper}() {}`).join("\n");
  fs.writeFileSync(path.join(sourceDir, `Widget${i}.vue`), `
<template>
  <div>
  ${wrappers}
  <button @click="onPrimary">Primary</button>
  </div>
</template>
<script setup>
${handlers}
function onPrimary() {}
</script>
`);
}

for (let i = 0; i < 3; i++) {
  fs.writeFileSync(path.join(viewsDir, `Page${i}.vue`), `
<template>
  <main>
    <Widget0 />
    <Widget1 />
  </main>
</template>
`);
}

const options = {
  vuePluginOwnership: "internal",
  logging: { verbosity: "info" },
  injection: {
    componentDirs: ["src/components"],
  },
  generation: {
    emit: ["ts"],
    playwright: { fixtures: true, outputStructure: "split" },
  },
};

const phases = { scanMs: 0, generateMs: 0 };
const logger = createLogger("info", { allowClearScreen: false });
const originalInfo = logger.info.bind(logger);
logger.info = (message, logOptions) => {
  const scan = /compile\(startup\): \d+\/\d+ files in ([\d.]+)ms/.exec(message);
  if (scan) phases.scanMs = Math.round(Number(scan[1]));
  const generate = /generate\(startup\): .* in ([\d.]+)ms/.exec(message);
  if (generate) phases.generateMs = Math.round(Number(generate[1]));
  originalInfo(message, logOptions);
};

async function measureDevStartup(withGenerator) {
  const started = performance.now();
  const server = await createServer({
    root,
    configFile: false,
    publicDir: false,
    logLevel: "error",
    customLogger: logger,
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins: withGenerator ? createVuePomGeneratorPlugins(options) : [],
  });
  const elapsed = performance.now() - started;
  await server.close();
  return Math.round(elapsed);
}

const oneShotStarted = performance.now();
await generateVuePoms(options, { root, logLevel: "error" });
const oneShotMs = Math.round(performance.now() - oneShotStarted);

const scanAndGenerateMs = await measureDevStartup(true);
const devStartupMs = await measureDevStartup(false);

const total = oneShotMs + scanAndGenerateMs;
const report = {
  components: componentCount,
  wrappers: wrapperCount,
  oneShotMs,
  scanMs: phases.scanMs,
  generateMs: phases.generateMs,
  devStartupMs: scanAndGenerateMs,
  devStartupWithoutPluginMs: devStartupMs,
  totalMs: total,
};

console.log(JSON.stringify(report));

if (maxTotalMs !== null && total > maxTotalMs) {
  console.error(`startup regression: total ${total}ms exceeds the ${maxTotalMs}ms budget`);
  process.exitCode = 1;
}

fs.rmSync(root, { recursive: true, force: true });
