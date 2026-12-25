# Choose packages and directories to check

A repository may contain a library you ship, an experimental package, and test fixtures with their own `package.json`. Which directories belong in the same check? Limina finds workspace members, then decides where to stop looking for files inside each package. The resulting area is the **governed region**, and packages participating in this run are **active packages**.

If all workspace members should participate, you can usually omit `regions.scope`. When excluding something, decide what you want to keep.

| Goal                                                      | Setting                                                                                           |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Another workflow checks an entire workspace package       | Use a `workspace-package` rule in `regions.scope.exclude`.                                        |
| A parent package should stop at a nested manifest         | This is the default. Use `nested-package` for an explicit exclusion.                              |
| Skip one automatic entry while keeping the package active | Use [`regions.checkers.auto.exclude`](./checkers.md#skip-auto-entry).                             |
| Review required coverage or change entry discovery        | See [Required checker coverage](./source-boundary.md) and [Checker configuration](./checkers.md). |

For example, if the workspace contains `packages/playground` but another checking workflow handles it, exclude it by package directory:

```js
import { defineConfig } from 'limina';

export default defineConfig({
  regions: {
    scope: {
      exclude: [
        {
          kind: 'workspace-package',
          include: ['packages/playground'],
          reason: 'This package is governed by a separate Limina run.',
        },
      ],
    },
  },
});
```

Run `pnpm exec limina check`. This leaves out the source of `playground` itself. If another package still imports that excluded source, expect a boundary finding. Check the path, then decide whether to restore the package or change the consumer's import. Excluding a parent does not automatically exclude separately selected child packages.

::: details Configuration field types

```ts
interface RegionScopeConfig {
  extendNestedPackageScopes?: boolean;
  exclude?: RegionExcludeConfig[];
}

interface RegionExcludeConfig {
  kind: 'workspace-package' | 'nested-package';
  include: string[];
  reason: string;
}
```

:::

## How Limina discovers tsconfig files in dot directories

Limina starts at each active package root. If the workspace selects `.tools` as a package, Limina discovers `.tools/tsconfig.json` and looks for source inside that package. In an ordinary package, automatic discovery skips dot directories such as `.tools` and `.cache`. The path `.` still means the current directory.

To include a hidden project, select its `tsconfig.json` with a [named checker](./checkers.md) or reference it from a selected solution. This admits the referenced config and its own reachable references. Other configs in the directory stay out of scope. Nested workspace boundaries, package boundaries and output directories still apply.

For example, an unselected `.cache/tsconfig.json` cannot hide `generated/` by declaring `liminaOptions.outputs.outDir` as `../generated`. If the solution that introduced a hidden config disappears under an output root, Limina reevaluates the config's visibility before retaining its outputs.

## exclude

- **Type:** `RegionExcludeConfig[]`
- **Default:** `[]`

Every rule requires `kind`, a non-empty `include` array, and a non-empty `reason`. Limina does not infer the kind from a path.

For `workspace-package` and `nested-package`, `include` patterns match only config-root-relative lexical candidate root directories. They may use `../` for activated packages outside `config.rootDir`. They do not match package names, `package.json` paths, `pnpm-workspace.yaml` paths, canonical filesystem paths, or arbitrary files. For a package or nested-package root at `packages/app/fixtures/local`, select the root with `packages/app/fixtures/local` or a root glob such as `packages/**/fixtures/**`; `**/package.json` does not select it.

Each package kind has one candidate set:

- `workspace-package` selects exact package-root candidates from the complete raw membership of the selected governance root, including a single-package root. Limina validates these rules before overlap checks, then removes each matched package from ownership, dependency authority, source and checker discovery, and generated graphs. A matched parent does not cascade to unmatched activated descendants; match every descendant explicitly when that is intended. Use `include: ['.']` to exclude only the root package when it is activated; this does not exclude the workspace or other activated packages. Explicit `package.entries` remain independent artifact entries and are not deleted by this rule.
- `nested-package` selects nested `package.json` roots inside activated packages that are neither workspace packages (active or excluded) nor nested workspace roots. It covers both eligible extended scopes and scopes where governance already stops. After exclusion, governance by the current outer package stops at that root and discovers no files below it. An independently activated workspace package beneath the boundary still starts governance from its own root; use a separate `workspace-package` exclusion to remove it from the run.

A rule is matched only against candidates of the same kind. A directory that is both a workspace package and located beneath another package therefore belongs only to `workspace-package`, never `nested-package`.

Every `include` entry in a rule must match at least one candidate of its declared kind. `workspace-package` rules are validated against the complete raw package candidate set before activation and overlap validation. `nested-package` rules are validated after nested descriptor and output visibility stabilizes. Descriptor paths, fixed discovery ignores such as `node_modules`, `.git`, `.limina`, and configured output directories, and paths belonging only to another kind cannot satisfy an `include` entry. When an unmatched `nested-package` entry matches a workspace package or a nested workspace root, the validation error lists the matched path(s) and explains why `nested-package` cannot select them. Multiple rules may not match the same candidate; make their patterns non-overlapping instead of relying on array order.

### Why can an excluded package still appear in errors?

Suppose you exclude `playground` but `app` still imports its implementation. Limina flags the boundary crossing and includes the exclusion reason when available. Project references follow the same boundary. A checker's `exclude` changes where discovery starts. Already selected entries can still reach other configs through references.

To keep a package active and allow a coverage gap, use [`proof.allowlist`](./proof-allowlist.md). An outer package stops automatically at a nested workspace. A child package independently selected by the outer workspace is checked from its own directory.

## Why was a package or directory missed?

The selected config's nearest `package.json` fixes the governance root. At that root, a workspace declaration supplies raw membership through its manager adapter; without one, the raw set is `[rootPackage]`. See [Config Discovery and Governance Root](./config-file.md#governance-root). It validates `workspace-package` exclusion rules against that complete raw set and applies them before constructing the activated package index. Each remaining package is a separate package island, and its root `package.json` is the owner manifest for source ownership and dependency authorization. An activated package may be outside `config.rootDir`; reports keep its lexical display path, such as `../shared`, while ownership and collision checks use its canonical physical directory.

Workspace package discovery follows the selected manager's policy. Its traversal always excludes the following directory names:

| Manager | Hard ignores                         |
| ------- | ------------------------------------ |
| pnpm    | `node_modules`, `bower_components`   |
| npm     | `node_modules`                       |
| Yarn    | `node_modules`, `.git`, `.yarn`      |
| Bun     | `node_modules`, `.git`, `CMakeFiles` |

`test` and `tests` are ordinary candidate directories when matched. Glob selection is manager-specific: for example, later positive patterns can re-include packages in npm and Bun, while pnpm and Yarn retain exclusions. An exact exclusion of a package need not exclude its descendants; declare subtree exclusions when that is intended. Root manifests are included independently of the globs, and names are optional.

Limina selects the strategy from the governance root's workspace declaration and package-manager metadata. The version in `packageManager` does not change these selection rules. If your project depends on discovery behavior specific to a package-manager version, compare the governed scope with your actual workspace members. See [Config File](./config-file.md#governance-root) for how the manager is identified.

These supported discovery rules do not certify the manager's full configuration. Limina keeps the hard ignores above even where a manager version accepts an explicit metadata-directory shortcut.

Inside each base unit, boundaries work as follows:

- A nested `package.json` stops governance at that directory by default.
- A nested workspace root (`pnpm-workspace.yaml` or `package.json` with its own `workspaces`) always stops traversal for the current package island.
- An activated child package is not traversed by its activated parent. Limina starts a separate discovery job from the child root instead.
- A directory that is not inside an activated workspace package is not part of the current region merely because it is below the workspace root.

For example, with the default configuration:

```text
packages/app/                         governed; packages/app/package.json owns it
packages/app/src/                     governed by the same owner
packages/app/fixtures/package.json    nested package-scope boundary
packages/app/fixtures/src/            outside the current region
packages/app/vendor/pnpm-workspace.yaml  hard workspace boundary
packages/app/vendor/pkg/              outside the current region
```

Automatic checker discovery does not descend into stopped boundaries. If an explicitly selected source config owns or includes files across one of those boundaries, Limina reports the boundary violation instead of silently widening the region.

These stopping points apply to the package currently being searched. If the workspace also selects `packages/app/vendor/pkg` separately, `app` stops at `vendor` while Limina starts from `pkg` to find its own files and checker entries. Members outside the workspace root work the same way.

The default check validates package scope during `workspace:validate`. It reports these structural problems before assigning ownership.

- a non-root package that remains activated after `workspace-package` exclusions and also declares another workspace root reports `LIMINA_WORKSPACE_REGION_OVERLAP`;
- two lexical package roots that resolve to the same physical directory report `LIMINA_WORKSPACE_PACKAGE_IDENTITY_CONFLICT`;
- unsafe output ownership and non-stable output visibility report `LIMINA_WORKSPACE_OUTPUT_ROOT_INVALID` or `LIMINA_WORKSPACE_OUTPUT_CYCLE`.

Migration uses the same package boundaries. These are workspace validation errors. Invalid package regions do not participate in ownership, source discovery, generated graphs, migration, package selection, release selection, or artifact generation.

## extendNestedPackageScopes

- **Type:** `boolean`
- **Default:** `false`

Set `regions.scope.extendNestedPackageScopes` to `true` when a nested `package.json` is a package scope used for resolution, but its source should remain governed by the surrounding workspace package.

A nested `package.json` can be extended only when all of these conditions hold:

1. The current workspace declaration does not identify its directory as a workspace package.
2. The manifest does not have its own `name` field.
3. The directory is not inside a nested workspace boundary.

The `name` check is based on the presence of the field, not whether its value is useful. For example, `"name": ""` and `"name": null` still prevent extension.

Extension is local to the current region. Limina may continue through several consecutive eligible package scopes, but it stops at the first ineligible nested manifest or nested workspace boundary. It cannot use this option to absorb an unrelated directory outside the activated workspace packages.

An extended package scope does not become a new source owner. Its source continues to use the surrounding workspace package's owner manifest and dependency declarations. The nested manifest still remains the nearest package scope for relative-import boundaries and `package.json#imports` resolution.

## How do I keep output paths from hiding source? {#output-directories}

For example, `liminaOptions.outputs.outDir: "dist"` in `packages/app/tsconfig.json` and `package.entries[].outDir: "packages/app/dist"` in the workspace config can refer to the same directory. Check where each path starts before entering it.

- Proof exceptions and `regions.scope` selectors are relative to `config.rootDir` and may contain `../`;
- `package.entries[].outDir` is relative to `config.rootDir` and may point into an external activated package;
- `liminaOptions.outputs.outDir` is relative to the source `tsconfig` that declares it;
- issue paths are relative to `config.rootDir`, including `../` when needed;
- Limina keeps generated checker configs, internal declarations, and caches under `.limina`. For external packages it uses paths such as `external/<stable-id>/...` so that `../` cannot take those files outside the directory. Files for consumers go to the output directory you specify.

**Give outputs a dedicated directory.** For example, `packages/app/tools/tsconfig.json` can write to `../generated`. The directory can be outside `tools`. Keep source files out of `packages/app/generated` and make sure no project's `files` or `include` picks up files there.

Limina recognizes two sources of output directories, even before a build runs.

- A `package.entries[].outDir` declaration applies independently of checker selection.
- A source config's `liminaOptions.outputs` applies when automatic discovery, a named checker or a selected solution's references bring that project into the check. Setting TypeScript's `compilerOptions.outDir` alone does not register an output directory with Limina.

For example, if you skip the automatic entry for `tools/tsconfig.json`, a selected solution can still reference it. Remove the last route to the project and its declaration stops applying. If no other declaration covers `generated`, [Proof](./source-boundary.md#dot-segments) looks there again for files that require coverage.

Inside an output directory, even a nested `package.json` cannot bring files back into source discovery. A config that directly selects an output file gets a [boundary error](../troubleshooting.md#output-directory). A consumer can still import a package whose public entry resolves to a built declaration there.

An output directory cannot equal or contain `config.rootDir` or an active package root, or overlap `.limina`. Limina checks both configured paths and physical paths after resolving symlinks. Active child packages remain protected even if their parent is excluded. If directories hide their own declaring configs or two configs hide one another, Limina reports the conflict.
