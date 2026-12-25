# Read a check report

After running `pnpm exec limina check`, you may see both `passed` and `4 / 5`. Did you miss a check? Here are three lines from the plain TypeScript project in [Getting started](./getting-started.md), with the border and timings omitted.

```text
Executed tasks: 4 / 5 (1 disabled)
Open issues: 0
✓ checker check
```

For ordinary TypeScript, `checker:build` checks the types. The fifth scheduled task (`checker:typecheck`) handles Astro and Svelte. In the default check summary and interactive Flow tree, paired `checker:build` and `checker:typecheck` tasks appear together under `checker check` (when no Astro or Svelte targets apply, `checker:typecheck` is `disabled` and four tasks execute while the check passes). If you expected a Svelte check, the `4 / 5 (1 disabled)` count or running `pnpm exec limina checker typecheck` directly is a reason to [check your setup](./config/checkers.md#components).

## Which line tells me what to fix? {#understand-the-default-check-first}

The default check schedules five built-in tasks in report order (`graph:check`, `source:check`, `proof:check`, `checker:build`, and `checker:typecheck`). Find the one marked `failed`. The last column lets you rerun that task alone from the project root; use `pnpm exec limina checker check` to rerun both `checker:build` and `checker:typecheck` together.

| Task                | A common problem                                                                                                                                    | Rerun                                |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `graph:check`       | [An imported entry fails to resolve](./import-resolution-to-declaration-build-graph.md), a project reference is wrong or a dependency breaks a rule | `pnpm exec limina graph check`       |
| `source:check`      | An app imports a package missing from [its own manifest](./monorepo-constraints.md)                                                                 | `pnpm exec limina source check`      |
| `proof:check`       | No [`tsconfig` selects a new script](./troubleshooting.md#uncovered)                                                                                | `pnpm exec limina proof check`       |
| `checker:build`     | A [TypeScript or Vue error](./troubleshooting.md#checker-build-diagnostics) prevents an internal declaration build                                  | `pnpm exec limina checker build`     |
| `checker:typecheck` | A problem with an Astro or Svelte component, [framework dependency or generated type](./config/checkers.md#framework-prerequisites)                 | `pnpm exec limina checker typecheck` |

For instance, `proof:check` tells you whether a script has the required coverage. Even when that passes, `checker:build` can find a type error in the very same script. When querying saved issues, `--task checker:check` matches findings from both `checker:build` and `checker:typecheck`. Rerun the default check after your fix to catch any remaining issues.

## Open a failure record and locate the file {#issues}

Suppose the default check just reported a failure in `proof:check`. In the same directory, run the following command.

```sh
pnpm exec limina check --issues --task proof:check --verbose
```

1. Find the issue code and path. For example, `LIMINA_PROOF_UNCOVERED_SOURCE_FILE` and `scripts/tool.ts` point to the files selected for the script.
2. Open the `tsconfig` you maintain. See if `include` matches the script, then [choose a fix based on its purpose](./troubleshooting.md#uncovered).
3. Rerun `pnpm exec limina check`. The `--issues` option reads a saved report, and `--task` filters its findings. Neither checks your edits.

**Did you run a task on its own?** If `pnpm exec limina proof check` failed, copy the entire command after `Query:` at the end of its output, including `--invocation` and the ID. On Windows use the `PowerShell:` command in PowerShell. Omitting the ID selects the latest default check or named pipeline. If there is no query command, read the original terminal error first.

## Task status

Distinguish a reported problem from a check that couldn't run. This keeps you from debugging code that hasn't been checked yet.

| Status     | Meaning                                                                             |
| ---------- | ----------------------------------------------------------------------------------- |
| `passed`   | The task ran and produced no failing result within its check scope                  |
| `failed`   | The task failed to execute or found issues that fail the task                       |
| `disabled` | No applicable enabled work exists, for example no Astro or Svelte typecheck target  |
| `blocked`  | A required preparation failed, so dependent tasks could not start                   |
| `skipped`  | Work did not run, for example the remaining steps after an external command failure |

Missing optional package analyzers also report `skipped`; that alone may still allow a successful exit. Inspect both task and tool states to determine whether the intended checks ran. A zero exit code does not mean every check executed.

## Where should I start if several tasks are `blocked`?

The default check adds three steps automatically. Leave these names out of `pipelines`.

1. `workspace:validate` checks the project root, workspace packages, and output directories.
2. `core:analyze` identifies the files covered by each config, analyzes dependencies, and determines which checkers will run.
3. `graph:materialize` writes the configs the checkers will read under `.limina/`.

If preparation fails, dependent tasks show `blocked`. For example, if the second step fails, start with the file or checker named in the analysis error. Run `pnpm exec limina check --issues --task core:analyze` to see findings assigned to that step. Remove `--task` to see the full report if nothing matches.

Once the full configs are ready in an ordinary TypeScript or Vue project, graph, source, and coverage checks can run alongside the declaration build. You may still see their results even if the compiler reports an error. Any task failure fails the overall check.

When Astro or Svelte targets exist, the default framework type check requires a successful declaration build. When Svelte needs upstream declarations first, Limina prepares the configs for those builds and completes the remaining configs after a successful build. Failure blocks checks that depend on those outputs.

## Why are package checks missing? {#task-overview}

The default check focuses on source files and their checkers. Run these three tasks separately or include them in a [named pipeline](./config/pipelines.md). Configuring `package.entries` alone adds no default tasks.

| Additional task | When to use it                                          | Prerequisites                                                                          |
| --------------- | ------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `graph:prepare` | Refresh checker configs on disk separately              | Select entries and source configs. Normal checks already prepare the files they need.  |
| `package:check` | Inspect built package entries, types, and imports       | Configure `package.entries`, build first, and check which tools actually ran.          |
| `release:check` | Inspect packed files and workspace release dependencies | Prepare packable outputs. Comparing workspace dependencies also needs registry access. |

To inspect what users will install, start with [Build and check a package](./build-and-package.md). For options and saved report selection, see the [CLI reference](./cli.md#limina-check-pipeline).
