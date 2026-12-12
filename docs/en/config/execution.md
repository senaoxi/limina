# Limit how many checks run at once

If your machine slows down during `limina check`, or a CI worker has limited memory, start by running one top-level task at a time. Merge this `concurrency` setting into your Limina config and rerun `pnpm exec limina check`.

```js
import { defineConfig } from 'limina';

export default defineConfig({
  concurrency: {
    tasks: 1,
  },
});
```

Still seeing several compiler processes? Check whether they belong to `checker:build`. One top-level task can work on several projects. To limit that work too, add `checkerBuild: 1` to the same object. If checking multiple packages before release causes the load, adjust `packageEntries` or `releaseEntries`. Lower concurrency can increase elapsed time. Compare time and resource usage on the same change.

A concurrency value can be a positive integer or `'auto'`. Actual concurrency cannot exceed the corresponding task or entry count. For example, if only 3 tasks can run, `tasks: 10` still starts at most 3 at once.

## Which limit should I change?

| Field                          | Default  | Scope                                                                                                          |
| ------------------------------ | -------- | -------------------------------------------------------------------------------------------------------------- |
| `concurrency.tasks`            | `'auto'` | Top-level task scheduling. The default check can use it concurrently; named pipelines still follow step order. |
| `concurrency.checkerBuild`     | `'auto'` | The build-mode checker pool inside `checker:build`.                                                            |
| `concurrency.checkerTypecheck` | `2`      | The non-build checker pool inside `checker:typecheck`.                                                         |
| `concurrency.packageEntries`   | `'auto'` | How many package output entries `package:check` checks at once.                                                |
| `concurrency.releaseEntries`   | `2`      | How many release entries `release:check` checks at once.                                                       |

::: details How does auto choose a limit?

The calculation for `'auto'` depends on the field. Here, `availableParallelism` is the parallelism available to the Node.js process:

- `concurrency.tasks` and `packageEntries` use `max(2, floor(availableParallelism / 2))`;
- `checkerBuild` uses available parallelism;
- `checkerTypecheck` and `releaseEntries` resolve `'auto'` to `2` (and also default to `2`).

All results are clamped to the current item count. When there is runnable work, the result is at least `1`; with no items, it is `0`.

For example, with 8 available parallel units and enough work, `tasks: 'auto'` resolves to 4 and `checkerBuild: 'auto'` to 8. These are limits. Limina starts only the work available.

:::

## Scheduling and Failure

The default `limina check` schedules built-in tasks as independent work; when `concurrency.tasks` and resource locks allow it, multiple built-in tasks can run at the same time. Tasks that need the same exclusive resource do not start together.

Named pipelines are always scheduled in array order. `concurrency.tasks` does not turn ordered pipeline steps into concurrent work.

Other independent work can continue after a task fails. In the default check, failures in `workspace:validate`, `core:analyze`, `graph:materialize`, or a required upstream build block dependent tasks. A failing external command in a named pipeline skips the remaining steps. See [task status](../built-in-tasks.md#task-status) and [pipelines](./pipelines.md).
