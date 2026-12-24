# Configuration design mental model

[English](./configuration-design.md) | [简体中文](./zh/configuration-design.md)

**Expose core capabilities directly, nest complexity within domains, group shared responsibilities, and prefer documented defaults.** Configuration should help users express their intent without first learning Limina's internal architecture. Every additional nesting level must provide semantic value, not merely visual order.

This page owns configuration design rationale and review criteria. The [public types](../../packages/limina/src/config/root-types.ts) and [runtime schema](../../packages/limina/src/config/schema/root.ts) define accepted configuration; the [configuration reference](../../docs/en/config/index.md) owns usage and field details. These principles are design guidance, not a claim that one configuration shape is a universal community best practice.

## Four principles

### Expose core capabilities directly

Keep independently understandable governance domains such as `graph`, `source`, `proof`, `package`, and `release` discoverable at the top level. A user looking for source checks can enter `source` without first learning an additional `checks` category. Do not add a wrapper solely because several capabilities all perform checks.

The intended benefit is lower discovery cost: the next option should be visible from the concept the user already knows. Both flat and nested configurations can offer TypeScript completion; flatness does not create that capability. [defineConfig](../../packages/limina/src/config/define.ts) supplies type guidance while preserving the input. Nesting should narrow a meaningful choice, rather than make the user guess where a feature is hidden.

### Nest complexity within its domain

Keep related details together, for example `graph.rules` (a centralized array of `{ from, allow?, deny? }` rules using explicit POSIX filename/wildcard globs over activated source configs, without `liminaOptions.graphRules` labels in user `tsconfig.json`), `source.knip`, and `cache.dependencies`. Do not flatten every leaf merely to shorten its path: that loses ownership and increases top-level ambiguity.

Scope matters as much as feature names. [Package options](../../packages/limina/src/config/package-types.ts) attach `attw` to an output entry; moving it to a global switch would require new application and override semantics, not just a shorter spelling. Use simple enablement plus detailed object options only where that capability already has a meaningful on/off contract; do not force every configuration domain into `boolean | object`.

### Group shared responsibilities

`regions.scope` selects workspace packages and sets boundaries at nested package manifests. `regions.checkers` selects entry points. `auto.exclude` disables one route into a project. A named checker or a reachable solution can still select it. A second tsconfig exclusion would give conflicting answers about reachability and which projects can [declare output directories](./system-model.md#dot-segments).

[Required coverage](../../docs/en/config/source-boundary.md) is an independent inventory. Applying the same selectors to expected files and actual project inputs can hide omissions. Top-level `source` governs actual direct inputs. Only uncovered required files can consume [Proof exceptions](../../docs/en/config/proof-allowlist.md).

### Prefer documented defaults

Use validated facts and supported defaults. [Checker selection](../../docs/en/config/checkers.md) activates main component suffixes through named selections or frozen framework semantics. A shared declaration build alone cannot grant semantic authority. Proof and Knip use the active region and deterministic output cuts independently of `.gitignore`.

An explicit empty value need not mean omission. `source.runtimeModules: []` removes the default exemptions, while `proof.allowlist: []` permits no exceptions. The [cache schema](../../packages/limina/src/config/schema/root.ts) requires `dependencies` in object form.

## Framework inference policy

Automatic ownership uses the documented triggers directly declared in each terminal source config. A single distinct checker selects that framework. With zero or multiple choices, Limina freezes Native TypeScript semantics and leaves the local execution owner pending. Multiple choices produce a nonblocking warning. Shared bases still supply inherited compiler inputs. A leaf's checker choice remains explicit in the leaf or in a named checker selection.

There is no new inference switch. Named checker selections, including terminal solution constraints, express an explicit choice; users can also remove features that trigger an unwanted inference. This keeps common framework projects automatic without adding a second configuration policy. Inference does not require separate parser membership approval, candidate grades or a qualification cache. Neither the warning nor explicit selection supplies missing compilation capability. The [semantic record](./semantics.md#from-ownership-candidates-to-a-locked-context) owns collection, freeze and failure semantics; the [checker reference](../../docs/en/config/checkers.md#framework-inference) owns the supported public triggers and examples.

## Applying the model to Limina

Keep governance scope, checking policy, workflow definition, concurrency control, and analysis-cache reuse distinguishable. `pipelines` answers which steps run and in what order; concurrency options control parallel work; `cache` controls persistent analysis reuse, not every checker-owned cache. Their mechanisms remain owned by the [pipeline reference](../../docs/en/config/pipelines.md), [concurrency reference](../../docs/en/config/execution.md), and [lifecycle record](./lifecycle.md).

Before 1.0.0, configuration fields are unstable. Keep one current contract in the [public types](../../packages/limina/src/config/root-types.ts) and [validator](../../packages/limina/src/config/schema/root.ts). Report unrecognized settings at their public path through the same validation as any other unknown key. Keep historical names, aliases, translations and field migration messages out of the loader, rule consumers and user guides.

Public grouping need not mirror internal providers, analysis phases, or cache epochs. Conversely, moving a public option must not change its authority or consumers: [package output declarations](../../packages/limina/src/core/workspace/validated/outputs/collection.ts), for example, affect workspace output boundaries even though they are configured under `package`. Preserve path bases, default behavior, checker ownership, pipeline order, and cache validity unless a separate behavior change is explicitly intended.

## Fixed default check and configuration

The independent default plan always contains `graph:check`, `source:check`, `proof:check`, `checker:build`, and `checker:typecheck`. `regions` supplies inputs and Checker authority; top-level governance domains configure rules, exceptions, and optional capabilities rather than task activation. Empty configuration uses default policies, not reduced coverage. Explicit pipelines select their own steps; standalone checks retain their domain contract. Package/release do not join the default.

Configured Graph requires `graph.rules`. Proof requires `allowlist` or `requireAncestorEntry`. Each exception has one relative literal `file` or `glob` and a nonempty reason. No current match is valid. Source requires a supported field. Enabling Knip also enables the relative package boundary, so explicit `false` for that boundary is a load-time conflict. `source: { knip: false }` disables only Knip. Native property validation precedes Zod validation. Unknown fields, explicit undefined, accessors, Proxies, inherited or hidden nested fields remain invalid. Non-enumerable top-level domains are preserved.

Existing Zod and Node property descriptors provide the required mechanism without a dependency or workflow abstraction. Structural Graph/Knip failures now belong to configuration loading; workspace-dependent semantic diagnostics stay with their domain. The preserved invalid inputs in `fixtures/config-errors` and replacement semantic detector fixtures guard that boundary.

Evidence: [configuration tests](../../packages/limina/src/__tests__/config.spec.ts), [default workflow CLI tests](../../packages/limina/integration/tests/default-check-workflow.spec.ts), [cache process tests](../../packages/limina/integration/tests/config-process-cache.spec.ts).

## Reviewing a new option or regrouping

Before extending the configuration, answer three questions:

1. **What is the user's decision and its scope?** Identify whether it affects shared governance, one checking domain, or one concrete entry; choose the nearest meaningful owner.
2. **Does the option need to exist?** Prefer an established default or reliable project fact when it already expresses the intent. Do not invent inputs, overrides, or generic wrappers for hypothetical future needs.
3. **What does the new path improve?** Explain its discovery or semantic benefit against additional nesting and top-level noise. A smaller number of top-level fields is not itself a benefit.

Keep accepted values and rejection predicates in executable contracts; keep the rationale here. Follow the [architecture workflow](./architecture-workflow.md) for semantic impact and the [development workflow](./development-workflow.md) for validation. Minimal necessary change is preferable to reorganizing a coherent public API for uniformity alone.
