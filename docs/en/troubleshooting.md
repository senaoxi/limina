# Troubleshoot a failed check

## Identify the failing task

If you only have a task name, [open the details for this run](./built-in-tasks.md#issues). If several tasks are `blocked`, start with the preparation error near the top. Edit the files you maintain and rerun the original command. Limina rewrites generated configs under `.limina/`.

| Symptom                                                                | Check first                                                                                                                   |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| A new file reports `LIMINA_PROOF_UNCOVERED_SOURCE_FILE`                | [Which config should include it](#uncovered)                                                                                  |
| `LIMINA_PROOF_ANCESTOR_ENTRY_MISSING`                                  | [Find one associated entry above the files](#mismatch)                                                                        |
| An implementation file has two owners or a declaration needs a context | [How to assign files to projects](./concepts.md)                                                                              |
| An import crosses a package boundary or lacks authorization            | [Relative paths](#relative) and [dependency declarations](#unauthorized) have different fixes                                 |
| `LIMINA_GRAPH_WORKSPACE_IMPORT_UNRESOLVED`                             | [Where the checker resolved the package entry](./import-resolution-to-declaration-build-graph.md#unresolved-workspace-import) |
| `Generated project reference cycle`                                    | [Whether two projects each need the other to build first](./why-import-is-not-references.md)                                  |
| A component was missed or you only have a compiler exit code           | [Framework dependencies](#framework) and [compiler diagnostics](#checker-build-diagnostics)                                   |
| JSON imports report `TS6307`                                           | [How to include JSON explicitly](#json)                                                                                       |
| pnpm refuses to install at the root                                    | [Whether to install in the workspace root](#pnpm-root)                                                                        |
| A source project selects a file in an output directory                 | [How to separate source from output](#output-directory)                                                                       |
| An error mentions `regions.scope.exclude`                              | [Which package directory the rule matched](#regions)                                                                          |

## Why do I see an old report after editing a file?

`--issues` does not rerun checks. It reads saved records from the selected governance root. If the latest registered attempt is incomplete, interrupted, or corrupt, it does not return older issues. Errors before attempt registration, such as config-loading failures, can leave the previous completed record available, so compare its timestamp with the current terminal error. See [issue queries](./cli.md#limina-check-pipeline) for scope and options.

## A new file reports `LIMINA_PROOF_UNCOVERED_SOURCE_FILE` {#uncovered}

The file is in the source scope expected to be checked but does not have the required coverage. After a default check, run `pnpm exec limina check --issues --task proof:check --verbose` to find the file path. Choose the fix based on the file's purpose.

- If an existing config should check it, inspect that `tsconfig`'s `files`, `include`, and `exclude` and add the file to an appropriate source config.
- If it needs a separate type environment, create a source config and let a selected `tsconfig.json` entry reach it through an aggregator reference.
- If an entire package or scope should leave governance, review [`regions.scope`](./config/regions.md).
- For an intentional gap, explain the file or glob in the [allowlist](./config/proof-allowlist.md).

For example, a project that only includes `src` can miss `limina.config.mts` itself. [Give the config coverage or document the exception](./existing-project.md#config-coverage).

## No associated ancestor entry {#mismatch}

When [`proof.requireAncestorEntry`](./config/proof-allowlist.md#ancestor-entry) is enabled, inspect the source config, common directory and candidate entries in `LIMINA_PROOF_ANCESTOR_ENTRY_MISSING`. Check for directly included scripts outside the entry directory, including JavaScript enabled with `allowJs`.

Add a `tsconfig.json` in or above that directory that references the project, or split the inputs between appropriate configs. An unrelated entry nearby does not help. Run `pnpm exec limina proof check` again.

## A relative import crosses a package boundary {#relative}

`LIMINA_SOURCE_RELATIVE_IMPORT_ESCAPES_SCOPE` means a relative import crosses the package boundary defined by the nearest `package.json`. Inspect the importing file, target, and both manifests in the report. If the code uses another package, expose a public entry in the provider, declare the dependency in the consumer's `package.json`, and import by package name. See [Source Checks](./monorepo-constraints.md) for details.

## A package import is not authorized {#unauthorized}

`LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED` means the import cannot be explained by the owning package's dependency declarations or an applicable grant. Inspect the package name and manifest path, and prefer declaring the dependency in the package that uses it. If you intentionally share a root dependency, see [import authorization](./config/source-checks.md#importauthority) and configure a limited grant as needed.
For `LIMINA_SOURCE_PACKAGE_SUBPATH_NOT_EXPORTED`, check the [provider’s `exports`](./config/source-checks.md#workspace-subpaths). A declaration in the consuming manifest cannot make a private subpath public.

## A framework checker is missing dependencies or source coverage {#framework}

Use the error to check whether the Vue, Astro, or Svelte checker and its dependencies are available in the corresponding execution scope. Astro also needs framework types generated ahead of time.

A named or inferred framework checker adds [its main extension](./config/source-boundary.md) across all active regions. For a missed component, check which entry reaches the source config, which framework was selected and whether that config directly includes the file.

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

Here `resolveJsonModule` allows TypeScript to resolve the import, but `include` selects only `.ts` files. A type check with this non-composite config may pass. Limina's generated declaration-build config enables `composite` and uses an explicit file list, so this layout may report `TS6307` for the JSON file. The result also depends on file location, output paths, and the TypeScript version; not every JSON import triggers this error.

For this example, add the JSON to the source `tsconfig`'s `include`, retaining the other compiler options:

`tsconfig.json`:

```jsonc
{
  "include": ["src/**/*.ts", "src/settings.json"],
}
```

JSON is outside the fixed Proof inventory. Once the compiler inputs are correct, rerun `pnpm exec limina check`. Directly included JSON files must still respect package scope and any enabled ancestor entry constraint.

## A project selects a file in an output directory {#output-directory}

Look for `LIMINA_GRAPH_SOURCE_PACKAGE_SCOPE_MISMATCH` with an `output directory` line. For example, `tools/tsconfig.json` might select `product/manual.ts` while `producer/tsconfig.json` declares `../product` as its [output directory](./config/regions.md#output-directories). The `declared by` line identifies the project or package entry that reserved the directory.

- For handwritten code, move the file into the source tree or choose a dedicated output directory.
- For a generated file, remove it from `files` or narrow `include`. A consumer can still use the generated declaration through the dependency's public entry.

## Errors excluding a package or package scope {#regions}

### `regions.scope.exclude[...].kind is required`

Use `workspace-package` for a workspace member or `nested-package` for a nested manifest directory. Limina requires an explicit `kind` for each rule. To skip an automatic TypeScript entry, use [`regions.checkers.auto.exclude`](./config/checkers.md#skip-auto-entry).

### `regions.scope.exclude[...] does not match an exact governance candidate` {#regions-exclude-no-match}

The diagnostic is `regions.scope.exclude[index].include[entryIndex] ("pattern") does not match an exact governance candidate for kind '<kind>'.`, identifying the unmatched rule and `include` entry. When an unmatched `nested-package` entry matches a workspace package or a nested workspace root, the message also lists the matched path(s). Check:

1. `kind` matches the candidate type (`workspace-package` for workspace members, `nested-package` for nested manifests inside an active package).
2. For `workspace-package` or `nested-package`, `include` selects the candidate root directory relative to `config.rootDir`, including `../` when needed, not its package name or config path.
3. The directory is not a fixed discovery ignore such as `node_modules`, `.git`, `.limina`, or a configured output directory.

For example, select an activated package rooted at `packages/playground` with `kind: 'workspace-package'` and `include: ['packages/playground']`.

### `Multiple regions.scope.exclude rules match` {#regions-exclude-overlap}

The diagnostic lists the candidate kind and path after `Multiple regions.scope.exclude rules match`. Make the patterns for that `kind` non-overlapping. Rule order does not choose a winning reason.

Nested workspace roots do not need exclusion rules. They automatically stop the current package's traversal, and activated packages below them start independent governance tasks.
