# Give your app and scripts separate TypeScript configs

At the end of [Getting started](./getting-started.md), one `tsconfig.json` covers both `src/index.ts` and `scripts/tool.ts`. Keep that arrangement while they need the same types.

Now suppose the app runs in a browser and the script only processes data. You want to use `document.title` in the app and catch accidental use in the script. Adding `DOM` to their shared settings would hide that mistake.

Only the TypeScript configs in the project root need to change. Keep the defaults in `limina.config.mjs`.

## Share the settings both projects need

Create `tsconfig.base.json` with the common compiler options. Leave each project to choose its files and global types.

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "types": []
  }
}
```

## Give each config its own files {#source-config}

Create `tsconfig.app.json`. Use `extends` to inherit the shared options, `lib` to add browser types and `include` to select TypeScript files under `src`.

```json
{
  "extends": "./tsconfig.base.json",
  "compilerOptions": { "lib": ["ES2022", "DOM"] },
  "include": ["src/**/*.ts"]
}
```

Create `tsconfig.scripts.json` with just the JavaScript standard library types.

```json
{
  "extends": "./tsconfig.base.json",
  "compilerOptions": { "lib": ["ES2022"] },
  "include": ["scripts/**/*.ts"]
}
```

Limina calls each config that selects files a **source config**, also called a leaf. If a real script needs `process`, install a compatible `@types/node` and set `"types": ["node"]` only in the script config. The app keeps its own type environment.

## Include both projects in one check {#aggregator-config}

Creating the files alone doesn't select them. By default Limina looks for `tsconfig.json` in the packages it checks. **Replace the entire original `tsconfig.json`** with the following.

```json
{
  "files": [],
  "references": [{ "path": "./tsconfig.app.json" }, { "path": "./tsconfig.scripts.json" }]
}
```

This is an **aggregator config**. Its `references` list the projects reachable from this entry. Listing them together does not imply the app depends on the script. The base config only shares options through `extends`, so leave it off the list.

The aggregator must be called `tsconfig.json` and select no source files itself. An old or inherited `include` can still select files even with `files: []`. Keep `references`, including empty arrays, out of the two source configs. If your project already uses references, [review them before changing anything](./existing-project.md#migrate-existing-project-references-first).

## Try the same browser API in both projects

Run `pnpm exec limina check` in the project root. With the corrected files from the previous exercise, the check should pass. Add this line at the end of `src/index.ts`.

```ts
export const title = document.title;
```

Run the check again. The app should still pass. Now add the same line to the end of `scripts/tool.ts` and run both commands.

```sh
pnpm exec limina proof check
pnpm exec limina checker build
```

Both files are covered, so the first command passes. The second reports that the script cannot find `document`. You've caught a browser dependency before running the script. Remove the new line from the script and rerun `pnpm exec limina check`.

This also explains why `tsc -p tsconfig.json` alone is insufficient here. The entry now selects no source files itself. To check the script alone, run `pnpm exec tsc --noEmit -p tsconfig.scripts.json`. Use `pnpm exec limina check` to check both groups and their relationships.

## What if a file is missing or selected twice?

- A new `tsconfig.test.json` leaves tests uncovered. Check the member list in `tsconfig.json`, then the new config's `include`. The name `test` doesn't add the project automatically.
- Two configs directly select the same implementation file. Narrow each selection. Shared functions can have their own source config and both projects can import them. Limina uses [the resolved files](./import-resolution-to-declaration-build-graph.md) to generate the references the checker needs. Leave `.limina/` to Limina.
- Several configs share a handwritten `.d.ts` file. They can include the same declaration, but you may need to specify which compiler options to use for imports inside it.

## Share a declaration between projects {#choose-a-declaration-configuration-context}

A `.d.ts` file can contain imports of its own. If `api.d.ts` imports `./model.js`, two `tsconfig` files may resolve that path using different options. The **declaration context** is the config used to interpret imports inside the declaration.

This example uses TypeScript 6.0.3. If you use 5.9.0–5.9.2, read the version limits below first. Those releases omit the mapping information needed to check declarations across projects. Changing `declarationContexts` cannot restore that information.

Consider one package with two source configs. Both sit at the package root, and `tsconfig.json` groups them with `files: []` and `references`.

| Source config     | Files listed directly in `files`  |
| ----------------- | --------------------------------- |
| `tsconfig.a.json` | `src/index.ts` and `src/api.d.ts` |
| `tsconfig.b.json` | `src/b.ts` and `src/api.d.ts`     |

Both implementation files can use `import type { Api } from './api.js'` to read a type exported by `api.d.ts`. When only A lists the declaration directly, Limina can select A automatically. With both configs listing it as above, `pnpm exec limina check` can ask you to `Choose a declaration context`. If A has the right settings, merge the following field into `tsconfig.b.json` and keep its existing file list.

```json
{
  "liminaOptions": {
    "declarationContexts": [{ "file": "./src/api.d.ts", "config": "./tsconfig.a.json" }]
  }
}
```

Run `pnpm exec limina check` again. Now every project using the declaration uses A to interpret it. B still checks `b.ts` with its own options. Even without an incoming import, a declaration listed as a root is an input. The same applies to `.d.mts` and `.d.cts`.

Both `file` and `config` are literal paths relative to the source config containing the setting. The chosen config must be a managed source config that covers the declaration directly. An aggregator cannot serve as the target. Consumers must agree on the selection. Incomplete coverage prevents a reliable choice.

This setting does not let A and B both list `src/index.ts` directly or let one package take ownership of another package's files. It only chooses how to interpret a shared declaration.

::: details Declaration checking and toolchain requirements

After you select A, Limina checks whether B actually reads the declaration through A and whether the imports inside it resolve consistently. For conflicts, start with both file lists and the TypeScript version each tool uses.

| TypeScript version  | Limits when checking declaration mappings                                                                                                                                                                                                                             |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 5.4–5.8             | Each relevant file must map to a single config through reachable project references                                                                                                                                                                                   |
| 5.9.0–5.9.2         | The reference map omits declarations, preventing cross-project declaration checks through that map. Qualifying implementation files can still be checked                                                                                                              |
| 5.9.3, 6.0.2, 6.0.3 | Limina places ordinary references and `implicitRefs` first and direct references to selected declaration projects last. Each group is sorted by path. A reference serving both roles goes in the last group. Resolve any overlap that still selects the wrong project |

With `noResolve`, a module import or suppressed per-file path or type reference creates no project reference just because a resolver finds the file. Configured roots and explicit or automatically discovered type entries still participate under their own rules.

When no managed config directly covers a loaded declaration, the consumer must reach required implementation files through existing roots or project references. Required JSON must already be in the generated config's root list. A [coverage exception](./config/proof-allowlist.md) cannot supply missing inputs to the compiler.

`tsc` and `vue-tsc` use the same declaration rules. Overriding the checker command or using a custom Vue plugin prevents this cross-project mapping. Vue plugins can still participate in local analysis. Astro and Svelte can check declarations in their own projects but cannot borrow TypeScript or Vue results for this mapping.

Finally, choosing A leaves A's `skipLibCheck`, `skipDefaultLibCheck`, and `noCheck` settings intact. B keeps its own type-checking options. Build checkers and outputs must still be compatible. Incremental builds can reuse earlier results.

:::
