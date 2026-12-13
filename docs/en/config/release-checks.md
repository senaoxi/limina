# Check files and dependencies before release

Suppose you're about to publish `@acme/core`. Your tests use a recent change in the local `@acme/utils` package, but users may still get the older published version. `limina release check` can expose that gap. It also checks the packed files for a missing license, local dependency paths, and source maps.

Register the publish directory in [`package.entries`](./package-checks.md#entries), make pnpm available, and build both the package and the workspace dependencies you want to compare. This example assumes `pnpm build` at the workspace root builds them. The check packs and inspects files without building them, running `package check`, or publishing a version.

```sh
pnpm build
pnpm exec limina release check --package @acme/core
```

Limina first reads `package.json` in the output directory. An invalid manifest or `private: true` can stop this entry before packing. Packing uses `pnpm pack --ignore-scripts`, so generate files and copy licenses ahead of time. Built-in checks run by default. You can also enable `npmPackageJsonLint` below.

::: tip Selecting entries
Without `--package`, `limina release check` resolves cwd through the validated activated-package index and requires its owner's name to match configured entries. Nearby unactivated manifests cannot select entries. Pass one or more `--package <name>` values to skip cwd matching and select all entries with each name.
:::

## Check the archive first

::: warning Release file requirements
Release checks reject private outputs (`private: true`), missing `README.md` or `LICENSE.md`, source map files (`.map`), `JavaScript sourceMappingURL` directives, and publish dependency ranges that do not cover local workspace versions.
:::

Dependency ranges use ordinary semver prerelease rules: `^1.0.0` does not accept `1.1.0-beta.1`, while `^1.1.0-beta.0` explicitly accepts that prerelease series. This applies to `dependencies`, `optionalDependencies` and `peerDependencies`; local workspace membership does not widen the packed consumer range.

The source map directive check uses JavaScript parser context to inspect actual line and block comments, including comments around template interpolation and regular expressions. Directive-like text inside a string, template literal or regular expression does not count. JavaScript that cannot be parsed reliably fails the release check with the affected file and parser diagnostic.

::: warning Local dependency leaks
Release checks reject `workspace:`, `link:`, `file:`, and `catalog:` leaks from all dependency sections in both output and packed manifests.
:::

## Which dependencies are compared with published versions?

Follow the example of `core` using `utils` through three steps.

1. **Find the source package.** The output manifest's `name` must match an active source package, here `@acme/core`. Without a match, file and manifest checks still run, but workspace dependency comparisons are skipped.
2. **Read the source dependencies.** Suppose the source manifest of `core` lists `"@acme/utils": "workspace:*"` under `dependencies`. This tells Limina to follow `utils`. The same applies to `optionalDependencies` and `peerDependencies`. An ordinary version range alone does not trigger traversal when a local package happens to share the name. A `link:` entry fails. Keep the two manifests distinct. The publishable output must already use ranges that consumers can install.
3. **Compare the dependency's packed files.** Limina takes the first output entry named `@acme/utils`, falling back to `dist` under that dependency's package. It compares this with `utils` at the `latest` registry tag. Change the tag with `release.contentHash.baselineTag`. This step needs registry access. Selecting `core` alone does not trigger a comparison with the published contents of `core` itself.

In the report, `changed` means the same file has different contents. `local-only` and `remote-only` identify files found on just one side. Unignored differences fail the check. Look for a dependency change waiting to be released or a file left out during packing.

Before unpacking or comparing a registry baseline tarball, Limina verifies it against `dist.integrity`. If that field is absent, Limina verifies the SHA-1 `dist.shasum` fallback. Missing, malformed, or mismatched integrity metadata fails `release check`; this verification cannot be skipped.

## contentHash.baselineTag

- **Type:** `string | ((args: { importerName: string; dependencyName: string }) => string)`
- **Default:** `'latest'`

`contentHash.baselineTag` is the `npm dist-tag` used as the online baseline when comparing dependency package output. Pass a function to choose a different baseline per importer/dependency pair.

If `core` and `preview` both depend on `utils`, you may want `latest` for `core` and `next` for `preview`. Limina calls the function for each pair and evaluates ignore rules separately, even after visiting `utils`. The function must return a non-empty string synchronously.

## contentHash.builtinIgnore

- **Type:** `boolean`
- **Default:** `false`

By default `contentHash.builtinIgnore` is `false`, so no built-in files are ignored. When enabled, the built-in set contains exact root names `README`, `README.md`, `CHANGELOG.md`, `HISTORY.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, and `SECURITY.md`, plus paths below `docs/` and `examples/`. Other spellings or locations are not added automatically.

Set `builtinIgnore: true` to use that built-in ignore set only as a fallback when `release.contentHash.ignore` is omitted or an ignore function returns `undefined`.

## contentHash.ignore

- **Type:** `string[] | ((args: { importerName: string; dependencyName: string }) => string[] | undefined)`

`contentHash.ignore` can be a package-relative `glob` array such as `client/**` or `dist/*.wasm`, or a function that receives the importer and dependency package names and returns a `glob` array.

Ignored reports are grouped by the matching rule and show counts for `changed`, `local-only`, and `remote-only`.

::: info `[]` vs `undefined`
For the function form, returning `[]` ignores nothing for that dependency, while returning `undefined` falls back to the built-in ignore set when `builtinIgnore: true`.
:::

## npmPackageJsonLint

- **Type:** `boolean | { rules?: Record<string, RuleConfig> }`
- **Default:** `false`

`npmPackageJsonLint: true` enables `npm-package-json-lint` for the packed publish manifest with Limina's default release rules. The object form also enables the integration and merges `rules` over those defaults. Set an individual rule to `off` to disable it, or use `warning` when the finding should be shown without failing the release check.

`RuleConfig` is `off`, `warning`, `error`, or a `[severity, options]` tuple accepted by the selected rule. For example, to report property-order findings without failing the release check:

```ts
import { defineConfig } from 'limina';

export default defineConfig({
  release: {
    npmPackageJsonLint: {
      rules: {
        'prefer-property-order': ['warning', []],
      },
    },
  },
});
```

Merge the `release` field into an existing Limina config containing `package.entries`. `prefer-property-order` requires an array option; the empty array uses the tool's default property order. Add property names to customize it. A bare `'warning'` is invalid for this rule.

`npm-package-json-lint` is an optional peer dependency of Limina. Install it in the project that runs the integration. This example uses a pnpm workspace root; omit `-w` for a single-package project:

```sh
pnpm add -D -w npm-package-json-lint@^9.1.0
```

If the integration is enabled but the package is not installed, `release check` fails with an installation hint. Omit the field or set it to `false` when the workspace does not want this integration. Limina reads rule overrides directly from this field and does not search for a separate `npm-package-json-lint` config file.

## Registry authority and response limits

Release registry requests must belong to the current effective registry authority; the default authority is the official npm registry (`https://registry.npmjs.org/`). Enterprise and mirror registries are supported when their metadata and tarballs use the same HTTPS origin.

Limina snapshots registry configuration once per release invocation, using the command's effective working directory to locate the npm project or workspace `.npmrc`. It does not read configuration from the output directory being compared. For each key, environment variables take precedence over project, user, then global npmrc files. Both uppercase and lowercase npm configuration environment variables are recognized; lowercase wins when both spellings exist. `NPM_CONFIG_USERCONFIG` and `NPM_CONFIG_GLOBALCONFIG` select the corresponding files. npm's `ini` parser handles npmrc quoting and comments, and registry settings support `${ENV_VAR}` substitution. Missing substitution variables, unreadable configuration, missing explicitly selected config files, and invalid selected registry URLs fail the check.

After merging keys, a dependency's `@scope:registry` takes precedence over the general `registry` key. A general `NPM_CONFIG_REGISTRY` therefore does not replace a distinct scoped registry setting. If neither key exists, Limina uses the official npm default. Registry path prefixes are preserved, for example `https://packages.example.com/npm/team/`.

```ini
registry=https://packages.example.com/npm/default/
@team:registry=https://packages.example.com/npm/team/
```

Registry and tarball URLs must be absolute HTTPS URLs without credentials, query strings, or fragments. Tarballs must have the same origin (scheme, host, and effective port) as the selected registry. Explicitly configured internal HTTPS registries are trusted authorities. Both metadata and tarball requests reject every redirect, including same-origin redirects. Cross-origin CDN tarballs, signed query URLs, and HTTP registries are outside the supported boundary. This registry selection support does not add npmrc authentication, custom CA, or proxy configuration support.

Metadata responses are limited to **16 MiB** and tarball responses to **128 MiB**. Limina checks `Content-Length` when valid, counts the actual response stream bytes after HTTP content decoding, and cancels oversized responses before parsing or integrity checking. Limits also apply to chunked and HTTP-compressed responses; responses exactly at the limit remain accepted. Timeouts and tarball integrity verification remain in effect. `LIMINA_RELEASE_REGISTRY` reports invalid authority, disallowed tarball URL, and oversized metadata/tarball reasons, with the byte limit and observed byte count when available.

These caps bound downloaded response bodies, not the expanded contents of a tar archive or total process memory. A tarball inside the download limit can still have a large decompressed archive.
