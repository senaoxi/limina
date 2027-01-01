# Which files require checker coverage?

Run `pnpm exec limina proof check` after adding a file. Limina inventories files in [active regions](./regions.md) independently of each TypeScript project's `files` and `include`. It can therefore find a new `scripts/tool.ts` even if every project omits it.

## Required files

| When                       | File suffixes                                              |
| -------------------------- | ---------------------------------------------------------- |
| Always                     | `.ts`, `.tsx`, `.d.ts`, `.mts`, `.d.mts`, `.cts`, `.d.cts` |
| `vue-tsc` is selected      | `.vue`                                                     |
| `astro` is selected        | `.astro`                                                   |
| `svelte-check` is selected | `.svelte`                                                  |

A named [checker](./checkers.md) or [framework inference](./checkers.md#framework-inference) on an active source config adds its main extension across active regions. Installing a framework or sharing a declaration build with a framework checker alone does not activate that extension. A file such as `types.d.mts` counts once.

Coverage requires a checker entry that reaches a source config with the file as a direct input. An import that pulls a file into a TypeScript program is insufficient. If `LIMINA_PROOF_UNCOVERED_SOURCE_FILE` names a file that belongs in the project, check the entry's `references` and the source config's `files`, `include` and `exclude`. Rerun Proof, then run `pnpm exec limina check` for the actual checker diagnostics.

Proof and Graph reject a direct input if it is missing or the project's checker cannot process it with the effective settings. For example, listing `Other.vue` in a Svelte project's `files` fails even if another project uses `vue-tsc`. Move the file's entry to the Vue project. A Proof exception cannot make an invalid input valid.

## Hidden directories and outputs {#dot-segments}

A hidden directory participates when the governance tree admits a config through it. For example, a selected solution may reference `docs/.vitepress/tsconfig.json`. Proof can then find a missed `docs/.vitepress/theme/panel.ts`. Selecting that config does not open every nested hidden directory. Proof skips dependency trees, managed outputs and VitePress cache and distribution directories.

Proof skips files under [active output directories](./regions.md#output-directories), including handwritten files placed there. If a project directly selects one of those files, Limina reports a [source boundary violation](../troubleshooting.md#output-directory). A Proof exception cannot fix that conflict.

## Additional compiler inputs

A source config with `allowJs: true` can directly include `scripts/tool.js`. Proof does not search for missing JavaScript files. Once a project includes that script, region and package boundaries, [Source rules](./source-checks.md) and the optional [ancestor entry constraint](./proof-allowlist.md#ancestor-entry) apply. The same distinction holds for additional framework extensions. A declaration can be shared under the declaration context rules. Conflicting direct owners of one implementation fail during project preparation.

## What to do with an uncovered file

Check whether the file belongs in an active project. Include it in that project or add a [reasoned exception](./proof-allowlist.md) for an intentional gap. Excluding an automatic checker entry leaves its files in the inventory. Use [scope exclusions](./regions.md) to remove a whole package or package scope from governance.
