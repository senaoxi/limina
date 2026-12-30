# Config File

Why add a Limina config when you already have `tsconfig.json`? A `tsconfig` describes one TypeScript project. The Limina config selects projects to check together and sets rules for how they interact. Start with one small file next to the `package.json` of the project you want to check.

`limina.config.mjs`:

```js
import { defineConfig } from 'limina';

export default defineConfig({});
```

A `.ts` or `.mts` config itself [requires coverage](../existing-project.md#config-coverage) inside active regions.

A config module can export an object, a `Promise`, or a function that receives `{ command, mode }`. `defineConfig` provides type hints and preserves its input; Limina handles loading and validation. See the [configuration overview](./index.md) for each field's responsibility.

If a copied example gives you `unknown source config field`, check the spelling of the reported field and run `pnpm list limina --depth 0` to see which version your project uses. Options can vary by release. For example, some releases already [flag relative imports across packages](../monorepo-constraints.md#relative) with the default config.

## Which config will the command load? {#governance-root}

Suppose you run the command in `packages/app`. Both that package and the repository root have a `limina.config.mjs` and a `package.json`. The nearer package config wins by default. For the whole workspace, run from the root or explicitly select `pnpm exec limina --config ../../limina.config.mjs check` from the package, assuming the root config also uses `.mjs`.

There are two searches. Limina finds a config file, then looks upward from that file for a package manifest. The directory containing that manifest is the **governance root**.

Limina selects the config module first. Without `--config`, it searches upward from the current working directory, checking `limina.config.mts`, `limina.config.mjs`, `limina.config.ts`, and `limina.config.js` in that order in each directory. It then finds the nearest `package.json` above the selected config's directory to establish the governance root. If that nearest manifest is unreadable, not a regular file, invalid JSON, or not an object at the top level, loading fails there instead of skipping it.

Only that root's own workspace declarations determine membership. Without a declaration, the root package is the only package before region exclusions. An empty `{}` is sufficient: name, version, package manager, and lockfiles are all optional. Missing, ambiguous, or invalid package-manager metadata does not block governance that needs no package-manager semantics.

Within the selected root, `pnpm-workspace.yaml` takes precedence and can establish pnpm unless an explicit `packageManager` conflicts with it. `package.json#workspaces` requires an unambiguous npm, Yarn, or Bun identity: the root's `packageManager` takes precedence, otherwise same-directory lockfiles are used. Missing authority, ambiguity, or invalid declarations cause failure. A valid workspace remains a workspace even when its final membership contains only the root package.

Supported declaration forms are pnpm's `packages: string[]` (omission means no child packages), npm's `workspaces: string[]`, and the array or `{ packages: string[] }` form for Yarn and Bun. Package-manager adapters preserve their respective membership-selection and ignore rules. The package manager remains responsible for valid dependency catalogs, installability, version availability, and lockfile consistency.

In this documentation, `config.rootDir` means the governance root determined by the loader. It is a resolved runtime value, not a user-configurable field or TypeScript's `compilerOptions.rootDir`. Unless stated otherwise, paths in the Limina config are relative to this directory.

Once the same config is selected, invoking it from different directories preserves the same governance root. A repository root config governs its workspace; a child package config uses its nearest package manifest. The config module's directory need not itself be the package root. Explicit `--config` paths are relative to the command's current working directory.

```sh
pnpm exec limina --config ./limina.config.mjs check
```

See [Regions](./regions.md) for workspace membership discovery and exclusion rules.

### Locating Issue Records

Read-only `check --issues` does not import the config, resolve package-manager membership, or run checks. An explicit `--config` is only a location anchor, so the module may already have been deleted or renamed; the nearest `package.json` above its directory must still exist and be valid. Without `--config`, an existing default config must be discoverable. Missing records do not trigger fallback to an ancestor workspace.

## Config Loader

- **Type:** `'native' | 'tsx'`
- **Default:** `'native'`
- **CLI:** `--config-loader native` or `--config-loader tsx`

The `native` loader imports the config directly through the current runtime and follows its module rules. An existing `limina.config.js` can therefore use CommonJS when Node treats it as CommonJS; `.mts` and `.mjs` use ESM. Use `tsx` when the config contains TypeScript syntax that the current runtime cannot import natively. The `tsx` loader uses `tsx/esm/api`, so install `tsx` in the adopting workspace first.

## Default checks {#default-governance}

Save the file and run `pnpm exec limina check`. Even `{}` schedules the [five default tasks](../built-in-tasks.md#understand-the-default-check-first). Use `regions` to choose inputs and checkers. Omit `graph`, `source`, and `proof` to keep the base reference, dependency, and coverage checks without additional rules. Setting `source.knip: false` disables only optional Knip analysis. Run package and release checks separately.

The outer config can be empty. Once you add a group of rules, supply its required fields. For example, to clear your graph rules, omit `graph` or write `graph: { rules: [] }`. Writing `graph: {}` fails during loading.

- `graph` requires `rules`. Use `rules: []` when there are no additional rules.
- `proof` accepts `allowlist`, `requireAncestorEntry` or both. An empty allowlist permits no gaps.
- `source` requires at least one of `knip`, `forbidCrossPackageRelativeImports`, `importAuthority`, `rules`, or `runtimeModules`. `importAuthority` requires `allow` (`allow: {}` grants no root exceptions), `rules: []` declares no additional dependency deny rules, and `runtimeModules: []` disables default runtime module exemptions. The object form of `knip` requires `root` or `workspaces`.

The `graph`, `source`, and `proof` domains and their nested fields do not accept an explicit `undefined`. Omit a field when you want its default. Unknown fields, invalid types, and empty domains fail at loading. Checks report paths, ownership, and coverage problems that require examining the workspace.

Config factories and Promises are evaluated before validation and task selection. To omit a field such as `source` conditionally, use an object spread rather than `source: undefined`. Compute dynamic values inside the factory, then return ordinary data.

::: details Configuration data constraints

`graph`, `source`, and `proof` must be own data properties. Top-level domains may be non-enumerable; nested fields must be enumerable data properties on plain objects or arrays. These domains reject accessors, proxies, inherited fields, and cycles. Validation preserves `false` and empty collections without filling defaults or stripping fields. Knip's `Symbol.toStringTag` string marker is metadata and cannot make an otherwise empty `knip` object valid.

:::

Every default governance task appears in the current plan. Failed required preparation marks dependent tasks as `blocked`; a planned framework check without targets remains `disabled`. Named pipelines record only their declared tasks and required preparation. `check --issues` reads the saved invocation without rerunning checks; use terminal output to diagnose configuration-loading errors. Standalone `graph check`, `source check`, and `proof check` also run without their top-level domain.

## `mode`

- **Type:** `string`
- **Precedence:** `--mode` → `NODE_ENV` → `'default'`

`mode` passes an environment name to the config function; the function decides what changes. For example, `limina --mode ci check` passes `mode: 'ci'` without automatically enabling a set of CI rules.

Suppose your CI machine has limited memory. You want to run one top-level task at a time there and keep the defaults locally. Use `mode` to adjust [concurrency](./execution.md).

```js
import { defineConfig } from 'limina';

export default defineConfig(({ mode }) => (mode === 'ci' ? { concurrency: { tasks: 1 } } : {}));
```

Run `pnpm exec limina --mode ci check`. This limits how many top-level tasks run at once. The default check still schedules the same five tasks.

## `command`

- **Type:** `'check' | 'graph' | 'package' | 'proof' | 'release' | 'source' | (string & {})`

`command` identifies the command family loading the config. The open string type also accommodates current values such as `build` and `migration`; it does not mean every value names a top-level command.

| Invocation                                                 | `command` received by the config function         |
| ---------------------------------------------------------- | ------------------------------------------------- |
| `check`, `check <name>`                                    | `'check'`                                         |
| `graph ...`, `source check`, `proof check`                 | `'graph'`, `'source'`, or `'proof'`, respectively |
| `package check`, `release check`                           | `'package'` or `'release'`, respectively          |
| `checker build`, `checker typecheck` without a config path | `'check'`                                         |
| `checker build <config>`, `build [target]`                 | `'build'`                                         |
| `limina-migrate`                                           | `'migration'`                                     |

Package output entries serve package and release checks, but `outDir` also participates in workspace output discovery and source filtering. Keep an entry during daily checks if its directory must be recognized as output then.

If the project does not need these outputs declared during daily checks, entries can instead be supplied by command family:

```ts
import { defineConfig } from 'limina';

export default defineConfig(({ command }) => ({
  ...(command === 'package' || command === 'release'
    ? {
        package: {
          entries: [{ name: '@acme/core', outDir: 'packages/core/dist' }],
        },
      }
    : {}),
}));
```

With this config, daily `check` runs do not receive these entries, while standalone `package check` and `release check` require the corresponding outputs to have been built.

A named pipeline loads the config once with `command: 'check'`. Its `package:check` and `release:check` steps do not reload the config under their own command families. To use package outputs in a pipeline, return the entries during that config evaluation. For example, supply entries when `mode === 'release'`, then run `limina --mode release check publish`. External commands do not cause config re-evaluation either.

## `cache` {#cache}

- **Type:** `boolean | CacheOptions`
- **Default:** `true`

`cache` controls Limina's persistent analysis cache. Omission and `true` enable it, including automatic module dependency observation. `false` prevents restoring and publishing persistent analysis models, leaves existing snapshots in place, and keeps configuration loading, ordinary input observation and execution-time drift checks active. In-memory caches, checker build caches such as TypeScript/Vue `.tsbuildinfo`, issue records and other independent outputs retain their normal behavior.

Object form enables caching and requires `dependencies: string[]`. An empty array is valid; `{}` is invalid. Unknown fields such as `enabled` and `force` are rejected. `CacheOptions` is exported from `limina`.

`check` and `graph prepare` can read and publish eligible analysis facts. `graph check`, `graph export`, `source check`, and `build` have read-only access. `limina check [pipeline] --force` skips persistent reuse for this invocation and normally publishes the new eligible facts. With `cache: false`, force has no additional effect on persistent analysis caching. Force does not delete snapshots or force checker rebuilds. It remains incompatible with `--issues`.

Usually you can leave caching alone. After switching branches, moving source, or changing a config, run `pnpm exec limina check` as usual. Limina rediscovers projects and checkers and uses the current files, configs, and toolchain to decide what to reuse. Structural changes can require analyzing a whole project again.

If you restored files from an archive with old timestamps or edited installed type files without changing package metadata or paths, run the following once.

```sh
pnpm exec limina check --force
```

This reanalyzes the inputs. If changing an external rules file didn't update a rule, also review `cache.dependencies` below.

::: details Which changes affect reuse?

Persistent analysis works without a lockfile. An independent run rediscovers configs and aggregators. Before reuse, the daemon checks recorded inputs and directory membership alongside delivered changes. Manifest identity, modification and change times, and package boundaries can invalidate the associated projects. Limina also tracks local type directories and the manifests and links of installed type packages. Where the impact can be determined, ordinary TypeScript projects can reanalyze just the affected entries. A checker can still load the unchanged files they use.

For previously observed source whose path still refers to the same file, Limina can reuse the content identity when the modification time is no later than the last saved analysis. Edits that preserve or roll back timestamps may escape that content check. That's when `--force` is useful.

:::

### `cache.dependencies` {#cache-dependencies}

- **Type:** `string[]` (required in object form)
- **Default:** no additional files with omitted `cache` or `cache: true`

With caching enabled, a warm run can reuse a validated analysis model; a cold run analyzes the current inputs again. Both evaluate the configuration in a fresh CLI process. Declare local files that affect configuration or checking but are read outside Node's module system.

`cache.dependencies` applies to the entire configuration. For per-package Knip caching (disabling Knip cache or declaring extra files that affect only specific packages' Knip results), use [per-package Knip cache settings](./source-checks.md#knip-cache). Those dependency paths are relative to each package's directory.

For example, create a `rules.json` file beside the Limina config:

```json
[
  {
    "from": "apps/web/tsconfig.json",
    "deny": [{ "dep": "node:*", "reason": "Browser code cannot depend on Node built-ins" }]
  }
]
```

This `limina.config.mjs` reads the file with `fs.readFileSync()` and declares it as a cache dependency:

```js
import { defineConfig } from 'limina';
import { readFileSync } from 'node:fs';

const rules = JSON.parse(readFileSync(new URL('./rules.json', import.meta.url), 'utf8'));

export default defineConfig({
  cache: { dependencies: ['./rules.json'] },
  source: { rules },
});
```

Merge these fields into any existing config. Each rule applies to activated source configs matching `from`; see [Source Checks](./source-checks.md#rules) for details.

Once you use this config, a few details matter for the next check.

- `./rules.json` is relative to the **directory containing the Limina config**, even if it differs from the workspace root. Absolute paths and `../` are valid. Directories, globs, URLs, empty strings, and non-string values are rejected. Duplicate paths are combined.
- You can declare a missing file. Creating it, deleting it, or changing a symlink target affects reuse. The example's `readFileSync` still requires the file to exist. You can also declare a file the config never reads to signal when to reanalyze. `dependencies: []` declares no extra files.
- When the modification time changes, Limina recomputes the content hash. Touching a file without changing its contents can still allow reuse. Changed contents invalidate the analysis even if the returned config is unchanged. If an edit restored the original timestamp, run `pnpm exec limina check --force` to avoid reusing an old hash.

If a script generates `rules.json`, let it finish before starting Limina. After evaluating the config, Limina records file contents and checks again before using the analysis and saving the cache. A change in contents or file bindings during those checks stops the command. Completed checker runs and writes are not replayed. This mechanism cannot catch every change between the config's own read and registration of the dependency.

### When should I list a lockfile?

List a lockfile when an installation change should invalidate analysis. Limina applies the workspace package manager’s selection rules and checks for added and removed members on the next check. A package matching an existing glob needs no lockfile edit or `--force`. A change outside watched directories may trigger no idle preparation. Limina does not subscribe to `node_modules` or use a parent workspace’s lockfile as an automatic invalidation signal.

If the Limina config sits beside the pnpm workspace files, you can opt in to both signals with `cache: { dependencies: ['./pnpm-lock.yaml', './pnpm-workspace.yaml'] }`. A change to either file's effective version makes the next invocation rebind the configuration and discover members again. Use the actual relative paths for a nested config. After an installation change without a declared signal, use `pnpm exec limina check --force` to refresh Limina’s analysis. Each Checker manages its own incremental cache.

### Which external files should I list myself?

Each independent CLI process evaluates the current configuration. Synchronous Node runtime hooks observe actual ESM imports, executed `import(variable)`, CJS requests and `createRequire()` requests during that loading phase, including their original specifiers, resolved targets, conditions, attributes, file bindings and observable loader output. Changing the actual loaded modules or resolution relations invalidates prior analysis. An unexecuted dynamic import does not add a dependency or by itself prevent a warm run.

This mechanism covers reliably observable module-loading facts; it does not discover every JavaScript side effect. Declare JSON, YAML, text and other local files read outside the module system. Ordinary configurations can still use caching without an exhaustive JavaScript I/O audit. Unobserved source, opaque module schemes or otherwise incomplete loader evidence keep analysis cold. Native and tsx execution remain supported; tsx CommonJS paths whose extension hooks bypass source observation remain cold. An active Yarn PnP runtime identifies its loader through the PnP API. Its entry and optional loader and data files qualify reuse. Unrecognized custom Node startup `--require`, `--import`, `--loader` and corresponding `NODE_OPTIONS` overrides are rejected before evaluation because they can leave stale module-resolution state. Start without those overrides; for supported transformation use `pnpm exec limina --config-loader tsx check`.

A configuration factory may execute imports before returning data. Executable callbacks retained in the returned configuration and opaque values cannot obtain a stable effective configuration version, so they do not restore or publish a persistent analysis model. Loading after observation ends has no automatic dependency guarantee. The supported model is a fresh CLI process per command, not configuration hot updates in an embedding process.

`cache.dependencies` only describes files. Environment variables, network requests, clocks, random values and external services are outside its scope. The effective configuration version protects the values it actually represents, not hidden behavior. Keep such inputs explicit in the evaluated data when possible; use the existing cold/unknown behavior or `--force` when their validity cannot be established. Issue-only `check --issues` continues to query records without evaluating configuration.

## Public API

The `limina` root entry exports `defineConfig` at runtime. Use `import type` to import configuration and governance issue types such as `LiminaConfig` and `GovernanceIssue`.

## Configuration structure {#configuration-structure}

The two optional `regions` fields apply across the active packages.

| Field                               | What it controls                                                                   |
| ----------------------------------- | ---------------------------------------------------------------------------------- |
| [`regions.scope`](./regions.md)     | Which packages participate and where discovery stops at nested package boundaries. |
| [`regions.checkers`](./checkers.md) | Which project entries to use and which checkers own them.                          |

For example, suppose `scripts/tsconfig.json` covers tools in `scripts/.tools/`. This config lets discovery continue through eligible nested package scopes, adds the hidden tools to the default coverage requirements and assigns the scripts project to `tsc`.

```js
import { defineConfig } from 'limina';

export default defineConfig({
  regions: {
    scope: { extendNestedPackageScopes: true },
    checkers: { tsc: { include: ['scripts/tsconfig.json'] } },
  },
  source: { forbidCrossPackageRelativeImports: true },
});
```

The top-level [`source`](./source-checks.md) sets import policy. The example prohibits cross-package relative imports. See [required coverage](./source-boundary.md) for the files Proof inventories across active regions.

The other top-level fields are `graph`, `proof`, `package`, `release`, `pipelines`, `concurrency` and `cache`. Omitted fields use their defaults.

Paths do not all share the same base. Source and region selectors are relative to the governance root, `config.rootDir`, while `cache.dependencies` is relative to the config file. `package.entries[].outDir` participates in output discovery and source filtering even when package checks are not running. See the [configuration overview](./index.md) for what each field does.
