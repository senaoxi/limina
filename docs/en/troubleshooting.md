# Troubleshoot a failed check

## Identify the failing task

If you only have a task name, [open the details for this run](./built-in-tasks.md#issues). If several tasks are `blocked`, start with the preparation error near the top. Edit the files you maintain and rerun the original command. Limina rewrites generated configs under `.limina/`.

| Symptom                                                                | Check first                                                                                                                   |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| A new file reports `LIMINA_PROOF_UNCOVERED_SOURCE_FILE`                | [Which config should include it](#uncovered)                                                                                  |
| An excluded file reports `LIMINA_PROOF_SOURCE_BOUNDARY_MISMATCH`       | [Which config still includes it](#mismatch)                                                                                   |
| An implementation file has two owners or a declaration needs a context | [How to assign files to projects](./concepts.md)                                                                              |
| An import crosses a package boundary or lacks authorization            | [Relative paths](#relative) and [dependency declarations](#unauthorized) have different fixes                                 |
| `LIMINA_GRAPH_WORKSPACE_IMPORT_UNRESOLVED`                             | [Where the checker resolved the package entry](./import-resolution-to-declaration-build-graph.md#unresolved-workspace-import) |
| `Generated project reference cycle`                                    | [Whether two projects each need the other to build first](./why-import-is-not-references.md)                                  |
| A component was missed or you only have a compiler exit code           | [Framework dependencies](#framework) and [compiler diagnostics](#checker-build-diagnostics)                                   |
| JSON imports report `TS6307`                                           | [How to include JSON explicitly](#json)                                                                                       |
| pnpm refuses to install at the root                                    | [Whether to install in the workspace root](#pnpm-root)                                                                        |
| An error mentions `regions.scope.exclude`                              | [Which directory or config the rule matched](#regions)                                                                        |

## Why do I see an old report after editing a file?

`--issues` does not rerun checks. It reads saved records from the selected governance root. If the latest registered attempt is incomplete, interrupted, or corrupt, it does not return older issues. Errors before attempt registration, such as config-loading failures, can leave the previous completed record available, so compare its timestamp with the current terminal error. See [issue queries](./cli.md#limina-check-pipeline) for scope and options.

## A new file reports `LIMINA_PROOF_UNCOVERED_SOURCE_FILE` {#uncovered}

The file is in the source scope expected to be checked but does not have the required coverage. After a default check, run `pnpm exec limina check --issues --task proof:check --verbose` to find the file path. Choose the fix based on the file's purpose.

- If an existing config should check it, inspect that `tsconfig`'s `files`, `include`, and `exclude` and add the file to an appropriate source config.
- If it needs a separate type environment, create a source config and let a selected `tsconfig.json` entry reach it through an aggregator reference.
- If it should not be governed in this run, adjust [`regions.source`](./config/source-boundary.md) and check whether a checker still includes it.
- If it remains in scope but is intentionally not covered, use a reasoned [allowlist](./config/proof-allowlist.md) entry for that specific file.

For example, `limina.config.mts` itself matches the default TypeScript source scope. If the project's `tsconfig` only includes `src`, the config may be uncovered. Include it in an appropriate config or [exclude this config file explicitly](./existing-project.md#config-coverage).

## Excluding a file triggers `LIMINA_PROOF_SOURCE_BOUNDARY_MISMATCH` {#mismatch}

Suppose `tsconfig.json` includes `scripts/tool.ts` and you set `regions.source.include` to `['src/**/*.ts']`. The checker still covers the script, but Limina no longer expects it. This is the reverse of an uncovered file.

If the script belongs in the check, restore the default scope or add it to `regions.source.include`. Otherwise, inspect the `tsconfig` and imports to see how it got included. A coverage exception cannot fix this mismatch. Run `pnpm exec limina check` after editing.

## A relative import crosses a package boundary {#relative}

`LIMINA_SOURCE_RELATIVE_IMPORT_ESCAPES_SCOPE` means a relative import crosses the package boundary defined by the nearest `package.json`. Inspect the importing file, target, and both manifests in the report. If the code uses another package, expose a public entry in the provider, declare the dependency in the consumer's `package.json`, and import by package name. See [Source Checks](./monorepo-constraints.md) for details.

## A package import is not authorized {#unauthorized}

`LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED` means the import cannot be explained by the owning package's dependency declarations or an applicable grant. Inspect the package name and manifest path, and prefer declaring the dependency in the package that uses it. If you intentionally share a root dependency, see [import authorization](./config/source-checks.md#importauthority) and configure a limited grant as needed.

## A framework checker is missing dependencies or source coverage {#framework}

Use the error to check whether the Vue, Astro, or Svelte checker and its dependencies are available in the corresponding execution scope. Astro also needs framework types generated ahead of time.

Automatic checker discovery does not add `.vue`, `.astro`, or `.svelte` to Limina's default source scope. For example, if a `tsconfig` includes Vue components but `regions.source` does not, `proof:check` may report `LIMINA_PROOF_SOURCE_BOUNDARY_MISMATCH`. Adjust the source scope and framework `tsconfig` to match your project. See [the component walkthrough](./config/checkers.md#components) and [Framework Prerequisites](./config/checkers.md#framework-prerequisites) for examples and dependencies.

## A checker build fails without source diagnostics {#checker-build-diagnostics}

The `limina check` summary or saved issue may identify a failed checker and exit code without showing the compiler's diagnostic. To run the applicable internal declaration builds again and inspect their output, use:

```sh
pnpm exec limina checker build
```

This command reruns the build checkers and may update generated files and caches under `.limina/`. It does not build production artifacts. If workspace or graph preparation fails first, resolve that error before investigating checker output.

## pnpm rejects installation at the workspace root {#pnpm-root}

If pnpm reports `ERR_PNPM_ADDING_TO_ROOT`, decide where you want to run the check. To check the whole workspace, run `pnpm add -D -w limina@latest` at its root. The `-w` flag adds the dependency to the root `package.json`. To check a single package, enter its directory and run `pnpm add -D limina@latest` there.

## JSON imports report `TS6307` after adopting Limina {#json}

If the TypeScript output from `checker:build` reports that an imported JSON file is not listed in the project, first inspect the `tsconfig` responsible for the importing source.

For example, a single-package ESM project has these files:

`src/index.ts`:

```ts
import settings from './settings.json' with { type: 'json' };

export const name = settings.name;
```

`src/settings.json`:

```json
{ "name": "demo" }
```

`tsconfig.json`:

```jsonc
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "types": [],
    "resolveJsonModule": true,
  },
  "include": ["src/**/*.ts"],
}
```

Here `resolveJsonModule` allows TypeScript to resolve the import, but `include` selects only `.ts` files. Ordinary `tsc -p` may pass. Limina's generated declaration-build config enables `composite` and uses an explicit file list, so this layout may report `TS6307` for the JSON file. The result also depends on file location, output paths, and the TypeScript version; not every JSON import triggers this error.

For this example, add the JSON to the source `tsconfig`'s `include`, retaining the other compiler options:

`tsconfig.json`:

```jsonc
{
  "include": ["src/**/*.ts", "src/settings.json"],
}
```

The default `regions.source` does not include JSON. If `proof:check` reports `LIMINA_PROOF_SOURCE_BOUNDARY_MISMATCH` after the file is added to `tsconfig`, include it in Limina's source scope too. Add this to the Limina config at the project root:

`limina.config.mjs`:

```js
import { defineConfig } from 'limina';

export default defineConfig({
  regions: {
    source: {
      include: ['...', 'src/settings.json'],
    },
  },
});
```

Merge this field into an existing Limina config. `...` retains the default TypeScript source patterns; the JSON path is relative to the project root determined by the Limina config. Run `pnpm exec limina check` again. If there are multiple JSON files, add paths or patterns that fit the project.

## Errors excluding a package or config {#regions}

### `regions.scope.exclude[...].kind is required`

Every exclusion must declare one kind: `workspace-package`, `package-scope`, or `tsconfig`. Limina does not infer the kind from the path. The first two select candidate root directories; `tsconfig` selects exact config-root-relative `tsconfig.json` or `tsconfig.*.json` paths, without globs, and keeps the package activated.

### `regions.scope.exclude[...] does not match an exact governance candidate.` {#regions-exclude-no-match}

The diagnostic is `regions.scope.exclude[index] does not match an exact governance candidate.`, where `index` identifies the unmatched rule. Check:

1. `kind` matches the candidate type.
2. For `workspace-package` or `package-scope`, `include` selects the candidate root directory relative to `config.rootDir`, including `../` when needed, not its package name or config path.
3. The directory is not a fixed discovery ignore such as `node_modules`, `.git`, `.limina`, or a configured output directory.

For example, select an activated package rooted at `packages/playground` with `kind: 'workspace-package'` and `include: ['packages/playground']`.

### `Multiple regions.scope.exclude rules match` {#regions-exclude-overlap}

The diagnostic lists the candidate kind and path after `Multiple regions.scope.exclude rules match`. Make the patterns for that `kind` non-overlapping. Rule order does not choose a winning reason.

Nested workspace roots do not need exclusion rules. They automatically stop the current package's traversal, and activated packages below them start independent governance tasks.
