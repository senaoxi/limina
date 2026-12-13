# Have an app use a library's public entry

Two packages share a repository, an app called `app` and a component library called `ui`. An import like `../../ui/src/Button.js` works until someone reorganizes the library. Your team wants everyone to import from `@acme/ui` so the library can move files independently.

There are three things to get right. The package manager needs to know how the packages relate, TypeScript needs to find types, and Limina can flag code that bypasses the public entry.

## Set up a workspace with two packages

If you already have a pnpm workspace, compare the example with your project and keep your settings. To start from scratch, check the [requirements](./getting-started.md#requirements) and create an empty `limina-workspace` directory outside any other workspace. Run `pnpm init` there to create the root `package.json`.

Here's the layout you'll end up with. Start with the root files, then create the two packages.

```text
package.json
pnpm-workspace.yaml
limina.config.mjs
packages/
  app/
    package.json
    tsconfig.json
    src/main.ts
  ui/
    package.json
    tsconfig.json
    src/Button.ts
```

Select the packages in the root `pnpm-workspace.yaml`. Keep any other members your project already has.

```yaml
packages:
  - 'packages/*'
```

Install Limina and TypeScript at the workspace root. The `-w` flag adds them to the root manifest for the two packages to share.

```sh
pnpm add -D -w limina@latest typescript@~6.0.3
```

Create `limina.config.mjs` at the root with the default settings. Add `.limina/` to `.gitignore`.

```js
import { defineConfig } from 'limina';

export default defineConfig({});
```

## Declare the public entry and dependency

Create `packages/ui/src` and `packages/app/src` as shown in the directory tree.

Declare the public entry in `packages/ui/package.json` with `exports`. The key `"."` selects the file used when importing the package by name. This workspace exposes TypeScript source directly to demonstrate type checking. Running the app also requires tooling that can load that entry.

```json
{
  "name": "@acme/ui",
  "type": "module",
  "version": "1.0.0",
  "exports": { ".": "./src/Button.ts" }
}
```

Declare the dependency in `packages/app/package.json`. The `workspace:*` specifier tells pnpm to use the local `@acme/ui`.

```json
{
  "name": "@acme/app",
  "type": "module",
  "private": true,
  "dependencies": { "@acme/ui": "workspace:*" }
}
```

Give each package a `tsconfig.json` that selects its own source. Put a copy of this config in both `packages/app` and `packages/ui`.

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "types": []
  },
  "include": ["src/**/*.ts"]
}
```

## Start with a relative import that resolves

The library exports a string to keep the example small. Create these two files.

```ts
// packages/ui/src/Button.ts
export const Button = 'ok';
```

```ts
// packages/app/src/main.ts
import { Button } from '../../ui/src/Button.js';

export const label = Button;
```

Now that both packages exist, run the install command from the workspace root so pnpm links the local dependency declared with `workspace:*`. Then check the imports. Stay in this directory for the remaining commands.

```sh
pnpm install
pnpm exec limina source check
```

With `NodeNext`, TypeScript resolves `Button.js` to `Button.ts` here. But `app` now depends on how `ui` organizes its files. Moving a file can break this import even when the package dependency is declared correctly.

## Read the result and switch to a package import {#relative}

Check the result first. Releases differ in how they handle relative imports across packages by default.

- **You see `LIMINA_SOURCE_RELATIVE_IMPORT_ESCAPES_SCOPE`.** Limina already flags the import. Keep your config and [switch to the package name](#use-package-name).
- **The check passes.** If you want Limina to flag such imports, enable the following rule in the root `limina.config.mjs`.

::: details How can I require public imports if the check passed?

Merge this `source` field into your config.

```js
import { defineConfig } from 'limina';

export default defineConfig({
  source: { forbidCrossPackageRelativeImports: true },
});
```

Run `pnpm exec limina source check --verbose` again. Expect `LIMINA_SOURCE_RELATIVE_IMPORT_ESCAPES_SCOPE`. If the command reports `unknown source config field` for this option, your installed release does not support the switch. Undo the addition and run the check with your original config.

:::

### Switch to the package name {#use-package-name}

Look at the nearest `package.json` for each file. The importer belongs to `app` and the target belongs to `ui`, so the relative path crosses a package boundary. Since `app` already declares `@acme/ui` as a dependency, it can use the library's public entry to access `Button`.

Change `packages/app/src/main.ts` to use the declared package name. Keep the rest of the file.

```ts
import { Button } from '@acme/ui';

export const label = Button;
```

Run both checks. The first rechecks the import. The second also checks project references, file coverage and types.

```sh
pnpm exec limina source check
pnpm exec limina check
```

Both should now pass. When `Button.ts` moves, `ui` can update its own `exports`. As long as it keeps the same export, the import in `app` stays intact.

## Still seeing errors after switching to the package name?

- `LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED` means there's no applicable dependency declaration or permission. Start with the manifest nearest the importer. Here that's the one in `app`. Installing at the workspace root alone may be insufficient. See [import authorization](./config/source-checks.md#importauthority).
- `LIMINA_GRAPH_WORKSPACE_IMPORT_UNRESOLVED` means the checker couldn't resolve this workspace entry. Check the target of `exports`, make sure installation linked the package, then [trace the import](./import-resolution-to-declaration-build-graph.md).
- If even imports by package name should be forbidden between certain projects, [apply dependency rules](./config/graph-rules.md) to their source configs. To find potentially unused dependencies, [enable Knip analysis](./config/source-checks.md#knip).

This exercise checks an entry the app actually uses. The graph check may still pass if `ui` exposes an unused `./extra` pointing to a missing file. Before publishing to other projects, [check the packed entries and types](./build-and-package.md).
