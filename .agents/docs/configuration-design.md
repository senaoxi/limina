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

Use one `regions` object for the inputs shared across active packages. `regions.scope` controls package participation, nested boundaries and exact project exclusions. `regions.source` selects files that need coverage within those boundaries. `regions.checkers` selects entries and assigns checker ownership. Keep structural exclusions together so a user can distinguish removing a project config from skipping an automatic entry or narrowing source coverage.

In particular, `regions.source` answers which source needs governance coverage; top-level `source` configures source-check policy. Source selectors cannot activate an ungoverned region, and checker-entry exclusions do not truncate an already selected reference closure. Keep these distinctions visible in types, field comments, and the [source boundary](../../docs/en/config/source-boundary.md) and [checker](../../docs/en/config/checkers.md) references.

### Prefer documented defaults

Use validated project facts and established defaults wherever they already determine behavior. Do not require users to repeat workspace declarations, automatic checker discovery, or default source patterns merely to make configuration look complete. Defaults are bounded by supported semantics; they are not permission to guess missing governance authority. For `regions.source`, the default bundle derives active framework main extensions (`.vue`, `.svelte`, `.astro`) strictly from frozen `semanticAuthority`, accepts covered hidden inputs of those families and TypeScript, auxiliary JS/JSON and Vue extra extensions on demand inside activated non-excluded boundaries, and decouples built-in governance boundaries (including `proof:check` and `source:check` Knip) from `.gitignore` in favor of deterministic dependency, framework-cache, and explicit output exclusions.

Expose complexity when customization becomes necessary. Omission should preserve the relevant default, but an explicit empty object or array is not automatically equivalent to omission. For example, [source selection](../../docs/en/config/source-boundary.md) gives `...` a specific default-expansion meaning, and the [cache schema](../../packages/limina/src/config/schema/root.ts) requires `dependencies` in object-form cache configuration. Examples must respect those contracts instead of filling every domain with `{}`.

## Framework inference policy

Automatic ownership uses the documented triggers directly declared in each terminal source config. A single distinct checker selects that framework. With zero or multiple choices, Limina freezes Native TypeScript semantics and leaves the local execution owner pending. Multiple choices produce a nonblocking warning. Shared bases still supply inherited compiler inputs. A leaf's checker choice remains explicit in the leaf or in a named checker selection.

There is no new inference switch. Named checker selections, including terminal solution constraints, express an explicit choice; users can also remove features that trigger an unwanted inference. This keeps common framework projects automatic without adding a second configuration policy. Inference does not require separate parser membership approval, candidate grades or a qualification cache. Neither the warning nor explicit selection supplies missing compilation capability. The [semantic record](./semantics.md#from-ownership-candidates-to-a-locked-context) owns collection, freeze and failure semantics; the [checker reference](../../docs/en/config/checkers.md#framework-inference) owns the supported public triggers and examples.

## Applying the model to Limina

Keep governance scope, checking policy, workflow definition, concurrency control, and analysis-cache reuse distinguishable. `pipelines` answers which steps run and in what order; concurrency options control parallel work; `cache` controls persistent analysis reuse, not every checker-owned cache. Their mechanisms remain owned by the [pipeline reference](../../docs/en/config/pipelines.md), [concurrency reference](../../docs/en/config/execution.md), and [lifecycle record](./lifecycle.md).

The current [public type](../../packages/limina/src/config/root-types.ts) and [consumer](../../packages/limina/src/execution/config.ts) use the name `concurrency`. This is a source-level fact, not a requirement that an otherwise understandable field must be renamed to satisfy this model. A rename or regrouping needs a concrete usability or semantic benefit sufficient to justify migration cost. This record does not establish that a migration has passed runtime acceptance or shipped in a release.

Public grouping need not mirror internal providers, analysis phases, or cache epochs. Conversely, moving a public option must not change its authority or consumers: [package output declarations](../../packages/limina/src/core/workspace/validated/outputs/collection.ts), for example, affect workspace output boundaries even though they are configured under `package`. Preserve path bases, default behavior, checker ownership, pipeline order, and cache validity unless a separate behavior change is explicitly intended.

## Fixed default check and configuration

The independent default plan always contains `graph:check`, `source:check`, `proof:check`, `checker:build`, and `checker:typecheck`. `regions` supplies inputs and Checker authority; top-level governance domains configure rules, exceptions, and optional capabilities rather than task activation. Empty configuration uses default policies, not reduced coverage. Explicit pipelines select their own steps; standalone checks retain their domain contract. Package/release do not join the default.

Configured domains retain their explicit structure: `graph.rules` and `proof.allowlist` are required when their domains are present, and Source requires a supported field. These input constraints do not determine the default task set. Empty collections grant no additional rules or exceptions. `source: { knip: false }` disables only Knip. Unknown fields and explicit undefined remain invalid. Native property validation precedes Zod shape validation, preserving non-enumerable top-level domains while rejecting accessors, Proxies, inherited and hidden nested fields. Compute dynamic values in the config factory; validation does not fill defaults or replace returned values.

Existing Zod and Node property descriptors provide the required mechanism without a dependency or workflow abstraction. Structural Graph/Knip failures now belong to configuration loading; workspace-dependent semantic diagnostics stay with their domain. The preserved invalid inputs in `fixtures/config-errors` and replacement semantic detector fixtures guard that boundary.

Evidence: [configuration tests](../../packages/limina/src/__tests__/config.spec.ts), [default workflow CLI tests](../../packages/limina/integration/tests/default-check-workflow.spec.ts), [cache process tests](../../packages/limina/integration/tests/config-process-cache.spec.ts).

## Reviewing a new option or regrouping

Before extending the configuration, answer three questions:

1. **What is the user's decision and its scope?** Identify whether it affects shared governance, one checking domain, or one concrete entry; choose the nearest meaningful owner.
2. **Does the option need to exist?** Prefer an established default or reliable project fact when it already expresses the intent. Do not invent inputs, overrides, or generic wrappers for hypothetical future needs.
3. **What does the new path improve?** Explain its discovery or semantic benefit against additional nesting, top-level noise, and compatibility cost. A smaller number of top-level fields is not itself a benefit.

Keep accepted values and rejection predicates in executable contracts; keep the rationale here. Follow the [architecture workflow](./architecture-workflow.md) for semantic impact and the [development workflow](./development-workflow.md) for validation. Minimal necessary change is preferable to reorganizing a coherent public API for uniformity alone.
