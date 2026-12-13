# Choose which files should be checked

Suppose you just added `packages/ui/src/Button.vue`. You want each new component checked without maintaining a list of filenames. Put a pattern in `scope.source` to tell Limina which files should have coverage. This example keeps the default TypeScript patterns and adds Vue components under each package's `src`.

```js
import { defineConfig } from 'limina';

export default defineConfig({
  scope: {
    source: {
      include: ['...', 'packages/**/src/**/*.vue'],
    },
  },
});
```

Save the config and run `pnpm exec limina proof check`. If the report lists `Button.vue` as uncovered, Limina found it. Check the Vue project's `tsconfig` and checker next. For restrictions on the packages a component may import, see [Source Checks](./source-checks.md).

| Setting                                        | What you decide                                                        |
| ---------------------------------------------- | ---------------------------------------------------------------------- |
| `scope.source.include` and `exclude`           | Which files you expect to have coverage                                |
| TypeScript's `files`, `include`, and `exclude` | Which files a specific project starts checking from                    |
| `source`                                       | How to check imports, package dependencies, and optionally unused code |

## `include`

- **Type:** `string[]`

`include` uses glob patterns to select source files that need checking. When omitted, Limina uses the default TypeScript patterns. An explicit value replaces them; retain the defaults by including `...` in the array as shown above.

Explicit `include` and `exclude` values must be non-empty arrays of non-empty strings, with at most one `...` in each array.

Paths start at the selected project root (`config.rootDir`). For example, `packages/**/src/**/*.vue` matches `packages/ui/src/Button.vue`. Use `../` for participating packages outside the root. Patterns only filter files discovered within each package. They cannot add an inactive package or reach through an excluded directory.

::: details Default `include` globs
`**/*.ts`, `**/*.tsx`, `**/*.d.ts`, `**/*.cts`, `**/*.d.cts`, `**/*.mts`, and `**/*.d.mts`.
:::

Checker extensions are not added automatically. To govern both the default TypeScript source and Vue files under `packages/**/src`, expand the defaults and explicitly add the Vue glob. New matching files then enter source and coverage-proof checks automatically.

This only changes the files Limina expects to be covered. A suitable `tsconfig` and a compatible checker must also include them. See [Include framework components](./checkers.md#components) for the Vue setup.

## `exclude`

- **Type:** `string[]`

`exclude` lists directories or globs that stay outside the governed source set. Use it for fixtures, generated caches, and other files that should not be treated as checked source. When omitted, Limina uses the default exclusions. To add a generated directory to those exclusions:

`limina.config.mjs`:

```js
import { defineConfig } from 'limina';

export default defineConfig({
  scope: {
    source: {
      exclude: ['...', 'packages/**/src/generated/**'],
    },
  },
});
```

An explicit `exclude` replaces the default set. Use the exact string `...` to retain those defaults, including the root `.gitignore`, as in the example. Without `...`, the default file filters are not expanded; structural region boundaries, fixed discovery ignores, and validated output roots still constrain the candidate set. The root `.gitignore` applies only to candidates inside `config.rootDir`, never to external activated packages.

::: details Default exclusions
`node_modules`, `bower_components`, `jspm_packages`, validated output roots from `package.entries` and currently visible `liminaOptions.outputs` declarations, and the root `.gitignore` for candidates inside `config.rootDir` only.
:::

Declaring `liminaOptions.outputs: {}` makes `./dist`, relative to that source config, an output root; an explicit `outDir` uses the specified path instead. Without an `outputs` declaration or a package output entry, Limina does not infer an output merely from the name `dist`. Output paths apply only to the declaring config or package entry, not to every directory with the same name.

`liminaOptions.outputs.outDir` is relative to the declaring source config. Limina reads it only from structurally reachable tsconfigs that are not already inside unconditional package-entry outputs. The declaration remains effective only while that tsconfig stays visible in the stable workspace output calculation.

## Review the tsconfig When Excluding Files

`scope.source.exclude` changes only Limina's governed source set. It does not rewrite a checker's `files`, `include`, or files admitted through imports. If a checker or generated graph still covers those files, `proof check` can report `LIMINA_PROOF_SOURCE_BOUNDARY_MISMATCH`: the two sides describe different file sets.

For example, if `packages/core/src/generated/runtime.ts` is excluded from the source boundary but remains in the effective file set of `tsconfig.lib.json`, adding the exclusion alone does not resolve coverage. Choose according to the file's actual purpose:

- It is project source: keep it in `scope.source` and assign it to one source leaf config.
- It is outside this run's governance: also adjust the relevant tsconfig coverage, and watch for imports that can bring it back into the checker.
- It remains governed but intentionally has no ordinary coverage: use a [proof allowlist](./proof-allowlist.md) entry with a reason.

A coverage allowlist explains uncovered files; it does not resolve checker coverage that remains outside the source boundary.
