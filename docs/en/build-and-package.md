# Build and check a package

Your library imports fine in the workspace, but an editor can't find the types after installation. Look at what the consumer received. If the manifest names `./Button.d.ts` and the build wrote `./src/Button.d.ts`, a successful source check won't catch that path mismatch.

Take `@acme/ui` from the [workspace exercise](./monorepo-constraints.md) at `packages/ui`. Its entry is `src/Button.ts` and you'll ship the contents of `packages/ui/dist`. Except for the final installation test, run all commands from the [workspace root where you set up Limina](./existing-project.md).

## Decide what will produce the files

| Goal                                                | What to do                                                                                                                           |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Check the types in your code                        | Run `pnpm exec limina check`. Its `checker:build` produces declarations for internal checks. Build your project's `dist` separately. |
| Use an existing packaging script                    | Keep it. For example, run `pnpm build` and [inspect the output directory](#inspect).                                                 |
| Have Limina invoke TypeScript to emit library files | Configure `liminaOptions.outputs` below and run `limina build`.                                                                      |

## Emit library files with TypeScript {#outputs}

In this example, `packages/ui/tsconfig.json` directly includes the source under `src` and uses options compatible with emitting JavaScript and declarations. Merge these fields into that config. If you use an [aggregator](./concepts.md#aggregator-config), edit the config that includes the source and use its path in the command below.

```json
{
  "liminaOptions": {
    "outputs": {
      "rootDir": "src",
      "outDir": "dist"
    }
  }
}
```

Once this project is selected, Limina treats `dist` as an [output directory](./config/regions.md#output-directories) before you run the build. Keep handwritten declarations in the source tree. Narrow any `include` pattern that also picks up files in `dist`.

Both directories are relative to the config declaring them. Check that the files to emit are under `src`. If building `ui` requires a reference to another project managed by Limina, that project must also declare `outputs` and use the same build checker as `ui`. Check for files you want to keep in the output directory before writing to it.

```sh
pnpm exec limina build packages/ui/tsconfig.json
```

Open `packages/ui/dist`. The value of `rootDir` determines how much of the source path appears in the output.

| Setting                                                  | Declaration for `src/Button.ts` |
| -------------------------------------------------------- | ------------------------------- |
| `"rootDir": "src"`                                       | `dist/Button.d.ts`              |
| `"rootDir": "."` or just `"outputs": {}` in this example | `dist/src/Button.d.ts`          |

The defaults are the source config directory for `rootDir` and its `dist` subdirectory for `outDir`. The default `target` comes from `compilerOptions.target` or falls back to `ESNext`. Enabling `declarationMap`, off by default, produces `.d.ts.map` files. The release check rejects `.map` files included in the package.

This build uses one output directory for JavaScript and declarations. Keep your project build if you need separate outputs, framework application bundling or file copying. For other ways to select a managed target, see the [CLI reference](./cli.md#limina-build-target).

## Inspect the output as an installed package {#inspect}

Your project also needs to prepare the manifest, documentation and license. If the manifest in `dist` points to `./Button.js` and `./Button.d.ts`, check that both files exist relative to that directory.

```text
packages/ui/dist/
  package.json
  Button.js
  Button.d.ts
  README.md
  LICENSE.md
```

For example, write this release manifest to `packages/ui/dist/package.json`. Keep the workspace manifest at `packages/ui/package.json`. Each manifest resolves its entries from its own directory. Include the project’s `README.md` and `LICENSE.md` in `dist`. This example assumes the library uses the MIT license. Use your project’s actual license in the `license` field.

```json
{
  "name": "@acme/ui",
  "version": "1.0.0",
  "license": "MIT",
  "type": "module",
  "exports": {
    ".": { "types": "./Button.d.ts", "import": "./Button.js" }
  }
}
```

Merge the `package` field below into the workspace's `limina.config.mjs`. This `outDir` starts at the workspace root. Use `outputs` to tell the compiler where to write and `package.entries` to tell the checks where to read. You can register a directory built by another tool too.

```js
import { defineConfig } from 'limina';

export default defineConfig({
  package: {
    entries: [{ name: '@acme/ui', outDir: 'packages/ui/dist' }],
  },
});
```

## Read the two reports in order

Both checks use pnpm for packing. This exercise checks entry points and types, so install the two [optional analyzers](./config/package-checks.md) in the workspace root. Skip installation if compatible versions are already available.

```sh
pnpm add -D -w 'publint@^0.3.0' '@arethetypeswrong/core@^0.18.3'
```

Run the first command and resolve any findings before running the second. The example `ui` has no workspace dependencies. If yours require comparison, build those packages first and allow for registry access.

```sh
pnpm exec limina package check --package @acme/ui
pnpm exec limina release check --package @acme/ui
```

1. Start with `package check`. Do the entries point to files in the packed archive? Do the declarations match the JavaScript? If `publint` or `attw` shows `skipped`, check the installation. A zero exit code is possible even if those analyses never ran.
2. Read [`release check`](./config/release-checks.md). Is the license included? Did any unwanted files get packed? Do the workspace dependencies meet release requirements?

For example, `publint` can flag a missing `license` field when `dist` includes `LICENSE.md`. Conversely, setting `license` without packing `LICENSE.md` still fails the release check.

Neither command publishes a package. After correcting a build script or manifest, rebuild and check again.

## Try the package outside the workspace

Create a tarball for a local installation test. Run this command at the workspace root. The `--dir` option selects the directory to pack. Starting there, `../../..` goes from `packages/ui/dist` back to the workspace root, where pnpm writes the archive. Move any previous archive of the same name if you want to keep it.

```sh
pnpm --dir packages/ui/dist pack --ignore-scripts --pack-destination ../../..
```

Move `acme-ui-1.0.0.tgz` to **an empty directory outside the workspace**. Run these commands in that directory. If you changed the name or version, substitute the filename pnpm printed.

```sh
pnpm init
pnpm add ./acme-ui-1.0.0.tgz
node --input-type=module -e "import { Button } from '@acme/ui'; console.log(Button)"
```

If the terminal prints `ok`, Node.js loaded the installed JavaScript. To check the types too, create `index.mts` in the same consumer directory. The `.mts` extension tells TypeScript to read it as an ES module.

```ts
import { Button } from '@acme/ui';

export const label: string = Button;
```

Install the TypeScript version used in this exercise, then check the file with Node.js module resolution.

```sh
pnpm add -D typescript@~6.0.3
pnpm exec tsc --noEmit --module NodeNext --strict index.mts
```

After the check passes, change `string` to `number` and rerun the second command. The example exports `Button` as a string, so expect `TS2322`. Restore `string` and check again. This gives you a concrete way to see that the installed types are being used.
