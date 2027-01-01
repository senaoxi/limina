# Getting started

Limina can help you spot a gap in your TypeScript checks. As your project grows, `tsc` keeps passing. How can you tell if some files were never checked?

Start with a function, add a script and compare the internal declaration build with a full Limina check. Then introduce a type error in the script. You'll see when to change your `tsconfig` and when to fix the code.

Deciding whether it fits your needs? See [when to use Limina](./why.md). If you already have a project in mind, skip the exercise and [add Limina to your project](./existing-project.md).

## Set up the example project {#requirements}

Have Node.js and pnpm ready. The example uses ES modules (`import` and `export`). Limina supports Node.js `^22.22.3 || ^24.15.0 || >=26.0` and TypeScript `>=5.4.0 <5.10.0 || >=6.0.0 <6.1.0`. If your project already uses npm, Yarn or Bun, you can keep using its package manager.

### Create a practice directory

Choose a directory outside any existing workspace and create a small project there. You can experiment without changing your application.

```sh
mkdir limina-example
cd limina-example
mkdir src scripts
```

### Create three files

<span id="run-the-first-check"></span>

Run the following commands in `limina-example`. Create three files there. The manifest declares an ESM package, and `tsconfig.json` selects source files under `src`. Leave `scripts` empty for now.

`package.json`:

```json
{
  "name": "limina-example",
  "private": true,
  "type": "module"
}
```

`tsconfig.json`:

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

`src/index.ts`:

```ts
export function greet(name: string): string {
  return `Hello, ${name}!`;
}
```

The example uses `types: []` to avoid automatically including global types from other packages. Keep the type environment your existing project needs.

### Install Limina and TypeScript {#install}

Run this command in `limina-example`. The example uses TypeScript 6.0 to stay within the supported range.

```sh
pnpm add -D limina@latest typescript@~6.0.3
```

`limina@latest` installs the Limina release tagged `latest` on npm. The `-D` flag records both tools in `devDependencies` in `package.json`. Use `pnpm exec limina` to run the version installed in this project.

## Run your first check

Create this file next to `package.json`. Using `.mjs` here keeps the config itself out of the example's TypeScript file patterns.

`limina.config.mjs`:

```js
import { defineConfig } from 'limina';

export default defineConfig({});
```

`defineConfig({})` selects the defaults. Limina finds this project's `tsconfig.json` and invokes TypeScript. Add `.limina/` on its own line in `.gitignore`, then run your first check.

```sh
pnpm exec limina check
```

Look for `limina check passed` and read these lines in the summary.

| Task                | What to expect in this example                                                                                                                              |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `proof:check`       | `src/index.ts` is in scope and covered by the project. Coverage here means a config is responsible for checking the file. It says nothing about unit tests. |
| `checker:build`     | TypeScript builds internal type declarations using generated configs. You'll see this build even if you only want type checking.                            |
| `checker:typecheck` | Expect `disabled` because there are no Astro or Svelte targets. The preceding build task handles ordinary TypeScript.                                       |

Limina keeps generated configs, internal declarations, caches, and check records in `.limina/`. Edit your own configs to change the scope. Keep your existing production build command.

## See how a check finds an omission

Add `scripts/tool.ts`:

```ts
export const tool = true;
```

Run these commands in order and see which one mentions the new script.

```sh
pnpm exec limina checker build tsconfig.json
pnpm exec limina check
```

The first command builds internal declarations under `.limina/` and succeeds. Your `tsconfig.json` selects only files under `src`, and none of them imports the script. TypeScript never reads it.

The second command is expected to fail. Limina lists `scripts/tool.ts` among the TypeScript files it expects to be checked and compares that list with actual coverage. The `proof:check` task reports `LIMINA_PROOF_UNCOVERED_SOURCE_FILE` to tell you a file was missed.

Expand the saved finding and look for `scripts/tool.ts` in the report.

```sh
pnpm exec limina check --issues --task proof:check --verbose
```

This project should check the script. Replace only the `include` field of `tsconfig.json` and keep the original `compilerOptions`.

```json
{
  "include": ["src/**/*.ts", "scripts/**/*.ts"]
}
```

Run `pnpm exec limina check` again. Now a config covers `scripts/tool.ts` and the finding should disappear. Rerun the check after each change. Using `--issues` only reads a saved result.

If the script needs a different type environment, [give it a separate config](./concepts.md). For an intentionally unchecked fixture, [record a coverage exception](./config/proof-allowlist.md).

## Tell a missing file from a type error

Keep the expanded `include` and replace the contents of `scripts/tool.ts` with this line.

```ts
export const tool: number = 'wrong';
```

Run these commands separately. Expect the second to fail.

```sh
pnpm exec limina proof check
pnpm exec limina checker build
```

The first still passes because the project covers the script. The second invokes TypeScript, which reports `TS2322` because the string cannot be assigned to a `number`. This time the code needs fixing. Change the line to `export const tool: number = 1;` and run `pnpm exec limina check` to finish the exercise.

You can now try the same check in your project. [Choose where to install Limina](./existing-project.md), then [use the report to find the file to fix](./built-in-tasks.md).
