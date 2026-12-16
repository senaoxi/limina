# Choose which files should be checked

When `regions.source` is omitted, Limina automatically governs standard TypeScript files plus the main component extension of any framework semantic checker active in your workspace (`.vue`, `.svelte`, or `.astro`). You only need to edit `regions.source` when you want to add extra required patterns, replace the default boundary completely, or exclude generated or fixture directories.

For example, to keep the defaults and also require coverage for JavaScript config scripts under `scripts/`:

```js
import { defineConfig } from 'limina';

export default defineConfig({
  regions: {
    source: {
      include: ['...', 'scripts/**/*.mjs'],
    },
  },
});
```

Save the config and run `pnpm exec limina proof check`. If the report lists a file as uncovered, Limina found it inside `regions.source` without checker coverage. Check the owning `tsconfig` and checker next. For restrictions on the packages a file may import, see [Source Checks](./source-checks.md).

| Setting                                        | What you decide                                                        |
| ---------------------------------------------- | ---------------------------------------------------------------------- |
| `regions.source.include` and `exclude`         | Which files you expect to have coverage                                |
| TypeScript's `files`, `include`, and `exclude` | Which files a specific project starts checking from                    |
| `source`                                       | How to check imports, package dependencies, and optionally unused code |

## `include`

- **Type:** `string[]`

`include` uses glob patterns to select source files that must be covered by a checker or allowlist entry. When omitted, Limina expands its default source bundle. An explicit value replaces the defaults; retain them by including `...` in the array as shown above.

Explicit `include` and `exclude` values must be non-empty arrays of non-empty strings, with at most one `...` in each array.

User-written patterns start at the selected project root (`config.rootDir`). For example, `packages/**/src/**/*.ts` matches `packages/ui/src/index.ts`. Use `../` for participating packages outside the root. Patterns only filter files discovered within each active package. They cannot add an inactive package or reach through an excluded directory.

::: details Default `include` globs (`...`)

- Always included: `**/*.ts`, `**/*.tsx`, `**/*.d.ts`, `**/*.cts`, `**/*.d.cts`, `**/*.mts`, and `**/*.d.mts`.
- Automatically added when at least one governed `source config` has that frozen semantic authority (through explicit `regions.checkers` or [direct `tsconfig` inference](./checkers.md#framework-inference)): `**/*.vue` (for `vue-tsc`), `**/*.svelte` (for `svelte-check`), and `**/*.astro` (for `astro`).
  :::

Framework derivation inspects only the frozen semantic authority of active `source config` files. Installing a framework package in `package.json` without a matching `source config`, or sharing `vue-tsc` solely as a declaration-build executor for a plain TypeScript project, does not add `.vue`, `.svelte`, or `.astro` to the default source boundary.

### Dot segments {#dot-segments}

The default bundle starts at each [active package root](./regions.md). Like TypeScript input discovery, a wildcard cannot consume the leading period of a file or directory name. Each dot segment needs its own match. Use `./**/*.ts` to select TypeScript files recursively from the current directory. `regions.source.include` does not expand a bare `.` into a file pattern.

| Pattern                 | Matches                               | Skips                              |
| ----------------------- | ------------------------------------- | ---------------------------------- |
| `**/*.ts`               | `src/main.ts`                         | `src/.helper.ts`, `.tools/task.ts` |
| `.tools/**/*.ts`        | `.tools/task.ts`                      | `.tools/.cache/inner.ts`           |
| `**/.tools/.cache/*.ts` | `app/.tools/.cache/inner.ts`          | `app/.tools/.cache/.local.ts`      |
| `*.tools/**/*.ts`       | `.tools/task.ts`, `web.tools/task.ts` | `.web.tools/task.ts`               |

In the last row, the first `*` can match an empty string, leaving the literal period to match the first character. Use `src/.*.ts` for dotfiles or `.*/**/*.ts` for one level of dot directories. Exclusions and negative patterns such as `!**/inner.ts` still apply inside those directories.

With the defaults, Proof accepts hidden TypeScript and active framework inputs already covered by a checker, such as `.vitepress/theme/main.ts` or `.astro/types.d.ts`. They must belong to an active region and pass the exclusion rules. Duplicate ownership checks still apply to implementation files. To require coverage even when the checker misses a file, use `include: ['...', '.vitepress/theme/**/*.ts']`. You can also explicitly select `.astro` and `.svelte-kit` without replacing the default exclusions.

### On-demand coverage for auxiliary and Vue extra files

When `regions.source.include` is omitted or contains `...`, Limina treats auxiliary JavaScript/JSON inputs (`.js`, `.jsx`, `.mjs`, `.cjs`, `.json`) and extra extensions enabled by Vue `source config` files (such as `vitePressExtensions: ['.md']` or `petiteVueExtensions: ['.html']`, excluding required main extensions) as **on-demand coverage**:

- Uncovered files with those extensions do **not** report `LIMINA_PROOF_UNCOVERED_SOURCE_FILE` unless you explicitly add them to `regions.source.include`.
- Covered files with those extensions do **not** report `LIMINA_PROOF_SOURCE_BOUNDARY_MISMATCH` as long as they stay inside active [`regions.scope`](./regions.md) and do not match `regions.source.exclude` (or a negative `!` pattern in `regions.source.include`).
- Non-declaration on-demand files (such as `.js`, `.mjs`, `.json`, or `.md`) still participate in duplicate graph-ownership checks (`LIMINA_PROOF_DUPLICATE_GRAPH_COVERAGE`), while declaration inputs (`.d.ts`, `.d.mts`, `.d.cts`) remain allowed across configs.

If you configure an explicit `regions.source.include` **without** `...`, both automatic framework defaults and on-demand coverage tolerance are disabled: `proof check` treats your explicit `include` list as the exact source boundary.

`regions.source` only changes the files Limina expects to be covered. A suitable `tsconfig` and a compatible checker must still include them. See [Include framework components](./checkers.md#components) for framework setup.

## `exclude`

- **Type:** `string[]`

`exclude` lists directories or globs that stay outside the governed source set. Use it for fixtures, generated code, and other files that should not be treated as checked source. When omitted, Limina uses the default exclusions. To add a generated directory to those exclusions:

`limina.config.mjs`:

```js
import { defineConfig } from 'limina';

export default defineConfig({
  regions: {
    source: {
      exclude: ['...', 'packages/**/src/generated/**'],
    },
  },
});
```

An explicit `exclude` replaces the default set. Use the exact string `...` to retain those defaults, as in the example. Without `...`, the default file filters are not expanded; structural region boundaries, fixed discovery ignores (`.git`, `.limina`, `node_modules`), and validated output roots still constrain workspace discovery.

::: details Default exclusions (`...`)

- Package dependency directories: `node_modules`, `bower_components`, `jspm_packages`.
- VitePress cache and build directories (`.vitepress/cache` and `.vitepress/dist`), including when you select `.vitepress` explicitly.
- Validated output roots declared by `package.entries` and currently visible `liminaOptions.outputs` declarations.
  :::

Limina's built-in checks ignore `.gitignore`. A matching file in `generated/` still needs coverage even if Git ignores it. Use `regions.source.exclude` or declare an output root to keep it outside the source boundary.

Declaring `liminaOptions.outputs: {}` makes `./dist`, relative to that source config, an output root; an explicit `outDir` uses the specified path instead. Without an `outputs` declaration or a package output entry, Limina does not infer an output merely from the name `dist`. Output paths apply only to the declaring config or package entry, not to every directory with the same name.

`liminaOptions.outputs.outDir` is relative to the declaring source config. Limina reads it only from structurally reachable tsconfigs that are not already inside unconditional package-entry outputs. The declaration remains effective only while that tsconfig stays visible in the stable workspace output calculation.

## Review the tsconfig When Excluding Files

`regions.source.exclude` changes only Limina's governed source set. It does not rewrite a checker's `files`, `include`, or files admitted through imports. If a checker or generated graph still covers those files (including on-demand `.js`/`.mjs`/`.json` files matched by `exclude`), `proof check` reports `LIMINA_PROOF_SOURCE_BOUNDARY_MISMATCH`: the two sides describe different file sets.

For example, if `packages/core/src/generated/runtime.ts` is excluded from the source boundary but remains in the effective file set of `tsconfig.lib.json`, adding the exclusion alone does not resolve coverage. Choose according to the file's actual purpose:

- It is project source: keep it in `regions.source` and assign it to one source leaf config.
- It is outside this run's governance: also adjust the relevant tsconfig coverage, and watch for imports that can bring it back into the checker.
- It remains governed but intentionally has no ordinary coverage: use a [proof allowlist](./proof-allowlist.md) entry with a reason.

A coverage allowlist explains uncovered files; it does not resolve checker coverage that remains outside the source boundary.
