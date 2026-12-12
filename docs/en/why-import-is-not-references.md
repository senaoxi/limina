# Resolve a project reference cycle

Your app runs locally, yet `pnpm exec limina graph check` reports `Generated project reference cycle`. Look at the configs in the error. If building A requires B's declarations and building B requires A's declarations, neither project can go first in a clean build.

Follow the paths in the order shown. A cycle can involve three or more projects. For each neighboring pair, inspect [the file each import resolves to](./import-resolution-to-declaration-build-graph.md) and any explicit `liminaOptions.implicitRefs`. Deleting generated references doesn't change the inputs Limina uses to calculate them on the next run.

## Why can a function return normally while a build gets stuck? {#runtime-cycles-are-not-project-reference-cycles}

Suppose two packages export `initA` and `initB`. Each has a `tsconfig.json` selecting its own source and each package name resolves to the corresponding `src/index.ts`. Compare the two entries.

::: code-group

```ts [packages/a/src/index.ts]
import { initB } from '@repo/b';

export interface AOptions {
  value: string;
}

export function initA(options: AOptions) {
  initB();
  return options.value;
}
```

```ts [packages/b/src/index.ts]
import { initA } from '@repo/a';

export interface BOptions {
  count: number;
}

export function initB(options?: BOptions) {
  if (options) {
    initA({ value: String(options.count) });
  }
}
```

:::

When both imports reach implementation files belonging to the other project and each project needs the other's declarations, `pnpm exec limina graph check` can report `Generated project reference cycle`. Even if the final `.d.ts` files never import each other, the compiler needs both function signatures to check their bodies.

Trace one call. `initA` calls `initB()` without an argument, so the `if` in `initB` is false and the calls stop. TypeScript still needs to check the arguments inside both function bodies. Switching to `import type` alone may leave a cycle because the type itself may require the other project's declarations.

## Pass in the function a project needs

B only needs a way to handle a string when it gets an argument. Let its caller supply that function. Keep the import from A to B and remove the direct import from B to A.

::: code-group

```ts [packages/b/src/index.ts]
export interface BOptions {
  count: number;
}

export function initB(onValue: (value: string) => void, options?: BOptions) {
  if (options) {
    onValue(String(options.count));
  }
}
```

```ts [packages/a/src/index.ts]
import { initB } from '@repo/b';

export interface AOptions {
  value: string;
}

export function initA(options: AOptions): string {
  initB((value) => initA({ value }));
  return options.value;
}
```

:::

B now needs only the callback's signature, so it can build without reading A's types. This changes the parameters of `initB`. Update all callers and remove A from B's manifest if nothing else in B needs it. If the public interface must stay stable, consider an internal callback and connect the two packages at a higher-level entry.

## Other ways to break a cycle

| Cause                                                                    | Possible fix                                                                                                                                     |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Both sides need the same interface                                       | Move it to a third project, `contracts`. Import it from A and B and keep `contracts` independent of both.                                        |
| Two plugins register each other at startup                               | Have the app import both plugins and control registration order. Each plugin exports just its own registration function.                         |
| Two pieces of code always change together and need no independent builds | Within a single package, one source config can cover both. Expanding `include` across separate packages can't transfer file ownership.           |
| A library already maintains independent declarations                     | [Check which file the checker reads](./import-resolution-to-declaration-build-graph.md#declaration) and update the declarations before checking. |

## Check explicit references too {#edges-invisible-to-static-import-analysis-must-be-declared-explicitly}

An outdated `implicitRefs` entry may still require B to wait for A after removing the import. Read its `reason` and check the generated code and build steps. Remove it only if the dependency is genuinely gone. See [when to add an explicit reference](./import-resolution-to-declaration-build-graph.md#implicit).

Update your installation if the manifests changed. Then check project relationships and run the full check to catch type errors in other callers.

```sh
pnpm exec limina graph check
pnpm exec limina check
```

Run your own tests with and without the optional argument. Removing the cycle addresses build order. The tests tell you whether the functions still behave as intended.
