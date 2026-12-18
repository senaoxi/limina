# Choose a checker and include components

If you normally run `tsc -p tsconfig.json`, try `pnpm exec limina check` with `regions.checkers` omitted. Limina looks for `tsconfig.json` in active [regions](./regions.md) and uses `tsc` by default for ordinary TypeScript projects.

When you add Vue, Astro, or Svelte, follow one component, such as `apps/web/src/Button.vue`, through two decisions:

1. Which `tsconfig` covers it? Check that config's `files` or `include`.
2. Which tool can read it? Writing `src/**/*.vue` directly in that config can select `vue-tsc`. You can also choose the tool explicitly through `regions.checkers` below.

Once a governed `source config` has Vue, Astro, or Svelte semantic authority, Limina automatically includes that framework's main component extension (`.vue`, `.astro`, or `.svelte`) in the default [`regions.source`](./source-boundary.md) boundary—you only need to configure `regions.source` when narrowing or overriding the defaults.

This helps distinguish a missing file from the wrong tool. Use `regions.checkers` to assign a checker, switch to `tsgo`, or exclude an entry from automatic discovery.

Limina supports these fixed names:

| Key            | When to use it                    | Generates internal declarations |
| -------------- | --------------------------------- | ------------------------------- |
| `tsc`          | TypeScript projects               | Yes                             |
| `tsgo`         | Native TypeScript builds          | Yes                             |
| `vue-tsc`      | Vue and TypeScript projects       | Yes                             |
| `svelte-check` | Type checking for Svelte projects | No                              |
| `astro`        | Type checking for Astro projects  | No                              |

The example uses Vue. To change the default build tool for ordinary TypeScript, skip to [switching to tsgo](#tsgo). To assign a specific checker to an entry, see [manual selection](#named-entry-constraints-and-solution-closures).

## Include framework components {#components}

<span id="configure-checker-ownership"></span>

When at least one governed `source config` has `vue-tsc`, `astro`, or `svelte-check` semantic authority, the default `regions.source` boundary automatically adds `**/*.vue`, `**/*.astro`, or `**/*.svelte` respectively. If you configure an explicit `regions.source.include` without `...`, add the framework globs explicitly so `regions.source` and your `tsconfig` agree.

For example, to check `src/App.vue` in an existing single-package Vue and TypeScript project:

1. Install a supported `vue-tsc` in the checker's execution scope. This version is supported by the current source version. In a pnpm workspace, choose the installation location according to the project's dependency management:

   ```sh
   pnpm add -D vue-tsc@3.2.4
   ```

2. Include the components in the `tsconfig` responsible for Vue source. This fragment shows only `include`; retain the existing compiler options and other necessary patterns. If `tsconfig.json` is an aggregator, edit the Vue source config it references:

   ```json
   {
     "include": ["src/**/*.ts", "src/**/*.vue"]
   }
   ```

Run `pnpm exec limina check` and inspect both coverage and the `vue-tsc` build result. Because `src/**/*.vue` selects `vue-tsc`, Limina automatically includes `**/*.vue` in the default source boundary without requiring a `regions.source` block. Vue uses `checker:build`. If there are no Astro or Svelte targets, `checker:typecheck` being `disabled` does not mean Vue was skipped.

::: details If the Vue check fails

If `proof:check` reports `App.vue` as uncovered, first check that the responsible source `tsconfig` includes it. If it reports a source-boundary mismatch instead, compare the files included by `regions.source` and the `tsconfig`. A successful coverage check alone does not mean the component passed type checking.

If `checker:build` fails but the summary does not show the compiler error, run `pnpm exec limina checker build` to rerun the internal declaration builds and inspect their output. This can write under `.limina/`; it is not a production build. See [Troubleshooting](../troubleshooting.md#checker-build-diagnostics) for details.

:::

For Astro or Svelte, include the files in the corresponding framework config so the checker can infer or receive ownership; once active, `**/*.astro` or `**/*.svelte` enters the default source boundary automatically. They require different checker dependencies, and projects that rely on framework-generated types should run their sync step before checking. See [Checker Configuration](#framework-prerequisites) for dependency locations, supported versions, and prerequisites. `regions.source` alone does not change a framework checker's own file selection.

## Framework Prerequisites

Besides Limina, framework checkers and their dependencies must be available in the appropriate execution scope. This is the package scope where Limina looks for checker dependencies. If a dependency is missing, use the scope identified in the error. Versions must be within Limina's supported ranges. Installing Limina does not install these dependencies for every framework project.

- **Vue:** Install a supported `vue-tsc` in its build execution scope. For toolchain compatibility problems, see [Vue semantic import analysis](#vue-semantic-import-analysis).
- **Astro:** Each package owned by the Astro checker needs `astro` (or the leaf package itself when its name is `astro`), `@astrojs/check`, and `typescript`. Limina runs `astro check --noSync --root <leaf> --tsconfig <source-config>` (or `astro-check --root <leaf> --tsconfig <source-config>` when the owning leaf package is `astro` itself) and does not run `astro sync`. If a project depends on generated types such as `.astro/types.d.ts`, run its sync step before checking (for example, as a pipeline command step).
- **Svelte:** Each package owned by the Svelte checker needs `svelte-check`, `svelte2tsx`, `svelte`, and `typescript`. Limina runs `svelte-check --workspace <leaf> --tsconfig <source-config>` without running SvelteKit sync, enabling incremental mode, writing a `.svelte-check` cache, or overriding the output format.

`@astrojs/check`, `vue-tsc`, `svelte-check`, `svelte2tsx`, and `@typescript/native-preview` are optional Limina peers. `typescript` is a required runtime peer. Missing framework dependencies cause an error before the corresponding checker process starts. Astro and Svelte commands and runtimes resolve from the package owning the source config; other external checkers resolve from their target's execution scope.

Astro and Svelte checkers perform type checking and do not generate declaration projects. TypeScript that also needs declaration output belongs in a separate config handled by `tsc`, `tsgo`, or `vue-tsc`. See [the task list](../built-in-tasks.md) for execution options.

When `limina checker typecheck` has applicable targets and preparation succeeds, it reruns Astro and Svelte checks; it is not watch mode. With no such target, it records `disabled` and exits successfully. That means no applicable work, not that framework checking ran. The command still validates the workspace and prepares the graph before deciding whether targets exist, so those steps can fail first.

## Automatic discovery {#automatic-discovery}

Automatic entry discovery continues when you configure named checkers. For source configs without an explicit selection, Limina reads the direct configuration triggers below. Ordinary TypeScript projects default to `tsc` for execution unless a declaration-build relationship or `auto.useTsgo` selects another build checker.

### Which config selects the framework? {#framework-inference}

A named checker fixes the source analysis semantics for its selected config. Otherwise, Limina reads the terminal source config and counts the distinct checkers selected by its own JSONC fields.

| Distinct framework checkers in the config | Source analysis semantics | Execution checker                                                              |
| ----------------------------------------- | ------------------------- | ------------------------------------------------------------------------------ |
| None                                      | TypeScript                | Selected later from declaration-build relationships or the TypeScript default. |
| One                                       | The selected framework    | The selected framework checker.                                                |
| More than one                             | TypeScript                | Selected later as above. The final report includes an ambiguity warning.       |

Multiple Vue settings count as one `vue-tsc` choice. Vue and Astro settings count as two. When execution is still undecided, a declaration-build relationship may require sharing `vue-tsc` with another project. Without such a requirement, `auto.useTsgo` determines whether the build uses `tsc` or `tsgo`.

The following settings express framework ownership when declared directly in the source config.

| Checker        | Direct configuration triggers                                                                                                                                                                                                                                                                                                  |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `astro`        | An `extends` entry of `astro/tsconfigs/base`, `astro/tsconfigs/strict` or `astro/tsconfigs/strictest` (optionally `.json`), an exact `compilerOptions.types` entry of `astro/client` or `astro/env`, a `compilerOptions.plugins` entry named exactly `@astrojs/ts-plugin`, or a `files` or `include` entry ending in `.astro`. |
| `vue-tsc`      | A `vueCompilerOptions` object, including `{}`, or a `files` or `include` entry ending in `.vue`.                                                                                                                                                                                                                               |
| `svelte-check` | An `extends` entry whose final path components are `.svelte-kit/tsconfig` or `.svelte-kit/tsconfig.json`, or a `files` or `include` entry ending in `.svelte`.                                                                                                                                                                 |

If you previously relied on a component file or import to select the framework, choose a named checker or add the relevant selector to the source config. For example, keep `src/**/*` and add `src/**/*.vue` to express Vue ownership without dropping the project's other inputs. Install the [framework prerequisites](#framework-prerequisites); once the framework checker is active, its main component extension enters the default source scope automatically unless you replace `regions.source.include` without `...`.

A directly named Astro preset can select `astro` in a TypeScript-only project. An unfilled `**/*.vue` selector can select `vue-tsc`. The whole selector must end in the framework suffix. Adding a component under `**/*` or `**/*.{ts,vue}`, importing a component, or installing a framework package leaves the checker choice unchanged.

Each source config makes its own choice. A framework setting in a shared base or a solution does not select a checker for a leaf. If a leaf previously relied on an inherited trigger, declare a trigger in that leaf or select a named checker. After the choice, the selected toolchain resolves inheritance, effective options, and actual roots as usual.

If a config matches only Vue components, plain TypeScript may find no files at all. The Vue toolchain can still discover those components. Conversely, choosing `tsc` does not teach it to read `.vue` files. Type checking can still report `TS2307` after project references have been generated successfully.

### What if several frameworks match?

Suppose the same config lists both `src/**/*.vue` and `src/**/*.svelte`. Without an explicit choice, the Warnings section of `limina check` lists `LIMINA_GRAPH_FRAMEWORK_INFERENCE_AMBIGUOUS`, the config path, and the candidate checkers. Limina analyzes imports using TypeScript rules, then selects the build tool from declaration dependencies and defaults. Standalone commands write this warning to standard error so you can save graph JSON from standard output.

The warning itself does not affect the exit status. If you need both frameworks checked, give each its own source config. Remove any stale pattern. If exactly one framework matches and its tool is missing, install that tool. Limina will not switch to `tsc` automatically.

### Switch to tsgo {#tsgo}

To use `tsgo` as the default for ordinary TypeScript projects, set:

```ts
import { defineConfig } from 'limina';

export default defineConfig({
  regions: { checkers: { auto: { useTsgo: true } } },
});
```

`useTsgo` defaults to `false`. When enabled, ordinary TypeScript projects whose checker has not already been determined by a framework or declaration-build relationship default to `tsgo`. It does not change Astro or Svelte projects to `tsgo`. Install a supported `@typescript/native-preview` in the checker's execution scope first.

**Check your TypeScript versions before switching.** Even with `tsgo` selected, Limina resolves imports and derives project references with the project's `typescript` package (5.4 through 5.9 or 6.0). The compiler that runs the build, `tsgo`, may pick different types or report different errors.

For instance, a package can use `typesVersions` to serve different declarations to TypeScript 6.0 and 7.0. After switching, run `pnpm exec limina checker build` and compare the diagnostics and outputs you rely on. Keep `tsc` if you need the same TypeScript rules for analysis and compilation.

### Skip an automatically discovered entry

To exclude `packages/playground/tsconfig.json` only from automatic discovery, use `exclude`:

```ts
import { defineConfig } from 'limina';

export default defineConfig({
  regions: {
    checkers: {
      auto: { exclude: ['packages/playground/tsconfig.json'] },
    },
  },
});
```

Paths and patterns are relative to `config.rootDir`. This excludes only the **automatically discovered entry**: a named checker can still select it, and another selected entry can still reach it through project references. This is different from excluding files from the expected source scope. See [Source Boundary](./source-boundary.md) to exclude source files.

If no selected entry covers the playground's source, `proof:check` may report those files as uncovered. Select an appropriate checker entry for them, or adjust the source scope if they should not be governed in this run. When changing the source scope, also check whether another selected config still includes those files.

## Choose a checker for an entry {#named-entry-constraints-and-solution-closures}

To explicitly choose an entry, use the checker name as a key. This example assumes `apps/web` is a governed workspace package and a supported `vue-tsc` is installed in the checker's execution scope. It assigns the entry to `vue-tsc`:

```ts
import { defineConfig } from 'limina';

export default defineConfig({
  regions: {
    checkers: {
      'vue-tsc': {
        include: ['apps/web/tsconfig.json'],
      },
    },
  },
});
```

`apps/web/tsconfig.json` is handled by `vue-tsc`. Entries not selected by a named rule remain subject to automatic discovery. If the web entry is an aggregator, the selection also applies to every terminal source config it references.

Because `vue-tsc` is active, Limina automatically adds `**/*.vue` to the default `regions.source` boundary when `regions.source.include` is omitted or contains `...`. This does not change the `tsconfig` file list: the source config responsible for Vue must still include the components. If you need a narrower boundary than all `.vue` files in active packages, add an explicit [`regions.source`](./source-boundary.md) configuration.

Each named checker uses the same fields:

| Field     | Purpose                                                               |
| --------- | --------------------------------------------------------------------- |
| `include` | Required non-empty string array selecting entries for this checker.   |
| `exclude` | Optional string array removing entries from this checker's `include`. |

For example, `include: ['apps/*/tsconfig.json']` can select several app entries, and `exclude: ['apps/playground/tsconfig.json']` removes one from that checker's selection. It may still be selected by automatic discovery or another named rule. This differs from `auto.exclude`. Neither exclusion cuts valid references from an already selected entry.

For a hidden project, use `regions.checkers.tsc.include: ['.tools/**/tsconfig.json']`. This selects `.tools/tsconfig.json` and `.tools/scripts/tsconfig.json`. To also select `.tools/.cache/tsconfig.json`, add that path explicitly. Automatic discovery starts at each active package root. Named checker patterns use the same [dot segment rules as source selection](./source-boundary.md#dot-segments). A negative pattern in `include`, such as `!**/scripts/**`, removes matches from the positive selection. Both negative patterns and `exclude` can match hidden paths.

Selector paths are relative to `config.rootDir`. They directly select only default-named `tsconfig.json` entries, not `tsconfig.lib.json` or `tsconfig.test.json`. Include those named configs through project references from a selected entry. Paths for external activated packages may use `../`. Selectors cannot activate a region or cross a workspace boundary.

The same direct entry cannot be selected by two different named checkers. Even when entries differ, they cannot assign different checkers to the same reachable source config. Conflicts fail graph preparation. A config that names only framework checkers is valid; there is no need to add `tsc` just to fill out the configuration.

### How an aggregator affects selection

Some `tsconfig.json` files do not directly check source. They organize other configs using `references`. This guide calls them **aggregators**; the terminal configs that contain source are **source configs**. For example:

```text
apps/web/tsconfig.json          aggregator entry
├── tsconfig.app.json           Vue source config
└── tsconfig.node.json          ordinary TypeScript source config
```

If automatic discovery selects the entry, Limina determines the checker for each source config. Assuming no chain of declaration builds connects them, the first can use `vue-tsc` and the second can use `tsc`. Belonging to the same aggregator does not itself require a shared checker.

If you explicitly select the aggregator through `vue-tsc.include`, as in the earlier example, both source configs must use `vue-tsc`. Explicit selection constrains the entire reference chain and is not overridden by framework config, actual files, or automatic discovery.

Limina recursively expands nested aggregators and deduplicates source configs reached more than once. A default `tsconfig.json` can directly reference a source config such as `tsconfig.node.json`. If the chain includes another aggregator, that intermediate config must also be named `tsconfig.json`, for example `tsconfig.json → packages/lib/tsconfig.json → packages/lib/tsconfig.lib.json`. A named config that declares references cannot serve as an intermediate aggregator.

A valid empty aggregator can remain in the project, but has no checker owner or build target. Running `limina checker build <config>` for it does not start a checker.

## Why did a different checker run?

Keep two questions separate:

1. **How are source imports interpreted?** Limina analyzes dependencies using the project's TypeScript or framework semantics.
2. **Which checker ultimately builds or typechecks the project?** Declaration-build relationships can also affect this choice.

For example, a TypeScript project and the Vue project that builds declarations for it can both be built by `vue-tsc`. Imports in the ordinary project still use its established TypeScript semantics.

An explicitly selected `astro` checker covers TypeScript and `.astro` files; `svelte-check` covers TypeScript and `.svelte`; `vue-tsc` covers TypeScript and Vue extensions actually recognized by the checker. Selecting one framework checker does not make it cover other frameworks' files. If a file is in the proof source scope but the responsible checker cannot handle it, `limina proof check` reports `LIMINA_PROOF_UNCOVERED_SOURCE_FILE`. The file's presence alone does not make `graph prepare` fail.

Framework tools often convert components into TypeScript before analyzing their imports. Limina uses imports that it can trace back to the original source to establish source dependencies. If a diagnostic reports an ambiguous location or incompatible tool, find the component and package it names, then check the requirements below.

For more on imports, declaration builds, and execution order, see [Trace an import to a project reference](../import-resolution-to-declaration-build-graph.md).

### Projects that need to build together

Suppose `app` needs `ui` to produce `.d.ts` files before `app` can compile. Limina builds `ui` first, then `app`. Projects connected by these declaration dependencies must use the same build checker.

- If `ui` uses `vue-tsc` and `app` has no explicit choice, Limina can build both with `vue-tsc`.
- If the group has no established checker, it defaults to `tsc`, or `tsgo` with `auto.useTsgo`.
- If you explicitly select `tsc` for `app` and `vue-tsc` for `ui`, `limina graph prepare` reports a conflict. Check whether `include` selected an aggregator with more projects than intended, then remove any unnecessary assignment.

Choosing a declaration context or adding a valid `liminaOptions.implicitRefs` entry can also create such a dependency. Reading an existing declaration or appearing in the same aggregator alone need not tie two builds together.

A framework tool may simply need another task to finish first. That ordering can cross checkers without creating TypeScript project references. A cycle made up solely of framework scheduling constraints can run as a group. Two builds waiting for each other's declarations still fail.

## Vue versions and common checker errors {#vue-semantic-import-analysis}

Limina uses the project's `vue-tsc` toolchain to analyze dependencies in `.vue` files. Because the toolchain transforms component code, an import in a report can differ from the source spelling. For example, source `<script src="./entry.ts">` may be reported as `./entry.js`, while the file and line still point to the original `.vue` file.

The Vue adapter enforces version ranges only on its direct peer dependencies:

| `vue-tsc` peer range | TypeScript peer range |
| -------------------- | --------------------- |
| `^2.2.0`             | 5.4.x–5.9.x or 6.0.x  |
| `^3.2.0`             | 5.4.x–5.9.x or 6.0.x  |

The runtime version check for `vue-tsc` (`^2.2.0 || ^3.2.0`) permits prereleases within the supported majors (such as `3.5.0-beta.1`) while rejecting next-major prereleases (such as `3.0.0-alpha.0` and `4.0.0-alpha.0`). The selected `vue-tsc` and `typescript` versions must also be compatible with each other.

`@vue/language-core` and `@volar/typescript` are internal `vue-tsc` dependencies; you do not need to install them separately for Limina, and Limina does not pin their versions. Instead, Limina resolves them from `vue-tsc` and checks their runtime API shape:

- For `Missing external checker` or `Unsupported external checker`, check that `vue-tsc` is present and supported in the execution scope.
- For `Unsupported vue-tsc toolchain`, upgrade, downgrade, or reinstall a supported `vue-tsc` in that scope to repair an unsupported peer version or incompatible internal API shape.

The Vue toolchain resolves TypeScript through `vue-tsc`; it need not be the same physical installation used by Limina itself. An unsupported toolchain causes Vue dependency analysis to fail rather than switching to approximate resolution. Standalone import APIs cannot process `.vue` files without project context.

Vue checkers and editor tools handle single-file component structure issues such as duplicate script blocks or `<script setup src>`. Limina reports source-location, resolution, and graph issues within its own dependency analysis.

## Astro versions and component imports {#astro-semantic-import-resolution}

Limina uses the Astro toolchain to understand imports in `.astro` files and schedules other projects' checks or builds from actual source dependencies. For example, when `A.astro` imports `B.vue`, Astro analyzes the import in `A.astro`. The Vue toolchain is used only when analyzing `B.vue` itself.

The Astro checker does not emit declarations, but cross-project imports can still affect execution order. Imports in generated files must map reliably to user source before they can establish source dependencies. Mapping errors, ambiguity, or incompatible toolchains stop analysis with a diagnostic.

The Astro adapter enforces version ranges only on direct peer and Astro framework contracts:

| Component                             | Supported range                       |
| ------------------------------------- | ------------------------------------- |
| Astro                                 | `>=7.0.0 <8.0.0`                      |
| `@astrojs/check`                      | `>=0.9.6 <0.10.0`                     |
| Project- and check-visible TypeScript | `>=5.4.0 <5.10.0` or `>=6.0.0 <6.1.0` |

Astro `7.0.0` is the supported floor, not the only supported version. The runtime version check for `@astrojs/check` permits prereleases satisfying the range, such as `0.9.7-beta.1` and `0.10.0-beta.1`. The installation must also satisfy each dependency's own peer requirements.

If Astro reports an incompatible toolchain, check the installation of `@astrojs/check` and its dependencies in the affected package. Limina resolves these tools from their owning packages and cannot fill gaps from another installation at the workspace root.

## TypeScript and preprocessing in Svelte {#svelte-semantic-dependency-analysis}

Limina resolves `svelte/compiler`, `svelte2tsx`, and TypeScript from the Svelte project's package and analyzes component dependencies through the transformed TypeScript representation. Only dependencies that can be reliably mapped to original component source establish project relationships. Incomplete or ambiguous source mappings cause an error.

This analysis does not load `svelte.config.js` or run preprocessors or default-language hooks. It recognizes only explicit `lang="ts"` or `lang="typescript"` as transformation input. Do not assume other preprocessing runs here. The Svelte typecheck command still runs as described above.

## Generated graph and manifest

You normally do not need to generate checker configs by hand. Limina-managed builds, typechecks, and pipelines prepare them when needed. To refresh files on disk separately, run `limina graph prepare`. It generates `.limina/manifest.json` and checker configs. Graph, source, and proof checks calculate the graph in memory.

To compare generated `references` with source imports, see [inspect project references](../import-resolution-to-declaration-build-graph.md#source). To emit files for users, see [library outputs](../build-and-package.md#outputs).
