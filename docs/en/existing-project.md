# Add Limina to an existing project

Start with a project that already runs TypeScript checks. Use your existing configs to find gaps in file coverage and problems with imports. Keep your build and test scripts so you can compare results.

## Choose the directory to check

For a single package, put the config next to the `package.json` where you install dependencies. To check how `packages/app` imports from `packages/ui`, install and configure Limina at the root that declares both workspace packages.

Limina finds the nearest `package.json` above or beside the selected config and reads that package's own workspace declaration. A config in a child package does not include the parent workspace automatically. If you have a config, check [discovery order](./config/config-file.md#governance-root). In the same directory, `limina.config.mts` takes precedence over `limina.config.mjs`.

## Install Limina in your project {#install-package}

Check your Node.js and TypeScript versions against the [requirements](./getting-started.md#requirements). If you already have a compatible TypeScript version, you only need to add Limina. Run the command for your project layout in the directory you chose above.

::: code-group

```bash [pnpm single package]
pnpm add -D limina@latest
```

```bash [pnpm workspace root]
pnpm add -D -w limina@latest
```

:::

The `-D` flag adds Limina as a development dependency. In a workspace, `-w` tells pnpm to add it to the root `package.json` so the packages can share one installation.

## Start with the defaults {#minimal-manual-config}

Use your existing Limina config if you have one. Otherwise, create `limina.config.mjs` in the directory you chose. The `.mjs` extension keeps this file outside the default TypeScript patterns.

```js
import { defineConfig } from 'limina';

export default defineConfig({});
```

Add `.limina/` to `.gitignore`. It stores generated configs, internal declarations, caches and check records. If you prefer automatic setup, first [review what initialization changes](#initializer). Choose either manual setup or initialization.

Look at your `tsconfig.json` to choose the next step.

- **One config includes the source and declares no `references`**. [Run the check](#run).
- **Several configs**. Make sure the entry can reach [each config that selects source files](./concepts.md). If you see `references`, use the table below.
- **Vue, Astro or Svelte components**. Also [prepare the framework checker and file patterns](./config/checkers.md#components) before checking.

## Which project references can you keep? {#migrate-existing-project-references-first}

Find the configs that declare `references`. From the directory where TypeScript is installed, run this read-only command. Replace the final `tsconfig.json` with the path to each config.

```sh
node --input-type=commonjs -e "
const ts = require('typescript')
const path = require('node:path').resolve(process.argv[1])
const config = ts.getParsedCommandLineOfConfigFile(path, {}, {
  ...ts.sys,
  onUnRecoverableConfigFileDiagnostic(d) { throw Error(ts.flattenDiagnosticMessageText(d.messageText, ' ')) }
})
for (const d of config.errors) console.error(ts.flattenDiagnosticMessageText(d.messageText, ' '))
console.log(JSON.stringify({ options: config.options, files: config.fileNames }, null, 2))
" tsconfig.json
```

Resolve any config errors first. The TypeScript API prints the parsed options, including inherited settings, and the root files in `files`. Even with `files: []` in the original config, a local or inherited `include` can select source. For components, check the framework tool's inputs too.

| Config you find                                                                             | What to do                                                                               |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Named `tsconfig.json`, selects no root files, directly lists child projects in `references` | Keep this [aggregator](./concepts.md#aggregator-config) and inspect its children in turn |
| Named `tsconfig.solution.json` or similar, only groups projects                             | Preview migration. A named wrapper cannot stay as an intermediate aggregator             |
| Directly includes source and declares `references`, even an empty array                     | Preview migration and review which relationships to preserve before removing references  |

For example, `tsconfig.lib.json` can still hold source if a selected `tsconfig.json` reaches it. The second row applies to a config whose sole job is grouping other projects.

The migration tool leaves project files untouched during a preview. The configuration module still executes, so review the config and only proceed in a trusted project.

If you need to migrate, install the separate `limina-migrate` package and preview the changes. Run both commands at the pnpm workspace root. For a single package, omit `-w` from the installation command.

```sh
pnpm add -D -w limina-migrate@latest
pnpm exec limina-migrate --dry-run --yes
```

Review the scope and write plan. If they include unexpected packages, blocking issues or an incomplete dependency comparison, pause to check the configs, generated files and the purpose of existing references. A missing observation alone does not justify deleting a reference.

Writes require a Git worktree. Save your current changes and review the preview before running `pnpm exec limina-migrate`. Compare `git diff` with `.limina/migration/latest.json` before running the check below. Migration does not replace a full check or guarantee equivalence to native `tsc -b`. See [Migration](./cli.md#limina-migration) for eligibility, writes, and recovery.

## Run the check and compare results {#run}

Run this in the directory with your Limina config.

```sh
pnpm exec limina check
```

If you see `limina check passed`, [check which tasks ran](./built-in-tasks.md), especially the framework checker you expected. Then [add the command to your project scripts](./workflows.md).

A first run may uncover a gap. If `proof:check` flags `scripts/build.ts`, look for an `include` restricted to `src`. [Find the fix for the reported issue](./troubleshooting.md), then rerun the same command. Package and release checks [require a separate build](./build-and-package.md).

## Optional setup with init {#initializer}

If you haven't created a config and want scripts and ignore rules too, you can use the initializer.

::: warning Initialization changes project files
`limina init` may create or modify `limina.config.mts`, `.gitignore`, `package.json`, and dependencies. It also deletes the root `.limina/`, including saved check and migration records. A new `.mts` config takes precedence over an existing `.mjs` config in the same directory. Review and save anything you need first. `--yes` accepts core initialization confirmations, including overwriting an existing config or conflicting script.
:::

In the selected project directory, run:

```sh
pnpm exec limina init
```

Initialization searches upward for the nearest `package.json` and creates a config beside it. It does not add workspace declarations or rewrite source tsconfigs. If it changes dependencies or creates a manifest, reinstall dependencies as prompted. The generated `limina:build` script runs Limina's internal declaration build, not a production bundle. See [CLI Reference](./cli.md#limina-init) for other initialization behavior.

## If your config file itself is uncovered {#config-coverage}

If you already have `limina.config.mts`, review its coverage directly. You can skip initialization.

A `limina.config.mts` file in an active region [requires coverage](./config/source-boundary.md). Include it in a suitable `tsconfig` and rerun the check. A `.mjs` file falls outside the required TypeScript suffixes.

If the config is intentionally checked elsewhere, document that exception in `limina.config.mts`.

```ts
import { defineConfig } from 'limina';

export default defineConfig({
  proof: {
    allowlist: [{ file: 'limina.config.mts', reason: 'Checked by the tooling pipeline' }],
  },
});
```

Run `pnpm exec limina proof check` to see how many gaps are covered by [exceptions](./config/proof-allowlist.md).
