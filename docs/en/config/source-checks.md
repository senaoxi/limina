# Source Checks

`source` configures source import rules and optional unused-code analysis. For example, when `packages/app` imports `@acme/core`, Limina checks whether the `app` manifest authorizes that import. The default checks already include these base rules; you do not need to configure them to enable them.

If an import is unauthorized, first consider declaring the dependency in the package that uses it. Use `importAuthority` below when the project intentionally shares a workspace root dependency declaration.

Omitting `source` still runs base Source Check. `source: { knip: false }` runs all applicable base checks and skips only Knip; `source: { knip: true }` also runs Knip. Standalone `limina source check` uses the same policy. Use `importAuthority: { allow: {} }` for an explicit empty grant collection.

| Field                                      | Purpose                                                                      | When omitted                                                            |
| ------------------------------------------ | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `source.importAuthority`                   | Grant selected source access to dependencies declared by the governance root | Bare package dependencies must be declared by the source-owning package |
| `source.runtimeModules`                    | Configure runtime environment modules exempt from bare package authorization | Node.js built-ins and unresolved runtime protocol modules               |
| `source.forbidCrossPackageRelativeImports` | Restrict relative imports to one package scope                               | `false`                                                                 |
| `source.knip`                              | Check unused workspace dependencies and unused source modules                | Disabled; enabling it requires `knip` to be installed                   |

These fields do not select the global source set. File scope is determined by [`scope.source`](./source-boundary.md).

## Package Ownership and Discovery Scope

Limina discovers source within the independent governance scope of each validated, activated package, including external and unnamed packages. The package root manifest determines source ownership and dependency authorization. Source selectors relative to `config.rootDir` may contain `../`, but only filter discovered candidates; they cannot add inactive directories to governance.

By default, a nested `package.json` stops traversal by the outer package. With [`scope.regions.extendNestedPackageScopes`](./regions.md#extendnestedpackagescopes), eligible unnamed nested scopes can remain in the outer region. Their source uses the outer package's dependency declarations, while the nested manifest still defines the package scope for strict relative imports and `#imports`. See [Regions](./regions.md) for the full rules on nested workspace boundaries and exclusions.

Each ordinary source config and all its directly governed roots share one nearest `package.json`. One package may have multiple source configs, including named leaves reached through a solution. Each implementation root has one leaf. Declaration roots (`.d.ts`, `.d.mts`, and `.d.cts`) may be shared by leaves in that scope. When more than one leaf can interpret a declaration, select its semantic context with `liminaOptions.declarationContexts` in the source tsconfig. Standalone source checks use the same declaration-context decision during graph preparation. A reference-only solution organizes its leaves. Imported files and relative `compilerOptions.types` entries are compiler inputs and do not acquire root ownership through consumption. A relative type entry may select a declaration in another active package. The source tsconfig determines its resolution. Graph preparation rejects a target in a stopped or excluded region, including when the request contributes no reference.

For the source leaf itself and every directly governed root, the compiler path and the physical file must also share their nearest manifest. The leaf needs this binding even when it currently has no roots. A link to the whole package can satisfy this condition. A link to just its source directory can expose the linking package’s module format or `#imports` to TypeScript, in which case graph preparation rejects the root.

## Resource module imports

`source:check` checks whether CSS, SVG, YAML, text, and similar resource files exist, and whether imports meet package authorization and boundary rules. Missing resources report `LIMINA_SOURCE_RESOURCE_MODULE_NOT_FOUND`. Checkers determine whether resource types are available; run the appropriate typecheck when you need type diagnostics.

Ambient declarations do not prove physical existence. Existing resources do not prove type completeness or the presence of a bundler transformer. Resource imports alone create no declaration-provider or project reference, and a missing resource does not stop `graph prepare`. If the checker resolves the request to an actual implementation, ordinary governance rules still apply to that implementation.

Specifiers remain exact: `./foo.svg?raw` and `./foo.svg#fragment` are not stripped to inspect `./foo.svg`, nor reported missing just from their suffix. `package.json#imports` resource keys such as `#assets/logo.svg` remain intact. Limina supplies no host-specific query semantics. Ambient declarations do not establish virtual/framework-injected runtime behavior, which is not reported as physical resource absence.

## importAuthority

`source.importAuthority` controls bare package imports that are not declared by the owning workspace package manifest.

Source import authorization is strict by default: the validated source owner manifest must declare the package in `dependencies`, `devDependencies`, `peerDependencies`, or `optionalDependencies`. An owner-keyed grant can let that same source owner use dependency declarations from the governance root `package.json` for selected packages. The root manifest must declare the package in one of the same dependency sections.

Here, “source import” includes static imports, type imports, re-exports, literal dynamic imports and supported CommonJS calls collected by Limina. Virtual modules, `URL` / `data` / `file` specifiers, specifiers found only in comments, and matched [`source.runtimeModules`](#runtimemodules) are not treated as ordinary bare package dependencies.

For example, `packages/create-app` is a workspace package named `@example/create-app`. It contains template source to check under `templates/react`. The workspace root's `package.json` declares `react` and `react-dom`, but the package's own manifest does not. In the root Limina config, grant those templates access to the root dependency declarations. If you already have a config, merge `importAuthority` into `source`:

```js
import { defineConfig } from 'limina';

export default defineConfig({
  source: {
    importAuthority: {
      allow: {
        '@example/create-app': [
          {
            include: ['packages/create-app/templates/react/**'],
            workspaceRootDependencies: ['react', 'react-dom'],
            reason: 'React template sources use dependencies declared by the workspace root.',
          },
        ],
      },
    },
  },
});
```

```ts
interface SourceImportAuthorityConfig {
  allow: Record<string, SourceImportAuthorityWorkspaceRootGrant[]>;
}

interface SourceImportAuthorityWorkspaceRootGrant {
  include?: string[];
  workspaceRootDependencies: string[];
  reason: string;
}
```

`allow` keys must match source owner identities that remain in the current governed region after `scope.regions` is applied. Named workspace packages use their package name, and nameless source owners use their config-root-relative lexical package directory, including `../` when needed. `include` is optional and config-root-relative; it may contain `../` but can only filter governed source owned by the keyed owner. When omitted, the grant applies to all governed source modules owned by that source owner.

`workspaceRootDependencies` is not a direct import allowlist. It names package keys whose declarations may be read from the workspace root manifest when the owner grant and `include` scope match. Limina still requires the root manifest to declare the package. If an intermediate workspace package between the source owner and the root declares that same dependency, the root grant cannot bypass that declaration.

For imports used at runtime by the source owner, prefer declaring the dependency in that owner's manifest.

## runtimeModules

- **Type:** `string[]`
- **Default:** omitted (uses the default runtime environment module set)

`source.runtimeModules` configures host-provided runtime environment modules that are exempt from bare package `package.json` dependency authorization during `source:check`. Matched imports pass authorization directly without requiring a matching `@types/*` package or runtime dependency entry in `package.json`.

Omitting `source.runtimeModules` uses the default set. Providing an explicit array replaces that default set. Include `'...'` (at most once) to keep the default set and add custom modules, or set `runtimeModules: []` to disable the default runtime module exemptions altogether.

::: details Default `runtimeModules` set

- **Node.js built-in modules:** specifiers recognized by the active Node.js runtime's `node:module` `isBuiltin()` check (for example `node:fs`, `fs`, `node:fs/promises`, and prefix-only built-ins such as `node:test`, which matches only with the `node:` prefix).
- **Unresolved runtime protocol modules:** specifiers matching `/^[a-zA-Z][a-zA-Z0-9+.-]*:/` (for example `cloudflare:workers` or `bun:sqlite`) when module resolution finds no physical file.

:::

For example, in a VS Code extension workspace that keeps the default runtime modules and also imports the host-injected `vscode` module:

```js
import { defineConfig } from 'limina';

export default defineConfig({
  source: {
    runtimeModules: ['...', 'vscode'],
  },
});
```

To replace the default set so only `node:`-prefixed built-ins are allowed (rejecting bare `fs` and other protocol modules):

```js
import { defineConfig } from 'limina';

export default defineConfig({
  source: {
    runtimeModules: ['node:*'],
  },
});
```

Entries must be non-empty positive bare or protocol module specifier strings (or `'...'`). Glob patterns match the full import specifier, and `*` crosses `/` so `node:*` matches both `node:fs` and `node:fs/promises`, whereas an exact entry such as `'vscode'` matches only `'vscode'` (use `'vscode/**'` to match both `'vscode'` and its subpaths). Negative patterns (`!`), relative or absolute paths, `#imports`, `URL` / `data` / `file` specifiers, duplicate `'...'`, and wildcard-only patterns such as `'*'` or `'**/*'` are rejected at config load time.

Configured `runtimeModules` entries apply only when module resolution yields no physical file or resolves to a declaration file from a separate type package (such as `node_modules/@types/vscode/index.d.ts`). They never bypass governance boundaries, workspace packages, or installed runtime packages in `node_modules` (for example an undeclared `zod` package that bundles `.d.ts` files).

Bundler and framework virtual modules (`virtual:*`, `\0*`, `astro:*`, `$app/*`, `$env/*`, `$service-worker`), `URL` / `data` / `file` specifiers, and comment-only specifiers remain excluded from bare package authorization independently of `source.runtimeModules`. `source.runtimeModules` does not affect TypeScript project-reference derivation, [`graph.rules`](./graph-rules.md) dependency denials (such as forbidding `node:*` in browser-labeled projects), [`package.entries[].boundary`](./package-checks.md), or compiler type checking.

## Relative imports

Ordinary relative imports, including type imports, literal CommonJS calls and triple-slash path references, may cross package scopes inside active regions. Set `source.forbidCrossPackageRelativeImports: true` to require the importer and target to share their nearest `package.json`. Relative targets in `package.json#imports` must stay within their declaring scope. Imports into stopped or excluded regions always fail.

## knip

- **Type:** `boolean | SourceKnipCheckConfig`
- **Default:** disabled (`source.knip` omitted or set to `false`)

`source.knip` controls the `Knip`-backed parts of `source:check`: unused workspace dependencies and unused source modules.

::: warning
`knip` is an optional peer dependency of Limina. If `source.knip` is enabled but `knip` is not installed in the workspace running Limina, `source check` fails with a missing peer dependency error before source analysis starts. When `source.knip` is disabled, Limina does not resolve or run Knip. Install and verify `knip` explicitly in CI when unused-dependency and unused-module coverage is required.
:::

For example, install a version supported by the current source in the single-package project where Limina is installed:

```sh
pnpm add -D 'knip@^6.0.0'
```

At a pnpm workspace root, add `-w`. Then enable it in the Limina config. If a config already exists, merge in the `source` field:

```js
import { defineConfig } from 'limina';

export default defineConfig({
  source: { knip: true },
});
```

Run `pnpm exec limina source check` to see the result. Findings depend on the project entries. Before removing a reported file, consider whether a test runner, generated code, or another tool loads it.

Use `knip: true` to use Limina's generated default `Knip` config. Use `knip: false` or omit the option to disable these `Knip`-backed checks. Object form enables the checks and must declare `root` or `workspaces` (or both). Use `{ root: {} }` for the governance root package, or `{ workspaces: {} }` when no extra rules are needed:

```ts
interface SourceKnipEntryConfig {
  files: string[];
  reason: string;
}

interface SourceKnipIgnoredDependencyConfig {
  dep: string;
  reason: string;
}

interface SourceKnipIgnoredFileConfig {
  file: string;
  reason: string;
}

interface SourceKnipWorkspaceConfig {
  entry?: SourceKnipEntryConfig[];
  ignoreDependencies?: SourceKnipIgnoredDependencyConfig[];
  ignoreFiles?: SourceKnipIgnoredFileConfig[];
}

type SourceKnipCheckConfig =
  | { root: SourceKnipWorkspaceConfig; workspaces?: Record<string, SourceKnipWorkspaceConfig> }
  | { root?: SourceKnipWorkspaceConfig; workspaces: Record<string, SourceKnipWorkspaceConfig> };
```

`source.knip` accepts only `true`, `false`, or the object form above. An empty object, `null`, arrays, scalars, unknown fields, and a non-object `root` or `workspaces` value are invalid configuration.

`source.knip.root` is the only way to configure the governance root package, in both single-package projects and workspaces. It works with or without a package name. Root entries, ignores, build-script inference, multiple tsconfig groups, and findings retain that package's validated ownership. The package must already be active: `root` cannot reactivate an excluded root.

`source.knip.workspaces` keys name active, non-root workspace packages, such as `@acme/app`. Unknown or excluded names fail `source check`. Configure the root package under `root`, not with `"."` or its package name in `workspaces`. Relative directories are not supported keys. Unnamed non-root packages remain source owners but cannot be configured here by package name.

`source.knip.root` and `source.knip.workspaces[pkg]` only configure extra reachability and ignore rules. Package-specific `Knip tsconfig` selection comes from static direct `limina build <config>` scripts. If a package does not declare one, Limina runs Knip for that package without `--tsConfig`, so `Knip` uses its own default `tsconfig` behavior.

A static package script can override that default and give Limina a package-specific `Knip tsconfig` source:

```json
{
  "scripts": {
    "build": "limina build tsconfig.json"
  }
}
```

The `<config>` path is resolved from the package directory. It must be a `JSON` file inside the workspace. Managed scripts must point at a Limina-managed config whose output build module exists. Raw package-script configs must use `--raw --preset <tsc|tsgo|vue-tsc>`, stay inside the owning package directory, and never point at generated `.limina` configs. Limina supports only direct static forms such as `limina build tsconfig.json`, `limina build tsconfig.dts.json --raw --preset tsgo`, `pnpm limina build tsconfig.json`, and `pnpm exec limina build tsconfig.json`. Dynamic Shell scripts such as `limina build $CONFIG` are reported as unsupported. Single-package support does not expand this parser's invocation syntax to npm, Yarn, or Bun wrappers; direct `limina build` remains available in those projects.

Limina disables `Knip`'s implicit `index` / `main` / `cli` entry guessing by writing `entry: []` for governed owner workspaces. Default reachability still includes package manifest entries (`exports`, `main`, `module`, `browser`, `bin`, `types`, `typings`), `Knip` plugin-discovered entries, package scripts, and Limina-generated virtual entries for application-style owners.

When package entries point at build artifacts, `Knip` may need a `tsconfig` with enough `rootDir` / `outDir` information to map those artifacts back to source files. In managed mode, declare that layout with `liminaOptions.outputs` on the source leaf and point a static `limina build <config>` package script at the managed source or aggregator config. For a package-local hand-authored build `tsconfig`, use `limina build <config> --raw --preset <checker>`.

In this example, `package.json` exposes the built files, and the selected source tsconfig describes their source tree. `@example/utils` exposes:

```json
{
  "exports": {
    "./env": "./dist/src/env.js"
  }
}
```

Then the source leaf can describe the source-to-output layout:

```json
{
  "liminaOptions": {
    "outputs": {
      "rootDir": ".",
      "outDir": "./dist"
    }
  },
  "compilerOptions": {
    "module": "ESNext"
  },
  "include": ["src/**/*.ts"]
}
```

With a matching source/output layout, `utils/dist/src/env.js` can correspond to `utils/src/env.ts`. Limina's managed artifact-to-source entries require a selected generated Knip config, a referenced generated output project with explicit `rootDir` / `outDir`, a manifest target inside that output root, and a candidate already in the owner's checked source module set. Directory options alone do not guarantee that every artifact entry becomes reachable; raw/default configs also depend on Knip's own resolution.

Together with the earlier `"build": "limina build tsconfig.json"` package script, this lets Limina select the config for package-entry analysis.

If the derived `Knip tsconfig` does not clearly describe `outDir` / `rootDir`, `Knip` can see the `dist` entry but may not find the source module behind it. That source file may be reported as unused. Prefer fixing `liminaOptions.outputs` or using an explicit raw `limina build <config> --raw --preset <checker>` package-local config over adding tool-only package export conditions just to satisfy `Knip`.

Limina also determines `Knip`'s `project` file set automatically from checked source modules. Users do not configure `project`.

```js
import { defineConfig } from 'limina';

export default defineConfig({
  source: {
    knip: {
      workspaces: {
        '@acme/app': {
          entry: [
            {
              files: ['packages/app/src/**/*.spec.ts'],
              reason: 'Vitest loads spec modules directly.',
            },
          ],
          ignoreDependencies: [
            {
              dep: '@acme/runtime',
              reason: 'Loaded by generated code outside the entry graph.',
            },
          ],
          ignoreFiles: [
            {
              file: 'packages/app/src/generated/runtime.ts',
              reason: 'Generated runtime module loaded by the framework.',
            },
          ],
        },
      },
    },
  },
});
```

### root.entry / workspaces[pkg].entry

- **Type:** `Array<{ files: string[]; reason: string }>`

Use `entry` to add package-owned source roots beyond package exports. For example, test runners may load `*.spec.ts` files directly.

Entry configs must use positive `glob` patterns relative to `config.rootDir`, stay inside the package directory addressed by `root` or `workspaces[pkg]`, and provide a non-empty `reason`. External activated packages use `../`; patterns still only filter the corresponding owner's discovered source modules.

### root.ignoreDependencies / workspaces[pkg].ignoreDependencies

- **Type:** `Array<{ dep: string; reason: string }>`

`source check` verifies that workspace packages declared in `package.json` are reachable from the importing package's public entry graph. This applies to every workspace package, including the workspace root.

For dependencies used by generated code, runtime strings, or another path `Knip` cannot see, add an ignore entry with a reason: use `source.knip.root` for the governance root package and `source.knip.workspaces[pkg]` for a named non-root package.

Ignore entries must name an existing workspace package in `dep` and a dependency pair still declared in the importer manifest addressed by `root` or `workspaces[pkg]`. If the dependency is intentionally retained, keep the reason close to the config; if it is no longer needed, remove the dependency instead.

### root.ignoreFiles / workspaces[pkg].ignoreFiles

- **Type:** `Array<{ file: string; reason: string }>`

Use `ignoreFiles` only when a source module is intentionally retained but not visible to `Knip`.

Ignore entries must use a config-root-relative file path and a non-empty reason. The path may contain `../`, but the file must belong to the known source module set of the package addressed by `root` or `workspaces[pkg]`.
