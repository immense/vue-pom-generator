# @immense/vue-pom-generator

`@immense/vue-pom-generator` is a Vite plugin for Vue 3 that does two compile-time jobs:

1. it injects a test-id attribute into interactive elements in `.vue` templates
2. it turns the collected ids into a Page Object Model library for Playwright, with aggregated or split TypeScript output, optional Playwright fixtures, and optional C# output

If you already use Playwright with `getByTestId`, the point is simple: this package removes the repetitive work of keeping test ids in sync with Vue templates and then hand-writing page objects around those ids.

## What this does

- **Injects test ids during Vue compilation, not at runtime.** It hooks into the Vue template compiler and rewrites the compiled template output.
- **Uses real template signals to name ids and methods.** Click handlers, `v-model`, `id`/`name`, `:to`, wrapper configuration, and a few targeted fallbacks all feed the generated API.
- **Generates TypeScript POM output as either one aggregate or split per class, always with a stable `index.ts` barrel.**
- **Describes generated Playwright locators** with deterministic human-readable labels via `Locator.describe()`.
- **Can generate Playwright fixtures** so tests can request `userListPage` instead of constructing `new UserListPage(page)` manually.
- **Captures generator-aware failure diagnostics before fixture teardown** and prints the relevant DOM, accessibility tree, browser errors, generated methods, and isolated rerun command to stdout.
- **Can fail fast on unnameable wrapper-button actions** so complex inline handlers do not silently degrade into low-signal generated APIs.
- **Can emit a single C# POM file** for Playwright .NET consumers.
- **Exposes `virtual:testids` and `virtual:pom-manifest`** so your app can inspect collected ids and generated POM metadata at runtime.
- **Ships ESLint rules** to remove legacy manually-authored test ids, ban raw `page` fixture usage in spec callbacks, and discourage raw locator actions on generated getters.

## What this does not do

- **It is not a runtime DOM crawler.** It only knows what it can learn from Vue SFC templates and router introspection.
- **It does not execute arbitrary wrapper data flow.** It understands Vue's normal fallthrough patterns, direct `useAttrs()` aliases, explicit configured-test-id forwarding, and simple helpers that omit named attributes. Polymorphic or third-party controls can still need `injection.nativeWrappers` overrides.
- **It cannot infer query-value types from arbitrary route-props code.** Generated `goTo()` accepts discovered query keys as optional `string | number` values; callers still choose and supply the values appropriate for their application.
- **It does not auto-attach every file in `pom/custom`.** Custom helpers are imported, but they only affect generated classes when you explicitly configure attachments, or when they match the built-in `Toggle` / `Checkbox` widget conventions.
- **It does not make override classes globally replace generated classes.** `pom/overrides` only changes generated fixture instantiation. Direct imports from the generated barrel still give you the generated class unless you import your override yourself.
- **The C# emitter is not feature-parity with the TypeScript emitter.** It emits locator/action classes, but not Playwright fixtures, not helper attachments, and not the same route helper surface.

## A minimal Vue example

Given a view like this:

```vue
<!-- src/views/UserEditorPage.vue -->
<template>
  <form>
    <input v-model="emailAddress" />
    <button @click="save">Save</button>
  </form>
</template>
```

The current implementation will generate a surface in this shape:

```html
<input data-testid="UserEditorPage-EmailAddress-input">
<button data-testid="UserEditorPage-Save-button">Save</button>
```

```ts
export class UserEditorPage extends BasePage {
  get EmailAddressInput() { /* Playwright locator */ }
  get SaveButton() { /* Playwright locator */ }

  async typeEmailAddress(text: string, annotationText = "") { /* ... */ }
  async clickSave(wait: boolean = true, annotationText = "") { /* ... */ }
}
```

That example is intentionally small, but it shows the real contract:

- the Vue template stays close to normal app code
- the test ids are derived at compile time
- the generated class exposes both raw locators and typed action methods

## How ids are actually derived today

The generator does not use one naming trick. It layers several signals.

- **Click actions** prefer semantic handler names such as `save`, `openDetails`, or `runImport`.
- **Click handlers are instrumented** so generated Playwright helpers can wait on deterministic `__testid_event__` runtime events.
- **Inputs and wrapper components** prefer `v-model`, wrapper `valueAttribute`, or related model-like bindings.
- **Native elements** also consider `id` / `name` attributes.
- **Router links / `:to` bindings** can contribute route-based naming and typed navigation return types when the target can be resolved.
- **Wrapper components** are inferred from the rendered element that actually receives Vue fallthrough attributes; `nativeWrappers` supplies exceptional overrides.
- **Fallback naming exists, but it is intentionally conservative.** That is why `generation.nameCollisionBehavior` exists.
- **Wrapper-action generation fails fast.** The generator blocks button-like wrapper `:loadAction` (legacy `:handler`, or a wrapper-declared `actionProp`) expressions that it cannot turn into a semantic action name, and fails when a wrapper that declares `actionProp` is used without that binding (or `@click`).

Wrapper inference follows the public attribute contract instead of scanning for an arbitrary interactive descendant. It recognizes automatic single-root fallthrough, `v-bind="$attrs"`, aliases returned by `useAttrs()`, explicit forwarding such as `:data-testid="$attrs['data-testid']"`, and simple helpers that copy all attributes except named keys. The role comes from that target's explicit static ARIA role first, then its native HTML semantics. This means `<button role="tab">` is a tab, while an editable `<input role="combobox">` retains input behavior so generated actions fill it instead of calling native `selectOption()`. A `<div><button>...</button></div>` is not misclassified as a button wrapper because the caller's test id lands on the `<div>`. Nested wrappers are followed recursively. Polymorphic targets with different roles are deliberately left unresolved; configure `nativeWrappers` when one stable generated role is still appropriate.

## Playwright before/after examples

### 1) Raw selectors vs generated POM methods

**Before**

```ts
import { test, expect } from "@playwright/test";

test("saves a user", async ({ page }) => {
  await page.goto("/users/new");
  await page.getByTestId("UserEditorPage-EmailAddress-input").fill("alice@example.com");
  await page.getByTestId("UserEditorPage-Save-button").click();
  await expect(page.getByText("Saved")).toBeVisible();
});
```

**After**

```ts
import { test, expect } from "@playwright/test";
import { UserEditorPage } from "../tests/playwright/__generated__";

test("saves a user", async ({ page }) => {
  const userEditorPage = new UserEditorPage(page);
  await userEditorPage.typeEmailAddress("alice@example.com");
  await userEditorPage.clickSave();
  await expect(page.getByText("Saved")).toBeVisible();
});
```

Why this is better:

- selector strings stop leaking into tests
- refactors are localized to generated output instead of every test file
- you still keep access to raw locators when you need them

Without the generator, you still can write stable Playwright tests, but you keep manually maintaining both the selector strings and the page-object layer around them.

### 2) Manual page-object construction vs generated fixtures

**Before**

```ts
import { test, expect } from "@playwright/test";
import { UserListPage } from "../tests/playwright/__generated__";

test("shows the list", async ({ page }) => {
  const userListPage = new UserListPage(page);
  await userListPage.goTo();
  await expect(userListPage.CreateButton).toBeVisible();
});
```

**After**

First compose your project's `test` once. The generator does **not** export a `test` — it
exports `withPomFixtures`, which attaches the generated POM fixtures to a base you own:

```ts
// tests/playwright/test-base.ts
import { test as playwrightTest, expect } from "@playwright/test";
import { withPomFixtures } from "./__generated__/fixtures.g";

// Anything added here is inherited by every spec: console-error capture,
// error-overlay detection, auth, API cleanup, ...
const base = playwrightTest.extend({ /* project-wide fixtures */ });

export const test = withPomFixtures(base);
export { expect };
```

Then specs import `test` from that module:

```ts
import { test, expect } from "../tests/playwright/test-base";

test("shows the list", async ({ userListPage }) => {
  await userListPage.goTo();
  await expect(userListPage.CreateButton).toBeVisible();
});
```

Why this is better:

- less setup noise in tests
- fixture types stay aligned with generated classes
- if `tests/playwright/pom/overrides/UserListPage.ts` exists, the fixture will instantiate that override class automatically
- there is exactly one `test` object in the project, so project-wide fixtures cannot silently
  miss some specs

Without fixtures, you still use the generated POMs, but every test has to construct them manually.

### 3) Nested helper calls vs flattened helper methods

Suppose you have a custom grid helper in `tests/playwright/pom/custom/Grid.ts`.

**Without `flatten`**

```ts
test("filters the grid", async ({ usersPage }) => {
  await usersPage.grid.Search("alice@example.com");
});
```

**With `flatten: true`**

```ts
test("filters the grid", async ({ usersPage }) => {
  await usersPage.Search("alice@example.com");
});
```

Why this is better:

- the test reads like the page API, not the internal helper graph
- the page still keeps the explicit `grid` property when you want it

Without `flatten`, helper composition is still available; it is just more explicit and more nested.

## Install

```sh
npm install @immense/vue-pom-generator
```

Peer Vite support: Vite 5, 6, or 7.

Exports:

- `createVuePomGeneratorPlugins()`
- `vuePomGenerator()` (alias)
- `defineVuePomGeneratorConfig()`
- `defineNuxtPomGeneratorConfig()`
- `@immense/vue-pom-generator/eslint`
- `@immense/vue-pom-generator/playwright/reporter`
- `@immense/vue-pom-generator/router` (browser-safe runtime bridge)

## Basic Vue/Vite setup

```ts
import { defineConfig } from "vite";
import { defineVuePomGeneratorConfig, vuePomGenerator } from "@immense/vue-pom-generator";

const pomConfig = defineVuePomGeneratorConfig({
  vueOptions: {
    script: { defineModel: true, propsDestructure: true },
  },
  logging: { verbosity: "info" },
  injection: {
    attribute: "data-testid",
    viewsDir: "src/views",
    componentDirs: ["src/components"],
    layoutDirs: ["src/layouts"],
    wrapperSearchRoots: ["../shared-ui/src/components"],
    nativeWrappers: {
      AppButton: { role: "button" },
      AppTextField: { role: "input" },
      AppRadioGroup: { role: "radio", requiresOptionDataTestIdPrefix: true },
    },
    skipTestIdGenerationInsideComponents: ["LegacyWidget"],
    existingIdBehavior: "error",
  },
  generation: {
    emit: ["ts", "csharp"],
    csharp: {
      namespace: "MyProject.Tests.Generated",
    },
    outDir: "tests/playwright/__generated__",
    nameCollisionBehavior: "error",
    router: {
      entry: "src/router/index.ts",
      moduleShims: {
        "@/config/app-insights": {
          getAppInsights: () => null,
        },
        "@/stores/alerts": ["useAlertsStore"],
      },
    },
    playwright: {
      fixtures: true,
      outputStructure: "split",
      customPoms: {
        dir: "tests/playwright/pom/custom",
        importAliases: {
          Grid: "UserGridHelper",
        },
        attachments: [
          {
            className: "Grid",
            propertyName: "grid",
            attachWhenUsesComponents: ["DataGrid"],
            attachTo: "pagesAndComponents",
            flatten: true,
          },
        ],
      },
    },
  },
});

export default defineConfig({
  plugins: [...vuePomGenerator(pomConfig)],
});
```

When router-aware generation is enabled, expose the live router only in the environment
where Playwright runs:

```ts
import { exposeRouterForPomNavigation } from "@immense/vue-pom-generator/router";

if (import.meta.env.DEV) {
  exposeRouterForPomNavigation(router);
}
```

### Generate before typechecking

Use the one-shot API when a typechecker needs generated imports before the application
starts. Share the same generator options with your application's Vite configuration:

```ts
// scripts/generate-poms.ts
import { generateVuePoms } from "@immense/vue-pom-generator";
import { pomConfig } from "../pom.config";

await generateVuePoms(pomConfig);
```

Run this script with your TypeScript runner, then run `vue-tsc --noEmit` using `&&`
so generation errors stop the typecheck. `generateVuePoms` always scans the configured
source directories; there is no timestamp cache. It returns only after generation
finishes and rejects on invalid source or output errors. An empty source directory is
valid and removes its previous component outputs; no existing source directories is
an error.

The optional second argument accepts Vite `root`, `mode`, `resolve`, `plugins`, and
`logLevel`. Relative output paths resolve against `root`. The application Vite config
is **not** loaded implicitly: pass only companion plugins needed for generation. For
`vuePluginOwnership: "external"`, include your app-owned `vue()` plugin there. Other
generated declarations, such as those from a component auto-import plugin, remain that
plugin's responsibility.

Internally this uses a generation-only Vite build with no application entry, asset
output, public-directory copy, or application server. It shares source analysis,
compiler metadata, router introspection, and emitters with the regular generator.
It is a Vue entry point, not a replacement for Nuxt's project preparation lifecycle.

### Generated output ownership

Each successful generation records its outputs in
`<generation.outDir>/.vue-pom-generator-outputs.json`. Later runs remove only unchanged
files recorded there that are no longer emitted. This covers renamed/deleted components,
split/aggregate switches, disabled languages, and moved/disabled VTU or fixture outputs.
Handwritten neighbors and files absent from the ownership manifest are never pruned.
An obsolete generated file edited by hand causes an error naming that file; move or
remove it explicitly before regenerating. Output-file/directory symlinks are rejected.

All outputs are rendered and validated before publication. Pruning happens only after
the new files are written. A failed source compilation or emission leaves the previous
files and manifest intact; a filesystem write failure can leave some new files, but
does not prune old ones. Shared `.gitattributes` files remain consumer-owned.

Keep the ownership manifest with its generated output (commit or ignore both together).
The first run does not guess ownership of files produced by older releases. Changing
the primary `generation.outDir` starts a new ownership set; clean the old directory
explicitly. Do not run multiple generation processes against the same output directory.
Calls to `generateVuePoms` in one process must also be awaited sequentially because
router introspection uses process-wide state; overlapping calls fail explicitly.

### Annotator overlay

The generator can inject its floating annotator overlay into either a Vite dev server
or a built application. Keep the environment decision in the Vite config and enable
the metadata and UI together:

```ts
const pomConfig = defineVuePomGeneratorConfig({
  runtime: {
    annotator: {
      enabled: true,
      ui: {
        enabled: true,
        outputDetail: "forensic",
        copyToClipboard: false,
        showComponentTree: true,
      },
    },
  },
});
```

When `runtime.annotator.ui.enabled` is true, the same browser-only client is injected
for both `vite serve` and `vite build`. Disable it for production in your conditional
Vite config when the overlay is intended only for development or preview artifacts.

With `runtime.annotator.enabled`, every native element in a compiled template carries
its own source location in `runtime.annotator.sourceAttribute` (default
`data-v-inspector`), as `<repository-relative-file>:<line>:<column>`. This does not
depend on test ids. Paths use forward slashes and are relative to the nearest directory
containing `.git` above the Vite root, including a worktree's `.git` file. For example,
an app in a monorepo's `frontend/` folder reports `frontend/src/views/Page.vue:44:9`;
a shared package reports `shared/ui/src/components/Button.vue:2:3`.

For an archive or build environment without `.git`, set `runtime.annotator.sourceRoot`
explicitly. An absolute path is used directly; a relative path is resolved against the
Vite root. Missing `.git` without this option is an error. For a Vite root in
`frontend/`, `runtime: { annotator: { enabled: true, sourceRoot: ".." } }` selects its
parent directory. The configured root itself is not emitted in source metadata.

Component usages carry a separate `data-v-pom-usage` attribute (or
`<metadataAttributePrefix>-usage`) in the same path format. Each compiled component
consumes this reserved metadata prop and exposes it on its native elements, including
descendants and multiple roots. This works with `inheritAttrs: false` and explicit
`v-bind="$attrs"`. The element's own source is never replaced by the usage location.
For `Page → Wrapper → Button`, Button's elements report **Source** in `Button.vue`
and **Used at** where Wrapper instantiates Button in `Wrapper.vue`. This nearest
usage wins even when the components share one DOM root. An app root has no usage
site; slotted content keeps the source and usage of the template that authored it.

`<template>` and `<slot>` have no native source stamp. Third-party components may
forward the usage attribute to their DOM roots through Vue's normal attribute
fallthrough; they do not gain an element source location. DOM generated by `v-html`
has no stamps of its own.

While **Select element** is on, including while picking with **Add element**, every
element with a source location gets a subtle dashed outline. Outlines don't shift the
layout and are never drawn on the annotator itself. Unoutlined areas show where there
is no source location. Turn outlines off with **Annotator settings → Outline source
elements** (on by default, remembered in `localStorage`).

The toolbar starts at the bottom right and moves out of the way of visible controls
as the page changes. Add `data-callout-avoid` to reserve space for another region.
Drag the six-dot handle to pin a position for this site. Choose **Annotator
settings → Use automatic position** to clear the pin and resume automatic placement.

Hover and click snap to the nearest element, itself or an ancestor, that has a source
location. The highlight and its label show that element's component and
**Source** and **Used at** locations when available, and a click annotates it.
Hover labels, Preview, and Copy preserve the stamped paths without folder trimming. DOM with no source location on itself or
any ancestor, such as a popup a library appends to `<body>`, is selected as is.

To send annotations somewhere other than the clipboard, register a submit handler at
runtime. Annotator options are serialized into the injected client, so a function can't
go through the Vite config. While a handler is registered, the toolbar shows **Submit**,
which hands over every queued annotation at once, so feedback that only makes sense
together is sent together:

```ts
import type { AnnotatorSubmitHandler } from "@immense/vue-pom-generator";

const submit: AnnotatorSubmitHandler = async (annotations, { pageUrl }) => {
  // Each annotation and reference carries `source` and optional `usageSource`
  // (`<repository-relative-file>:<line>:<column>`), plus its capture-time `pageUrl`.
  await postFeedback(annotations, pageUrl);
  showSuccessToast("Feedback sent");
  return true; // only an explicit true is a success; anything else retains the queue
};

window.__VUE_POM_GENERATOR_ANNOTATOR_SUBMIT__ = submit;
window.__VUE_POM_GENERATOR_ANNOTATOR_RUNTIME__?.refresh(); // if the overlay is already mounted
```

The package types declare both window properties, so no local `declare global` is
needed. The handler is invoked synchronously from the button click, before the overlay
awaits anything — open popups (`window.open`) before your handler's first `await`.
Only an explicit `true` counts as a successful submit. The app owns success UI:
returning or resolving `true` suppresses the annotator's **Submitted** toast so it
does not cover the app's success message. Any other return (`false`,
`undefined`) or a throw retains the queue and shows a **Submit failed** toast.
Thrown errors are also logged to the console with a `[vue-pom-generator]` prefix
for diagnostics. On success, exactly the submitted records that are still unchanged
are cleared — new
drafts and drafts edited while the submit was pending are kept (records are matched
by id and submitted content), so a retry hands over the same records with the same
ids. The Submit button is disabled while a submit is in flight.
Without a handler, there is no Submit button and the queue is kept.
Remove the handler and call `refresh()` again to hide the button.

The handler owns authentication, transport, and retry policy. Return `true` only
after the destination confirms acceptance. A timeout or a closed popup does not
prove that a remote write failed: retain the queue and reuse the same submission
identifier until the destination confirms a receipt. The annotator itself makes no
network requests and does not store destination credentials.

### Notes with multiple element references

Select an element to start a note. Its reference appears as an inline pill in the
**Comment** editor. Place the cursor anywhere in the comment and choose **Add
element**, then pick another element on the page. The new pill replaces the selected
text or is inserted at the cursor. **Stop selecting** cancels a pick and returns to
the draft. Remove a pill with its **×** button or by deleting it in the editor.

The exported `FormattedAnnotation` type adds an optional `references` array of
`AnnotationReference` objects. Each reference has an `id` (stable within its note),
`targetLabel`, and its own optional `source`, `usageSource`, `component`, `uiText`, `locator`,
`domHint`, and capture-time `pageUrl`. For example:

```ts
import type { FormattedAnnotation } from "@immense/vue-pom-generator";

const note: FormattedAnnotation = {
  id: "annotation-1",
  comment: "Swap [element1: SaveButton] with [element2: CancelButton]",
  targetLabel: "SaveButton",
  source: "src/components/SaveButton.vue:10:3",
  usageSource: "src/views/Page.vue:44:9",
  component: "SaveButton",
  locator: 'near `[data-testid="save"]`',
  pageUrl: "https://example.com/settings",
  references: [
    {
      id: "element1",
      targetLabel: "SaveButton",
      source: "src/components/SaveButton.vue:10:3",
      component: "SaveButton",
      locator: 'near `[data-testid="save"]`',
      pageUrl: "https://example.com/settings",
    },
    {
      id: "element2",
      targetLabel: "CancelButton",
      source: "src/components/CancelButton.vue:20:5",
      component: "CancelButton",
      locator: 'near `[data-testid="cancel"]`',
      pageUrl: "https://example.com/settings",
    },
  ],
};
```

`comment` stays a plain string: a pill is serialized as
`[<id>: <targetLabel>]` (whitespace in the label is collapsed to spaces). These
readable tokens identify the matching entries in `references`; preserve both fields
when storing or forwarding a note. The array follows first appearance in the comment.
Removing a pill removes its reference when no occurrences remain; other pills keep
their IDs. A comment without pills has an empty array. The existing top-level target
fields and marker position continue to describe the original selected element, even
if its pill is removed. No existing fields are renamed or removed.

Previously saved records may omit `references` and continue to load, edit, copy, and
submit as single-target notes. New notes include a reference for the initial element.
**Copy**, **Preview**, and the submit hook all include every reference. Copied output
adds a section per reference with its source, component, target, and locator when
available; forensic output also includes each DOM hint. The hook receives the full
`references` array with the readable `comment`, so consumers can pass the annotation
object through unchanged. Edits to references during submission keep the edited note
in the queue, just like edits to its comment.

## Basic Nuxt setup

```ts
import { defineNuxtConfig } from "nuxt/config";
import { defineNuxtPomGeneratorConfig, vuePomGenerator } from "@immense/vue-pom-generator";

const pomConfig = defineNuxtPomGeneratorConfig({
  generation: {
    outDir: "tests/playwright/__generated__",
  },
});

export default defineNuxtConfig({
  vite: {
    plugins: [
      ...vuePomGenerator(pomConfig),
    ],
  },
});
```

Nuxt projects are auto-detected from standard project artifacts, and their pages/layouts/components are resolved from Nuxt's own config. That means custom page directories such as `dir.pages = "views"` come from `nuxt.config`, while component directories are picked up automatically from Nuxt conventions/config. `defineNuxtPomGeneratorConfig(...)` is optional, but it keeps the config surface Nuxt-specific at type-check time.

### Important Vite ownership rule

By default, this package creates and returns its own `@vitejs/plugin-vue` instance.

That means:

- **standard Vue app**: spread `...vuePomGenerator(config)` and do **not** separately pass `vue()` into the same helper
- **app-owned Vue plugin / Nuxt / special Vite setup**: set `vuePluginOwnership: "external"`, add `vue()` yourself, and let this package patch the resolved Vue plugin instead

Example:

```ts
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vite";
import { defineVuePomGeneratorConfig, vuePomGenerator } from "@immense/vue-pom-generator";

const pomConfig = defineVuePomGeneratorConfig({
  vuePluginOwnership: "external",
});

export default defineConfig({
  plugins: [
    vue(),
    ...vuePomGenerator(pomConfig),
  ],
});
```

Nuxt-style routing also uses the resolved app-owned Vue plugin. In practice, Nuxt projects are auto-detected and use external Vue plugin ownership automatically.

## What gets generated

By default, generation writes to `tests/playwright/__generated__`.

TypeScript output:

- default (`generation.playwright.outputStructure: "aggregated"`):
  - `page-object-models.g.ts` — aggregated generated classes
  - `index.ts` — stable barrel re-exporting `page-object-models.g`
- split mode (`generation.playwright.outputStructure: "split"`):
  - one `*.g.ts` file per generated class
  - `index.ts` — stable barrel re-exporting the split files
- `_pom-runtime/` — copied runtime support files used by the generated TypeScript output in either mode

Optional Playwright fixture output:

- `fixtures.g.ts` next to the POMs by default
- `pom-manifest.g.ts` — a Node-importable map from Vue source/test ids to generated methods
- `component-graph.json` — component usage and route edges, when `generation.playwright.componentGraph` is on (see [Component usage graph](#component-usage-graph-component-graphjson))
- or a custom directory / file path when configured

Optional C# output:

- `page-object-models.g.cs`

If you emit outside a `__generated__` path, the generator also manages `.gitattributes` entries for generated files.

## Fast, loud Playwright failures

Generated fixtures install a failure capture around the browser page. On every unexpected failed attempt, before Playwright destroys the browser context, it captures within one five-second total budget:

- the URL and page title
- rendered generated test ids with visible/hidden and enabled/disabled state
- the best matching generated POM and its method catalog
- the most recent generated action and all test-id candidates it expected
- an accessibility snapshot
- buffered browser console errors, uncaught page errors, failed requests, and HTTP error responses
- a screenshot and structured JSON attachment

Add the reporter to print this as one bounded, LLM-friendly stdout block. In GitHub Actions, compose Playwright's built-in `github` reporter for canonical line annotations:

```ts
import { defineConfig } from "@playwright/test";

export default defineConfig({
  expect: { timeout: 5_000 },
  reporter: process.env.CI
    ? [
        ["github"],
        ["@immense/vue-pom-generator/playwright/reporter"],
      ]
    : [
        ["list"],
        ["@immense/vue-pom-generator/playwright/reporter"],
      ],
  use: {
    actionTimeout: 5_000,
    navigationTimeout: 5_000,
    trace: "retain-on-first-failure",
  },
});
```

The report ends with a file-and-line-targeted command that includes `--max-failures=1`. Method availability is descriptive only: `absent`, `hidden`, or `disabled` can be a valid state for the current page.

Animations and presentation delays are disabled by default. Recording/demo projects can opt in through the generated `animation` fixture option; ordinary tests use Playwright's actionability checks without forced clicks. Before clicking, generated actions also await finite CSS animations on the target's ancestor chain (bounded by five seconds). This covers overlays that are visible to Playwright while their component library still suppresses input during an opening transition; infinite decorative animations are ignored.

## Recommended Playwright lint rules

The ESLint export composes its generator-specific conventions with `eslint-plugin-playwright`. The flat recommended config treats manual sleeps, `networkidle`, selector waits, forced actions, and non-web-first assertions as errors:

```ts
import { recommendedPlaywrightConfig } from "@immense/vue-pom-generator/eslint";

export default [
  ...recommendedPlaywrightConfig,
];
```

It enables `playwright/no-wait-for-timeout`, `playwright/no-networkidle`, `playwright/no-wait-for-selector`, `playwright/no-force-option`, and `playwright/prefer-web-first-assertions` alongside the generated-POM rules. Presentation waits inside the generator's explicitly enabled animation runtime are not test-authored waits and remain isolated there.

## Actual Vite dev/build behavior

This is important if you are deciding whether the tool will fit into a real codebase.

- **Dev server:** on startup, it scans the configured Vue page/component/layout directories (or the directories resolved from Nuxt config in Nuxt mode), compiles each `.vue` file into a snapshot, writes the configured TypeScript outputs once, then batches add/change/delete events and regenerates incrementally. The scan result is cached under `node_modules/.cache/vue-pom-generator`, so a restart with no changed files skips compilation. After route introspection the scan runs in the background: the server accepts requests while generation continues, then sends a `vue-pom-generator:ready` WebSocket event carrying `{ components: <count> }`. Set `dev: { awaitInitialGeneration: true }` if your app imports generated files during startup and must wait. That mode also fails Vite startup when the initial generation fails, so a broken component shows up as a startup error rather than as a server that is missing some generated files.
- **Build:** it generates from the richest build pass it sees, which matters because Vite can run multiple passes (for example SSR plus client). The generator avoids letting a thinner pass clobber a richer one.
- **Always-on virtual modules:** `virtual:testids` and `virtual:pom-manifest` are registered whether generation is enabled or disabled.
- **Generation can be disabled:** `generation: false` still keeps compile-time test-id injection and the virtual modules, but skips emitted POM files.

## Router-aware navigation: the real semantics

This package has two router-related behaviors, and they are easy to overstate.

### 1) Typed navigation methods from `:to`

When the generator can statically resolve a `:to` target, it can emit navigation methods that return the target POM type.

That enables patterns like:

```ts
await userListPage.goToCreateUser().typeEmailAddress("alice@example.com");
```

What is actually supported well today:

- literal string paths, such as `:to="'/users'"`
- object literals with `name` or `path`, such as `:to="{ name: 'users' }"`
- object literals with `params` keys, enough for target-type resolution

What is not fully supported:

- arbitrary computed `:to` expressions
- parameter-aware `goToSelf()` URL filling
- inferring query-value types from arbitrary route-props transformations

### 2) View-level `route`, `goTo()`, and `goToSelf()`

When `generation.router` is enabled, each view POM gets:

- `static readonly route: { template: string } | null`
- a typed `async goTo(...)` whose flat input includes discovered path params and optional query keys
- `async goToSelf()`

For a route such as:

```ts
{
  path: "/users/:userId",
  name: "user-details",
  component: UserDetailsPage,
  props: route => ({
    userId: route.params.userId,
    tab: route.query.tab,
  }),
}
```

the generated method is shaped like this:

```ts
goTo(params: { userId: string | number; tab?: string | number }): Promise<void>
```

`goTo({ userId: 42, tab: "activity" })` partitions the flat input into Vue Router's
`params` and `query` records. On a cold page it boots the application, waits for Vue
Router's initial navigation to settle, and then uses `router.push`; warm pages use the
same awaited push without booting again.

Important caveats:

- `goToSelf()` calls `page.goto(...)`, resolving the route template against `PLAYWRIGHT_RUNTIME_BASE_URL`, `PLAYWRIGHT_TEST_BASE_URL`, or `VITE_PLAYWRIGHT_BASE_URL` when those runtime env vars are present
- unlike `goTo()`, a dynamic `goToSelf()` template like `/users/:id` stays `/users/:id`
- if a component is matched by multiple routes, the generator currently picks one route template (the shortest one)
- when a component has both a paramless route and a route whose path params are all optional, pass at least one path-param key (it may be `undefined`) to select the parametrized route; a query-only object selects the paramless route

### Why `moduleShims` exists

Vue-router introspection loads your router entry in-process, with lazy module edges so imports only used by uncalled guards are not evaluated. Real routers often still import browser-only or application-only modules that should be replaced during route discovery.

`moduleShims` exists so you can replace those imports just for route discovery.

- `string[]` means “create no-op exported functions with these names”
- `Record<string, fn>` means “use these exact shim implementations”
- wildcard `*` exports are not supported
- only direct, default, and namespace imports are evaluated lazily; `export * from` re-exports are evaluated eagerly and should be shimmed if they reach browser-only modules
- `import.meta.glob(...)` is not expanded during router introspection; use explicit imports for route components, or shim the module
- relative imports may use explicit `.js`, `.mjs`, `.cjs`, `.mts`, or `.cts` extensions; TypeScript sources are also tried when resolving those paths (`.js` to `.ts`/`.tsx`, `.mjs` to `.mts`/`.ts`/`.tsx`, and `.cjs` to `.cts`/`.ts`/`.tsx`)
- if a router module fails to compile or evaluate, the error includes the module file path and keeps the original error as `cause`

Without `moduleShims`, router introspection can fail even though your app itself runs fine.

## `pom/custom` and `pom/overrides`: what those folders really mean

These two directories solve different problems.

### `pom/custom`

Default: `tests/playwright/pom/custom`

This directory is for handwritten helper classes that the generated TypeScript output can import.

It is the default helper directory even if you omit `generation.playwright.customPoms` entirely.

Actual current behavior:

- the generator scans the directory **non-recursively**
- it imports top-level `.ts` files only
- it expects the file basename to match the exported class name (`Grid.ts` → `export class Grid {}`)
- the helper files are available to generated output; they are **not** automatically attached everywhere

What it is for:

- wrappers around third-party widgets
- reusable page fragments with custom methods
- helper objects you want attached conditionally to generated pages/components

What it is not:

- a magic auto-discovery system that wires every helper into every page
- a replacement for `attachments`

### Registering custom POMs as fixtures (`customPoms.fixtures`)

Handwritten page-level POMs can be injected like generated ones. List their class names in `customPoms.fixtures`:

```ts
generation: {
  playwright: {
    fixtures: true,
    customPoms: {
      dir: "tests/playwright/pom/custom",
      fixtures: ["SettingsPanel"],
    },
  },
},
```

```ts
// tests/playwright/pom/custom/SettingsPanel.ts
import type { Page } from "@playwright/test";

export class SettingsPanel {
  constructor(private readonly page: Page) {}

  async open() {
    await this.page.getByRole("button", { name: "Settings" }).click();
  }
}

// any spec
test("opens settings", async ({ settingsPanel }) => {
  await settingsPanel.open();
});
```

- each listed class must live in `<dir>/<ClassName>.ts` and be constructible as `new ClassName(page)`
- the fixture name follows the generated convention (`SettingsPanel` → `settingsPanel`), with the same per-test lifecycle
- the fixture is typed on `PomFixtures` (and `CustomPomFixtures`), so specs get autocomplete
- generation fails when a listed class has no file, is listed twice, when its fixture name collides with a generated or built-in fixture, or when `fixtures` is disabled
- helpers that are not listed (for example attachment helpers) are not registered

### `pom/overrides`

Default convention: sibling `overrides/` next to `customPoms.dir`

If `customPoms.dir` is:

```txt
tests/playwright/pom/custom
```

then fixtures look for overrides in:

```txt
tests/playwright/pom/overrides
```

Actual current behavior:

- the override directory is inferred, not separately configurable
- generated fixtures check for `overrides/<ClassName>.ts`
- when the file exists, the fixture instantiates the override class instead of the generated class
- the generated POM barrel does **not** automatically re-export the override in place of the generated class

That means fixture override preference is real, but it is specifically a **fixture-time constructor preference**, not a global import replacement mechanism.

A typical override looks like this:

```ts
// tests/playwright/pom/overrides/UserListPage.ts
import { UserListPage as GeneratedUserListPage } from "../../__generated__";

export class UserListPage extends GeneratedUserListPage {
  async openFirstUser() {
    await this.clickOpen();
  }
}
```

## Helper imports, aliasing, conditional wiring, and `flatten`

This is where most people need precision.

### Helper imports

Every `.ts` file in `customPoms.dir` is available for import from the generated TypeScript output.

Handwritten helpers that extend the generator runtime should use its public entry point:

```ts
import { BasePage } from "@immense/vue-pom-generator/playwright/runtime";

export class DataGrid extends BasePage {
  async selectFirstRow(): Promise<void> {
    await this.page.getByRole("row").nth(1).click();
  }
}
```

Do not import from a consumer's generated `_pom-runtime` directory. That directory is regenerated
and is an implementation detail of the emitted files; the package export is the stable contract for
handwritten POMs.

- in aggregated mode, helper files become imports in the shared aggregate
- in split mode, each generated file imports only the helpers it actually needs

Benefits:

- helpers are typechecked as normal TypeScript
- generated pages can compose them instead of duplicating logic

Without helper imports, generated classes only know about generated pages/components plus the built-in runtime support.

### `importAliases`

`importAliases` changes the **local import identifier** used in generated output.

Example:

```ts
customPoms: {
  importAliases: {
    Grid: "UserGridHelper",
  },
}
```

This is useful when:

- you want a clearer local helper name
- a helper name would otherwise collide with a generated POM class name

Important semantic detail: `attachments[].className` still refers to the helper's real exported class / file basename (`Grid`), **not** the alias (`UserGridHelper`).

Without `importAliases`, the generator uses the basename as-is.

### `importNameCollisionBehavior`

Current options:

- `"error"` (default)
- `"alias"`

Why it exists:

- the aggregated file can import both generated classes and handwritten helpers
- collisions are easy when a helper and a generated class share the same name

What happens:

- `"error"`: generation fails and tells you to rename or alias the helper
- `"alias"`: the generator auto-aliases the helper import (for example `GridCustom`)

Without this option, collisions would quietly create ambiguous generated code.

### Conditional helper wiring (`attachments`)

Attachments decide when a handwritten helper becomes a property on a generated page/component.

Example:

```ts
attachments: [
  {
    className: "Grid",
    propertyName: "grid",
    attachWhenUsesComponents: ["DataGrid"],
    attachTo: "pagesAndComponents",
    flatten: true,
  },
]
```

Actual semantics:

- the helper must exist in `customPoms.dir`
- the generated page/component must use at least one component named in `attachWhenUsesComponents`
- matching is based on the component usage collected from the Vue template, not runtime inspection
- the generated constructor instantiates the helper as `new Helper(page, this)`
- `attachTo` defaults to `"views"`
- `"pagesAndComponents"` is the clearer alias for `"both"`; both spellings are accepted for backward compatibility

Why it exists:

- you usually do not want every helper on every page
- helper attachment is often driven by the presence of a specific UI widget

Without attachments, your helper class can still exist, but generated POMs will not automatically expose it.

Important caveat: if the helper file is missing, the generator currently skips the attachment instead of failing.

### `flatten`

`flatten: true` tells the generator to create pass-through methods on the generated class that forward to the attachment.

If `Grid` has:

```ts
export class Grid {
  constructor(page: Page, owner: object) {}
  Search(text: string) {}
}
```

then the generated page can expose either:

```ts
page.grid.Search("alice@example.com");
```

or, with `flatten: true`:

```ts
page.Search("alice@example.com");
```

Actual current rules:

- only public instance methods are candidates
- method signatures are parsed from the helper class source
- complex/unsupported parameter shapes may prevent flattening for that method
- passthroughs are only emitted when the method name is unambiguous across flatten-enabled attachments
- passthroughs are skipped if they would collide with an existing generated method, attachment property, child component property, or widget property
- `flatten` affects methods, not fields/getters

Without `flatten`, helper composition still works; you just call through the helper property explicitly.

## Semantic, scoped component instances

Generated TypeScript POMs model component **invocations**, not only component types. Each
addressable invocation receives a generator-owned `data-pom-instance` marker on the DOM
root that accepts Vue fallthrough attributes. The child POM is rooted at that marker, so
identical controls in two component instances cannot accidentally select each other.

Instance names come from author-visible semantics, in this order:

1. a static accessible name (`aria-label`, `label`, `title`, or `name`)
2. the identifier bound to `:options`
3. the `v-model` / `:model-value` identifier
4. the component tag as the fallback

The generator tries those candidates in order. If an earlier invocation already owns a
semantic candidate, the later invocation uses its next candidate instead. For example, a
dialog titled `RDP Password` can own `RdpPassword` while its nested copy-input falls back
to `CopyToClipboardInput`. Repeated structural wrappers with no unique candidate are
omitted from composition; their ordinary generated controls are unaffected.

Static invocations become properties. Repeated invocations with a stable `:key` become
methods whose argument selects the instance:

```vue
<DynamicFormField
  v-for="parameter in parameters"
  :key="parameter.name"
  :parameter="parameter"
/>

<ImmyRadioGroup
  aria-label="Override policy options"
  :options="overridePolicyOptions"
/>
```

```ts
form
  .DynamicFormField(parameterName)
  .OnboardingOption
  .OverridePolicyOptions
  .selectByValue(ParameterOverridePolicy.Require);
```

Named slot content is projected onto the component instance that receives the slot. That
is why the example can expose `OnboardingOption` beneath `DynamicFormField` even when an
intermediate form component forwards the slot. The generator only emits this projection
when the receiving boundary and every attached child have one statically provable scope.
Keyed slot owners and keyed projected content fail generation instead of producing a
misleading API. Components that do not forward the marker to a DOM root are omitted from
component-instance composition rather than falling back to page-wide selectors; their
own standalone fixture is still generated normally.

Repeated option controls use their semantic identity automatically:

- radio inputs require `:value` and generate `selectByValue(value)`;
- elements with `role="option"` require `:data-value` and generate a keyed option action;
- other repeated controls continue to use their Vue `:key` identity.

When the template does not expose a finite set of values, the generated option parameter
accepts primitive HTML values (`string | number | boolean | bigint`) so domain enums can be
passed without string conversion.

Use `injection.optionKeyAttribute` only to override those conventions for a component.
Map the component to `"key"` to explicitly use Vue's reconciliation key, or to another
bound attribute such as `"data-option-id"`. A configured binding is required on recognized
option controls; generation fails instead of silently choosing a different identity.

`data-pom-instance` is generator-owned. Do not author it in Vue templates.

## Vue Test Utils component objects

Enable `generation.vueTestUtils` to emit behavior-oriented component objects for mounted
Vue unit tests alongside the Playwright output:

```ts
vuePomGenerator({
  generation: {
    vueTestUtils: {},
  },
});
```

The default output directory is `tests/unit/__generated__`. The consuming project must
install Vue Test Utils 2.x. The test remains responsible for mounting the component and
providing its plugins, props, stubs, and mocks:

```ts
import { mount } from "@vue/test-utils";
import { expect, test } from "vitest";

import DeploymentParametersForm from "@/components/DeploymentParametersForm.vue";
import { DeploymentParametersForm as DeploymentParametersFormPom } from "./__generated__";

test("requires an onboarding parameter", async () => {
  const wrapper = mount(DeploymentParametersForm, { /* project-specific mount options */ });
  const form = new DeploymentParametersFormPom(wrapper);

  await form
    .DynamicFormField(parameterName)
    .OnboardingOption
    .OverridePolicyOptions
    .selectByValue(ParameterOverridePolicy.Require);

  expect(form.DynamicFormField(parameterName).wrapper.text()).toContain("Required");
});
```

The Vue templates mounted by the test must be compiled with the same
`createVuePomGeneratorPlugins(...)` configuration (normally by sharing the Vite plugins
with Vitest). That compilation injects the generator-owned `data-pom-instance` scoping
markers used by semantic component chains.

These generated objects reuse the same semantic instance names, keyed scopes, named-slot
projections, and action names as the Playwright POMs. They expose actions such as
`clickSave()`, `typeName(text)`, and `selectByValue(value)`, not a generated assertion DSL
or the raw Vue component ancestry. Each object exposes its scoped Vue Test Utils `wrapper`
for assertions and uncommon interactions. This keeps assertions in Vitest/VTU while
preventing selectors in the test from escaping the intended component instance.

## Playwright fixtures: actual behavior and caveats

When `generation.playwright.fixtures` is enabled, the generator emits a strongly typed Playwright fixture module.

### The generated module does not own `test`

`fixtures.g.ts` exports `withPomFixtures`, not a ready-made `test`. Owning the `test` object
is a project concern: a project needs exactly one `test` so that project-wide fixtures
(console-error capture, error-overlay detection, auth) are inherited by *every* spec. If the
generator exported its own `test`, a project would end up with two runners and specs would
silently miss whichever fixtures were attached to the other one.

```ts
// tests/playwright/test-base.ts — the single `test` your specs import
import { test as playwrightTest, expect } from "@playwright/test";
import { withPomFixtures } from "./__generated__/fixtures.g";

export const test = withPomFixtures(playwrightTest.extend({ /* project-wide fixtures */ }));
export { expect };
```

The module also exports the fixture types (`PomFixtures`, `GeneratedPageFixtures`,
`GeneratedComponentFixtures`, `PlaywrightOptions`, `PomFactory`, plus `CustomPomFixtures`
when `customPoms.fixtures` is set) and re-exports `expect` for convenience.

What it gives you:

- lower-camel-case fixtures for views (`UserListPage` → `userListPage`)
- lower-camel-case fixtures for component classes too
- lower-camel-case fixtures for handwritten classes listed in `customPoms.fixtures`
- `pomFactory.create(Ctor)` for ad-hoc page-object construction inside tests
- an `animation` option that wires the generated runtime's pointer settings
- per-page `renderers` overrides so you can keep the simple default callout or swap in a custom pointer / callout overlay implementation such as the bundled `floating-ui-callout.ts` renderer

Current caveats:

- `withPomFixtures` requires a base whose test args include Playwright's `page` (i.e. anything derived from `@playwright/test`'s `test`)
- there are no generated `openXPage` helpers; tests call `goTo()` explicitly when available
- override preference only affects fixture construction
- component fixtures are skipped when their lower-camel-case name would collide with reserved Playwright fixture names such as `page`, `context`, `browser`, or `request`
- generic wrapper-only component fallbacks whose best standalone name is just their wrapper class are skipped so parent views/components keep the more meaningful handler-derived API
- an override class still needs a `new (page)`-compatible constructor because that is what fixtures call

By default the runtime uses a simple red fallback bubble. Generated page objects are constructed without renderer options, so to restyle every callout in the process, register a default renderer once (for example in the module that builds your shared `test`). It applies to generated and handwritten page objects alike. A per-instance `renderers.callout` still wins, and `setDefaultCalloutRenderer(undefined)` restores the built-in bubble.

```ts
// tests/playwright/test-base.ts
import { setDefaultCalloutRenderer, type CalloutRenderer } from "@immense/vue-pom-generator/playwright/runtime";

const brandCallout: CalloutRenderer = {
  async show(page, { targetBox, text }) {
    await page.evaluate(({ box, label }) => {
      const el = document.getElementById("my-callout") ?? document.body.appendChild(Object.assign(document.createElement("div"), { id: "my-callout" }));
      el.textContent = label;
      el.setAttribute("style", `position:fixed;z-index:2147483647;pointer-events:none;left:${box.x}px;top:${box.y + box.height + 8}px;padding:8px 12px;background:#1d4ed8;color:#fff;border-radius:6px;`);
    }, { box: targetBox, label: text });
  },
  async hide(page) {
    await page.evaluate(() => document.getElementById("my-callout")?.remove());
  },
};

setDefaultCalloutRenderer(brandCallout);
```

To act around what page objects do, such as moving a video camera with the pointer, register action hooks. Every page object, generated or handwritten, calls them around each pointer move, click and text input, and waits for each one before it continues. They are read as each action runs, so a fixture can set them for one test and pass `undefined` to `setActionHooks` afterwards. Move hooks run only while animations are enabled, since nothing moves otherwise; a pointer's first move, with no position yet, places it on its target (`from` equals `to`).

```ts
import { setActionHooks } from "@immense/vue-pom-generator/playwright/runtime";

setActionHooks({
  // Zoom out before the pointer travels, then in on the target once it stops.
  async beforeMove({ from, to }) { await camera.show(spanning(from, to)); },
  async afterMove({ box }) { await camera.show(box); },
  async afterClick() { await camera.hold(); },
  async beforeInput({ box }) { if (box) await camera.show(box); },
});
```

| Hook | Runs | Gets |
| --- | --- | --- |
| `beforeMove`, `afterMove` | before the pointer starts moving, after it stops | `page`, `target`, `box`, `from`, `to`, `durationMilliseconds` |
| `beforeClick`, `afterClick` | before the click, after it (and after the click instrumentation wait) | `page`, `target`, `box` |
| `beforeInput`, `afterInput` | before the text is typed or filled, after it | `page`, `target`, `box`, `text` |

The example below uses the optional floating-ui renderer so the callout can auto-place around nearby UI and point back to the target with an arrow.

Example floating-ui callout sequence captured from the Playwright fixture coverage:

![Pointer callout sequence](./docs/assets/pointer-callout-sequence.gif)

## TypeScript vs C# output

### TypeScript output

This is the main surface and the most complete implementation.

It includes:

- aggregated page/component classes
- child-component composition
- typed navigation return types from resolvable `:to`
- view-level `route` / `goTo()` / `goToSelf()` when router generation is enabled
- custom helper imports and attachments
- optional Playwright fixtures

### C# output

Enable with:

```ts
generation: {
  emit: ["ts", "csharp"],
}
```

What the C# emitter currently does well:

- emits a single `page-object-models.g.cs`
- generates locator properties and action methods
- handles dynamic test-id interpolation
- supports navigation methods that return target page classes when the target is known

What it currently does **not** do:

- generate Playwright fixtures
- generate helper attachments / flattening
- generate the same view-level `route` / `goToSelf()` helpers as TypeScript
- provide feature parity for click instrumentation (`annotationText` is effectively a no-op there)

So if you need the full ergonomic surface, TypeScript is the first-class output today.

## `virtual:testids`

This package registers a Vite virtual module named `virtual:testids`.

Usage:

```ts
import { pomManifest, testIdManifest } from "virtual:testids";

console.log(testIdManifest.UserEditorPage);
console.log(pomManifest.UserEditorPage.entries);
```

What it contains:

- an object keyed by component name
- `testIdManifest`: each value is a sorted array of collected test ids for that component
- `pomManifest`: richer per-component metadata including source file, generated locator/property names, and generated action names
- each manifest entry also carries `locatorDescription`, which matches the human-readable label used by generated Playwright locators
- each manifest entry may also carry `accessibility`, a compile-time review signal with static metadata, accessible-name hints, and `needsReview`

What it is good for:

- runtime inspection
- analytics / logging helpers that need the current generated ids
- debugging what the generator has collected and generated
- keeping manifest-driven tools aligned with the same locator descriptions shown in Playwright traces

What it is not:

- a generated source file on disk

## `virtual:pom-manifest`

This package also registers `virtual:pom-manifest` for consumers that only want the richer discoverability surface.

Usage:

```ts
import { pomManifest } from "virtual:pom-manifest";

console.log(pomManifest.UserEditorPage.sourceFile);
console.log(pomManifest.UserEditorPage.entries.map(entry => entry.generatedActionNames));
```

What it contains:

- an object keyed by component/page object model class name
- for each component: source file, whether it is a view or component, sorted test ids, and rich entry metadata
- for each entry: test id, semantic name, inferred role, generated property name, generated action names, collected compiler metadata when available, and accessibility review metadata when available

## Component usage graph (`component-graph.json`)

The manifest says what each component contains, not where it is used. Set `generation.playwright.componentGraph: true` (with `fixtures` on) to also write `component-graph.json` next to `pom-manifest.g.ts`. It holds the usage edges, so tools can work out which routes reach a component.

Schema (`version: 1`):

- `components` — keyed by source file, relative to the project root, with `/` separators
  - `name` — the generated component/class name (the key in `pom-manifest.g.ts`)
  - `uses` — source files of the project components this template uses. Tags resolve the same way as for POM generation (component name or file basename; kebab-case tags included). Tags that are not project components, such as built-ins and library components, are left out.
- `routes` — one entry per route record from router introspection; empty when no router is configured
  - `path` — the path pattern as declared (`/users/:id`)
  - `name` — the route name, or `null`
  - `components` — source files the route renders: parent route components first, then the route's own components, named views included. Nuxt pages list their page file.

Keys and lists are sorted, so the file diffs cleanly. The `ComponentGraph` type is exported from the package.

```json
{
  "version": 1,
  "components": {
    "src/components/NavBar.vue": { "name": "NavBar", "uses": ["src/components/users/UserAvatar.vue"] },
    "src/components/users/UserAvatar.vue": { "name": "UsersUserAvatar", "uses": [] },
    "src/layouts/AppShell.vue": { "name": "AppShell", "uses": ["src/components/NavBar.vue"] },
    "src/views/UserDetail.vue": { "name": "UserDetail", "uses": [] }
  },
  "routes": [
    { "path": "/users", "name": null, "components": ["src/layouts/AppShell.vue"] },
    { "path": "/users/:id", "name": "user-detail", "components": ["src/layouts/AppShell.vue", "src/views/UserDetail.vue"] }
  ]
}
```

Routes that reach a component:

```ts
import fs from "node:fs";
import type { ComponentGraph } from "@immense/vue-pom-generator";

const graph: ComponentGraph = JSON.parse(fs.readFileSync("tests/playwright/__generated__/component-graph.json", "utf8"));

function routesReaching(file: string) {
  return graph.routes.filter((route) => {
    const seen = new Set<string>();
    const visit = (current: string): boolean => {
      if (current === file) return true;
      if (seen.has(current)) return false;
      seen.add(current);
      return (graph.components[current]?.uses ?? []).some(visit);
    };
    return route.components.some(visit);
  });
}

routesReaching("src/components/users/UserAvatar.vue"); // both /users routes
```

Unnamed routes are placed in the route tree by resolving their own path pattern. Generation fails with an error if that pattern does not match itself (for example `/items/:id(\\d+)`). Name the route to fix it.

## ESLint rules that actually ship

The package exports `@immense/vue-pom-generator/eslint`.

### `remove-existing-test-id-attributes`

This is the migration rule that pairs with `injection.existingIdBehavior`.

What it does:

- removes explicit static attributes like `data-testid="save-button"`
- removes bound forms like `:data-testid="buttonId"`
- supports custom attribute names such as `data-qa`
- also handles object-literal cases inside Vue SFC expressions/scripts that represent test-id attrs

Why it exists:

- mixed manual/generated ids are hard to reason about
- `existingIdBehavior: "error"` is much more usable when a fixer can clean existing code first

Recommended usage:

1. run the ESLint rule with `--fix`
2. switch `existingIdBehavior` to `"error"`
3. keep the rule in CI so manually-authored ids do not creep back in

Example flat config:

```ts
import vueParser from "vue-eslint-parser";
import { plugin as vuePomGeneratorEslint } from "@immense/vue-pom-generator/eslint";

export default [
  {
    files: ["**/*.vue"],
    languageOptions: {
      parser: vueParser,
      ecmaVersion: 2022,
      sourceType: "module",
    },
    plugins: {
      "@immense/vue-pom-generator": vuePomGeneratorEslint,
    },
    rules: {
      "@immense/vue-pom-generator/remove-existing-test-id-attributes": "error",
    },
  },
];
```

If you use a custom attribute:

```ts
rules: {
  "@immense/vue-pom-generator/remove-existing-test-id-attributes": ["error", { attribute: "data-qa" }],
}
```

### `no-raw-locator-action`

This rule exists too. It flags direct raw Playwright actions on generated PascalCase getters (for example calling `.click()` directly on a generated getter) so teams use the generated action methods instead.

### `no-page-fixture-in-specs`

This rule flags Playwright's default `page` fixture when it is destructured directly in `*.spec.*` test and hook callbacks.

What it does:

- flags `test("...", async ({ page }) => { ... })`
- flags hooks like `test.beforeEach(async ({ page }) => { ... })`
- ignores non-spec files such as custom fixtures/helpers
- ignores POM usage like `dashboardPage.page` because the rule is specifically about the raw fixture entry point

Why it exists:

- fixture-based POM tests are easier to refactor than raw `page`-driven tests
- it catches regressions where tests quietly slide back to `page.goto(...)` / `page.getBy...(...)`
- it makes the generator's Playwright-fixture story enforceable during refactors

Recommended usage:

1. enable generated fixtures in the generator
2. compose a single project `test` with `withPomFixtures` (see the fixtures section) and have specs import it
3. migrate specs from `({ page })` to generated fixtures like `({ dashboardPage })`
4. turn this rule on for `tests/playwright/**/*.spec.ts`

Example flat config:

```ts
import { plugin as vuePomGeneratorEslint } from "@immense/vue-pom-generator/eslint";

export default [
  {
    files: ["tests/playwright/**/*.spec.ts"],
    plugins: {
      "@immense/vue-pom-generator": vuePomGeneratorEslint,
    },
    rules: {
      "@immense/vue-pom-generator/no-page-fixture-in-specs": "error",
      "@immense/vue-pom-generator/no-raw-locator-action": "error",
    },
  },
];
```

## Configuration reference

The sections below follow the actual `VuePomGeneratorPluginOptions` shape from `plugin/types.ts`.

### Top-level options

#### `vueOptions`

- **What it does:** Forwards options to `@vitejs/plugin-vue`.
- **Why it exists:** You still need normal Vue compiler/plugin settings such as `defineModel`, `propsDestructure`, or template compiler tweaks.
- **Benefit:** You do not lose ordinary Vue plugin configuration just because this package owns the Vue plugin by default.
- **Without it:** the Vue plugin uses its normal defaults.
- **Example:**

  ```ts
  vueOptions: {
    script: { defineModel: true, propsDestructure: true },
  }
  ```

#### `vuePluginOwnership`

- **What it does:** Chooses whether this package creates `@vitejs/plugin-vue` itself (`"internal"`) or patches an app-owned plugin (`"external"`).
- **Why it exists:** Some projects want a single explicit `vue()` plugin in their Vite config, and Nuxt relies on the resolved app-owned plugin.
- **Benefit:** Avoids duplicate Vue-plugin setup and makes Nuxt/external ownership work.
- **Without it:** standard Vue apps default to `"internal"`.
- **Example:**

  ```ts
  vuePluginOwnership: "external"
  ```

#### `logging.verbosity`

- **What it does:** Controls package log volume.
- **Why it exists:** Generator startup scans and regen passes can be noisy when you are debugging, but you usually do not want that noise all the time.
- **Benefit:** Lets you turn on useful lifecycle diagnostics without patching the package.
- **Without it:** default is `"warn"`.
- **Example:**

  ```ts
  logging: { verbosity: "debug" }
  ```

### `injection`

`injection` controls compile-time test-id derivation and template rewriting.

#### `injection.attribute`

- **What it does:** Sets the attribute name that is injected and later treated as the test id.
- **Why it exists:** Some teams standardize on `data-testid`, others on `data-qa` or `data-cy`.
- **Benefit:** Keeps the app, Playwright, and generated POMs speaking the same attribute language.
- **Without it:** the generator uses `data-testid`.
- **Example:**

  ```ts
  injection: { attribute: "data-qa" }
  ```

#### `injection.includeFile`

To instrument selected Vue components, supply a predicate that takes the absolute SFC path with symlinks resolved. It narrows the configured source directories or the directories discovered by Nuxt. The compiler injects test IDs into matching files, and the generator scans those files for page object actions. Route discovery still sees the full router, and wrapper inference can read components used by the selected files. Omit the predicate to instrument all files in scope.

```ts
import { realpathSync } from "node:fs";

const pilotFiles = new Set([
  realpathSync(new URL("./components/CompanyDetails.vue", import.meta.url)),
  realpathSync(new URL("./components/SavedViewsMenu.vue", import.meta.url)),
]);

const pomConfig = defineNuxtPomGeneratorConfig({
  injection: { includeFile: filename => pilotFiles.has(filename) },
});
```

#### `injection.viewsDir`

- **What it does:** Tells the generator which directory marks a Vue file as a “view” rather than a reusable component.
- **Why it exists:** Views get page-specific behavior such as `goTo()` / `goToSelf()` and are the main candidates for page fixtures.
- **Benefit:** Keeps page-level APIs separate from shared component APIs.
- **Without it:** the generator treats `src/views` as the view root.
- **Example:**

  ```ts
  injection: { viewsDir: "app/pages" }
  ```

#### `injection.componentDirs`

- **What it does:** Lists the directories that should be treated as reusable component roots.
- **Why it exists:** Vue apps often keep components outside a single catch-all tree, and the generator needs explicit component roots now that generic scan lists are gone.
- **Benefit:** component naming and filesystem supplementation stay aligned with the directories you actually consider components.
- **Without it:** the generator uses `["src/components"]`.
- **Example:**

  ```ts
  injection: { componentDirs: ["src/components", "../shared-ui/src/components"] }
  ```

#### `injection.layoutDirs`

- **What it does:** Lists layout-style Vue directories that should be included in generation and naming.
- **Why it exists:** some Vue apps keep shell components outside `views` and `components`, but still want them in the generated POM graph.
- **Benefit:** layouts participate explicitly without falling back to a generic scan of unrelated folders.
- **Without it:** the generator uses `["src/layouts"]`.
- **Example:**

  ```ts
  injection: { layoutDirs: ["src/layouts"] }
  ```

#### `injection.nativeWrappers`

- **What it does:** Overrides or augments source-derived wrapper contracts.
- **Why it exists:** Polymorphic controls, third-party components without local SFC source, and domain-specific option widgets cannot always expose one role/value contract through static Vue source.
- **Benefit:** You get stable control-specific ids and methods instead of generic component-shaped names.
- **Without it:** ordinary local wrappers are inferred from Vue fallthrough targets and their native/ARIA semantics.
- **Example:**

  ```ts
  injection: {
    nativeWrappers: {
      AppButton: { role: "button" },
      AppTextField: { role: "input" },
      AppSelect: { role: "select", valueAttribute: "name" },
      AppRadioGroup: { role: "radio", requiresOptionDataTestIdPrefix: true },
    },
  }
  ```

##### `nativeWrappers[...].role`

- **What it does:** Chooses the native behavior to emulate (`button`, `input`, `select`, `vselect`, `checkbox`, `toggle`, `radio`, `grid`, `link`, `tab`).
- **Why it exists:** Role drives both test-id suffixes and generated POM method families (`click...`, `type...`, `select...`, etc.). `link` is the role for anchor-rendering wrappers (components that render an `<a>`/`RouterLink`); it produces `...Link` accessors and `-link` test-id suffixes, with `goTo...` navigation methods when a `:to` route target is resolvable.
- **Benefit:** The generated API matches what the wrapped control actually does.
- **Optional / inferred:** `role` may be omitted. The generator resolves the element that receives the configured test-id, honors a static ARIA `role` before implicit tag semantics, and follows nested wrapper contracts. A bare `<a>` without `href` is not a link. If the target is non-interactive or multiple forwarding targets have different roles, the generator throws for a configured wrapper with no role rather than guessing. Declaring `role` explicitly always takes precedence.
- **Without it:** wrapper components may be treated as generic tags unless they can be inferred.

##### `nativeWrappers[...].valueAttribute`

- **What it does:** Tells the generator which prop on the wrapper should provide the semantic value/name used in the generated test id.
- **Why it exists:** Some wrappers do not use `v-model`, but still have a stable value prop such as `name`, `value`, or `field`.
- **Benefit:** You get meaningful ids and method names from wrapper props instead of fallback names.
- **Without it:** wrapper naming falls back to model bindings or other weaker signals.

##### `nativeWrappers[...].actionProp`

- **What it does:** Names the wrapper prop that triggers the component's click action (for example `"loadAction"`), so semantic POM action methods (`clickSave()`, `clickResolveFailuresForAgent()`, ...) are derived from that binding.
- **Why it exists:** Without it, the generator matches a built-in set of LoadButton-style prop names (`loadAction`, kebab-case `load-action`, legacy `handler`). A consumer that renames its action prop would otherwise silently lose semantic action names until the generator learns the new name.
- **Benefit:** Prop renames become a one-line config change in the same PR as the rename; the contract lives with the consumer that owns the component.
- **Matching:** The declared name matches any attribute spelling that normalizes to it — Vue accepts both `:loadAction` and `:load-action` for the same prop.
- **Without it:** the built-in `loadAction` and legacy `handler` names are matched, in either spelling.
- **Fail-fast:** a usage of a wrapper that declares `actionProp` must bind that prop (either spelling) or `@click`; anything else fails generation instead of emitting a POM member with no actionable behavior.

##### `nativeWrappers[...].requiresOptionDataTestIdPrefix`

- **What it does:** Adds an `option-data-testid-prefix` attribute for wrappers that need stable option-level ids.
- **Why it exists:** Radio/select-style wrappers often need a root id plus consistent option ids.
- **Benefit:** Generated helper methods can target wrapper options consistently.
- **Without it:** option-level ids may be incomplete or ambiguous.
- **Caveat:** preserving an existing manual root id on these wrappers can be unsafe, and the current implementation will throw in that case.

#### `injection.skipTestIdGenerationInsideComponents`

- **What it does:** Prevents generated test ids and POM members anywhere inside the named component implementations.
- **Why it exists:** It is a last-resort escape hatch for generated, third-party, or otherwise untransformable SFC templates.
- **Wrapper components usually do not need it:** When a wrapper explicitly forwards fallthrough attributes, the generator suppresses generation only on the forwarding target. Other interactive controls inside the wrapper still receive generated ids and methods.
- **Tradeoff:** This skips the entire component implementation, so use it only when target-level fallthrough analysis cannot describe the source.
- **Example:**

  ```ts
  injection: { skipTestIdGenerationInsideComponents: ["LegacyWidget"] }
  ```

#### `injection.wrapperSearchRoots`

- **What it does:** Adds extra roots for wrapper inference outside the page/component/layout directories, which are searched automatically.
- **Why it exists:** wrapper components often live in sibling packages or shared UI workspaces.
- **Benefit:** local wrapper inference can still work across package boundaries.
- **Without it:** wrapper lookup is limited to the configured app directories.
- **Example:**

  ```ts
  injection: { wrapperSearchRoots: ["../shared-ui/src/components"] }
  ```

#### `injection.existingIdBehavior`

- **What it does:** Chooses what happens when a template already has the target attribute.
- **Why it exists:** migrations usually start from a mixed codebase with manual ids already present.
- **Benefit:** lets you migrate gradually (`preserve`), force replacement (`overwrite`), or enforce cleanup (`error`).
- **Without it:** default is `"error"`.
- **Current options:**
  - `"preserve"` — keep the existing attribute
  - `"overwrite"` — replace it with the generated one
  - `"error"` — fail compilation
- **Important caveat:** `"preserve"` can still throw for wrappers that require option prefixes, because preserving only the root id would leave nested option ids inconsistent.

### `generation`

Set `generation: false` to keep injection and `virtual:testids` but skip emitted POM files.

#### `generation.outDir`

- **What it does:** Sets the output directory for generated files.
- **Why it exists:** some repos want generated code somewhere other than the default Playwright location.
- **Benefit:** lets you fit the generator into your existing test layout.
- **Without it:** output goes to `tests/playwright/__generated__`.
- **Example:**

  ```ts
  generation: { outDir: "e2e/generated" }
  ```

#### `generation.emit`

- **What it does:** Chooses which languages to emit.
- **Why it exists:** TypeScript is the main target, but some teams also want Playwright .NET classes.
- **Benefit:** one collection pass can feed both outputs.
- **Without it:** only TypeScript (`["ts"]`) is emitted.
- **Example:**

  ```ts
  generation: { emit: ["ts", "csharp"] }
  ```

#### `generation.csharp.namespace`

- **What it does:** Sets the namespace for generated C# classes.
- **Why it exists:** generated code needs to fit your test project's namespace conventions.
- **Benefit:** avoids immediate manual namespace edits.
- **Without it:** the namespace defaults to `Playwright.Generated`.

#### `generation.nameCollisionBehavior`

- **What it does:** Controls what happens when two generated members inside the same class want the same name.
- **Why it exists:** collisions happen in real templates, especially when multiple elements share the same handler or weak fallback signals.
- **Benefit:** lets you decide between strictness and convenience.
- **Without it:** the generator fails fast (`"error"`).
- **Current options:**
  - `"error"` — fail fast
  - `"warn"` — warn and suffix
  - `"suffix"` — suffix silently

#### `generation.basePageClassPath`

- **What it does:** Points at the BasePage runtime template used for generated TypeScript output.
- **Why it exists:** some teams want to own or customize the generated runtime base class.
- **Benefit:** you can keep your own BasePage implementation while still using the generator.
- **Without it:** the package uses its bundled `class-generation/BasePage.ts`.

#### `generation.accessibilityAudit`

- **What it does:** emits warnings for generated interactive elements whose accessible-name signals look weak or unverifiable from compile-time metadata.
- **Why it exists:** generated POM coverage can look healthy while the underlying control still needs an accessibility review.
- **Benefit:** gives you an opt-in review signal without auto-injecting ARIA or guessing runtime behavior.
- **Without it:** accessibility review metadata can still appear in `pomManifest`, but no warnings are emitted during compilation.

### `generation.router`

If omitted, router introspection is off.

#### `generation.router.entry`

- **What it does:** Points at the router entry file for standard Vue-router introspection.
- **Why it exists:** the generator loads your router in-process to discover names, paths, and target components.
- **Benefit:** enables typed `:to` navigation targets plus view-level route helpers.
- **Without it:** no Vue-router introspection happens.
- **Important detail:** the router module must export a **default router factory function**.

#### `generation.router.type`

- **What it does:** Chooses the Vue-router discovery strategy for standard Vue apps.
- **Why it exists:** some Vue apps want router introspection without any Nuxt integration.
- **Benefit:** keeps Vue-router discovery explicit.
- **Without it:** defaults to `"vue-router"`.
- **Nuxt note:** Nuxt projects are auto-detected. Do not set `generation.router.type: "nuxt"`.
- **Current options:**
  - `"vue-router"`

#### `generation.router.moduleShims`

- **What it does:** Replaces selected imports only during router introspection.
- **Why it exists:** router modules often import app-only or browser-only dependencies that should not run during introspection.
- **Benefit:** keeps route discovery working without reshaping your real router module.
- **Without it:** the generator attempts to load your router module as-is.
- **Allowed forms:**
  - `string[]` for no-op exported functions
  - `Record<string, fn>` for explicit shim implementations
- **Not supported:** wildcard `*` exports

### `generation.vueTestUtils`

- **What it does:** Emits behavior-oriented component objects for Vue Test Utils.
- **Why it exists:** unit tests can use the same semantic instance names and generated actions as browser tests without copying test-id selectors.
- **Benefit:** selectors stay compiler-derived while the test continues to own mounting and assertions.
- **Without it:** no Vue Test Utils files are generated.
- **Default output:** `tests/unit/__generated__`.
- **Requirement:** the consuming project must provide Vue Test Utils 2.x.

#### `generation.vueTestUtils.outDir`

- **What it does:** Overrides the Vue Test Utils generated-file directory.
- **Without it:** defaults to `tests/unit/__generated__`.

### `generation.playwright`

This object holds Playwright-specific additions on top of the generated TypeScript classes.

#### `generation.playwright.fixtures`

- **What it does:** Enables emitted Playwright fixtures.
- **Why it exists:** tests become much cleaner when they can request generated page objects as fixtures.
- **Benefit:** less boilerplate and automatic override preference.
- **Without it:** you construct generated page objects manually.
- **Accepted forms:**
  - `true` — emit `fixtures.g.ts` next to the generated POMs
  - `"path"` — if the string ends in `.ts` / `.tsx` / `.mts` / `.cts`, it is treated as a file path; otherwise as an output directory
  - `{ outDir }` — emit to a custom directory

#### `generation.playwright.componentGraph`

- **What it does:** Writes `component-graph.json` next to `pom-manifest.g.ts`: what each component uses and what each route renders.
- **Why it exists:** the manifest has no usage edges, so tools cannot tell which routes reach a component.
- **Benefit:** one deterministic file that maps components and routes to source files.
- **Without it:** no graph file is written. Other outputs are the same either way.
- **Requires:** `generation.playwright.fixtures`. Routes need `generation.router` (or Nuxt).
- **Schema:** see [Component usage graph](#component-usage-graph-component-graphjson).

#### `generation.playwright.outputStructure`

- **What it does:** Chooses whether generated TypeScript POMs are emitted as one aggregate or split per class.
- **Why it exists:** very large generated files are harder to browse, inspect, and discover in editors.
- **Benefit:** `"split"` keeps the same stable barrel and fixtures surface while making individual classes and methods easier to find.
- **Without it:** the default is `"aggregated"`.
- **Accepted values:**
  - `"aggregated"` — emit `page-object-models.g.ts` plus `index.ts`
  - `"split"` — emit one `*.g.ts` file per class plus `index.ts`
- **Current limit:** this setting only affects the generated TypeScript Playwright output; C# output remains a single aggregated file.

#### `generation.playwright.customPoms`

- **What it does:** Configures handwritten helper imports and attachments.
- **Why it exists:** generated code alone is usually not enough for complex widgets or app-specific test abstractions.
- **Benefit:** lets generated classes compose handwritten helpers instead of forcing you to pick one approach or the other.
- **Without it:** the generator still uses the default helper directory (`tests/playwright/pom/custom`), but with default naming/collision behavior and no explicit attachments.

### `generation.playwright.customPoms` fields

#### `customPoms.dir`

- **What it does:** Sets the directory scanned for handwritten helper classes.
- **Why it exists:** helper code needs a predictable home.
- **Benefit:** generated output can import your handwritten helpers deterministically.
- **Without it:** defaults to `tests/playwright/pom/custom`.

#### `customPoms.importAliases`

- **What it does:** Maps helper basenames to the local names used in generated imports.
- **Why it exists:** generated files may need clearer local names or collision avoidance.
- **Benefit:** keeps the aggregate readable and conflict-free.
- **Without it:** the basename is used directly, except for built-in alias defaults like `Toggle -> ToggleWidget` and `Checkbox -> CheckboxWidget`.

#### `customPoms.importNameCollisionBehavior`

- **What it does:** Controls how helper import names behave when they collide with generated class names.
- **Why it exists:** generated files still need a conflict-free local import namespace.
- **Benefit:** lets you fail hard or auto-alias based on team preference.
- **Without it:** the default is `"error"`.

#### `customPoms.attachments`

- **What it does:** Declares conditional helper attachments.
- **Why it exists:** helper composition is usually widget-driven, not universal.
- **Benefit:** pages/components only get the helpers they actually need.
- **Without it:** helper files are imported but not attached to generated classes.

### `customPoms.attachments[]`

#### `attachments[].className`

- **What it does:** Names the helper class to attach.
- **Why it exists:** attachments need to reference a specific imported helper.
- **Benefit:** explicit helper wiring is easy to read and easy to diff.
- **Without it:** no helper is attached.
- **Important detail:** this is the real exported class / file basename, not any alias from `importAliases`.

#### `attachments[].propertyName`

- **What it does:** Names the property exposed on the generated page/component.
- **Why it exists:** attached helpers need a stable public handle.
- **Benefit:** makes helper composition obvious at the call site.
- **Without it:** there is no property to access.

#### `attachments[].attachWhenUsesComponents`

- **What it does:** Lists template component names that trigger the attachment.
- **Why it exists:** helper attachment is based on component usage in the collected Vue template graph.
- **Benefit:** avoids attaching grid helpers to pages with no grid, modal helpers to pages with no modal, and so on.
- **Without it:** the helper never attaches.

#### `attachments[].attachTo`

- **What it does:** Limits attachment scope to views, components, or both.
- **Why it exists:** some helpers belong only on page objects, others also belong on reusable component POMs.
- **Benefit:** keeps the generated surface smaller and more intentional.
- **Without it:** the default is `"views"`.
- **Current options:**
  - `"views"`
  - `"components"`
  - `"pagesAndComponents"`
  - `"both"` (backward-compatible alias)

#### `attachments[].flatten`

- **What it does:** Generates direct pass-through methods on the generated class for eligible helper methods.
- **Why it exists:** sometimes nested helper syntax is too noisy in tests.
- **Benefit:** lets the page API read like a single surface while still being implemented by helpers.
- **Without it:** you always call through the helper property explicitly.
- **Caveat:** flattening is conservative; ambiguous or colliding method names are skipped.

## Practical adoption advice

If you are evaluating this package critically, the most accurate short version is:

- it is strongest when your team already wants `getByTestId`-style Playwright tests
- it is strongest in TypeScript-first Playwright projects
- it is strongest when your Vue component library is either native-heavy or can be described with `nativeWrappers`
- it is useful with router-aware pages, including typed path params and discovered query keys
- it becomes much more maintainable when you pair it with the ESLint cleanup rule and a small `pom/custom` folder for the genuinely hard widgets

If that matches your codebase, the package removes a surprising amount of repetitive test maintenance. If it does not, the caveats above are the important ones to believe.
