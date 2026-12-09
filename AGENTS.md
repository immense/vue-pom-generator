# AGENTS.md

This repository is often edited by automated coding agents.

## Hard rules (do not ignore)

- **Do not add fallback code paths**.
  - No "try X, else Y" compatibility behavior.
  - No silent recovery or alternate behavior to preserve legacy callers.
  - If something is invalid, **fail fast** (throw/error) or update all call sites.

- **Do not add deprecation fallbacks / compatibility shims**.
  - No deprecated aliases (e.g., exporting old names alongside new names).
  - No transitional wrappers that keep previous behavior alive.
  - No "deprecated" exports kept for downstream compatibility unless explicitly requested.

- If a change is breaking, **make it fully breaking**:
  - Rename/remove the symbol.
  - Update every internal usage.
  - Update tests.
  - Update generated typings/artifacts as needed.

## When you think a fallback is needed

Stop and ask for guidance instead of implementing a fallback. Explain:

- what would break,
- which consumers/call sites are affected,
- and what the clean breaking change would look like.

## Local source wiring into a consumer app

When testing `vue-pom-generator` from a local checkout, do **not** import `../vue-pom-generator/index.ts` directly from the consumer's Vite config.
That pulls in this repo's source-level TypeScript types and its own `vite` dependency tree, which causes avoidable type/runtime mismatches.

A `file:` dependency on the checkout directory has the same problem: the plugin's `dist` files keep their real path inside the checkout, so `import "vite"` and `import "@vue/compiler-sfc"` resolve from **this** repo's `node_modules` (currently Vite 7.3.1 and compiler-sfc 3.5.22) instead of the consumer's (Immybot runs Vite 8.3.5 and compiler-sfc 3.5.43). The version skew is not cosmetic: with Immybot's Vue files the config-time one-shot generation fails with `Unresolved type AsyncProps` from `compileScript`, and the dev server never reaches ready.

Use this flow instead, which installs the package as a real directory so its dependencies resolve from the consumer's tree:

1. Build and pack this repo:
   - `cd /path/to/vue-pom-generator`
   - `npm run build`
   - `npm pack --pack-destination /tmp` (or any directory outside the repo)
2. In the consumer app's `package.json`, point the dependency at that tarball:
   - `"@immense/vue-pom-generator": "file:../../somewhere/immense-vue-pom-generator-0.0.0.tgz"`
   - adjust the relative path for that consumer repo
3. Reinstall in the consumer with the consumer's own package manager:
   - `bun install` for Immybot, `npm install` elsewhere
   - if the package manager would symlink the tarball, unpack it into `node_modules/@immense/vue-pom-generator` instead; the directory must be real, not a link to the checkout
4. Keep imports by package name:
   - `import { defineVuePomGeneratorConfig, vuePomGenerator } from "@immense/vue-pom-generator";`
5. Verify the consumer's own toolchain is in use before trusting any measurement:
   - the consumer's Vite version appears in its `ready in` line (`VITE v8.3.5 …`),
   - `[vue-pom-generator] build complete` and the phase lines appear,
   - no `Unresolved type` error from `compileScript`.
6. If the consumer has type friction around `PluginOption[]`, prefer a local cast in the consumer helper rather than importing this repo's TS source directly.

Short version: **build and pack here, install the tarball there, keep package-name imports, and check that the consumer's Vite version shows up in the log.**

## Scope

These rules apply to:

- TypeScript/JavaScript source,
- tests,
- build outputs checked into the repo (e.g. `dist/*.d.ts`) when they must be edited.
