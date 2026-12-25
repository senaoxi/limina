# Configuration

Use this reference when editing a Limina config. It is a decision guide, not a
second exhaustive schema. Check the target release's public types and validators
for fields or defaults not covered here; source routes are in
[architecture.md](architecture.md#source-map).

## Module and root

New configs use `limina.config.mts`. Existing `.mjs`, `.ts`, and `.js` config files
are also discovered, in that order after `.mts`, at each directory from cwd
through its ancestors. `--config` selects an explicit file. Config selection
precedes governance-root selection: the nearest `package.json` above the selected
config establishes the root. A child package config therefore need not govern
its parent workspace.

The native loader is the default. `--config-loader tsx` requires a locally
resolvable supported `tsx`. Respect Node's module rules; `.mts`/`.mjs` are ESM,
whereas `.js` can be CommonJS. Do not change module format as an incidental fix.

`defineConfig` accepts an object, a promise, or a function returning either.
Functions receive `{ command, mode }`; mode is the CLI value, then `NODE_ENV`,
then `default`. The helper supplies types; loading and validation enforce the
contract. Config modules execute code, so inspect unfamiliar modules before runs.

## Public domains

Every top-level field is optional:

| Field              | Responsibility                                                             |
| ------------------ | -------------------------------------------------------------------------- |
| `regions.scope`    | Activated governance regions and explicit owner cuts                       |
| `regions.checkers` | Named checker scopes plus automatic discovery policy                       |
| `graph.rules`      | Source-config-scoped deny/allow rules for project references               |
| `source`           | Import authority grants, dependency deny rules, relative imports, and Knip |
| `proof`            | Coverage exceptions and optional ancestor entry placement                  |
| `package.entries`  | Named publishable output roots and per-tool settings                       |
| `release`          | Release content comparison and package-manifest lint policy                |
| `pipelines`        | Named ordered task/command sequences                                       |
| `concurrency`      | Task, checker, package, and release execution budgets                      |
| `cache`            | Persistent analysis cache policy and extra file inputs                     |

Use the installed version’s public fields. Keep Checker selection in
`regions.checkers` and direct-input policies in `source`. Review coverage gaps
before deciding which files need a `proof.allowlist` exception.

Most public selectors are relative to the governance root. `cache.dependencies`
is relative to the config file; `liminaOptions` paths are relative to their
declaring tsconfig. Preserve these different anchors.

## Checker selection

```ts
import { defineConfig } from 'limina';

export default defineConfig({
  regions: {
    checkers: {
      auto: { exclude: ['examples/scratch/tsconfig.json'] },
      'vue-tsc': { include: ['apps/web/tsconfig.json'] },
    },
  },
});
```

The web path must be an active default entry. Named scopes select entries first;
automatic discovery remains enabled for the rest. Omission is valid. The legacy
`mode: 'auto'`, custom checker names, and per-scope `preset` fields are invalid.
`auto` accepts `exclude` and `useTsgo`; named scopes accept a nonempty `include`
and optional `exclude`.

| Key            | Execution                    | Prerequisites to inspect                                                |
| -------------- | ---------------------------- | ----------------------------------------------------------------------- |
| `tsc`          | Internal declaration build   | Required TypeScript peer                                                |
| `tsgo`         | Internal declaration build   | `@typescript/native-preview` and TypeScript                             |
| `vue-tsc`      | Internal declaration build   | Supported Vue checker/parser toolchain and TypeScript                   |
| `astro`        | Framework typecheck per leaf | Leaf-local `astro`, `@astrojs/check`, TypeScript, generated Astro types |
| `svelte-check` | Framework typecheck per leaf | Leaf-local `svelte-check`, `svelte2tsx`, `svelte`, TypeScript           |

Use installed manifests and compatibility checks for exact supported versions.
`vue-tsgo` is not a current checker key. `auto.useTsgo: true` changes the ordinary
TypeScript fallback; it does not replace framework owners. Limina does not run
Astro/SvelteKit sync for the project. Run the project's existing generation step
when its framework inputs require it.

Named selectors may select only default `tsconfig.json` entries. A named leaf
such as `tsconfig.lib.json` must be reachable from one. A nested solution must
also use the default name. `regions.checkers.auto.exclude` skips automatic
discovery only. A named checker or a selected solution can still reach the
project. Proof can still report files that lose coverage.
Do not explicitly assign every shared TypeScript leaf: connected build projects
may need one compatible declaration checker; contradictory fixed owners fail.

## Boundaries and exceptions

- `regions.scope.exclude` entries require `kind`, `include`, and `reason`.
  Use `workspace-package` for a workspace member or `nested-package` for a nested
  package boundary inside an active package. Each `include` entry must match at
  least one candidate of its declared `kind`. A glob cannot activate an otherwise
  foreign region.
- Proof inventories TypeScript implementations and declarations plus the main
  component suffixes of named or inferred framework checkers. It includes
  admitted hidden directories and skips declared output directories. Directly
  selecting output files as source is an error. Extended inputs such as
  `allowJs` members still follow Source policy and region boundaries.
- `graph.rules` is an array of centralized rule objects
  `{ from, allow?, deny? }` governing TypeScript project references. `from`
  accepts a POSIX glob string or string array relative to `config.rootDir`
  matching activated source `tsconfig*.json` files (always write the filename or
  wildcard explicitly—no bare-directory shorthand). When multiple rules match a
  source config, they combine by logical AND. `deny.refs` and `allow.refs` use
  `{ path, reason }`. `allow.refs` acts as a whitelist intersected before
  subtracting `deny.refs` (`deny` wins over `allow`); it does not exempt extra
  references (use `liminaOptions.implicitRefs` for edges static analysis cannot
  see).
- `source.rules` is an array of centralized dependency deny rule objects
  `{ from, deny }` evaluated during `source:check`. `from` uses the same
  explicit activated source-config path/glob semantics as `graph.rules`. `deny`
  entries use `{ dep, reason }` and accept package roots (matching subpaths and
  resolved targets), `#imports` patterns, or Node built-ins (`fs`, `node:fs`,
  `node:*`), not file paths or URLs. Multiple matching rules combine by logical
  AND, and `source.runtimeModules` does not bypass `source.rules`.
- `proof.allowlist` accepts `{ file, reason }` or `{ glob, reason }` for uncovered
  files. Paths are relative to `config.rootDir`. Literal brackets remain literal
  in `file`. An unused exception has no effect.
- `proof.requireAncestorEntry` defaults to false. When enabled, one associated
  `tsconfig.json` must sit in or above the common directory of all directly
  owned files, including JS. An unrelated closer entry has no bearing.
- `source.importAuthority.allow` grants specific owners access to specified
  workspace-root dependencies, with reasons and optional file selectors. It is
  not a blanket permission to consume any root dependency.
- Omit `source.runtimeModules` for defaults (Node.js built-ins and unresolved
  runtime protocol modules). An explicit array replaces defaults; include `'...'`
  to extend them, or use `[]` to disable default exemptions. Entries are
  positive bare or protocol specifier strings/globs and do not bypass workspace
  packages or installed third-party runtime packages.
- `source.forbidCrossPackageRelativeImports: true` restricts ordinary relative imports to the nearest package manifest.
  Enabling Knip implies this setting. Explicit false then fails configuration.
- Cross-workspace package subpaths require a public `exports` match even if
  TypeScript resolves a path alias. A more specific `null` blocks a wider pattern.
- `source.knip` can be `false`, `true`, or a Limina policy object containing
  `root` and `workspaces`. Read the current source validator before adding
  `entry`, `ignoreDependencies`, or `ignoreFiles`; these entries require reasons.
  When enabled, Limina also inherits a static `knip.json` directly under
  `config.rootDir` (never child or ancestor directories) using layered priority:
  explicit fields in `source.knip.root` / `source.knip.workspaces[pkg]` >
  `config.rootDir/knip.json` (including plugins, `project`, and
  `ignoreWorkspaces` overrides) > Limina defaults (governed `project` and
  `regions.scope`-excluded `ignoreWorkspaces`), while keeping activated
  workspace scope and reported files within `regions.scope`. Do not disable
  Knip just to hide missing reachability or dependency evidence.
  Each package runs with root context and no sibling callers. Declare an
  independent tool in its provider workspace's `entry`. A root grant exempts
  only matching root workspace dependencies from the unused check.

## Ordered pipelines

Example for a project whose existing `build` script produces the configured
package outputs:

```ts
import { defineConfig } from 'limina';

export default defineConfig({
  pipelines: {
    artifacts: [
      'graph:check',
      'source:check',
      'proof:check',
      { type: 'command', command: 'pnpm', args: ['run', 'build'] },
      'package:check',
    ],
  },
});
```

Run it with `limina check artifacts`; it does not implicitly add the default
pipeline. Built-in task names are `graph:prepare`, `graph:check`, `source:check`,
`proof:check`, `checker:build`, `checker:typecheck`, `package:check`, and
`release:check`. A task object uses `{ type: 'task', name }`.

External command objects accept `command`, `args`, `cwd`, and `env`. Relative
`cwd` resolves from the governance root and `env` extends the process environment.
String commands split on whitespace; use an argument array for spaces and do not
assume shell quoting or shell operators. Named pipelines reject extra runtime
arguments, including `--` forwarding. Put tool flags in the configured step.

Named steps keep their configured order. The default plan may schedule independent
tasks concurrently. External commands separate analysis generations; they do not
reevaluate the config function. Avoid recursively calling a pipeline from the
build script it invokes.

`concurrency` accepts positive integers or `'auto'` for `tasks`, `checkerBuild`,
`checkerTypecheck`, `packageEntries`, and `releaseEntries`. Tune only after
observing resource pressure; concurrency is not an ordering contract.

## Analysis cache

Omission or `cache: true` enables persistent analysis caching. `cache: false`
prevents analysis restoration/publication and leaves existing snapshots in place.
It does not disable checker `.tsbuildinfo`, in-memory caches, or issue records.
Persistent analysis works without a lockfile. A change to a region’s package manifest or its physical binding expires the source configs bound to it. Adding or removing a boundary also expires configs in the affected containing scope. Other consumers replay the module and type queries whose observed files, manifests or missing candidates changed. Local type roots retain a directory fingerprint. Installed type roots track immediate type packages and their manifests and symlinks. Run `limina check --force` after editing installed files in place while preserving package metadata and bindings.

For files read outside normal module loading, use exact file paths:

```ts
import { defineConfig } from 'limina';

export default defineConfig({
  cache: { dependencies: ['./rules.json'] },
});
```

The object requires `dependencies`; `[]` is valid, `{}` is not. Paths are relative
to the selected config file, may be absolute or use `../`, and may name a missing
file. Directories, globs, URLs, and fields such as `enabled` or `force` are invalid.
This models file inputs, not environment variables, network state, or clocks.

`limina check [pipeline] --force` requests cold analysis, normally refreshing an
eligible snapshot. It neither forces checker rebuilds nor overrides `cache: false`.
It cannot be combined with `--issues`. Do not claim that enabling caching makes
every framework or command eligible for persistent restoration/publication.
