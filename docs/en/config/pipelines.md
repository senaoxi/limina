# Run commands and checks in sequence

If you frequently check coverage after moving files, give that check a name in `limina.config.mjs`. A pipeline is a named list of steps to run in order. Try one that needs no production build.

```js
import { defineConfig } from 'limina';

export default defineConfig({
  pipelines: { coverage: ['proof:check'] },
});
```

Run `pnpm exec limina check coverage`. Expect preparation and `proof:check`, with no declaration build. Running `pnpm exec limina check` still selects the five default tasks. For this single step you can also use `pnpm exec limina proof check`.

## Build before checking outputs

For a longer workflow, putting the build first helps avoid accidentally checking old files. This example assumes a `pnpm build` script and a [package output entry](./package-checks.md) named `@acme/core`. Merge `publish` into your existing `pipelines`, retaining the package entries and other pipelines.

`limina.config.mjs`:

```js
import { defineConfig } from 'limina';

export default defineConfig({
  pipelines: {
    publish: [
      { type: 'command', command: 'pnpm', args: ['build'] },
      'package:check',
      'release:check',
    ],
  },
});
```

Run this at the project root:

```sh
pnpm exec limina check publish --package @acme/core
```

`publish` is only the pipeline name; the example does not publish anything. The build and checks run in the declared order. If the build command fails, later steps are skipped. A named pipeline contains only tasks explicitly listed, not the five default checks. To run those checks, run `pnpm exec limina check` separately or include the tasks you need in the pipeline.

## What runs after a failure?

Before running built-in tasks, Limina automatically performs necessary preparation, such as validating the workspace or generating checker configs. If preparation fails, dependent tasks are recorded as `blocked`.

::: details When preparation runs

Consecutive built-in tasks share one `workspace:validate` step. After an external command, the next group validates the workspace again. Individual steps prepare generated files as needed. The default check also schedules `core:analyze` and `graph:materialize` up front. See [Default Check](../built-in-tasks.md#understand-the-default-check-first).

:::

A built-in task that runs and fails makes the final result fail, but later steps are still attempted in order. Preparation failure blocks only the built-in tasks that depend on it; it does not automatically cancel subsequent external commands.

For example, in `checker:build → pnpm build → package:check`, failed workspace validation blocks `checker:build`. Limina still attempts `pnpm build`. If it succeeds, the next segment validates the workspace before attempting the package check. The earlier failure remains in the final result. Only an external command failure stops the remaining steps and records them as `skipped`.

An external command may change files needed by later tasks. Limina waits for current work to finish and establishes a fresh analysis context before those tasks. It keeps the config object loaded at the start of the run; it does not rerun the config module or function after the command.

If a failed check should prevent packaging, run the default check separately first. In a shell that supports `&&`, the second command runs only after the first succeeds.

```sh
pnpm exec limina check && pnpm exec limina check publish --package @acme/core
```

## pipelines

- **Type:** `Record<string, PipelineStep[]>`

`pipelines` maps a name to an ordered list of steps. `pnpm exec limina check <name>` runs them in array order, starting each after the preceding step ends. The default `limina check` schedules built-in tasks as independent work that may run concurrently. A named pipeline may continue after a built-in task fails; see the failure policy above.

The name selects only `pipelines[name]`. For example, `limina check graph` requires a configured `pipelines.graph`; it does not implicitly run `limina graph check` or the `graph:check` task. Include `graph:check` explicitly in that pipeline when it belongs to the workflow.

A named pipeline defines a complete workflow. It accepts Limina's declared CLI options, but no additional runtime arguments: extra positional values, unknown options, and a `--` separator are rejected before the config module is evaluated. These commands are invalid:

```sh
limina check lint --fix
limina check commit message.txt
limina check format -- --write
```

For example, the first command reports:

```text
`limina check lint` does not accept runtime arguments.
Configure the pipeline in the Limina config under `pipelines.lint`.
```

Define each external command's `command`, `args`, `cwd`, and `env` in configuration. All `check` options, including `--package`, `--verbose`, and the issue-query options, belong to Limina and are never appended to downstream command arguments. Issue-query options retain their own requirements; `--issues` cannot accompany a pipeline name.

## String steps

A string step can be a built-in Limina task:

- `checker:build`
- `checker:check`
- `checker:typecheck`
- `graph:prepare`
- `graph:check`
- `package:check`
- `proof:check`
- `release:check`
- `source:check`

It can also be a simple external command. Simple commands are split on whitespace; use object form when arguments contain spaces, or when the step needs `cwd` or environment variables.

`checker:check` expands into `checker:build` followed by `checker:typecheck` (with framework typechecking waiting for a successful build when targets apply) and renders them together as one `checker check` group in interactive output and human check summaries.

`graph:prepare` validates inputs and generates graph files, but does not run the full graph check or a compiler. A check-only workflow can use `graph:check`, which calculates the graph in memory without generating checker configs. Checker tasks receive the necessary preparation automatically.

`checker:build` emits declarations for Limina's internal use. To generate artifacts for consumers, add your project's build command before `package:check` or `release:check`.

## Object command step

- **Type:** `{ type: 'command'; command: string; args?: string[]; cwd?: string; env?: Record<string, string> }`

Object form declares an external command explicitly:

```js
{
  type: 'command',
  command: 'pnpm',
  args: ['test'],
  cwd: 'packages/app',
  env: {
    NODE_ENV: 'test',
  },
}
```

`cwd` is relative to `config.rootDir`.

## Object task step

- **Type:** `{ type: 'task'; name: BuiltinTaskName }` where `BuiltinTaskName` is `'graph:prepare' | 'graph:check' | 'source:check' | 'proof:check' | 'checker:build' | 'checker:typecheck' | 'checker:check' | 'package:check' | 'release:check'`

Built-in tasks can also be written explicitly:

```js
{
  type: 'task',
  name: 'source:check',
}
```
