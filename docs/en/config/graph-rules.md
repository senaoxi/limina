# Restrict dependencies between projects

A client project can accidentally import from a Node-only helper inside the same repository and still pass a type check when both projects live in the same workspace. Limina can flag that project reference before merge and explain why client code cannot depend on Node source.

Use `graph.rules` (`deny.refs` and `allow.refs`) to control which source `tsconfig` declaration targets a project may reference. All rules live centrally in `limina.config.*`—you do not need to annotate individual `tsconfig.json` files. To forbid importing specific packages, `package.json#imports` specifiers, or Node built-in modules (such as `node:*` in browser code), use [`source.rules`](./source-checks.md#rules) instead.

Start by adding a rule to `graph.rules` in the Limina config:

`limina.config.mjs`:

```js
import { defineConfig } from 'limina';

export default defineConfig({
  graph: {
    rules: [
      {
        from: 'packages/app/src/client/tsconfig.lib.json',
        deny: {
          refs: [
            {
              path: 'packages/app/src/node/tsconfig.lib.json',
              reason: 'Client code cannot depend on Node source',
            },
          ],
        },
      },
    ],
  },
});
```

This example assumes the Limina config is at the workspace root, `packages/app` has its own `package.json`, and the workspace declaration includes it (for example, `packages` in `pnpm-workspace.yaml` covers `packages/*`).

If a project covered by `from` generates or declares a reference to `packages/app/src/node/tsconfig.lib.json`, `pnpm exec limina graph check` reports `LIMINA_GRAPH_ACCESS_DENIED` and the configured reason. Remove or adjust the import or reference, then check again.

The default `limina check` also includes graph checking. Omitting `graph` still runs that check without these custom rules. When `graph` is present, `rules` is required: `rules: []` declares no additional rules, while `graph: {}` is invalid.

In pipelines that include `graph:check` (such as the default `limina check`), a `graph.rules` denial fails `graph:check` while allowing `source:check`, `proof:check`, `checker:build`, and `checker:typecheck` to finish so you can see all diagnostics in one run. In a checker-only named pipeline without `graph:check`, applicable reference rules are still checked before compiler execution.

## `rules`

- **Type:** `GraphRule[]`
- **Entry shape:** `{ from: string | string[]; allow?: { refs?: GraphRuleReferenceEntry[] }; deny?: { refs?: GraphRuleReferenceEntry[] } }`

Each rule matches against the set of **activated source configs** (POSIX paths relative to `config.rootDir`, excluding solution `tsconfig.json` aggregators and `.limina/` generated files).

- Always write the `tsconfig` filename or a wildcard explicitly (for example, `'packages/*/tsconfig.json'` or `'apps/**/tsconfig.*.json'`). Bare directory paths such as `'packages/shared'` are not implicitly expanded.
- A literal path (no wildcard characters) pointing to a solution config, `.limina/`, a directory, or a missing/unreachable file reports `LIMINA_GRAPH_CONFIG_INVALID`.
- A wildcard glob that matches zero activated source configs emits a warning instead of an error.
- **Single rule:** when `allow.refs` is omitted, any activated source config outside `deny.refs` is permitted. When `allow.refs` is present, only targets matching `allow.refs` and not matching `deny.refs` are permitted (`deny` always wins over `allow`).
- **Multiple matching rules:** when more than one rule's `from` matches the same source config, all matching rules apply together (logical AND), and every violating rule is reported.

## `deny.refs`

- **Type:** `Array<{ path: string; reason: string }>`

`deny.refs` forbids a matched source project from referencing the declaration target of matching source `tsconfig` files. Each `path` is a POSIX path or glob relative to `config.rootDir` (write the filename or wildcard explicitly). It expresses boundaries such as “client runtime must not depend on server runtime” or “public API must not depend on internal tools”.

Example layout:

```text
packages/app/
  package.json
  tsconfig.json
  src/client/tsconfig.lib.json
  src/node/tsconfig.lib.json
  src/client/main.ts
  src/node/read-file.ts
```

`packages/app/tsconfig.json` is a solution entry that references both source configs:

```jsonc
{
  "files": [],
  "references": [
    { "path": "./src/client/tsconfig.lib.json" },
    { "path": "./src/node/tsconfig.lib.json" },
  ],
}
```

Without an entry referencing these named configs, Limina cannot discover the target and reports `LIMINA_GRAPH_CONFIG_INVALID` for a literal `path`.

Add the rule to `limina.config.mjs`:

```js
import { defineConfig } from 'limina';

export default defineConfig({
  graph: {
    rules: [
      {
        from: 'packages/app/src/client/tsconfig.lib.json',
        deny: {
          refs: [
            {
              path: 'packages/app/src/node/tsconfig.lib.json',
              reason: 'Client code cannot depend on Node source',
            },
          ],
        },
      },
    ],
  },
});
```

Neither `packages/app/src/client/tsconfig.lib.json` nor `packages/app/src/node/tsconfig.lib.json` needs any graph-rule metadata:

```jsonc
// packages/app/src/client/tsconfig.lib.json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "types": [],
  },
  "include": ["main.ts"],
}
```

```jsonc
// packages/app/src/node/tsconfig.lib.json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "types": [],
  },
  "include": ["read-file.ts"],
}
```

When `packages/app/src/client/main.ts` imports from `../node/read-file.js`, NodeNext resolves it to `read-file.ts`. The client needs declarations from the Node project, so `deny.refs` flags the relationship and displays your reason.

Compare these runs for the same import:

| Condition                                                  | Command                         | Result for this import                                                  |
| ---------------------------------------------------------- | ------------------------------- | ----------------------------------------------------------------------- |
| `from` matches a different source config                   | `pnpm exec limina graph check`  | The rule does not apply to `packages/app/src/client/tsconfig.lib.json`  |
| `from` matches `packages/app/src/client/tsconfig.lib.json` | `pnpm exec limina graph check`  | Reports `LIMINA_GRAPH_ACCESS_DENIED` and the configured `reason`        |
| `from` matches `packages/app/src/client/tsconfig.lib.json` | `pnpm exec limina source check` | `source:check` does not evaluate `graph.rules` project-reference checks |

## `allow.refs`

- **Type:** `Array<{ path: string; reason: string }>`

`allow.refs` acts as a **whitelist** restricting which activated source configs a matched `from` project may reference. When `allow.refs` is present (including `[]`, which forbids all references), any derived reference outside the matched `allow.refs` set is rejected with `LIMINA_GRAPH_ACCESS_DENIED`.

Each `path` is a POSIX path or glob relative to `config.rootDir` (with explicit filename or wildcard) targeting activated source configs. A literal path pointing to a solution config, `.limina/`, or an ungoverned/missing config reports `LIMINA_GRAPH_CONFIG_INVALID`. If the same target matches both `allow.refs` and `deny.refs`, `deny.refs` wins.

`allow.refs` does not create a reference and does not exempt an undocumented extra reference. To declare a real declaration-build relationship that static import analysis cannot see (such as computed runtime imports or generated manifests), use `liminaOptions.implicitRefs` in the declaring source config; see the [additional declaration relationship example](../import-resolution-to-declaration-build-graph.md#implicit).
