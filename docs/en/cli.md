# CLI Reference

Once [Limina is set up](./existing-project.md), start with two commands. The first checks your current code. The second opens the saved details. Run the first command again after editing a file.

```sh
pnpm exec limina check
pnpm exec limina check --issues --verbose
```

If a new script was missed, look for `proof:check`. If it was included but has a type error, look for `checker:build`. If a **standalone command** such as `limina proof check` failed, use the `Query:` or `PowerShell:` command it printed to inspect that particular failure.

The default check writes generated configs, internal declarations, and caches under `.limina` as needed. You still arrange your production build, tests, and publishing. The table omits `pnpm exec`. Replace values in angle brackets with your own arguments. Square brackets mark optional arguments.

## Find a command by task

| Goal                                            | Recommended command              | Basis for choosing it                                                        |
| ----------------------------------------------- | -------------------------------- | ---------------------------------------------------------------------------- |
| Check your changes                              | `limina check`                   | Find missed files, disallowed imports, reference issues, and type errors     |
| Read saved results                              | `limina check --issues`          | Add `--task proof:check` to narrow the list to coverage findings             |
| Run custom steps                                | `limina check <name>`            | Uses the order in the named `pipelines` entry                                |
| See whether a new file is checked               | `limina proof check`             | Compare expected source files with actual checker coverage                   |
| See whether a package can import a dependency   | `limina source check`            | Inspect dependency declarations, path boundaries, and optional Knip findings |
| Check dependency direction                      | `limina graph check`             | Inspect workspace imports, references, package dependencies, and graph rules |
| Send package dependencies to another tool       | `limina graph export`            | Get JSON for source or artifact dependencies, or both                        |
| Refresh checker configs separately              | `limina graph prepare`           | Writes under `.limina`. Checks normally handle this for you                  |
| Run declaration builds and framework typechecks | `limina checker check`           | Runs `checker:build` followed by `checker:typecheck`                         |
| Check types and generate internal declarations  | `limina checker build [config]`  | Optionally select a managed source config or aggregator                      |
| Check Astro or Svelte                           | `limina checker typecheck`       | Shows `disabled` when no project qualifies                                   |
| Emit files for consumers                        | `limina build [target]`          | Builds projects with `liminaOptions.outputs`                                 |
| Inspect package entries and types               | `limina package check`           | Build the outputs in `package.entries` first                                 |
| Check packed contents before release            | `limina release check`           | Check required files, dependency ranges, and applicable registry baselines   |
| Generate a starter config                       | `limina init`                    | Edits project files and clears `.limina`. Save records first                 |
| Preview changes to existing `tsconfig` files    | `limina-migrate --dry-run --yes` | Install the separate migration tool. Preview runs the config module          |

## Command Entry and Global Options

Basic form:

```sh
limina [--config <path>] [--config-loader <loader>] [--mode <mode>] <command>
```

A command can have two config paths. In `pnpm exec limina --config ./limina.config.mjs checker build ./tsconfig.json`, the first path selects the **Limina config** for the whole run. The final argument selects the **TypeScript project** to check. `init` works directly on the selected project without an existing Limina config.

| Option                     | Type             | Default behavior                                            | Related configuration                   | Example                                     | Boundary                                                                                                   |
| -------------------------- | ---------------- | ----------------------------------------------------------- | --------------------------------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `--config <path>`          | path             | Searches cwd and ancestors for the default config filenames | Limina config module                    | `limina --config ./limina.config.mts check` | Its nearest `package.json` fixes the governance root; explicit query anchors may refer to a missing config |
| `--config-loader <loader>` | `native` / `tsx` | `native`                                                    | Config module loader                    | `limina --config-loader tsx check`          | `tsx` requires `tsx` to be installed in the consuming workspace                                            |
| `--mode <mode>`            | string           | `process.env.NODE_ENV`, otherwise `default`                 | `env.mode` passed to functional configs | `limina --mode ci check`                    | Only passes the mode to the config function; differences are implemented by the config file                |

The config file can export an object, a `Promise`, or a function that receives `{ command, mode }`. `command` indicates the current command family, such as `check`, `graph`, `source`, `package`, or `release`; the type remains open for other current command values such as `build` and `migration`.

## Reuse a workspace daemon

The first eligible local command starts a workspace daemon, even in a non-interactive terminal. The daemon tracks edits, supplies read-only facts and checks whether it can reuse earlier successes from memory. Your command evaluates the configuration, validates cached results on disk, runs rules and Checkers, displays progress and publishes files, caches and issue records.

```sh
pnpm exec limina check
pnpm exec limina graph check
pnpm exec limina daemon status
pnpm exec limina daemon status --json
pnpm exec limina daemon restart
pnpm exec limina daemon stop
```

With `LIMINA_DAEMON` unset or set to `auto`, commands run independently when `CI` or `CODEX_CI` is `1` or `true` (case-insensitive). Set `LIMINA_DAEMON=true` to opt in even in CI. Set `LIMINA_DAEMON=false` to run independently even if a service is running. For MCP, set the preference when launching `limina mcp`. Starting MCP, listing tools and reading `limina_issues` leave a stopped daemon alone.

Even when explicitly enabled, automatic startup requires a compatible Node.js runtime. Plug’n’Play, preloads, custom loaders and debugger flags prevent automatic startup. Configuration errors still reach the caller.

The daemon starts analysis when an eligible client first supplies a reusable configuration. It groups edits after 100 ms of quiet or 500 ms from the first change, whichever comes first. This limit applies to collecting changes. Analysis can take longer. Saving the same contents to the same ordinary source file does not trigger a new batch when its identity and role are unchanged.

A foreground analysis request ends the wait immediately and joins compatible work in progress. If another edit arrives, the daemon discards the unfinished batch at a project boundary, combines all pending changes and tries again. The command waits for the batch that covers the changes found at the start of the check. If analysis fails without a newer edit, the command reports the error and exits. Fix the input or rerun the command to retry the pending changes.

**Checking immediately after a save.** Run `limina check`, `limina graph check`, `limina source check` or `limina proof check` as soon as you save. Before reusing an analysis, the daemon checks recorded inputs and directory membership for changes that the watcher may still have in its queue. For example, if you break an import and then fix it, each check uses the saved version. A further edit during a check can interrupt it. Save the remaining changes and rerun the command.

Run `pnpm exec limina check --force` to rebuild the analysis and rediscover workspace packages. The output, exit status and `check --issues` describe the same run. The default check still runs the selected Checkers, and a Checker or write failure still fails the command. Checkers manage their own incremental build state.

The daemon watches source directories, including empty ones, inside active `regions.scope` packages. Excluding `.` leaves the root available to locate `knip.json` and the configuration. Local `extends` files and recorded resolution candidates can also invalidate analysis. Each check discovers added and removed workspace members even when the change triggers no idle preparation. The daemon skips `node_modules`. To signal installation changes, declare a lockfile or workspace manifest in [`cache.dependencies`](./config/config-file.md#cache-dependencies).

Set `LIMINA_DAEMON_PREWARM=false` to disable the background timer. The daemon still records edits and runs analysis on the first eligible binding and on foreground requests. `LIMINA_DAEMON_PREWARM_DEBOUNCE_MS` sets the quiet interval in milliseconds. A finite nonnegative value is valid, including `0`. The 500 ms limit still applies. Only the client evaluates the Limina configuration. The foreground runs Checkers and Knip and publishes files.

Each CLI invocation uses its own terminal settings. In an interactive terminal, `limina check`, `limina graph check`, `limina source check`, and `limina proof check` show a live task tree. If you redirect stdout, run in CI or set `TERM=dumb`, progress appears as plain text even when the same daemon handles both requests.

You can parse `graph export`, `check --issues --format json`, `check --issues --format ndjson` and `daemon status --json` directly from stdout on an interactive terminal. These commands skip screen clearing. A graph export with `--output` writes the graph only to that file. Keep stderr separate for diagnostics and profiles. MCP reserves stdout for protocol messages.

`daemon restart` hands an idle service’s valid configuration to a new process. Finish active commands first. If the configuration or runtime changed, run a normal command such as `limina check` to reload it. When the daemon is stopped, `status`, `stop` and `restart` leave it stopped and explain how to start it. If the client has disabled automatic startup, the guidance includes the reason. The next eligible local command can start a new process.

A status query leaves the idle timer alone. If a management command fails, `--json` writes the failure stage, reason code, fallback flag and suggested action to stderr and exits with a nonzero status. For `probe-owner` with `process-exited`, run an eligible command to recover. Limina preserves an unreadable or damaged owner record and a potentially live service with an unreachable address. Check the reported cause before retrying.

A new daemon that has never admitted a command exits after 20 seconds or the configured idle timeout, whichever is shorter. It waits for open connections to close and stays available if a command gains admission. Status queries do not reset the deadline.

After the first admission, the daemon exits after three idle hours by default. Limina sets no fixed byte limit on process RSS or retained analysis data. The cache releases entries as newer analyses stop using them. Larger workspaces can use more memory. High RSS alone never interrupts prewarming, causes an exit or delays the next start. Use `limina daemon stop` to release the process sooner.

If the daemon detects a relevant change in an active source region or a tracked external input after command execution starts and before approving its results for publication, the command reports the changed path and exits with a nonzero status. Run it again after saving your changes. For a full check, `limina check --issues --format json` reports `aborted` instead of showing an older result. Edits detected after approval apply to the next command.

After a command publishes its results, a later command can reuse individual Graph, Source and Proof checks that passed, even if another check failed. Caching must be enabled and all inputs to that check must still match. For example, if only one project's imports violate a rule, the next run checks those imports again and can reuse other projects' results. Enabled Knip checks reuse successful packages whose inputs remain traceable and unchanged. An aborted command adds no new successes. If your configuration changed while the command was queued, rerun it to load the new configuration.

Compare `pid` and `requests` in `daemon status --json` across commands to see which process handled a request. A request count alone cannot confirm admission or reuse. Check the command result and profile for work the daemon reused. The service admits one command at a time per workspace. `active` includes foreground Checker execution and publication, and `queued` counts waiting commands. `rss` measures resident memory in bytes. `cache.bytes` estimates retained analysis data. `cache.evictions` counts entries retired after their last use.

`watch.degraded` means the daemon has detected a gap in coverage. `watch.missingRoots` counts active package directories waiting to reappear. If `watch.limited` is true, a required watch could not be registered. Restore access to the directory or free system watcher resources, then run `pnpm exec limina check --force`.

`graph export` can run on its own without starting a reusable analysis. In that case, `status --json` omits `lastBatch` until the first analysis attempt finishes.

`journal.version` advances with observed changes. `prewarm.completed` counts committed batches, including work requested by a foreground command. `lastBatch` reports the latest attempt’s status, version, file count and elapsed time. A committed batch also reports how many Source Configs required full analysis (`full`), incremental work (`incremental`), reuse (`reused`) or removal (`removed`). `programs` counts actual Program creations, including additional compiler passes. `prewarm.preemptions` counts interruptions by newer edits. `governance.adopted` tracks projects that consumed precomputed facts.

When a file changes, the daemon starts with its owners and direct consumers. For Graph and Source, changes to the subscribed dependency facts or resolved targets can bring in more consumers. Stable facts stop further propagation. If a change cannot be attributed safely, Limina checks the full subscribed scope.

The service handles default `check`, `graph prepare`, `graph check`, `graph export`, `source check`, `proof check`, `build`, and non-watch `checker check` and `checker build`. A full check evaluates the configuration again, runs the selected Checkers and publishes its result on completion. Both daemon and standalone commands can reuse clean governance checks under `.limina/cache/governance-v1/` after validating their inputs. Changing a function body can leave reference and import checks reusable. Changing an import reopens the affected project and the files whose import facts changed. A notification for an import target or physical resource can trigger a recheck even when the importer is unchanged. For example, deleting an imported stylesheet can cause the next check to fail. Damaged cache files trigger recomputation. `check --issues` reads published records directly. A named pipeline invoked with `limina check <name>` can also reuse the daemon’s project graph when its entire definition is `['checker:build']` and Limina can safely transfer the configuration. The pipeline name has no effect on eligibility. Other named pipelines run independently.

- `check --force` skips memory, disk analysis, and governance verdict restoration. `cache: false` disables cross-request analysis and verdict reuse. Neither clears Checker state such as `.tsbuildinfo`.
- The service accepts local connections only. Changing the terminal or invocation ID can reuse the service. A graph export with an absolute `--config` can also run from another directory in the workspace if tool resolution matches. When a caller needs different tools or executable framework settings, preparation can stay local. Changes to the runtime or installation can require a new process.
- If the daemon is unavailable during read-only preparation, the foreground can prepare locally. In a two-stage Svelte build, the foreground runs the producer build and writes declaration mirrors. The daemon checks the build receipt and mirrors before analyzing consumers. A lost connection at this handoff allows local consumer analysis without repeating the build. Conflicting inputs or receipts fail the handoff.

Use `--profile` to inspect configuration evaluation (`daemon.config`), service connection (`daemon.connect`) and waiting for command admission (`daemon.queue`). Compare `daemon.memory-restore` with the disk read counters `snapshot.read-bytes.elapsed-sum` and `snapshot.read-block.elapsed-sum`. Input validation appears under `preflight.input-validation`. Phase timings can overlap. Measure the whole client process for end-to-end latency.

For IPC timings, use rows scoped to `invocation` for totals or `daemon-request` for individual calls. Adding both counts each request twice. The round trip includes service work and serialization. The CLI counts request and main reply bytes, including failed replies. It excludes auxiliary timing frames. Use `daemon.ipc.<kind>.reply.work` for the service time reported on the main reply. The later `server.work` measurement overlaps it. `daemon.fallback.<stage>.<reason>` records a local fallback. A successful fallback still runs the selected checks.

To diagnose startup failures, run a check with `--profile --verbose`, for example `limina graph check --profile --verbose`. For example, `startup: permission-denied [listen-async]` means the system denied the listener after the start request. The phase can also identify directory setup, a synchronous listen failure or owner publication. Only this invocation’s detailed terminal report includes that phase. A later `daemon status` describes the state it can observe.

Run `pnpm exec limina check --profile` twice without edits. A `daemon.prepare.reused` count of 1 means the daemon served a previously prepared graph. After writing a complete graph to a single artifact directory, the daemon can reuse that graph on the next command if the inputs and installed files still match. The two-stage Svelte build checks its producer and consumer separately. Look for `daemon.consumer.prepared` or `daemon.consumer.fallback` to distinguish the consumer paths.

When Limina prepares the graph again, compare queued projects (`graph.locked-projects.pending`), actual preparations (`graph.locked-projects.prepared`) and validated projects served from memory (`daemon.locked-projects.reused`). These counts can all be zero on a whole-graph hit. If the queue is empty, `graph.locked-projects.elapsed` can still include input validation and graph assembly. For analysis cache reads, `daemon.restored-blocks` counts blocks borrowed from memory and `daemon.decoded-blocks` counts blocks decoded on a miss. `snapshot.verify-digest` measures digest verification. `snapshot.reused-structure` counts reused structural checks. `snapshot.session-candidate` indicates that a request opened an in-memory change against a checked disk baseline.

Next, change one import and repeat the command. Compare `daemon.ipc.request-governance-task.success` with `daemon.ipc.governance-task-skip.frames` to see how many requests the daemon handled and how many it skipped. One project can have several checks. For example, `governance.source.import-authority.hit` counts import checks that reused a success. `governance.source.ipc-projects` counts projects whose import facts reached the client. See `governance.source.dirty-projects` and `governance.source.dirty-import-files` for the projects and files checked again. `governance.proof.hit` reports coverage reuse.

In `governance.source.facts`, `visited` counts projects considered, `collected` counts projects whose facts were collected, `adopted` counts projects using background facts and `reused` counts matching fact signatures. A fresh collection can produce the same signature, so the counts overlap. Even when every rule hits, a full check still validates build inputs and runs the selected Checkers. Compare `daemon.ipc.prepared.bytes` with `daemon.ipc.governance-data.bytes` to distinguish the prepared graph response from separate data reads.

After it validates the new build receipt and declaration mirrors, the daemon can reuse a Svelte consumer group whose physical inputs and virtual lookups still match. Track these hits with `daemon.svelte-consumer.reused`.

### Connect an MCP client

Install the optional server SDK next to Limina, then start the client in the project directory. For example, use the following server entry in your client's configuration.

```sh
pnpm add -D @modelcontextprotocol/server@^2.5.0
```

```json
{
  "mcpServers": {
    "limina": {
      "command": "pnpm",
      "args": ["exec", "limina", "mcp"]
    }
  }
}
```

Use `--config` and `--mode` on the server command to bind a particular configuration and mode. Restart the adapter to change them. Standard output carries only protocol messages. A tool cannot supply shell commands, pipelines, environment overrides or export paths.

| Tool                   | Result and effects                                                                            |
| ---------------------- | --------------------------------------------------------------------------------------------- |
| `limina_check`         | Runs the Checker and publishes managed files and issues. Accepts an optional `force` boolean. |
| `limina_graph_prepare` | Writes managed references and eligible analysis data.                                         |
| `limina_graph_check`   | Checks the graph and records failures.                                                        |
| `limina_graph_export`  | Returns graph data for `view` set to `all`, `source` or `artifact`.                           |
| `limina_source_check`  | Checks source boundaries and updates source issue records.                                    |
| `limina_proof_check`   | Checks coverage and records failures.                                                         |
| `limina_issues`        | Reads the latest check or a standalone failure selected by `invocation` UUID.                 |

Read `structuredContent.status` before using the summary. A governance failure returns `failed`. When the daemon stops governance because inputs changed, the tool returns `aborted` with `passed: false` and an empty issue list. Inspect `aborted.reason` (`workspace-changed` or `configuration-changed`) and `aborted.files` before retrying. An execution error sets `isError`. Incomplete or unavailable inventories do not establish success. Results include at most 50 issue details. Use the issue count and any returned invocation ID for follow-up queries.

## Check and inspect issues

### limina check [pipeline]

`check` is the daily entry point. It checks structure and runs type checkers; `checker:build` writes internal declarations and does not produce the production bundle.

`limina check [pipeline] --force` skips existing persistent analysis facts for this run, analyzes the project again, and saves an eligible new result. Use it after installation repairs, source edits that preserve or roll back timestamps, or the addition of a `package.json` that affects resolution at a path Limina did not previously observe. Checker build caches such as `.tsbuildinfo` retain their own behavior. This option cannot be combined with `--issues`, which only queries an existing result.

Limina normally reuses analysis across commands. Set [`cache: false`](./config/config-file.md#cache) to stop reading and saving those results. Existing files, issue records and checker caches remain in place.

The `ci` examples below require a configured `pipelines.ci`:

```sh
pnpm exec limina check
pnpm exec limina check ci
pnpm exec limina check --force
pnpm exec limina check ci --force
pnpm exec limina check --package @scope/pkg
```

The default run schedules `graph:check`, `source:check`, `proof:check`, `checker:build`, and `checker:typecheck`. Omitting `graph`, `source`, or `proof` keeps the corresponding base checks active. `source.knip` controls only the extra unused-code analysis. Package and release checks run separately.

**Find the failed row first.** `Preparation` lists shared work such as reading the workspace and generating configs (when a workspace daemon handles healthy preparation and cache publication, non-verbose summaries omit healthy `Preparation` and `Finalize` sections and show them again on failure or with `--verbose`). If preparation fails, checks that need it show `blocked`. `Checks` lists the results, grouping paired `checker:build` and `checker:typecheck` runs under `checker check`. Use `--task checker:check` with `--issues` to query findings from both checker tasks. With caching enabled in local or verbose runs, `Finalize` also shows the step that saves the analysis cache.

For default checks, named pipelines and standalone Graph, Source and Proof checks, `Duration` measures elapsed time from command dispatch through cleanup. It includes configuration, time spent waiting for the daemon to start or update the workspace, and result publication. It excludes Node.js and CLI startup, background work completed before dispatch, and printing the summary.

By default, the check summary lists a task’s internal phases only if they fail. Use `limina check --verbose` to see individual timings for steps such as preparing inputs and verifying builds. Use `limina check --profile --verbose` to also generate a performance report.

The time on the right of `Checks` runs from the start of the first check to the end of the last. It includes gaps between checks and counts overlapping time once. If no check starts, the heading has no time.

Default checks can run concurrently once ready, so adding the rows can overstate the elapsed time. When a check uses the workspace daemon, the summary header also shows a single `Daemon:` overview line covering startup (when spawned), analysis mode and duration (`init`, `incremental`, `prewarm hit`, or `warm hit` with affected project/file counts), queue wait when noticeable, and non-overlapping IPC overhead (calls and bytes). Use `--verbose` to expand timings for preparation, reuse, checker commands, daemon `lifecycle:`/`transport:` details, and per-task `· daemon:` work, IPC/codec, call, payload, and rule-cache counts (merged under `checker check` for paired checker tasks). The same `run.daemon` and per-task `daemon` telemetry is saved in `.limina/check/last-run.json` and exposed through `limina check --issues --format json`. For a governance check that took less than one millisecond, `cached` means the entire check reused cached results. Other timings under one millisecond appear as `<1ms`. `outside reported phases` accounts for time beyond the listed phases.

In `prewarm hit (bg 4.4s, 1/15 projects, 1 file)`, `bg` means the daemon spent 4.4 seconds on the completed background batch. It updated one project, reused 14 and recorded one changed file. It can still check shared inputs across the workspace. Use `--verbose` to see how long the current command spent in `bind`. The IPC counts include requests for cached rule decisions and shared data.

Use `--verbose` with `check`, `graph check`, `source check` or `proof check` to see reuse in the task tree without enabling `--profile`. Graph counts projects and Source counts files whose imports it checked or reused. Proof shows `Coverage reused` or `Coverage checked`. With a daemon, Graph and Source also show how many projects needed fact collection and, when applicable, how many used background facts. These details leave the check totals unchanged.

Word order matters. `limina graph check` checks the graph directly. `limina check graph` looks for your own `pipelines.graph`. A named pipeline runs only the steps you declared and the preparation they need, in order. It rejects extra positional arguments, unknown options, and `--` passthrough. Supply external command arguments through `args` in [Pipelines](./config/pipelines.md).

Common options:

| Option                 | Type                      | Default behavior            | Example                                                       | Boundary                                                             |
| ---------------------- | ------------------------- | --------------------------- | ------------------------------------------------------------- | -------------------------------------------------------------------- |
| `-p, --package <name>` | repeatable string         | Do not restrict packages    | `limina check -p @scope/pkg`                                  | Package output selection and source-report filtering; see below      |
| `--verbose`            | boolean                   | Output compact summaries    | `limina check --verbose`                                      | Expands a live run summary; with `--issues`, renders detailed cards  |
| `--rule <code>`        | repeatable string         | Do not filter by rule       | `limina check --issues --rule LIMINA_GRAPH_REFERENCE_MISSING` | Requires `--issues` for issue queries                                |
| `--file <path>`        | repeatable path           | Do not filter by file       | `limina check --issues --file packages/a/src/index.ts`        | Matches exact file paths                                             |
| `--scope <glob>`       | repeatable path or `glob` | Do not filter by path scope | `limina check --issues --scope 'packages/a/**'`               | Matches path-bearing issue candidates only                           |
| `--task <name>`        | repeatable string         | Do not filter by task       | `limina check --issues --task source:check`                   | Must be used with `--issues`                                         |
| `--checker <name>`     | repeatable string         | Do not filter by checker    | `limina check --issues --checker vue-tsc`                     | Only filters issue snapshots here; it is not build checker selection |
| `--issues`             | boolean                   | Run configured checks       | `limina check --issues`                                       | Queries saved issues; cannot be used with a pipeline name            |
| `--limit <limit>`      | positive integer or `all` | 20 visible issue cards      | `limina check --issues --limit 50`                            | Human issue inventories only; must be used with `--issues`           |
| `--invocation <uuid>`  | UUID                      | Read the last check         | `limina check --issues --invocation <uuid>`                   | Reads one immutable standalone failure record                        |
| `--format <format>`    | `human`, `json`, `ndjson` | `human`                     | `limina check --issues --format json`                         | Must be used with `--issues`                                         |

Runtime `--package` selects output entries for `package:check` and `release:check` and filters the issue report from `source:check`. It does not restrict graph checks, proof checks, or checker builds to one package. With `--issues`, `--package` only filters saved issues. `--task` also only applies to issue queries; it cannot select tasks for the current run.

Inspect [task and analyzer states](./built-in-tasks.md#task-status) after a command completes. For example, `checker:typecheck` is `disabled` when there are no framework targets. Missing optional package analyzers may be `skipped` while the process exits successfully. Neither means that check actually passed.

#### Query Saved Issues

```sh
pnpm exec limina check --issues
pnpm exec limina check --issues --task workspace:validate
pnpm exec limina check --issues --verbose --limit all
pnpm exec limina check --issues --format json
```

Start with the command you ran. `limina check` and `limina check ci` share the latest check record. Standalone commands such as `limina graph check` and `limina checker build` have separate failure records selected with `--invocation` below. Neither query reruns checks.

- If the failure occurred in `workspace:validate`, use the second example to inspect it. Earlier failures in config discovery, loading, or planning can occur before a new attempt is registered. Compare the record time with the terminal error.
- When the latest registered attempt is still running, was interrupted, or cannot be read reliably, the query reports an unavailable result and exits with `1`. It will not substitute an older completed check. Let `limina check` finish and try again.
- A successful query only tells you the query completed. A failed check, or even the absence of an initial saved record, can still lead to a query exit code of `0`. In CI, use the exit status of the actual check.

Issue output is progressive:

| View     | Trigger                                                                                              | Output                                                                                                                               | Visible issue limit |
| -------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------- |
| Summary  | `limina check --issues` with no filter, invocation, or explicit limit                                | Full filtered-set counts, primary blockers, and next commands; no issue cards                                                        | No cards            |
| Compact  | Add any task, rule, package, file, scope, or checker filter; select an invocation; or pass `--limit` | One bounded card per selected issue with one location, rule, optional owner/tool metadata, and one-line summary/reason/fix fields    | 20 by default       |
| Detailed | Add `--verbose` to an issue query                                                                    | Selected issue cards with available locations, evidence, diagnostics, fix steps, verification commands, and deduplicated raw details | 20 by default       |
| Machine  | Use `--format json` or `--format ndjson`                                                             | The complete filtered issue set in the existing machine-readable contract                                                            | Never truncated     |

Human summary counts and primary blockers always use the complete filtered set. Compact and detailed cards are sampled deterministically: Limina gives unrelated root causes visibility before taking another sample from the same root cause, then rotates across packages within that root cause. The report states `Showing X of Y issues`. Use `--limit <positive integer>` for an exact card budget or `--limit all` for every matching card. A zero-match query keeps its summary, filter diagnostics, and help commands without printing an empty card section.

`--limit` is valid only with `check --issues` in human format. JSON and NDJSON reject it and continue to return every filtered issue; `--verbose` has no effect on machine output. `limina check --verbose` has a different scope from `limina check --issues --verbose`: the former expands aggregate run rows, durations, ranked rules, blockers, and package counts, but never prints raw issue diagnostics; the latter selects the detailed issue-card view.

**To inspect a standalone failure**, copy the entire command after `Query:`. On Windows, copy the command after `PowerShell:` into PowerShell 5.1 or 7. Append `--format json` or `--file src/index.ts` as needed. The command includes absolute paths, run options, and `--invocation <uuid>` so you can find the same record from a different directory.

These records live in `.limina/check/invocations/`. The query heading shows the invocation ID, kind, result, and completion time. If configuration failed early or the record could not be saved, there may be no query command. Refer to the original terminal error.

A query does not execute the config module. With an explicit `--config`, Limina uses the path to locate the record. The original config can have moved or been deleted, but its nearest `package.json` must still exist and be valid. Without `--config`, a default config must be discoverable. Missing records never cause a search in a parent workspace.

`--file` performs exact matching, while `--scope` accepts a directory or `glob`. Both accept workspace-relative paths, `./` paths, absolute paths, and either slash style. They match only path-bearing candidates such as issue files and package manifests; diagnostic labels such as config field scopes are not treated as paths. Repeated values within one filter use OR semantics.

Helper queries:

```sh
pnpm exec limina check --issues --task --help
pnpm exec limina check --issues --package --help
pnpm exec limina check --issues --checker --help
pnpm exec limina check --issues --rule --help
```

Task help can list supported task names even before the first check. A count of zero in that list does not mean the task ran. When the selected record is readable, the list also includes tasks from that record and their issue counts. Package and checker help use values from the selected record; rule help lists the supported rules. If the latest attempt's metadata is unavailable, task, package, and checker help do not present values from an older record.

#### Profile analysis

Use `--profile` with `check [pipeline]`, `graph check`, `graph prepare`, `graph export`, `source check`, or `proof check`. Limina prints a summary to stderr and writes one JSON report per invocation. Issue queries do not run analysis and reject these options.

```sh
pnpm exec limina check --profile
pnpm exec limina check --profile --verbose
pnpm exec limina graph prepare --profile-output ../profiles
pnpm exec limina proof check --profile
```

By default, the report goes to `.limina/profiles/<invocation-id>.json` under the governance root. A successful default write removes recognized reports older than seven days from that directory. `--profile-output <dir>` enables profiling and resolves the directory from the current working directory. Choose the dedicated `.limina/profiles` directory or a location outside the governance root. To keep reports longer, choose a separate directory.

Start with the slow task in the terminal, then look at its timings in the JSON report. The report distinguishes deriving project relationships from finishing the first complete set of generated checker files. Timestamps and durations are in microseconds. Avoid double-counting overlapping work. A missing milestone or `null` duration means it was not measured. Use an external timer to include process startup and exit.

The installed package includes the machine-readable schema at `limina/schemas/analysis-profile.schema.json`. The report uses project-relative paths and opaque aliases for external paths. Report output always goes to stderr so command stdout (including `graph export --profile`) stays unchanged. A report write failure leaves the check result intact. If configuration loading fails before the governance root is known, use a safe explicit directory outside the invocation's working directory to capture the failure.

In daemon mode, the stderr panel summarizes the command's daemon lease, non-overlapping CLI phases, scheduled tasks, and five diagnostic sections:

1. **Subscribed data structures** — Core facts resolved by the command's subscription plan and the governance data kinds requested per domain.
2. **Processed changed files** — Foreground batches and any prior background prewarm kept separate. Background prewarm committed before profiling is reported as `unobserved` (use continuous `--trace-incremental` to capture full background history). Commands that do not request batch analysis (such as standalone `proof check`) state that explicitly instead of reporting zero workspace changes.
3. **Source config parsing & semantic work** — Live `parseConfig` parses, per-project batch/unbatched semantic work (deduplicated with interval unions), multi-project shared `source-checkpoint` deltas reported on their own line, and Proof membership projections.
4. **Governance data structures** — Access status (`reused`, `initial`, `unchanged`, `updated`, `rebuilt`, or `failed`), duration, slice key-set diffs (`added`, `removed`, `modified`), retired memos, directory version advances, and Knip package selection.
5. **Client governance breakdown** — Per-domain and per-rule RPC wall time, server work, `est. IPC/overhead` (wall minus server work, covering encoding, queuing, transport, and event-loop wait), bytes, call counts (including `report-governance-task` receipts), cache outcome (`daemon hit`, `local verdict hit`, `miss`, or `partial`), client evaluation time, and a dedicated `source:knip` line. Domain totals reconcile with `task.daemon`, while the top `all-command RPC` line covers the whole run including preparation, materialization, and checker verification.

Long lists in the daemon panel cap capture at 256 items per list, show the top 10 by default (top 5 slowest for live config parses), and expand retained items with `--verbose` while reporting any omitted count. File dependency preparations retain exact per-config counts and always display only the slowest 5 entries descending followed by the total prepared count, while interactive terminals highlight stages, misses, and slow durations with ANSI color. When the daemon is disabled or falls back locally, stderr shows the local project inventory and `--verbose` adds context work, recorded operations, and cache classification causes.

Set `LIMINA_PROFILE=1` to write a schema v2 performance report for `check [pipeline]` without printing the stderr panel or requesting the daemon closing profile summary.

#### Trace an incremental check

Use `--trace-incremental` with `check [pipeline]`, `graph check`, `source check` or `proof check`. It enables profiling and adds an `incremental` section to the same report. Tracing is off by default. Issue queries, graph preparation and graph export reject this flag.

For example, run the following command from the project root, edit the body of one function, then run the same command again. Keep both reports. The first can contain the work that produced a result reused by the second.

```sh
pnpm exec limina source check --trace-incremental --profile-output ../profiles
```

1. Find the file in `/incremental/daemon/events`. A `journal` event records the notification and how Limina classified it. If `viaExtends` is present, that parent triggered an update to a dependent configuration. Match `batch-consumed.producer` to the row's `batch` number in the same stream. A background batch can precede command admission. Each row stores the event fields under `event`.
2. A `source-checkpoint` lists the affected projects when Source can update its own facts directly. A `source-expansion` records work abandoned before a full pass. For a graph pass, compare `project-plan` with `project-result`. A reused snapshot can point back to an earlier producer. Check `program-create`, `resolution-callback` and `native-module-resolution` separately. A compiler callback can reuse a receipt with zero resolver calls. `project-edges` records relation changes when a comparable graph exists.
3. Match `memo` to `client-request`, `client-delivery` and `client-callback` in `/incremental/local/events` by `request`. A rule can execute and still reuse local file results. Check `memo-report` and `memo-publication` to see which results became reusable. When a receipt is rejected for stale inputs, find the matching `governance-validation` to see which input check failed. When a project disappears, `governance-retirement` identifies removed Memo entries.
4. When Knip is enabled, check `knip-package` separately. For file invalidations, `input.path` identifies the file and `input.via` shows how the Daemon found the change. A `stamp` comparison can move from `missing` (a lookup failed) to `untracked` (the entry left the set). This can invalidate a package even without a file deletion. Match pending packages to `client-knip-package` by directory and check `knip-publication` for results saved for reuse.
5. To read the IPC line in the terminal, find the local `client-summary`. Its call count, bytes and timings come from the same snapshot. Full profile metrics also include the later `end-command` exchange that carries the trace back. When dispatch falls back to the local process, `daemon-fallback` records the stage and code. A fallback can happen before the client requests a trace from the daemon.

For example, changing a package preset can move an untouched file out of a project. `project-probes.ownership` shows its previous and current owners. Form the probe list from `batch-start.files` (empty for `contentOnly`), then append ownership changes in order, skipping duplicates. When the compiler folds input paths together, `project-probes.inputIndices` identifies the first occurrence of each distinct input by its zero-based position. Within that discovery, `project-plan.lookup.checked` counts probes through the first hit or the end of the list. A hit in `project-plan.evidence` preserves the first input spelling.

To see what a reused project still cost, look for `runtime-collection` under its `config`. A hit returns stored dependencies. A fresh collection records the file slots entered, preparation hits and misses, and direct evidence examined. For `epoch-validation` and `checkpoint-validation`, compare `visited` with the available entries or stamps. A whole-epoch hit visits zero entries. A failed check can stop after the first stale input. Each stream's `workCounts` also counts workspace discovery and managed output registration.

`usage.command` records elapsed, user CPU and system CPU time in microseconds for the traced part of the process. Daemon reports separate background batches from other time between commands (`ambient`). CPU covers process threads and excludes child tools. `usage.end` samples memory in bytes at the end of the interval. It cannot tell you the peak. `residentCacheBytes` measures the cache's own accounting within the Daemon. Do not add it to RSS. Older profiles or failed resource samples may omit these fields.

The CLI and daemon have separate clocks. `lookupUs` is part of the daemon's `durationUs`. The client's `rpcUs` includes waiting for the reply. A skipped callback has no measured duration. These intervals can overlap. Tracing itself adds work and IPC bytes.

Keep tracing enabled across consecutive checks to capture idle preparation. A daemon restart or an intervening untraced check starts a new history. With the daemon disabled, inspect the local events and cache decisions. A missing producer, `daemonStatus: "missing"` or a positive `omitted` count marks a gap in the evidence. If a result predates tracing, run `limina daemon stop` when no other task uses that daemon. Capture every check from the first one in a new, empty output directory. For truncated traces, reduce the reproduction first. When a `workspace-members` event is present, compare `selected`, `present`, `active` and `configs` to see which packages and projects entered the check.

## Check source and references

Each standalone check shows the steps for one task. For example, `limina graph check` ends with `Limina graph check summary`, which lists the elapsed time and results for each graph check. The summary shows `Open issues` only when the check finds issues. Use `--verbose` to keep completed steps expanded. These commands leave the latest `limina check` record intact. If a check fails, use the printed `--invocation` command to inspect that failure.

### limina graph \<action\>

The `graph` command generates, checks, and exports the project graph.

```sh
pnpm exec limina graph prepare
pnpm exec limina graph check
pnpm exec limina graph export
pnpm exec limina graph export --view source --output graph.json
```

`graph prepare` validates inputs and generates the project graph and checker entries under `.limina`. It uses compiler evidence to derive references and leaves the full `graph check` and checker builds to their own commands. Managed builds and typechecks automatically materialize the files they need. Run `graph prepare` separately to inspect or refresh files on disk. `graph check` computes the graph in memory. Standalone `source check` checks source files, package boundaries and reference bindings in memory. It leaves build outputs and declaration validation to the commands that need them. Standalone `proof check` uses direct membership without requesting the full graph. These commands leave managed checker configs untouched.

When caching is enabled, repeated local `source check` runs can reuse unchanged compiler contexts across processes. They keep their own cache under `.limina/cache/source-analysis-v1` and leave the build cache intact. The daemon can reuse the same facts in memory.

With analysis caching enabled, a successful `graph prepare` can save validated analysis facts for later invocations. `graph check` and `graph export` can read those facts. Each invocation constructs its graph from current project configurations and qualified dependency facts.

`graph check` checks whether the generated graph is consistent with source import relationships. It covers project references, source graph routing, reference completeness, graph rules, workspace package dependency declarations, and some resolution boundaries. Typical issues include missing project references for source imports, extra project references, missing dependency declarations for references backed by package names or explicit `implicitRefs`, graph-rule denials, and workspace imports that cannot resolve or whose targets are not in the generated graph.

`graph export` outputs a package-level dependency graph as `JSON`. `--view` can be `all`, `source`, or `artifact`; the default is `all`. Without `--output`, it writes to stdout. With `--output <path>`, it writes to a file, resolving a relative path from the current working directory. It creates missing parent directories and overwrites an existing file at that path.

The exported graph is available for external analysis. It records package-level dependency facts and does not define task order; in particular, artifact edges do not establish a production build plan.

### limina source check

`source check` focuses on file ownership and source package boundaries.

```sh
pnpm exec limina source check
pnpm exec limina source check --package @scope/pkg
pnpm exec limina source check --scope 'packages/app/**' --verbose
```

For `limina source check --scope`, a scope may also be relative to the selected source owner. For example, `src/theme` matches `packages/app/src/theme` for the `packages/app` owner. Workspace-relative, absolute, and glob forms continue to work as well.

Each source leaf and its directly governed files must share their nearest active `package.json`. Source checks enforce bare-import authorization, the declaring scope of relative `#imports` targets, and stopped or excluded regions. To keep ordinary relative imports within one package, check your settings using the [cross-package example](./monorepo-constraints.md#relative). Knip supplies source-usage findings when enabled.

`Knip`-related checks depend on `knip` as a peer dependency and run only when `source.knip` is explicitly set to `true` or an object containing `root` or `workspaces`. Omitting or setting `source.knip` to `false` disables that part of source usage checking; it does not disable graph checks, proof checks, or checker execution. An enabled but missing `knip` peer dependency makes `source check` fail before source analysis.

`source check` reports filterable issues about file ownership, package boundaries, and dependency declarations. Run `ESLint`, tests, and runtime checks separately.

### limina proof check

`proof check` checks source coverage relationships.

```sh
pnpm exec limina proof check
pnpm exec limina proof check --verbose
```

If `scripts/tool.ts` lacks coverage, inspect the selected checker entry and the source `tsconfig` that should include the script. Proof inventories [required files](./config/source-boundary.md) even if no project includes them.

[`proof.allowlist`](./config/proof-allowlist.md) can excuse an intentional gap. Enable [`proof.requireAncestorEntry`](./config/proof-allowlist.md#ancestor-entry) to check entry placement across all direct members. The standalone command can run without building the entire reference graph. Run the checker separately for type diagnostics.

## Build and check types

### limina build [target] {#limina-build-target}

Run `build` once to emit JavaScript and declarations for one managed target. Without a target, Limina uses only `tsconfig.json` in the current directory. It does not search parent directories or choose a named config. A directory selects its `tsconfig.json`. You can also pass a managed config file, including a named source config reached through an aggregator.

For example, in a project that directly includes `src/index.ts`, merge this field into `tsconfig.json`. Keep your compiler options and any other `liminaOptions` fields. Run `pnpm exec limina build` and look for the outputs under `dist/src`.

```jsonc
{
  "liminaOptions": {
    "outputs": { "rootDir": ".", "outDir": "./dist" },
  },
}
```

From the workspace root, choose one of these forms. The last example assumes that the app's aggregator references `tsconfig.lib.json`.

```sh
pnpm exec limina build packages/app
pnpm exec limina build packages/app/tsconfig.json
pnpm exec limina build packages/app/tsconfig.lib.json
```

A source target must declare `liminaOptions.outputs`. An aggregator selects the source projects under it that declare outputs. At least one must qualify. Limina then follows the declaration references those projects need, including indirect dependencies. Each required managed project must declare outputs too.

All selected projects must use the same build checker, such as `tsc`, `tsgo`, or `vue-tsc`. Limina rejects a mixed selection before starting the compiler. Build independent projects separately or [align the checker settings](./config/checkers.md) for projects that depend on each other. An invalid output option or a missing output dependency in an unrelated project does not block this build. Limina still checks workspace ownership and rejects unsafe or conflicting output paths across the workspace.

The task tree shows graph preparation, build prerequisites, input verification, the checker command and declaration publication as they run. `Limina build summary` reports the selected entry, checker, result and elapsed time for each phase that ran, including phases shorter than 100 ms. Use `--verbose` to keep completed steps expanded and see full issue details. If compilation fails, the terminal preserves the compiler diagnostics and prints a command to query this invocation.

By default, local builds use the [workspace daemon](#reuse-a-workspace-daemon) to maintain the reference graph. With the daemon disabled, the command prepares the graph locally. Limina generates only the build configs needed by this target under `.limina` and runs the checker in the foreground. The daemon does not cache emitted files. To rebuild on edits, use an external watcher to rerun `limina build [target]`.

Managed builds coordinate writes to shared output directories and build-info files on the same machine for the same user. A second build can wait for an earlier build. If Limina reports `A Checker writer is still using` a path, stop the previous watch or wait for its compiler to exit, then retry the same command. This also applies when the previous CLI was killed or `LIMINA_CHECKER_HOST=off` is set. The first retry can rebuild affected projects even when all outputs exist. Coordinate independently launched compilers yourself.

After the checker succeeds, Limina supplements TypeScript emit by copying local declaration inputs (`.d.ts`, `.d.cts`, `.d.mts`) that are under the configured output `rootDir` into `outDir` with the same relative path. Declaration inputs outside `rootDir` or from dependencies are not copied; move them under `rootDir`, widen `liminaOptions.outputs.rootDir`, or add an explicit copy step when needed.

To build an unmanaged config, invoke your compiler directly, for example `pnpm exec tsc -b tsconfig.lib.json`. To generate internal declarations for type checking, use `limina checker build`.

### limina checker check

`checker check` runs `checker:build` globally and, if it passes, runs `checker:typecheck` for any applicable Astro or Svelte targets.

```sh
pnpm exec limina checker check
pnpm exec limina checker check --verbose
```

This command accepts no config path, `--preset`, or `--watch`. Use `limina checker build <config> --watch` to watch a single config.

### limina checker build [config]

`checker build` only builds Limina's internal declaration graph. Supported build checkers are `tsc`, `tsgo`, and `vue-tsc`. Use `--preset` to select one for a specific config.

```sh
pnpm exec limina checker build
pnpm exec limina checker build packages/app/tsconfig.json
pnpm exec limina checker build packages/app/tsconfig.json --preset tsc
pnpm exec limina checker build packages/app/tsconfig.json --preset vue-tsc --watch
```

Without a path this builds all applicable internal declaration entries. A path narrows the target to a source config or aggregator managed by Limina. You can use this command without declaring `liminaOptions.outputs`. Even with output settings, it produces internal declarations and leaves consumer output such as `dist` untouched.

Both `--watch` and `--preset` require a config path. In watch mode, the checker handles ordinary edits incrementally. Limina also watches the workspace for changes to project membership, source configs and imports. When the generated file list or project references change, Limina restarts the checker with the updated configs. For example, a new file matching `include` can produce a diagnostic before anything imports it. If an imported declaration in a workspace output directory changes, Limina restarts the checker even when the file list and references stay the same. Rewriting identical content does not trigger a restart. If you see `Managed watch paused`, fix the reported input and save it to trigger another attempt. Restart the command after changing `limina.config.*` or installed dependencies.

This command still depends on the corresponding checker packages. Missing `peer dependency` packages are reported with the package that needs to be installed, such as `typescript`, `vue-tsc`, or `@typescript/native-preview`.

### limina checker typecheck

`checker typecheck` runs the final Astro- and Svelte-owned type configs directly, once per normalized leaf config path.

```sh
pnpm exec limina checker typecheck
pnpm exec limina checker typecheck --verbose
```

The command consumes the ownership plan produced by graph preparation. Solution configs are recursively expanded by Limina; the command does not depend on external framework checkers recursively supporting TypeScript project references.

Auto-detected Astro targets run `astro check --noSync --root <leaf> --tsconfig <source-config>` (or `astro-check --root <leaf> --tsconfig <source-config>` when the owning leaf package is `astro` itself) and require leaf-local `astro` (or self-hosted `astro`), `@astrojs/check`, and `typescript`. Auto-detected Svelte targets run `svelte-check --workspace <leaf> --tsconfig <source-config>` and require leaf-local `svelte-check`, `svelte2tsx`, `svelte`, and `typescript`. Limina does not run Astro sync or enable Svelte incremental cache behavior.

This command accepts no config path, `--preset`, or `--watch`. Run it again after changing components, generated types, framework dependencies, or configs. A plain TypeScript project normally exits successfully with `disabled` because no Astro or Svelte targets apply. Workspace validation and config generation can still fail before that decision.

## Check package contents

### limina package check

Build the directories listed in [`package.entries`](./config/package-checks.md#entries) first. `--package` selects all entries with the given name. Without it, Limina first looks for entries matching the package that owns the current directory and falls back to all entries. Check for `skipped` results. Missing optional tools can leave analysis undone even if the command exits successfully.

```sh
pnpm exec limina package check
pnpm exec limina package check --package @scope/pkg
pnpm exec limina package check --package @scope/pkg --tool publint
pnpm exec limina package check --tool attw --attw-profile strict
```

It reads `package.entries` from configuration, enters each entry's `outDir`, and reads `package.json` from the built artifacts. If `publint` or `attw` is enabled, it first packs the output directory as a temporary `tarball` before passing it to the corresponding tool. If `boundary` is enabled, it scans `JavaScript` files in the output directory and checks whether external package imports, self-reference imports, and `Node` builtin usage comply with the artifact package manifest and configuration.

`--tool` accepts `all`, `publint`, `attw`, or `boundary` and filters the tools enabled by each entry's configuration; it cannot re-enable a disabled tool. If no selected entry has enabled checks after filtering, the command fails. `--attw-profile` accepts `strict`, `node16`, or `esm-only` and overrides the configured profile for the invocation; the default is `esm-only`.

`package check` does not run builds, publish packages, or guarantee artifacts work in every consumer environment. It only reports provable issues based on configuration and already-built artifacts.

### limina release check

Use this before release to inspect packed files and workspace dependencies. Without `--package`, the package owning the current directory must match a configured entry or the command fails. At a workspace root, it is usually clearer to give the package name explicitly.

```sh
pnpm exec limina release check
pnpm exec limina release check --package @scope/pkg
pnpm exec limina release check --package @scope/pkg --verbose
```

Check `private` and local paths in the output manifest, then look for `README.md` and `LICENSE.md` in the packed files. If the output maps to a workspace source package, Limina also follows its `workspace:` publish dependencies and compares local and published contents. See [Release Checks](./config/release-checks.md). This command never runs `npm publish`.

Package and release tarball checks use `pnpm pack --ignore-scripts` on the configured output directory. This requires pnpm regardless of the project's declared manager or single-package/workspace classification. The results describe that pnpm-packed output; other managers may produce different artifacts. Name, version, output-file, and optional-tool requirements apply to the artifact and checks selected.

## Initialize and migrate

### limina init

Run the following command at the target package or workspace root if you want Limina to create a starter config. **Save the files you want to keep first.** Initialization edits project files and clears `.limina/` in the selected root, including saved checks and migration reports.

```sh
pnpm exec limina init
```

Check which `package.json` the command finds. It uses the nearest manifest going up from your working directory. Running inside a workspace member may select that member. Only when no manifest exists does the command offer to create one in the current directory. An invalid nearest manifest stops initialization.

Initialization writes `limina.config.mts` beside the manifest, updates `.gitignore` as needed, and adds a `limina:build` script and missing Limina and TypeScript development dependencies. It does not add workspace declarations. Review the changes and run `pnpm exec limina check` in the project.

Use `pnpm exec limina init --yes` only if you accept the default confirmations and overwrites. It skips the optional agent skill installation prompt and works without package manager metadata. A non-interactive run fails if a step needs confirmation and `--yes` is absent.

Configure graph rules and permitted package boundaries for your repository after initialization; `init` does not infer them from business structure.

### limina-migrate {#limina-migration}

`limina-migrate` helps organize existing TypeScript configs so Limina can read and manage their source relationships. It is published as a separate CLI package. When you need to migrate, follow the [installation and preview steps](./existing-project.md#migrate-existing-project-references-first) to install `limina-migrate@latest` and review the proposed changes. The tool accepts `--config`, `--config-loader`, `--mode`, `--yes` and `--dry-run`. Configuration functions receive `command: 'migration'`.

A neutral config such as `export default {}` can be migrated with only this tool and its required TypeScript peer. If the config imports public `limina`, install Limina where that config resolves dependencies; the tool does not supply or rewrite those imports. Optional loaders/checkers still require their supported peers. The CLI reports the embedded version and observes project package versions from config/governance-root anchors. Different or unavailable project versions are non-blocking metadata notices, not target-runtime verification. Tool build/self version mismatches fail before writes. Persisted `$schema` paths continue to refer to `node_modules/limina/schemas/tsconfig-schema.json`; editor resolution may be unavailable until the main package is installed.

Preview which files will change first. Once you have reviewed the plan, `pnpm exec limina-migrate` applies changes. The tool rereads the resulting configs. You still need `limina check`, and the result can differ from your original `tsc -b` build.

#### Scope and write-plan preview

Discovery has fixed priority: explicit `--config` resolved against the original cwd; default-named Limina configs searched from cwd through every ancestor using the existing same-directory filename order; and, only when no config exists, the nearest `package.json` from cwd. Selecting a config uses its nearest manifest and the normal single-package/workspace classifier. It does not chase a higher workspace when using defaults. Missing manifests and invalid/unreadable nearest manifests stop execution; explicit config errors never fall back.

Flow shows the original cwd, final rootDir, root kind, manifest, config path (or `none (using defaults)`) and input source before loading executable configuration. `Continue with this migration scope?` defaults to Yes. No or cancellation stops before evaluation, planning and migration writes. Non-TTY execution requires `--yes`, including previews. `--yes` accepts this scope only; it does not approve dirty-worktree or hardlink writes. A change to config selection or root binding while waiting stops execution rather than silently choosing another input.

```sh
pnpm exec limina-migrate --dry-run --yes
```

Read the plan by checking the project root and file counts, then look for items that need attention.

| Report section                 | How to read it                                                                                      |
| ------------------------------ | --------------------------------------------------------------------------------------------------- |
| `Write Plan Summary (planned)` | Files to create, edit, leave unchanged, block, or isolate. Start with the first blocking diagnostic |
| `Write decisions`              | During an actual write, groups blocked by preflight or skipped because of hard links                |
| `Applied`                      | Files actually modified. Open the audit report at the path in the summary for per-file details      |

A preview makes no migration-controlled edits, backups, graph files, cache or audit publications, or post-write checks. It needs neither a Git worktree nor a clean working tree. Config modules and the code they import still execute. If the config itself writes files, `--dry-run` cannot prevent those side effects.

A complete, readable plan with source to process returns `0`. Planning failures, missing required edits, unresolved structural problems, or an empty source set return a nonzero status. An incomplete dependency comparison conservatively preserves relevant references. Check for missing inputs such as generated code before proceeding. An actual migration plans again, so a successful preview cannot guarantee that writing will succeed.

::: details When a Limina config is absent or a project config is unreadable

With no Limina config, migration uses in-memory defaults. It creates a minimal static `limina.config.mjs` beside the root manifest only when it needs to save an exact `regions.checkers.auto.exclude` rule. The file has no imports. Migration skips `init` and leaves dependencies and scripts unchanged.

If another process creates the target first, migration leaves it in place and reports incomplete adoption. Rollback preserves files that another writer has changed.

:::

#### Configuration and relationships

Start with the `tsconfig.json` entries selected by automatic discovery or a named checker. Migration follows `references` and `liminaOptions.implicitRefs` inside active regions. Skipping automatic discovery for a config leaves these other routes open. Migration leaves unreachable configs alone, including a `tsconfig.base.json` used only by `extends`. It records out-of-scope references without reading or migrating their targets.

A common change splits a `tsconfig.json` that both selects source files and references other in-scope configs in the same directory or a subdirectory. The original file stays as an aggregator. Source settings move to a sibling `tsconfig.source.json`. If that name is taken, the tool tries `tsconfig.source1.json`, `tsconfig.source2.json`, and so on. Check that the original entry still reaches the same source files, then review which declaration dependencies were preserved.

A pure named solution wrapper can be expanded into every parent when its rewritten references contain only `path` and it has no substantive Limina declarations. Paths are rebased for each parent; the wrapper file remains. Attributed references require manual conversion. Named-wrapper back edges are cut during expansion. Default solution cycles are pruned with compensating source memberships; both rewrites preserve each retained solution's reachable sources. Empty solutions retain their solution role and an explicit `references: []`.

Limina compares native in-region source relations with independently inferred source relations. Inferred relations do not need duplicate `implicitRefs`. Native source references targeting solution configs are removed directly and recorded without synthesizing `implicitRefs`, and the target solution stays governed only if an entry still reaches it. Checker mapping and declaration-project legality are left to core analysis. Remaining native declarations to source configs become explicit implicit references; existing user reasons are preserved. An incomplete or failed semantic analysis is reported as unavailable comparison, never as an empty inferred graph. Missing or not-yet-generated source files do not make their readable configuration an isolation target.

Migration leaves unreadable configs on disk, including empty or malformed JSONC files. Suppose only automatic discovery selects a broken `tools/tsconfig.json`. Migration can add that exact path to [`regions.checkers.auto.exclude`](./config/checkers.md#skip-auto-entry) if other entries and required relationships stay intact and at least one governed source project remains. The package stays active, so Proof can still report uncovered source files. After fixing the config, remove the exclusion to restore automatic discovery.

If a named checker or a required reference still selects the file, migration reports incomplete adoption. It keeps the relationship and leaves `extends` paths intact. Repair the file or the selection and run the preview again.

Migration can wrap a single implicit-reference object in an array and supply a factual explanation for a missing or blank `reason`. Invalid shapes that cannot be normalized require safe isolation or manual repair.

Automatic editing supports directly exported objects, object arguments to an imported `defineConfig`, and immutable `const` objects with a single use. The path to `regions.checkers.auto.exclude` must be statically editable. An existing list must contain literal strings. Migration leaves functions, promises, spreads and dynamic composition intact. If a rule could match other projects, cannot be written safely or would hide all source projects, migration reports incomplete adoption. Correct any output visibility cycle that prevents a safe starting point.

#### Optional output adoption

Source compiler options, including build fields and inherited paths, remain intact. Existing valid `liminaOptions.outputs`, including `{}`, remain explicit user contracts.

| Existing configuration without explicit outputs                                              | Automatic output adoption                                      |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Effective `noEmit: true`, including inheritance                                              | None                                                           |
| Effective emit enabled and `outDir` present                                                  | Proposed, then checked against the complete candidate topology |
| Only `rootDir`, `target`, declaration flags or `noEmit: false`                               | None                                                           |
| Declaration-only emit, split declaration/JS directories, only `declarationDir`, or `outFile` | None; native options and the unadopted behavior are recorded   |
| Solution config                                                                              | None                                                           |

For example, using a directory containing source as an output could hide those files on the next run. Migration tries each proposed output in config-path order, checking paths, write permissions, and which projects and files remain discoverable. An output that hides its own config or other valid source is rejected. Independent safe changes can still proceed. Migration leaves inherited `target` values in place and does not delete existing outputs.

#### Writing and results

Every write target must belong to a Git worktree. All patches and input snapshots are prepared before writing; a dirty worktree requires one interactive confirmation, defaulting to no. Non-interactive runs stop before writes when confirmation is needed. Approval does not commit, stash or discard user changes.

JSONC edits preserve unrelated text, comments and line endings. Ambiguous governed keys leave that target unchanged and are reported while independent targets continue. Filesystem preflight checks canonical scope, regular files, write access, physical aliases and identity drift. Single-link files use atomic replacement. Hard-linked files require one explicit choice: rewrite through the existing inode, skip the affected consistency group, or cancel. In-place writes preserve aliases but are not atomic; all aliases observe the change.

Some edits belong together. For example, when one config splits into two, writing only one file could leave an entry pointing to a missing file. The tool treats the pair as a group. Edits to the same solution reference cycle are also grouped. A recoverable failure rolls back the affected group while other groups continue. An uncertain file state stops migration and preserves recovery information. Once writes start, migration does not replan. Avoid concurrent migrations or edits to the same configs.

After writing, fresh processes reread the files using the `check` and `graph` input readers embedded in the migration tool. They use defaults only if no config existed and none was created. **An ordinary `limina check` still needs a Limina config.** If you have none, create one as shown in [the existing project guide](./existing-project.md) before running that check.

Successful adoption requires all necessary writes to succeed, the files to be readable again, the original source to remain reachable, isolated targets to stay out of the selected projects, and some source to check. Required write failures, unresolved structural problems, or an unsuccessful reread return a nonzero status. Rejecting an optional output alone need not fail migration.

Finally, compare `git diff` with `.limina/migration/latest.json`. The report lists affected files, isolated configs, removed references, dependency comparison completeness, output choices, write results, and timings. Failure to save the report produces a warning without undoing edits. Later runs read the project again independently of this report.

Migration does not install framework dependencies, run `astro sync`, or rewrite framework sources.

## Troubleshooting

Start with [Troubleshooting](./troubleshooting.md#identify-the-failing-task) if you are unsure where to look. The first column below preserves actual English diagnostic fragments so you can search for the reported message.

| Symptom or error message                                                                | Likely cause                                                                                                | Action                                                                                                                        |
| --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `No package.json found`                                                                 | No manifest exists above the selected configuration                                                         | Add a package manifest or select the intended config                                                                          |
| `Unable to find limina config`                                                          | No supported Limina config file was found                                                                   | Run `limina init`, or pass a config path through `--config`                                                                   |
| `Invalid package.json object` / `Unable to read root package.json`                      | The nearest manifest is invalid                                                                             | Fix that file; an ancestor manifest cannot replace it                                                                         |
| `checker build --preset requires a config argument`                                     | `--preset` can only choose the build checker for a specific config                                          | Use `limina checker build <config> --preset tsc`                                                                              |
| `checker build --watch requires a config argument`                                      | Watch mode only supports a specified config                                                                 | Use `limina checker build <config> --watch`                                                                                   |
| `checker typecheck does not accept --preset` or `--watch`                               | Typecheck runs the complete framework leaf target set; per-target framework watch is unsupported            | Rerun `checker typecheck` after source config, parser package, generated type, or framework source changes                    |
| `No package checks are enabled`                                                         | The selected package entries do not enable any package checks                                               | Check `package.entries[].checks`, or remove the unneeded package check task                                                   |
| `outDir package.json not found`                                                         | Package artifacts have not been built, or `outDir` is incorrect                                             | Run the project build first, then check `package.entries[].outDir`                                                            |
| `Missing Limina runtime dependency`                                                     | A Limina-owned runtime is unavailable or outside its supported range                                        | Install or adjust it in the workspace running Limina                                                                          |
| `Missing external checker`                                                              | A configured external checker is unavailable in its execution scope                                         | Install the checker in the reported checker scope                                                                             |
| `Unsupported external checker`                                                          | The selected external checker version is outside Limina's supported range                                   | Upgrade or downgrade the checker in the reported checker scope                                                                |
| `Missing Astro semantic toolchain dependency`                                           | An eligible Astro source import cannot resolve a dependency declared by its owner scope                     | Install or reinstall the supported Astro/check toolchain in the owning leaf; do not rely on an undeclared workspace-root copy |
| `Unsupported Astro semantic toolchain`                                                  | The owner-scoped Astro/check tuple or internal API shape is outside the supported adapter                   | Align the owning leaf with the documented tuple; physical pnpm store or hoist paths do not need to match                      |
| `Unsupported vue-tsc toolchain`                                                         | The `vue-tsc` installation has an incomplete or incompatible internal tuple                                 | Upgrade, downgrade, or reinstall `vue-tsc`; do not install its internal packages for Limina                                   |
| `Missing framework checker dependencies`                                                | A leaf framework target is missing its command or execution runtime                                         | Install the reported Astro or Svelte dependencies in the owning leaf                                                          |
| `publint is not installed; skipping check` or `attw is not installed; skipping check`   | Enabled optional package analyzer is missing                                                                | Install the analyzer when CI requires that coverage; a skipped package analyzer alone does not make the command exit non-zero |
| `Missing Limina runtime dependency:` (`package: knip`)                                  | The explicit Knip source-usage feature has no Limina runtime dependency                                     | Install `knip` in the workspace running Limina, or set `source.knip` to `false`/omit it to disable the feature                |
| `limina check --task, --checker, --format, --invocation, and --limit require --issues.` | Snapshot query options were used on the rerun-check command                                                 | Add `--issues`, or remove those query options                                                                                 |
| `limina check --issues does not accept a pipeline name.`                                | `--issues` reads the latest snapshot and does not run a pipeline                                            | Use `limina check --issues`; do not add a pipeline name                                                                       |
| `Invalid check --issues --limit ...`                                                    | The limit is zero, negative, fractional, exponential notation, non-numeric, or above the safe integer range | Use a positive decimal integer or `all`                                                                                       |
| `limina check --issues --limit is only available with --format human.`                  | A human card limit was combined with JSON or NDJSON                                                         | Remove `--limit`, or use human output                                                                                         |
| `Invalid graph export --view`                                                           | `--view` is outside the supported range                                                                     | Use `all`, `source`, or `artifact`                                                                                            |
