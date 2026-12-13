# When to use Limina

Limina is a command-line tool for TypeScript projects. Run `pnpm exec limina check` to find files your checks missed, check imports against package rules and run the appropriate type checkers.

## How could tsc miss a file?

Suppose you added `scripts/tool.ts` and accidentally assigned a string to a number.

```ts
export const tool: number = 'wrong';
```

Your usual `tsc --noEmit -p tsconfig.json` finishes without errors. In the config, `include` selects only `src/**/*.ts` and none of those files import the script. TypeScript never read it.

Limina makes an extra comparison. It lists **the files you expect to check** based on package and file selection, then looks for **the configs that actually cover them**. The script matches the default TypeScript patterns. Limina can flag the omission even before anyone imports the file.

Add `scripts/**/*.ts` to `include` and run the check again. Now TypeScript reads the script and reports the assignment to `number`. Fix the code. The next time someone adds a script in a new directory, you can catch a gap before they run it.

[Try it in a small project](./getting-started.md) · [Add Limina to your project](./existing-project.md)

## What else might help my project?

| Problem                                                                                   | How Limina can help                                                                                                                                                       |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A browser app and a script share one package, and the script accidentally uses `document` | [Give them separate type environments](./concepts.md) and check both with one command to catch the error before the script runs.                                          |
| Moving a file in a component library broke an app                                         | [Check relative imports across packages](./monorepo-constraints.md) to find imports that bypass public entries during review.                                             |
| Every dependency change means comparing multiple `references` lists                       | [Generate checker references from the files actually consumed](./import-resolution-to-declaration-build-graph.md) and focus on which source files belong to each project. |
| Someone forgot your team forbids `node:fs` in browser code                                | [Apply a dependency rule to browser projects](./config/graph-rules.md) so checks point out the import and explain why it is forbidden.                                    |
| Types work in the repository but disappear after installation                             | Separately [inspect the package you're about to ship](./build-and-package.md) and check that the types named in the manifest are included.                                |

## Do I need all of this?

If a single stable `tsconfig` covers the project and your current checks meet your needs, keep them. To try Limina, pick one problem you frequently check by hand. Run the defaults, [read the report](./built-in-tasks.md) and add rules as needed.

Your project still handles installation, application tests and production packaging. The default check neither publishes a package nor checks its contents. Once you know which checks you want on every change, [add them to local and CI scripts](./workflows.md).
