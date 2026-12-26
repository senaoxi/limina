# Check imports and dependencies

Imagine that `packages/app/src/main.ts` contains `import { format } from '@acme/core'`. Your editor can jump to `format`, yet someone installing `app` on its own may never receive `@acme/core` if only the workspace root declares it. Run `pnpm exec limina source check` to trace that import to the package that uses it and check its dependency declarations.

For an unauthorized import, open `packages/app/package.json` first. If `app` needs `@acme/core` at runtime, usually you should add it to `dependencies` there and rerun the command. Consider `importAuthority` below for templates or tooling that intentionally share the root's dependencies.

The default `limina check` includes source checks. Omitting `source` and setting `source: { knip: false }` both keep import checks active. To find unused workspace dependencies and files as well, install and enable [Knip](#knip).

| Field                                      | Purpose                                                                      | When omitted                                              |
| ------------------------------------------ | ---------------------------------------------------------------------------- | --------------------------------------------------------- |
| `source.importAuthority`                   | Grant selected source access to dependencies declared by the governance root | Normally, the importing package declares the dependency   |
| `source.rules`                             | Forbid packages, `#imports`, or Node built-ins per source `tsconfig`         | No dependency deny rules are applied                      |
| `source.runtimeModules`                    | Configure runtime environment modules exempt from bare package authorization | Node.js built-ins and unresolved runtime protocol modules |
| `source.forbidCrossPackageRelativeImports` | Restrict relative imports to one package scope                               | `true` with Knip enabled, otherwise `false`               |
| `source.knip`                              | Check unused workspace dependencies and unused source modules                | Disabled; enabling it requires `knip` to be installed     |

Source checks the files that active source configs actually govern, including JavaScript admitted by `allowJs`. The [required coverage list](./source-boundary.md) only determines which files Proof expects a checker to cover. A Proof exception grants no import permission.

## Package Ownership and Discovery Scope

Each activated package has a validated identity, including external and unnamed packages. Its root manifest supplies dependency declarations. The nearest `package.json` determines the package scope, which can be narrower.

By default, a nested `package.json` stops traversal by the outer package. With [`regions.scope.extendNestedPackageScopes`](./regions.md#extendnestedpackagescopes), eligible unnamed nested scopes can remain in the outer region. Their source uses the outer package's dependency declarations, while the nested manifest still defines the package scope for strict relative imports and `#imports`. See [Regions](./regions.md) for the full rules on nested workspace boundaries and exclusions.

A package can have several `tsconfig` files. To understand an ownership error, look at how the file entered the project.

- Files selected directly by `files`, `include`, or TypeScript defaults are root files. A source config and its roots must share their nearest `package.json`. Only one source config can own an implementation file directly.
- Root files must stay outside [output directories](./regions.md#output-directories), even when both paths share the same package. A package import can still resolve to a built declaration there.
- Configs within that package scope can share `.d.ts`, `.d.mts`, and `.d.cts` roots. If several configs can interpret imports in a declaration, select one with [`liminaOptions.declarationContexts`](../concepts.md#choose-a-declaration-configuration-context).
- Reading a file through `import` or a relative `compilerOptions.types` entry does not transfer ownership. A relative type path can select a declaration in another active package. Graph preparation rejects targets inside excluded regions or regions where discovery stopped, even if no project reference is needed.

For the source leaf itself and every directly governed root, the compiler path and the physical file must also share their nearest manifest. The leaf needs this binding even when it currently has no roots. A link to the whole package can satisfy this condition. A link to just its source directory can expose the linking package’s module format or `#imports` to TypeScript, in which case graph preparation rejects the root.

## Relative imports

Set `source.forbidCrossPackageRelativeImports: true` to require the importer and target to share their nearest `package.json`. This includes type imports, literal CommonJS calls and triple-slash path references. Relative `package.json#imports` targets must stay in the declaring scope and imports into stopped or excluded regions always fail.

With `source.knip: true` or a Knip options object, this restriction turns on automatically. Explicit `false` conflicts with either form and configuration loading fails before Knip starts. Remove `false` or disable Knip. With Knip off, this restriction defaults to `false`.

Compare the two forms in the [cross-package example](../monorepo-constraints.md#relative).

## Public workspace subpaths {#workspace-subpaths}

When `app` imports `@acme/core/helper`, it needs dependency authorization and `@acme/core` must expose `./helper` in `exports`. No `exports`, a root-only export or a blocked subpath causes `LIMINA_SOURCE_PACKAGE_SUBPATH_NOT_EXPORTED`, even if TypeScript `paths` resolves the file. This check runs with Knip off too. It leaves package-root imports, same-package references and third-party imports to the other checks.

An exact key wins over patterns. Otherwise the most specific matching pattern wins. A `null` entry blocks that path even if a broader pattern permits it. In conditional objects and arrays, one valid target is enough for this public API check. The compiler and runtime still resolve their own conditions.

```json
{
  "name": "@acme/core",
  "exports": {
    "./helper": "./src/helper.ts",
    "./internal/*": null,
    "./*": "./src/*.ts"
  }
}
```

## Resource module imports

`source:check` checks whether CSS, SVG, YAML, text, and similar resource files exist, and whether imports meet package authorization and boundary rules. Missing resources report `LIMINA_SOURCE_RESOURCE_MODULE_NOT_FOUND`. Checkers determine whether resource types are available; run the appropriate typecheck when you need type diagnostics.

Ambient declarations do not prove physical existence. Existing resources do not prove type completeness or the presence of a bundler transformer. Resource imports alone create no declaration-provider or project reference, and a missing resource does not stop `graph prepare`. If the checker resolves the request to an actual implementation, ordinary governance rules still apply to that implementation.

Specifiers remain exact: `./foo.svg?raw` and `./foo.svg#fragment` are not stripped to inspect `./foo.svg`, nor reported missing just from their suffix. `package.json#imports` resource keys such as `#assets/logo.svg` remain intact. Limina supplies no host-specific query semantics. Ambient declarations do not establish virtual/framework-injected runtime behavior, which is not reported as physical resource absence.

## importAuthority

`source.importAuthority` controls bare package imports that are not declared by the owning workspace package manifest.

For a bare import such as `import ... from 'foo'`, Limina normally looks for the package in the importer's `dependencies`, `devDependencies`, `peerDependencies`, or `optionalDependencies`. A grant can let specific files rely on a dependency already listed in one of those fields in the root manifest. Write `importAuthority: { allow: {} }` for an empty set of grants.

There is a subtle case for type-only imports such as `import type { Foo } from 'foo'`. When TypeScript selects declarations from `@types/foo` or resolves no physical file, Limina also accepts authorization for `@types/foo`. If TypeScript finds declarations bundled with `foo` itself, declaring only `@types/foo` is insufficient. Even with authorization, the compiler can still report `TS2307` when types are missing.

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

`allow` keys must match source owner identities that remain in the current governed region after `regions.scope` is applied. Named workspace packages use their package name, and nameless source owners use their config-root-relative lexical package directory, including `../` when needed. `include` is optional and config-root-relative; it may contain `../` but can only filter governed source owned by the keyed owner. When omitted, the grant applies to all governed source modules owned by that source owner.

`workspaceRootDependencies` is not a direct import allowlist. It names package keys whose declarations may be read from the workspace root manifest when the owner grant and `include` scope match. Limina still requires the root manifest to declare the package. If an intermediate workspace package between the source owner and the root declares that same dependency, the root grant cannot bypass that declaration.

For imports used at runtime by the source owner, prefer declaring the dependency in that owner's manifest.

## rules

- **Type:** `SourceRule[]`
- **Entry shape:** `{ from: string | string[]; deny: Array<{ dep: string; reason: string }> }`

`source.rules` forbids matching source projects from importing selected packages, `package.json#imports` specifiers, or Node.js built-in modules during `source:check`. Use `rules: []` for an empty rule list. To restrict TypeScript project references between source `tsconfig` files, use [`graph.rules`](./graph-rules.md).

```js
import { defineConfig } from 'limina';

export default defineConfig({
  source: {
    rules: [
      {
        from: 'apps/web/tsconfig.json',
        deny: [
          {
            dep: 'node:*',
            reason: 'Browser code cannot depend on Node built-in modules.',
          },
          {
            dep: '@acme/internal-node',
            reason: 'Browser code cannot import the server-only package.',
          },
          {
            dep: '#server/*',
            reason: 'Browser code cannot import server-only subpath aliases.',
          },
        ],
      },
    ],
  },
});
```

`from` uses the same selector rules as [`graph.rules`](./graph-rules.md#rules): it matches against **activated source configs** (POSIX paths relative to `config.rootDir`, excluding solution `tsconfig.json` aggregators and `.limina/` generated files).

- Always write the `tsconfig` filename or a wildcard explicitly (for example, `'apps/*/tsconfig.json'` or `'packages/**/tsconfig.*.json'`). Bare directory paths are not expanded.
- A literal path pointing to a solution config, `.limina/`, a directory, or a missing/unreachable config—or an invalid `deny` entry—reports `LIMINA_SOURCE_RULE_INVALID`.
- A wildcard glob that matches zero activated source configs emits a warning instead of an error.
- When multiple rules match the same source config, all matching rules apply together (logical AND), and each violating rule is reported.

Each `deny` entry's `dep` must be a package root (matching both the package root and its subpaths, such as `zod` matching `zod/v4`), a `package.json#imports` pattern such as `#server/*`, a Node built-in such as `fs` or `node:fs` (following the active Node runtime's `module.isBuiltin()` check, so prefix-only built-ins such as `node:test` require the `node:` prefix), or `node:*` for all Node built-ins. Limina checks both the raw import specifier and the resolved target's package name, so relative imports or subpath aliases targeting a denied workspace or `node_modules` package are also flagged with `LIMINA_SOURCE_DEPENDENCY_DENIED`.

`source.rules` runs independently of `source.runtimeModules`: default or configured `runtimeModules` exemptions do not bypass a `source.rules` denial.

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

You can also replace the defaults with `['node:*']`. This exempts `node:fs`. Bare `fs` loses this exemption and follows the other applicable rules. To prohibit Node built-ins in browser code, use [`source.rules`](#rules).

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

Bundler and framework virtual modules (`virtual:*`, `\0*`, `astro:*`, `$app/*`, `$env/*`, `$service-worker`), `URL` / `data` / `file` specifiers, and comment-only specifiers remain excluded from bare package authorization independently of `source.runtimeModules`. `source.runtimeModules` does not affect TypeScript project-reference derivation, [`source.rules`](#rules) dependency denials (such as forbidding `node:*` in browser projects), [`package.entries[].boundary`](./package-checks.md), or compiler type checking.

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

### Can I delete a file that Knip reports as unused?

Start by checking the entry points. For instance, a test runner can discover tests without any imports in your application code. Use `entry` for files the runner loads. If generated code loads a dependency, establish why it is needed before deciding whether to add it to `ignoreDependencies`.

Use `source.knip.root` for an active governance root package, whether named or unnamed. This setting cannot reactivate an excluded root.

`source.knip.workspaces` keys name active, non-root workspace packages, such as `@acme/app`. Unknown or excluded names fail `source check`. Configure the root package under `root`, not with `"."` or its package name in `workspaces`. Relative directories are not supported keys. Unnamed non-root packages remain source owners but cannot be configured here by package name.

Limina supplies the source files to Knip automatically and invokes Knip with `--no-gitignore` so `.gitignore` rules do not hide governed files or affect Knip cache invalidation. You can leave out `project`. In this example, `@acme/app` needs test entries and has a reason to keep one dependency and one file. Pick the fields that fit your project.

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

Use `entry` to declare package-owned entry points, such as `*.spec.ts` files discovered by a test runner. An explicit list replaces inferred entry patterns for that field. Include every pattern you still need. Knip can also discover entries from manifests, scripts and plugins.

Entry configs must use positive `glob` patterns relative to `config.rootDir`, stay inside the package directory addressed by `root` or `workspaces[pkg]`, and provide a non-empty `reason`. External activated packages use `../`; patterns still only filter the corresponding owner's discovered source modules.

### root.ignoreDependencies / workspaces[pkg].ignoreDependencies

- **Type:** `Array<{ dep: string; reason: string }>`

`source check` verifies that workspace packages declared in `package.json` are reachable from the importing package's public entry graph. This applies to every workspace package, including the workspace root.

For dependencies used by generated code, runtime strings, or another path `Knip` cannot see, add an ignore entry with a reason: use `source.knip.root` for the governance root package and `source.knip.workspaces[pkg]` for a named non-root package.

This setting only affects Knip's unused-dependency findings. It grants no import permission and cannot satisfy a missing dependency declaration.

Ignore entries must name an existing workspace package in `dep` and a dependency pair still declared in the importer manifest addressed by `root` or `workspaces[pkg]`. If the dependency is intentionally retained, keep the reason close to the config; if it is no longer needed, remove the dependency instead.

### root.ignoreFiles / workspaces[pkg].ignoreFiles

- **Type:** `Array<{ file: string; reason: string }>`

Use `ignoreFiles` only when a source module is intentionally retained but not visible to `Knip`.

Ignore entries must use a config-root-relative file path and a non-empty reason. The path may contain `../`, but the file must belong to the known source module set of the package addressed by `root` or `workspaces[pkg]`.

::: details TypeScript types for Knip settings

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

interface SourceKnipCacheOptions {
  dependencies: string[];
}

interface SourceKnipWorkspaceConfig {
  cache?: boolean | SourceKnipCacheOptions;
  entry?: SourceKnipEntryConfig[];
  ignoreDependencies?: SourceKnipIgnoredDependencyConfig[];
  ignoreFiles?: SourceKnipIgnoredFileConfig[];
}

type SourceKnipCheckConfig =
  | { root: SourceKnipWorkspaceConfig; workspaces?: Record<string, SourceKnipWorkspaceConfig> }
  | { root?: SourceKnipWorkspaceConfig; workspaces: Record<string, SourceKnipWorkspaceConfig> };
```

`source.knip` accepts only `true`, `false`, or the object form above. An empty object, `null`, arrays, scalars, unknown fields, and a non-object `root` or `workspaces` value are invalid configuration.

:::

### Inheriting `knip.json` from `config.rootDir`

When `source.knip` is enabled, Limina also checks for a static `knip.json` directly inside `config.rootDir` (the governance root containing the nearest `package.json`). `knip.json` files in child packages or ancestor directories are ignored. If `config.rootDir/knip.json` is absent, Limina uses its generated defaults; if it exists but is unreadable, not a regular file, not valid JSON, has an invalid `workspaces` object, or has a non-string-array `ignoreWorkspaces`, `source check` fails with `LIMINA_SOURCE_KNIP_CONFIG_INVALID` before starting Knip.

Limina merges configuration per activated workspace in strict priority order:

1. **Fields explicitly configured in `source.knip.root` or `source.knip.workspaces[pkg]`** (`entry`, `ignoreDependencies`, `ignoreFiles`) have the highest priority and cannot be overridden by `knip.json`, including explicit empty arrays such as `ignoreDependencies: []` or `ignoreFiles: []`.
2. **`config.rootDir/knip.json`** fills any remaining fields for that workspace (including Knip plugin configurations such as `eslint`, `prettier`, `vitest`, `paths`, `ignore`, and any of `entry`, `ignoreDependencies`, or `ignoreFiles` not set in `source.knip`). In a monorepo `knip.json`, workspace entries match exact relative paths or glob keys (such as `packages/*`) using Knip's workspace matching rules; in a single-package `knip.json` without `workspaces`, top-level workspace fields apply to the governance root.
3. **Limina defaults** supply manifest and build-output entries where available, directly governed implementation files for `project` and the applicable root dependency exemptions.

Two fields are available in `knip.json` only.

- **`project`**: Limina supplies its governed source files by default; when `config.rootDir/knip.json` configures `project` for a workspace, that `project` overrides Limina's default `project`.
- `ignoreWorkspaces` omits matching workspaces from Knip checks. Each package run also isolates the selected package from its siblings, even with an empty list.

Workspace activation and reported file boundaries still stay inside Limina's active `regions.scope`: `knip.json` cannot activate excluded workspaces or report files outside active regions.

### Package boundaries and reuse {#package-reuse}

Limina runs Knip from the governance root for one activated workspace at a time. It keeps the root context, including root scripts, and isolates siblings. An application without `exports` still needs real entry points. A script in `app` that calls `../tools/src/generate.ts` cannot keep that file alive in `tools`. If it is a supported tool, declare it in the provider's workspace in the root `knip.json`. Use workspace-relative paths here.

```json
{
  "workspaces": {
    "packages/tools": { "entry": ["src/index.ts", "src/generate.ts"] }
  }
}
```

A valid `workspaceRootDependencies` grant exempts matching workspace dependencies declared by the root from the root's unused-dependency check. It leaves child declarations and every import authorization check intact. While the grant remains, Knip may miss an unused root declaration even after its last use disappears. Remove obsolete grants.

The workspace daemon remembers which packages completed Knip successfully. Limina automatically tracks governed source files, source `tsconfig` files, and the relevant `package.json` files. An ordinary source edit normally reruns only the affected package and reuses its Knip cache under `.limina/cache/knip-v1`. If a governed source `tsconfig` or a package manifest affecting it becomes invalid, Limina clears that package's Knip cache before rerunning it. Changing the root `knip.json` clears completion records and Knip caches for all packages. [`concurrency.packageEntries`](./execution.md) limits parallelism to at most four Knip processes.

### root.cache / workspaces[pkg].cache {#knip-cache}

- **Type:** `boolean | { dependencies: string[] }`
- **Default:** `true` (respects Limina's top-level `cache` setting and `--force`, with no extra file dependencies)

`source.knip.root.cache` applies only to the governance root package. For a named non-root package, use `source.knip.workspaces[packageName].cache`.

Set `cache: false` when a package's Knip plugins depend on dynamic, glob-discovered, or non-enumerable inputs. Before running Knip for a package configured with `cache: false`, Limina clears that package's Knip cache directory under `.limina/cache/knip-v1`, skips verdict and daemon completion reuse for that package, and invokes Knip without `--cache`. Sibling packages continue reusing their caches normally.

Explicit `cache: true` or `cache: { dependencies: [...] }` participates in caching only when caching is enabled globally. Neither overrides top-level `cache: false` or `pnpm exec limina check --force`. In object form, `dependencies` is required (`cache: {}` is invalid); `dependencies: []` adds no extra files.

To keep caching enabled while tracking extra files that plugins read, list each exact file under every package whose Knip result depends on it. For example, suppose a plugin reads `tools/entries.json` for both the root package and `@acme/app` in `packages/app`, Vite reads the app's `index.html`, and `@acme/docs` discovers files dynamically so it opts out of caching:

```js
import { defineConfig } from 'limina';

export default defineConfig({
  source: {
    knip: {
      root: { cache: { dependencies: ['./tools/entries.json'] } },
      workspaces: {
        '@acme/app': {
          cache: { dependencies: ['./index.html', '../../tools/entries.json'] },
        },
        '@acme/docs': { cache: false },
      },
    },
  },
});
```

Relative paths in `cache.dependencies` start in **the directory of the package that uses the file**. Use exact file paths. Absolute paths and `../` are valid. Limina combines duplicates and rejects directories, globs, and URLs. You can list a file before it exists.

Changing the module script path in `packages/app/index.html` now invalidates the app's Knip result and cache. Creating, editing, or deleting `tools/entries.json` does the same for both packages. If you list a governed source file, editing it clears the consuming package's Knip cache even when ordinary source edits would allow reuse.

Enabling `source.knip` automatically enables [`source.forbidCrossPackageRelativeImports`](#relative-imports). That rule covers relative imports that Limina checks. Limina does not scan the package for extra resources or trace files that a tool reads indirectly. List each such file, even inside the same package, or set `cache: false` for that package. If a plugin looks for one file before falling back to another, list both candidates.

When upgrading, check for HTML entries, JSON or YAML settings, and `.env` files that plugins read. Declare these inputs (or disable caching for affected packages) even if you always run without a Daemon. Standalone checks no longer include every resource in a package's cache key. A change to an undeclared file can leave a stale success.

These settings only control cache reuse. They do not select an empty package, change Source ownership, grant import permission, or make a file a Knip entry. If an omitted file leaves a stale result, declare it (or set `cache: false`) on each affected package and run `pnpm exec limina check --force` from the workspace root.

Use top-level [`cache.dependencies`](./config-file.md#cache-dependencies) for files that affect the entire configuration. Its paths are relative to the Limina config file. Changing a listed file can also rerun checks for unrelated packages.

### How does Knip find the source behind a dist entry?

Limina groups the package's active source configs in a solution, including projects with no build script. It passes the selected references to Knip in a temporary config, so a standalone check does not depend on a previous `graph prepare`. A package that only needs dependency checks can run without a source project.

A static build script can supply additional output mappings. For example, add the following to the package manifest.

```json
{
  "scripts": {
    "build": "limina build tsconfig.json"
  }
}
```

The `<config>` path is resolved from the package directory. It must be a `JSON` file inside the workspace. Managed scripts must point at a Limina-managed config whose output build module exists. Raw package-script configs must use `--raw --preset <tsc|tsgo|vue-tsc>`, stay inside the owning package directory, and never point at generated `.limina` configs. Limina supports only direct static forms such as `limina build tsconfig.json`, `limina build tsconfig.dts.json --raw --preset tsgo`, `pnpm limina build tsconfig.json`, and `pnpm exec limina build tsconfig.json`. Dynamic Shell scripts such as `limina build $CONFIG` are reported as unsupported. Single-package support does not expand this parser's invocation syntax to npm, Yarn, or Bun wrappers; direct `limina build` remains available in those projects.

Package manifest fields such as `exports`, `main` and `bin`, scripts and plugins can supply entries. Check that Knip discovers each independent application or tool. A broad export pattern can still leave a file unreachable.

Limina escapes literal filenames when it generates Knip project patterns. Knip also reads the original manifest and imports. With Knip 6.38, a source export such as `./src/[id].ts` can also match `src/i.ts`, and a relative import of `./!note.js` may leave `!note.ts` listed as unused. Check these paths directly before removing files.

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
