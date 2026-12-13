# Check package entries and types

Your tests may import `src/index.ts` directly. Someone who installs the package gets only the files you ship. If `exports` points to `./index.d.ts` and the build leaves it out, every test can pass while the user's editor cannot find the types. Before publishing, use `limina package check` to inspect entries and types as a consumer would, and to catch Node imports left in browser output.

## Choose the directory and tools

If you don't have a directory ready to pack, [build the example package](../build-and-package.md) first. The following example uses a project with an existing build script.

Locate the directory you intend to pack. Suppose your own build command produces this layout.

```text
packages/core/
  package.json
  src/index.ts
  dist/
    package.json
    index.js
    index.d.ts
```

There are two `package.json` files here. Open the one in `dist` and follow its entry paths from that directory. If `dist` contains only compiled JavaScript, have your packaging step assemble the complete package first.

Merge the following `package` field into `limina.config.mjs` at the workspace root to give the directory a name you can select.

```js
import { defineConfig } from 'limina';

export default defineConfig({
  package: {
    entries: [{ name: '@acme/core', outDir: 'packages/core/dist' }],
  },
});
```

Run the project's production build at the workspace root, then check the output by entry name:

```sh
pnpm build
pnpm exec limina package check --package @acme/core
```

Read the status of each of the three default checks. Packing requires pnpm and skips package scripts, so build the files first.

| Check      | Files inspected                                                                | Where to look first                                                          |
| ---------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| `publint`  | Packed manifest and entries                                                    | Did the files named in `exports` make it into the package?                   |
| `attw`     | Packed runtime entries and types                                               | Can a consumer's resolution mode find the corresponding declarations?        |
| `boundary` | JavaScript throughout the output directory, even files left out of the tarball | Does browser code import Node modules? Do relative paths escape the package? |

The first two checks need separate tools. A `skipped` result means the analysis did not run even if the command exited successfully. Install the tools and inspect the report if CI depends on their results.

For example, install the two analyzers supported by this source version in a single-package project:

```sh
pnpm add -D 'publint@^0.3.0' '@arethetypeswrong/core@^0.18.3'
```

At a pnpm workspace root, add `-w`. Run the package check again and confirm both analyzers executed.

Append `--tool boundary` to focus on browser imports. For the README, license, and published contents of workspace dependencies, continue to [Release Checks](./release-checks.md).

## How do I fix an entry or type error?

Suppose the build leaves an incorrect type entry and a Node import in browser output:

```jsonc
// packages/core/dist/package.json
{
  "name": "@acme/core",
  "version": "1.0.0",
  "type": "module",
  "exports": {
    ".": {
      "types": "./missing.d.ts",
      "import": "./index.js",
    },
  },
  "types": "./missing.d.ts",
}
```

```js
// packages/core/dist/index.js
import { readFileSync } from 'node:fs';

export const ok = true;
```

After running `limina package check --package @acme/core` on this output, enabled publint / ATTW analyzers that actually run can report type-entry problems; exact diagnostics depend on the tool versions and checked entries. The root `index.js` is treated as browser output by default, so the boundary check also reports its `node:fs` import. You can explicitly set `boundary.environment: 'browser'` when appropriate for the whole entry.

If publint is disabled or skipped because it is missing, export-target existence remains unchecked. Passing the boundary scan cannot replace type-resolution checks; inspect the execution status of every tool.

## entries

- **Type:** `PackageEntry[]`

`entries` lists the built package outputs to check. Each entry is an independent output artifact: several entries may share a name, one source package may produce several entries, and an entry name does not have to equal a source package name. Limina does not infer or validate a source-to-output binding from this configuration.

`--package <name>` selects every configured entry with that name. Without it, the validated activated-package index resolves cwd, including lexical paths outside `config.rootDir`. A named activated cwd owner selects all entries of that name when a match exists; otherwise `package check` falls back to all configured entries. An unnamed owner or a cwd outside an activated package also selects all entries. A nearby unactivated `package.json` is not a selector. `release check` requires a matching named cwd owner instead of falling back.

## name

- **Type:** `string`

`name` is the selector name for this output artifact. The `CLI` uses it for `--package <name>`; duplicate names select multiple artifacts.

## outDir

- **Type:** `string`

`outDir` is relative to `config.rootDir` and points at the built package directory consumers actually install, usually `packages/*/dist`. It may contain `../` and target the output of an external activated package. That directory should contain the publish-ready `package.json`, `JavaScript`, and declarations. `limina release check` inspects `README.md`, `LICENSE.md`, and the tarball's release content.

The output is unconditional during workspace discovery. It must be a dedicated output directory: it cannot equal or contain `config.rootDir` or an activated package root, and it cannot overlap Limina's `.limina` namespace in either direction. Invalid output ownership fails `workspace:validate` before package selection or artifact work begins.

::: info
Each `outDir/package.json` must exist and parse as an object with a non-empty name. Built-in manifest checks reject local `workspace:`, `link:`, `file:`, and `catalog:` specifiers in `dependencies`, `devDependencies`, `peerDependencies`, and `optionalDependencies`. Optional analyzers perform additional metadata and resolution checks; the built-in checks alone do not validate a complete npm manifest.
:::

Limina also rejects an `exports` root that mixes subpath keys (such as `"."` or `"./foo"`) with condition keys (such as `"import"`). These declaration checks run independently of the selected optional tools. They do not resolve or enumerate all export targets.

Missing export targets in the packed artifact are delegated to publint. If publint is disabled or skipped, target existence has not been checked; passing the remaining checks does not establish a complete publish contract. ATTW checks runtime/type compatibility, without deciding which entries should be public or changing consumer graph results. Package checks do not automatically select every workspace package or expand ATTW entrypoints.

## checks

- **Type:** `Array<'publint' | 'attw' | 'boundary'>`
- **Default:** `['publint', 'attw', 'boundary']`

`checks` selects the tools to run:

- `publint`: consumer-facing package metadata and export issues;
- `attw`: type resolution through Are The Types Wrong;
- `boundary`: emitted `JavaScript` imports, runtime boundaries, and dependency boundaries.

`checks` sets the base tool set. Omitting `publint` or `attw` preserves that set; explicit `false` removes the tool, while explicit `true` or an object adds it. CLI `--tool` filters the resulting enabled set and cannot re-enable a disabled tool. Entries with no enabled checks after filtering are not run; if none remain, `package check` fails.

::: warning
`publint` and `@arethetypeswrong/core` are optional `peer dependency` packages of Limina. If an enabled analyzer is not installed, Limina marks that analyzer as `skipped` and continues the other package checks. A skipped optional analyzer alone does not make `package check` exit non-zero, including when it was selected with `--tool`. Install and verify both packages explicitly in CI when their coverage is required.
:::

Only an absent analyzer package is skipped. If the package is installed but its entry, initialization, syntax or transitive dependencies fail to load, package checking fails and preserves the loading error. Limina determines package presence using the same ESM origin and conditions as the analyzer import.

## publint

- **Type:** `boolean | { strict?: boolean; level?: 'suggestion' | 'warning' | 'error' }`
- **When omitted:** enabled according to `checks`

`publint: true` enables publint with Limina's defaults. `publint: false` disables it for this package entry. The object form enables publint and customizes the options passed to publint.

For example, `checks: ['boundary']` with `publint` omitted runs only the boundary check; adding `publint: true` enables publint as well. `attw` follows the same rule.

### publint.strict

- **Type:** `boolean`
- **Default:** `true`

`publint.strict` controls publint's `strict` option. It is enabled by default.

### publint.level

- **Type:** `'suggestion' | 'warning' | 'error'`

`publint.level` controls the minimum message level requested from publint. Any returned messages at that level make this check fail, including warnings or suggestions; this is a reporting threshold, not a warning-only exit policy.

## attw

- **Type:** `boolean | { profile?: 'esm-only' | 'node16' | 'strict'; level?: 'warn' | 'error'; ignoreRules?: string[]; entrypoints?: string[]; includeEntrypoints?: string[]; excludeEntrypoints?: (string | RegExp)[]; entrypointsLegacy?: boolean }`
- **When omitted:** enabled according to `checks`

`attw: true` enables Are The Types Wrong with Limina's defaults. `attw: false` disables it for this package entry. The object form enables ATTW and customizes Limina filtering plus `checkPackage` entrypoint options.

### attw.profile

- **Type:** `'esm-only' | 'node16' | 'strict'`
- **Default:** `'esm-only'`

`attw.profile` controls the `Are The Types Wrong` profile. Common values are `esm-only`, `node16`, and `strict`.

### attw.level

- **Type:** `'warn' | 'error'`
- **Default:** `'error'`

`attw.level: 'warn'` reports remaining filtered ATTW problems as warnings without failing the check. The default `'error'` fails on those problems. This setting does not suppress the hard failure when ATTW finds no package types, or failures to load or execute the analyzer.

### attw.ignoreRules

- **Type:** `string[]`

`attw.ignoreRules` suppresses problem kinds by rule name, such as `false-cjs`, `cjs-resolves-to-esm`, `no-resolution`, or `named-exports`.

### attw Entrypoint Options

These fields are passed directly to ATTW's `checkPackage`. Use `'.'` for the root entry and, for example, `'./client'` for a subpath:

| Field                | Type                   | Effect                                                                                                                       |
| -------------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `entrypoints`        | `string[]`             | Specifies the complete entrypoint set, disables automatic discovery, and overrides the inclusion and exclusion options below |
| `includeEntrypoints` | `string[]`             | Adds entries to those discovered automatically                                                                               |
| `excludeEntrypoints` | `(string \| RegExp)[]` | Excludes matching entries from checking                                                                                      |
| `entrypointsLegacy`  | `boolean`              | Passes the option to ATTW to configure its entrypoint discovery                                                              |

The exact discovery and filtering behavior depends on the installed supported ATTW version. Set `entrypoints` directly when you need explicit coverage. Limina does not expand it to all workspace packages or all exported files.

## boundary.environment

- **Type:** `'browser' | 'node' | (string & {}) | ((relativeFilePath: string) => 'browser' | 'node' | (string & {}))`

`boundary.environment` may be a string or a function of the output-relative file path. Without it, files below `node/` or `plugin/` use `'node'`; all others use `'browser'`. Only the exact `'node'` result permits Node built-ins; a custom environment string does not.

The boundary scan reads `.js`, `.mjs`, and `.cjs` throughout `outDir`, including files outside the packed file list. It checks literal ESM imports, re-exports and dynamic imports. For an unshadowed CommonJS `require` with a literal relative path, it also checks the resolved destination, including directory entries. A relative request must stay inside the published root through both its written path and any symlinks. Computed targets and the existence of every in-package relative target are outside this check.

## boundary.ignoredExternalPackages

- **Type:** `string[]`

`boundary.ignoredExternalPackages` allows listed external package imports without a declaration in the built package manifest.
