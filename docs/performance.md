# Performance

This document records how startup cost is measured, what the plugin currently
spends its time on, and how to check a change against those numbers.

## What startup costs

Measured on a large application: 766 `.vue` files in the configured source
directories and 1,550 generated `.g.ts` outputs. Windows 11, Node 25.8.2,
Vite 8.3.5.

| Phase | Time |
| --- | ---: |
| One-shot `generateVuePoms()`, awaited by the app's `vite.config.ts` | 49.2 s |
| Dev server `startup total` (blocks readiness) | 51.9 s |
| Router introspection, per call | 2.6-6.5 s |
| Scanning and compiling 766 SFCs | 44.4 s |
| Generating 1,550 outputs | 3.1 s |
| `vite` ready with the plugin, against 3.7 s without it | 117.8 s |

The scan dominates. Most of the scan time is not Vue compilation: it is
resolving wrapper contracts, that is, working out where a component forwards
its fallthrough attributes. Compiling the same 766 files takes 41.0 s with
wrapper search roots configured and 6.3 s without them.

## Running the benchmark

```sh
npm run build
npm run bench:startup -- 300 8
```

The arguments are the number of generated components and the number of wrapper
components each one uses. The script creates a disposable app in a temp
directory, measures a one-shot generation and a dev server startup, then prints
one JSON line:

```json
{"components":300,"wrappers":8,"oneShotMs":3175,"scanMs":1588,"generateMs":453,"devStartupMs":2060,"devStartupWithoutPluginMs":4,"totalMs":5235}
```

Pass `--max-total-ms=<n>` to make the script exit non-zero when the combined
one-shot and dev-startup time exceeds a budget.

## Measuring a real application

Set the plugin's info logging in your Vite config:

```ts
createVuePomGeneratorPlugins({
  logging: { verbosity: "info" },
  // ...your other options
})
```

Then start the dev server as usual. The log then contains these lines:

- `scan(startup): found N .vue files ...`
- `compile(startup): N/N files in <ms> (components=N)`
- `generate(startup): components=N in <ms>`
- `startup total: <ms>`

Vite's own `ready in` line includes route introspection and, when
`dev.awaitInitialGeneration` is set, the initial scan and generation. By
default the scan and generation run in the background, so `ready in` no longer
waits for them; the `startup total` line then appears after the server starts.

## Current work

Startup cost is tracked in
[#95](https://github.com/immense/vue-pom-generator/issues/95). The sub-issues
describe each change and its expected effect.

## Builds

A build compiles each SFC once through the app's Vue plugin. The runtime node
transform both injects test ids and collects metadata; files outside the build
graph are compiled from disk during `buildEnd`.

Component names, configured roots, source-scope checks, and normalized file
paths are cached for the lifetime of the plugin. A build resets caches when the
Vite config resolves and again at each `buildStart` (so watch rebuilds re-read
changed files), then reuses contracts without re-stat-ing each wrapper file for
every compiled component.

Filesystem walks during `buildEnd` run concurrently, skip canonical path
resolution for files already seen by the build transform, and generated outputs
are verified and written with bounded async I/O and directory listings.

Route introspection transpiles the router graph in-process instead of creating
a Vite SSR server. Its imports are evaluated lazily, so modules only reachable
from navigation guards are not loaded, and the Vue runtime and Vue Router are
loaded directly rather than through Node's package resolver.
