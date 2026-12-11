# Built-in Tasks

Limina derives a project graph from source `tsconfig` files, project references, imports, and workspace packages. Its built-in tasks check the graph, source boundaries, and coverage, run type checkers, and inspect configured release artifacts.

This page explains task responsibilities and execution states. Task names appear in pipelines, for example `graph:check`; the standalone command is `limina graph check`. `limina check graph` requires a configured pipeline named `graph`. These forms are not interchangeable.

See the [CLI reference](./cli.md) for commands and options, and [pipeline configuration](./config/pipelines.md) for team workflows.

## Default Check {#understand-the-default-check-first}

The default `limina check` schedules five tasks: `graph:check`, `source:check`, `proof:check`, `checker:build`, and `checker:typecheck`. `scope` selects inputs and Checkers; top-level `graph`, `source`, and `proof` configure rules, exceptions, and optional capabilities. Omitting a domain does not disable its task. `package.entries` and `release` do not add default tasks.

Use this table to read your first report:

| Task                | Question it answers                                                   |
| ------------------- | --------------------------------------------------------------------- |
| `checker:build`     | Can a declaration-build checker handle the TypeScript or Vue configs? |
| `graph:check`       | Do project references and dependency rules agree with the source?     |
| `source:check`      | Do source ownership, cross-package imports, and dependencies agree?   |
| `proof:check`       | Are the files expected to be checked covered?                         |
| `checker:typecheck` | Are Astro or Svelte type checks needed, and can they run?             |

With no Astro or Svelte targets, the last task is `disabled`, meaning it has no applicable work. Package and release checks run separately after the production build.

Before starting the compilers, `checker:build` shows which reference graph it is materializing. In a TypeScript or Vue project, it prepares the complete graph. Graph, Source, and Proof use that graph after the build finishes, even when a compiler reports an error. The overall check still fails.

If the workspace has Svelte check targets, the checker build first prepares the producer graph and builds the declarations. Limina then materializes the complete graph for the remaining checks. A failed producer build blocks checks that need the complete graph. Once the graph is ready, eligible checks can run concurrently within the configured limits.

`workspace:validate` is shared by all topology-dependent work. It must pass before source, proof, graph, checker, migration, package, release, or Limina-managed artifact-producing work can begin. It is recorded as a preparation and as a `LiminaCheckTaskName`, so `limina check --issues --task workspace:validate` can query its structured issues. It is injected automatically and is not a user-configurable pipeline step.

Named pipelines are different. `limina check <name>` runs according to the configured pipeline step order and is used to express explicit sequencing, such as building first and then checking artifacts.

Built-in tasks can be written directly as strings. This example assumes the project has a production build script, `pnpm build`, and configured `package.entries`. Merge the `pipelines` field into that existing config. This pipeline does not publish packages:

```js
import { defineConfig } from 'limina';

export default defineConfig({
  pipelines: {
    release: [
      'checker:build',
      { type: 'command', command: 'pnpm', args: ['build'] },
      'package:check',
      'release:check',
    ],
  },
});
```

They can also be written as explicit objects:

```js
{ type: 'task', name: 'graph:check' }
```

Besides built-in tasks, pipeline steps may be external commands. A completed built-in task failure fails the final result but does not itself stop later ordered steps. Required preparations are different: a failed `workspace:validate` or `graph:materialize` blocks its dependent tasks. External command failure stops the remaining steps and records them as `skipped`. A failed preparation does not itself cancel later external commands; see the [pipeline failure policy](./config/pipelines.md#pipelines) for an example.

## Task Overview

| Task                | Default check | Main concern                                                                                            | What it does                                                                                                   |
| ------------------- | ------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `graph:prepare`     | No            | Generates the engineering graph, declaration build configs, and related generated files under `.limina` | Materializes the generated graph; not the same as checking whether the graph satisfies rules                   |
| `graph:check`       | Yes           | Project references, workspace imports, export resolution, and graph rules                               | Checks whether the `TypeScript` project reference graph is consistent with source imports and configured rules |
| `source:check`      | Yes           | Source ownership, package boundaries, dependency declarations, and `Knip`-backed source usage analysis  | Checks whether source dependency relationships can be explained by package ownership and manifests             |
| `proof:check`       | Yes           | Source coverage, `tsconfig` roles, and framework projections                                            | Checks whether source and framework capabilities enter one consistent, executable check scope                  |
| `checker:build`     | Yes           | Build-capable checkers                                                                                  | Calls build mode of underlying checkers, usually emitting declaration files and build info                     |
| `checker:typecheck` | Yes           | Framework-owned type-config leaves                                                                      | Calls `astro` or `svelte-check` once per owned leaf without declaration output                                 |
| `package:check`     | No            | Built package artifacts                                                                                 | Runs package-shape, type-resolution, and artifact import-boundary checks on `outDir` artifacts                 |
| `release:check`     | No            | Release-phase artifact consistency                                                                      | Supplemental pre-release checks; not a publishing system or security guarantee                                 |

In a named pipeline, consecutive built-in tasks share the validated workspace context until an external command starts a new analysis generation. Each task prepares its generated graph artifacts when it needs them. Failed required preparation records dependent tasks as `blocked`. Limina can persist workspace issues in `.limina/check/last-run.json` and preserves the original validation error if snapshot writing also fails.

### Task Status

Every default governance task appears in the current plan. Failed required preparation marks dependent tasks as `blocked`; a planned framework check without targets remains `disabled`. Named pipelines record only their declared tasks and required preparation. `check --issues` reads the saved invocation without rerunning checks; use terminal output to diagnose configuration-loading errors. Standalone `graph check`, `source check`, and `proof check` also run without their top-level domain.

| Status     | Meaning                                                                             |
| ---------- | ----------------------------------------------------------------------------------- |
| `passed`   | The task ran and produced no failing result within its check scope                  |
| `failed`   | The task failed to execute or found issues that fail the task                       |
| `disabled` | No applicable enabled work exists, for example no Astro or Svelte typecheck target  |
| `blocked`  | A required preparation failed, so dependent tasks could not start                   |
| `skipped`  | Work did not run, for example the remaining steps after an external command failure |

Missing optional package analyzers also report `skipped`; that alone may still allow a successful exit. Inspect both task and tool states to determine whether the intended checks ran. A zero exit code does not mean every check executed.

::: details Multiple Processes Share Generated Files

Generated checker configs are protected by a canonical-workspace cross-process reader/writer lease. Managed build and typecheck processes hold a read lease while consuming those files; materialization waits for readers and publishes an in-progress marker before changing artifacts. If a writer stops partway through, readers fail closed instead of consuming a mixed tree. The next materializing writer rebuilds the complete current plan and removes obsolete owned files before readers resume. Lease waits are bounded to 30 seconds.

:::

## The Generated Graph Is the Basis for Later Checks

Limina's governance is built on the generated graph. The graph comes from ordinary source `tsconfig.json` entries, source `tsconfig` files referenced by those entries, source-file import relationships, and a small amount of explicit configuration.

Each named checker `include` selects ordinary source-level `tsconfig.json` entries. Ordinary leaf configs should not hand-write `TypeScript references`; if a directory needs to aggregate multiple type-check environments, use the default `tsconfig.json` as an aggregator and let it point to leaf configs through `references`. Limina then generates its ownership and dependency plans from those source configs.

`graph:prepare` writes these relationships under `.limina`, including:

- checker build entries;
- generated declaration build `tsconfig` files;
- supported `tsconfig.json` solution build aggregator configs;
- the generated manifest;
- generated configs used by source usage analysis.

Generated declaration build configs inherit from their corresponding source configs and write options suitable for declaration builds, such as `composite`, `incremental`, `declaration`, `emitDeclarationOnly`, `noEmit: false`, `rootDir`, `outDir`, `declarationDir`, and `tsBuildInfoFile`. The internal build preserves the effective source `outDir` for module resolution and writes declarations and build information to separate managed paths under `.limina`. Run `limina build <config>` to produce the artifacts configured in `liminaOptions.outputs`.

Limina derives eligible `references` from source compiler relationships, managed declaration contexts, and explicit configuration, then validates the generated graph through check tasks.

### Source Imports and Explicit Reference Exceptions {#static-imports-and-explicit-reference-exceptions}

For example, one package can import another managed source project:

```ts
import { createClient } from '@acme/core';
```

An import into another managed leaf's implementation source is only a candidate relationship. It must require a declaration build and have a unique target owner and build-capable endpoints with the same checker identity before Limina can infer a reference. Graph rules separately check whether the reference is allowed; they do not hide a real relationship to remove a violation. If the checker consumes a declaration instead, its path alone does not identify a source producer. A declaration managed as source may still require a reference to its checking context. See [From Import Resolution to the Declaration Build Graph](./import-resolution-to-declaration-build-graph.md) for the full process.

Some declaration-build relationships cannot be observed from source imports, such as those required by generated code or runtime manifests. Declare these with `liminaOptions.implicitRefs` in the source `tsconfig` that owns the relationship:

```jsonc
{
  "liminaOptions": {
    "implicitRefs": [
      {
        "path": "../core/tsconfig.json",
        "reason": "This leaf's declaration build needs core source referenced by the generated route manifest.",
      },
    ],
  },
}
```

`path` points to another ordinary source `tsconfig`. The required `reason` explains the relation; the declared edge still undergoes graph checks.

## graph:check: Keep the Project Reference Graph Aligned with Source Relationships

`graph:check` checks whether generated project references agree with source imports, workspace package relationships, and configured architecture rules. Compiler checks run separately.

It mainly covers the following categories.

### Whether Project References Have Evidence

When retained checker evidence requires a relation to another managed project and an eligible provider exists, the generated declaration build config should contain that reference. `graph:check` reports missing required references and checks whether generated references have inferred evidence or an explicit allowance. `liminaOptions.implicitRefs` declares otherwise unobservable relations; `allow.refs` can explain permitted extra references but does not itself create them.

Limina determines how to interpret each source config and which checker runs it. An ordinary TypeScript config may be assigned to `vue-tsc` while retaining its original TypeScript resolution settings.

Use `liminaOptions.implicitRefs` to add a relationship that static analysis cannot see. Graph-rule allowances only explain existing extra references. Neither replaces deny rules or resolution evidence.

### Whether Workspace Package Exports Are Suitable for Source Imports

When managed source imports a workspace package export by package name, Limina tries to resolve that export. For public entries imported by source, the resolution result needs to reach a stable type entry or a source entry supported by the checker.

This is checked for actual imports using retained checker resolution and type evidence. A runtime-only export without usable type or supported source evidence can cause a diagnostic. Limina does not eagerly prove every public export, and the presence of a JavaScript or ambient target alone does not imply a declaration reference. An incomplete dependency collection is reported as incomplete or failed, rather than treated as an empty, successfully verified graph.

These findings concern type evidence for source dependencies; they do not establish that a package is ready to publish.

### Whether Cross-Package References Have Dependency Declarations

For cross-package references caused by bare package imports, package-name targets of `#imports`, or an explicit `implicitRefs` entry, both packages need names and the consumer must declare the dependency. Relative-only edges may connect projects in different packages. If both sources contribute to one edge, the package declaration is required. Reference rules apply to every generated project reference.

### Whether Graph Rules Are Violated

If a source `tsconfig` enables a graph rule through `liminaOptions.graphRules`, `graph:check` checks prohibited references or dependencies according to that label.

For example, a browser-oriented project should not depend on `Node` runtime modules. You can express that constraint as a graph rule and enable it from the corresponding `tsconfig`. When the rule matches, diagnostics include the reason from the rule.

Graph rules only cover relationships expressed by source and configuration. They are not a runtime sandbox and not a release security guarantee.

## source:check: Ensure Source Imports Can Be Explained by Package Ownership

`source:check` focuses on which workspace package a source file belongs to and whether imports in that source can be explained by that ownership relationship.

`graph:check` examines project references. `source:check` examines package ownership, manifests, and source imports.

### Relative imports and package boundaries

Ordinary relative imports, including type imports, literal CommonJS calls and triple-slash path references, may cross package scopes inside active regions. Set `source.forbidCrossPackageRelativeImports: true` to require the importer and target to share their nearest `package.json`. Relative targets in `package.json#imports` must stay within their declaring scope. Imports into stopped or excluded regions always fail.

### Bare Package Imports Need Authorization

A bare import such as `import pMap from 'p-map'` needs to be explained by the `package.json` of the current source owner. Host-provided runtime environment modules such as Node.js built-ins and unresolved protocol modules are exempted by default and can be customized with [`source.runtimeModules`](./config/source-checks.md#runtimemodules). Limina also supports limited additional authorization through `source.importAuthority.allow`: owner-keyed grants can allow matching imports to read selected dependency declarations from the workspace root manifest.

Limit these grants to the source owners and imports that need them.

### # Subpath Imports Follow Package Scope

`package imports` such as `#utils/*` match `package.json#imports` from the importing file's nearest package scope. If the mapping uses a relative target, the resolved result must stay inside the declaring package scope.

An `imports target` can also be a package name, for example `{ "imports": { "#dep": "p-map" } }`. That form represents an external dependency entry and may resolve to a third-party package or a workspace dependency. Authorization still comes from the importing file's activated source owner, so the dependency must be declared in dependency fields or covered by a matching workspace root dependency grant.

No matching entry reports `Unauthorized package import specifier:` and points to the nearest package scope. A match that cannot resolve reports `Unresolved package import specifier:`. A relative `target` that escapes the declaring package scope reports `Package import relative target escapes package scope:`. If a `package target` is unauthorized, Limina continues to use the dependency authorization diagnostic.

### Knip-Backed Usage Analysis Is an Auxiliary Signal

When `source.knip` is explicitly enabled with `true` or an object containing `root` or `workspaces`, `source:check` can use `Knip`-backed analysis results to report two categories:

- workspace dependencies that are declared but not used by source;
- source modules unreachable from package entries, binary entries, scripts, plugin entries, or explicitly configured extra entries.

Knip findings depend on the analyzed entrypoints and do not prove complete runtime reachability. Declare exceptions with reasons for entries loaded through generated code, runtime strings, or external tools.

## proof:check: Confirm Source Enters Managed Check Scope

`proof:check` checks whether governed source files are covered by a checker entry, generated graph project, or allowlist.

It differs from `source:check` as follows:

- `source:check` cares whether source imports and package ownership are clear;
- `proof:check` cares whether source enters the managed type-check scope and whether `tsconfig` roles are clear.

In a monorepo using `TypeScript` project references, a missing source file may not immediately appear as a project-reference error. It may simply be unreachable from any checker entry. `proof:check` exposes these “unchecked” files.

For a governed file intentionally lacking ordinary coverage, explain the reason in the [allowlist](./config/proof-allowlist.md). An allowlist entry does not change checker inputs or mean the file passed type checking.

For framework source, proof also checks that each type config has exactly one checker owner, every governed framework source belongs to that owner's effective file set, every framework target is executable from its leaf package, every solution has a consistent leaf owner, and generated declaration configs contain no `.astro` or `.svelte` inputs.

Other proof diagnostics concern source and `tsconfig` roles, including duplicate or conflicting file ownership within the same check domain.

## checker:build: Call Build-Capable Checkers

`checker:build` calls the configured build checker identities:

- `tsc`
- `tsgo`
- `vue-tsc`

These checkers run in build mode, for example `tsc -b`, `tsgo -b`, or `vue-tsc -b`. The target is the checker build entry generated by Limina, not an arbitrary user-authored command.

Because generated declaration build configs enable `emitDeclarationOnly` and disable `noEmit`, `checker:build` is not a side-effect-free check. It runs the real underlying checker and may write `.d.ts`, `.tsbuildinfo`, and related outputs.

Limina prepares the generated graph, then delegates the type build to the selected checker.

Before running, Limina checks whether `peer dependency` packages required by configured checkers are resolvable. Missing dependencies fail before checker execution and include installation guidance.

## checker:typecheck: Run Framework-Owned Leaves

`checker:typecheck` runs each type config whose final owner is `astro` or `svelte-check`, deduplicated by normalized config path. A leaf executes exactly one of `astro check --noSync --root <leaf> --tsconfig <config>` (or `astro-check --root <leaf> --tsconfig <config>` when the owning leaf package is `astro` itself) or `svelte-check --workspace <leaf> --tsconfig <config>`; it cannot be targeted by both checkers. Solution configs are expanded by Limina and are not passed to framework checkers as recursive execution targets. These tasks do not emit declaration files.

Framework targets resolve their dependencies from the leaf package. Astro requires `astro` (or the leaf package itself when its name is `astro`), `@astrojs/check`, and `typescript`; Svelte requires `svelte-check`, `svelte2tsx`, `svelte`, and `typescript`. Limina never runs `astro sync`, never enables a Svelte checker cache, and does not accept `--watch` for this command. Projects that depend on generated framework types such as `.astro/types.d.ts` should run their sync step before checking (for example, as a pipeline command step). Rerun the whole command after source config, parser dependency, generated type, or framework source changes.

Workspace validation and generated-artifact materialization, including the revision read lease, happen before the no-target result. If no managed type config belongs to `astro` or `svelte-check`, `checker:typecheck` is recorded as disabled and exits successfully without checker peer preflight or execution; build-capable owners remain the responsibility of `checker:build`.

## graph:prepare and graph export

`graph:prepare` validates workspace and graph inputs, computes the plan, and generates its files. It does not run the full `graph:check` or invoke the compiler. Generated files do not mean graph rules have passed; use `graph check` to check them. A prohibited declaration reference is also rejected before checker execution. Tasks that consume generated files prepare them automatically; run this command separately when you need to refresh the files on disk.

`graph export` exports the dependency graph collected by Limina within managed `tsconfig` scopes. It supports different views, such as source edges only, artifact edges only, or both. This graph is suitable for architecture diagnostics and external analysis, but should not be treated as the authoritative build-order source.

## package:check: Check Built Package Artifacts

The published JavaScript boundary check resolves ordinary relative import, export, dynamic import and literal CommonJS paths from the containing artifact. A path that escapes the distribution package root is a package finding.

`package:check` is not part of the default check. It targets built package output directories, not source directories.

Available checks are:

- `publint`
- `attw`
- `boundary`

Run it after the project build to inspect package structure, type resolution, and artifact import boundaries. It does not build packages or establish release safety.

If a project does not yet have an artifact directory or artifact manifest, run that project's own build flow first, then run `package:check`.

## release:check: Supplemental Release-Phase Checks

`release:check` is also not part of the default check. It targets pre-release artifact consistency and fits at the end of a release pipeline.

`release:check` compares dependency artifact content using a baseline tag, built-in ignore sets, and custom ignore rules. These findings describe artifact differences; publishing, version management, and release review remain separate steps.

If you need to put `release:check` in `CI`, put it in the same named pipeline as the project's own build, tests, and package artifact checks, so execution order is explicit.

## Choose the Next Step {#recommended-mental-model}

Use the default `check` for daily work and standalone commands to investigate a failing task. After changing source scope, entries, or rules, return to the full check. Before release, use the project build to produce consumer artifacts, then run the configured package and release checks. See [Workflows](./workflows.md) for examples.
